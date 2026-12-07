import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Ready } from "../../src/search/install.js";
import { ENCODER } from "../../src/search/paths.js";
import { type Publication, published } from "../../src/search/published.js";
import { fileTempDir, tempDir } from "../helpers.js";

// Release 11 plan, step 12: what is published, read by Tachikoma quickly and without Python (2b items 14, 15, 29, 31
// and 36): nothing; a record that matches, with its precision; a record from another encoder; a record that cannot be
// read; and the name CURRENT holds. The first tests use files written here in step 3's formats (search/code_search.py).
// The last ones, where TACHI_TEST_SEARCH_PYTHON names a Python with numpy and the MCP package, have step 3's own
// Python code make every folder, and check that Python's status and this reader give the same answer for each.

const python = process.env.TACHI_TEST_SEARCH_PYTHON;
const FAKE_MODEL = path.resolve("tests/search/py/fake_model.py");
// How long a published index's missing CURRENT is retried: five times measurement 7's longest refusal, 278 ms
// (search/code_search.py, CURRENT_LIMIT).
const CURRENT_LIMIT = 5 * 278;

const A = "gen-20260101T000000000001Z";
const B = "gen-20260101T000000000002Z";
const encoder = (precision: string, other: Partial<typeof ENCODER> = {}) => ({ ...ENCODER, precision, ...other });

const ready = (bfloat16: boolean, set: "nvidia" | "cpu" = "nvidia"): Ready => ({
  set,
  revision: ENCODER.revision,
  env: "env",
  model: "model",
  files: {},
  machine: { device: bfloat16 ? "cuda" : "cpu", bfloat16 },
});

// An index folder, and a version in it as step 3 writes one: finished (its record, vectors, pieces and marker), or
// unfinished (its journal alone).
function setup() {
  const top = tempDir("tachi-search-published-");
  const index = path.join(top, "index");
  mkdirSync(index);
  return { top, index };
}
function version(index: string, name: string, used = encoder("bfloat16"), finished = true) {
  const folder = path.join(index, name);
  mkdirSync(folder);
  if (!finished) return writeFileSync(path.join(folder, "journal"), `${JSON.stringify({ encoder: used })}\n`);
  writeFileSync(path.join(folder, "record.json"), JSON.stringify({ encoder: used, fallback: false }));
  writeFileSync(path.join(folder, "vectors.npy"), "");
  writeFileSync(path.join(folder, "parts.json"), "[]");
  writeFileSync(path.join(folder, "done"), "");
}
const current = (index: string, name: string) => writeFileSync(path.join(index, "CURRENT"), name);
const note = (index: string) => writeFileSync(path.join(index, "PUBLISHED"), "");
function publish(index: string, name: string, used = encoder("bfloat16")) {
  version(index, name, used);
  current(index, name);
  note(index);
}
// A link to a folder: a junction on Windows, which needs no special rights, a symbolic link elsewhere.
const link = (target: string, at: string) => symlinkSync(target, at, "junction");
// A link to a file, which only a reader that follows links could take for the file itself. Windows makes one only with
// the right to (an administrator, or developer mode; refused on this project's own PC), so these cases run where it
// can be made and are skipped elsewhere.
const fileLinks = (() => {
  const dir = fileTempDir("tachi-search-published-links-");
  writeFileSync(path.join(dir, "file"), "");
  try {
    symlinkSync(path.join(dir, "file"), path.join(dir, "link"), "file");
    return true;
  } catch {
    return false;
  }
})();
const fileLink = (target: string, at: string) => symlinkSync(target, at, "file");
// ASCII text in UTF-32, little-endian.
const utf32 = (text: string) => {
  const out = Buffer.alloc(text.length * 4);
  for (let i = 0; i < text.length; i++) out.writeUInt32LE(text.charCodeAt(i), i * 4);
  return out;
};

const nothing: Publication = { current: null, record: { state: "nothing" } };
const unreadable = (name: string | null): Publication => ({ current: name, record: { state: "unreadable" } });

