"""Search of the open project by meaning, with EmbeddingGemma 2 (release 11 design,
docs/plans/2026-12-06-tachikoma-release-11-design.md).

Motoko's splitting, encoding and ranking are copied unchanged from Motoko's tools/code_search.py, each block under a
"copied unchanged" line naming its source, so the 2026-10-17 results hold. tests/search/py/test_copied.py checks them
byte for byte. PyTorch, sentence-transformers and the MCP package are imported only inside the functions that use
them, so this file loads with numpy alone.
"""
import ast
import hashlib
import json
import os
import re
import sqlite3
import stat
import time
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
        record = _checked_record(json.loads(_read(entry.path, RECORD)))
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


def read_current(index):
    """The name CURRENT holds, or None when no index has been published (plan 2b item 15). Published means CURRENT can
    be read and names a finished version, or the note is there. Not published is answered at once, whatever folders
    are there. Published, a CURRENT that is missing or refused is retried for CURRENT_LIMIT and is then Damaged, and
    so is a name not of the exact form."""
    path = os.path.join(index, CURRENT)
    deadline = None
    while True:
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


def publish(index, name):
    """Switches CURRENT to the finished version `name`, with the build lock held (design, "The index"; plan 2b item
    30). First the note, if CURRENT already names a finished version without one, so no switch after the first is ever
    made without it; then, in the version's own folder, the name of the version before it (PREVIOUS); then the switch,
    whose failure (PublishFailed) leaves the version as saved work; then the note, on a first publish; then the
    clean-up, which keeps the two. A real folder named CURRENT (damage) is removed before the switch, link-safe; a link
    named CURRENT is never followed, and the publish fails saying so."""
    noted = _noted(index)
    try:
        before = read_current(index)
    except Damaged:
        before = None  # an unreadable CURRENT is replaced: that is the repair
    there = _listing(index).get(CURRENT)
    if there is not None and _link(there):
        raise PublishFailed("CURRENT is a link, which is never followed; it must be removed by hand")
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
