"""Release 11 build plan, step 4, measurement 8: does PyTorch raise its own out-of-memory error when it is held to a
budget smaller than what one long piece needs?

    python -I measure-oom.py <repo> <motoko tools dir> <model dir> <results file>

Loads EmbeddingGemma 2 in bfloat16 on the card and finds <repo>'s longest piece exactly as measurement 2 did
(measure-speed.py's load and all_pieces, under its free-memory watchdog and its card limit). Encodes that one piece
once, the normal way. Then releases what that encode cached and encodes the same piece again with PyTorch held to a
budget between what it held after loading the model and what the piece needed. The expected result is PyTorch's own
out-of-memory error.

Records at each stage, in MB (2**20 bytes, as measure-speed.py's peak_mb): the card's free memory, what PyTorch holds
(reserved) and has handed out (allocated), PyTorch's peaks since the last reset, the PC's free main memory, and the
card memory this process uses that PyTorch's count does not show (the drop in the card's free memory since the start,
less the rise in what PyTorch holds). The start is the first reading PyTorch can take, so the card's own context,
made by that reading, is already in it.

It never fills the card or main memory: one piece, two encodes, no search for a limit; it stops before the second
encode if the card's free memory is not above the first encode's peak. Prints one JSON object of results and writes
it to <results file>; writes nothing else.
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


def finish(result, results_file, stopped=None):
    if stopped:
        result["stopped"] = stopped
        ms.log(f"stopped: {stopped}")
    text = json.dumps(result, indent=1)
    Path(results_file).write_text(text, encoding="utf-8")
    print(text)
    if stopped:
        sys.exit(2)


def main(repo, tools, model_dir, results_file):
    import torch
    sys.path.insert(0, tools)
    import code_search as cs
    ms.watch_free_memory()  # measurement 2's watchdog and its floor (measure-speed.py FLOOR), unchanged
    stages = {}
    result = {"torch": torch.__version__, "cuda": torch.version.cuda, "card": torch.cuda.get_device_name(0),
              "stages": stages}
    total = torch.cuda.get_device_properties(0).total_memory
    start = (torch.cuda.mem_get_info()[0], torch.cuda.memory_reserved())
    stages["start"] = reading(torch, start, "start")
    # measurement 2's card limit (measure-speed.py CARD_LIMIT), set as its gpu mode sets it
    torch.cuda.set_per_process_memory_fraction(min(1.0, ms.CARD_LIMIT / total))
    result.update({"card_total_mb": mb(total), "card_limit_mb": mb(min(ms.CARD_LIMIT, total))})

    model, load_s = ms.load(cs, model_dir, "cuda", "bfloat16")
    held = torch.cuda.memory_reserved()
    stages["after_load"] = reading(torch, start, "after load")
    files, skipped, docs, lengths = ms.all_pieces(cs, model, repo)
    i = lengths.index(max(lengths))
    piece = docs[i]
    result.update({"load_seconds_bf16": round(load_s, 2), "files": len(files), "pieces": len(docs),
                   "longest_piece": {"title": piece[0], "tokens": int(lengths[i])}})
    ms.log(f"{len(docs)} pieces, longest {lengths[i]} tokens: {piece[0]}")

    torch.cuda.reset_peak_memory_stats()
    t0 = time.time()
    cs.encode(model, cs.CFG, [piece], "doc", 1)  # one piece at a time, the design's measured choice 1
    torch.cuda.synchronize()
    result["first_encode_seconds"] = round(time.time() - t0, 3)
    peak = torch.cuda.max_memory_reserved()
    need = torch.cuda.max_memory_allocated()
    stages["after_first_encode"] = reading(torch, start, "after first encode")
    result["not_counted_by_torch_during_first_encode_mb"] = round(
        stages["after_first_encode"]["not_counted_by_torch_mb"] - stages["after_load"]["not_counted_by_torch_mb"], 1)

    if torch.cuda.mem_get_info()[0] <= peak:
        finish(result, results_file, "the card's free memory is not above the peak just measured")
    if need <= held:
        finish(result, results_file, "the piece needed no more than PyTorch held after loading the model")

    # The budget, plan step 4 item 4 (the user approves this rule before the run): halfway between what PyTorch
    # held after loading the model and the most it handed out for the piece. Below what the piece needs, so it cannot
    # fit however PyTorch reuses its cache; halfway is the farthest from both ends.
    budget = held + (need - held) // 2
    torch.cuda.empty_cache()  # so the budget is tested against a clean pool, not the first encode's cache
    if torch.cuda.memory_reserved() >= budget:
        finish(result, results_file, "after releasing its cache PyTorch still holds the budget or more")
    torch.cuda.set_per_process_memory_fraction(budget / total)
    torch.cuda.reset_peak_memory_stats()
    result.update({"held_after_load_mb": mb(held), "piece_peak_allocated_mb": mb(need),
                   "piece_peak_reserved_mb": mb(peak), "budget_bytes": budget, "budget_mb": mb(budget),
                   "budget_fraction_of_card": budget / total, "cache_released_before_budget": True})
    stages["before_budgeted_attempt"] = reading(torch, start, "before budgeted attempt")

    error = None
    t0 = time.time()
    try:
        cs.encode(model, cs.CFG, [piece], "doc", 1)
        torch.cuda.synchronize()
    except torch.OutOfMemoryError as e:
        error = str(e)
    result.update({"budgeted_attempt_seconds": round(time.time() - t0, 3),
                   "torch_out_of_memory_error": error is not None, "error_message": error})
    stages["after_budgeted_attempt"] = reading(torch, start, "after budgeted attempt")
    finish(result, results_file)


if __name__ == "__main__":
    main(*sys.argv[1:5])
