"""Release 11 design, measurement 7: how long Windows refuses to read CURRENT while another process replaces it.

    python -I measure-current.py <empty folder> <seconds>

Runs a writer and a reader process side by side for <seconds>, in <empty folder>. The writer switches CURRENT the
way Motoko's publish does (write CURRENT.<name>.tmp, then os.replace onto CURRENT, retrying a refusal every 1 ms);
the reader reads CURRENT the way Motoko's current() does (read_text, retrying a refusal every 1 ms). Each side
records every refusal spell: from its first refused try to the try that worked. Prints one JSON object: how many
replaces and reads were done, and for each side the number of spells and their longest, 99th percentile and median
length in milliseconds, plus any other error seen. Writes only inside <empty folder>.
"""
import json
import os
import statistics
import subprocess
import sys
import time
from pathlib import Path


def spells_summary(spells):
    ms = sorted(s * 1000 for s in spells)
    if not ms:
        return {"spells": 0}
    return {"spells": len(ms), "longest_ms": round(ms[-1], 3), "p99_ms": round(ms[int(0.99 * (len(ms) - 1))], 3),
            "median_ms": round(statistics.median(ms), 3)}


def retrying(fn, spells, other, missing=None):
    """Retries a refusal (PermissionError), and, when `missing` is a list, a file not found, recording each spell in
    its own list: on 2026-12-06 a second run found the reader saw CURRENT missing 10,408 times, the first run never."""
    first, kind = None, None
    while True:
        try:
            out = fn()
            if first is not None:
                (spells if kind is PermissionError else missing).append(time.perf_counter() - first)
            return out
        except PermissionError:
            if first is None:
                first, kind = time.perf_counter(), PermissionError
            time.sleep(0.001)
        except FileNotFoundError:
            if missing is None:
                raise
            if first is None:
                first, kind = time.perf_counter(), FileNotFoundError
            time.sleep(0.001)
        except OSError as e:  # anything else is recorded, not retried
            key = f"{type(e).__name__} {getattr(e, 'winerror', None) or e.errno}"
            other[key] = other.get(key, 0) + 1
            return None


def writer(folder, seconds):
    folder = Path(folder)
    spells, other, n = [], {}, 0
    end = time.perf_counter() + seconds
    while time.perf_counter() < end:
        name = f"gen-{n:08d}"
        tmp = folder / f"CURRENT.{name}.tmp"
        tmp.write_text(name, encoding="utf-8")
        retrying(lambda: os.replace(tmp, folder / "CURRENT"), spells, other)
        n += 1
    return {"replaces": n, **spells_summary(spells), "other_errors": other}


def reader(folder, seconds):
    path = Path(folder) / "CURRENT"
    spells, missing, other, n, bad = [], [], {}, 0, 0
    end = time.perf_counter() + seconds
    while time.perf_counter() < end:
        text = retrying(lambda: path.read_text(encoding="utf-8").strip(), spells, other, missing)
        n += 1
        if text is not None and not text.startswith("gen-"):
            bad += 1  # a read that saw a half-written file
    return {"reads": n, "torn_reads": bad, **spells_summary(spells), "not_found": spells_summary(missing),
            "other_errors": other}


if __name__ == "__main__":
    if sys.argv[1] in ("writer", "reader"):
        role, folder, seconds = sys.argv[1], sys.argv[2], float(sys.argv[3])
        print(json.dumps((writer if role == "writer" else reader)(folder, seconds)))
        sys.exit(0)
    folder, seconds = sys.argv[1], sys.argv[2]
    Path(folder).mkdir(parents=True, exist_ok=True)
    if any(Path(folder).iterdir()):
        sys.exit(f"{folder} is not empty")
    (Path(folder) / "CURRENT").write_text("gen-start", encoding="utf-8")
    me = [sys.executable, "-I", __file__]
    procs = {r: subprocess.Popen(me + [r, folder, seconds], stdout=subprocess.PIPE, text=True)
             for r in ("writer", "reader")}
    out = {r: json.loads(p.communicate()[0]) for r, p in procs.items()}
    out["seconds"] = float(seconds)
    print(json.dumps(out, indent=1))
