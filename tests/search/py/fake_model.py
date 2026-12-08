"""Test-only stand-in for EmbeddingGemma 2, its tokenizer and PyTorch's card (release 11 plan, step 5), for
tests/search/py/test_build.py. Nothing here loads PyTorch or a model, and nothing touches a real graphics card.

- Vectors are worked out from each input's text, WIDTH numbers, and returned as Python lists of floats, not numpy
  float32, so a build that stored them unconverted would be caught.
- The tokenizer counts words (runs of non-space) and reports each one's offsets. It can be set to count a title as a
  given number of tokens, to count some titles as the whole LIMIT, to count extra tokens where a title and a text are
  joined, and to change the offsets it reports (to report one twice, for one).
- Switches: out of memory while loading or while encoding, for a (device, precision); a load that fails for another
  reason; an error at the n-th encode; a call after each piece (the pause point between pieces).
- The card: total, free and held, in bytes. A model loaded on the card takes MODEL of the free memory, of which PyTorch
  counts only MODEL - UNCOUNTED as held, so the numbers before and after a load give different budgets.
- `events` records what happened, in order: ("budget", bytes), ("load", device, precision), ("encode", device,
  precision, input), ("release",) and ("cpu rule",).

Run as a script, it is a second process that builds with the fake, on a machine with no card, and stops at a named
point, where the test kills it outright:

    python -I -B fake_model.py <point> <index folder> <lock file> <project root> <n>

- mid-record: writes n whole records to the journal, then half of the next one.
- after-marker: finishes the version, its completion marker included, and stops before publishing it.
Each prints "at <point> <version name>" and waits for its input to close.
"""
import hashlib
import importlib.util
import os
import re
import sys
from pathlib import Path

sys.dont_write_bytecode = True  # no search/__pycache__ (see test_copied.py)
_CODE = Path(__file__).resolve().parents[3] / "search" / "code_search.py"
_spec = importlib.util.spec_from_file_location("code_search", _CODE)
cs = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(cs)

WIDTH = 4  # a stand-in model's width: any small number does
GIB = 2**30
MODEL = GIB  # what a stand-in model takes on the stand-in card: any size well under its free memory does
UNCOUNTED = 64 * 2**20  # of which PyTorch's count does not show this much: any part of MODEL does
WORD = re.compile(r"\S+")
JOIN = " | text: "  # where the copied doc wording joins a title and a text


class OutOfMemory(Exception):
    """Stands in for torch.OutOfMemoryError."""


def vector(text):
    """The stand-in vector of an input: WIDTH Python floats worked out from its text."""
    digest = hashlib.sha256(text.encode("utf-8")).digest()
    return [digest[i] / 255 + 0.1 for i in range(WIDTH)]


class Tokenizer:
    def __init__(self):
        self.title_cost = None  # tokens a "title: ... | text: " head counts as; None counts its words
        self.long_titles = set()  # titles that count as the whole LIMIT
        self.join_extra = 0  # tokens counted where a title and a non-empty text are joined
        self.alter = None  # changes the offsets reported for a text

    def __call__(self, text, add_special_tokens=True, return_offsets_mapping=False):
        head, joint, body = text.partition(JOIN)
        if text.startswith("title: ") and joint:
            title = head[len("title: "):]
            if title in self.long_titles:
                cost = cs.LIMIT
            elif self.title_cost is not None:
                cost = self.title_cost
            else:
                cost = len(WORD.findall(head + joint))
            return {"input_ids": [0] * (cost + len(WORD.findall(body)) + (self.join_extra if body else 0))}
        offsets = [m.span() for m in WORD.finditer(text)]
        if self.alter is not None:
            offsets = self.alter(offsets)
        out = {"input_ids": [0] * len(offsets)}
        if return_offsets_mapping:
            out["offset_mapping"] = offsets
        return out


class Model:
    def __init__(self, fake, device, precision):
        self.fake, self.device, self.precision, self.tokenizer = fake, device, precision, fake.tokenizer

    def get_embedding_dimension(self):
        return WIDTH

    def encode(self, texts, batch_size, normalize_embeddings):
        return self.fake.encode(self, texts)


class Fake:
    def __init__(self, device="cuda", bfloat16=True, card=(12 * GIB, 10 * GIB, 0)):
        self.found = {"device": device, "bfloat16": bfloat16}
        self.card = list(card) if card is not None and device == "cuda" else None
        self.tokenizer = Tokenizer()
        self.events = []
        self.oom_load, self.oom_encode = set(), set()
        self.fail_load = False
        self.fail_at = None
        self.between = None
        self.cpu_note = None  # what the CPU rule answers: None, or why the priority could not be lowered
        self.encodes = 0

    def hooks(self):
        """The names in code_search.py this fake stands in for."""
        return {"machine": self.machine, "_card": self.read_card, "_set_budget": self.set_budget, "_load": self.load,
                "_no_room": self.no_room, "_release": self.release, "_cpu_rule": self.cpu_rule}

    def machine(self):
        return dict(self.found)

    def read_card(self):
        return None if self.card is None else tuple(self.card)

    def set_budget(self, budget, total):
        self.events.append(("budget", budget))

    def load(self, folder, device, precision):
        if self.fail_load:
            raise RuntimeError("a stand-in for a model that cannot be loaded")
        if (device, precision) in self.oom_load:
            raise OutOfMemory(f"a stand-in for no room loading in {precision} on {device}")
        if device == "cuda" and self.card is not None:
            self.card[1] -= MODEL
            self.card[2] += MODEL - UNCOUNTED
        self.events.append(("load", device, precision))
        return Model(self, device, precision)

    def no_room(self, err):
        return isinstance(err, OutOfMemory)

    def release(self):
        self.events.append(("release",))

    def cpu_rule(self):
        self.events.append(("cpu rule",))
        return self.cpu_note

    def encode(self, model, texts):
        self.encodes += 1
        if self.fail_at == self.encodes:
            raise RuntimeError("a stand-in for a build that ends with an error")
        if (model.device, model.precision) in self.oom_encode:
            raise OutOfMemory(f"a stand-in for no room encoding in {model.precision} on {model.device}")
        for text in texts:
            self.events.append(("encode", model.device, model.precision, text))
        out = [vector(text) for text in texts]
        if self.between is not None:
            self.between()
        return out

    def encoded(self, precision=None):
        """The inputs encoded so far, in order, in `precision` if given."""
        return [e[3] for e in self.events if e[0] == "encode" and precision in (None, e[2])]


def stop(point, name):
    print("at", point, name, flush=True)
    sys.stdin.read()
    os._exit(0)  # never goes on to write anything more


def main(point, index, lock, root, n):
    fake = Fake(device="cpu", bfloat16=False)
    for name, value in fake.hooks().items():
        setattr(cs, name, value)
    files = [(os.path.join(root, name), name) for name in sorted(os.listdir(root))]
    if point == "mid-record":
        add, added = cs.Journal.add, [0]

        def cut(journal, key, vector):
            if added[0] == n:
                whole = cs._record(key, vector)
                journal.file.write(whole[: len(whole) // 2])
                journal.file.flush()
                stop(point, journal.name)
            add(journal, key, vector)
            added[0] += 1

        cs.Journal.add = cut
    else:
        cs.publish = lambda index, name: stop(point, name)
    cs.build(index, lock, root, files, None, cs.Models(os.path.join(root, "no-model")))
    sys.exit(f"{point}: the stop was never reached")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], int(sys.argv[5]))
