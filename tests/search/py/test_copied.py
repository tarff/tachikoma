"""Release 11 step 2: the parts of search/code_search.py copied from Motoko are Motoko's, byte for byte.

Each copied block follows one marker line, "# copied unchanged from Motoko tools/code_search.py:A-B (Motoko d455a5d)",
and is the B-A+1 lines after it. Lines are compared without their endings, since a Windows checkout gives CRLF.
"""
import hashlib
import importlib.util
import re
import subprocess
import sys
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
OURS = REPO / "search" / "code_search.py"
# Motoko's own repo, when it sits beside this one, as on the machine the copy was made on
MOTOKO = REPO.parent / "Motoko" / "tools" / "code_search.py"

# SHA-256 of each copied block (its lines, each ended by "\n"), taken from Motoko's tools/code_search.py at
# its commit d455a5d when the copy was made, 2026-12-06. Keyed by the block's first and last line there.
COPIED = {
    (29, 29): "32af8c936a90bffcd5a361a075392e50f32d373bfe1724ee0d4eb58113c89b69",  # LIMIT
    (31, 41): "7c1d3b105a5191cb1a0fbf57fba73e6178c6b48efeac54eb66ea6599bf6ef902",  # MODELS, CFG
    (42, 42): "bcffc232b95eb0229f58518c2a12b0ad63fd08d3e0d8e9ccc6998aa1942bba6a",  # RESULTS
    (73, 101): "eb1e3c7205511b9774ff2d09fd6cc6ab87b336175e9839837b55e6e250fb96ad",  # line_ranges
    (104, 117): "3b5659b5e438cdb894fc724a77f57dba514d1a9992e387092d74c88f2b7f500e",  # pieces
    (120, 137): "8cfeb52e9b89c3283070ebe5dddfef99d04f3197f9e8c2888d62173db75c0a64",  # fit
    (140, 144): "d74deedc5f2fb4bcbea2b1479e9f4d039cbb2e686bb6d6fdc8097e2956a52341",  # doc_input
    (147, 153): "810ed51ba8ce9a95bcbbd008d13ad67c939ee587d7c6a4a0d858e63b65ec0182",  # encode
    (166, 168): "2abc7335018db8ca0b7e582f594e2373b31a72157df403e8f7f4c750b9b7ef86",  # to_encode
    (171, 184): "ba6e543b82f0c81fd5cf1bffd9114f948692f3e32810417d356c157fe8e53758",  # rank
}
MARKER = re.compile(r"# copied unchanged from Motoko tools/code_search\.py:(\d+)(?:-(\d+))? \(Motoko d455a5d\)")


def lines_of(path):
    return path.read_text(encoding="utf-8").replace("\r\n", "\n").split("\n")


def digest(block):
    return hashlib.sha256("".join(line + "\n" for line in block).encode("utf-8")).hexdigest()


def copied_blocks(lines):
    """{(first, last) in Motoko's file: the lines after that marker in ours}, and any range marked twice."""
    blocks, twice = {}, []
    for i, line in enumerate(lines):
        m = MARKER.fullmatch(line)
        if m:
            first = int(m[1])
            last = int(m[2] or m[1])
            if (first, last) in blocks:
                twice.append((first, last))
            blocks[(first, last)] = lines[i + 1:i + 1 + last - first + 1]
    return blocks, twice


def problems(lines):
    """What is wrong with the copied blocks in these lines; empty when every block is exactly as copied."""
    blocks, twice = copied_blocks(lines)
    out = [f"lines {r} marked more than once" for r in twice]
    out += [f"lines {r} not copied" for r in COPIED if r not in blocks]
    out += [f"lines {r} marked but not expected" for r in blocks if r not in COPIED]
    out += [f"lines {r} differ from Motoko's" for r, block in blocks.items() if r in COPIED and digest(block) != COPIED[r]]
    return out


def load():
    sys.dont_write_bytecode = True  # no search/__pycache__, which the package's "files" entry would ship
    spec = importlib.util.spec_from_file_location("code_search", OURS)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class CopiedTest(unittest.TestCase):
    def test_every_copied_block_has_motokos_hash(self):
        self.assertEqual(problems(lines_of(OURS)), [])

    def test_a_one_byte_change_in_a_copied_block_is_caught(self):
        lines = lines_of(OURS)
        blocks, _ = copied_blocks(lines)
        start = next(i for i, line in enumerate(lines) if MARKER.fullmatch(line) and "120-137" in line) + 1
        self.assertEqual(lines[start:start + 18], blocks[(120, 137)])
        changed = list(lines)
        changed[start + 4] = changed[start + 4].replace("tok", "toj", 1)  # "tok = model.tokenizer", one byte
        self.assertNotEqual(changed[start + 4], lines[start + 4])
        self.assertEqual(problems(changed), ["lines (120, 137) differ from Motoko's"])

    @unittest.skipUnless(MOTOKO.is_file(), "Motoko's tools/code_search.py is not beside this repo")
    def test_copied_blocks_equal_motokos_file(self):
        motoko = lines_of(MOTOKO)
        blocks, _ = copied_blocks(lines_of(OURS))
        for (first, last), block in blocks.items():
            with self.subTest(lines=(first, last)):
                self.assertEqual(block, motoko[first - 1:last])
                self.assertEqual(digest(motoko[first - 1:last]), COPIED[(first, last)])

    def test_loads_without_pytorch_sentence_transformers_or_mcp(self):
        code = ("import importlib.util, sys; spec = importlib.util.spec_from_file_location('code_search', sys.argv[1]); "
                "spec.loader.exec_module(importlib.util.module_from_spec(spec)); "
                "print(sorted(m for m in ('torch', 'sentence_transformers', 'transformers', 'mcp') if m in sys.modules))")
        out = subprocess.run([sys.executable, "-I", "-B", "-c", code, str(OURS)], capture_output=True, text=True)
        self.assertEqual((out.returncode, out.stdout.strip(), out.stderr), (0, "[]", ""))


class EncoderTest(unittest.TestCase):
    def test_encoder_is_model_revision_rules_version_and_precision(self):
        cs = load()
        self.assertEqual(cs.encoder("bfloat16"), {"model": "google/embeddinggemma-2",
                                                  "revision": "914f7f89142e33e77833254d9c9b90c3cef7303b",
                                                  "rules": cs.RULES_VERSION, "precision": "bfloat16"})

    def test_encoder_takes_model_and_revision_from_the_copied_entry(self):
        cs = load()
        e = cs.encoder("float32")
        self.assertEqual((e["model"], e["revision"]), (cs.CFG["name"], cs.CFG["revision"]))

    def test_precision_is_part_of_the_encoder(self):
        cs = load()
        self.assertNotEqual(cs.encoder("bfloat16"), cs.encoder("float32"))

    def test_rules_version_is_a_non_empty_label(self):
        cs = load()
        self.assertIsInstance(cs.RULES_VERSION, str)
        self.assertTrue(cs.RULES_VERSION.strip())


if __name__ == "__main__":
    unittest.main()
