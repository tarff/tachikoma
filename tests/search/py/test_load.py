"""The model's load takes the text route only, and the installer's check loads the model that way and encodes one
question (the model-load investigation of 2026-12-08 and the user's answers after it: "Text-only workaround", "Add it"
and, after the fix's review, "Load and encode once").

sentence-transformers 6.3.0 always builds the model's whole processor, whose picture and video parts need Pillow and
torchvision, which search/uv.lock does not hold. search/code_search.py's _load hands it the plain tokenizer in the
processor's place and keeps only the plain-text route, which adds <bos> and <eos>; the chat-template route a bare
tokenizer would otherwise take adds neither, and the scores fell from 0.72 to 0.48. PyTorch, sentence-transformers and
transformers are stood in for here by modules of the test's own, so nothing is loaded; the real load's vectors were
measured equal to the full processor's in the investigation and on the real install.
"""
import importlib.util
import math
import sys
import types
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

CODE = Path(__file__).resolve().parents[3] / "search" / "code_search.py"
FOLDER = "C:/a made-up model folder"


def load(path, name):
    sys.dont_write_bytecode = True  # no search/__pycache__ (see test_copied.py)
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cs = load(CODE, "code_search")

TEXT = {"method": "forward", "method_output_name": "last_hidden_state"}
# The model's own modality config (its sentence_bert_config.json), with the "message" route a text is sent down when
# it is there (sentence-transformers 6.3.0, transformer.py:1407-1408).
SAVED = {"text": TEXT, "image": dict(TEXT), "audio": dict(TEXT), "video": dict(TEXT),
         "message": {**TEXT, "format": "structured"}}


class Tokenizer:
    """Stands in for the model's GemmaTokenizer: records how it is called; adds <bos> (2) and <eos> (1) as the real one
    does when called on a text (the model's tokenizer.json, its post-processor)."""

    def __init__(self, folder, kwargs):
        self.folder, self.kwargs, self.calls = folder, kwargs, []

    def __call__(self, text, **kwargs):
        self.calls.append((text, kwargs))
        return {"input_ids": [2, *range(100, 100 + len(text.split())), 1]}


def stand_ins():
    """Stand-in modules for torch, transformers and the parts of sentence-transformers _load uses, and what they saw."""
    seen = {"tokenizers": []}

    class AutoTokenizer:
        @staticmethod
        def from_pretrained(folder, **kwargs):
            tok = Tokenizer(folder, kwargs)
            seen["tokenizers"].append(tok)
            return tok

    class AutoProcessor:
        """The full processor: what failed on the real install."""

        @staticmethod
        def from_pretrained(folder, **kwargs):
            raise ValueError("Could not load any image processor class (a stand-in for the real failure)")

    transformer = types.ModuleType("sentence_transformers.base.modules.transformer")
    transformer.AutoProcessor = AutoProcessor

    class Module:
        def __init__(self, processor):
            self.processor = processor
            self.modality_config = {k: dict(v) for k, v in SAVED.items()}
            self.input_formatter = types.SimpleNamespace(supported_modalities=list(SAVED))

    class SentenceTransformer:
        """Builds its first module as sentence-transformers does: the processor from the name its transformer module
        imported (transformer.py:20 and 913-917), with the hub's keyword arguments. Its encode turns each text into
        ids by its preprocess (sentence_transformer/model.py:969), down the "message" route while that route is there
        (transformer.py:1407-1408: the chat template, no markers) and else down the text route (:1304-1305)."""

        def __init__(self, folder, **kwargs):
            seen["model"] = (folder, kwargs)
            self.modules = [Module(transformer.AutoProcessor.from_pretrained(folder, revision=None, token=None))]
            self.max_seq_length = None

        def __getitem__(self, i):
            return self.modules[i]

        def preprocess(self, inputs, prompt=None):
            seen.setdefault("preprocess", []).append((list(inputs), prompt))
            first = self.modules[0]
            rows = [first.processor(t, padding=True, truncation="longest_first")["input_ids"] for t in inputs]
            if "message" in first.modality_config:
                rows = [row[1:-1] for row in rows]
            return {"input_ids": np.array(rows)}

        def encode(self, texts, batch_size, normalize_embeddings):
            seen.setdefault("encode", []).append((list(texts), batch_size, normalize_embeddings))
            for t in texts:
                self.preprocess([t])
            vector = np.array([3.0, 4.0], dtype=np.float32) / (5 if normalize_embeddings else 1)
            return np.stack([vector] * len(texts))

        def get_embedding_dimension(self):
            return 2

    torch = types.ModuleType("torch")
    torch.bfloat16, torch.float32 = "bf16 dtype", "fp32 dtype"
    st = types.ModuleType("sentence_transformers")
    st.SentenceTransformer = SentenceTransformer
    base = types.ModuleType("sentence_transformers.base")
    modules = types.ModuleType("sentence_transformers.base.modules")
    st.base, base.modules, modules.transformer = base, modules, transformer
    tf = types.ModuleType("transformers")
    tf.AutoTokenizer = AutoTokenizer
    fakes = {"torch": torch, "sentence_transformers": st, "sentence_transformers.base": base,
             "sentence_transformers.base.modules": modules, "sentence_transformers.base.modules.transformer": transformer,
             "transformers": tf}
    return fakes, seen