describe("what is published", () => {
  it("is nothing with no folder, an empty folder, an unfinished version or a finished one not published", async () => {
    const s = setup();
    expect(await published(path.join(s.top, "none"), ready(true))).toEqual(nothing);
    expect(await published(s.index, ready(true))).toEqual(nothing);
    version(s.index, A, encoder("bfloat16"), false);
    expect(await published(s.index, ready(true))).toEqual(nothing);
    rmSync(path.join(s.index, A), { recursive: true });
    version(s.index, A);
    expect(await published(s.index, ready(true))).toEqual(nothing);
  });

  it("is nothing when CURRENT names a version that is not finished and nothing was ever published", async () => {
    const s = setup();
    version(s.index, A, encoder("bfloat16"), false);
    current(s.index, A);
    expect(await published(s.index, ready(true))).toEqual(nothing);
    current(s.index, "not a version");
    expect(await published(s.index, ready(true))).toEqual(nothing);
  });

  it("matches a published, finished bfloat16 version where the ready file says the machine runs it", async () => {
    const s = setup();
    publish(s.index, A);
    const matches: Publication = { current: A, record: { state: "matches", precision: "bfloat16" } };
    expect(await published(s.index, ready(true, "nvidia"))).toEqual(matches);
    expect(await published(s.index, ready(true, "cpu"))).toEqual(matches);
  });

  it("takes a bfloat16 version for another encoder's where the ready file says the machine cannot run it", async () => {
    const s = setup();
    publish(s.index, A);
    const other: Publication = {
      current: A,
      record: { state: "another encoder", precision: "bfloat16", why: "machine" },
    };
    expect(await published(s.index, ready(false, "nvidia"))).toEqual(other);
    expect(await published(s.index, ready(false, "cpu"))).toEqual(other);
  });

  it("does not rule bfloat16 out where no ready file says what the machine runs", async () => {
    const s = setup();
    publish(s.index, A);
    expect(await published(s.index, null)).toEqual({ current: A, record: { state: "matches", precision: "bfloat16" } });
  });

  it("matches a float32 version on every machine", async () => {
    const s = setup();
    publish(s.index, A, encoder("float32"));
    const matches: Publication = { current: A, record: { state: "matches", precision: "float32" } };
    for (const r of [ready(true), ready(false), ready(false, "cpu"), null]) {
      expect(await published(s.index, r)).toEqual(matches);
    }
  });

  it("matches a version CURRENT names before the note was written", async () => {
    const s = setup();
    version(s.index, A);
    current(s.index, A);
    expect(await published(s.index, ready(true))).toEqual({
      current: A,
      record: { state: "matches", precision: "bfloat16" },
    });
  });

  it("is another encoder's for another model, revision or splitting rules", async () => {
    for (const other of [{ model: "someone/another-model" }, { revision: "0".repeat(40) }, { rules: "0" }]) {
      const s = setup();
      publish(s.index, A, encoder("bfloat16", other));
      expect(await published(s.index, ready(true))).toEqual({
        current: A,
        record: { state: "another encoder", precision: "bfloat16", why: "version" },
      });
    }
  });

  it("cannot be read when CURRENT names a missing folder, one with no marker, or a name not of the form", async () => {
    const s = setup();
    publish(s.index, A);
    current(s.index, B);
    expect(await published(s.index, ready(true))).toEqual(unreadable(B));
    version(s.index, B, encoder("bfloat16"), false);
    expect(await published(s.index, ready(true))).toEqual(unreadable(B));
    rmSync(path.join(s.index, B), { recursive: true });
    version(s.index, B);
    rmSync(path.join(s.index, B, "done"));
    expect(await published(s.index, ready(true))).toEqual(unreadable(B));
    current(s.index, "gen-2026");
    expect(await published(s.index, ready(true))).toEqual(unreadable(null));
    current(s.index, `../${A}`);
    expect(await published(s.index, ready(true))).toEqual(unreadable(null));
  });

  it("cannot be read when the encoder record is broken", async () => {
    const s = setup();
    publish(s.index, A);
    const record = path.join(s.index, A, "record.json");
    for (const text of [
      "{",
      "[]",
      JSON.stringify({ encoder: encoder("bfloat16") }),
      JSON.stringify({ encoder: ENCODER, fallback: false }),
      JSON.stringify({ encoder: { ...encoder("bfloat16"), extra: "x" }, fallback: false }),
      JSON.stringify({ encoder: { ...encoder("bfloat16"), rules: 1 }, fallback: false }),
      Buffer.from([0xff, 0xfe, 0x7b]),
      // Not UTF-8: a whole record in UTF-16 and in UTF-32, and one byte inside a string that a lenient reader would
      // turn into a replacement character and read as another encoder's record.
      Buffer.from(JSON.stringify({ encoder: encoder("bfloat16"), fallback: false }), "utf16le"),
      Buffer.concat([Buffer.from([0xff, 0xfe, 0, 0]), utf32(JSON.stringify({ encoder: encoder("bfloat16"),
        fallback: false }))]),
      Buffer.from(JSON.stringify({ encoder: encoder("bfloat16"), fallback: false }).replace('"1"', '"1#"'))
        .map((b) => (b === 0x23 ? 0xff : b)),
    ]) {
      writeFileSync(record, text);
      expect(await published(s.index, ready(true))).toEqual(unreadable(A));
    }
  });

  it("reads a record that starts with UTF-8's mark, as Python does", async () => {
    const s = setup();
    publish(s.index, A);
    const text = JSON.stringify({ encoder: encoder("bfloat16"), fallback: false });
    const marked = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]);
    writeFileSync(path.join(s.index, A, "record.json"), marked);
    expect(await published(s.index, ready(true))).toEqual({
      current: A,
      record: { state: "matches", precision: "bfloat16" },
    });
  });

  it("does not follow a CURRENT or a note that is a link: it cannot be read, published or not", async () => {
    const s = setup();
    publish(s.index, A);
    const target = path.join(s.top, "target");
    mkdirSync(target);
    rmSync(path.join(s.index, "PUBLISHED"));
    link(target, path.join(s.index, "PUBLISHED"));
    expect(await published(s.index, ready(true))).toEqual(unreadable(null));
    rmSync(path.join(s.index, "PUBLISHED")); // the link itself, not what it points at
    rmSync(path.join(s.index, "CURRENT"));
    link(target, path.join(s.index, "CURRENT"));
    expect(await published(s.index, ready(true))).toEqual(unreadable(null));
    note(s.index);
    expect(await published(s.index, ready(true))).toEqual(unreadable(null));
  });

  it.skipIf(!fileLinks)("does not follow a CURRENT or a note linked to a file that reads well", async () => {
    const s = setup();
    version(s.index, A);
    const named = path.join(s.top, "named");
    writeFileSync(named, A);
    fileLink(named, path.join(s.index, "CURRENT"));
    expect(await published(s.index, ready(true))).toEqual(unreadable(null));
    note(s.index);
    expect(await published(s.index, ready(true))).toEqual(unreadable(null));
    rmSync(path.join(s.index, "PUBLISHED"));
    rmSync(path.join(s.index, "CURRENT"));
    current(s.index, A);
    writeFileSync(path.join(s.top, "note"), "");
    fileLink(path.join(s.top, "note"), path.join(s.index, "PUBLISHED"));
    expect(await published(s.index, ready(true))).toEqual(unreadable(null));
  });

  it("cannot be read when CURRENT is gone from a published index, after the 1.4 s it is retried", async () => {
    const s = setup();
    publish(s.index, A);
    rmSync(path.join(s.index, "CURRENT"));
    const start = performance.now();
    expect(await published(s.index, ready(true))).toEqual(unreadable(null));
    expect(performance.now() - start).toBeGreaterThanOrEqual(CURRENT_LIMIT - 20);
  });

  it("reads a CURRENT that comes back while it is retried", async () => {
    const s = setup();
    publish(s.index, A);
    rmSync(path.join(s.index, "CURRENT"));
    setTimeout(() => current(s.index, A), CURRENT_LIMIT / 4);
    expect(await published(s.index, ready(true))).toEqual({
      current: A,
      record: { state: "matches", precision: "bfloat16" },
    });
  });

  // Codex third review, point 3: as Python's reader, which refuses it (search/code_search.py, _index_linked).
  it("does not follow an index folder that is itself a junction to a valid index: it cannot be read", async () => {
    const s = setup();
    const elsewhere = path.join(s.top, "elsewhere");
    mkdirSync(elsewhere);
    publish(elsewhere, A);
    rmSync(s.index, { recursive: true });
    link(elsewhere, s.index);
    expect(await published(s.index, ready(true))).toEqual(unreadable(null));
  });

  it("does not follow a correctly named junction to a valid version: it cannot be read", async () => {
    const s = setup();
    publish(s.index, A);
    const elsewhere = path.join(s.top, "elsewhere");
    mkdirSync(elsewhere);
    version(elsewhere, B);
    link(path.join(elsewhere, B), path.join(s.index, B));
    current(s.index, B);
    expect(await published(s.index, ready(true))).toEqual(unreadable(B));
  });

  // The link's target is a whole valid version, holding a marker and a record of its own.
  it("does not follow a marker or a record that is a link to a folder: it cannot be read", async () => {
    for (const file of ["done", "record.json"]) {
      const s = setup();
      publish(s.index, A);
      version(s.top, B);
      rmSync(path.join(s.index, A, file));
      link(path.join(s.top, B), path.join(s.index, A, file));
      expect(await published(s.index, ready(true))).toEqual(unreadable(A));
    }
  });

  // The link's target is the valid marker or record itself, so only a reader that follows it would find it well.
  it.skipIf(!fileLinks)("does not follow a marker or a record linked to a valid one: it cannot be read", async () => {
    for (const file of ["done", "record.json"]) {
      const s = setup();
      publish(s.index, A);
      version(s.top, B);
      rmSync(path.join(s.index, A, file));
      fileLink(path.join(s.top, B, file), path.join(s.index, A, file));
      expect(await published(s.index, ready(true))).toEqual(unreadable(A));
    }
  });
});

