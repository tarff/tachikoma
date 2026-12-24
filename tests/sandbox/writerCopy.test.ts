import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { repairRefusal } from "../../src/core/loopCommand.js";
import { lockFolder, loopsDir, makeAndTake, recordFolder } from "../../src/core/loopLock.js";
import { recordFile } from "../../src/core/loopRecord.js";
import { copyWhy, diskWhy, mergeUnderWay, mergeUndone, writerNotStarted } from "../../src/core/writerText.js";
import { LocalWorkspace } from "../../src/exec/local.js";
import type { TreeEntry } from "../../src/exec/workspace.js";
import { BoxWorkspace } from "../../src/sandbox/boxWorkspace.js";
import { changes } from "../../src/sandbox/changes.js";
import { type DockerRun, launch } from "../../src/sandbox/docker.js";
import { alive } from "../../src/sandbox/executor.js";
import { checkMerge, writeMerge } from "../../src/sandbox/merge.js";
import { mergeLockFile } from "../../src/sandbox/mergeLock.js";
import { addRow, startLog } from "../../src/sandbox/mergeLog.js";
import { type Manifest, removeCopy, snapshot } from "../../src/sandbox/snapshot.js";
import { endWriters, heldCopies, keep, keptCopies, recoverWriters, removeWriter, writerCopy, writerLock } from "../../src/sandbox/writerCopy.js";
import { RETRY_LIMIT_MS, RETRY_PAUSE_MS, tempDir, TREE } from "../helpers.js";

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

// Release 13a plan, step 16 (R4): a launch's repair of the writer copies left behind (recoverWriters) touches a loop's copy
// only under that loop's lock, tried once and before any other lock, and answers the process that owns the lock whether
// the copy is clear. The loop is lp1: its record, and the copy copy mode made of the project for it, into which its
// writers' changes go. The other process is a real one: tests/core/loopLock-child.ts holds a loop's lock, and
// auth/lock.ts, run by a node of its own, a writer's.
const missing: DockerRun = async () => "missing";
// The process id of a process that ran and is gone, as the launch asks it (executor.ts, alive), asked as
// tests/sandbox/mergeRecover.test.ts asks it.
const gonePid = async () => {
  const child = spawn(process.execPath, ["-e", ""]);
  await once(child, "close");
  const limit = Date.now() + RETRY_LIMIT_MS;
  while (alive(child.pid!)) {
    if (Date.now() > limit) throw new Error(`process ${child.pid} has closed but is still alive after ${RETRY_LIMIT_MS} ms`);
    await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
  }
  return child.pid!;
};

async function loopWorld() {
  const w = world({ "a.txt": "a\n", "z.txt": "z\n" });
  const loops = loopsDir(w.root, w.data);
  mkdirSync(recordFolder(loops, "lp1"), { recursive: true });
  writeFileSync(recordFile(recordFolder(loops, "lp1")), ""); // whatever it says
  const { work } = await snapshot(w.root, "lp1", w.data);
  const copy = path.dirname(work);
  renameSync(path.join(copy, "manifest.pending.json"), path.join(copy, "manifest.json")); // kept, as at the session's start
  const gone = await gonePid();
  // A writer's copy of `from` (the loop's copy by default) in session `session`, its record changed by `record`; its process
  // is gone unless `record` names another. It holds a change to both files.
  const copyOf = async (id: string, o: { session?: string; from?: string; parent?: string; copy?: string; record?: Record<string, unknown> } = {}) => {
    const writer = { session: o.session ?? "lp1", id, description: `does ${id}`, copy: o.copy ?? "lp1", ...(o.parent ? { parent: o.parent } : {}) };
    const got = await made(o.from ?? work, writer, w.data, roomy);
    writeFileSync(path.join(got.folder, "record.json"), JSON.stringify({ ...got.record, pid: gone, ...o.record }));
    for (const rel of ["a.txt", "z.txt"]) writeFileSync(path.join(got.work, rel), `${rel}, changed by ${id}\n`);
    return got;
  };
  // The writer's merge into `into`, cut for good once z.txt, its last file, was moved into place, as a crash cuts it.
  // `at`: where its backups go.
  const halfMerged = async (c: { folder: string; work: string; manifest: Manifest }, at: string, into = work): Promise<string> => {
    const plan = await checkMerge(c, { host: into }, { protectedOf: () => undefined });
    const backups = { root: w.dir, rel: `backups/${at}` };
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    const step = (stage: string, rel: string) => (stage === "moved" && rel === "z.txt" ? (reach(), new Promise<void>(() => {})) : undefined);
    const ended = writeMerge(c, { host: into }, into, plan, { backups, step }).then((got) => {
      throw new Error(`the merge ended: ${JSON.stringify(got)}`);
    });
    await Promise.race([reached, ended]);
    expect(readFileSync(path.join(into, "z.txt"), "utf8")).toBe(readFileSync(path.join(c.work, "z.txt"), "utf8"));
    return path.join(w.dir, "backups", at, "1");
  };
  // A writer's copy whose merge into the loop's copy was cut short: the state most tests begin with.
  const cutShort = async (id = "t1", o: Parameters<typeof copyOf>[1] = {}) => {
    const c = await copyOf(id, o);
    return { ...c, backups: await halfMerged(c, id) };
  };
  const texts = (folder = work) => ["a.txt", "z.txt"].map((rel) => readFileSync(path.join(folder, rel), "utf8"));
  // A second loop of the project, lp2, with its record and its copy; its lock's folder.
  const anotherLoop = async () => {
    mkdirSync(recordFolder(loops, "lp2"));
    writeFileSync(recordFile(recordFolder(loops, "lp2")), "");
    await snapshot(w.root, "lp2", w.data);
    return lockFolder(loops, "lp2");
  };
  return { ...w, loops, work, copy, gone, lock: lockFolder(loops, "lp1"), copyOf, halfMerged, cutShort, texts, anotherLoop };
}
type LoopWorld = Awaited<ReturnType<typeof loopWorld>>;
const AS_WAS = ["a\n", "z\n"];
const HALF = (id: string) => [`a.txt, changed by ${id}\n`, `z.txt, changed by ${id}\n`];

