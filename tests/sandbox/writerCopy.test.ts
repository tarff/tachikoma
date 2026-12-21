import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { copyWhy, diskWhy, writerNotStarted } from "../../src/core/writerText.js";
import { LocalWorkspace } from "../../src/exec/local.js";
import type { TreeEntry } from "../../src/exec/workspace.js";
import { BoxWorkspace } from "../../src/sandbox/boxWorkspace.js";
import { changes } from "../../src/sandbox/changes.js";
import { type DockerRun, launch } from "../../src/sandbox/docker.js";
import { addRow, startLog } from "../../src/sandbox/mergeLog.js";
import { type Manifest, removeCopy, snapshot } from "../../src/sandbox/snapshot.js";
import { endWriters, heldCopies, keep, keptCopies, removeWriter, writerCopy, writerLock } from "../../src/sandbox/writerCopy.js";
import { tempDir, TREE } from "../helpers.js";

// Release 12b plan, step 7: a writer's copy folder, taken on the host, in Tachikoma's data folder at
// writers/<session>/<tN>/.

// Release 12b plan, step 9: every path this process hands node:fs while `spy.state.on`, for the test that a copy taken
// through a box opens nothing in the source folder on the host. Each call is the real one. Step 18's review: `before`,
// when set, runs ahead of each node:fs/promises call, to put another writer's step between two of this one's. Step
// 25b: `sync`, when set, runs ahead of each other call, its own functions named after it (realpathSync.native).
const spy = vi.hoisted(() => {
  const state = {
    on: false,
    paths: [] as string[],
    before: undefined as ((name: string, args: unknown[]) => void) | undefined,
    sync: undefined as ((name: string, args: unknown[]) => void) | undefined,
  };
  const wrap = (fn: (...a: unknown[]) => unknown, name = "", promises = false) => {
    const watched = function (this: unknown, ...args: unknown[]) {
      if (promises) state.before?.(name, args);
      else state.sync?.(name, args);
      if (state.on) for (const a of args.slice(0, 2)) if (typeof a === "string") state.paths.push(a);
      return fn.apply(this, args);
    };
    // Its own functions too, realpathSync.native among them.
    for (const [key, own] of Object.entries(fn)) (watched as unknown as Record<string, unknown>)[key] = typeof own === "function" ? wrap(own as (...a: unknown[]) => unknown, `${name}.${key}`) : own;
    return watched;
  };
  const watch = (mod: Record<string, unknown>, promises = false) => {
    const out: Record<string, unknown> = { ...mod };
    for (const [name, fn] of Object.entries(mod)) if (typeof fn === "function" && /^[a-z]/.test(name)) out[name] = wrap(fn as (...a: unknown[]) => unknown, name, promises);
    return out;
  };
  return { state, watch };
});
vi.mock("node:fs", async (original) => spy.watch(await original()));
vi.mock("node:fs/promises", async (original) => spy.watch(await original(), true));

// A test's own folder, holding a project with `tree` in it, a data folder and a folder outside the project for links
// to reach. Plenty of free space unless a test says otherwise.
function world(tree: Record<string, string> = {}) {
  const dir = realpathSync.native(tempDir("tachi-writer-copy-"));
  const root = path.join(dir, "project");
  const data = path.join(dir, "data");
  const outside = path.join(dir, "elsewhere");
  mkdirSync(root);
  mkdirSync(data);
  mkdirSync(outside);
  writeFileSync(path.join(outside, "secret.txt"), "made-up outside text\n");
  const at = (rel: string) => path.join(root, rel);
  for (const [rel, text] of Object.entries(tree)) {
    mkdirSync(path.dirname(at(rel)), { recursive: true });
    writeFileSync(at(rel), text);
  }
  const writer = (id: string) => path.join(data, "writers", "s1", id);
  return { dir, root, data, outside, at, writer };
}
const roomy = { free: async () => Number.MAX_SAFE_INTEGER };
const t2 = { session: "s1", id: "t2", description: "fix the parser" };

// What a successful copy gave, or the test fails with the refusal it got instead.
async function made(...args: Parameters<typeof writerCopy>) {
  const got = await writerCopy(...args);
  if ("refused" in got) throw new Error(`refused: ${got.refused}`);
  return got;
}

