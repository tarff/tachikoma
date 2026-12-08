"""Release 11 build plan, step 4, measurement 8: does PyTorch raise its own out-of-memory error when it is held to a
budget smaller than what one long piece needs?

    python -I measure-oom.py <repo> <motoko tools dir> <model dir> <results file>

Close other programs that use the graphics card before the run: see "not counted" below.

Loads EmbeddingGemma 2 in bfloat16 on the card and finds <repo>'s longest piece exactly as measurement 2 did
(measure-speed.py's load and all_pieces, under its free-memory watchdog and its card limit). Encodes that one piece
twice the normal way: a warm-up, so that a first pass's one-time allocations are not counted, then the measured pass.
Then releases PyTorch's cache and encodes the same piece once more with PyTorch held to a budget between what it then
holds and the most the measured pass handed out. The expected result is PyTorch's own out-of-memory error.

Records at each stage, in MB (2**20 bytes, as measure-speed.py's peak_mb): the card's free memory, what PyTorch holds
(reserved) and has handed out (allocated), PyTorch's peaks since the last reset, the PC's free main memory, and the
card memory "not counted" by PyTorch: the drop in the card's free memory since the start, less the rise in what
PyTorch holds. That figure is read for the whole card, so another program's use of the card during the run moves it
too. The start is the first reading PyTorch can take, so the card's own context, made by that reading, is already in
it.

The results' "reading" says what the budgeted pass shows (READINGS below): PyTorch enforced its budget, it did not,
or the run cannot tell.

It never fills the card or main memory: one piece, three encodes, no search for a limit; it stops before the budgeted
encode if the card's free memory is not above the peak already measured. Prints one JSON object of results and writes
it to <results file>, also when the run stops itself or an error ends it; writes nothing else.
"""
import importlib.util
import json
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("measure_speed", HERE / "measure-speed.py")
ms = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ms)

MB = 2**20  # the unit measure-speed.py reports card memory in

READINGS = {
    "enforced": "PyTorch raised its own out-of-memory error, stayed within its budget, and the card had more free than "
                "the piece needs, so the refusal was PyTorch's, not the card's",
    "error_inconclusive": "PyTorch raised its out-of-memory error, but it went over its budget or the card had no more "
                          "free than the piece needs, so the card itself may have been short",
    "not_enforced": "no error, and the budgeted pass handed out more than the budget",
    "no_error_inconclusive": "no error, but the budgeted pass needed no more than the budget, so the budget was not "
                             "tested (the piece needed less than in the measured pass)",
    "other_error": "the budgeted pass failed with an error that is not PyTorch's out-of-memory error",
}
NOT_COUNTED_NOTE = ("read for the whole card (torch.cuda.mem_get_info), so other programs' use of the card during the "
                    "run moves it too")


def mb(n):
    return round(n / MB, 1)


def pc_free_mb():
    """The PC's free main memory, read as measure-speed.py's watchdog reads it (GlobalMemoryStatusEx)."""
    import ctypes

    class Status(ctypes.Structure):
        _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]

    s = Status()
    s.dwLength = ctypes.sizeof(Status)
    ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(s))
    return mb(s.ullAvailPhys)


def reading(torch, start, stage):
    """One stage's numbers. start is (card free, PyTorch reserved) in bytes at the first reading."""
    free = torch.cuda.mem_get_info()[0]
    reserved = torch.cuda.memory_reserved()
    r = {"card_free_mb": mb(free), "torch_reserved_mb": mb(reserved),
         "torch_allocated_mb": mb(torch.cuda.memory_allocated()),
         "torch_peak_reserved_mb": mb(torch.cuda.max_memory_reserved()),
         "torch_peak_allocated_mb": mb(torch.cuda.max_memory_allocated()),
         "not_counted_by_torch_mb": mb((start[0] - free) - (reserved - start[1])),
         "pc_free_mb": pc_free_mb()}
    ms.log(f"{stage}: {r}")
    return r