// Every entry of a folder, each file with its bytes and the time it was last written.
const everything = (folder: string) =>
  Object.fromEntries(
    readdirSync(folder, { recursive: true, withFileTypes: true }).map((e) => {
      const p = path.join(e.parentPath, e.name);
      return [path.relative(folder, p), e.isFile() ? [readFileSync(p).toString("base64"), lstatSync(p).mtimeMs] : "folder"];
    }),
  );

// A second process, ended at the test's end at the latest; its answer is what the first line `line` matches says.
async function second(args: string[], line: RegExp) {
  const child = spawn(process.execPath, ["--import", "tsx", ...args], { stdio: ["pipe", "pipe", "inherit"] });
  const closed = new Promise<void>((resolve) => child.on("close", () => resolve()));
  const end = async () => {
    child.kill("SIGKILL");
    await closed;
  };
  onTestFinished(end);
  let out = "";
  const answer = await new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (d) => {
      const said = line.exec((out += d));
      if (said) resolve(said[1]!);
    });
    void closed.then(() => reject(new Error(`the helper ended after saying "${out}"`)));
  });
  return { answer, pid: child.pid!, end };
}
// One that tries a loop's lock once, and holds one it took until it is ended.
const other = (w: LoopWorld, mode: "take" | "make", lock = w.lock) => {
  writeFileSync(path.join(w.dir, "go"), "");
  return second([path.resolve("tests/core/loopLock-child.ts"), mode, lock, path.join(w.dir, "go")], /^ready\r?\n(\w+)\r?\n/);
};
const holding = async (w: LoopWorld, lock = w.lock) => {
  const h = await other(w, "make", lock);
  expect(h.answer).toBe("took");
  return h;
};
// What a second process's try of the loop's lock is told, the lock let go again.
const tried = async (w: LoopWorld) => {
  const { answer, end } = await other(w, "take");
  await end();
  return answer;
};
// One that holds a writer's lock until the file `go` is there.
const holdingWriter = async (folder: string, go: string) => {
  const code = `import { existsSync } from "node:fs";
    const { withLock } = await import(${JSON.stringify(pathToFileURL(path.resolve("src/auth/lock.ts")).href)});
    process.stdin.on("close", () => process.exit()).resume();
    await withLock(${JSON.stringify(writerLock(folder))}, async () => {
      console.log("took");
      while (!existsSync(${JSON.stringify(go)})) await new Promise((r) => setTimeout(r, 20));
    });
    process.exit();`;
  expect((await second(["--input-type=module", "-e", code], /^(took)\r?\n/)).answer).toBe("took");
};
// Whatever a test told the file calls to do is undone at its end.
const onCalls = (sync?: typeof spy.state.sync, before?: typeof spy.state.before) => {
  Object.assign(spy.state, { sync, before });
  onTestFinished(() => void Object.assign(spy.state, { sync: undefined, before: undefined }));
};
// Docker with a box running over `folder`, or, with none, over nothing.
const boxOverIt = (folder?: string): DockerRun => async (args) => {
  const label = folder && `label=tachikoma.folder=${path.basename(mergeLockFile(folder, "x"), ".lock")}`;
  return { code: 0, out: args[0] === "version" ? "linux\n" : label && args.includes(label) ? "b0x\n" : "", err: "" };
};