// Every folder below is made by step 3's own Python code (search/code_search.py, loaded through the stand-in model's
// helper, tests/search/py/fake_model.py). A kill is stood in for by an error at the same point, which leaves the same
// files. For each folder, and for a machine that runs bfloat16 and one that does not, the script prints what
// Searcher.status() says (its "current" and "record").
const SCRIPT = String.raw`
import importlib.util, json, os, sys
import numpy as np
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("fake_model", sys.argv[1])
fm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fm)
cs, top, W = fm.cs, sys.argv[2], fm.WIDTH

def version(index, used=None, fallback=False):
    journal = cs.start(index, used or cs.encoder("bfloat16"), fallback, W)
    journal.add("ab" * 32, [0.5] * W)
    journal.finish(np.array([[0.5] * W], dtype=np.float32), [{"file": "a.ts", "first": 1, "last": 2, "key": "ab" * 32}])
    return journal.name

def unfinished(index):
    journal = cs.start(index, cs.encoder("bfloat16"), False, W)
    journal.add("ab" * 32, [0.5] * W)
    journal.close()
    return journal.name

def published(index, used=None, fallback=False):
    name = version(index, used, fallback)
    cs.publish(index, name)
    return name

def put(index, name, text):
    with open(os.path.join(index, name), "w", encoding="utf-8") as f:
        f.write(text)

def link(target, at):
    if os.name == "nt":
        import _winapi
        _winapi.CreateJunction(target, at)
    else:
        os.symlink(target, at, target_is_directory=True)

def failing(name, error):
    def fail(*args):
        raise error
    return name, fail

def under(patch, act):
    name, value = patch
    kept = getattr(cs, name)
    setattr(cs, name, value)
    try:
        act()
    except Exception:
        pass
    finally:
        setattr(cs, name, kept)

def no_marker(index):
    os.remove(os.path.join(index, published(index), cs.MARKER))

def file_link(target, at):
    os.symlink(target, at)

def can_link_files():
    try:
        file_link(sys.argv[1], os.path.join(top, "a file link"))
    except OSError:
        return False
    os.remove(os.path.join(top, "a file link"))
    return True

def elsewhere(index):
    """A whole valid version outside the index folder, with a marker and a record of its own, as a link's target."""
    folder = os.path.join(top, os.path.basename(os.path.dirname(index)) + " elsewhere")
    os.mkdir(folder)
    return os.path.join(folder, version(folder))

def linked(index, file):
    name = published(index)
    os.remove(os.path.join(index, name, file))
    link(elsewhere(index), os.path.join(index, name, file))

def file_linked(index, file):
    name = published(index)
    os.remove(os.path.join(index, name, file))
    file_link(os.path.join(elsewhere(index), file), os.path.join(index, name, file))

def current_linked(index, note, to_file):
    name = published(index)
    os.remove(os.path.join(index, cs.CURRENT))
    if not note:
        os.remove(os.path.join(index, cs.NOTE))
    if to_file:
        named = os.path.basename(os.path.dirname(index)) + " named"
        put(top, named, name)
        file_link(os.path.join(top, named), os.path.join(index, cs.CURRENT))
    else:
        link(elsewhere(index), os.path.join(index, cs.CURRENT))

def note_linked(index, to_file):
    published(index)
    os.remove(os.path.join(index, cs.NOTE))
    if to_file:
        put(top, os.path.basename(os.path.dirname(index)) + " note", "")
        file_link(os.path.join(top, os.path.basename(os.path.dirname(index)) + " note"), os.path.join(index, cs.NOTE))
    else:
        link(elsewhere(index), os.path.join(index, cs.NOTE))

def record_in(index, data):
    name = published(index)
    with open(os.path.join(index, name, cs.RECORD), "wb") as f:
        f.write(data)

RECORD_TEXT = json.dumps({"encoder": cs.encoder("bfloat16"), "fallback": False})

def junction(index):
    published(index)
    elsewhere = os.path.join(top, "junction-elsewhere")
    os.mkdir(elsewhere)
    name = version(elsewhere)
    link(os.path.join(elsewhere, name), os.path.join(index, "gen-20200101T000000000001Z"))
    put(index, cs.CURRENT, "gen-20200101T000000000001Z")

def index_linked(index):
    """The project's index folder itself a link to a whole valid index (Codex third review, point 3)."""
    os.rmdir(index)
    target = os.path.join(top, "index-elsewhere")
    os.mkdir(target)
    published(target)
    link(target, index)

FIXTURES = {
    "an empty folder": lambda index: None,
    "an unfinished version alone": unfinished,
    "a version killed after its marker, never published": version,
    "a first switch that failed": lambda index: under(failing("_replace", OSError(5, "a stand-in failure")),
                                                      lambda: published(index)),
    "a later switch that failed": lambda index: (published(index), under(
        failing("_replace", OSError(5, "a stand-in failure")), lambda: published(index))),
    "killed after the switch, before the note": lambda index: under(failing("_write_note", RuntimeError("killed")),
                                                                    lambda: published(index)),
    "a bfloat16 index": published,
    "a float32 index": lambda index: published(index, cs.encoder("float32"), True),
    "another model": lambda index: published(index, {**cs.encoder("bfloat16"), "model": "someone/another-model"}),
    "another revision": lambda index: published(index, {**cs.encoder("bfloat16"), "revision": "0" * 40}),
    "other splitting rules": lambda index: published(index, {**cs.encoder("bfloat16"), "rules": "0"}),
    "CURRENT naming a missing folder": lambda index: (published(index),
                                                      put(index, cs.CURRENT, "gen-20200101T000000000001Z")),
    "CURRENT naming an unfinished version": lambda index: (published(index),
                                                           put(index, cs.CURRENT, unfinished(index))),
    "CURRENT naming an unfinished version, never published": lambda index: put(index, cs.CURRENT, unfinished(index)),
    "CURRENT naming a finished version whose marker is gone": no_marker,
    "a name not of the form": lambda index: (published(index), put(index, cs.CURRENT, "not a version")),
    "a broken record": lambda index: put(os.path.join(index, published(index)), cs.RECORD, "{"),
    "a record without its fallback": lambda index: put(os.path.join(index, published(index)), cs.RECORD,
                                                       json.dumps({"encoder": cs.encoder("bfloat16")})),
    "CURRENT gone from a published index": lambda index: (published(index),
                                                          os.remove(os.path.join(index, cs.CURRENT))),
    "a junction to a valid version": junction,
    "the index folder is a junction to a valid index": index_linked,
    "a marker that is a link": lambda index: linked(index, cs.MARKER),
    "a record that is a link": lambda index: linked(index, cs.RECORD),
    "the note is a link": lambda index: note_linked(index, False),
    "CURRENT is a link, published": lambda index: current_linked(index, True, False),
    "CURRENT is a link, never published": lambda index: current_linked(index, False, False),
    "a record in UTF-16": lambda index: record_in(index, RECORD_TEXT.encode("utf-16")),
    "a record in UTF-32": lambda index: record_in(index, RECORD_TEXT.encode("utf-32")),
    "a record with a byte that is not UTF-8": lambda index: record_in(
        index, RECORD_TEXT.replace('"1"', '"1#"').encode("utf-8").replace(b"#", b"\xff")),
    "a record starting with UTF-8's mark": lambda index: record_in(index, RECORD_TEXT.encode("utf-8-sig")),
}
# A link to a file, which only a reader that follows links could take for the file itself: made only where the system
# allows it (on Windows, an administrator or developer mode), and left out, by name, elsewhere.
FILE_LINKS = {
    "a marker linked to a valid one": lambda index: file_linked(index, cs.MARKER),
    "a record linked to a valid one": lambda index: file_linked(index, cs.RECORD),
    "the note linked to a file": lambda index: note_linked(index, True),
    "CURRENT linked to a file naming the version, published": lambda index: current_linked(index, True, True),
    "CURRENT linked to a file naming the version, never published": lambda index: current_linked(index, False, True),
}
skipped = []
if can_link_files():
    FIXTURES.update(FILE_LINKS)
else:
    skipped = list(FILE_LINKS)

out = {"no folder": os.path.join(top, "no folder", "index")}
for name, make in FIXTURES.items():
    index = os.path.join(top, name, "index")
    os.makedirs(index)
    make(index)
    out[name] = index

said = {}
for name, index in out.items():
    said[name] = {"index": index}
    for bfloat16 in (True, False):
        for hook, value in fm.Fake(device="cuda" if bfloat16 else "cpu", bfloat16=bfloat16).hooks().items():
            setattr(cs, hook, value)
        searcher = cs.Searcher(index, os.path.join(top, "build.lock"), cs.Models(os.path.join(top, "model")))
        searcher.begin()
        status = searcher.status()
        searcher.close()
        said[name][str(bfloat16)] = {"current": status["current"], "record": status["record"]}
print(json.dumps({"said": said, "skipped": skipped}))
`;