class Load(unittest.TestCase):
    def test_the_processor_is_the_plain_tokenizer_and_only_the_text_route_is_kept(self):
        fakes, seen = stand_ins()
        for device, precision in (("cuda", "bfloat16"), ("cpu", "float32"), ("mps", "float32")):
            with self.subTest(device=device), mock.patch.dict(sys.modules, fakes):
                model = cs._load(FOLDER, device, precision)
                first = model[0]
                # The plain tokenizer, built from the model's folder with the hub's keyword arguments passed on.
                self.assertIs(first.processor, seen["tokenizers"][-1])
                self.assertEqual((first.processor.folder, first.processor.kwargs),
                                 (FOLDER, {"revision": None, "token": None}))
                # Only the plain-text route, whose tokenizer call adds <bos> and <eos>.
                self.assertEqual(first.modality_config, {"text": TEXT})
                self.assertEqual(first.input_formatter.supported_modalities, ["text"])
                # As before: the device, the precision, the text part only, the sequence limit.
                self.assertEqual(seen["model"], (FOLDER, {
                    "device": device, "config_kwargs": {"vision_config": None, "audio_config": None},
                    "model_kwargs": {"torch_dtype": f"{'bf16' if precision == 'bfloat16' else 'fp32'} dtype"}}))
                self.assertEqual(model.max_seq_length, cs.LIMIT)


class Check(unittest.TestCase):
    def test_the_check_loads_the_model_as_search_does_on_the_processor_in_float32(self):
        fakes, seen = stand_ins()
        with mock.patch.dict(sys.modules, fakes):
            cs.check(FOLDER)
        self.assertEqual(seen["model"], (FOLDER, {
            "device": "cpu", "config_kwargs": {"vision_config": None, "audio_config": None},
            "model_kwargs": {"torch_dtype": "fp32 dtype"}}))

    def test_the_check_gives_the_ids_its_encode_made_and_the_vector_s_width_and_length(self):
        fakes, seen = stand_ins()
        with mock.patch.dict(sys.modules, fakes):
            got = cs.check(FOLDER)
        # One query, encoded as search encodes a question; the ids are the ones its encode's preprocess made for it.
        [(texts, batch, normalized)] = seen["encode"]
        self.assertEqual((len(texts), batch, normalized), (1, 1, True))
        self.assertTrue(texts[0].startswith("task: code retrieval | query: "))
        self.assertEqual(seen["preprocess"][0], (texts, None))
        self.assertTrue(all(p == (texts, None) for p in seen["preprocess"]))
        [tok] = seen["tokenizers"]
        self.assertEqual(got["ids"], tok(texts[0])["input_ids"])
        self.assertEqual((got["ids"][0], got["ids"][-1]), (2, 1))
        self.assertTrue(all(type(i) is int for i in got["ids"]))
        self.assertEqual((got["width"], got["dimension"]), (2, 2))
        self.assertTrue(math.isclose(got["length"], 1.0, rel_tol=1e-6))
        self.assertTrue(all(type(got[k]) is int for k in ("width", "dimension")))
        self.assertIs(type(got["length"]), float)


if __name__ == "__main__":
    unittest.main()
