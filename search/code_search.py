"""Search of the open project by meaning, with EmbeddingGemma 2 (release 11 design,
docs/plans/2026-12-06-tachikoma-release-11-design.md).

Motoko's splitting, encoding and ranking are copied unchanged from Motoko's tools/code_search.py, each block under a
"copied unchanged" line naming its source, so the 2026-10-17 results hold. tests/search/py/test_copied.py checks them
byte for byte. PyTorch, sentence-transformers and the MCP package are imported only inside the functions that use
them, so this file loads with numpy alone.
"""
import ast
import asyncio
import bisect
import hashlib
import itertools
import json
import os
import re
import sqlite3
import stat
import sys
import threading
import time
import types
from datetime import datetime, timezone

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


# Tachikoma's own from here: index versions on disk (release 11 plan, step 3; design, "The index", "Checked before use",
# "A search", "Old versions" and "Quitting").
#
# In a project's index folder, CURRENT holds the name of the version that is searched, and the note PUBLISHED says an
# index has been published (plan 2b items 15 and 30). Each version is a folder named as Motoko names one. While it is
# built it holds only its journal; a finished version holds its record, its vectors, its list of pieces and its
# completion marker, written last, and the journal is then deleted. A published version also names, in PREVIOUS, the
# version CURRENT named before it, written by publish() before its switch.
CURRENT = "CURRENT"
NOTE = "PUBLISHED"
JOURNAL = "journal"
RECORD = "record.json"
VECTORS = "vectors.npy"
PARTS = "parts.json"
MARKER = "done"
FINISHED = (RECORD, VECTORS, PARTS, MARKER)
PREVIOUS = "previous"
# The exact form of a version's name: "gen-" and the UTC time as Motoko writes it, "%Y%m%dT%H%M%S%fZ"
# (Motoko tools/code_search.py:206), in ASCII digits. Nothing else is ever used as a path.
VERSION = re.compile(r"gen-[0-9]{8}T[0-9]{12}Z")
KEY = re.compile(r"[0-9a-f]{64}")  # a piece's key: a SHA-256, in hex

# Measurement 7 (design, "Measured" 7; scripts/11/measure-current.py): Windows refused CURRENT for at most 278 ms while
# another process replaced it. Reading and replacing CURRENT are retried for five times that, about 1.4 s, the rule
# memory's hub figures follow (src/memory/hub.ts): the user's choice 3 after measurements 4, 5 and 7.
CURRENT_LIMIT = 5 * 0.278
# How often measurement 7 tried a refused CURRENT again (scripts/11/measure-current.py: every 1 ms), the pace at which
# the refusals it timed were seen.
CURRENT_RETRY = 0.001

# Named here so a test can stand in for the clock, the switch and the reading of CURRENT.
_now = time.monotonic
_sleep = time.sleep
_replace = os.replace


class Damaged(Exception):
    """The published index could not be read, or failed its checks (design, "Checked before use" and "A search")."""


class PublishFailed(Exception):
    """CURRENT could not be replaced within CURRENT_LIMIT; the version stays on disk as saved work."""


class _Gone(Exception):
    """The version CURRENT named, or one of its files, is not there or was refused: deleted, or being deleted (Windows
    refuses a file while it is deleted), since CURRENT was read. Its text says which."""


def try_lock(path):
    """Takes the build lock at `path`, or returns None at once when another holds it, in this process or another (plan
    2b item 5). The same lock file, and the same kind of lock, as Node's tryLock (src/memory/oslock.ts): an exclusive
    SQLite transaction, which the system lets go when its holder dies. close() on what it returns lets go."""
    db = sqlite3.connect(path, timeout=0, isolation_level=None)
    try:
        db.execute("BEGIN EXCLUSIVE")
    except sqlite3.OperationalError as err:
        db.close()
        # SQLITE_BUSY, "database is locked": the extended code's low 8 bits, as oslock.ts compares them
        if (getattr(err, "sqlite_errorcode", 0) & 0xFF) == 5:
            return None
        raise
    return db


def _listing(folder):
    """The folder's entries by name, each with its kind as the listing gives it."""
    with os.scandir(folder) as entries:
        return {entry.name: entry for entry in entries}