def run(result, repo, tools, model_dir):
    """Fills result as it goes. Returns the reason if it stopped itself, else None."""
    import torch
    sys.path.insert(0, tools)
    import code_search as cs
    stages = result["stages"]
    result.update({"torch": torch.__version__, "cuda": torch.version.cuda, "card": torch.cuda.get_device_name(0),
                   "not_counted_by_torch_note": NOT_COUNTED_NOTE})
    total = torch.cuda.get_device_properties(0).total_memory
    start = (torch.cuda.mem_get_info()[0], torch.cuda.memory_reserved())
    stages["start"] = reading(torch, start, "start")
    # measurement 2's card limit (measure-speed.py CARD_LIMIT), set as its gpu mode sets it
    torch.cuda.set_per_process_memory_fraction(min(1.0, ms.CARD_LIMIT / total))
    result.update({"card_total_mb": mb(total), "card_limit_mb": mb(min(ms.CARD_LIMIT, total))})

    model, load_s = ms.load(cs, model_dir, "cuda", "bfloat16")
    stages["after_load"] = reading(torch, start, "after load")
    files, skipped, docs, lengths = ms.all_pieces(cs, model, repo)
    i = lengths.index(max(lengths))
    piece = docs[i]
    result.update({"load_seconds_bf16": round(load_s, 2), "files": len(files), "pieces": len(docs),
                   "longest_piece": {"title": piece[0], "tokens": int(lengths[i])}})
    ms.log(f"{len(docs)} pieces, longest {lengths[i]} tokens: {piece[0]}")

    def encode():
        cs.encode(model, cs.CFG, [piece], "doc", 1)  # one piece at a time, the design's measured choice 1
        torch.cuda.synchronize()

    # The warm-up: the same piece, encoded once more under the same card limit, so that the measured pass is not
    # inflated by a first pass's one-time allocations.
    torch.cuda.reset_peak_memory_stats()
    t0 = time.time()
    encode()
    result["warm_up_seconds"] = round(time.time() - t0, 3)
    warm_peak = torch.cuda.max_memory_reserved()
    stages["after_warm_up"] = reading(torch, start, "after warm-up")

    torch.cuda.reset_peak_memory_stats()
    t0 = time.time()
    encode()
    result["measured_pass_seconds"] = round(time.time() - t0, 3)
    peak = max(warm_peak, torch.cuda.max_memory_reserved())
    need = torch.cuda.max_memory_allocated()
    stages["after_measured_pass"] = reading(torch, start, "after measured pass")
    result.update({
        "piece_peak_allocated_mb": mb(need), "piece_peak_reserved_mb": mb(peak),
        "not_counted_by_torch_during_both_encodes_mb": round(
            stages["after_measured_pass"]["not_counted_by_torch_mb"] - stages["after_load"]["not_counted_by_torch_mb"],
            1),
        "not_counted_by_torch_during_measured_pass_mb": round(
            stages["after_measured_pass"]["not_counted_by_torch_mb"]
            - stages["after_warm_up"]["not_counted_by_torch_mb"], 1)})

    if torch.cuda.mem_get_info()[0] <= peak:
        return "the card's free memory is not above the peak already measured"
    torch.cuda.empty_cache()  # so the budget is tested against a clean pool, not the earlier passes' cache
    floor = torch.cuda.memory_reserved()
    result.update({"cache_released_before_budget": True, "budget_floor_mb": mb(floor),
                   "budget_floor_source": "torch.cuda.memory_reserved() after empty_cache(), just before the "
                                          "budgeted pass",
                   "allocated_after_load_mb": stages["after_load"]["torch_allocated_mb"]})
    if need <= floor:
        return "the piece needed no more than PyTorch holds after its cache is released"

    # The budget, plan step 4 item 4 (the user approves this rule before the run): halfway between what PyTorch holds
    # just before the budgeted pass and the most it handed out in the measured pass. Below what the piece needs, so
    # it cannot fit however PyTorch reuses its cache; halfway is the farthest from both ends.
    budget = floor + (need - floor) // 2
    torch.cuda.set_per_process_memory_fraction(budget / total)
    torch.cuda.reset_peak_memory_stats()
    result.update({"budget_bytes": budget, "budget_mb": mb(budget), "budget_fraction_of_card": budget / total})
    stages["before_budgeted_attempt"] = reading(torch, start, "before budgeted attempt")

    kind, error = None, None
    t0 = time.time()
    try:
        encode()
    except torch.OutOfMemoryError as e:
        kind, error = "out_of_memory", f"{type(e).__name__}: {e}"
    except Exception as e:  # recorded as what it is, never as PyTorch's out-of-memory error
        kind, error = "other", f"{type(e).__name__}: {e}"
    result.update({"budgeted_attempt_seconds": round(time.time() - t0, 3),
                   "torch_out_of_memory_error": kind == "out_of_memory", "budgeted_attempt_error": error})
    used = torch.cuda.max_memory_allocated()
    held = torch.cuda.max_memory_reserved()
    free = torch.cuda.mem_get_info()[0]
    if kind == "other":
        r = "other_error"
    elif kind:
        r = "enforced" if held <= budget and free > need else "error_inconclusive"
    else:
        r = "not_enforced" if used > budget else "no_error_inconclusive"
    result.update({"budgeted_attempt_peak_allocated_mb": mb(used), "budgeted_attempt_peak_reserved_mb": mb(held),
                   "budget_minus_budgeted_attempt_peak_reserved_mb": mb(budget - held),
                   "card_free_after_budgeted_attempt_mb": mb(free), "reading": r, "reading_means": READINGS[r]})
    stages["after_budgeted_attempt"] = reading(torch, start, "after budgeted attempt")
    return None


def save(result, results_file):
    out = {k: v for k, v in result.items() if k != "stages"}
    out["stages"] = result["stages"]
    text = json.dumps(out, indent=1)
    Path(results_file).write_text(text, encoding="utf-8")
    print(text)


def main(repo, tools, model_dir, results_file):
    ms.watch_free_memory()  # measurement 2's watchdog and its floor (measure-speed.py FLOOR), unchanged
    result = {"stages": {}}
    try:
        stopped = run(result, repo, tools, model_dir)
    except BaseException as e:  # any error: the results so far are written, then the error goes on as usual
        result.update({"stopped": "an error ended the run", "error": f"{type(e).__name__}: {e}"})
        save(result, results_file)
        raise
    if stopped:
        result["stopped"] = stopped
        ms.log(f"stopped: {stopped}")
    save(result, results_file)
    if stopped:
        sys.exit(2)


if __name__ == "__main__":
    main(*sys.argv[1:5])
