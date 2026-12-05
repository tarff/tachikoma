"""Release 11 design, measurement 3: does EmbeddingGemma 2 find the right TypeScript file for real questions?

    python -I measure-search.py <repo> <motoko tools dir> <model dir> <questions.yaml> <out dir>

Indexes every text file of <repo> at the commit questions.yaml names (read with git, so the working folder and any
later commits play no part), split and encoded by Motoko's own functions as release 11 will, in bfloat16 on the card,
one piece at a time (measurement 2). Then ranks every file for each question as Motoko's search does (a file scores
its best piece) and records where its answers come: for a T question the first answer ending in .ts (the main
score) and the first answer of any kind; for a D question the first answer of any kind (the questions' header).

Prints one JSON object of results and writes it, with every question's top 10, to <out dir>; writes nothing into
<repo>.
"""
import importlib.util
import json
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
import yaml

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("measure_speed", HERE / "measure-speed.py")
ms = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ms)

REPO_NAME = "tachikoma"  # the title prefix every piece gets, as in measure-speed.py


def files_at(repo, commit):
    """(repo name, path, text) for every file at commit without a zero byte in its first 8,000 bytes (git's rule)."""
    names = subprocess.run(["git", "-C", str(repo), "ls-tree", "-r", "-z", "--name-only", commit],
                           check=True, capture_output=True).stdout.decode().split("\0")
    out, skipped = [], 0
    for name in filter(None, names):
        data = subprocess.run(["git", "-C", str(repo), "show", f"{commit}:{name}"],
                              check=True, capture_output=True).stdout
        if b"\0" in data[:8000]:
            skipped += 1
            continue
        out.append((REPO_NAME, name, data.decode("utf-8", "replace")))
    return out, skipped


def position(ranked, answers):
    """1-based position of the first file in answers, or None if none of them is in the index."""
    wanted = {f"{REPO_NAME}/{a}" for a in answers}
    return next((i + 1 for i, f in enumerate(ranked) if f in wanted), None)


def counts(positions):
    found = [p for p in positions if p is not None]
    return {"questions": len(positions), "first": sum(p == 1 for p in found), "top_5": sum(p <= 5 for p in found),
            "top_10": sum(p <= 10 for p in found), "positions": positions}


def main(repo, tools, model_dir, questions_file, out):
    import torch
    sys.path.insert(0, tools)
    import code_search as cs
    Path(out).mkdir(parents=True, exist_ok=True)
    ms.watch_free_memory()
    qs = yaml.safe_load(Path(questions_file).read_text(encoding="utf-8"))
    commit = qs["commit"]
    total = torch.cuda.get_device_properties(0).total_memory
    torch.cuda.set_per_process_memory_fraction(min(1.0, ms.CARD_LIMIT / total))
    model, _ = ms.load(cs, model_dir, "cuda", "bfloat16")
    files, skipped = files_at(repo, commit)
    items, _ = cs.pieces(files)
    titles, docs = [], []
    for r, path, first, last, text in items:
        for t, x in cs.fit(model, cs.CFG, [(f"{r}/{path}", text)])[0]:
            titles.append(t)
            docs.append((t, x))
    ms.log(f"{len(files)} files at {commit[:7]}, {len(docs)} pieces")
    t0 = time.time()
    vectors = np.asarray(cs.encode(model, cs.CFG, docs, "doc", 1), dtype=np.float32)
    torch.cuda.synchronize()
    build_s = time.time() - t0
    ms.log(f"built in {build_s:.1f} s")
    parts = [{"file": t, "first": 0, "last": 0} for t in titles]  # file-level ranking only; lines are not judged
    every = len(set(titles))
    query = cs.query_encoder(model)
    rows = []
    for q in qs["questions"]:
        ranked = [hit["file"] for hit in cs.rank(vectors, parts, np.asarray(query(q["question"]), dtype=np.float32),
                                                 every)]
        missing = [a for a in q["answers"] if f"{REPO_NAME}/{a}" not in ranked]
        rows.append({"id": q["id"], "kind": q["kind"],
                     "ts": position(ranked, [a for a in q["answers"] if a.endswith(".ts")]),
                     "any": position(ranked, q["answers"]), "missing_answers": missing, "top_10": ranked[:10]})
    t_rows = [r for r in rows if r["id"].startswith("T")]
    d_rows = [r for r in rows if r["id"].startswith("D")]
    result = {
        "commit": commit, "files": len(files), "binary_skipped": skipped, "pieces": len(docs),
        "build_seconds_bf16": round(build_s, 1),
        "T_main_first_ts_file": counts([r["ts"] for r in t_rows]),
        "T_any_answer": counts([r["any"] for r in t_rows]),
        "T_main_exact": counts([r["ts"] for r in t_rows if r["kind"] == "exact"]),
        "T_main_looser": counts([r["ts"] for r in t_rows if r["kind"] == "looser"]),
        "D_any_answer": counts([r["any"] for r in d_rows]),
        "questions": rows,
    }
    (Path(out) / "search-results.json").write_text(json.dumps(result, indent=1), encoding="utf-8")
    np.save(Path(out) / "vectors-2ac698e-bf16.npy", vectors)
    print(json.dumps({k: v for k, v in result.items() if k != "questions"}, indent=1))


if __name__ == "__main__":
    main(*sys.argv[1:6])