describe("writerCopy", () => {
  it("makes writers/<session>/<tN>/ with base/, work/ and a manifest under its holding name, not listed as kept", async () => {
    const w = world(TREE);
    const got = await made(w.root, t2, w.data, roomy);
    const folder = w.writer("t2");
    expect(got.folder).toBe(folder);
    expect(got.base).toBe(path.join(folder, "base"));
    expect(got.work).toBe(path.join(folder, "work"));
    // As copy mode makes its copy: ignored files in, .git out.
    for (const rel of ["src/a.ts", "build/out.js", "x.log"]) expect(readFileSync(path.join(got.work, rel), "utf8")).toBe(TREE[rel]);
    expect(existsSync(path.join(got.work, ".git"))).toBe(false);
    expect(JSON.parse(readFileSync(path.join(folder, "manifest.pending.json"), "utf8"))).toEqual(got.manifest);
    expect(existsSync(path.join(folder, "manifest.json"))).toBe(false);
    expect(existsSync(path.join(w.data, "copies"))).toBe(false);
    expect(await keptCopies("s1", w.data)).toEqual([]);
    expect((await heldCopies("s1", w.data)).map((c) => c.folder)).toEqual([folder]);
  });

  it("is left in place when a copy-mode session copy is removed whole", async () => {
    const w = world(TREE);
    const got = await made(w.root, t2, w.data, roomy);
    const session = await snapshot(w.root, "s1", w.data);
    await removeCopy(path.dirname(session.work));
    expect(existsSync(path.join(w.data, "copies", "s1"))).toBe(false);
    expect(readFileSync(path.join(got.work, "src/a.ts"), "utf8")).toBe(TREE["src/a.ts"]);
    expect(existsSync(path.join(got.folder, "manifest.pending.json"))).toBe(true);
  });

  it("refuses with what is needed and what is free when the disk is short, leaving nothing behind", async () => {
    const w = world(TREE);
    // Twice the files the copy would hold (base/ and work/), .git left out as the copy leaves it.
    const bytes = Object.entries(TREE)
      .filter(([rel]) => !rel.startsWith(".git/"))
      .reduce((n, [, text]) => n + Buffer.byteLength(text), 0);
    const asked: string[] = [];
    const free = async (folder: string) => (asked.push(folder), 2 * bytes - 1);
    expect(await writerCopy(w.root, t2, w.data, { free })).toEqual({ refused: diskWhy(2 * bytes, 2 * bytes - 1) });
    expect(asked).toEqual([w.data]); // the disk the data folder is on
    expect(existsSync(path.join(w.data, "writers"))).toBe(false);
    // Exactly enough is enough.
    expect("refused" in (await writerCopy(w.root, t2, w.data, { free: async () => 2 * bytes }))).toBe(false);
  });

  it("removes a copy stopped part way, and gives the stop back", async () => {
    const w = world(TREE);
    const stop = new AbortController();
    const copied = () => stop.abort();
    await expect(writerCopy(w.root, t2, w.data, { ...roomy, copied, signal: stop.signal })).rejects.toThrow(/aborted/i);
    expect(existsSync(w.writer("t2"))).toBe(false);
  });

  it("removes a copy the snapshot refuses, and gives its words back", async () => {
    const w = world({ "a.txt": "one\n", "b.txt": "two\n" });
    // The file changes after each copy of it, so the snapshot refuses ("would not hold still").
    let n = 0;
    const copied = (rel: string) => {
      if (rel === "a.txt") writeFileSync(w.at("a.txt"), `changed ${++n}\n`);
    };
    const got = await writerCopy(w.root, t2, w.data, { ...roomy, copied });
    // The words' own full stop dropped, as W72 adds its own (step 7's review).
    expect(got).toEqual({
      refused: copyWhy("The project would not hold still while it was copied (a.txt kept changing); try again when nothing is writing to it"),
    });
    expect(writerNotStarted("t2", "refused" in got ? got.refused : "")).toBe(
      "t2 was not started: the project could not be copied: The project would not hold still while it was copied (a.txt kept changing); try again when nothing is writing to it.",
    );
    expect(existsSync(w.writer("t2"))).toBe(false);
  });

  // Step 18's review, F2: the folders above the copy's that the call made, writers/ and writers/<session>/, go too.
  it("leaves no writers/ folder behind after a refused or stopped copy in a new session", async () => {
    const w = world({ "a.txt": "one\n" });
    const copied = () => {
      throw new Error("made-up read failure");
    };
    expect(await writerCopy(w.root, t2, w.data, { ...roomy, copied })).toEqual({ refused: copyWhy("made-up read failure") });
    expect(existsSync(path.join(w.data, "writers"))).toBe(false);
    // Stopped after its first file, with more to copy.
    const more = world(TREE);
    const stop = new AbortController();
    await expect(writerCopy(more.root, t2, more.data, { ...roomy, copied: () => stop.abort(), signal: stop.signal })).rejects.toThrow(/aborted/i);
    expect(existsSync(path.join(more.data, "writers"))).toBe(false);
  });

  it("keeps a session's folder it did not make, and one holding another copy, after a refused copy", async () => {
    const w = world({ "a.txt": "one\n" });
    const copied = () => {
      throw new Error("made-up read failure");
    };
    mkdirSync(path.join(w.data, "writers", "s1"), { recursive: true });
    expect("refused" in (await writerCopy(w.root, t2, w.data, { ...roomy, copied }))).toBe(true);
    expect(existsSync(path.join(w.data, "writers", "s1"))).toBe(true);
    const first = await made(w.root, { ...t2, id: "t1" }, w.data, roomy);
    expect("refused" in (await writerCopy(w.root, t2, w.data, { ...roomy, copied }))).toBe(true);
    expect(existsSync(path.join(first.work, "a.txt"))).toBe(true);
    expect(existsSync(w.writer("t2"))).toBe(false);
  });

  // Step 18's review (answer 42): another writer of the session, refused, removes the folders it made just after this
  // one found them there and just before this one makes its own folder in them. `gone` are those folders, removed
  // right before this writer's own mkdir.
  async function raced(w: ReturnType<typeof world>, gone: string[], opts: Parameters<typeof writerCopy>[3]) {
    let done = false;
    spy.state.before = (name, args) => {
      if (done || name !== "mkdir" || args[0] !== w.writer("t2") || args[1] !== undefined) return;
      done = true;
      for (const dir of gone) rmdirSync(dir);
    };
    try {
      return await writerCopy(w.root, t2, w.data, opts);
    } finally {
      spy.state.before = undefined;
    }
  }

  it("makes its folder when another writer's refusal removes the session's folder just before", async () => {
    const w = world({ "a.txt": "one\n" });
    const session = path.join(w.data, "writers", "s1");
    mkdirSync(session, { recursive: true });
    const got = await raced(w, [session], roomy);
    if ("refused" in got) throw new Error(`refused: ${got.refused}`);
    expect(readFileSync(path.join(got.work, "a.txt"), "utf8")).toBe("one\n");
  });

  it("removes the folders it made again when it is then refused itself", async () => {
    const w = world({ "a.txt": "one\n" });
    const session = path.join(w.data, "writers", "s1");
    mkdirSync(session, { recursive: true });
    const copied = () => {
      throw new Error("made-up read failure");
    };
    expect(await raced(w, [session, path.dirname(session)], { ...roomy, copied })).toEqual({ refused: copyWhy("made-up read failure") });
    expect(existsSync(path.join(w.data, "writers"))).toBe(false);
  });

  it("never removes a folder above writers/ after a refused copy, even one it made", async () => {
    const w = world({ "a.txt": "one\n" });
    const data = path.join(w.dir, "new-data");
    const copied = () => {
      throw new Error("made-up read failure");
    };
    expect(await writerCopy(w.root, t2, data, { ...roomy, copied })).toEqual({ refused: copyWhy("made-up read failure") });
    expect(existsSync(path.join(data, "writers"))).toBe(false);
    expect(existsSync(data)).toBe(true);
  });

  // Step 7's review: a removal that fails leaves the copy under its holding name, for the next launch, and the reason
  // or the stop still comes back, not the removal's own error.
  it("gives the reason back when the failed copy cannot be removed", async () => {
    const w = world({ "a.txt": "one\n" });
    const copied = () => {
      throw new Error("made-up read failure.");
    };
    const remove = async () => {
      throw new Error("made-up removal failure");
    };
    expect(await writerCopy(w.root, t2, w.data, { ...roomy, copied, remove })).toEqual({ refused: copyWhy("made-up read failure") });
    expect(existsSync(path.join(w.writer("t2"), "manifest.json"))).toBe(false);
  });

  it("gives the stop back when the stopped copy cannot be removed", async () => {
    const w = world(TREE);
    const stop = new AbortController();
    const copied = () => stop.abort();
    const remove = async () => {
      throw new Error("made-up removal failure");
    };
    await expect(writerCopy(w.root, t2, w.data, { ...roomy, copied, remove, signal: stop.signal })).rejects.toThrow(/aborted/i);
  });

  it("removes a failed copy holding a link to a folder outside it whole, never following the link", async () => {
    const w = world({ "a.txt": "one\n", "b.txt": "two\n" });
    const work = path.join(w.writer("t2"), "work");
    // A junction on Windows needs no special rights; elsewhere it is an ordinary symlink.
    const copied = (rel: string) => {
      if (rel !== "a.txt") return;
      symlinkSync(w.outside, path.join(work, "out"), "junction");
      throw new Error("made-up read failure");
    };
    expect(await writerCopy(w.root, t2, w.data, { ...roomy, copied })).toEqual({ refused: copyWhy("made-up read failure") });
    expect(existsSync(w.writer("t2"))).toBe(false);
    expect(readFileSync(path.join(w.outside, "secret.txt"), "utf8")).toBe("made-up outside text\n");
  });

  it("never copies over a writer folder already there, and leaves it as it was", async () => {
    const w = world(TREE);
    const first = await made(w.root, t2, w.data, roomy);
    const got = await writerCopy(w.root, t2, w.data, roomy);
    expect("refused" in got && got.refused).toMatch(/^the project could not be copied: EEXIST/);
    expect(readFileSync(path.join(first.work, "src/a.ts"), "utf8")).toBe(TREE["src/a.ts"]);
    expect(existsSync(path.join(first.folder, "manifest.pending.json"))).toBe(true);
  });

  it("keeps a link inside the project as a link and leaves out one leading outside or nowhere", async () => {
    const w = world({ "src/a.ts": "inside\n" });
    // A junction on Windows needs no special rights; elsewhere it is an ordinary symlink.
    symlinkSync(w.at("src"), w.at("joined"), "junction");
    symlinkSync(w.outside, w.at("out"), "junction");
    symlinkSync(w.at("missing"), w.at("gone"), "junction");
    const got = await made(w.root, t2, w.data, roomy);
    expect(got.manifest.entries.joined?.type).toBe("link");
    expect(path.resolve(path.dirname(path.join(got.work, "joined")), readlinkSync(path.join(got.work, "joined")))).toBe(path.join(got.work, "src"));
    expect(readFileSync(path.join(got.work, "joined", "a.ts"), "utf8")).toBe("inside\n");
    expect(got.manifest.leftOut.map((l) => l.path).sort()).toEqual(["gone", "out"]);
    for (const rel of ["out", "gone"]) expect(existsSync(path.join(got.work, rel))).toBe(false);
  });

  it("writes its record once, as the copy is made: id, description, parent, pid and the folder its changes go to", async () => {
    const w = world(TREE);
    const got = await made(w.root, t2, w.data, roomy);
    const record = { id: "t2", description: "fix the parser", pid: process.pid, to: w.root };
    expect(got.record).toEqual(record);
    expect(JSON.parse(readFileSync(path.join(got.folder, "record.json"), "utf8"))).toEqual(record);
    const child = await made(got.work, { session: "s1", id: "t3", description: "add a test", parent: "t2" }, w.data, roomy);
    expect(child.record).toEqual({ id: "t3", description: "add a test", parent: "t2", pid: process.pid, to: got.work });
  });

  // Release 12b plan, step 32 (answer 115, question 1): a copy taken from copy mode's session copy names the real project
  // too, for when the session's copy is gone; a nested writer's takes its parent's.
  it("names the real project in the record of a copy taken from copy mode's session copy, and in its nested writer's", async () => {
    const w = world(TREE);
    const session = path.join(w.data, "copies", "s1");
    await snapshot(w.root, "s1", w.data);
    expect(existsSync(path.join(session, "manifest.pending.json"))).toBe(true);
    const got = await made(path.join(session, "work"), t2, w.data, roomy);
    const to = realpathSync.native(path.join(session, "work"));
    // With the session copy's name (Codex's review, answer 130), here the conversation's, as nothing was resumed.
    const record = { id: "t2", description: "fix the parser", pid: process.pid, to, project: w.root, copy: "s1" };
    expect(got.record).toEqual(record);
    expect(JSON.parse(readFileSync(path.join(got.folder, "record.json"), "utf8"))).toEqual(record);
    const child = await made(got.work, { session: "s1", id: "t3", description: "add a test", parent: "t2" }, w.data, roomy);
    expect(child.record).toEqual({ id: "t3", description: "add a test", parent: "t2", pid: process.pid, to: got.work, project: w.root, copy: "s1" });
  });

  it("gives the manifest its final name when the copy is kept, and then lists it with its record", async () => {
    const w = world(TREE);
    const got = await made(w.root, t2, w.data, roomy);
    await keep(got.folder);
    expect(existsSync(path.join(got.folder, "manifest.pending.json"))).toBe(false);
    expect(JSON.parse(readFileSync(path.join(got.folder, "manifest.json"), "utf8"))).toEqual(got.manifest);
    expect(await keptCopies("s1", w.data)).toEqual([{ folder: got.folder, manifest: got.manifest, record: got.record }]);
    expect(await heldCopies("s1", w.data)).toEqual([]);
  });

  it("writes into a kept child's folder its parent's copy and destination, which still read once the parent's folder is gone", async () => {
    const w = world(TREE);
    const parent = await made(w.root, { session: "s1", id: "t1", description: "the parent" }, w.data, roomy);
    const child = await made(parent.work, { session: "s1", id: "t3", description: "the child", parent: "t1" }, w.data, roomy);
    await keep(child.folder);
    const applies = { copy: parent.folder, to: w.root };
    expect(JSON.parse(readFileSync(path.join(child.folder, "parent.json"), "utf8"))).toEqual(applies);
    await removeWriter(parent.folder);
    expect(existsSync(parent.folder)).toBe(false);
    expect(await keptCopies("s1", w.data)).toEqual([{ folder: child.folder, manifest: child.manifest, record: child.record, parent: applies }]);
  });

  it("has its lock beside the writer folder, not in it", async () => {
    const w = world();
    expect(writerLock(w.writer("t2"))).toBe(`${w.writer("t2")}.lock`);
  });
});

