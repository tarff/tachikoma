"""Test-only helper for tests/search/py/test_store.py and tests/search/lockPair.test.ts: a second process that takes
the build lock, writes an index version with search/code_search.py, and stops at a named point, where the test kills
it outright.

    python -I -B killed_writer.py <point> <index folder> <lock file> <pieces>

- hold: takes the lock and prints "took", or prints "busy" and ends. Holding it, it lets go when a "release" line
  comes in (printing "released") and runs until its input closes, as tests/memory/oslock-child.ts does.
- mid-record: takes the lock, writes <pieces> whole records to a new version's journal, then half of the next one.
- after-marker: takes the lock and writes a finished version of <pieces> pieces, its completion marker included.
- after-switch: does the same and publishes it, and stops once CURRENT names it, before the "published" note.
Each of the last three then prints "at <point> <version name>" and waits for its input to close.
"""
import hashlib
import importlib.util
import os
import sys
from pathlib import Path

import numpy as np

sys.dont_write_bytecode = True  # no search/__pycache__ (see test_copied.py)
_CODE = Path(__file__).resolve().parents[3] / "search" / "code_search.py"
_spec = importlib.util.spec_from_file_location("code_search", _CODE)
cs = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(cs)

WIDTH = 4  # a stand-in model's width: any small number does
ENCODER = cs.encoder("bfloat16")


def piece(i):
    """Piece i's key and vector, the same in every process."""
    return hashlib.sha256(f"piece {i}".encode("utf-8")).hexdigest(), [i + k / 4 for k in range(WIDTH)]


def part(i):
    return {"file": f"src/f{i}.py", "first": 1, "last": 2, "key": piece(i)[0]}


def stop(point, name):
    print("at", point, name, flush=True)
    sys.stdin.read()
    os._exit(0)  # never goes on to write anything more


def main(point, index, lock_path, n):
    lock = cs.try_lock(lock_path)
    if point == "hold":
        print("took" if lock else "busy", flush=True)
        if lock:
            for line in sys.stdin:
                if line.strip() == "release":
                    lock.close()
                    print("released", flush=True)
        return
    if lock is None:
        sys.exit("busy")
    journal = cs.start(index, ENCODER, False, WIDTH)
    for i in range(n):
        journal.add(*piece(i))
    if point == "mid-record":
        whole = cs._record(*piece(n))
        journal.file.write(whole[: len(whole) // 2])
        journal.file.flush()
        stop(point, journal.name)
    journal.finish(np.array([piece(i)[1] for i in range(n)], dtype=np.float32), [part(i) for i in range(n)])
    if point == "after-marker":
        stop(point, journal.name)
    cs._write_note = lambda index: stop(point, journal.name)
    cs.publish(index, journal.name)
    sys.exit(f"{point}: the note was never reached")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]))
