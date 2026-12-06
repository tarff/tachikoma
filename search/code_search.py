"""Search of the open project by meaning, with EmbeddingGemma 2 (release 11 design,
docs/plans/2026-12-06-tachikoma-release-11-design.md).

Motoko's splitting, encoding and ranking are copied unchanged from Motoko's tools/code_search.py, each block under a
"copied unchanged" line naming its source, so the 2026-10-17 results hold. tests/search/py/test_copied.py checks them
byte for byte. PyTorch, sentence-transformers and the MCP package are imported only inside the functions that use
them, so this file loads with numpy alone.
"""
import ast

import numpy as np

# copied unchanged from Motoko tools/code_search.py:29 (Motoko d455a5d)
LIMIT = 8192  # EmbeddingGemma 2's context, the smallest of the three; used for all

# copied unchanged from Motoko tools/code_search.py:31-41 (Motoko d455a5d)
# from embed_test.py: the EmbeddingGemma 2 entry; name and revision record what <model dir> holds
MODELS = {
    "embeddinggemma-2": {
        "name": "google/embeddinggemma-2", "revision": "914f7f89142e33e77833254d9c9b90c3cef7303b",
        "dtype": "bfloat16",  # card: never float16; bfloat16 or float32
        "config_kwargs": {"vision_config": None, "audio_config": None},  # card: text part only
        "query": lambda q: f"task: code retrieval | query: {q}",
        "doc": lambda title, text: f"title: {title} | text: {text}",
    },
}
CFG = MODELS["embeddinggemma-2"]
# copied unchanged from Motoko tools/code_search.py:42 (Motoko d455a5d)
RESULTS = 10  # user 2026-10-17: "Sure go with 10 then"

# Tachikoma's own: the version of the splitting rules. A label, not a measured figure. Change it whenever the copied
# functions, the title form, how a file's bytes become text, or the handling around the cutting change, so no vector
# made under the old rules is reused (design, "The index").
RULES_VERSION = "1"


def encoder(precision):
    """What an index's vectors were made with: the model's name and revision, the splitting rules' version and the
    precision ("bfloat16" or "float32"; design, "The index" and "Measured" choice 3)."""
    return {"model": CFG["name"], "revision": CFG["revision"], "rules": RULES_VERSION, "precision": precision}


# copied unchanged from Motoko tools/code_search.py:73-101 (Motoko d455a5d)
# from embed_test.py
def line_ranges(path, text):
    """Split a file where it already splits, as 1-based inclusive line ranges covering every line once.
    Python: each top-level function/class (with decorators) is a range, code between them another.
    Markdown: a new range at each heading outside code fences. Anything else, or Python that doesn't
    parse: the whole file."""
    n = len(text.splitlines())
    if n == 0:
        return [], False
    starts = {1}
    failed = False
    if path.endswith(".py"):
        try:
            for node in ast.parse(text).body:
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                    starts.add(min([node.lineno] + [d.lineno for d in node.decorator_list]))
                    if node.end_lineno < n:
                        starts.add(node.end_lineno + 1)
        except (SyntaxError, ValueError):
            failed = True
    elif path.endswith(".md"):
        fenced = False
        for i, line in enumerate(text.splitlines(), 1):
            if line.lstrip().startswith(("```", "~~~")):
                fenced = not fenced
            elif not fenced and line.startswith("#"):
                starts.add(i)
    starts = sorted(starts)
    return [(s, e - 1) for s, e in zip(starts, starts[1:] + [n + 1])], failed


# copied unchanged from Motoko tools/code_search.py:104-117 (Motoko d455a5d)
# from embed_test.py
def pieces(files):
    """(repo, path, first line, last line, text) for every range that isn't blank."""
    out, failed = [], []
    for repo, path, text in files:
        lines = text.splitlines(keepends=True)
        ranges, bad = line_ranges(path, text)
        if bad:
            failed.append(f"{repo}/{path}")
        for a, b in ranges:
            chunk = "".join(lines[a - 1:b])
            if chunk.strip():
                out.append((repo, path, a, b, chunk))
    return out, failed


# copied unchanged from Motoko tools/code_search.py:120-137 (Motoko d455a5d)
# from embed_test.py
def fit(model, cfg, items):
    """Cut any piece whose full input (prompt included) is over LIMIT tokens into consecutive parts that
    fit, at token boundaries in the original text. Returns (title, text) pairs and how many were cut."""
    tok = model.tokenizer
    out, cut = [], 0
    for title, text in items:
        room = LIMIT - len(tok(doc_input(model, cfg, title, ""))["input_ids"])
        offsets = tok(text, add_special_tokens=False, return_offsets_mapping=True)["offset_mapping"]
        if len(offsets) <= room:
            out.append((title, text))
            continue
        cut += 1
        for i in range(0, len(offsets), room):
            part = offsets[i:i + room]
            end = offsets[i + room][0] if i + room < len(offsets) else len(text)
            out.append((title, text[part[0][0]:end]))
    return out, cut


# copied unchanged from Motoko tools/code_search.py:140-144 (Motoko d455a5d)
# from embed_test.py
def doc_input(model, cfg, title, text):
    if "doc" in cfg:
        return cfg["doc"](title, text)
    return (model.prompts.get(cfg["doc_prompt"], "") if cfg["doc_prompt"] else "") + text


# copied unchanged from Motoko tools/code_search.py:147-153 (Motoko d455a5d)
# from embed_test.py
def encode(model, cfg, texts, kind, batch):
    if kind == "query" and "query" in cfg:
        return model.encode([cfg["query"](t) for t in texts], batch_size=batch, normalize_embeddings=True)
    if kind == "query":
        return model.encode(texts, prompt_name=cfg["query_prompt"], batch_size=batch, normalize_embeddings=True)
    return model.encode([doc_input(model, cfg, t, x) for t, x in texts], batch_size=batch, normalize_embeddings=True)


# copied unchanged from Motoko tools/code_search.py:166-168 (Motoko d455a5d)
def to_encode(keys, old):
    """Keys with no vector in the old index, in order, each once."""
    return list(dict.fromkeys(k for k in keys if k not in old))


# copied unchanged from Motoko tools/code_search.py:171-184 (Motoko d455a5d)
def rank(vectors, parts, q, k):
    """Top k files by their best part's score, each with that part's line range."""
    scores = vectors @ q
    file_ids = sorted({p["file"] for p in parts})
    index_of = {f: i for i, f in enumerate(file_ids)}
    piece_file = np.array([index_of[p["file"]] for p in parts])
    best = np.full(len(file_ids), -np.inf)
    np.maximum.at(best, piece_file, scores)
    top = []
    for i in np.argsort(-best, kind="stable")[:k]:
        j = next(j for j in np.flatnonzero(piece_file == i) if scores[j] == best[i])
        top.append({"file": file_ids[i], "first": parts[j]["first"], "last": parts[j]["last"],
                    "score": float(best[i])})
    return top