// Release 12b plan, step 9: the copy taken from a folder a box runs over, read only through that box's workspace, with
// the host's Node in Docker's place. What these cannot show (Linux paths, links made in a box, the executable bit) is
// shown in real Docker (tests/sandbox/boxWorkspace.test.ts).

type Asked = { op: string; path?: string; paths?: string[] };
// As tests/sandbox/boxBytes.test.ts's stand-in runs a call (choice 69): what follows the wrapper's "_" runs as `node
// -e`, here over the test's own folder. Each call's request is recorded (the raw program's as op "raw", with the file it
// is to open; the batched take's as op "takeMany", as its input holds it); `before` is told it before it runs, `after`
// once it has run, and `answer` may change what the helper answered. `program` may give a program to run in the batched
// take's place. Each batched take's stream, as its reader was handed it, is kept in `streams` (release 12b plan, step
// 25b). Anything else docker is asked is answered with exit 0, and the box is said to run.
function standIn(
  hooks: {
    before?: (r: Asked) => void | Promise<void>;
    after?: (r: Asked) => void | Promise<void>;
    answer?: (r: Asked, out: string) => string;
    program?: (r: Asked) => string | undefined;
  } = {},
) {
  const asked: Asked[] = [];
  const streams: Buffer[] = [];
  const run: DockerRun = async (args, o = {}) => {
    if (args.includes("{{.State.Running}}")) return { code: 0, out: "true\n", err: "" };
    if (args[0] !== "exec" || args[1] !== "-i") return { code: 0, out: "", err: "" };
    const rest = args.slice(args.indexOf("_") + 1);
    const r: Asked = o.input ? (JSON.parse(o.input.toString("utf8")) as { request: Asked }).request : { op: "raw", path: rest[2] };
    asked.push(r);
    await hooks.before?.(r);
    rest[0] = (r.op === "takeMany" && hooks.program?.(r)) || rest[0]!;
    const pieces: Buffer[] = [];
    const read = o.read;
    const got = await launch(process.execPath, ["-e", ...rest], read ? { ...o, read: (p) => (pieces.push(Buffer.from(p)), read(p)) } : o);
    if (read) streams.push(Buffer.concat(pieces));
    await hooks.after?.(r);
    return hooks.answer ? { ...got, out: hooks.answer(r, got.out) } : got;
  };
  return { run, asked, streams, calls: (op: string, file?: string) => asked.filter((r) => r.op === op && (file === undefined || r.path === file)).length };
}
// The batched take's stream as the tests here write one (boxBytes.test.ts says more): a mark of one byte, some with a
// four-byte length after it.
const sized = (m: string, n: number) => {
  const b = Buffer.alloc(5);
  b.write(m, 0, "latin1");
  b.writeUInt32BE(n, 1);
  return b;
};
// A take program of the test's own: it reads its input to the end, writes `stream`, then `answer`, and ends with `code`.
const fakeTake = (stream: Buffer, answer: object, code: number) =>
  `process.stdin.resume().on("end",()=>process.stdout.write(Buffer.from(${JSON.stringify(stream.toString("base64"))},"base64"),()=>{` +
  `process.stderr.write(${JSON.stringify(`${JSON.stringify(answer)}\n`)});process.exitCode=${code}}))`;