def _link(entry):
    """A link of any kind; on Windows any reparse point, junctions included. The kind is taken from the listing, as
    Tachikoma's other link-safe code does, since asking about the path itself follows some junctions on Windows."""
    if entry.is_symlink() or entry.is_junction():
        return True
    attributes = getattr(entry.stat(follow_symlinks=False), "st_file_attributes", 0)
    return bool(attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def _real_folder(entry):
    return not _link(entry) and entry.is_dir(follow_symlinks=False)


def _plain_file(entry):
    return not _link(entry) and entry.is_file(follow_symlinks=False)


def _read(folder, name):
    with open(os.path.join(folder, name), "rb") as f:
        return f.read()


def _checked_record(record):
    """The record a version and a journal keep: the encoder (see encoder()) and whether the build is a fallback to
    float32 (plan 2b item 25). Raises Damaged when it is not of that form."""
    used = record.get("encoder") if isinstance(record, dict) else None
    if not (isinstance(used, dict) and set(used) == set(encoder("")) and all(isinstance(v, str) for v in used.values())
            and isinstance(record.get("fallback"), bool)):
        raise Damaged("its record is not of the expected form")
    return {"encoder": used, "fallback": record["fallback"]}


def _read_record(folder):
    """A version's record, read as strict UTF-8, a UTF-8 mark at the start allowed, as Tachikoma's own reader reads it
    (src/search/published.ts; the user's choice at step 12's review): json.loads would also take UTF-16 and UTF-32."""
    return _checked_record(json.loads(_read(folder, RECORD).decode("utf-8-sig")))


def _record(key, vector):
    """One journal record: the key's 32 bytes, the vector in little-endian float32, and a SHA-256 over both."""
    body = bytes.fromhex(key) + np.asarray(vector, dtype="<f4").tobytes()
    return body + hashlib.sha256(body).digest()


class Journal:
    """An unfinished version (design, "A yes is for one encoder"). Its journal only grows: a first line recording the
    encoder, whether this build is a fallback to float32 and the vectors' width, then one record per vector, each
    handed to the operating system before the next piece starts, so a writer that is killed loses at most the record it
    was writing."""

    def __init__(self, index, name, used, fallback, width):
        self.name, self.width = name, width
        self.folder = os.path.join(index, name)
        self.record = {"encoder": used, "fallback": fallback}
        self.file = open(os.path.join(self.folder, JOURNAL), "xb")
        self.file.write(json.dumps({**self.record, "width": width}).encode("utf-8") + b"\n")
        self.file.flush()

    def add(self, key, vector):
        """Refuses a vector that is not finite numbers once in float32, as it is stored: readers would drop the whole
        journal for it."""
        with np.errstate(over="ignore"):  # a number too big for float32 becomes an infinity, refused just below
            vector = np.asarray(vector, dtype="<f4")
        if not KEY.fullmatch(key) or vector.shape != (self.width,) or not np.isfinite(vector).all():
            raise ValueError(f"a key of 64 hex digits and a vector of {self.width} finite float32 numbers are needed")
        self.file.write(_record(key, vector))
        self.file.flush()

    def finish(self, vectors, parts):
        """Makes this a finished version: the record, the vectors as float32 (one row per piece, finite numbers, or
        nothing is written), the list of pieces, and the completion marker last; then the journal is deleted, as
        nothing reads it once the marker is there. Publishing it is publish()'s."""
        with np.errstate(over="ignore"):  # as in add()
            vectors = np.asarray(vectors, dtype=np.float32).reshape(len(parts), self.width)
        if not np.isfinite(vectors).all():
            raise ValueError("vectors that are not finite numbers are never written")
        self.close()
        for name, data in ((RECORD, json.dumps(self.record).encode("utf-8")), (VECTORS, None),
                           (PARTS, json.dumps(parts).encode("utf-8")), (MARKER, b"")):
            with open(os.path.join(self.folder, name), "xb") as f:
                if data is None:
                    np.save(f, vectors, allow_pickle=False)
                else:
                    f.write(data)
        try:
            os.remove(os.path.join(self.folder, JOURNAL))
        except OSError:
            pass  # one left behind (a kill here too) is never read: the marker comes first

    def close(self):
        self.file.close()


def start(index, used, fallback, width):
    """A new unfinished version in the index folder, which the caller has made and whose build lock it holds. Returns
    its Journal. Two starts in the same microsecond never share a folder: the second takes the next time, as Motoko's
    publish does (Motoko tools/code_search.py:205-211)."""
    while True:
        name = "gen-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        try:
            os.mkdir(os.path.join(index, name))
            break
        except FileExistsError:
            pass
    return Journal(index, name, used, fallback, width)


def _read_journal(path, width):
    """(record, {key: vector}) from a journal. A last record that is cut short or fails its check was being written
    when the writer stopped, and is dropped. A bad record anywhere else, a vector that is not a finite number, or
    another width means the journal is damaged: None, and nothing is taken from it."""
    with open(path, "rb") as f:
        head, newline, rest = f.read().partition(b"\n")
    try:
        header = json.loads(head)
        record = _checked_record(header)
    except (ValueError, Damaged):
        return None
    if not newline or header.get("width") != width:
        return None
    size = 32 + 4 * width + 32
    whole = len(rest) // size
    vectors = {}
    for i in range(whole):
        body, check = rest[i * size:(i + 1) * size - 32], rest[(i + 1) * size - 32:(i + 1) * size]
        if hashlib.sha256(body).digest() != check:
            if i == whole - 1 and len(rest) == whole * size:
                break  # the last record, which the writer was killed in
            return None
        vector = np.frombuffer(body[32:], dtype="<f4").astype(np.float32)
        if not np.isfinite(vector).all():
            return None
        vectors[body[:32].hex()] = vector
    return record, vectors


def _piece_ok(part):
    return (isinstance(part, dict) and isinstance(part.get("file"), str) and part["file"] != ""
            and type(part.get("first")) is int and type(part.get("last")) is int and part["first"] <= part["last"]
            and isinstance(part.get("key"), str) and KEY.fullmatch(part["key"]) is not None)


def _load_finished(index, name, width):
    """(record, vectors, pieces) of the finished version `name`, after the checks of "Checked before use": only a real
    folder and plain files; pickles refused; the vectors a table of finite floats, one row per piece and `width`
    numbers a row; each piece naming a file, a first line no later than its last, and a key. Raises _Gone if the
    version or one of its files is not there, Damaged if it is there and fails a check."""
    try:
        entry = _listing(index).get(name)
        if entry is None:
            raise _Gone("is not there")
        if not _real_folder(entry):
            raise Damaged(f"{name} is not a plain folder")
        files = _listing(entry.path)
        for file in FINISHED:
            if file not in files:
                raise _Gone("is not there")
            if not _plain_file(files[file]):
                raise Damaged(f"{name}/{file} is not a plain file")
        record = _read_record(entry.path)
        with open(os.path.join(entry.path, VECTORS), "rb") as f:
            vectors = np.load(f, allow_pickle=False)
        parts = json.loads(_read(entry.path, PARTS))
    except FileNotFoundError as err:
        raise _Gone("is not there") from err
    except PermissionError as err:
        raise _Gone(f"could not be read: {err}") from err
    except (Damaged, _Gone):
        raise
    except Exception as err:  # anything else in reading or parsing them: the files are damaged
        raise Damaged(f"{name} could not be read: {err}") from err
    if not (isinstance(parts, list) and all(_piece_ok(part) for part in parts)):
        raise Damaged(f"{name}'s list of pieces is not of the expected form")
    if not (isinstance(vectors, np.ndarray) and vectors.dtype.kind == "f" and vectors.shape == (len(parts), width)):
        raise Damaged(f"{name}'s vectors are not a table of one row per piece and {width} numbers a row")
    if not np.isfinite(vectors).all():
        raise Damaged(f"{name}'s vectors hold a number that is not finite")
    return record, vectors, parts


def _open_current(path):
    with open(path, "rb") as f:
        return f.read().decode("utf-8", "replace")


def _noted(index):
    return os.path.exists(os.path.join(index, NOTE))


def _finished(index, name):
    """Whether `name` is a real folder in the index folder holding its completion marker as a plain file."""
    try:
        entry = _listing(index).get(name)
        marker = entry is not None and _real_folder(entry) and _listing(entry.path).get(MARKER)
        return bool(marker) and _plain_file(marker)
    except OSError:
        return False


def _linked(index, name):
    """Whether `name` in the index folder is a link of any kind, as the folder's own listing shows it."""
    try:
        entry = _listing(index).get(name)
    except OSError:
        return False
    return entry is not None and _link(entry)


def _index_linked(index):
    """Whether the project's index folder is itself a link of any kind, a junction included, as its parent's listing
    shows it."""
    return _linked(os.path.dirname(index), os.path.basename(index))


def read_current(index):
    """The name CURRENT holds, or None when no index has been published (plan 2b item 15). Published means CURRENT can
    be read and names a finished version, or the note is there. Not published is answered at once, whatever folders
    are there. Published, a CURRENT that is missing or refused is retried for CURRENT_LIMIT and is then Damaged, and
    so is a name not of the exact form. A CURRENT or a note that is a link is Damaged, published or not, and is never
    opened, as Tachikoma's own reader reads them (src/search/published.ts; the user's choice at step 12's review). An
    index folder that is itself a link is Damaged too, and nothing in it is read (Codex second review, point 2)."""
    if _index_linked(index):
        raise Damaged(f"{index} is a link, which is never followed")
    path = os.path.join(index, CURRENT)
    deadline = None
    while True:
        for file in (NOTE, CURRENT):
            if _linked(index, file):
                raise Damaged(f"{file} is a link, which is never followed")
        try:
            name = _open_current(path).strip()
            break
        except (FileNotFoundError, PermissionError) as err:
            if not _noted(index):
                return None
            if deadline is None:
                deadline = _now() + CURRENT_LIMIT
            elif _now() >= deadline:
                raise Damaged("CURRENT could not be read") from err
            _sleep(CURRENT_RETRY)
        except OSError as err:  # a folder named CURRENT, for one
            if not _noted(index):
                return None
            raise Damaged(f"CURRENT could not be read: {err}") from err
    if VERSION.fullmatch(name) and (_noted(index) or _finished(index, name)):
        return name
    if _noted(index):
        raise Damaged("CURRENT does not name a version")
    return None


def load_current(index, width):
    """(name, record, vectors, pieces) of the version CURRENT names, or None when no index has been published. If that
    version is gone when it is opened (two refreshes finished meanwhile), CURRENT is read again, but only while it keeps
    moving: the same name twice is Damaged, as is a version that fails its checks (design, "A search")."""
    tried = None
    while True:
        name = read_current(index)
        if name is None:
            return None
        if name == tried:
            raise Damaged(f"CURRENT names {name}, which {why}")
        try:
            return (name, *_load_finished(index, name, width))
        except _Gone as gone:
            tried, why = name, gone


def saved_work(index, current, width):
    """{name: (record, {key: vector})}: the vectors a build may take, after their checks, from every unfinished folder
    and every finished version that is neither `current` (the name CURRENT holds, or None) nor the one before it
    (design, "A yes is for one encoder"). Only real folders of the exact name form are looked at; one that is damaged,
    or whose files are links, gives nothing."""
    names = sorted(n for n, entry in _listing(index).items() if VERSION.fullmatch(n) and _real_folder(entry))
    before = _previous(index, current)
    work = {}
    for name in names:
        if name not in (current, before):
            found = _work(index, name, width)
            if found is not None:
                work[name] = found
    return work


def _previous(index, current):
    """The version published before `current`, as publish() recorded it in current's folder; None when there is none
    or it cannot be read."""
    if current is None:
        return None
    try:
        entry = _listing(index).get(current)
        file = entry is not None and _real_folder(entry) and _listing(entry.path).get(PREVIOUS)
        if not (file and _plain_file(file)):
            return None
        name = _read(entry.path, PREVIOUS).decode("utf-8", "replace")
    except OSError:
        return None
    return name if VERSION.fullmatch(name) else None


def _work(index, name, width):
    folder = os.path.join(index, name)
    try:
        files = _listing(folder)
        if MARKER in files:
            record, vectors, parts = _load_finished(index, name, width)
            return record, {part["key"]: vector for part, vector in zip(parts, vectors)}
        if JOURNAL in files and _plain_file(files[JOURNAL]):
            return _read_journal(os.path.join(folder, JOURNAL), width)
    except (OSError, Damaged, _Gone):
        pass
    return None


def _write_note(index):
    open(os.path.join(index, NOTE), "wb").close()


def _switch(index, name):
    """CURRENT replaced in one step, a refusal retried for CURRENT_LIMIT. Past it, or on any other failure,
    PublishFailed, and the temporary file is removed."""
    tmp = os.path.join(index, f"{CURRENT}.{name}.tmp")
    try:
        with open(tmp, "wb") as f:
            f.write(name.encode("utf-8"))
        deadline = _now() + CURRENT_LIMIT
        while True:
            try:
                _replace(tmp, os.path.join(index, CURRENT))
                return
            except PermissionError as err:
                if _now() >= deadline:
                    raise PublishFailed("CURRENT could not be replaced in time") from err
                _sleep(CURRENT_RETRY)
    except BaseException as err:
        try:
            os.remove(tmp)
        except OSError:
            pass
        if isinstance(err, OSError):
            raise PublishFailed(f"CURRENT could not be replaced: {err}") from err
        raise


def _linked_by_hand(index, name):
    """The refusal of a CURRENT or a note that is a link, naming it, with the index folder filled in (the user's
    choice at step 12's re-check)."""
    return PublishFailed(f"{os.path.join(index, name)} is a link, which Tachikoma never follows; remove it by hand.")


def publish(index, name):
    """Switches CURRENT to the finished version `name`, with the build lock held (design, "The index"; plan 2b item
    30). First the note, if CURRENT already names a finished version without one, so no switch after the first is ever
    made without it; then, in the version's own folder, the name of the version before it (PREVIOUS); then the switch,
    whose failure (PublishFailed) leaves the version as saved work; then the note, on a first publish; then the
    clean-up, which keeps the two. A real folder named CURRENT (damage) is removed before the switch, link-safe; a link
    named CURRENT, or a note that is a link, is never followed, and the publish fails naming it."""
    noted = _noted(index)
    try:
        before = read_current(index)
    except Damaged:
        before = None  # an unreadable CURRENT is replaced: that is the repair
    there = _listing(index).get(CURRENT)
    if there is not None and _link(there):
        raise _linked_by_hand(index, CURRENT)
    if _linked(index, NOTE):  # refused as CURRENT is (the user's choice at step 12's review)
        raise _linked_by_hand(index, NOTE)
    if there is not None and _real_folder(there):
        _remove(there.path)  # what cannot be removed now makes the switch fail, and the next publish tries again
    if before is not None and not noted:
        _write_note(index)
        noted = True
    if before is not None:
        try:
            with open(os.path.join(index, name, PREVIOUS), "wb") as f:
                f.write(before.encode("utf-8"))
        except OSError as err:
            raise PublishFailed(f"the name of the version before could not be written: {err}") from err
    _switch(index, name)
    if not noted:
        _write_note(index)
    clean(index, (name, before))


def clean(index, keep):
    """Deletes every real folder of the exact name form but those in `keep`: the current version and the one before
    it, which another window may still be loading (design, "Old versions"). A link inside such a folder is removed and
    never followed; one in the index folder itself, even of the right name, is left as it is. Whatever cannot be
    deleted now (a file in use) is left for the next clean-up."""
    for name, entry in _listing(index).items():
        if VERSION.fullmatch(name) and name not in keep and _real_folder(entry):
            _remove(entry.path)


def _remove(folder):
    try:
        entries = list(_listing(folder).values())
    except OSError:
        return
    for entry in entries:
        try:
            if _link(entry):
                _remove_link(entry.path)
            elif entry.is_dir(follow_symlinks=False):
                _remove(entry.path)
            else:
                os.remove(entry.path)
        except OSError:
            pass
    try:
        os.rmdir(folder)
    except OSError:
        pass


def _remove_link(path):
    try:
        os.unlink(path)
    except OSError:
        os.rmdir(path)  # a link to a folder on Windows: removes the link, never what it points at


# Tachikoma's own from here: building and refreshing an index (release 11 plan, step 5; design, "What happens when",
# "Out of graphics memory during a build", "A fallback is stable, not a mismatch" and "An index from an older version").
# One build function serves a first build and every refresh. Tachikoma gives it the files it already checked; Python
# walks no folder and runs no git.

PROJECT = "project"  # in the index folder: the project's real path, so a leftover index can be found (plan step 19)
SNIFF = 8000  # git's rule for a binary file: a zero byte in the first 8,000 bytes (design, "Which files")
# The card budget's margin, the user's choice after measurement 8 (design, "Measured" 8 and "Out of graphics memory
# during a build"): the 40 MB of card memory the process took that PyTorch's own count did not show, MB being 2^20 bytes
# as in scripts/11/m8-oom-results.json.
MARGIN = 40 * 2**20
UNDER_MARGIN = "the card has under 40 MB free"
# Below-normal priority for a build on the CPU (the user's answer to Q3). On Windows, BELOW_NORMAL_PRIORITY_CLASS, as
# scripts/11/measure-speed.py set it for the timed CPU sample (design, "Measured" 2). Elsewhere nice 10: libuv's
# UV_PRIORITY_BELOW_NORMAL, which Node gives as os.constants.priority.PRIORITY_BELOW_NORMAL.
BELOW_NORMAL_CLASS = 0x4000
BELOW_NORMAL_NICE = 10


class NoRoom(Exception):
    """The card had no room: PyTorch's own out-of-memory error while loading the model or encoding, or under MARGIN
    free when the budget was read (plan 2b items 28 and 32)."""


class LoadFailed(Exception):
    """The model could not be loaded, for a reason other than room on the card (plan 2b item 33)."""


# The only lines that call PyTorch, sentence-transformers or transformers are the nine functions below; tests stand in
# for them (tests/search/py/fake_model.py for the process, test_load.py for the load's text route and the installer's
# check).


def machine():
    """What this machine runs, as PyTorch reports it (plan 2b items 10 and 31): {"device": "cuda", "mps" or "cpu",
    "bfloat16": whether bfloat16 is used here}. bfloat16 only on an NVIDIA card that supports it in hardware, never
    emulated (the model card: "bfloat16 where the hardware supports it"); a Mac uses its GPU in float32."""
    import torch
    if torch.cuda.is_available():
        return {"device": "cuda", "bfloat16": bool(torch.cuda.is_bf16_supported(including_emulation=False))}
    if torch.backends.mps.is_available():
        return {"device": "mps", "bfloat16": False}
    return {"device": "cpu", "bfloat16": False}


def _card():
    """(total, free, held) in bytes for the card PyTorch uses, or None where there is no NVIDIA card. The card's free
    memory and what PyTorch holds are read one right after the other: their sum does not change when PyTorch releases
    its cache, so the budget does not depend on when that happened."""
    import torch
    if not torch.cuda.is_available():
        return None
    total = torch.cuda.get_device_properties(torch.cuda.current_device()).total_memory
    free = torch.cuda.mem_get_info()[0]
    return total, free, torch.cuda.memory_reserved()


def _set_budget(budget, total):
    import torch
    torch.cuda.set_per_process_memory_fraction(min(1.0, budget / total))


def _load(folder, device, precision):
    """The model, after Motoko's load (Motoko tools/code_search.py:156-163): the text part only, the sequence limit
    LIMIT, and the device and precision passed in; the same on every device.

    Its text converter is the model's plain tokenizer, with only the plain-text route kept (the model-load investigation
    of 2026-12-08; the user's choice "Text-only workaround"). sentence-transformers 6.3.0 always builds the model's
    whole processor (sentence_transformers/base/modules/transformer.py:913-917, AutoProcessor.from_pretrained, by the
    name imported at :20), and transformers 5.24.1 builds every part of it (processing_utils.py:1940-2020); the picture
    part needs Pillow or torchvision (models/auto/image_processing_auto.py:93 and 404-425) and the video part both
    (video_processing_utils.py:586), and search/uv.lock holds neither. So the tokenizer is handed over in the
    processor's place. That alone is not enough: the model's own config keeps a "message" route, down which every text
    is then sent (transformer.py:1407-1408), and a bare tokenizer's chat template adds no special tokens
    (processing_utils.py:2399), where the full processor's call adds <bos> and <eos> (:2399-2404, and the model's
    tokenizer.json post-processor); without them the scores fell from 0.72 to 0.48. Keeping only the "text" route
    (transformer.py:969-987) sends each text to the tokenizer with padding and truncation (:1304-1305), which adds
    them. Measured on 2026-12-08: the same token ids and bit-identical vectors as the full processor, on the card in
    bfloat16 and on the processor in float32. The tokenizer stays handed over for the rest of the process, which loads
    nothing else."""
    import torch
    import sentence_transformers.base.modules.transformer as st_transformer
    from sentence_transformers import SentenceTransformer
    st_transformer.AutoProcessor = _TextOnly
    model = SentenceTransformer(str(folder), device=device, config_kwargs=CFG["config_kwargs"],
                                model_kwargs={"torch_dtype": getattr(torch, precision)})
    first = model[0]
    first.modality_config = {"text": first.modality_config["text"]}
    first.input_formatter.supported_modalities = ["text"]
    model.max_seq_length = LIMIT
    return model


def _converter(folder, **kwargs):
    """The model's text converter: its plain tokenizer, from the model's folder (_load)."""
    from transformers import AutoTokenizer
    return AutoTokenizer.from_pretrained(str(folder), **kwargs)


class _TextOnly:
    """What sentence-transformers builds in the processor's place (_load)."""
    from_pretrained = staticmethod(_converter)


def check(folder):
    """The installer's check that search's own load works (the user's answer "Load and encode once"): the model
    loaded by _load on the processor in float32, and one question encoded as search encodes one. Gives the token ids
    sentence-transformers' encode makes for it, by the model's preprocess, which its encode calls for each batch
    (sentence-transformers 6.3.0, sentence_transformer/model.py:969, with no prompt: the model's default_prompt_name
    is null), the vector's width, the width the model gives, and the vector's length. The installer checks them and
    hides any graphics card from this process."""
    model = _load(folder, "cpu", "float32")
    question = "where the model is loaded"
    ids = model.preprocess([CFG["query"](question)])["input_ids"][0].tolist()
    [vector] = encode(model, CFG, [question], "query", 1)
    return {"ids": [int(i) for i in ids], "width": len(vector), "dimension": int(model.get_embedding_dimension()),
            "length": float(np.linalg.norm(np.asarray(vector, dtype=np.float64)))}


def _no_room(err):
    """Whether `err` is PyTorch's own out-of-memory error; never, when PyTorch was not loaded. Apple graphics' allocator
    raises a plain RuntimeError whose message starts "MPS backend out of memory" (PyTorch 2.15.0,
    aten/src/ATen/mps/MPSAllocator.mm:457-482, TORCH_CHECK, which c10/util/Exception.cpp:115-131 throws as c10::Error
    and torch/csrc/Exceptions.h:53-58 and 96 raise as RuntimeError, message first; Codex fourth review, point 1)."""
    torch = sys.modules.get("torch")
    return torch is not None and (isinstance(err, torch.OutOfMemoryError) or (
        isinstance(err, RuntimeError) and str(err).startswith("MPS backend out of memory")))


def _release():
    import torch
    torch.cuda.empty_cache()


def _cpu_rule():
    """A build on the CPU uses half the machine's threads at below-normal priority (the user's answer to Q3). Both stay
    for the rest of the process. The priority is lowered first, before PyTorch's threads are set and before the model
    is loaded on the CPU. Returns None, or why the priority could not be lowered."""
    note = _below_normal()
    import torch
    torch.set_num_threads(cpu_threads())
    return note


def cpu_threads():
    """Half the machine's threads, at least one (the user's answer to Q3, after the one CPU sample: 12 of 24 threads,
    design "Measured" 2)."""
    return max(1, (os.cpu_count() or 1) // 2)


def _below_normal():
    """This process at below-normal priority. Returns None, or, when the system refuses, why: the build then carries on
    at normal priority, or partly lowered, and says so (the user's choice after step 5's review)."""
    try:
        if os.name == "nt":
            return _below_normal_windows()
        return _below_normal_posix(sys.platform)
    except OSError as err:
        return f"the priority could not be lowered, so this runs at normal priority ({err})"
    return None


def _below_normal_windows():
    """The handle is typed: passed as a plain int, as scripts/11/measure-speed.py passed it, 64-bit Windows refuses it
    as an invalid handle and nothing changes."""
    import ctypes
    from ctypes import wintypes
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.GetCurrentProcess.restype = wintypes.HANDLE
    kernel32.SetPriorityClass.argtypes = (wintypes.HANDLE, wintypes.DWORD)
    if not kernel32.SetPriorityClass(kernel32.GetCurrentProcess(), BELOW_NORMAL_CLASS):
        raise ctypes.WinError(ctypes.get_last_error())
    return None


def _below_normal_posix(platform):
    """The nice value raised to BELOW_NORMAL_NICE, never lowered. On Linux it belongs to each thread, so every thread
    the process has now is lowered, and a thread started later takes it from the thread that starts it; on other
    systems it belongs to the process. A refusal for one thread does not stop the others: returns None when all were
    lowered, raises the first refusal when none was, and otherwise says how many were."""
    tasks = os.listdir("/proc/self/task") if platform.startswith("linux") else ["0"]
    lowered, refused = 0, []
    for task in tasks:
        who = int(task)
        try:
            os.setpriority(os.PRIO_PROCESS, who, max(os.getpriority(os.PRIO_PROCESS, who), BELOW_NORMAL_NICE))
            lowered += 1
        except ProcessLookupError:
            pass  # a thread that ended meanwhile
        except OSError as err:
            refused.append(err)
    if not refused:
        return None
    if not lowered:
        raise refused[0]
    return (f"the priority was lowered for {lowered} of {lowered + len(refused)} threads; {len(refused)} still run at "
            f"normal priority ({refused[0]})")


def _own(found):
    """A first build's precision on this machine (plan 2b item 10)."""
    return "bfloat16" if found["bfloat16"] else "float32"


def _where(found, precision):
    """The device for `precision` (plan 2b item 10; design, "A fallback is stable"): an NVIDIA card is used only where
    it runs bfloat16, and float32 there too, so an index in float32 after a fallback is tried on the card first; a Mac
    uses its GPU; anything else the CPU."""
    if found["device"] == "cuda" and found["bfloat16"]:
        return "cuda"
    return "mps" if found["device"] == "mps" else "cpu"


def card_budget(free, held):
    """What PyTorch may hold on the card, in bytes, by the user's rule after measurement 8: what it already holds plus
    what the card has free, read at the same moment, less MARGIN. None when the card has under MARGIN free: the model
    does not fit, and the build goes to the CPU."""
    if free < MARGIN:
        return None
    return held + free - MARGIN


def _hold_to_budget():
    """Holds PyTorch to card_budget() for the card's numbers now. False when the model does not fit; True, having done
    nothing, where there is no NVIDIA card."""
    numbers = _card()
    if numbers is None:
        return True
    total, free, held = numbers
    budget = card_budget(free, held)
    if budget is None:
        return False
    _set_budget(budget, total)
    return True


class Closed(Exception):
    """The process is closing: a caller waiting for the model, or for its first load, gets no turn (plan step 6)."""


class _Stopped(Exception):
    """A build told to stop while it read or cut the files: it stops there, before the next file."""


class Turns:
    """The model, used by one caller at a time, each in the order it asked (release 11 plan, step 6): a build takes a
    turn for each piece and lets go between pieces, so a search that is waiting goes next. Unlike threading.Lock, the
    thread that lets go cannot take it straight back while another is waiting. Once closed, every caller still waiting,
    and every later one, gets Closed instead of a turn."""

    def __init__(self):
        self._changed = threading.Condition()
        self._given = self._serving = 0  # tickets given out, and turns ended; once closed, no turn is served
        self._waiting = 0
        self._closed = False

    def acquire(self):
        with self._changed:
            ticket = self._given
            self._given += 1
            self._waiting += 1
            try:
                while ticket != self._serving and not self._closed:
                    self._changed.wait()
            finally:
                self._waiting -= 1
            if self._closed:
                raise Closed()

    def close(self):
        with self._changed:
            self._closed = True
            self._changed.notify_all()

    def waiting(self):
        """How many callers are inside acquire(), not counting the one that has the turn. A caller woken for its turn,
        or to be told the turns are closed, still counts until its own thread runs again. A probe for the tests."""
        with self._changed:
            return self._waiting

    def release(self):
        with self._changed:
            self._serving += 1
            self._changed.notify_all()

    def __enter__(self):
        self.acquire()

    def __exit__(self, *_):
        self.release()


class Models:
    """The one model this process holds (design, "The process": one per window), loaded when first asked for, and again
    only when another device or precision is asked for. Whoever uses it holds `turn`, and keeps no reference to it once
    the turn is over, so a model that is dropped is really let go."""

    def __init__(self, folder):
        self.folder, self.model, self.place, self.budgeted = folder, None, None, False
        self.turn = Turns()
        self.loading, self.error, self.width = False, None, None

    def get(self, device, precision):
        """The model on `device` in `precision`. Raises NoRoom when the card has no room for it, LoadFailed when it
        cannot be loaded for another reason."""
        if self.place == (device, precision):
            return self.model
        self.drop()
        self.loading = True
        try:
            if device == "cuda" and not self.budgeted:
                # Once before the model is first loaded on the card, from the card's numbers then (plan 2b item 28, the
                # user's answer after measurement 8). Measurement 8 set its budget after the load; this earlier one is
                # carried over from it and was not measured itself.
                if not _hold_to_budget():
                    raise NoRoom(UNDER_MARGIN)
                self.budgeted = True
            try:
                self.model = _load(self.folder, device, precision)
            except Exception as err:
                if _no_room(err):
                    raise NoRoom(f"the card ran out of memory loading the model in {precision}") from err
                raise LoadFailed(f"the model could not be loaded: {err}") from err
        except (NoRoom, LoadFailed) as err:
            self.error = ("no room" if isinstance(err, NoRoom) else "could not be loaded", str(err))
            raise
        finally:
            self.loading = False
        self.place, self.error = (device, precision), None
        self.width = self.model.get_embedding_dimension()
        return self.model

    def state(self):
        """What status reports of the model (plan step 6): loading; loaded, with its device and precision; no room on
        the card; could not be loaded; or not loaded yet."""
        if self.loading:
            return {"state": "loading"}
        if self.place is not None:
            return {"state": "loaded", "device": self.place[0], "precision": self.place[1]}
        if self.error is not None:
            return {"state": self.error[0], "why": self.error[1]}
        return {"state": "not loaded"}

    def drop(self):
        was, self.model, self.place = self.place, None, None
        if was is not None and was[0] == "cuda":
            _release()


_open_file = open  # named here so a test can stand in for a file that cannot be opened


def _file_bytes(path):
    """The bytes of `path` if it is a plain file when it is opened. "vanished" if it is gone or is no longer a plain
    file (a link, a folder), "binary" if its first SNIFF bytes hold a zero byte, read without the rest of the file
    (Codex review, point 3), "could not be opened" for any other refusal (the user's answer to Q13 (ii)). A file
    swapped for a hard link between the check and the read is not caught, as Grep does not catch it (plan 2b item
    23)."""
    try:
        seen = os.lstat(path)
        if (not stat.S_ISREG(seen.st_mode)
                or getattr(seen, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
            return "vanished"
        with _open_file(path, "rb") as f:
            now = os.fstat(f.fileno())
            if not stat.S_ISREG(now.st_mode) or (now.st_dev, now.st_ino) != (seen.st_dev, seen.st_ino):
                return "vanished"
            head = f.read(SNIFF)
            return "binary" if b"\0" in head else head + f.read()
    except (FileNotFoundError, NotADirectoryError):
        return "vanished"
    except OSError:
        return "could not be opened"


def _skipped():
    """How many files were skipped, by why, none yet."""
    return {"vanished": 0, "binary": 0, "no room for the title": 0, "could not be opened": 0}


def _texts(files, skipped, stop=None):
    """(path to show, text) for each file that is read, one file at a time, so only one file's text is held (Codex
    third review, point 2); the files skipped are counted in `skipped` by why. Text is UTF-8 with bad bytes replaced
    and line endings left as they are (plan 2b item 26). Raises _Stopped before the next file once `stop` is set."""
    for path, shown in files:
        _check(stop)
        data = _file_bytes(path)
        if isinstance(data, str):
            skipped[data] += 1
        else:
            yield shown, data.decode("utf-8", "replace")


def _key(used, text):
    """A part's key: the SHA-256 of the encoder and its model input together (design, "The index")."""
    return hashlib.sha256((json.dumps(used, sort_keys=True) + "\n" + text).encode("utf-8")).hexdigest()


def _check(stop):
    if stop is not None and stop.is_set():
        raise _Stopped()


def _parts(model, project, texts, used, skipped, turn, stop, old):
    """The parts of every file, split and cut with the copied functions, as ({"file", "first", "last", "key"}, and
    {key: (title, text)} for the keys not in `old`: model input is kept only for the parts still to encode (Codex third
    review, point 2). Around the copied fit (plan 2b item 27): a file whose title leaves no room for text is
    skipped and counted, and an empty part is dropped. The copied fit returns only each part's text; the parts are one
    unbroken run ending at the end of the piece, so each part's place is found by counting back from that end by the
    parts' lengths, and checked. Each file is cut within a turn of the model, since a search uses the same tokenizer.
    Raises _Stopped before the next file once `stop` is set."""
    parts, inputs = [], {}
    for shown, text in texts:
        _check(stop)
        with turn:
            title = f"{project}/{shown}"  # the user's answer to Q2 (a): the project folder's name and the path
            if LIMIT - len(model.tokenizer(doc_input(model, CFG, title, ""))["input_ids"]) <= 0:
                skipped["no room for the title"] += 1
                continue
            for _, _, first, _, chunk in pieces([(project, shown, text)])[0]:
                # where each line of the piece ends, split as the copied pieces splits them
                ends = list(itertools.accumulate(len(line) for line in chunk.splitlines(keepends=True)))
                placed, at = [], len(chunk)
                for _, part in reversed(fit(model, CFG, [(title, chunk)])[0]):
                    at -= len(part)
                    if at < 0 or chunk[at:at + len(part)] != part:
                        raise RuntimeError(f"a cut part of {shown} at line {first} is not where its length puts it")
                    placed.append((at, part))
                for at, part in reversed(placed):
                    if part:
                        key = _key(used, doc_input(model, CFG, title, part))
                        parts.append({"file": shown, "first": first + bisect.bisect_right(ends, at),
                                      "last": first + bisect.bisect_right(ends, at + len(part) - 1), "key": key})
                        if key not in old:
                            inputs[key] = (title, part)
    return parts, inputs


def _version_record(index, name):
    """The record of version `name`, read alone (a real folder, a plain file), or None when it cannot be read."""
    try:
        entry = _listing(index).get(name)
        file = entry is not None and _real_folder(entry) and _listing(entry.path).get(RECORD)
        if not (file and _plain_file(file)):
            return None
        return _read_record(entry.path)
    except (OSError, ValueError, Damaged):
        return None


def _journal_record(folder):
    """The record in the first line of an unfinished version's journal, or None when it cannot be read."""
    try:
        entry = _listing(folder).get(JOURNAL)
        if entry is None or not _plain_file(entry):
            return None
        with open(entry.path, "rb") as f:
            return _checked_record(json.loads(f.readline()))
    except (OSError, ValueError, Damaged):
        return None


def _fallback_waiting(index, current):
    """Whether saved work holds a move to float32 for the installed model that was stopped before it published (plan 2b
    item 25), read from the records alone; the vectors are checked when they are taken."""
    before = _previous(index, current)
    for name, entry in _listing(index).items():
        if VERSION.fullmatch(name) and _real_folder(entry) and name not in (current, before):
            record = _version_record(index, name) or _journal_record(entry.path)
            if record == {"encoder": encoder("float32"), "fallback": True}:
                return True
    return False


def _runs_here(used, found):
    """Whether an index's encoder is the installed model and splitting rules, in a precision this machine runs (plan 2b
    items 29 and 31)."""
    return ({**used, "precision": ""} == encoder("")
            and (used["precision"] == "float32" or (used["precision"] == "bfloat16" and found["bfloat16"])))


def _begin(index, root, used, fallback, width):
    """The build's first write: the project's real path, if the index folder holds none yet, then a new version."""
    try:
        with open(os.path.join(index, PROJECT), "xb") as f:
            f.write(root.encode("utf-8"))
    except FileExistsError:
        pass
    return start(index, used, fallback, width)


def build(index, lock, root, files, seen, models, whole=True, stop=None, progress=None):
    """Builds or refreshes the index of the project at `root` (its real path) in the folder `index`, holding the build
    lock at the file `lock` from first to last, whatever way it ends (plan 2b item 5).

    files: [(absolute path, path to show)], as Tachikoma checked them. seen: the name CURRENT held when that list was
    started, or None. models: the process's Models. whole: False forbids encoding the whole project again (-p, the
    user's answer to Q14 (b)): a refresh that would then stops without writing and says why. stop: set to stop before
    the next piece. progress(done, total, seconds): after each piece, the pieces encoded so far in this run, the pieces
    this run encodes, and the seconds spent encoding them.

    Answers {"outcome": "busy"} when another holds the lock, {"outcome": "moved", "current": name} when another window
    published since the list was made (plan 2b item 35), {"outcome": "not allowed", "why"}, {"outcome": "stopped"}, or
    {"outcome": "published", "version", "precision", "device", "fallback": why it moved to the CPU or None, "pieces",
    "encoded", "skipped": {why: how many files}, "notes": [what else to say, such as a CPU build left at normal
    priority]}. Raises PublishFailed, LoadFailed, or the error that ended it."""
    held = try_lock(lock)
    if held is None:
        return {"outcome": "busy"}
    try:
        if _index_linked(index):  # never read, written or cleaned through (Codex second review, point 2)
            raise PublishFailed(f"{index} is a link, which Tachikoma never follows; remove it by hand.")
        try:
            now = read_current(index)
        except Damaged:
            now = seen  # a CURRENT that cannot be read is not another window's publish; this build repairs it
        if now != seen:
            return {"outcome": "moved", "current": now}
        return _build(index, root, files, models, whole, stop, progress)
    except _Stopped:
        return {"outcome": "stopped"}  # as a stop between pieces: nothing published, the work already saved kept
    finally:
        held.close()


def _build(index, root, files, models, whole, stop, progress):
    found = machine()
    try:
        current, damaged = read_current(index), None
    except Damaged as err:
        current, damaged = None, err
    record = None if current is None else _version_record(index, current)
    # A refresh uses the precision the index records; a first build, a rebuild and a repair, the machine's own (design,
    # "A fallback is stable"). A move to float32 that was stopped before it published is carried on, on the CPU.
    precision, fallback = _own(found), False
    if record is not None and _runs_here(record["encoder"], found):
        precision, fallback = record["encoder"]["precision"], record["fallback"]
    device, carried = _where(found, precision), False
    # A missing index folder holds no saved work; it is made only once the build is going to write.
    if precision == "bfloat16" and os.path.isdir(index) and _fallback_waiting(index, current):
        precision, fallback, device, carried = "float32", True, "cpu", True
    if not whole:
        # Refused here, before the model is loaded, whenever the files already say so. Damaged vectors under a record
        # that matches are found only after the load: their check needs the model's width (_attempt).
        why = _refused(current, damaged, record, precision, carried)
        if why is not None:
            return {"outcome": "not allowed", "why": why}
    os.makedirs(index, exist_ok=True)  # only now, so a refusal leaves nothing behind; the lock is outside this folder
    if files:
        _check(stop)  # before the model is loaded, where the first file was read before each pass read its own
    why = None
    while True:
        try:
            # Each pass reads the files again, one at a time (Codex third review, point 2).
            result = _attempt(index, root, files, models, precision, device, fallback, current, damaged, whole, stop,
                              progress)
            if result["outcome"] == "published":
                result["fallback"] = why
            return result
        except NoRoom as err:
            # Out of card memory takes one route (design, "Out of graphics memory during a build"): bfloat16 moves to
            # the CPU in float32 and encodes everything again; float32 on the card moves to the CPU and keeps its work,
            # as Apple graphics, always float32, do (Codex fourth review, point 1).
            if device == "cpu":
                raise
            why = str(err)
            if precision == "bfloat16":
                if not whole:
                    return {"outcome": "not allowed",
                            "why": f"{why}, and moving to float32 would encode the whole project again"}
                precision, fallback = "float32", True
            device = "cpu"


def _refused(current, damaged, record, precision, carried):
    """Why a refresh that may not encode the whole project (whole=False) stops, as far as the files show it before the
    model is loaded, or None."""
    tail = "and a refresh here may not encode the whole project"
    if damaged is not None or (current is not None and record is None):
        return f"the index could not be read or failed its checks ({damaged or 'its record'}), {tail}"
    if current is None:
        return f"no index has been published, {tail}"
    if carried:
        return ("a move to float32 that was stopped before it published is waiting to be carried on, which replaces "
                f"the bfloat16 index with a float32 one, {tail}")
    if record["encoder"] != encoder(precision):
        return f"the index was made with another encoder, {tail}"
    return None


def _attempt(index, root, files, models, precision, device, fallback, current, damaged, whole, stop, progress):
    """One pass at `precision` on `device`: everything that can be reused is taken, the rest encoded one piece at a time
    (design, "Measured" choice 1), each written to the journal as it is done, and the new version published. The files
    are read and cut one at a time once the reusable vectors are known, so every part's key is known, and the total
    progress counts, before the first piece is encoded. Raises NoRoom for the route in _build()."""
    used = encoder(precision)
    notes = []
    if device == "cpu":
        note = _cpu_rule()
        if note is not None:
            notes.append(note)
    with models.turn:
        model = models.get(device, precision)
        if device == "cuda" and not _hold_to_budget():  # the budget at each build's start (plan 2b item 28)
            raise NoRoom(UNDER_MARGIN)
        # The tokenizer is the same in every precision, and holding it holds none of the model, which a search may
        # drop between two pieces to load the model in another precision (plan step 6).
        width, words = model.get_embedding_dimension(), types.SimpleNamespace(tokenizer=model.tokenizer)
        del model
    old, reusable, got = {}, False, None
    if current is not None:
        try:
            got, vectors, done = _load_finished(index, current, width)
            if got["encoder"] == used:
                old.update((part["key"], vector) for part, vector in zip(done, vectors))
                reusable = True
        except (Damaged, _Gone) as err:
            damaged = err  # the repair: nothing is taken from it (design, "Checked before use")
    if not whole and not reusable:
        # Damaged vectors are the one refusal _build cannot see without the model's width. Every way here has a reason:
        # no index (current None), damaged (the load raised) or another encoder (got is the record that was read).
        return {"outcome": "not allowed", "why": _refused(current, damaged, got, precision, False)}
    for got, vectors in saved_work(index, current, width).values():
        if got["encoder"] == used:
            old.update(vectors)
    skipped = _skipped()
    parts, inputs = _parts(words, os.path.basename(root), _texts(files, skipped, stop), used, skipped, models.turn,
                           stop, old)
    new = to_encode([part["key"] for part in parts], old)
    if not whole and parts and not any(part["key"] in old for part in parts):
        # Every piece encoded again, as after a branch switch, is the whole project (Codex second review, point 4),
        # a piece repeated in the project included (Codex third review, point 1).
        return {"outcome": "not allowed",
                "why": "no part of the index can be reused, and a refresh here may not encode the whole project"}
    journal, made, spent = None, {}, 0.0
    try:
        for done, key in enumerate(new, 1):
            if stop is not None and stop.is_set():
                return {"outcome": "stopped"}
            with models.turn:  # one piece per turn; a search waiting for the model goes next (plan step 6)
                model = models.get(device, precision)  # again, if a search loaded another precision meanwhile
                began = _now()
                try:
                    vector = np.asarray(encode(model, CFG, [inputs[key]], "doc", 1)[0], dtype=np.float32)
                except Exception as err:
                    if _no_room(err):
                        raise NoRoom(f"the card ran out of memory encoding in {precision}") from err
                    raise
                finally:
                    del model
                spent += _now() - began
            if journal is None:
                journal = _begin(index, root, used, fallback, width)
            journal.add(key, vector)
            made[key] = vector
            if progress is not None:
                progress(done, len(new), spent)
        # A stop during the last piece, or with nothing to encode, is kept to as well; what was encoded stays as saved
        # work (Codex fourth review, point 3).
        if stop is not None and stop.is_set():
            return {"outcome": "stopped"}
        if journal is None:
            journal = _begin(index, root, used, fallback, width)
        journal.finish([made[part["key"]] if part["key"] in made else old[part["key"]] for part in parts], parts)
    finally:
        if journal is not None:
            journal.close()
    if stop is not None and stop.is_set():
        return {"outcome": "stopped"}
    publish(index, journal.name)
    return {"outcome": "published", "version": journal.name, "precision": precision, "device": device,
            "pieces": len(parts), "encoded": len(new), "skipped": skipped, "notes": notes}


# Tachikoma's own from here: searching, and the MCP server around it (release 11 plan, step 6; design, "A search", "A
# fallback is stable, not a mismatch", "Two windows on one project" and "Quitting").


class _Outcome(Exception):
    """A search's named outcome other than an answer, which Tachikoma puts into words (plan step 9)."""

    def __init__(self, outcome, why=None):
        super().__init__(why)
        self.answer = {"outcome": outcome} if why is None else {"outcome": outcome, "why": why}


def _not_here(used, found):
    """Why an index whose record names the encoder `used` is not searched on this machine, or None (plan 2b items 29 and
    31): another model, revision or splitting rules, or a precision this machine cannot run."""
    if _runs_here(used, found):
        return None
    if {**used, "precision": ""} != encoder(""):
        return "the index was made with another model or splitting rules"
    return f"the index is in {used['precision']}, which this machine cannot run"


def _waiting(index, current):
    """Whether saved work is waiting for the next build: a real folder of the exact name form that is neither the
    current version nor the one before it (design, "A yes is for one encoder"). Its vectors are checked when a build
    takes them, not here. Nothing is waiting in an index folder that is a link, which is never read."""
    if _index_linked(index):
        return False
    try:
        listing = _listing(index)
    except OSError:
        return False
    before = _previous(index, current)
    return any(VERSION.fullmatch(name) and name not in (current, before) and _real_folder(entry)
               for name, entry in listing.items())


class Searcher:
    """The window's search process (plan step 6): answers questions from the version CURRENT names, builds and refreshes
    the index, and says where things stand. The model starts loading in the background at once, and is used by one
    caller at a time (Models.turn)."""

    def __init__(self, index, lock, models):
        self.index, self.lock, self.models = index, lock, models
        self.held = None  # (name, encoder, vectors, pieces) of the version last searched
        self.loaded = threading.Event()  # the first load has ended, however it ended, or the process is closing
        self.closed = False
        self.builds, self.guard = [], threading.Lock()

    def begin(self):
        """Starts loading the model, in the background (design, "Session start"): in the precision the published index
        records if this machine runs it, otherwise the machine's own. The load has the first turn, so a search asked
        meanwhile waits for it (design, "A search")."""
        self.models.turn.acquire()
        threading.Thread(target=self._first_load, daemon=True).start()

    def _first_load(self):
        try:
            found = machine()
            try:
                name = read_current(self.index)
            except Damaged:
                name = None
            record = None if name is None else _version_record(self.index, name)
            precision = _own(found)
            if record is not None and _runs_here(record["encoder"], found):
                precision = record["encoder"]["precision"]
            self._model(found, precision)
        except (NoRoom, LoadFailed):
            pass  # kept in the model's state; the next search tries again
        except Exception as err:  # PyTorch could not even say what the machine runs
            self.models.error = ("could not be loaded", f"the model could not be loaded: {err}")
        finally:
            self.models.turn.release()
            self.loaded.set()

    def _model(self, found, precision):
        """The model in `precision`, since the index's precision wins (design, "A fallback is stable"): on the device
        that holds it already; otherwise bfloat16 on the card, and float32 on the card if it fits and otherwise on the
        CPU. Called within a turn."""
        if self.models.place is not None and self.models.place[1] == precision:
            return self.models.model
        device = _where(found, precision)
        try:
            return self.models.get(device, precision)
        except NoRoom:
            if precision != "float32" or device == "cpu":
                raise
            return self.models.get("cpu", "float32")

    def _loaded(self, found, precision):
        try:
            return self._model(found, precision)
        except NoRoom as err:  # nothing is rebuilt and the precision is kept (plan 2b item 32)
            raise _Outcome("no room", str(err)) from err
        except LoadFailed as err:
            raise _Outcome("could not be loaded", str(err)) from err

    def search(self, question, stop=None):
        """{"outcome": "found", "text": the 10 best files, best first, one per line as `path:first-last  score`}, or a
        named outcome: "no index", "no files match", "another encoder", "damaged", "no room" (for the model or for this
        question; the next search tries again, plan 2b item 32) or "could not be loaded" (plan 2b item 33), each but the
        first two with why; or "closed" when the process closes while it waits for the model. `stop`, once set (its call
        was cancelled while it waited for the model), makes it answer "cancelled", which no one reads, without loading
        the model or encoding (Codex second review, point 5)."""
        try:
            with self.models.turn:
                if stop is not None and stop.is_set():
                    return {"outcome": "cancelled"}
                try:
                    return self._answer(question)
                except _Outcome as outcome:
                    return outcome.answer
        except Closed:
            return {"outcome": "closed"}

    def _answer(self, question):
        (_, used, vectors, parts), model = self._current(machine())
        if not parts:
            return {"outcome": "no files match"}  # an index with no pieces is valid (design, "The index")
        try:
            # the copied encode in its query form, normalised; float32 as measured (scripts/11/measure-search.py:88)
            asked = np.asarray(encode(model, CFG, [question], "query", 1)[0], dtype=np.float32)
        except Exception as err:
            if _no_room(err):
                raise _Outcome("no room", f"the card ran out of memory encoding the question in "
                                          f"{used['precision']}") from err
            raise
        top = rank(vectors, parts, asked, RESULTS)
        # Motoko's form (Motoko tools/code_search_mcp.py:28), the shown path alone
        return {"outcome": "found", "text": "\n".join(f"{r['file']}:{r['first']}-{r['last']}  {r['score']:.4f}"
                                                       for r in top)}

    def _current(self, found):
        """((name, encoder, vectors, pieces), model): the published version CURRENT names (plan 2b item 15), loaded and
        checked unless it is the one held, and the model in its precision. CURRENT is read again only while it keeps
        moving (design, "A search"). Raises _Outcome. Called within a turn."""
        tried = None
        while True:
            try:
                name = read_current(self.index)
            except Damaged as err:
                raise _Outcome("damaged", str(err)) from err
            if name is None:
                raise _Outcome("no index")
            if self.held is not None and self.held[0] == name:
                return self.held, self._loaded(found, self.held[1]["precision"])
            record = _version_record(self.index, name)
            if record is None:
                if name == tried:
                    raise _Outcome("damaged", f"{name}'s record could not be read")
                tried = name  # gone since CURRENT was read, if CURRENT has moved: read it again
                continue
            why = _not_here(record["encoder"], found)
            if why is not None:
                raise _Outcome("another encoder", why)
            model = self._loaded(found, record["encoder"]["precision"])
            try:
                got = load_current(self.index, model.get_embedding_dimension())
            except Damaged as err:
                raise _Outcome("damaged", str(err)) from err
            if got is None:
                raise _Outcome("no index")
            if got[1]["encoder"] == record["encoder"]:
                self.held = (got[0], got[1]["encoder"], got[2], got[3])
                return self.held, model
            if got[0] == tried:
                raise _Outcome("damaged", f"{got[0]}'s record changed while it was read")
            tried = got[0]  # CURRENT moved on to a version in another precision meanwhile: go round again

    def refresh(self, root, files, seen, whole, stop=None, progress=None):
        """Builds or refreshes the index (build()), answering only once the writer has stopped and let the lock go:
        build()'s answers, {"outcome": "could not be loaded", "why"} (plan 2b item 33), or {"outcome": "failed", "why"}
        for any other error that ended it, or {"outcome": "closed"} when the process closed while it waited for the
        model. files: [[absolute path, path to show]]. stop: set to stop before the next file or piece; close() sets it
        too."""
        running = (threading.Event() if stop is None else stop, threading.Event())
        with self.guard:
            self.builds.append(running)
        try:
            return build(self.index, self.lock, root, [tuple(file) for file in files], seen, self.models, whole,
                         running[0], progress)
        except Closed:
            return {"outcome": "closed"}
        except LoadFailed as err:
            return {"outcome": "could not be loaded", "why": str(err)}
        except Exception as err:
            return {"outcome": "failed", "why": str(err) or type(err).__name__}
        finally:
            running[1].set()
            with self.guard:
                self.builds.remove(running)

    def status(self):
        """Where things stand (plan step 6), the three decisions of plan 2b item 29 kept apart: what the published
        record says; whether its vectors could be loaded and checked; nothing about permission, which is Tachikoma's.
        Also whether saved work is waiting, what this machine runs as PyTorch reports it now (plan 2b item 31), and the
        model's state. It waits for the first load to end, which gives the model's width for the check, and answers
        {"outcome": "closed"} if the process closes first."""
        self.loaded.wait()
        if self.closed:
            return {"outcome": "closed"}
        found = machine()
        record, searchable = {"state": "nothing"}, {"state": "not checked"}
        try:
            name = read_current(self.index)
        except Damaged as err:
            name, record = None, {"state": "unreadable", "why": str(err)}
        if name is not None:
            # only from a version holding its marker as a plain file, as Tachikoma's own reader reads it
            # (src/search/published.ts; the user's choice at step 12)
            got = _version_record(self.index, name) if _finished(self.index, name) else None
            if got is None:
                record = {"state": "unreadable", "why": f"{name}'s record could not be read"}
            else:
                used = got["encoder"]
                why = _not_here(used, found)
                if why is None:
                    record, searchable = {"state": "matches", "precision": used["precision"]}, self._searchable(name)
                else:
                    record = {"state": "another encoder", "precision": used["precision"], "why": why}
        return {"current": name, "record": record, "searchable": searchable, "saved work": _waiting(self.index, name),
                "machine": found, "model": self.models.state()}

    def _searchable(self, name):
        width, held = self.models.width, self.held
        if width is None:
            return {"state": "not checked", "why": "the model has not been loaded, so its width is not known"}
        if held is not None and held[0] == name:
            return {"state": "yes"}
        try:
            _load_finished(self.index, name, width)
        except Damaged as err:
            return {"state": "no", "why": str(err)}
        except _Gone as err:
            return {"state": "no", "why": f"{name} {err}"}
        return {"state": "yes"}

    def close(self):
        """Ends every wait for the model and for its first load, each answering "closed", however long the load takes;
        stops every running build before its next file or piece; and waits until each has let go of the lock (design,
        "Quitting"). A caller using the model now finishes its piece or question first."""
        self.closed = True
        self.models.turn.close()
        self.loaded.set()
        with self.guard:
            running = list(self.builds)
        for stop, _ in running:
            stop.set()
        for _, ended in running:
            ended.wait()


class _Reports:
    """The progress reports of one refresh. The build hands each report over with progress() and goes on at once: it
    never waits for the server's loop, since one that has stopped and is not closed yet would never answer, and the
    build would wait forever. In the loop, each report is sent only once the one before it has been, so they arrive in
    order, and flush() waits for them all, so the refresh's answer goes after its last report (MCP asks for both). A
    report the loop never sends, or that comes once the loop is closed or the call has ended, is lost."""

    def __init__(self, loop, report):
        self._loop, self._report = loop, report
        self._last = None  # the last report's task
        self._sending = set()  # each report's task, kept until it is done, as asyncio asks
        self._dropped = False

    def progress(self, done, total, seconds):
        try:
            self._loop.call_soon_threadsafe(self._send, done, total, json.dumps({"seconds": seconds}))
        except RuntimeError:  # the loop is closed
            pass

    def _send(self, done, total, message):  # in the loop, so a report the loop never runs is never even made
        if self._dropped:
            return
        task = self._loop.create_task(self._after(self._last, done, total, message))
        self._last = task
        self._sending.add(task)
        task.add_done_callback(self._sent)

    async def _after(self, before, done, total, message):
        if before is not None:
            await asyncio.wait([before])  # sent or failed: this one goes next either way
        await self._report(done, total, message)

    def _sent(self, task):
        self._sending.discard(task)
        if not task.cancelled():
            task.exception()  # a report that failed (the caller has gone) is lost, and not logged as unseen

    async def flush(self):
        """Waits until every report handed over so far has been sent. A build's last report is handed over before the
        build returns, and the loop runs what it is handed in order, so it is here by the time the build's answer is.
        No time limit: a write that never ends holds the answer too, which goes down the same pipe after it, and either
        ends when the call is cancelled or the input closes, as every call does."""
        if self._last is not None:
            await asyncio.wait([self._last])

    def drop(self):
        """The call has ended: reports still waiting, or handed over later, are not sent."""
        self._dropped = True
        for task in list(self._sending):
            task.cancel()


def _server(searcher):
    """The MCP server around the searcher: three tools, each answering JSON as text, which Tachikoma reads (plan steps 6
    and 11). Each tool's work runs off the server's main loop, so a search is answered while a refresh runs."""
    import anyio.to_thread
    from mcp.server.mcpserver import Context, MCPServer

    server = MCPServer("tachikoma-search")

    async def off_the_loop(call, *args):
        # A call that is cancelled, or whose input closed, does not wait for its work to end.
        return json.dumps(await anyio.to_thread.run_sync(call, *args, abandon_on_cancel=True))

    @server.tool()
    async def search_code(question: str) -> str:
        """Up to 10 best-matching files of the project for the question, by meaning, or why there is no answer."""
        stop = threading.Event()
        try:
            return await off_the_loop(searcher.search, question, stop)
        finally:
            stop.set()  # the call was cancelled, or the input closed: once it has the model's turn it does nothing

    @server.tool()
    async def status() -> str:
        """Where the index and the model stand."""
        return await off_the_loop(searcher.status)

    @server.tool()
    async def refresh(root: str, files: list[list[str]], seen: str | None, whole: bool, ctx: Context) -> str:
        """Builds or refreshes the index from the files Tachikoma checked, with progress after each piece."""
        stop = threading.Event()
        reports = _Reports(asyncio.get_running_loop(), ctx.report_progress)
        try:
            answer = await off_the_loop(searcher.refresh, root, files, seen, whole, stop, reports.progress)
            await reports.flush()  # the answer goes after every progress report
            return answer
        finally:
            stop.set()  # the call was cancelled, or the input closed: the build stops before its next piece
            reports.drop()

    return server


def main(args):
    """The window's search process (plan step 6), an MCP server over stdio:

        python -I code_search.py <index folder> <build lock file> <model folder>

    When its input closes, however Tachikoma went, a running build stops before its next piece and the process exits,
    which lets the lock go (design, "Quitting")."""
    index, lock, folder = args
    searcher = Searcher(index, lock, Models(folder))
    searcher.begin()
    try:
        _server(searcher).run()
    finally:
        searcher.close()


if __name__ == "__main__":
    main(sys.argv[1:])