interface Said {
  current: string | null;
  record: { state: string; precision?: string; why?: string };
}

// Python's words for why an index is another encoder's (search/code_search.py, _not_here), as this reader names them.
// Python also gives its own words for a record that cannot be read, which this reader does not: they are not compared.
const why = (state: string, text: string | undefined) =>
  state !== "another encoder" ? undefined
  : text?.includes("another model or splitting rules") ? "version"
  : text?.includes("which this machine cannot run") ? "machine"
  : text;
const shown = (current: string | null, r: { state: string; precision?: string; why?: string }) =>
  JSON.stringify({ current, state: r.state, precision: r.precision, why: r.why });
const fromPython = (s: Said) => shown(s.current, { ...s.record, why: why(s.record.state, s.record.why) });
const fromHere = (p: Publication) => shown(p.current, p.record);

// What each folder is, on a machine that runs bfloat16 (the plan's step 12 and 2b item 15).
const EXPECTED: Record<string, string> = {
  "no folder": "nothing",
  "an empty folder": "nothing",
  "an unfinished version alone": "nothing",
  "a version killed after its marker, never published": "nothing",
  "a first switch that failed": "nothing",
  "a later switch that failed": "matches",
  "killed after the switch, before the note": "matches",
  "a bfloat16 index": "matches",
  "a float32 index": "matches",
  "another model": "another encoder",
  "another revision": "another encoder",
  "other splitting rules": "another encoder",
  "CURRENT naming a missing folder": "unreadable",
  "CURRENT naming an unfinished version": "unreadable",
  "CURRENT naming an unfinished version, never published": "nothing",
  "CURRENT naming a finished version whose marker is gone": "unreadable",
  "a name not of the form": "unreadable",
  "a broken record": "unreadable",
  "a record without its fallback": "unreadable",
  "CURRENT gone from a published index": "unreadable",
  "a junction to a valid version": "unreadable",
  "the index folder is a junction to a valid index": "unreadable",
  "a marker that is a link": "unreadable",
  "a record that is a link": "unreadable",
  "the note is a link": "unreadable",
  "CURRENT is a link, published": "unreadable",
  "CURRENT is a link, never published": "unreadable",
  "a record in UTF-16": "unreadable",
  "a record in UTF-32": "unreadable",
  "a record with a byte that is not UTF-8": "unreadable",
  "a record starting with UTF-8's mark": "matches",
  // Only where links to files can be made (see the script).
  "a marker linked to a valid one": "unreadable",
  "a record linked to a valid one": "unreadable",
  "the note linked to a file": "unreadable",
  "CURRENT linked to a file naming the version, published": "unreadable",
  "CURRENT linked to a file naming the version, never published": "unreadable",
};

