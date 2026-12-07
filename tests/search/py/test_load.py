"""The model's load takes the text route only, and the installer's check asks for that route's token ids (the
model-load investigation of 2026-12-08 and the user's answers after it: "Text-only workaround" and "Add it").

sentence-transformers 6.3.0 always builds the model's whole processor, whose picture and video parts need Pillow and
torchvision, which search/uv.lock does not hold. search/code_search.py's _load hands it the plain tokenizer in the
processor's place and keeps only the plain-text route, which adds <bos> and <eos>; the chat-template route a bare
tokenizer would otherwise take adds neither, and the scores fell from 0.72 to 0.48. PyTorch, sentence-transformers and
transformers are stood in for here by modules of the test's own, so nothing is loaded; the real load's vectors were
measured equal to the full processor's in the investigation and on the real install.
"""
import importlib.util
import sys
import types
import unittest
from pathlib import Path
from unittest import mock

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
        imported (transformer.py:20 and 913-917), with the hub's keyword arguments."""

        def __init__(self, folder, **kwargs):
            seen["model"] = (folder, kwargs)
            self.modules = [Module(transformer.AutoProcessor.from_pretrained(folder, revision=None, token=None))]
            self.max_seq_length = None

        def __getitem__(self, i):
            return self.modules[i]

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


class SampleIds(unittest.TestCase):
    def test_the_check_tokenizes_one_short_input_as_the_text_route_does(self):
        fakes, seen = stand_ins()
        with mock.patch.dict(sys.modules, fakes):
            ids = cs.sample_ids(FOLDER)
        [tok] = seen["tokenizers"]
        self.assertEqual(tok.folder, FOLDER)
        # sentence-transformers' text route calls the tokenizer with these (transformer.py:1304-1305).
        [(text, kwargs)] = tok.calls
        self.assertEqual(kwargs, {"padding": True, "truncation": "longest_first"})
        self.assertTrue(text.startswith("task: code retrieval | query: "))
        self.assertEqual(ids[0], 2)
        self.assertEqual(ids[-1], 1)
        self.assertTrue(all(type(i) is int for i in ids))

    def test_the_check_loads_no_model(self):
        fakes, seen = stand_ins()
        with mock.patch.dict(sys.modules, fakes):
            cs.sample_ids(FOLDER)
        self.assertNotIn("model", seen)


if __name__ == "__main__":
    unittest.main()
