"""Release 11 design, measurements 2 and 6: EmbeddingGemma 2's speed on the graphics card and on the CPU.

    python -I measure-speed.py gpu <repo> <motoko tools dir> <model dir> <out dir>
    python -I measure-speed.py cpu <repo> <motoko tools dir> <model dir> <out dir> <threads> <cap seconds>
    python -I measure-speed.py gpu-fixed <repo> <motoko tools dir> <model dir> <out dir> <batch>

Splits <repo>'s tracked text files with Motoko's own functions (code_search.py: pieces, fit, doc_input), so
the pieces are the ones release 11 would index. Binary files are skipped by git's rule (a zero byte in the
first 8,000 bytes).

gpu: bfloat16 on the card. Times the model's load; finds the fastest batch per piece on the longest pieces
(doubling from 1 until out of memory, TOP_BATCH, or no faster per piece); encodes every piece with it
(pieces/s, tokens/s, peak memory); then
float32 on the card for the same pieces, to compare the two precisions' vectors (cosine per piece); then the
median time of a question. Saves the bfloat16 vectors and pieces to <out dir> for measurement 3.

cpu: float32 on <threads> threads at below-normal priority. Encodes the pieces in a fixed shuffled order
until <cap seconds> has passed, and reports tokens/s, from which a whole build's time is estimated.

Prints one JSON object of results; writes nothing into <repo>.
"""
import json
import random
import statistics
import subprocess
import sys
import time
from pathlib import Path

import numpy as np

QUESTIONS = [  # made up for timing only; measurement 3 has its own, approved questions
    "where are tool permissions decided",
    "how does the session save its history",
    "what happens when the model provider returns an error",
    "where is the status line drawn",
    "how are hooks run before a tool call",
]


T0 = time.time()


def log(msg):
    print(f"[{time.time() - T0:7.1f} s] {msg}", file=sys.stderr, flush=True)


def text_files(repo):
    names = subprocess.run(["git", "-C", str(repo), "ls-files", "-z"], check=True, capture_output=True).stdout
    out, skipped = [], 0
    for name in names.decode().split("\0"):
        if not name:
            continue
        p = Path(repo) / name
        if not p.is_file():
            continue
        data = p.read_bytes()
        if b"\0" in data[:8000]:
            skipped += 1
            continue
        out.append(("tachikoma", name, data.decode("utf-8", "replace")))
    return out, skipped


def load(cs, model_dir, device, dtype):
    import torch
    from sentence_transformers import SentenceTransformer
    t0 = time.time()
    model = SentenceTransformer(str(model_dir), device=device, config_kwargs=cs.CFG["config_kwargs"],
                                model_kwargs={"torch_dtype": getattr(torch, dtype)})
    model.max_seq_length = cs.LIMIT
    if device == "cuda":
        torch.cuda.synchronize()
    return model, time.time() - t0


def all_pieces(cs, model, repo):
    files, skipped = text_files(repo)
    items, failed = cs.pieces(files)
    docs = []
    for r, path, first, last, text in items:
        docs += cs.fit(model, cs.CFG, [(f"{r}/{path}", text)])[0]
    tok = model.tokenizer
    lengths = [len(tok(cs.doc_input(model, cs.CFG, t, x))["input_ids"]) for t, x in docs]
    return files, skipped, docs, lengths


def watch_free_memory():
    """Exit at once if the machine's free memory drops below FLOOR: on 2026-12-05 the first run's batch probe got
    no out-of-memory error from the card and grew to 43.7 GB of system memory instead."""
    import ctypes
    import os
    import threading

    class Status(ctypes.Structure):
        _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]

    def loop():
        s = Status()
        s.dwLength = ctypes.sizeof(Status)
        while True:
            ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(s))
            if s.ullAvailPhys < FLOOR:
                print(f"stopped: free memory {s.ullAvailPhys / 2**30:.1f} GB is under the floor", file=sys.stderr)
                os._exit(3)
            time.sleep(0.5)

    threading.Thread(target=loop, daemon=True).start()


# Safety limits, the user's choice on 2026-12-05 after the first run spilled into system memory: not tuned values.
FLOOR = 8 * 2**30  # free system memory below which the script stops itself
CARD_LIMIT = 10 * 2**30  # the most of the card torch may take, so it raises out-of-memory before the driver spills
TOP_BATCH = 64  # the batch probe stops here