describe.skipIf(!python && !process.env.TACHI_TEST_SEARCH_REQUIRED)("what is published, read by both readers", () => {
  it("gives the same answer from Python's status and this reader, for every folder step 3's code makes", async () => {
    if (!python) throw new Error("TACHI_TEST_SEARCH_REQUIRED is set, but TACHI_TEST_SEARCH_PYTHON names no Python");
    const top = tempDir("tachi-search-published-py-");
    // `-B`: no __pycache__ beside search/code_search.py, which the package would otherwise take in.
    const { said, skipped } = JSON.parse(
      execFileSync(python, ["-I", "-B", "-c", SCRIPT, FAKE_MODEL, top], { encoding: "utf8" }),
    ) as { said: Record<string, { index: string; True: Said; False: Said }>; skipped: string[] };
    // The folders holding a link to a file are left out only where this machine cannot make one.
    expect(skipped.length === 0).toBe(fileLinks);
    const expected = Object.fromEntries(Object.entries(EXPECTED).filter(([name]) => !skipped.includes(name)));
    expect(Object.keys(said).sort()).toEqual(Object.keys(expected).sort());
    const differ: string[] = [];
    const states: Record<string, string> = {};
    for (const [name, py] of Object.entries(said)) {
      for (const bfloat16 of [true, false]) {
        const read = await published(py.index, ready(bfloat16));
        if (bfloat16) states[name] = read.record.state;
        const [here, there] = [fromHere(read), fromPython(bfloat16 ? py.True : py.False)];
        if (here !== there) differ.push(`${name}, bfloat16 ${bfloat16}: here ${here}, Python ${there}`);
      }
    }
    expect(states).toEqual(expected);
    expect(differ).toEqual([]);
  }, 60_000);
});