// `box` without the methods named, each other one bound to it, as a workspace that has none of those would be.
const without = (box: BoxWorkspace, missing: string[]) =>
  new Proxy(box, {
    get: (target, key) => {
      if (missing.includes(key as string)) return undefined;
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
// The walk's answer, changed by `change`.
const walked = (out: string, change: (entries: TreeEntry[]) => TreeEntry[]) => JSON.stringify({ ok: change((JSON.parse(out) as { ok: TreeEntry[] }).ok) });
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const holdStill = (rel: string) => copyWhy(`The project would not hold still while it was copied (${rel} kept changing); try again when nothing is writing to it`);

// What a manifest says of the tree: each entry, a file's but for its modified time, a link's place in the copy as
// relative to work/; what was left out and why, in order; and whether the folder ignores letter case.
function facts(got: { manifest: Manifest; work: string }) {
  const entries = Object.fromEntries(
    Object.entries(got.manifest.entries).map(([rel, e]) => {
      if (e.type === "file") return [rel, { type: e.type, sha256: e.sha256, exec: e.exec, size: e.size }];
      if (e.type === "folder") return [rel, e];
      const at = path.join(got.work, ...rel.split("/"));
      return [rel, { type: e.type, target: e.target, inCopy: path.relative(got.work, path.resolve(path.dirname(at), e.inCopy)) }];
    }),
  );
  const leftOut = [...got.manifest.leftOut].sort((a, b) => (a.path < b.path ? -1 : 1));
  return { entries, leftOut, ignoresCase: got.manifest.ignoresCase, root: got.manifest.root };
}
// A copy's folder as the host sees it: each entry's path in it, kind, a file's text and a link's place in it.
async function shape(folder: string) {
  return (await new LocalWorkspace(folder).tree()).map((e) => {
    const rel = path.relative(folder, e.path);
    if (e.kind === "file") return { rel, kind: e.kind, text: readFileSync(e.path, "utf8") };
    if (e.kind === "link") return { rel, kind: e.kind, to: path.relative(folder, path.resolve(path.dirname(e.path), e.target)) };
    return { rel, kind: e.kind };
  });
}

describe("writerCopy through a running box", () => {
  it("gives the copy and the manifest a host copy of the same tree gives, taking the files out in one batch", async () => {
    const w = world(TREE);
    // A junction on Windows needs no special rights; elsewhere it is an ordinary symlink.
    symlinkSync(w.at("src"), w.at("joined"), "junction");
    symlinkSync(w.outside, w.at("out"), "junction");
    symlinkSync(w.at("missing"), w.at("gone"), "junction");
    const fake = standIn();
    const box = await made(w.root, t2, w.data, { ...roomy, box: new BoxWorkspace("box1", fake.run, w.root) });
    const host = await made(w.root, { ...t2, id: "t3" }, w.data, roomy);
    expect(facts(box)).toEqual(facts(host));
    expect(await shape(box.work)).toEqual(await shape(host.work));
    expect(await shape(box.base)).toEqual(await shape(host.base));
    expect(box.manifest.leftOut.map((l) => l.path).sort()).toEqual(["gone", "out"]);
    // One walk, the letter-case look, one take of every file and one look at them all after; nothing else asked of the box.
    expect(fake.asked.map((r) => r.op)).toEqual(["tree", "look", "takeMany", "lookMany"]);
  });

  it("opens nothing in the source folder on the host, nor uses the host's workspace there", async () => {
    const w = world({ ...TREE, "sub/deeper/c.txt": "c\n" });
    symlinkSync(w.at("src"), w.at("joined"), "junction");
    const under = (p: string) => {
      const rel = path.relative(w.root, path.resolve(p));
      return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    };
    const host = (["resolve", "readText", "find", "search", "look", "copyOut", "tree"] as const).map((m) => vi.spyOn(LocalWorkspace.prototype, m));
    const take = async (id: string, box?: BoxWorkspace) => {
      spy.state.paths = [];
      spy.state.on = true;
      try {
        await made(w.root, { ...t2, id }, w.data, { ...roomy, ...(box ? { box } : {}) });
      } finally {
        spy.state.on = false;
      }
      return spy.state.paths.filter(under);
    };
    // The spy sees a host copy's reads there, so its seeing none below means none.
    expect((await take("t3")).length).toBeGreaterThan(0);
    expect(await take("t2", new BoxWorkspace("box1", standIn().run, w.root))).toEqual([]);
    for (const m of host) expect(m).not.toHaveBeenCalled();
  });

  it("takes a file again on its own that changed between the batch's take and the look after it, and keeps the second", async () => {
    const w = world({ "a.txt": "one\n", "b.txt": "two\n" });
    const fake = standIn();
    const hooked: string[] = [];
    // The same size, so only the fingerprint tells.
    const copied = (rel: string) => {
      hooked.push(rel);
      if (rel === "a.txt" && hooked.length === 1) writeFileSync(w.at("a.txt"), "ONE\n");
    };
    const got = await made(w.root, t2, w.data, { ...roomy, copied, box: new BoxWorkspace("box1", fake.run, w.root) });
    expect(fake.calls("takeMany")).toBe(1);
    // The batch's file removed, the file taken once more by the single-file route, and the hook run again for it.
    expect(fake.calls("copyOut")).toBe(1);
    expect(fake.calls("copyOut", w.at("a.txt"))).toBe(1);
    expect(hooked).toEqual(["a.txt", "b.txt", "a.txt"]);
    expect(got.manifest.entries["a.txt"]).toMatchObject({ type: "file", sha256: sha("ONE\n") });
    for (const copy of [got.work, got.base]) expect(readFileSync(path.join(copy, "a.txt"), "utf8")).toBe("ONE\n");
  });

  it("takes a file again on its own that was replaced after the take by a new file holding the very same bytes", async () => {
    const w = world({ "a.txt": "one\n", "b.txt": "two\n" });
    const fake = standIn();
    let swaps = 0;
    const copied = (rel: string) => {
      if (rel !== "a.txt" || swaps++ > 0) return;
      writeFileSync(w.at("a.new"), "one\n");
      renameSync(w.at("a.new"), w.at("a.txt"));
    };
    const got = await made(w.root, t2, w.data, { ...roomy, copied, box: new BoxWorkspace("box1", fake.run, w.root) });
    expect(fake.calls("copyOut")).toBe(1);
    expect(fake.calls("copyOut", w.at("a.txt"))).toBe(1);
    expect(got.manifest.entries["a.txt"]).toMatchObject({ type: "file", sha256: sha("one\n") });
  });

  it("refuses with the snapshot's words when the file changes again, leaving nothing behind", async () => {
    const w = world({ "a.txt": "one\n", "b.txt": "two\n" });
    let n = 0;
    const copied = (rel: string) => {
      if (rel === "a.txt") writeFileSync(w.at("a.txt"), `on${++n}\n`);
    };
    const got = await writerCopy(w.root, t2, w.data, { ...roomy, copied, box: new BoxWorkspace("box1", standIn().run, w.root) });
    expect(got).toEqual({ refused: holdStill("a.txt") });
    expect(existsSync(w.writer("t2"))).toBe(false);
  });

  it("holds the bytes of a file edited between the walk and the batch's take, taken once", async () => {
    const w = world({ "a.txt": "one\n", "b.txt": "two\n" });
    const fake = standIn({
      before: (r) => {
        if (r.op === "takeMany") writeFileSync(w.at("a.txt"), "ONE\n");
      },
    });
    const got = await made(w.root, t2, w.data, { ...roomy, box: new BoxWorkspace("box1", fake.run, w.root) });
    expect(fake.calls("takeMany")).toBe(1);
    expect(fake.calls("copyOut")).toBe(0);
    expect(got.manifest.entries["a.txt"]).toMatchObject({ type: "file", sha256: sha("ONE\n"), size: 4 });
    for (const copy of [got.work, got.base]) expect(readFileSync(path.join(copy, "a.txt"), "utf8")).toBe("ONE\n");
  });

  // This covers a link that is there when the take's walk reaches it. A folder swapped for a link in the instant between
  // that walk and the open is the limit the plan notes (plan-fastcopy.md, section 3.2), which no test here can hit on
  // purpose.
  it("fails the copy when a folder became a link between the walk and the take, reading nothing through it", async () => {
    const w = world({ "sub/b.txt": "b\n" });
    writeFileSync(path.join(w.outside, "b.txt"), "outside b\n");
    const fake = standIn({
      before: (r) => {
        if (r.op === "takeMany" && !existsSync(w.at("sub-was"))) {
          renameSync(w.at("sub"), w.at("sub-was"));
          symlinkSync(w.outside, w.at("sub"), "junction");
        }
      },
    });
    const got = await writerCopy(w.root, t2, w.data, { ...roomy, box: new BoxWorkspace("box1", fake.run, w.root) });
    expect(got).toEqual({ refused: holdStill("sub/b.txt") });
    expect(existsSync(w.writer("t2"))).toBe(false);
    // The batch's own stream: that file's record a skip with no bytes at all, then the end marker.
    expect(fake.streams).toEqual([Buffer.concat([sized("R", 0), Buffer.from("SQ", "latin1")])]);
    // The single-file retake, refused by the helper's own walk: no raw program ran, no bytes were taken out.
    expect(fake.calls("copyOut", w.at("sub/b.txt"))).toBe(1);
    expect(fake.calls("raw")).toBe(0);
    expect(readFileSync(path.join(w.outside, "b.txt"), "utf8")).toBe("outside b\n");
  });

  it("takes a link's target from the walk, not from the folder", async () => {
    const w = world({ "src/a.ts": "a\n", "notes/n.txt": "n\n" });
    symlinkSync(w.at("src"), w.at("joined"), "junction");
    // The walk says the link leads to notes; the folder's own link leads to src.
    const fake = standIn({
      answer: (r, out) => (r.op === "tree" ? walked(out, (es) => es.map((e) => (e.path === w.at("joined") ? { ...e, target: w.at("notes") } : e))) : out),
    });
    const got = await made(w.root, t2, w.data, { ...roomy, box: new BoxWorkspace("box1", fake.run, w.root) });
    expect(got.manifest.entries.joined).toMatchObject({ type: "link", target: w.at("notes") });
    expect(readFileSync(path.join(got.work, "joined", "n.txt"), "utf8")).toBe("n\n");
  });

  it("records a file's size and modified time as work/ holds it, and uses the walk's sizes only for the disk check", async () => {
    const w = world({ "a.txt": "one\n", "b.txt": "two\n" });
    const bigger = (r: Asked, out: string) => (r.op === "tree" ? walked(out, (es) => es.map((e) => (e.path === w.at("a.txt") ? { ...e, size: 1000 } : e))) : out);
    const got = await made(w.root, t2, w.data, { ...roomy, box: new BoxWorkspace("box1", standIn({ answer: bigger }).run, w.root) });
    for (const rel of ["a.txt", "b.txt"]) {
      const st = lstatSync(path.join(got.work, rel));
      expect(got.manifest.entries[rel]).toMatchObject({ size: st.size, mtimeMs: st.mtimeMs });
    }
    expect(got.manifest.entries["a.txt"]).toMatchObject({ size: 4 });
    // One byte short of twice the walk's sizes, and far more than twice what the files hold.
    const free = async () => 2 * (1000 + 4) - 1;
    const tight = await writerCopy(w.root, { ...t2, id: "t3" }, w.data, { free, box: new BoxWorkspace("box1", standIn({ answer: bigger }).run, w.root) });
    expect(tight).toEqual({ refused: diskWhy(2 * (1000 + 4), 2 * (1000 + 4) - 1) });
  });

  // Step 9's review: with no name to swap the case of, the copy takes the folder as one that ignores case, so more
  // spellings of `.git` and `.tachikoma` (a box-made `.GIT`) are set aside, not fewer.
  it("takes a folder with no name holding a letter as one that ignores letter case, with no look to tell it", async () => {
    const trees: Record<string, string>[] = [{}, { "1/2": "two\n", "3": "three\n" }];
    for (const tree of trees) {
      const w = world(tree);
      const fake = standIn();
      const got = await made(w.root, t2, w.data, { ...roomy, box: new BoxWorkspace("box1", fake.run, w.root) });
      expect(got.manifest.ignoresCase).toBe(true);
      // No single look at all, the letter-case check's included: the files are looked at in the one batched look.
      expect(fake.calls("look")).toBe(0);
      expect(fake.calls("lookMany")).toBe(Object.keys(tree).length > 0 ? 1 : 0);
    }
  });

  // Step 9's review, a known difference kept: the walk cannot see outside the folder, so through a box a link that
  // leads outside to nothing, written as an absolute path or climbing out, is left out as leading outside, where the
  // host's copy, which can look there, says it leads nowhere. Both leave it out.
  it("leaves out a link leading outside to nothing as one leading outside, where the host says nowhere", async () => {
    const w = world({ "a.txt": "a\n" });
    // A junction on Windows needs no special rights, and may lead to nothing.
    symlinkSync(path.join(w.outside, "missing"), w.at("dangling"), "junction");
    // A relative link that climbs out needs more rights on Windows, so the walk is made to give one.
    const climbing = (r: Asked, out: string) =>
      r.op === "tree" ? walked(out, (es) => [...es, { path: w.at("climbing"), kind: "link", target: path.join("..", "elsewhere", "missing") }]) : out;
    const box = await made(w.root, t2, w.data, { ...roomy, box: new BoxWorkspace("box1", standIn({ answer: climbing }).run, w.root) });
    expect([...box.manifest.leftOut].sort((a, b) => (a.path < b.path ? -1 : 1))).toEqual([
      { path: "climbing", why: "a link that leads outside the project" },
      { path: "dangling", why: "a link that leads outside the project" },
    ]);
    const host = await made(w.root, { ...t2, id: "t3" }, w.data, roomy);
    expect(host.manifest.leftOut).toEqual([{ path: "dangling", why: "a link that leads nowhere" }]);
  });

  it("gives a copy on which the changes, with nothing touched, find no change, an ignored file among it", async () => {
    const w = world({ ".gitignore": "*.log\n", "a.txt": "a\n", "x.log": "log\n" });
    const got = await made(w.root, t2, w.data, { ...roomy, box: new BoxWorkspace("box1", standIn().run, w.root) });
    expect(await changes(got.manifest, got.work)).toEqual({ changes: [], leftOut: [] });
  });

  // Step 8's review: an entry that goes between the walk's listing and its read fails the walk with the system's error.
  it("walks again once when an entry went during the walk, and refuses with the snapshot's words when it goes again", async () => {
    const w = world({ "a.txt": "one\n" });
    // The system's own words for an entry that is not there, as the helper gives them.
    const vanished = (() => {
      try {
        lstatSync(w.at("gone.txt"));
      } catch (err) {
        const e = err as NodeJS.ErrnoException;
        return JSON.stringify({ error: e.message, code: e.code });
      }
      throw new Error("gone.txt is there");
    })();
    const failing = (times: number) => {
      let n = 0;
      return standIn({ answer: (r, out) => (r.op === "tree" && n++ < times ? vanished : out) });
    };
    const once = failing(1);
    const got = await made(w.root, t2, w.data, { ...roomy, box: new BoxWorkspace("box1", once.run, w.root) });
    expect(once.calls("tree")).toBe(2);
    expect(readFileSync(path.join(got.work, "a.txt"), "utf8")).toBe("one\n");
    const twice = failing(2);
    expect(await writerCopy(w.root, { ...t2, id: "t3" }, w.data, { ...roomy, box: new BoxWorkspace("box1", twice.run, w.root) })).toEqual({ refused: holdStill("gone.txt") });
    expect(twice.calls("tree")).toBe(2);
    expect(existsSync(w.writer("t3"))).toBe(false);
  });

  // Release 12b plan, step 25b: the copy's calls into the box no longer grow with its files.
  it("makes the same calls for a small tree and a larger one: one walk, one letter-case look, one take, one batched look", async () => {
    for (const count of [2, 30]) {
      const w = world(Object.fromEntries(Array.from({ length: count }, (_, i) => [`dir${i % 3}/file${i}.txt`, `${i}\n`])));
      const fake = standIn();
      const got = await made(w.root, t2, w.data, { ...roomy, box: new BoxWorkspace("box1", fake.run, w.root) });
      expect(Object.values(got.manifest.entries).filter((e) => e.type === "file")).toHaveLength(count);
      expect(fake.asked.map((r) => r.op)).toEqual(["tree", "look", "takeMany", "lookMany"]);
    }
  });

  it("makes neither batch call for a folder with no files, empty or holding only a folder and a link", async () => {
    const empty = world();
    const linked = world();
    mkdirSync(linked.at("sub"));
    symlinkSync(linked.at("sub"), linked.at("joined"), "junction");
    for (const w of [empty, linked]) {
      const fake = standIn();
      await made(w.root, t2, w.data, { ...roomy, box: new BoxWorkspace("box1", fake.run, w.root) });
      expect(fake.calls("takeMany") + fake.calls("lookMany")).toBe(0);
    }
  });

  it("makes no batched look when the take skips every file, and takes each again on its own", async () => {
    const w = world({ "a.txt": "a\n", "sub/b.txt": "b\n" });
    const files = ["a.txt", "sub/b.txt"];
    const away = (i: number) => path.join(w.dir, `away${i}`);
    // Away for the length of the take, so the take skips each; back for the retakes.
    const fake = standIn({
      before: (r) => {
        if (r.op === "takeMany") files.forEach((f, i) => renameSync(w.at(f), away(i)));
      },
      after: (r) => {
        if (r.op === "takeMany") files.forEach((f, i) => renameSync(away(i), w.at(f)));
      },
    });
    const got = await made(w.root, t2, w.data, { ...roomy, box: new BoxWorkspace("box1", fake.run, w.root) });
    expect(fake.calls("takeMany")).toBe(1);
    expect(fake.calls("lookMany")).toBe(0);
    for (const f of files) expect(fake.calls("copyOut", w.at(f))).toBe(1);
    expect(readFileSync(path.join(got.work, "sub", "b.txt"), "utf8")).toBe("b\n");
  });

  it("takes again on its own, and alone, a file whose folder was gone for the length of the take, never sending it to the batched look", async () => {
    const w = world({ "a.txt": "a\n", "sub/b.txt": "b\n", "c.txt": "c\n" });
    const fake = standIn({
      before: (r) => {
        if (r.op === "takeMany") renameSync(w.at("sub"), w.at("sub-away"));
      },
      after: (r) => {
        if (r.op === "takeMany") renameSync(w.at("sub-away"), w.at("sub"));
      },
    });
    const got = await made(w.root, t2, w.data, { ...roomy, box: new BoxWorkspace("box1", fake.run, w.root) });
    expect(fake.asked.find((r) => r.op === "lookMany")!.paths).toEqual([w.at("a.txt"), w.at("c.txt")]);
    expect(fake.calls("copyOut")).toBe(1);
    expect(fake.calls("copyOut", w.at("sub/b.txt"))).toBe(1);
    for (const [rel, text] of [["a.txt", "a\n"], ["sub/b.txt", "b\n"], ["c.txt", "c\n"]]) {
      expect(got.manifest.entries[rel!]).toMatchObject({ type: "file", sha256: sha(text!) });
      for (const copy of [got.work, got.base]) expect(readFileSync(path.join(copy, rel!), "utf8")).toBe(text);
    }
  });

  it("takes a file again whose batched look failed with 'not there', and fails the copy with any other error that look gave", async () => {
    const w = world({ "a.txt": "a\n", "b.txt": "b\n" });
    const failing = (code: string) =>
      standIn({
        answer: (r, out) => {
          if (r.op !== "lookMany") return out;
          const answers = (JSON.parse(out) as { ok: object[] }).ok;
          return JSON.stringify({ ok: answers.map((a, i) => (i === 0 ? { position: 0, kind: "error", error: `${code}: made up, open '${w.at("a.txt")}'`, code } : a)) });
        },
      });
    const gone = failing("ENOENT");
    const got = await made(w.root, t2, w.data, { ...roomy, box: new BoxWorkspace("box1", gone.run, w.root) });
    expect(gone.calls("copyOut")).toBe(1);
    expect(gone.calls("copyOut", w.at("a.txt"))).toBe(1);
    expect(readFileSync(path.join(got.work, "a.txt"), "utf8")).toBe("a\n");
    const denied = failing("EACCES");
    const refused = await writerCopy(w.root, { ...t2, id: "t3" }, w.data, { ...roomy, box: new BoxWorkspace("box1", denied.run, w.root) });
    expect(refused).toEqual({ refused: copyWhy(`EACCES: made up, open '${w.at("a.txt")}'`) });
    expect(denied.calls("copyOut")).toBe(0);
    expect(existsSync(w.writer("t3"))).toBe(false);
  });

  // Its own limit: 3.4 times, the rule in vitest.config.ts, of its usual 9,841 ms on CI's Windows machine (release
  // 12c's green main CI run).
  it("copies file by file, as before, from a workspace without the batched take, without the batched look, or without both", async () => {
    const w = world(TREE);
    symlinkSync(w.at("src"), w.at("joined"), "junction");
    const host = await made(w.root, { ...t2, id: "t9" }, w.data, roomy);
    const files = Object.values(host.manifest.entries).filter((e) => e.type === "file").length;
    for (const [i, missing] of [["takeMany"], ["lookMany"], ["takeMany", "lookMany"]].entries()) {
      const fake = standIn();
      const got = await made(w.root, { ...t2, id: `t${i + 2}` }, w.data, { ...roomy, box: without(new BoxWorkspace("box1", fake.run, w.root), missing) });
      expect(facts(got)).toEqual(facts(host));
      expect(await shape(got.work)).toEqual(await shape(host.work));
      expect(fake.calls("copyOut")).toBe(files);
      expect(fake.calls("takeMany") + fake.calls("lookMany")).toBe(0);
    }
  }, 34_000);

  it("removes the copy whole and throws the stop when stopped while folders are made, during the take, during the batched look, while files are settled, or during a retake's look", async () => {
    for (const where of ["folders", "take", "look", "settle", "retake"] as const) {
      const w = world({ "a.txt": "one\n", "b.txt": "two\n", "sub/c.txt": "c\n", "z.txt": "z\n" });
      const stop = new AbortController();
      let edits = 0;
      // For the retake: a.txt changes after the take, so it is taken again on its own.
      const copied = (rel: string) => {
        if (where === "retake" && rel === "a.txt" && edits++ === 0) writeFileSync(w.at("a.txt"), "ONE\n");
      };
      const fake = standIn({
        before: (r) => {
          if (where === "take" && r.op === "takeMany") stop.abort();
          if (where === "look" && r.op === "lookMany") stop.abort();
          if (where === "retake" && r.op === "look" && r.path === w.at("a.txt")) stop.abort();
        },
      });
      spy.state.before = (name, args) => {
        if (where === "folders" && name === "mkdir" && args[0] === path.join(w.writer("t2"), "base", "sub")) stop.abort();
        if (where === "settle" && name === "copyFile") stop.abort();
      };
      try {
        const copying = writerCopy(w.root, t2, w.data, { ...roomy, copied, signal: stop.signal, box: new BoxWorkspace("box1", fake.run, w.root) });
        await expect(copying, where).rejects.toThrow(/aborted|^Cancelled$/i);
      } finally {
        spy.state.before = undefined;
      }
      expect(stop.signal.aborted, where).toBe(true);
      expect(existsSync(w.writer("t2")), where).toBe(false);
    }
  });

  it("stops a copy whose stop comes while its links are checked, after every file is settled, and writes no manifest", async () => {
    const w = world({ "sub/a.txt": "a\n" });
    symlinkSync(w.at("sub"), w.at("joined"), "junction");
    const stop = new AbortController();
    const link = path.join(w.writer("t2"), "work", "joined");
    spy.state.sync = (name, args) => {
      if (name === "realpathSync.native" && args[0] === link) stop.abort();
    };
    spy.state.paths = [];
    spy.state.on = true;
    try {
      const copying = writerCopy(w.root, t2, w.data, { ...roomy, signal: stop.signal, box: new BoxWorkspace("box1", standIn().run, w.root) });
      await expect(copying).rejects.toThrow(/aborted/i);
    } finally {
      spy.state.sync = undefined;
      spy.state.on = false;
    }
    expect(stop.signal.aborted).toBe(true);
    expect(spy.state.paths.some((p) => p.includes("manifest.pending.json"))).toBe(false);
    expect(existsSync(w.writer("t2"))).toBe(false);
  });

  it("leaves a stopped copy through a box under its holding name when its removal fails", async () => {
    const w = world({ "a.txt": "a\n" });
    const stop = new AbortController();
    const fake = standIn({
      before: (r) => {
        if (r.op === "takeMany") stop.abort();
      },
    });
    const remove = async () => {
      throw new Error("made-up removal failure");
    };
    const copying = writerCopy(w.root, t2, w.data, { ...roomy, remove, signal: stop.signal, box: new BoxWorkspace("box1", fake.run, w.root) });
    await expect(copying).rejects.toThrow(/^Cancelled$/);
    expect(existsSync(w.writer("t2"))).toBe(true);
    for (const name of ["manifest.json", "manifest.pending.json"]) expect(existsSync(path.join(w.writer("t2"), name))).toBe(false);
  });

  it("refuses the copy with the system's error inside W72's words when the box cannot read a file", async () => {
    const w = world({ "a.txt": "a\n", "b.txt": "b\n" });
    const denied = { error: `EACCES: permission denied, open '${w.at("a.txt")}'`, code: "EACCES" };
    const text = Buffer.from(JSON.stringify(denied), "utf8");
    const stream = Buffer.concat([sized("R", 0), sized("E", text.length), text]);
    const fake = standIn({ program: () => fakeTake(stream, denied, 1) });
    expect(await writerCopy(w.root, t2, w.data, { ...roomy, box: new BoxWorkspace("box1", fake.run, w.root) })).toEqual({ refused: copyWhy(denied.error) });
    expect(existsSync(w.writer("t2"))).toBe(false);
  });

  // JavaScript lists number-like keys first, in number order, whatever order they were added in; so the manifest file's
  // key order is compared with the order the same rows give when added one by one in the walk's order, as the copy
  // always added them.
  it("writes the manifest's rows in the order rows added one by one in the walk's order give, number-like names among them", async () => {
    const w = world({ "3": "three\n", "10/x.txt": "x\n", "a.txt": "a\n", "sub/b.txt": "b\n", "z.txt": "z\n" });
    symlinkSync(w.at("sub"), w.at("joined"), "junction");
    symlinkSync(w.outside, w.at("out"), "junction");
    const got = await made(w.root, t2, w.data, { ...roomy, box: new BoxWorkspace("box1", standIn().run, w.root) });
    const written = JSON.parse(readFileSync(path.join(got.folder, "manifest.pending.json"), "utf8")) as Manifest;
    const oneByOne: Record<string, true> = Object.create(null);
    for (const e of await new LocalWorkspace(w.root).tree()) {
      const rel = path.relative(w.root, e.path).split(path.sep).join("/");
      if (rel in written.entries) oneByOne[rel] = true;
    }
    expect(Object.keys(oneByOne)).toEqual(["3", "10", "10/x.txt", "a.txt", "joined", "sub", "sub/b.txt", "z.txt"]);
    expect(Object.keys(written.entries)).toEqual(Object.keys(oneByOne));
    expect(written.leftOut).toEqual([{ path: "out", why: "a link that leads outside the project" }]);
  });
});

// Release 12b plan, step 31 (choice 10): at a session's end, once every writer of this process has ended, its copies
// still under their holding name (a keep or removal that failed, a box not confirmed gone) are settled, and the kept
// copies of this process are counted for W88. Another process's copies are a later launch's.
describe("endWriters (a session's end)", () => {
  // A copy as writerCopy makes it, its record's process `pid`; `change` writes into its work/ as the writer would.
  async function copyOf(w: ReturnType<typeof world>, id: string, pid = process.pid) {
    const got = await made(w.root, { session: "s1", id, description: `does ${id}` }, w.data, roomy);
    if (pid !== process.pid) writeFileSync(path.join(got.folder, "record.json"), JSON.stringify({ ...got.record, pid }));
    return { ...got, change: (rel: string, text: string) => writeFileSync(path.join(got.work, rel), text) };
  }
  const ids = async (w: ReturnType<typeof world>) => ({
    kept: (await keptCopies("s1", w.data)).map((k) => k.record.id),
    held: (await heldCopies("s1", w.data)).map((h) => h.record?.id),
  });

  it("removes this process's held copy holding no change and one whose merge was done, keeps one holding changes, " +
    "counts the kept, and leaves another process's copy alone", async () => {
    const w = world({ "a.txt": "a\n" });
    await copyOf(w, "t1");
    const t2 = await copyOf(w, "t2");
    t2.change("a.txt", "a, merged\n");
    await addRow(await startLog(t2.folder, 1, { target: w.root, backups: path.join(w.dir, "backups") }), { row: "done" });
    const t3 = await copyOf(w, "t3");
    t3.change("a.txt", "a, conflicting\n");
    const t4 = await copyOf(w, "t4");
    t4.change("b.txt", "b\n");
    await keep(t4.folder); // kept by its writer's end already
    const t5 = await copyOf(w, "t5", process.ppid); // a running process's, not this one's
    const calls: string[][] = [];
    expect(await endWriters({ data: w.data, boxes: false, run: async (args) => (calls.push(args), "missing") })).toBe(2);
    expect(await ids(w)).toEqual({ kept: ["t3", "t4"], held: ["t5"] });
    expect([existsSync(w.writer("t1")), existsSync(t2.folder), existsSync(t5.folder), calls]).toEqual([false, false, true, []]);
  });

  it("with the sandbox on, leaves a held copy unread and held while Docker lists a box over its work/ or cannot tell, " +
    "and settles it once the box is gone", async () => {
    const w = world({ "a.txt": "a\n" });
    const t2 = await copyOf(w, "t2");
    t2.change("a.txt", "a, changed\n");
    const under = (p: string) => {
      const rel = path.relative(t2.work, path.resolve(p));
      return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    };
    const docker =
      (box: "running" | "fails" | "gone"): DockerRun =>
      async (args) => {
        if (args[0] === "version") return { code: 0, out: "linux\n", err: "" };
        if (box === "fails") return { code: 1, out: "", err: "Error response from daemon: boom\n" };
        return { code: 0, out: box === "running" && args.some((a) => a.startsWith("label=tachikoma.folder=")) ? "b0x\n" : "", err: "" };
      };
    for (const box of ["running", "fails"] as const) {
      spy.state.paths = [];
      spy.state.on = true;
      let kept: number;
      try {
        kept = await endWriters({ data: w.data, boxes: true, run: docker(box) });
      } finally {
        spy.state.on = false;
      }
      expect([kept, spy.state.paths.filter(under)]).toEqual([0, []]);
      expect(await ids(w)).toEqual({ kept: [], held: ["t2"] });
    }
    expect(await endWriters({ data: w.data, boxes: true, run: docker("gone") })).toBe(1);
    expect(await ids(w)).toEqual({ kept: ["t2"], held: [] });
  });

  // Release 12d plan, step 10b (answers.md item 7, Q9): a copy whose newest merge log cannot be read is kept at the
  // session's end as at a launch, whatever it holds; a done row inside the damaged log does not count.
  it("at the session's end, a copy with no changes whose newest log cannot be read is kept and counted as kept", async () => {
    const w = world({ "a.txt": "a\n" });
    const t2 = await copyOf(w, "t2");
    const log = path.join(t2.folder, "merge-1.jsonl");
    writeFileSync(log, "not a row\n{\"row\":\"done\"}\n");
    expect(await endWriters({ data: w.data, boxes: false, run: async () => "missing" })).toBe(1);
    expect([await ids(w), existsSync(log)]).toEqual([{ kept: ["t2"], held: [] }, true]);
  });
});