def encode_halving(cs, model, docs, batch):
    """Encode, halving the batch on out-of-memory, down to 1. Returns (vectors, batch that ran)."""
    import torch
    while True:
        try:
            v = cs.encode(model, cs.CFG, docs, "doc", batch)
            torch.cuda.synchronize()
            return v, batch
        except torch.OutOfMemoryError:
            if batch == 1:
                raise
            torch.cuda.empty_cache()
            batch //= 2


def gpu(cs, repo, model_dir, out):
    import torch
    total = torch.cuda.get_device_properties(0).total_memory
    torch.cuda.set_per_process_memory_fraction(min(1.0, CARD_LIMIT / total))
    model, load_s = load(cs, model_dir, "cuda", "bfloat16")
    log(f"loaded in {load_s:.1f} s")
    files, skipped, docs, lengths = all_pieces(cs, model, repo)
    log(f"{len(files)} files, {len(docs)} pieces, {sum(lengths)} tokens, longest {max(lengths)}")
    longest = [docs[i] for i in np.argsort(lengths)[::-1]]
    batches = {}
    b = 1
    while b <= min(len(docs), TOP_BATCH):
        torch.cuda.empty_cache()
        torch.cuda.reset_peak_memory_stats()
        try:
            t0 = time.time()
            cs.encode(model, cs.CFG, longest[:b], "doc", b)
            torch.cuda.synchronize()
            batches[b] = {"seconds": round(time.time() - t0, 3),
                          "peak_mb": round(torch.cuda.max_memory_allocated() / 2**20)}
            log(f"batch {b}: {batches[b]}")
        except torch.OutOfMemoryError:
            batches[b] = "out of memory"
            log(f"batch {b}: out of memory")
            break
        # Stop once a bigger batch is no faster per piece: on 2026-12-05 batch 8 took 81.8 s against 3.4 s for 4,
        # the card most likely spilling into system memory before torch reached its limit.
        if b > 1 and batches[b]["seconds"] / b >= batches[b // 2]["seconds"] / (b // 2):
            break
        b *= 2
    ran = {k: v for k, v in batches.items() if v != "out of memory"}
    largest = min(ran, key=lambda k: ran[k]["seconds"] / k)  # the fastest per piece
    torch.cuda.empty_cache()
    torch.cuda.reset_peak_memory_stats()
    t0 = time.time()
    v16, used16 = encode_halving(cs, model, docs, largest)
    build_s = time.time() - t0
    log(f"bf16 build {build_s:.1f} s at batch {used16}")
    peak_mb = torch.cuda.max_memory_allocated() / 2**20
    smi = subprocess.run(["nvidia-smi", "--query-compute-apps=pid,used_memory", "--format=csv,noheader"],
                         capture_output=True, text=True).stdout
    query = cs.query_encoder(model)
    query(QUESTIONS[0])  # the first call warms up
    times = []
    for _ in range(4):
        for q in QUESTIONS:
            t0 = time.time()
            query(q)
            torch.cuda.synchronize()
            times.append(time.time() - t0)
    np.save(Path(out) / "vectors-bf16.npy", np.asarray(v16, dtype=np.float32))
    (Path(out) / "pieces.json").write_text(json.dumps([t for t, _ in docs]), encoding="utf-8")
    del model
    torch.cuda.empty_cache()
    model32, load32_s = load(cs, model_dir, "cuda", "float32")
    t0 = time.time()
    v32, used32 = encode_halving(cs, model32, docs, largest)
    build32_s = time.time() - t0
    log(f"f32 build {build32_s:.1f} s at batch {used32}")
    cos = np.sum(np.asarray(v16) * np.asarray(v32), axis=1)  # both normalised
    return {
        "files": len(files), "binary_skipped": skipped, "pieces": len(docs), "tokens": int(sum(lengths)),
        "longest_piece_tokens": int(max(lengths)), "median_piece_tokens": int(statistics.median(lengths)),
        "load_seconds_bf16": round(load_s, 2), "batches_on_longest_pieces": batches, "batch_used_bf16": used16, "batch_used_f32": used32,
        "card_limit_gb": round(min(CARD_LIMIT, total) / 2**30, 1),
        "build_seconds_bf16": round(build_s, 1), "pieces_per_second_bf16": round(len(docs) / build_s, 1),
        "tokens_per_second_bf16": round(sum(lengths) / build_s), "peak_torch_mb_bf16": round(peak_mb),
        "nvidia_smi_pid_mb": smi.strip(), "question_seconds_median": round(statistics.median(times), 4),
        "question_seconds_max": round(max(times), 4),
        "load_seconds_f32": round(load32_s, 2), "build_seconds_f32_gpu": round(build32_s, 1),
        "cosine_bf16_vs_f32": {"min": round(float(cos.min()), 5), "p1": round(float(np.percentile(cos, 1)), 5),
                               "median": round(float(np.median(cos)), 5)},
    }


def gpu_fixed(cs, repo, model_dir, batch):
    """A whole bfloat16 build on the card at one fixed batch, under the same card limit: is a fixed batch of 1
    close enough to the fastest batch to drop the batch probe from the build?"""
    import torch
    total = torch.cuda.get_device_properties(0).total_memory
    torch.cuda.set_per_process_memory_fraction(min(1.0, CARD_LIMIT / total))
    model, load_s = load(cs, model_dir, "cuda", "bfloat16")
    files, skipped, docs, lengths = all_pieces(cs, model, repo)
    log(f"{len(docs)} pieces, {sum(lengths)} tokens")
    torch.cuda.reset_peak_memory_stats()
    t0 = time.time()
    cs.encode(model, cs.CFG, docs, "doc", batch)
    torch.cuda.synchronize()
    build_s = time.time() - t0
    log(f"bf16 build {build_s:.1f} s at batch {batch}")
    return {"batch": batch, "pieces": len(docs), "tokens": int(sum(lengths)), "build_seconds_bf16": round(build_s, 1),
            "pieces_per_second_bf16": round(len(docs) / build_s, 1),
            "peak_torch_mb_bf16": round(torch.cuda.max_memory_allocated() / 2**20)}


def below_normal_priority():
    if sys.platform == "win32":
        import ctypes
        ctypes.windll.kernel32.SetPriorityClass(ctypes.windll.kernel32.GetCurrentProcess(), 0x4000)


def cpu(cs, repo, model_dir, threads, cap):
    import torch
    below_normal_priority()
    torch.set_num_threads(threads)
    model, load_s = load(cs, model_dir, "cpu", "float32")
    files, skipped, docs, lengths = all_pieces(cs, model, repo)
    order = list(range(len(docs)))
    random.Random(0).shuffle(order)  # any fixed order; the seed only makes the run repeatable
    done, tokens, t0 = 0, 0, time.time()
    for i in order:
        if time.time() - t0 > cap:
            break
        cs.encode(model, cs.CFG, [docs[i]], "doc", 1)
        done += 1
        tokens += lengths[i]
    spent = time.time() - t0
    query = cs.query_encoder(model)
    query(QUESTIONS[0])
    times = []
    for q in QUESTIONS:
        t1 = time.time()
        query(q)
        times.append(time.time() - t1)
    return {
        "threads": threads, "cap_seconds": cap, "load_seconds_f32": round(load_s, 2),
        "pieces_done": done, "pieces_total": len(docs), "tokens_done": tokens, "tokens_total": int(sum(lengths)),
        "seconds": round(spent, 1), "tokens_per_second_f32": round(tokens / spent, 1),
        "estimated_whole_build_minutes": round(sum(lengths) / (tokens / spent) / 60, 1),
        "question_seconds_median": round(statistics.median(times), 3),
    }


if __name__ == "__main__":
    mode, repo, tools, model_dir, out = sys.argv[1:6]
    sys.path.insert(0, tools)
    import code_search as cs
    Path(out).mkdir(parents=True, exist_ok=True)
    watch_free_memory()
    if mode == "gpu":
        result = gpu(cs, repo, model_dir, out)
    elif mode == "gpu-fixed":
        result = gpu_fixed(cs, repo, model_dir, int(sys.argv[6]))
    else:
        result = cpu(cs, repo, model_dir, int(sys.argv[6]), int(sys.argv[7]))
    print(json.dumps(result, indent=1))