describe("a loop's copy:", { timeout: 60_000 }, () => {
  it("while another process holds the loop's lock, a half-done merge into it is left byte for byte, nothing said; " +
    "with the lock free it is undone as before, and the lock is free again", async () => {
    const w = await loopWorld();
    const t1 = await w.cutShort();
    const h = await holding(w);
    const before = everything(w.dir);
    expect(before[path.relative(w.dir, path.join(t1.folder, "merge-1.jsonl"))]).toBeDefined();
    const said: string[] = [];
    const asked: string[] = []; // the locks tried: the loop's is no file, so none at all
    onCalls((name, args) => {
      if (name === "linkSync") asked.push(String(args[1]));
    });
    for (const run of [missing, boxOverIt()]) expect(await recoverWriters({ data: w.data, run, say: (l: string) => said.push(l) })).toStrictEqual({ lines: [] });
    expect([everything(w.dir), said, asked]).toEqual([before, [], []]);
    await h.end();
    expect(await recoverWriters({ data: w.data, run: missing })).toStrictEqual({ lines: [mergeUndone("t1", w.work)] });
    expect([w.texts(), (await keptCopies("lp1", w.data)).map((k) => k.record.id)]).toEqual([AS_WAS, ["t1"]]);
    expect(await tried(w)).toBe("took");
    expect(readdirSync(w.lock).filter((n) => !n.startsWith("use.lock"))).toEqual([]); // no note was ever written
  });

  // The three ways a folder names the loop's copy (R4), each alone: its record's `to`, its record's `copy`, its newest log.
  it("is known by where the record merges, by the copy the record names, or by the log's folder alone, and each such " +
    "tree is left whole while the lock is held", async () => {
    const elsewhere = { to: path.resolve("..", "made-up", "elsewhere"), project: undefined };
    for (const way of ["to", "copy", "log"] as const) {
      const w = await loopWorld();
      const named = { to: { copy: undefined, project: undefined }, copy: { ...elsewhere }, log: { ...elsewhere, copy: undefined } }[way];
      const c = await w.copyOf("t1", { session: "s9", record: named });
      if (way === "log") await w.halfMerged(c, "t1");
      const h = await holding(w);
      const before = everything(w.dir);
      expect(await recoverWriters({ data: w.data, run: missing })).toStrictEqual({ lines: [] });
      expect(everything(w.dir), way).toEqual(before);
      await h.end();
      expect(await recoverWriters({ data: w.data, run: missing })).toStrictEqual({ lines: way === "log" ? [mergeUndone("t1", w.work)] : [] });
      expect([w.texts(), (await keptCopies("s9", w.data)).map((k) => k.record.id)], way).toEqual([AS_WAS, ["t1"]]);
    }
  });

  it("a log that ended names no copy still to be repaired: the tree of another folder is settled while the lock is held", async () => {
    const w = await loopWorld();
    const c = await w.copyOf("t1", { session: "s9", record: { to: path.join(w.dir, "elsewhere"), project: undefined, copy: undefined } });
    await addRow(await startLog(c.folder, 1, { target: w.work, backups: path.join(w.dir, "backups") }), { row: "done" });
    await holding(w);
    expect(await recoverWriters({ data: w.data, run: missing })).toStrictEqual({ lines: [] });
    expect(existsSync(c.folder)).toBe(false);
  });

  it("the process that owns the lock has the merge undone with no try of the lock, and still holds it afterwards", async () => {
    const w = await loopWorld();
    await w.cutShort();
    const lock = makeAndTake(w.lock);
    if (lock === "busy") throw new Error("the lock was taken");
    onTestFinished(() => lock.release());
    expect(await recoverWriters({ data: w.data, run: missing, owns: "lp1" })).toStrictEqual({ lines: [mergeUndone("t1", w.work)], loop: { kind: "clear" } });
    expect([w.texts(), await tried(w)]).toEqual([AS_WAS, "busy"]);
  });

  it("the loop's lock is taken before a parent's writer lock, held for the whole tree, and let go after it", async () => {
    const w = await loopWorld();
    const t1 = await w.cutShort();
    const t2 = await w.copyOf("t2", { parent: "t1", from: t1.work });
    const go = path.join(w.dir, "let-go");
    await holdingWriter(t1.folder, go);
    const order: string[] = [];
    let asked!: () => void;
    const waiting = new Promise<void>((resolve) => (asked = resolve));
    // Each writer lock as it is tried, and whether the loop's lock is held at that moment.
    onCalls((name, args) => {
      if (name !== "linkSync") return;
      const id = [t1, t2].find((c) => args[1] === writerLock(c.folder))?.record.id;
      if (!id) return;
      const lock = makeAndTake(w.lock);
      if (lock !== "busy") lock.release();
      order.push(`${id} ${lock === "busy" ? "held" : "free"}`);
      asked();
    });
    const done = recoverWriters({ data: w.data, run: missing });
    await waiting;
    expect([order[0], await tried(w), w.texts()]).toEqual(["t1 held", "busy", HALF("t1")]);
    writeFileSync(go, "");
    expect(await done).toStrictEqual({ lines: [mergeUndone("t1", w.work)] });
    expect([...new Set(order)]).toEqual(["t1 held", "t2 held"]);
    expect([w.texts(), await tried(w)]).toEqual([AS_WAS, "took"]);
  });

  it("with a box over it the repair is put off, nothing said, and the owner is told it is outstanding", async () => {
    const w = await loopWorld();
    const t1 = await w.cutShort();
    const before = [everything(w.copy), everything(t1.folder)];
    expect(await recoverWriters({ data: w.data, run: boxOverIt(w.work) })).toStrictEqual({ lines: [] });
    expect(await recoverWriters({ data: w.data, run: boxOverIt(w.work), owns: "lp1" })).toStrictEqual({ lines: [], loop: { kind: "outstanding" } });
    expect([everything(w.copy), everything(t1.folder)]).toEqual(before);
    expect(await tried(w)).toBe("took");
  });

  it("a merge into an ordinary copy, into the project folder, or into a copy whose name only another project's loop has, " +
    "is undone with every loop's lock held, and no lock of a loop's is made for it", async () => {
    const w = await loopWorld();
    const { work: ordinary } = await snapshot(w.root, "s2", w.data);
    const { work: same } = await snapshot(w.root, "lp2", w.data);
    const far = loopsDir(path.join(w.dir, "another"), w.data);
    mkdirSync(recordFolder(far, "lp2"), { recursive: true });
    writeFileSync(recordFile(recordFolder(far, "lp2")), "");
    const all = [["s2", ordinary], ["s3", w.root], ["lp2", same]] as const;
    for (const [session, into] of all) await w.halfMerged(await w.copyOf("t1", { session, copy: session, from: into }), session, into);
    await holding(w);
    await holding(w, lockFolder(far, "lp2"));
    const { lines } = await recoverWriters({ data: w.data, run: missing });
    expect(lines.sort()).toEqual(all.map(([, into]) => mergeUndone("t1", into)).sort());
    expect(all.map(([, into]) => w.texts(into))).toEqual([AS_WAS, AS_WAS, AS_WAS]);
    expect([readdirSync(path.join(w.loops, "locks")), readdirSync(path.join(far, "locks"))]).toEqual([["lp1"], ["lp2"]]);
  });

  it("a log that appears once the tree was looked at, naming a loop's copy whose lock is not held, is left for later", async () => {
    const w = await loopWorld();
    const c = await w.copyOf("t1", { session: "s9", from: w.root });
    const own = path.join(c.folder, "merge-1.jsonl");
    const aside = path.join(w.dir, "aside.jsonl");
    await w.halfMerged(c, "t1");
    renameSync(own, aside);
    // As the writer's own lock is taken, the log is there again.
    onCalls((name, args) => {
      if (name === "linkSync" && args[1] === writerLock(c.folder) && existsSync(aside)) renameSync(aside, own);
    });
    const before = [everything(w.copy), readFileSync(aside, "utf8")];
    expect(await recoverWriters({ data: w.data, run: missing })).toStrictEqual({ lines: [] });
    expect([everything(w.copy), readFileSync(own, "utf8")]).toEqual(before);
    expect(await heldCopies("s9", w.data)).toHaveLength(1); // not settled either
    expect(await recoverWriters({ data: w.data, run: missing })).toStrictEqual({ lines: [mergeUndone("t1", w.work)] });
    expect(w.texts()).toEqual(AS_WAS);
  });

  it("nothing is touched or said when it cannot be told whether the copy is a loop's, or its lock cannot be tried", async () => {
    for (const fault of ["record", "lock"] as const) {
      const w = await loopWorld();
      const t1 = await w.cutShort();
      if (fault === "lock") mkdirSync(path.join(w.lock, "use.lock"), { recursive: true });
      const before = [everything(w.copy), everything(t1.folder)];
      const file = recordFile(recordFolder(w.loops, "lp1"));
      if (fault === "record") onCalls((name, args) => {
        if (name === "statSync" && args[0] === file) throw Object.assign(new Error("made-up refusal"), { code: "EACCES" });
      });
      expect(await recoverWriters({ data: w.data, run: missing }), fault).toStrictEqual({ lines: [] });
      const got = await recoverWriters({ data: w.data, run: missing, owns: "lp2" }); // another loop's owner is not concerned
      expect(got, fault).toStrictEqual({ lines: [], loop: { kind: "clear" } });
      expect([everything(w.copy), everything(t1.folder)], fault).toEqual(before);
    }
  });

  it("the loop's lock is let go when a writer's lock cannot be taken", async () => {
    const w = await loopWorld();
    const t1 = await w.cutShort();
    mkdirSync(`${writerLock(t1.folder)}.${process.pid}`); // where the lock's own temporary file goes
    expect(await recoverWriters({ data: w.data, run: missing })).toStrictEqual({ lines: [] });
    expect([w.texts(), await tried(w)]).toEqual([HALF("t1"), "took"]);
  });

  // The review of step 16: a folder on a drive that does not answer would stop a launch for good, nothing said.
  it("the system is asked nothing about where a settled copy came from, nor about the project of the copy it names", async () => {
    const w = await loopWorld();
    const far = path.join(w.dir, "far");
    mkdirSync(far);
    writeFileSync(path.join(far, "a.txt"), "a\n");
    await snapshot(far, "s2", w.data);
    const ended = await w.copyOf("t1", { session: "s9", from: far, record: { copy: undefined, project: undefined } });
    await addRow(await startLog(ended.folder, 1, { target: far, backups: path.join(w.dir, "backups") }), { row: "undone" });
    for (const c of [await w.copyOf("t1"), await w.copyOf("t1", { session: "s2", copy: "s2", from: far }), ended]) await keep(c.folder);
    const asked: string[] = [];
    const note = (_name: string, args: unknown[]) => void asked.push(...args.slice(0, 2).filter((a) => typeof a === "string"));
    onCalls(note, note);
    expect(await recoverWriters({ data: w.data, run: missing })).toStrictEqual({ lines: [] });
    onCalls();
    expect(asked).toContain(path.join(ended.folder, "record.json"));
    const inside = (folder: string, p: string) => p === folder || p.startsWith(folder + path.sep);
    expect(asked.filter((p) => [far, w.root, w.work].some((folder) => inside(folder, p)))).toEqual([]);
  });

  it("is known in another letter case where the system ignores it, and by a log that names it through a link", async () => {
    for (const way of process.platform === "win32" ? (["to", "log", "link"] as const) : (["link"] as const)) {
      const w = await loopWorld();
      const link = path.join(w.dir, "link");
      symlinkSync(w.copy, link, "junction");
      // A record holds the real path as it was then: only the folders above the copy can have changed their letters since.
      const above = { to: w.data.toUpperCase() + w.work.slice(w.data.length), log: w.work.toUpperCase(), link: path.join(link, "work") };
      const folder = above[way];
      const to = way === "to" ? folder : path.join(w.dir, "elsewhere");
      const c = await w.copyOf("t1", { session: "s9", record: { to, copy: undefined, project: undefined } });
      if (way !== "to") {
        const log = path.join(c.folder, "merge-1.jsonl");
        await w.halfMerged(c, "t1");
        const [head, ...rest] = readFileSync(log, "utf8").split("\n");
        writeFileSync(log, [JSON.stringify({ ...JSON.parse(head!), target: folder }), ...rest].join("\n"));
      }
      const h = await holding(w);
      const before = everything(w.data);
      expect(await recoverWriters({ data: w.data, run: missing }), way).toStrictEqual({ lines: [] });
      expect(everything(w.data), way).toEqual(before);
      await h.end();
      expect(await recoverWriters({ data: w.data, run: missing }), way).toStrictEqual({ lines: way === "to" ? [] : [mergeUndone("t1", folder)] });
      expect([w.texts(), (await keptCopies("s9", w.data)).map((k) => k.record.id)], way).toEqual([AS_WAS, ["t1"]]);
    }
  });

  it("of a project that cannot be read is still a loop's: its merge is left while the lock is held", async () => {
    const w = await loopWorld();
    await w.cutShort();
    writeFileSync(path.join(w.copy, "manifest.json"), "{");
    const h = await holding(w);
    const before = everything(w.dir);
    expect(await recoverWriters({ data: w.data, run: missing })).toStrictEqual({ lines: [] });
    expect(everything(w.dir)).toEqual(before);
    await h.end();
    expect(await recoverWriters({ data: w.data, run: missing })).toStrictEqual({ lines: [mergeUndone("t1", w.work)] });
  });

  it("with no owner named, a merge lock another process holds is waited for, W78 said once, and the merge then undone", async () => {
    const w = await loopWorld();
    await w.cutShort();
    const lock = mergeLockFile(w.work, w.data);
    mkdirSync(path.dirname(lock), { recursive: true });
    writeFileSync(lock, String(process.ppid));
    const said: string[] = [];
    // Its holder is gone once the wait is said.
    const say = (line: string) => (said.push(line), writeFileSync(lock, String(w.gone)));
    expect(await recoverWriters({ data: w.data, run: missing, say })).toStrictEqual({ lines: [mergeUndone("t1", w.work)] });
    expect([w.texts(), said]).toEqual([AS_WAS, [mergeUnderWay(w.work)]]);
  });

  it("a tree that touches two loops' copies, the second one's lock held, is left whole, and the first one's is let go", async () => {
    const w = await loopWorld();
    const t1 = await w.cutShort();
    await w.copyOf("t2", { parent: "t1", from: t1.work, record: { copy: "lp2" } });
    await holding(w, await w.anotherLoop());
    const before = everything(path.join(w.data, "writers"));
    expect(await recoverWriters({ data: w.data, run: missing })).toStrictEqual({ lines: [] });
    expect([everything(path.join(w.data, "writers")), w.texts(), await tried(w)]).toEqual([before, HALF("t1"), "took"]);
  });
});

describe("a loop's owner:", { timeout: 60_000 }, () => {
  // The world, and this process holding the loop's lock, as every caller that names itself its owner does.
  const owned = async () => {
    const w = await loopWorld();
    const lock = makeAndTake(w.lock);
    if (lock === "busy") throw new Error("the lock was taken");
    onTestFinished(() => lock.release());
    return { ...w, lines: (o: Parameters<typeof recoverWriters>[0] = {}) => recoverWriters({ data: w.data, run: missing, owns: "lp1", ...o }) };
  };
  type Owned = Awaited<ReturnType<typeof owned>>;
  const CLEAR = { kind: "clear" };

  // The four faults, each put into the writer folders of session `session`, whose copy t1 merges into `into`. `error`: what
  // the owner is told.
  const FAULTS: Record<string, (w: LoopWorld, session: string, into: string) => Promise<{ error: string | RegExp }>> = {
    "an unreadable merge log": async (w, session, into) => {
      const c = await w.copyOf("t1", { session, copy: session, from: into });
      await w.halfMerged(c, "t1", into);
      const log = path.join(c.folder, "merge-1.jsonl");
      writeFileSync(log, `not a row\n${readFileSync(log, "utf8")}`);
      return { error: `${log} has a line that is not a merge log row` };
    },
    "an unreadable record": async (w, session, into) => {
      const c = await w.copyOf("t1", { session, copy: session, from: into });
      await w.halfMerged(c, "t1", into);
      const record = path.join(c.folder, "record.json");
      writeFileSync(record, "{");
      return { error: `${record} is not valid JSON: line 1, column 2` };
    },
    "a writer lock that cannot be taken": async (w, session, into) => {
      const c = await w.copyOf("t1", { session, copy: session, from: into });
      await w.halfMerged(c, "t1", into);
      mkdirSync(`${writerLock(c.folder)}.${process.pid}`);
      return { error: /^E\w+: / };
    },
    "a folder of writers that cannot be listed": async (w, session) => {
      const folder = path.join(w.data, "writers", session);
      mkdirSync(path.dirname(folder), { recursive: true });
      writeFileSync(folder, "");
      return { error: /^ENOTDIR: / };
    },
  };

  it("with no writer folder at all the copy is confirmed clear, and Docker is asked nothing", async () => {
    const w = await owned();
    const calls: string[][] = [];
    expect(await w.lines({ run: async (args) => (calls.push(args), "missing") })).toStrictEqual({ lines: [], loop: CLEAR });
    expect(calls).toEqual([]);
  });

  it("a half-done merge is undone, with today's line, and the copy is confirmed clear, then and at the next look", async () => {
    const w = await owned();
    await w.cutShort();
    expect(await w.lines()).toStrictEqual({ lines: [mergeUndone("t1", w.work)], loop: CLEAR });
    expect(w.texts()).toEqual(AS_WAS);
    expect(await w.lines()).toStrictEqual({ lines: [], loop: CLEAR });
  });

  it("a merge that was done leaves the copy confirmed clear, the writer's folder removed", async () => {
    const w = await owned();
    const t1 = await w.cutShort();
    await addRow(path.join(t1.folder, "merge-1.jsonl"), { row: "done" });
    expect(await w.lines()).toStrictEqual({ lines: [], loop: CLEAR });
    expect([w.texts(), existsSync(t1.folder)]).toEqual([HALF("t1"), false]);
  });

  it("a merge whose undo cannot go through is outstanding, with today's line", async () => {
    const w = await owned();
    const t1 = await w.cutShort();
    const backup = path.join(t1.backups, "z.txt");
    unlinkSync(backup);
    const got = await w.lines();
    expect(got.lines).toHaveLength(1);
    expect(got.lines[0]).toMatch(/^A merge of t1's changes into .+ was cut short and could not be fully undone\. /);
    expect(got).toStrictEqual({ lines: got.lines, loop: { kind: "outstanding" } });
  });

  for (const [fault, put] of Object.entries(FAULTS)) {
    it(`${fault} for the loop's copy: could not be established, with the error, the copy byte for byte as before`, async () => {
      const w = await owned();
      const { error } = await put(w, "lp1", w.work);
      const before = everything(w.copy);
      const { lines, loop } = await w.lines();
      const log = path.join(w.data, "writers", "lp1", "t1", "merge-1.jsonl");
      // An unreadable log is said today too; nothing else is.
      expect(lines).toEqual(fault === "an unreadable merge log" ? [`${log} has a line that is not a merge log row`] : []);
      expect(loop).toEqual({ kind: "unknown", error: typeof error === "string" ? error : expect.stringMatching(error) });
      expect(everything(w.copy)).toEqual(before);
    });

    it(`${fault} in another session's folders: confirmed clear, and what is said is what is said with no owner`, async () => {
      const w = await owned();
      const { work } = await snapshot(w.root, "s2", w.data);
      await put(w, "s2", work);
      const plain = await recoverWriters({ data: w.data, run: missing });
      expect(await w.lines()).toStrictEqual({ ...plain, loop: CLEAR });
    });

    it(`${fault} for the loop's copy with no owner named: as before this release`, async () => {
      const w = await loopWorld();
      await put(w, "lp1", w.work);
      const before = everything(w.copy);
      const log = path.join(w.data, "writers", "lp1", "t1", "merge-1.jsonl");
      const said = fault === "an unreadable merge log" ? [`${log} has a line that is not a merge log row`] : [];
      expect(await recoverWriters({ data: w.data, run: missing })).toStrictEqual({ lines: said });
      expect(everything(w.copy)).toEqual(before);
    });
  }

  // A listing the system refuses, where the test above has a file in the folder's place: with no owner it is thrown.
  const refused = (folder: string) =>
    onCalls(undefined, (name, args) => {
      if (name === "readdir" && args[0] === folder) throw Object.assign(new Error("made-up refusal"), { code: "EACCES" });
    });

  it("a refused listing is thrown with no owner; for the owner that of writers/ or of the loop's folder could not be " +
    "established, and another session's is passed over, the loop's own merge undone", async () => {
    const w = await owned();
    await w.cutShort();
    await w.copyOf("t1", { session: "s2", copy: "s2", from: w.root });
    const unknown = { lines: [], loop: { kind: "unknown", error: "made-up refusal" } };
    for (const at of ["", "lp1", "s2"]) {
      refused(path.join(w.data, "writers", at));
      await expect(recoverWriters({ data: w.data, run: missing })).rejects.toThrow("made-up refusal");
      expect(w.texts()).toEqual(HALF("t1"));
      expect(await w.lines(), at).toStrictEqual(at === "s2" ? { lines: [mergeUndone("t1", w.work)], loop: CLEAR } : unknown);
    }
    expect(w.texts()).toEqual(AS_WAS);
  });

  it("a record that is not there, or that names no process, could not be established either", async () => {
    for (const text of [undefined, JSON.stringify({ id: "t1", description: "x", to: "x" })]) {
      const w = await owned();
      const c = await w.cutShort();
      const record = path.join(c.folder, "record.json");
      if (text === undefined) unlinkSync(record);
      else writeFileSync(record, text);
      const error = text === undefined ? expect.stringMatching(/^ENOENT: /) : record;
      expect(await w.lines()).toEqual({ lines: [], loop: { kind: "unknown", error } });
      expect(w.texts()).toEqual(HALF("t1"));
    }
  });

  it("an unreadable record in another session's folders, beside a half-done merge into the loop's copy, could not be established", async () => {
    const w = await owned();
    const c = await w.cutShort("t1", { session: "s2" });
    const record = path.join(c.folder, "record.json");
    writeFileSync(record, "{");
    expect(await w.lines()).toStrictEqual({ lines: [], loop: { kind: "unknown", error: `${record} is not valid JSON: line 1, column 2` } });
  });

  it("a folder whose record names a process that is alive is repaired all the same, and one of another folder's is left", async () => {
    const w = await owned();
    const { pid } = await second(["-e", 'console.log("up"); process.stdin.resume()'], /^(up)\r?\n/);
    await w.cutShort("t1", { record: { pid } });
    const far = await w.copyOf("t1", { session: "s2", copy: "s2", from: w.root, record: { pid } });
    await w.halfMerged(far, "s2", w.root);
    expect(await w.lines()).toStrictEqual({ lines: [mergeUndone("t1", w.work)], loop: CLEAR });
    expect([w.texts(), (await heldCopies("s2", w.data)).length]).toEqual([AS_WAS, 1]);
    expect(w.texts(w.root)).toEqual(HALF("t1"));
  });

  it("a living process's nested tree is repaired whole when any folder of it touches the copy", async () => {
    const w = await owned();
    const t1 = await w.copyOf("t1", { record: { pid: process.ppid } });
    const t2 = await w.copyOf("t2", { parent: "t1", from: t1.work, record: { pid: process.ppid, copy: undefined, project: undefined } });
    await w.halfMerged(t2, "t2", t1.work);
    expect(await w.lines()).toStrictEqual({ lines: [mergeUndone("t2", t1.work)], loop: CLEAR });
    expect((await keptCopies("lp1", w.data)).map((k) => k.record.id).sort()).toEqual(["t1", "t2"]);
  });

  it("with Docker answering as not running, a half-done merge is undone and the copy is confirmed clear", async () => {
    const w = await owned();
    await w.cutShort();
    const down: DockerRun = async () => ({ code: 1, out: "", err: "error during connect: the docker daemon is not running\n" });
    expect(await w.lines({ run: down })).toStrictEqual({ lines: [mergeUndone("t1", w.work)], loop: CLEAR });
    expect(w.texts()).toEqual(AS_WAS);
  });

  it("a sweep of old boxes that throws is thrown with no owner, and for the owner could not be established; nothing is touched", async () => {
    const w = await owned();
    await w.cutShort();
    const run: DockerRun = async () => Promise.reject(new Error("made-up spawn failure"));
    await expect(recoverWriters({ data: w.data, run })).rejects.toThrow("made-up spawn failure");
    expect(await w.lines({ run })).toStrictEqual({ lines: [], loop: { kind: "unknown", error: "made-up spawn failure" } });
    expect(w.texts()).toEqual(HALF("t1"));
  });

  it("a repair stopped by its signal could not be established", async () => {
    const w = await owned();
    await w.cutShort();
    const got = await w.lines({ signal: AbortSignal.abort(new Error("made-up stop")) });
    expect(got).toStrictEqual({ lines: [], loop: { kind: "unknown", error: "made-up stop" } });
    expect(w.texts()).toEqual(HALF("t1"));
  });

  it("one folder outstanding and one that could not be established: could not be established is what is said", async () => {
    const w = await owned();
    await w.cutShort();
    const record = path.join((await w.copyOf("t2")).folder, "record.json");
    writeFileSync(record, "{");
    const got = await w.lines({ run: boxOverIt(w.work) });
    expect(got).toStrictEqual({ lines: [], loop: { kind: "unknown", error: `${record} is not valid JSON: line 1, column 2` } });
  });

  it("copies whose records name each other as parents are never reached, so a merge of theirs is outstanding", async () => {
    const w = await owned();
    await w.cutShort("t1", { record: { parent: "t2" } });
    await w.copyOf("t2", { record: { parent: "t1" } });
    expect(await w.lines()).toStrictEqual({ lines: [], loop: { kind: "outstanding" } });
    expect(w.texts()).toEqual(HALF("t1"));
  });

  it("a parent whose own folder does not touch the copy is repaired with the child that does, both of a living process", async () => {
    const w = await owned();
    const away = { to: path.join(w.dir, "elsewhere"), copy: undefined, project: undefined };
    await w.copyOf("t1", { session: "s9", record: { ...away, pid: process.ppid } });
    const t2 = await w.copyOf("t2", { session: "s9", parent: "t1", record: { ...away, pid: process.ppid } });
    await w.halfMerged(t2, "t2");
    expect(await w.lines()).toStrictEqual({ lines: [mergeUndone("t2", w.work)], loop: CLEAR });
    expect([w.texts(), (await keptCopies("s9", w.data)).map((k) => k.record.id).sort()]).toEqual([AS_WAS, ["t1", "t2"]]);
  });

  it("another loop's lock that cannot be tried, in a tree of the owned loop's: could not be established, the tree left", async () => {
    const w = await owned();
    const t1 = await w.cutShort();
    await w.copyOf("t2", { parent: "t1", from: t1.work, record: { copy: "lp2" } });
    mkdirSync(path.join(await w.anotherLoop(), "use.lock"), { recursive: true });
    expect(await w.lines()).toEqual({ lines: [], loop: { kind: "unknown", error: expect.stringMatching(/./) } });
    expect(w.texts()).toEqual(HALF("t1"));
  });

  it("a log that names the copy only once the writer's lock is held counts: with a box over the copy it is outstanding", async () => {
    const w = await owned();
    const c = await w.copyOf("t1", { session: "s9", from: w.root, record: { copy: undefined, project: undefined } });
    const own = path.join(c.folder, "merge-1.jsonl");
    const aside = path.join(w.dir, "aside.jsonl");
    await w.halfMerged(c, "t1");
    renameSync(own, aside);
    onCalls((name, args) => {
      if (name === "linkSync" && args[1] === writerLock(c.folder) && existsSync(aside)) renameSync(aside, own);
    });
    expect(await w.lines({ run: boxOverIt(w.work) })).toStrictEqual({ lines: [], loop: { kind: "outstanding" } });
    expect(w.texts()).toEqual(HALF("t1"));
  });

  it("a writer folder that is a link could not be established, among the loop's; among another session's it is passed over", async () => {
    for (const session of ["lp1", "s2"]) {
      const w = await owned();
      const t1 = await w.cutShort("t1", { session: "s9" });
      const link = path.join(w.data, "writers", session, "t1");
      mkdirSync(path.dirname(link));
      symlinkSync(t1.folder, link, "junction");
      const loop = session === "lp1" ? { kind: "unknown", error: link } : CLEAR;
      expect(await w.lines(), session).toStrictEqual({ lines: [mergeUndone("t1", w.work)], loop });
      expect(readdirSync(path.dirname(link)), session).toEqual(["t1"]);
    }
  });

  // The user's decision on step 16's review (answers.md item 72): what a removal cut short leaves cannot be a merge cut
  // short, as the record is there before any merge begins and goes only when the whole folder does.
  it("a folder with no record counts for nothing when it has no merge log or its newest one ended, and is left there; " +
    "with one that cannot be read, or a record that is damaged or refused, it could not be established", async () => {
    const log = (row?: "done" | "undone") => async (w: Owned, folder: string) => {
      const file = await startLog(folder, 1, { target: w.work, backups: path.join(w.dir, "backups") });
      await addRow(await startLog(folder, 2, { target: w.work, backups: path.join(w.dir, "backups") }), { row: row ?? "done" });
      if (!row) writeFileSync(path.join(folder, "merge-2.jsonl"), "not a row\n{}\n");
      return file;
    };
    const cases: [string, (w: Owned, folder: string) => unknown, "gone" | "damaged" | "refused", "clear" | "unknown"][] = [
      ["no log", () => {}, "gone", "clear"],
      ["done", log("done"), "gone", "clear"],
      ["undone", log("undone"), "gone", "clear"],
      ["unreadable log", log(), "gone", "unknown"],
      ["damaged record", () => {}, "damaged", "unknown"],
      ["refused record", () => {}, "refused", "unknown"],
    ];
    for (const [name, put, how, kind] of cases) {
      const w = await owned();
      const { folder } = await w.copyOf("t1");
      await put(w, folder);
      const record = path.join(folder, "record.json");
      if (how === "gone") unlinkSync(record);
      if (how === "damaged") writeFileSync(record, "{");
      if (how === "refused") onCalls(undefined, (call, args) => {
        if (call === "readFile" && args[0] === record) throw Object.assign(new Error("made-up refusal"), { code: "EACCES" });
      });
      const before = everything(w.data);
      expect(await w.lines(), name).toEqual({ lines: [], loop: kind === "clear" ? CLEAR : { kind, error: expect.stringMatching(/./) } });
      expect(everything(w.data), name).toEqual(before);
      onCalls();
    }
  });

  it("a log that cannot be read, of a record that does not name the copy, could not be established when it is filed " +
    "under the loop's name, whoever's process it is, and counts for nothing in another session's folders", async () => {
    for (const [session, alive] of [["lp1", false], ["lp1", true], ["s9", false]] as const) {
      const w = await owned();
      const record = { to: path.join(w.dir, "elsewhere"), copy: undefined, project: undefined, ...(alive && { pid: process.ppid }) };
      const log = path.join((await w.copyOf("t1", { session, record })).folder, "merge-1.jsonl");
      writeFileSync(log, "not a row\n{}\n");
      const error = `${log} has a line that is not a merge log row`;
      const loop = session === "lp1" ? { kind: "unknown", error } : CLEAR;
      expect(await w.lines(), `${session} ${alive}`).toStrictEqual({ lines: alive ? [] : [error], loop });
    }
  });

  // The same decision, b): a crash leaves these locks with the number of its process, which Windows may since have given to
  // another program: a living process of this test's own stands for it.
  it("a lock of its own trees that a living process holds is tried once: could not be established, nothing waited for or " +
    "said, no lock left behind; one left by a process that is gone is taken over", async () => {
    const locks: Record<string, (w: Owned, t1: { folder: string; work: string }) => string> = {
      "the writer's": (_w, t1) => writerLock(t1.folder),
      "the merge's": (w) => mergeLockFile(w.work, w.data),
      "the settling's": (w, t1) => mergeLockFile(t1.work, w.data),
    };
    for (const [name, at] of Object.entries(locks)) {
      const w = await owned();
      const t1 = await w.cutShort();
      const lock = at(w, t1);
      mkdirSync(path.dirname(lock), { recursive: true });
      const others = () => readdirSync(w.data, { recursive: true }).filter((p) => /\.lock(\.\d+)?$/.test(String(p)) && !String(p).endsWith("use.lock"));
      writeFileSync(lock, String(process.ppid));
      const said: string[] = [];
      const undone = name === "the settling's";
      const got = await w.lines({ say: (line) => said.push(line) });
      expect(got, name).toStrictEqual({ lines: undone ? [mergeUndone("t1", w.work)] : [], loop: { kind: "unknown", error: lock, held: true } });
      expect([w.texts(), said, others()], name).toEqual([undone ? AS_WAS : HALF("t1"), [], [path.relative(w.data, lock)]]);
      expect(readFileSync(lock, "utf8")).toBe(String(process.ppid));
      writeFileSync(lock, String(w.gone));
      expect(await w.lines(), name).toStrictEqual({ lines: undone ? [] : [mergeUndone("t1", w.work)], loop: CLEAR });
      expect([w.texts(), others()], name).toEqual([AS_WAS, []]);
    }
  });

  it("a merge lock another process takes just after the try is not waited for either", async () => {
    const w = await owned();
    await w.cutShort();
    const lock = mergeLockFile(w.work, w.data);
    let tries = 0;
    onCalls((name, args) => {
      if (name === "linkSync" && args[1] === lock && ++tries === 2) writeFileSync(lock, String(process.ppid));
    });
    const said: string[] = [];
    expect(await w.lines({ say: (line) => said.push(line) })).toStrictEqual({ lines: [], loop: { kind: "unknown", error: lock, held: true } });
    expect([w.texts(), said, readdirSync(path.dirname(lock))]).toEqual([HALF("t1"), [], [path.basename(lock)]]);
  });

  // Piece 37. A program that opens the lock's file just after it was let go, as a backup may, keeps it from being made again, and
  // no process is known that holds it.
  it("the clean-up of old loops takes a merge lock in one try, so one that could not be made again is not waited for", async () => {
    const w = await owned();
    await w.cutShort();
    const lock = mergeLockFile(w.work, w.data);
    let tries = 0;
    onCalls((name, args) => {
      if (name === "linkSync" && args[1] === lock && ++tries > 1) throw Object.assign(new Error("made-up: held open"), { code: "EBUSY" });
    });
    expect(await w.lines({ cleanUp: true })).toStrictEqual({ lines: [mergeUndone("t1", w.work)], loop: CLEAR });
    expect([w.texts(), tries]).toEqual([AS_WAS, 1]);
  });

  // Release 13a plan of part 2b, piece 13: a held lock is told apart from any other error, and only the first one counts.
  it("a writer's lock that another Tachikoma holds is said to be in use when the loop is to be carried on; once it is free the loop goes on", async () => {
    const w = await owned();
    const t1 = await w.cutShort();
    const lock = writerLock(t1.folder);
    const go = path.join(w.dir, "go");
    await holdingWriter(t1.folder, go);
    const got = await w.lines();
    expect(got).toStrictEqual({ lines: [], loop: { kind: "unknown", error: lock, held: true } });
    expect(repairRefusal("lp1", got as Required<typeof got>)).toEqual([
      "Loop lp1 cannot be carried on yet: it could not be checked whether a subagent's merge into its copy was cut short " +
        `(its lock ${lock} is in use, by another Tachikoma or by a program that was given the same process number; it is free once that program ends). Try again.`,
    ]);
    writeFileSync(go, "");
    await vi.waitFor(() => expect(existsSync(lock)).toBe(false), { timeout: RETRY_LIMIT_MS, interval: RETRY_PAUSE_MS });
    const free = await w.lines();
    expect(free).toStrictEqual({ lines: [mergeUndone("t1", w.work)], loop: CLEAR });
    expect(repairRefusal("lp1", free as Required<typeof free>)).toBeUndefined();
  });

  it("an error whose text is the lock's own path is not taken for a held lock", async () => {
    const w = await owned();
    const lock = writerLock((await w.cutShort()).folder);
    onCalls((name, args) => {
      if (name === "linkSync" && args[1] === lock) throw new Error(lock);
    });
    expect(await w.lines()).toStrictEqual({ lines: [], loop: { kind: "unknown", error: lock } });
  });

  it("a merge log that cannot be read, in another session's folder whose record names the copy, is no held lock either", async () => {
    const w = await owned();
    const log = path.join((await w.cutShort("t1", { session: "s9" })).folder, "merge-1.jsonl");
    writeFileSync(log, `not a row\n${readFileSync(log, "utf8")}`);
    const error = `${log} has a line that is not a merge log row`;
    expect(await w.lines()).toStrictEqual({ lines: [error], loop: { kind: "unknown", error } });
    expect(w.texts()).toEqual(HALF("t1"));
  });

  it("of an ordinary error and a held lock the first is what is said, and only a held lock that comes first is said to be held", async () => {
    for (const heldFirst of [false, true]) {
      const w = await owned();
      const folders = [(await w.cutShort("t1")).folder, (await w.copyOf("t2")).folder];
      const [held, refused] = (heldFirst ? folders : folders.reverse()).map(writerLock) as [string, string];
      writeFileSync(held, String(process.ppid));
      onCalls((name, args) => {
        if (name === "linkSync" && args[1] === refused) throw new Error("made-up refusal");
      });
      const loop = heldFirst ? { kind: "unknown", error: held, held: true } : { kind: "unknown", error: "made-up refusal" };
      expect(await w.lines(), `held first: ${heldFirst}`).toStrictEqual({ lines: [], loop });
    }
  });
});
