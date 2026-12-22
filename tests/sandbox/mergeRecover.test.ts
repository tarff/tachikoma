import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { withLock } from "../../src/auth/lock.js";
import { Checkpoints } from "../../src/core/checkpoints.js";
import { changedSince, mergeNotUndone, mergeUndone } from "../../src/core/writerText.js";
import { LocalWorkspace } from "../../src/exec/local.js";
import type { StagedStep } from "../../src/sandbox/apply.js";
import { BoxWorkspace, LOADER, RAW, TALK } from "../../src/sandbox/boxWorkspace.js";
import { type DockerRun, launch } from "../../src/sandbox/docker.js";
import { backupsPlace, checkMerge, recoverMerge, writeMerge } from "../../src/sandbox/merge.js";
import { addRow, type LogRecord, readLog } from "../../src/sandbox/mergeLog.js";
import { inMergeLock, mergeLockFile } from "../../src/sandbox/mergeLock.js";
import { ignoresCase } from "../../src/sandbox/mounts.js";
import { type Manifest, PENDING } from "../../src/sandbox/snapshot.js";
import { heldCopies, keptCopies, recoverWriters as repair, writerCopy } from "../../src/sandbox/writerCopy.js";
import { RETRY_LIMIT_MS, RETRY_PAUSE_MS, tempDir } from "../helpers.js";

// Release 12b plan, step 17 (design, section 2, "After a crash"): a writer's merge cut short at a test hook, as a crash
// would cut it, then recovered as a later launch would recover it. The checks on the executable bit are in
// tests/sandbox/mergeLinux.test.ts; a merge written through a real box and recovered by the host once the box is gone, in
// tests/sandbox/boxWorkspace.test.ts.

// Every path this process hands node:fs while `spy.state.on`, in order, for the test that the host reads nothing in the
// folder before Docker is asked (as tests/sandbox/merge.test.ts watches its check). Each call is the real one. `hook`, a
// test's own (release 12d plan, step 10), is given each path with the call's name before the call, and may throw in its
// place.
const spy = vi.hoisted(() => {
  const state = {
    on: false,
    paths: [] as string[],
    kept: undefined as { file: unknown; h: { fd: number; close(): Promise<void> } }[] | undefined,
    hook: undefined as ((call: string, file: string) => void) | undefined,
  };
  const wrap = (fn: (...a: unknown[]) => unknown, call: string) => {
    const watched = function (this: unknown, ...args: unknown[]) {
      if (state.on) for (const a of args.slice(0, 2)) if (typeof a === "string") state.paths.push(a);
      if (state.hook) for (const a of args.slice(0, 2)) if (typeof a === "string") state.hook(call, a);
      return fn.apply(this, args);
    };
    // Its own functions too, realpathSync.native among them.
    for (const [name, own] of Object.entries(fn)) (watched as unknown as Record<string, unknown>)[name] = typeof own === "function" ? wrap(own as (...a: unknown[]) => unknown, name) : own;
    return watched;
  };
  const watch = (mod: Record<string, unknown>) => {
    const out: Record<string, unknown> = { ...mod };
    for (const [name, fn] of Object.entries(mod)) if (typeof fn === "function" && /^[a-z]/.test(name)) out[name] = wrap(fn as (...a: unknown[]) => unknown, name);
    return out;
  };
  // The fast-merge plan, step 10b: each handle node:fs/promises opens while `state.kept` is a list, with its path, so a
  // test that stands in for a crash can close what the cut-off write still holds, as the system closes what an ended
  // process held.
  const keep = (mod: Record<string, unknown>) => {
    const open = mod.open as (...a: unknown[]) => Promise<{ fd: number; close(): Promise<void> }>;
    return {
      ...mod,
      open: async (...a: unknown[]) => {
        const h = await open(...a);
        state.kept?.push({ file: a[0], h });
        return h;
      },
    };
  };
  return { state, watch, keep };
});
vi.mock("node:fs", async (original) => spy.watch(await original()));
vi.mock("node:fs/promises", async (original) => spy.watch(spy.keep(await original())));

const windows = process.platform === "win32";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const tick = () => new Promise((r) => setTimeout(r, 50));
type Answer = Awaited<ReturnType<DockerRun>>;
const ok = (out = ""): Answer => ({ code: 0, out, err: "" });
// Docker not installed: no box can run over any folder.
const NO_DOCKER: DockerRun = async () => "missing";

// A writer's copy made by hand as the snapshot leaves one (base/, work/ and the manifest, in the writer's folder) of a
// target holding `tree`, as tests/sandbox/merge.test.ts makes its own, and a data folder of the test's own for the merge
// lock and the backups. The test then changes work/ as the writer would.
function copyWorld(tree: Record<string, string>) {
  const dir = realpathSync.native(tempDir("tachi-merge-recover-"));
  const target = path.join(dir, "target");
  const folder = path.join(dir, "writer");
  const work = path.join(folder, "work");
  const data = path.join(dir, "data");
  for (const f of [target, path.join(folder, "base"), work, data]) mkdirSync(f, { recursive: true });
  const put = (file: string, text: string) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const manifest: Manifest = { session: "s1", pid: process.pid, root: target, at: new Date().toISOString(), entries: Object.create(null), leftOut: [] };
  for (const [rel, text] of Object.entries(tree)) {
    for (const copy of [target, path.join(folder, "base"), work]) put(path.join(copy, ...rel.split("/")), text);
    const st = lstatSync(path.join(work, ...rel.split("/")));
    manifest.entries[rel] = { type: "file", sha256: sha(text), exec: !windows && (st.mode & 0o100) !== 0, size: st.size, mtimeMs: st.mtimeMs };
    for (let i = rel.indexOf("/"); i !== -1; i = rel.indexOf("/", i + 1)) manifest.entries[rel.slice(0, i)] = { type: "folder" };
  }
  manifest.ignoresCase = ignoresCase(target);
  const at = (rel: string) => path.join(target, ...rel.split("/"));
  return {
    dir,
    target,
    folder,
    work,
    data,
    at,
    copy: { folder, manifest },
    log: path.join(folder, "merge-1.jsonl"),
    // As the writer would change its copy.
    writer: (rel: string, text: string) => put(path.join(work, ...rel.split("/")), text),
  };
}
type CopyWorld = ReturnType<typeof copyWorld>;

// Every entry under a folder, links not followed, each file with its bytes' hash, so a test can tell nothing changed.
function state(folder: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(folder, { withFileTypes: true, recursive: true }).map((d) => {
      const p = path.join(d.parentPath, d.name);
      return [path.relative(folder, p), d.isFile() ? sha(readFileSync(p, "utf8")) : d.isSymbolicLink() ? "link" : "folder"];
    }),
  );
}

// A merge's log, row by row: each row's kind, and its path when it has one.
const rows = (log: string) =>
  readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const r = JSON.parse(line) as { row: string; path?: string };
      return r.path === undefined ? r.row : `${r.row} ${r.path}`;
    });

// Staged files left anywhere in a folder.
const stagedIn = (folder: string) => Object.keys(state(folder)).filter((p) => p.endsWith(".tmp"));

// The check, then the write into the target, cut for good at `rel`'s `at`, as a crash cuts it: the write never goes on,
// and nothing of it undoes anything. Backups beside a session's copy in the data folder, unless the test says otherwise.
async function crash(w: CopyWorld, rel: string, at: StagedStep, backups = backupsPlace({ kind: "session", data: w.data }, "s1", "t2")): Promise<void> {
  const plan = await checkMerge(w.copy, { host: w.target }, { protectedOf: () => undefined });
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const step = (s: StagedStep, p: string) => {
    if (s !== at || p !== rel) return;
    reach();
    return new Promise<void>(() => {});
  };
  const ended = writeMerge(w.copy, { host: w.target }, w.target, plan, { backups, step }).then((got) => {
    throw new Error(`the merge ended before ${rel}'s ${at}: ${JSON.stringify(got)}`);
  });
  await Promise.race([reached, ended]);
}

// Recovery as a later launch runs it, with the test's data folder and Docker stand-in.
const recover = (w: CopyWorld, run: DockerRun = NO_DOCKER) => recoverMerge(w.folder, { data: w.data, run });

describe("recovering a writer's merge cut short (release 12b plan, step 17)", () => {
  it("undoes one cut while missing folders were being made: a replaced file put back, the folders made removed", async () => {
    const w = copyWorld({ "a.txt": "a\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("new/deep/c.txt", "c\n");
    const was = state(w.target);
    await crash(w, "new/deep/c.txt", "folder");
    expect([readFileSync(w.at("a.txt"), "utf8"), existsSync(w.at("new")), existsSync(w.at("new/deep"))]).toEqual(["a, changed\n", true, false]);
    expect(await recover(w)).toEqual({ kind: "undone", target: w.target, changed: [] });
    expect(state(w.target)).toEqual(was);
    expect((await readLog(w.log)).ended).toBe("undone");
  });

  it("undoes one cut just before a file's move, its staged file removed", async () => {
    const w = copyWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("z.txt", "z, changed\n");
    const was = state(w.target);
    await crash(w, "z.txt", "read");
    expect([readFileSync(w.at("z.txt"), "utf8"), stagedIn(w.target).length]).toEqual(["z\n", 1]);
    expect(await recover(w)).toEqual({ kind: "undone", target: w.target, changed: [] });
    expect(state(w.target)).toEqual(was);
  });

  // The log says "moved" only once a later row follows (step 11's review): recovery goes by what the target holds.
  it("undoes one cut just after a file's move, which its log still shows as staged", async () => {
    const w = copyWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("z.txt", "z, changed\n");
    const was = state(w.target);
    await crash(w, "z.txt", "moved");
    expect(readFileSync(w.at("z.txt"), "utf8")).toBe("z, changed\n");
    expect((await readLog(w.log)).files.map((f) => [f.path, f.stage])).toEqual([["a.txt", "moved"], ["z.txt", "staged"]]);
    expect(await recover(w)).toEqual({ kind: "undone", target: w.target, changed: [] });
    expect(state(w.target)).toEqual(was);
    expect(rows(w.log).at(-1)).toBe("undone");
  });

  it("removes a file staged and not yet read back, its fingerprint row never written", async () => {
    const w = copyWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("z.txt", "z, changed\n");
    const was = state(w.target);
    await crash(w, "z.txt", "written");
    const z = (await readLog(w.log)).files.at(-1);
    expect([z?.path, z?.stage, z && "after" in z]).toEqual(["z.txt", "named", false]);
    expect(stagedIn(w.target).length).toBe(1);
    expect(await recover(w)).toEqual({ kind: "undone", target: w.target, changed: [] });
    expect(state(w.target)).toEqual(was);
  });

  it("leaves a merge that ended with its done row as it is: only the copy's removal is left", async () => {
    const w = copyWorld({ "a.txt": "a\n" });
    w.writer("a.txt", "a, changed\n");
    const plan = await checkMerge(w.copy, { host: w.target }, { protectedOf: () => undefined });
    const backups = backupsPlace({ kind: "session", data: w.data }, "s1", "t2");
    expect(await writeMerge(w.copy, { host: w.target }, w.target, plan, { backups })).toMatchObject({ kind: "done" });
    const merged = state(w.target);
    const logged = rows(w.log);
    const calls: string[][] = [];
    const run: DockerRun = async (args) => {
      calls.push(args);
      return "missing";
    };
    expect(await recover(w, run)).toEqual({ kind: "done", target: w.target });
    expect([state(w.target), rows(w.log), calls]).toEqual([merged, logged, []]);
  });

  it("does nothing for a writer with no log, nor for one whose newest log ended undone", async () => {
    const w = copyWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    expect(await recover(w)).toEqual({ kind: "none" });
    w.writer("a.txt", "a, changed\n");
    w.writer("z.txt", "z, changed\n");
    const plan = await checkMerge(w.copy, { host: w.target }, { protectedOf: () => undefined });
    const backups = backupsPlace({ kind: "session", data: w.data }, "s1", "t2");
    const fail = (at: StagedStep, rel: string) => {
      if (at === "announced" && rel === "z.txt") throw new Error("the disk is full");
    };
    expect(await writeMerge(w.copy, { host: w.target }, w.target, plan, { backups, step: fail })).toMatchObject({ kind: "undone" });
    const logged = rows(w.log);
    expect(await recover(w)).toEqual({ kind: "none" });
    expect(rows(w.log)).toEqual(logged);
  });

  // A crash between the log's making and its first row leaves it empty (step 17's review, answer 37).
  it("names a newest log it cannot read, with the reader's own words, and leaves it and the folder as they are", async () => {
    const w = copyWorld({ "a.txt": "a\n" });
    writeFileSync(w.log, "");
    const before = [state(w.target), state(w.folder)];
    const calls: string[][] = [];
    const run: DockerRun = async (args) => {
      calls.push(args);
      return "missing";
    };
    const got = await recover(w, run).catch((err: unknown) => ({ rejected: String(err) }));
    expect(got).toEqual({ kind: "unread", error: `${w.log} has no first row naming the folder it writes into` });
    expect([state(w.target), state(w.folder), calls]).toEqual([...before, []]);
  });

  // The undo's own rows, as a crash halfway through it leaves them: z.txt already put back, a.txt's backup staged under
  // the name its row gives and not yet moved in.
  it("finishes an undo a crash cut halfway, removing the file it had staged", async () => {
    const w = copyWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("z.txt", "z, changed\n");
    const was = state(w.target);
    await crash(w, "z.txt", "moved");
    writeFileSync(w.at("z.txt"), "z\n");
    await addRow(w.log, { row: "undo", path: "z.txt" });
    await addRow(w.log, { row: "undo", path: "z.txt", staged: "z.txt.1.00000000.tmp" });
    await addRow(w.log, { row: "undo", path: "a.txt" });
    await addRow(w.log, { row: "undo", path: "a.txt", staged: "a.txt.1.11111111.tmp" });
    writeFileSync(w.at("a.txt.1.11111111.tmp"), "a\n");
    expect(await recover(w)).toEqual({ kind: "undone", target: w.target, changed: [] });
    expect(state(w.target)).toEqual(was);
    expect(rows(w.log).at(-1)).toBe("undone");
  });

  it("leaves alone, and names, files someone changed after the crash, removing the staged file of one never moved in", async () => {
    const w = copyWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("z.txt", "z, changed\n");
    await crash(w, "z.txt", "read");
    writeFileSync(w.at("a.txt"), "someone's a\n");
    writeFileSync(w.at("z.txt"), "someone's z\n");
    expect(await recover(w)).toEqual({ kind: "undone", target: w.target, changed: ["z.txt", "a.txt"] });
    expect([readFileSync(w.at("a.txt"), "utf8"), readFileSync(w.at("z.txt"), "utf8"), stagedIn(w.target)]).toEqual(["someone's a\n", "someone's z\n", []]);
  });

  it("names a file it could not put back with its backup's path when the undo fails (W80's facts)", async () => {
    const w = copyWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("z.txt", "z, changed\n");
    await crash(w, "z.txt", "moved");
    const backup = path.join(w.data, "copies", "s1", "backups", "t2", "1", "a.txt");
    unlinkSync(backup);
    expect(await recover(w)).toMatchObject({ kind: "notUndone", target: w.target, changed: [], notPut: [{ path: "a.txt", backup }] });
    expect([readFileSync(w.at("a.txt"), "utf8"), readFileSync(w.at("z.txt"), "utf8")]).toEqual(["a, changed\n", "z\n"]);
    expect((await readLog(w.log)).ended).toBeUndefined();
  });

  // The copy was taken from one folder, and its log's first row names another: a nested writer's leftover applied to
  // its parent's destination once the parent's copy was gone (here a session's copy), and a copy-mode writer's leftover
  // applied to the real project once the session's copy was gone. Recovery goes by the log, never by the manifest or the
  // writer's record.
  for (const [what, into] of [
    ["a nested writer's leftover applied to its parent's destination", "session"],
    ["a copy-mode writer's leftover applied to the real project", "project"],
  ] as const) {
    it(`undoes ${what} in the folder its log names`, async () => {
      const w = copyWorld({ "a.txt": "a\n", "z.txt": "z\n" });
      const from = path.join(w.dir, "taken-from");
      mkdirSync(from);
      for (const name of ["a.txt", "z.txt"]) writeFileSync(path.join(from, name), readFileSync(w.at(name), "utf8"));
      w.copy.manifest.root = from;
      writeFileSync(path.join(w.folder, "record.json"), JSON.stringify({ id: "t3", description: "nested", parent: "t2", pid: process.pid, to: from }));
      w.writer("a.txt", "a, changed\n");
      w.writer("z.txt", "z, changed\n");
      const was = { target: state(w.target), from: state(from) };
      const backups = into === "session" ? backupsPlace({ kind: "session", data: w.data }, "s1", "t3") : backupsPlace({ kind: "project", project: w.target }, "s1", "t3");
      await crash(w, "z.txt", "moved", backups);
      expect(await recover(w)).toEqual({ kind: "undone", target: w.target, changed: [] });
      const own = (s: Record<string, string>) => Object.fromEntries(Object.entries(s).filter(([p]) => p !== ".tachikoma" && !p.startsWith(`.tachikoma${path.sep}`)));
      expect({ target: own(state(w.target)), from: state(from) }).toEqual(was);
    });
  }

  it("holds the folder's merge lock throughout, asking Docker only once it holds it and before reading the folder; a second holder waits", async () => {
    const w = copyWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("z.txt", "z, changed\n");
    const was = state(w.target);
    await crash(w, "z.txt", "moved");
    const lock = mergeLockFile(w.target, w.data);
    const ASKED = "<docker asked>";
    // Read in the stand-in and checked once recovery has returned: recovery catches what its Docker call throws.
    let held = false;
    let secondFirst: boolean | undefined;
    let secondSaw: Record<string, string> | undefined;
    let second: Promise<void> | undefined;
    const run: DockerRun = async (args) => {
      spy.state.paths.push(ASKED, args.join(" "));
      held = existsSync(lock);
      second = inMergeLock(w.target, async () => void (secondSaw = state(w.target)), { data: w.data });
      await tick();
      secondFirst = secondSaw !== undefined;
      return ok();
    };
    spy.state.paths = [];
    spy.state.on = true;
    let got: Awaited<ReturnType<typeof recoverMerge>>;
    try {
      got = await recover(w, run);
    } finally {
      spy.state.on = false;
    }
    await second;
    expect(got).toEqual({ kind: "undone", target: w.target, changed: [] });
    // Inside the folder: its own path is resolved before, to name its lock and its box's label (A6).
    const under = (p: string) => {
      const rel = path.relative(w.target, path.resolve(p));
      return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    };
    const asked = spy.state.paths.indexOf(ASKED);
    expect(spy.state.paths[asked + 1]).toMatch(/^ps -q --filter label=tachikoma\.folder=[0-9a-f]{64}$/);
    expect(spy.state.paths.slice(0, asked).filter(under)).toEqual([]);
    expect(spy.state.paths.slice(asked + 2).filter(under).length).toBeGreaterThan(0);
    expect([held, secondFirst]).toEqual([true, false]);
    // The second holder got the folder only once it was put back.
    expect(secondSaw).toEqual(was);
  });

  it("leaves the log untouched while a box with the folder's label runs or Docker cannot tell; a box over another folder is no bar", async () => {
    const w = copyWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("z.txt", "z, changed\n");
    const was = state(w.target);
    await crash(w, "z.txt", "moved");
    const crashed = state(w.target);
    const logged = rows(w.log);
    const label = (folder: string) => `label=tachikoma.folder=${path.basename(mergeLockFile(folder, w.data), ".lock")}`;
    // A Docker that runs a box over `over`, or whose listing fails while it runs.
    const docker =
      (over: string | undefined, fails = false): DockerRun =>
      async (args) => {
        if (args[0] === "version") return ok("linux\n");
        if (fails) return { code: 1, out: "", err: "Error response from daemon: boom\n" };
        return ok(over !== undefined && args.includes(label(over)) ? "b0x\n" : "");
      };
    for (const run of [docker(w.target), docker(undefined, true)]) {
      expect(await recover(w, run)).toEqual({ kind: "later", target: w.target });
      expect([state(w.target), rows(w.log)]).toEqual([crashed, logged]);
    }
    const other = path.join(w.dir, "other");
    mkdirSync(other);
    expect(await recover(w, docker(other))).toEqual({ kind: "undone", target: w.target, changed: [] });
    expect(state(w.target)).toEqual(was);
  });
});

// Release 12b plan, step 31 (choice 10): what a launch does, before its sandbox is set up, with the writer copies of
// sessions that have ended. Each copy is made by writerCopy in a data folder of the test's own, as a writer's is, its
// record then given the process id of a process that ran and is gone, as a crash leaves it. Gone as the launch asks it
// (alive, executor.ts, asked the same way by this file's alive below): in release 12d's full run (plan step 16) a
// closed child's id was still alive to that question, so the id is given only once alive says no, asked every
// RETRY_PAUSE_MS for up to RETRY_LIMIT_MS (tests/helpers.ts).
const gonePid = () =>
  new Promise<number>((resolve) => {
    const child = spawn(process.execPath, ["-e", ""]);
    child.on("close", () => resolve(child.pid!));
  }).then(async (pid) => {
    const limit = Date.now() + RETRY_LIMIT_MS;
    while (alive(pid)) {
      if (Date.now() > limit) throw new Error(`process ${pid} has closed but is still alive to alive() after ${RETRY_LIMIT_MS} ms`);
      await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
    }
    return pid;
  });
// This process space's label, as the sweep reads it (executor.ts).
const HOST = [os.hostname(), process.platform, ...(process.platform === "linux" ? [readlinkSync("/proc/self/ns/pid")] : [])].join("/");

function writersWorld(tree: Record<string, string>) {
  const dir = realpathSync.native(tempDir("tachi-recover-writers-"));
  const project = path.join(dir, "project");
  const data = path.join(dir, "data");
  mkdirSync(project);
  mkdirSync(data);
  const at = (rel: string) => path.join(project, ...rel.split("/"));
  for (const [rel, text] of Object.entries(tree)) {
    mkdirSync(path.dirname(at(rel)), { recursive: true });
    writeFileSync(at(rel), text);
  }
  // A writer's copy of `from` (the project by default) in session s1, its record naming process `pid`.
  const copyOf = async (id: string, pid: number, o: { from?: string; parent?: string } = {}) => {
    const writer = { session: "s1", id, description: `does ${id}`, ...(o.parent ? { parent: o.parent } : {}) };
    const got = await writerCopy(o.from ?? project, writer, data, { free: async () => Number.MAX_SAFE_INTEGER });
    if ("refused" in got) throw new Error(got.refused);
    const record = path.join(got.folder, "record.json");
    writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), pid }));
    const change = (rel: string, text: string) => writeFileSync(path.join(got.work, ...rel.split("/")), text);
    return { ...got, change };
  };
  return { dir, project, data, at, copyOf };
}
type WritersWorld = ReturnType<typeof writersWorld>;
// The lines a launch says; with no loop's owner named there is nothing else in the answer (release 13a plan, step 16).
const recoverWriters = async (o: Parameters<typeof repair>[0]) => {
  const { lines, ...rest } = await repair(o);
  expect(rest).toEqual({});
  return lines;
};

// The check, then the write of `copy` into the project, written whole, or, with `cut`, cut for good at its file's step as
// a crash cuts it (as crash does, above). Backups beside a session's copy in the data folder.
async function mergeInto(
  w: WritersWorld,
  copy: { folder: string; manifest: Manifest },
  id: string,
  cut?: { rel: string; at: StagedStep },
  records?: LogRecord[],
) {
  const plan = await checkMerge(copy, { host: w.project }, { protectedOf: () => undefined });
  const backups = backupsPlace({ kind: "session", data: w.data }, "s1", id);
  if (!cut) {
    expect(await writeMerge(copy, { host: w.project }, w.project, plan, { backups, ...(records && { records }) })).toMatchObject({ kind: "done" });
    return;
  }
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const step = (s: StagedStep, p: string) => {
    if (s !== cut.at || p !== cut.rel) return;
    reach();
    return new Promise<void>(() => {});
  };
  const ended = writeMerge(copy, { host: w.project }, w.project, plan, { backups, step, ...(records && { records }) }).then((got) => {
    throw new Error(`the merge ended before ${cut.rel}'s ${cut.at}: ${JSON.stringify(got)}`);
  });
  await Promise.race([reached, ended]);
}

const keptIds = async (w: WritersWorld) => (await keptCopies("s1", w.data)).map((k) => k.record.id);
const heldIds = async (w: WritersWorld) => (await heldCopies("s1", w.data)).map((h) => h.record?.id);

describe("a launch's recovery of the writer copies of sessions that have ended (release 12b plan, step 31)", () => {
  it("undoes a merge a crash cut short, says W79, and keeps the copy, listed for tachi review", async () => {
    const w = writersWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    const was = state(w.project);
    const t2 = await w.copyOf("t2", await gonePid());
    t2.change("a.txt", "a, changed\n");
    t2.change("z.txt", "z, changed\n");
    await mergeInto(w, t2, "t2", { rel: "z.txt", at: "moved" });
    expect(readFileSync(w.at("z.txt"), "utf8")).toBe("z, changed\n");
    expect(await recoverWriters({ data: w.data, run: NO_DOCKER })).toEqual([mergeUndone("t2", w.project)]);
    expect(state(w.project)).toEqual(was);
    expect([await keptIds(w), await heldIds(w)]).toEqual([["t2"], []]);
  });

  it("names, in W79's line, the files someone changed since the crash, left as they are", async () => {
    const w = writersWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    const t2 = await w.copyOf("t2", await gonePid());
    t2.change("a.txt", "a, changed\n");
    t2.change("z.txt", "z, changed\n");
    await mergeInto(w, t2, "t2", { rel: "z.txt", at: "read" });
    writeFileSync(w.at("z.txt"), "someone's z\n");
    expect(await recoverWriters({ data: w.data, run: NO_DOCKER })).toEqual([`${mergeUndone("t2", w.project)} ${changedSince(["z.txt"])}`]);
    expect([readFileSync(w.at("a.txt"), "utf8"), readFileSync(w.at("z.txt"), "utf8")]).toEqual(["a\n", "someone's z\n"]);
  });

  it("settles a dead session's copies with no log, with Docker not installed: one holding changes kept, one holding none removed", async () => {
    const w = writersWorld({ "a.txt": "a\n" });
    const was = state(w.project);
    const gone = await gonePid();
    const t2 = await w.copyOf("t2", gone);
    const t3 = await w.copyOf("t3", gone);
    t2.change("new.txt", "new\n");
    expect(await recoverWriters({ data: w.data, run: NO_DOCKER })).toEqual([]);
    expect([await keptIds(w), await heldIds(w), existsSync(t3.folder)]).toEqual([["t2"], [], false]);
    expect(state(w.project)).toEqual(was);
  });

  it("removes the copy of a merge that ended with its done row, saying nothing", async () => {
    const w = writersWorld({ "a.txt": "a\n" });
    const t2 = await w.copyOf("t2", await gonePid());
    t2.change("a.txt", "a, changed\n");
    await mergeInto(w, t2, "t2");
    const after = state(w.project);
    expect(await recoverWriters({ data: w.data, run: NO_DOCKER })).toEqual([]);
    expect([existsSync(t2.folder), await keptIds(w), state(w.project)]).toEqual([false, [], after]);
  });

  it("says W80 with each backup's path when the undo fails, and keeps the copy", async () => {
    const w = writersWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    const t2 = await w.copyOf("t2", await gonePid());
    t2.change("a.txt", "a, changed\n");
    t2.change("z.txt", "z, changed\n");
    await mergeInto(w, t2, "t2", { rel: "z.txt", at: "moved" });
    const backup = path.join(w.data, "copies", "s1", "backups", "t2", "1", "a.txt");
    unlinkSync(backup);
    expect(await recoverWriters({ data: w.data, run: NO_DOCKER })).toEqual([mergeNotUndone("t2", w.project, [{ path: "a.txt", backup }])]);
    expect(await keptIds(w)).toEqual(["t2"]);
  });

  it("leaves a session still alive alone, its box running or Docker not installed, asking Docker nothing", async () => {
    const w = writersWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    const t2 = await w.copyOf("t2", process.ppid); // a process that is running, not this one
    t2.change("a.txt", "a, changed\n");
    t2.change("z.txt", "z, changed\n");
    await mergeInto(w, t2, "t2", { rel: "z.txt", at: "moved" });
    const before = [state(w.project), state(t2.folder)];
    const calls: string[][] = [];
    const running: DockerRun = async (args) => (calls.push(args), ok("b0x\n"));
    const none: DockerRun = async (args) => (calls.push(args), "missing");
    for (const run of [running, none]) expect(await recoverWriters({ data: w.data, run })).toEqual([]);
    expect([state(w.project), state(t2.folder), calls]).toEqual([...before, []]);
    expect(await heldIds(w)).toEqual(["t2"]);
  });

  it("leaves a copy unread and under its holding name while its box, which the sweep could not remove, still runs, " +
    "or while Docker cannot tell; the launch after the box is gone settles it", async () => {
    const w = writersWorld({ "a.txt": "a\n" });
    const gone = await gonePid();
    const t2 = await w.copyOf("t2", gone);
    t2.change("new.txt", "new\n");
    const label = `label=tachikoma.folder=${path.basename(mergeLockFile(t2.work, w.data), ".lock")}`;
    const calls: string[][] = [];
    // The dead session's box listed by the sweep, its removal failing; then listed over the copy's work/, or the
    // listing failing while Docker runs.
    const docker =
      (box: "running" | "fails" | "gone"): DockerRun =>
      async (args) => {
        calls.push(args);
        if (args[0] === "ps" && args.includes("label=tachikoma.session")) return ok(box === "gone" ? "" : `b0x\t${HOST}\t${gone}\n`);
        if (args[0] === "rm") return { code: 1, out: "", err: "Error response from daemon: could not remove b0x\n" };
        if (args[0] === "version") return ok("linux\n");
        if (args.includes(label)) return box === "fails" ? { code: 1, out: "", err: "Error response from daemon: boom\n" } : ok(box === "running" ? "b0x\n" : "");
        return ok();
      };
    const under = (p: string) => {
      const rel = path.relative(t2.work, path.resolve(p));
      return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    };
    for (const box of ["running", "fails"] as const) {
      calls.length = 0;
      spy.state.paths = [];
      spy.state.on = true;
      let said: string[];
      try {
        said = await recoverWriters({ data: w.data, run: docker(box) });
      } finally {
        spy.state.on = false;
      }
      expect(said).toEqual([]);
      expect(spy.state.paths.filter(under)).toEqual([]);
      expect([await heldIds(w), await keptIds(w)]).toEqual([["t2"], []]);
      // The sweep's listing and its failed removal first, then the question about the copy's work/.
      const kinds = calls.map((c) => (c.includes(label) ? "work" : c[0] === "rm" ? "rm" : c.includes("label=tachikoma.session") ? "sweep" : c[0]));
      expect(kinds.slice(0, 2)).toEqual(["sweep", "rm"]);
      expect(kinds.indexOf("work")).toBeGreaterThan(kinds.indexOf("rm"));
    }
    expect(await recoverWriters({ data: w.data, run: docker("gone") })).toEqual([]);
    expect([await keptIds(w), await heldIds(w)]).toEqual([["t2"], []]);
  });

  it("keeps a nested writer's copy holding changes, with where it applies, before removing its parent's holding none", async () => {
    const w = writersWorld({ "a.txt": "a\n" });
    const gone = await gonePid();
    const t2 = await w.copyOf("t2", gone);
    const t3 = await w.copyOf("t3", gone, { from: t2.work, parent: "t2" });
    t3.change("new.txt", "new\n");
    expect(await recoverWriters({ data: w.data, run: NO_DOCKER })).toEqual([]);
    const kept = await keptCopies("s1", w.data);
    expect(kept.map((k) => [k.record.id, k.parent])).toEqual([["t3", { copy: t2.folder, to: w.project }]]);
    expect(existsSync(t2.folder)).toBe(false);
  });

  it("asks Docker nothing when no writer copy is left", async () => {
    const w = writersWorld({ "a.txt": "a\n" });
    const calls: string[][] = [];
    expect(await recoverWriters({ data: w.data, run: async (args) => (calls.push(args), ok()) })).toEqual([]);
    expect(calls).toEqual([]);
  });

  // Release 12d plan, step 10b (answers.md items 6-8; Q9, A12, A13): a copy whose newest merge log cannot be read is
  // never removed: it is kept, listed for tachi review, whatever it holds, and its log is tried again at every launch.
  describe("a merge log that cannot be read keeps its copy (release 12d plan, step 10b)", () => {
    const AB = ["a.txt", "b.txt"];
    const temp = (rel: string) => `${rel}.1.00000000.tmp`;
    const made = (rel: string) => ({ row: "answer", path: rel, answer: "made", sha256: sha(`${rel}, changed\n`) });
    // A streamed log in `folder` of a merge into the project's a.txt and b.txt, each staged, its temporary file put
    // there, then `answers`. Gives the log's path.
    const streamed = (w: WritersWorld, folder: string, answers: object[]) => {
      const log = path.join(folder, "merge-1.jsonl");
      const all = [
        { row: "merge", target: w.project, backups: path.join(w.data, "backups") },
        ...AB.map((rel) => ({ row: "file", path: rel, before: { kind: "file", sha256: sha(readFileSync(w.at(rel), "utf8")) } })),
        { row: "stream" },
        ...AB.map((rel) => ({ row: "staged", path: rel, staged: temp(rel) })),
        ...answers,
      ];
      writeFileSync(log, all.map((r) => `${JSON.stringify(r)}\n`).join(""));
      for (const rel of AB) writeFileSync(w.at(temp(rel)), `${rel}, changed\n`);
      return log;
    };
    // The reader's own words for a log it refuses.
    const refused = (log: string) => `${log} has a line that is not a merge log row`;
    const ab = () => writersWorld({ "a.txt": "a\n", "b.txt": "b\n" });

    it("a launch that refuses a streamed log whose answers do not add up keeps the copy though it holds no changes: the reader's words are said, " +
      "the copy and its log are still there, the copy is among the kept copies tachi review lists, and every temporary file in the merge's folder is untouched", async () => {
      const w = ab();
      const t2 = await w.copyOf("t2", await gonePid());
      const log = streamed(w, t2.folder, [made("b.txt")]); // a's answer skipped
      const before = [state(w.project), readFileSync(log, "utf8")];
      expect(await recoverWriters({ data: w.data, run: NO_DOCKER })).toEqual([refused(log)]);
      expect([state(w.project), readFileSync(log, "utf8")]).toEqual(before);
      expect(stagedIn(w.project).length).toBe(2);
      expect([await keptIds(w), await heldIds(w)]).toEqual([["t2"], []]);
    });

    it("the next launch says the same words again and still removes nothing", async () => {
      const w = ab();
      const t2 = await w.copyOf("t2", await gonePid());
      const log = streamed(w, t2.folder, [made("b.txt")]);
      const before = [state(w.project), readFileSync(log, "utf8")];
      for (let i = 0; i < 2; i++) {
        expect(await recoverWriters({ data: w.data, run: NO_DOCKER })).toEqual([refused(log)]);
        expect([state(w.project), readFileSync(log, "utf8"), await keptIds(w), await heldIds(w)]).toEqual([...before, ["t2"], []]);
      }
    });

    it("the same for a damaged older log with no marker", async () => {
      const w = ab();
      const t2 = await w.copyOf("t2", await gonePid());
      const log = path.join(t2.folder, "merge-1.jsonl");
      writeFileSync(log, `${JSON.stringify({ row: "merge", target: w.project, backups: path.join(w.data, "backups") })}\nnot a row\n{"row":"done"}\n`);
      writeFileSync(w.at(temp("a.txt")), "a.txt, changed\n");
      const before = [state(w.project), readFileSync(log, "utf8")];
      for (let i = 0; i < 2; i++) {
        expect(await recoverWriters({ data: w.data, run: NO_DOCKER })).toEqual([refused(log)]);
        expect([state(w.project), readFileSync(log, "utf8"), await keptIds(w), await heldIds(w)]).toEqual([...before, ["t2"], []]);
      }
    });

    it("the same for a copy with no changes and a child copy still waiting: the parent is kept, and the child is settled as before", async () => {
      const w = ab();
      const gone = await gonePid();
      const t2 = await w.copyOf("t2", gone);
      const t3 = await w.copyOf("t3", gone, { from: t2.work, parent: "t2" });
      t3.change("new.txt", "new\n");
      const log = streamed(w, t2.folder, [made("b.txt")]);
      const child = `label=tachikoma.folder=${path.basename(mergeLockFile(t3.work, w.data), ".lock")}`;
      const docker =
        (listed: boolean): DockerRun =>
        async (args) => {
          if (args[0] === "version") return ok("linux\n");
          return ok(listed && args.includes(child) ? "b0x\n" : "");
        };
      expect(await recoverWriters({ data: w.data, run: docker(true) })).toEqual([refused(log)]);
      expect([await keptIds(w), await heldIds(w)]).toEqual([["t2"], ["t3"]]);
      expect(await recoverWriters({ data: w.data, run: docker(false) })).toEqual([refused(log)]);
      const kept = (await keptCopies("s1", w.data)).map((k) => [k.record.id, k.parent]).sort();
      expect(kept).toEqual([["t2", undefined], ["t3", { copy: t2.folder, to: w.project }]]);
      expect(await heldIds(w)).toEqual([]);
    });

    it("a copy whose manifest is not there and whose log cannot be read is left as it is, not removed", async () => {
      const w = ab();
      const t2 = await w.copyOf("t2", await gonePid());
      const log = streamed(w, t2.folder, [made("b.txt")]);
      unlinkSync(path.join(t2.folder, PENDING));
      const before = [state(w.project), state(t2.folder)];
      expect(await recoverWriters({ data: w.data, run: NO_DOCKER })).toEqual([refused(log)]);
      expect([state(w.project), state(t2.folder)]).toEqual(before);
      expect([await keptIds(w), await heldIds(w)]).toEqual([[], ["t2"]]);
    });

    // Answers.md item 29: a nested copy's keep writes where it applies (parent.json) before its manifest's rename, so a
    // nested copy with no manifest shows nothing at all is written, not only that nothing is removed.
    it("a nested copy whose manifest is not there and whose log cannot be read is left exactly as it is: nothing written, nothing removed", async () => {
      const w = ab();
      const gone = await gonePid();
      const t2 = await w.copyOf("t2", gone);
      const t3 = await w.copyOf("t3", gone, { from: t2.work, parent: "t2" });
      const log = streamed(w, t3.folder, [made("b.txt")]);
      unlinkSync(path.join(t3.folder, PENDING));
      const before = [state(w.project), state(t3.folder)];
      expect(await recoverWriters({ data: w.data, run: NO_DOCKER })).toEqual([refused(log)]);
      expect([state(w.project), state(t3.folder)]).toEqual(before);
      expect([await keptIds(w), (await heldIds(w)).sort()]).toEqual([[], ["t2", "t3"]]);
    });

    it("a copy holding no changes whose log reads is still removed, and one whose merge was done is still removed", async () => {
      const w = ab();
      const was = state(w.project);
      const t2 = await w.copyOf("t2", await gonePid());
      streamed(w, t2.folder, AB.map(made)); // answers that add up: both files removed by their hashes
      expect(await recoverWriters({ data: w.data, run: NO_DOCKER })).toEqual([mergeUndone("t2", w.project)]);
      expect([state(w.project), existsSync(t2.folder), await keptIds(w), await heldIds(w)]).toEqual([was, false, [], []]);
      const v = ab();
      const t3 = await v.copyOf("t3", await gonePid());
      t3.change("a.txt", "a, changed\n");
      await mergeInto(v, t3, "t3");
      expect(await recoverWriters({ data: v.data, run: NO_DOCKER })).toEqual([]);
      expect([existsSync(t3.folder), await keptIds(v), await heldIds(v)]).toEqual([false, [], []]);
    });

    it("while a box runs over the copy, a copy with an unreadable log is left under its holding name, as before", async () => {
      const w = ab();
      const t2 = await w.copyOf("t2", await gonePid());
      const log = streamed(w, t2.folder, [made("b.txt")]);
      const label = `label=tachikoma.folder=${path.basename(mergeLockFile(t2.work, w.data), ".lock")}`;
      const docker =
        (listed: boolean): DockerRun =>
        async (args) => {
          if (args[0] === "version") return ok("linux\n");
          return ok(listed && args.includes(label) ? "b0x\n" : "");
        };
      expect(await recoverWriters({ data: w.data, run: docker(true) })).toEqual([refused(log)]);
      expect([await keptIds(w), await heldIds(w)]).toEqual([[], ["t2"]]);
      expect(await recoverWriters({ data: w.data, run: docker(false) })).toEqual([refused(log)]);
      expect([await keptIds(w), await heldIds(w)]).toEqual([["t2"], []]);
    });
  });
});

// Release 12b plan, step 31 (answers 110 and 111): a merge's files are recorded for Restore code, each announced before
// the write (Session.recordMergeMany), and the log's first row names each record (its checkpoints folder, place, change
// id, key and copy). A crash between the write and the records' rows after it leaves them "unknown"; a launch's undo of
// that merge takes back the record of each file it put back, as the live undo does (writer.ts, recorded), and no other.
describe("a launch's undo of a cut-off merge and the merge's records for Restore code (answers 110, 111)", () => {
  // The lead's session folder, its store of file copies in "off", and each file announced under prompt 1, as the lead's
  // first change of the file under that prompt, which takes its copy.
  async function announced(w: WritersWorld, rels: string[]) {
    const folder = path.join(w.dir, "session");
    mkdirSync(folder);
    const store = new Checkpoints(new LocalWorkspace(w.project), "off");
    const records: LogRecord[] = [];
    for (const rel of rels) {
      const a = await store.before(folder, 1, w.at(rel));
      records.push({ path: rel, record: { folder, place: "off", ...a.change } });
    }
    const list = path.join(folder, "checkpoints", "list.jsonl");
    const rows = () =>
      readFileSync(list, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { t: string; id: string });
    // Each announced change's id, with the rows after it: none while "unknown".
    const after = () => Object.fromEntries(rows().filter((r) => r.t === "about").map((a) => [a.id, rows().filter((r) => r.t !== "about" && r.id === a.id).map((r) => r.t)]));
    return { folder, store, records, list, rows, after };
  }

  it("closes with a never row each record of a file the undo put back, removing the copy each took", async () => {
    const w = writersWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    const t2 = await w.copyOf("t2", await gonePid());
    t2.change("a.txt", "a, changed\n");
    t2.change("z.txt", "z, changed\n");
    const r = await announced(w, ["a.txt", "z.txt"]);
    await mergeInto(w, t2, "t2", { rel: "z.txt", at: "moved" }, r.records);
    const [a, z] = r.records.map((x) => x.record);
    expect(r.after()).toEqual({ [a!.id]: [], [z!.id]: [] });
    expect(await recoverWriters({ data: w.data, run: NO_DOCKER })).toEqual([mergeUndone("t2", w.project)]);
    expect(r.after()).toEqual({ [a!.id]: ["never"], [z!.id]: ["never"] });
    for (const x of [a!, z!]) expect(existsSync(path.join(r.folder, "checkpoints", x.copy!))).toBe(false);
  });

  it("touches no record of a file the undo had to leave alone, nor one the merge did not make", async () => {
    const w = writersWorld({ "a.txt": "a\n", "z.txt": "z\n", "b.txt": "b\n" });
    const t2 = await w.copyOf("t2", await gonePid());
    t2.change("a.txt", "a, changed\n");
    t2.change("z.txt", "z, changed\n");
    const r = await announced(w, ["a.txt", "z.txt"]);
    const lead = await r.store.before(r.folder, 1, w.at("b.txt")); // the lead's own write, cut off by the same crash
    await mergeInto(w, t2, "t2", { rel: "z.txt", at: "read" }, r.records);
    writeFileSync(w.at("z.txt"), "someone's z\n");
    expect(await recoverWriters({ data: w.data, run: NO_DOCKER })).toEqual([`${mergeUndone("t2", w.project)} ${changedSince(["z.txt"])}`]);
    const [a, z] = r.records.map((x) => x.record);
    expect(r.after()).toEqual({ [a!.id]: ["never"], [z!.id]: [], [lead.change.id]: [] });
    expect(existsSync(path.join(r.folder, "checkpoints", z!.copy!))).toBe(true);
  });

  it("still undoes a merge whose log was written before its first row named the records, writing no row", async () => {
    const w = writersWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    const was = state(w.project);
    const t2 = await w.copyOf("t2", await gonePid());
    t2.change("a.txt", "a, changed\n");
    t2.change("z.txt", "z, changed\n");
    const r = await announced(w, ["a.txt", "z.txt"]);
    await mergeInto(w, t2, "t2", { rel: "z.txt", at: "moved" }); // no records, as a log from before answer 110
    const list = readFileSync(r.list);
    expect(await recoverWriters({ data: w.data, run: NO_DOCKER })).toEqual([mergeUndone("t2", w.project)]);
    expect([state(w.project), readFileSync(r.list).equals(list)]).toEqual([was, true]);
    expect([await keptIds(w), await heldIds(w)]).toEqual([["t2"], []]); // settled as any undone copy is
  });

  // Review of step 31 (answer 112, finding 1, accepted): a file the merge announced but never reached was never written,
  // so its record is taken back as one put back is, as the live undo takes it back (writer.ts, recorded).
  it("takes back the records of the file put back and of the two the cut-off merge never reached, and no other", async () => {
    const w = writersWorld({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n", "d.txt": "d\n" });
    const t2 = await w.copyOf("t2", await gonePid());
    for (const rel of ["a.txt", "b.txt", "c.txt"]) t2.change(rel, `${rel}, changed\n`);
    const r = await announced(w, ["a.txt", "b.txt", "c.txt"]);
    const lead = await r.store.before(r.folder, 1, w.at("d.txt")); // the lead's own write, not the merge's
    await mergeInto(w, t2, "t2", { rel: "b.txt", at: "announced" }, r.records);
    expect(readFileSync(w.at("a.txt"), "utf8")).toBe("a.txt, changed\n");
    expect(await recoverWriters({ data: w.data, run: NO_DOCKER })).toEqual([mergeUndone("t2", w.project)]);
    const [a, b, c] = r.records.map((x) => x.record);
    expect(r.after()).toEqual({ [a!.id]: ["never"], [b!.id]: ["never"], [c!.id]: ["never"], [lead.change.id]: [] });
  });

  // Review of step 31 (answer 112, finding 2): a launch that dies once the undo has ended the log and before the records
  // are taken back leaves what the next launch needs to finish it: that launch takes back each record once, the one of a
  // file the undo left alone not at all, and a third launch takes back none again.
  it("finishes, at the next launch, the take-back of a launch that died after the undo, once, never again", async () => {
    const w = writersWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    const t2 = await w.copyOf("t2", await gonePid());
    t2.change("a.txt", "a, changed\n");
    t2.change("z.txt", "z, changed\n");
    const r = await announced(w, ["a.txt", "z.txt"]);
    await mergeInto(w, t2, "t2", { rel: "z.txt", at: "read" }, r.records);
    writeFileSync(w.at("z.txt"), "someone's z\n");
    // The dying launch: its undo ends the log, and nothing after it is done.
    expect(await recoverMerge(t2.folder, { data: w.data, run: NO_DOCKER })).toEqual({ kind: "undone", target: w.project, changed: ["z.txt"] });
    const [a, z] = r.records.map((x) => x.record);
    expect(r.after()).toEqual({ [a!.id]: [], [z!.id]: [] });
    await recoverWriters({ data: w.data, run: NO_DOCKER });
    expect(r.after()).toEqual({ [a!.id]: ["never"], [z!.id]: [] });
    await recoverWriters({ data: w.data, run: NO_DOCKER });
    expect(r.after()).toEqual({ [a!.id]: ["never"], [z!.id]: [] });
  });

  it("finishes nothing for an undone log from before its first row named the records, touching no record", async () => {
    const w = writersWorld({ "a.txt": "a\n" });
    const t2 = await w.copyOf("t2", await gonePid());
    t2.change("a.txt", "a, changed\n");
    const r = await announced(w, ["a.txt"]);
    await mergeInto(w, t2, "t2", { rel: "a.txt", at: "moved" });
    expect(await recoverMerge(t2.folder, { data: w.data, run: NO_DOCKER })).toMatchObject({ kind: "undone" });
    const list = readFileSync(r.list);
    expect(await recoverWriters({ data: w.data, run: NO_DOCKER })).toEqual([]);
    expect([readFileSync(r.list).equals(list), await keptIds(w)]).toEqual([true, ["t2"]]);
  });

  // Review of step 31 (answer 112, finding 5): a newest log that cannot be read is said in the reader's own words, nothing
  // in the project is touched, and the copy, holding changes, is kept for tachi review.
  it("says why a damaged newest log cannot be read, touches the project not at all, and keeps the copy holding changes", async () => {
    const w = writersWorld({ "a.txt": "a\n" });
    const was = state(w.project);
    const t2 = await w.copyOf("t2", await gonePid());
    t2.change("a.txt", "a, changed\n");
    writeFileSync(path.join(t2.folder, "merge-1.jsonl"), "not a row\n{\"row\":\"done\"}\n");
    const got = await recoverMerge(t2.folder, { run: NO_DOCKER });
    expect(got.kind).toBe("unread");
    expect(await recoverWriters({ data: w.data, run: NO_DOCKER })).toEqual([(got as { error: string }).error]);
    expect([state(w.project), await keptIds(w), await heldIds(w)]).toEqual([was, ["t2"], []]);
  });
});

// Review of step 31 (answer 112, finding 3): a nested writer's copy left held, its box still listed, keeps its parent's
// copy, holding no changes, from being removed, as the child's keep reads the parent's record; the launch after the box
// is gone keeps the child, with where it applies, and then removes the parent.
describe("a nested writer's copy held across launches (answer 112, finding 3)", () => {
  it("keeps the parent's copy while its child's is held, then keeps the child and removes the parent", async () => {
    const w = writersWorld({ "a.txt": "a\n" });
    const gone = await gonePid();
    const t2 = await w.copyOf("t2", gone);
    const t3 = await w.copyOf("t3", gone, { from: t2.work, parent: "t2" });
    t3.change("new.txt", "new\n");
    const child = `label=tachikoma.folder=${path.basename(mergeLockFile(t3.work, w.data), ".lock")}`;
    const docker =
      (listed: boolean): DockerRun =>
      async (args) => {
        if (args[0] === "version") return ok("linux\n");
        return ok(listed && args.includes(child) ? "b0x\n" : "");
      };
    expect(await recoverWriters({ data: w.data, run: docker(true) })).toEqual([]);
    expect([await keptIds(w), (await heldIds(w)).sort()]).toEqual([[], ["t2", "t3"]]);
    expect(await recoverWriters({ data: w.data, run: docker(false) })).toEqual([]);
    const kept = await keptCopies("s1", w.data);
    expect(kept.map((k) => [k.record.id, k.parent])).toEqual([["t3", { copy: t2.folder, to: w.project }]]);
    expect([existsSync(t2.folder), await heldIds(w)]).toEqual([false, []]);
  });
});

// The fast-merge plan, step 5: a merge through a box written batched and cut at the runner, as a crash cuts it: the
// box stand-in (the host's Node in Docker's place) never answers the call it cuts, so the write never goes on, and
// nothing of it undoes anything. `at` cuts a call by its job (a helper request's op, "raw", a framed call's job by its
// header, "finish" for the finish's) and its count; `record` cuts the bytes call (putMany) when the record for that
// position arrives, never handing it on; `go` cuts the finish when its "go" for that position arrives, never handing it
// on; `answer` keeps back the finish's answer for that position, its rename made; `hold` holds that job's program
// before its `nth` such file call, the call
// then cut, or, with `killFails`, ended as a client gone with its program still alive, whose kill cannot reach the box.
// `then` runs at the cut. `reached` settles once the call is cut; `stop` ends every program the stand-in started.
function cutBox(o: {
  at?: (job: string, n: number) => boolean;
  record?: number;
  go?: number;
  answer?: number;
  hold?: { job: string; call: "rename" | "mkdir"; nth: number };
  killFails?: true;
  then?: () => void;
}) {
  const children: AbortController[] = [];
  const counts = new Map<string, number>();
  const flags = tempDir("tachi-merge-recover-hold-");
  const held = path.join(flags, "held");
  const go = path.join(flags, "go");
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const never = () => new Promise<never>(() => {});
  const holding = (h: NonNullable<typeof o.hold>) =>
    `{const f=require("node:fs"),p=f.promises,real=p.${h.call};let n=0;p.${h.call}=async(...a)=>{if(++n===${h.nth}){f.writeFileSync(${JSON.stringify(held)},"");` +
    `while(!f.existsSync(${JSON.stringify(go)}))await new Promise((r)=>setTimeout(r,${RETRY_PAUSE_MS}))}return real.apply(p,a)}}`;
  const run: DockerRun = async (args, opts = {}) => {
    if (args.includes("{{.State.Running}}")) return ok("true\n");
    if (args[0] !== "exec") return ok();
    if (args[1] !== "-i") return o.killFails ? { code: 1, out: "", err: "Error response from daemon: container box1 is not running\n" } : ok();
    const rest = args.slice(args.indexOf("_") + 1);
    const talk = rest[0] === TALK && opts.feed ? await framed(opts.feed) : undefined;
    const job = rest[0] === RAW
      ? "raw"
      : talk
        ? talk.op === "finishMany"
          ? "finish"
          : talk.op
        : rest[0] === LOADER
          ? String((JSON.parse(opts.input!.toString("utf8")) as { request: { op: string } }).request.op)
          : "other";
    const n = (counts.get(job) ?? 0) + 1;
    counts.set(job, n);
    let cut = false;
    const cutHere = () => {
      cut = true;
      o.then?.();
      reach();
    };
    if (o.at?.(job, n)) {
      cutHere();
      return never();
    }
    // The program in the box runs on when the docker client is stopped; only `stop` ends it.
    const own = new AbortController();
    children.push(own);
    const signal = own.signal;
    const goes =
      job === "finish" &&
      talk &&
      (async function* (pieces: AsyncIterable<Buffer>) {
        for await (const piece of pieces) {
          if (piece[0] === 0x7b && (JSON.parse(piece.toString("utf8")) as { go: number }).go === o.go) {
            cutHere();
            await never();
          }
          yield piece;
        }
      })(talk.feed);
    // The bytes call's input, cut at the record for position `record`.
    const records =
      job === "putMany" &&
      talk &&
      (async function* (pieces: AsyncIterable<Buffer>) {
        let header = true;
        for await (const piece of pieces) {
          if (!header && piece.length === 5 && piece[0] === 0x52 && piece.readUInt32BE(1) === o.record) {
            cutHere();
            await never();
          }
          header = false;
          yield piece;
        }
      })(talk.feed);
    const feed = goes || records || talk?.feed;
    let lines = "";
    const read =
      job === "finish" &&
      opts.read &&
      (async (piece: Buffer) => {
        lines += piece.toString("utf8");
        for (let nl = lines.indexOf("\n"); nl >= 0 && !cut; nl = lines.indexOf("\n")) {
          const line = lines.slice(0, nl);
          lines = lines.slice(nl + 1);
          if ((JSON.parse(line) as { position: number }).position === o.answer) cutHere();
          else await opts.read!(Buffer.from(`${line}\n`));
        }
        return "more" as const;
      });
    const hold = o.hold?.job === job ? o.hold : undefined;
    let ending!: (err: Error) => void;
    const ended = new Promise<never>((_resolve, reject) => (ending = reject));
    ended.catch(() => undefined);
    if (hold) {
      void (async () => {
        while (!existsSync(held)) await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
        if (o.killFails) ending(new Error("the client went away"));
        else cutHere();
      })();
    }
    const running = launch(process.execPath, ["-e", hold ? holding(hold) + rest[0] : rest[0]!, ...rest.slice(1)], { ...opts, signal, ...(feed && { feed }), ...(read && { read }) });
    running.catch(() => undefined);
    const got = await Promise.race([running, ended]).catch((err: unknown) => {
      if (cut) return never();
      throw err;
    });
    return cut ? never() : got;
  };
  return { run, reached, stop: () => children.forEach((c) => c.abort()), letGo: () => writeFileSync(go, "") };
}

// A framed call's job (TALK), the request's op in its header, which is its first piece, read before the call runs; its
// pieces then given on as they come, the header first (release 12d plan, step 7: the finish and the bytes call are both
// framed calls).
async function framed(feed: AsyncIterable<Buffer>): Promise<{ op: string; feed: AsyncIterable<Buffer> }> {
  const pieces = feed[Symbol.asyncIterator]();
  const first = await pieces.next();
  const header = first.done ? undefined : first.value;
  const op = header ? String((JSON.parse(header.subarray(4).toString("utf8")) as { request: { op: string } }).request.op) : "";
  let given = !header;
  const rest: AsyncIterator<Buffer, undefined> = {
    next: async () => {
      if (given) return pieces.next();
      given = true;
      return { value: header!, done: false };
    },
    return: async () => {
      await pieces.return?.();
      return { value: undefined, done: true };
    },
  };
  return { op, feed: { [Symbol.asyncIterator]: () => rest } };
}

// The check through the plain stand-in, then the write through `box`'s run, cut for good where the stand-in cuts it.
async function boxCrash(w: CopyWorld, box: ReturnType<typeof cutBox>): Promise<void> {
  const plain = cutBox({});
  const plan = await checkMerge(w.copy, { box: new BoxWorkspace("box1", plain.run, w.target) }, { protectedOf: () => undefined });
  const backups = backupsPlace({ kind: "session", data: w.data }, "s1", "t2");
  spy.state.kept = [];
  const ended = writeMerge(w.copy, { box: new BoxWorkspace("box1", box.run, w.target) }, w.target, plan, { backups }).then((got) => {
    throw new Error(`the merge ended before its cut: ${JSON.stringify(got)}`);
  });
  await Promise.race([box.reached, ended]);
  // The box gone, as after a crash: no program of it runs on.
  box.stop();
  // And the log the cut-off write held open (the fast-merge plan, step 10b) closed, as the system closes it when the
  // process ends; left to the garbage collector, Node warns that it closed it.
  const held = spy.state.kept.filter(({ file, h }) => file === w.log && h.fd !== -1);
  spy.state.kept = undefined;
  expect(held.length).toBe(1);
  for (const { h } of held) await h.close();
}

describe("recovering a merge through a box written batched and cut at the runner (the fast-merge plan, step 5)", () => {
  const read = (w: CopyWorld, rel: string) => (existsSync(w.at(rel)) ? readFileSync(w.at(rel), "utf8") : undefined);

  it("undoes one cut after the first rows while start many made the missing folders: the folders it made removed", async () => {
    const w = copyWorld({ "a.txt": "a\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("n1/b.txt", "b\n");
    w.writer("n2/c.txt", "c\n");
    const was = state(w.target);
    await boxCrash(w, cutBox({ hold: { job: "startMany", call: "mkdir", nth: 2 } }));
    expect([read(w, "a.txt"), existsSync(w.at("n1")), existsSync(w.at("n2")), rows(w.log)]).toEqual(["a\n", true, false, ["merge", "file a.txt", "file n1/b.txt", "file n2/c.txt"]]);
    expect(await recover(w)).toEqual({ kind: "undone", target: w.target, changed: [] });
    expect([state(w.target), rows(w.log).at(-1)]).toEqual([was, "undone"]);
  });

  it("undoes one cut after the names with some temporary files written: each removed by its logged name", async () => {
    const w = copyWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("z.txt", "z, changed\n");
    const was = state(w.target);
    await boxCrash(w, cutBox({ record: 1 }));
    expect([read(w, "a.txt"), read(w, "z.txt"), stagedIn(w.target).length]).toEqual(["a\n", "z\n", 1]);
    expect(await recover(w)).toEqual({ kind: "undone", target: w.target, changed: [] });
    expect([state(w.target), rows(w.log).at(-1)]).toEqual([was, "undone"]);
  });

  it("undoes one cut after a file's after row, that file not moved: the files before it put back", async () => {
    const w = copyWorld({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
    for (const n of ["a", "b", "c"]) w.writer(`${n}.txt`, `${n}, changed\n`);
    const was = state(w.target);
    await boxCrash(w, cutBox({ go: 1 }));
    expect([read(w, "a.txt"), read(w, "b.txt"), read(w, "c.txt"), stagedIn(w.target).length]).toEqual(["a, changed\n", "b\n", "c\n", 2]);
    expect(rows(w.log).at(-1)).toBe("after b.txt");
    expect(await recover(w)).toEqual({ kind: "undone", target: w.target, changed: [] });
    expect([state(w.target), rows(w.log).at(-1)]).toEqual([was, "undone"]);
  });

  it("undoes one cut after a file's move with its answer lost: that file put back too", async () => {
    const w = copyWorld({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
    for (const n of ["a", "b", "c"]) w.writer(`${n}.txt`, `${n}, changed\n`);
    const was = state(w.target);
    await boxCrash(w, cutBox({ answer: 1 }));
    expect([read(w, "a.txt"), read(w, "b.txt"), read(w, "c.txt"), stagedIn(w.target).length]).toEqual(["a, changed\n", "b, changed\n", "c\n", 1]);
    expect(await recover(w)).toEqual({ kind: "undone", target: w.target, changed: [] });
    expect([state(w.target), rows(w.log).at(-1)]).toEqual([was, "undone"]);
  });

  it("undoes only what was reached: a later file given its planned bytes by hand and a later delete made by hand left, each named as changed", async () => {
    const w = copyWorld({ "d1.txt": "d1\n", "d2.txt": "d2\n", "d3.txt": "d3\n", "a.txt": "a\n", "b.txt": "b\n" });
    for (const n of ["d1", "d2", "d3"]) unlinkSync(path.join(w.work, `${n}.txt`));
    w.writer("a.txt", "a, changed\n");
    w.writer("b.txt", "b, changed\n");
    const hand = () => {
      writeFileSync(w.at("b.txt"), "b, changed\n");
      unlinkSync(w.at("d3.txt"));
    };
    // Cut when d2.txt's "go" arrives: d1.txt alone moved.
    await boxCrash(w, cutBox({ go: 1, then: hand }));
    const files = ["d1.txt", "d2.txt", "d3.txt", "a.txt", "b.txt"];
    expect(files.map((rel) => read(w, rel))).toEqual([undefined, "d2\n", undefined, "a\n", "b, changed\n"]);
    expect(await recover(w)).toEqual({ kind: "undone", target: w.target, changed: ["b.txt", "d3.txt"] });
    expect(files.map((rel) => read(w, rel))).toEqual(["d1\n", "d2\n", undefined, "a\n", "b, changed\n"]);
    expect(Object.keys(state(w.target)).sort()).toEqual(["a.txt", "b.txt", "d1.txt", "d2.txt"]);
    expect(rows(w.log).at(-1)).toBe("undone");
  });

  it("waits, through a launch's recovery, while a box runs over the folder or Docker cannot tell, then puts back a file the helper still alive moved after the merge gave up", async () => {
    const w = writersWorld({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
    const was = state(w.project);
    const t2 = await w.copyOf("t2", await gonePid());
    for (const n of ["a", "b", "c"]) t2.change(`${n}.txt`, `${n}, changed\n`);
    const plan = await checkMerge(t2, { box: new BoxWorkspace("box1", cutBox({}).run, w.project) }, { protectedOf: () => undefined });
    // The finish held before b.txt's rename, its client gone and its kill unable to reach the box: the sandbox off.
    const box = cutBox({ hold: { job: "finish", call: "rename", nth: 2 }, killFails: true });
    const backups = backupsPlace({ kind: "session", data: w.data }, "s1", "t2");
    const got = await writeMerge(t2, { box: new BoxWorkspace("box1", box.run, w.project) }, w.project, plan, { backups });
    expect(got).toMatchObject({ kind: "notUndone", undoError: expect.stringContaining("The stop could not reach the box") });
    // The helper still alive moves b.txt afterwards; then the box is gone.
    box.letGo();
    const limit = Date.now() + RETRY_LIMIT_MS;
    while (readFileSync(w.at("b.txt"), "utf8") !== "b, changed\n") {
      if (Date.now() > limit) throw new Error("the held helper never moved b.txt");
      await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
    }
    box.stop();
    const log = path.join(t2.folder, "merge-1.jsonl");
    const logged = readFileSync(log, "utf8");
    const cut = state(w.project);
    expect([readFileSync(w.at("a.txt"), "utf8"), readFileSync(w.at("c.txt"), "utf8"), stagedIn(w.project).length, (await readLog(log)).ended]).toEqual(["a, changed\n", "c\n", 1, undefined]);
    const label = `label=tachikoma.folder=${path.basename(mergeLockFile(w.project, w.data), ".lock")}`;
    // No session box left to sweep; a box listed over the project, the listing failing, or none.
    const docker =
      (over: "running" | "fails" | "gone"): DockerRun =>
      async (args) => {
        if (args[0] === "version") return ok("linux\n");
        if (args.includes(label)) return over === "fails" ? { code: 1, out: "", err: "Error response from daemon: boom\n" } : ok(over === "running" ? "b0x\n" : "");
        return ok();
      };
    for (const over of ["running", "fails"] as const) {
      expect(await recoverWriters({ data: w.data, run: docker(over) })).toEqual([]);
      expect([state(w.project), readFileSync(log, "utf8")]).toEqual([cut, logged]);
    }
    expect(await recoverWriters({ data: w.data, run: docker("gone") })).toEqual([mergeUndone("t2", w.project)]);
    expect([state(w.project), rows(log).at(-1)]).toEqual([was, "undone"]);
  });
});

// The fast-merge plan, step 10b: a writer's process killed outright while its batched write holds the merge log open.
// The system, not our code, closes the log, and a later launch recovers from what is on disk. The writer is a real second
// process (merge-child.ts, run with tsx as tests/sandbox/reviewWriters.test.ts runs its child) merging through the real
// mergeCopy, so under the real merge lock; its box stand-in runs each helper as a process of its own, so the held finish's
// helper outlives it and is ended here by its process id, and every helper is waited for before recovery.
const MERGER = path.resolve("tests/sandbox/merge-child.ts");
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

describe("a writer killed while its batched write holds the merge log open (the fast-merge plan, step 10b)", { timeout: 60_000 }, () => {
  it("leaves every row up to the held file's after row whole, its lock taken over once it is gone, and a launch's recovery puts the folder back", async () => {
    const dir = realpathSync.native(tempDir("tachi-merge-killed-"));
    const project = path.join(dir, "project");
    const data = path.join(dir, "data");
    const session = path.join(dir, "session");
    for (const f of [project, data, session, path.join(dir, "flags")]) mkdirSync(f);
    for (const n of ["a", "b", "c"]) writeFileSync(path.join(project, `${n}.txt`), `${n}\n`);
    const was = state(project);
    const child = spawn(process.execPath, ["--import", "tsx", MERGER, dir, String(RETRY_PAUSE_MS)], { stdio: ["ignore", "pipe", "inherit"] });
    const gone = new Promise<void>((resolve) => child.on("close", () => resolve()));
    const stop = new AbortController();
    let helper = 0;
    onTestFinished(() => {
      stop.abort();
      child.kill();
      if (helper && alive(helper)) process.kill(helper);
    });
    const said = new Promise<{ kind: string; helper?: number; text?: string }>((resolve) => {
      let rest = "";
      child.stdout.setEncoding("utf8").on("data", (d: string) => {
        rest += d;
        if (rest.includes("\n")) resolve(JSON.parse(rest.slice(0, rest.indexOf("\n"))));
      });
      // A child that ends without a line (it could not start) fails the test at once, with its exit code.
      child.on("close", (code) => resolve({ kind: "exited", text: `code ${code}` }));
    });
    // The finish held at b.txt, after its go: the child says so, or how its merge ended without it, or what it threw.
    const first = await said;
    expect(first).toEqual({ kind: "held", helper: expect.any(Number) });
    helper = first.helper!;
    const log = path.join(data, "writers", "s1", "t2", "merge-1.jsonl");
    // The live lock met before the kill: a second holder of the folder's merge lock is told the child holds it, and waits.
    let entered = false;
    let told!: (pid: number) => void;
    const holder = new Promise<number>((resolve) => (told = resolve));
    const second = withLock(mergeLockFile(project, data), async () => void (entered = true), (pid) => told(pid), stop.signal);
    expect(await holder).toBe(child.pid);
    expect(entered).toBe(false);
    child.kill("SIGKILL");
    await gone;
    // The held helper outlives the writer: ended by its process id, then every helper of the merge waited for.
    if (alive(helper)) process.kill(helper);
    const helpers = readFileSync(path.join(dir, "flags", "pids"), "utf8").split("\n").filter(Boolean).map(Number);
    expect(helpers).toContain(helper);
    const limit = Date.now() + RETRY_LIMIT_MS;
    while (helpers.some(alive)) {
      if (Date.now() > limit) throw new Error("a helper of the killed writer still runs");
      await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
    }
    // The dead holder's lock taken over, as today.
    await second;
    expect(entered).toBe(true);
    // On disk: every row up to b.txt's after row, each whole; a.txt moved, b.txt not.
    expect(readFileSync(log, "utf8").endsWith("\n")).toBe(true);
    // The stream's marker before the names and each file's answer after them (release 12d plan, step 9).
    const each = (r: string) => ["a.txt", "b.txt", "c.txt", "new/d.txt"].map((rel) => `${r} ${rel}`);
    expect(rows(log)).toEqual(["merge", ...each("file"), "stream", ...each("staged"), ...each("answer"), "after a.txt", "after b.txt"]);
    expect([readFileSync(path.join(project, "a.txt"), "utf8"), readFileSync(path.join(project, "b.txt"), "utf8")]).toEqual(["a.txt, changed\n", "b\n"]);
    // A launch's recovery, Docker listing no box: the base tree, file by file, no temporary file and no folder made.
    const none: DockerRun = async (args) => ok(args[0] === "version" ? "linux\n" : "");
    expect(await recoverWriters({ data, run: none })).toEqual([mergeUndone("t2", project)]);
    expect(state(project)).toEqual(was);
    expect(rows(log).slice(-2)).toEqual(["undone", "taken"]);
    // Each file's record for Restore code taken back: the one put back and the three never written.
    const list = readFileSync(path.join(session, "checkpoints", "list.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { t: string; id: string });
    const abouts = list.filter((r) => r.t === "about").map((r) => r.id);
    expect(abouts.length).toBe(4);
    expect(abouts.map((id) => list.filter((r) => r.t !== "about" && r.id === id).map((r) => r.t))).toEqual(abouts.map(() => ["never"]));
  });
});

// Release 12d plan, step 10: recovery of a merge whose bytes went in one stream, deciding each logged temporary name by
// its file's logged answer, in the order the names were staged. Most logs here are written by hand as such a write
// leaves them when cut (the rows step 9's reader takes; each temporary file put there by the test, or not), so each
// answer can be chosen; the rest are left by a write through the box stand-in, cut.
describe("recovering a streamed merge from its logged answers (release 12d plan, step 10)", () => {
  const temp = (rel: string) => `${rel}.1.00000000.tmp`;
  const MARK = { row: "stream" };
  const named = (rel: string) => ({ row: "staged", path: rel, staged: temp(rel) });
  const answered = (rel: string, answer: "made" | "taken" | "failed", text?: string) => ({ row: "answer", path: rel, answer, ...(text !== undefined && { sha256: sha(text) }) });
  // The log: its first row, a row for each of `files` as the target holds it, then `after`; `torn`, a last row cut
  // before its line break, as a crash leaves it.
  const logged = (w: CopyWorld, files: string[], after: object[], torn?: object) => {
    const head = [
      { row: "merge", target: w.target, backups: path.join(w.data, "backups") },
      ...files.map((rel) => ({ row: "file", path: rel, before: { kind: "file", sha256: sha(readFileSync(w.at(rel), "utf8")) } })),
    ];
    writeFileSync(w.log, [...head, ...after].map((r) => `${JSON.stringify(r)}\n`).join("") + (torn ? JSON.stringify(torn).slice(0, -2) : ""));
  };
  // A file put at `rel`'s temporary name.
  const put = (w: CopyWorld, rel: string, text: string) => writeFileSync(w.at(temp(rel)), text);
  // Every temporary file left in the target, with its text.
  const temps = (w: CopyWorld) => Object.fromEntries(stagedIn(w.target).sort().map((name) => [name, readFileSync(path.join(w.target, name), "utf8")]));
  const undone = (w: CopyWorld) => ({ kind: "undone", target: w.target, changed: [] });
  const ABC = ["a.txt", "b.txt", "c.txt"];
  // A world whose target holds a.txt, b.txt and c.txt, unchanged so far, as a streamed write leaves them before any move.
  const abc = () => copyWorld({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
  const hooked = () => onTestFinished(() => void (spy.state.hook = undefined));

  it("leaves a file at a name logged taken, and every name after it", async () => {
    const w = abc();
    logged(w, ABC, [MARK, ...ABC.map(named), answered("a.txt", "made", "a, changed\n"), answered("b.txt", "taken")]);
    put(w, "a.txt", "a, changed\n");
    put(w, "b.txt", "someone's b\n");
    put(w, "c.txt", "someone's c\n");
    expect(await recover(w)).toEqual(undone(w));
    expect(temps(w)).toEqual({ [temp("b.txt")]: "someone's b\n", [temp("c.txt")]: "someone's c\n" });
    expect(rows(w.log).at(-1)).toBe("undone");
  });

  it("removes a file logged made while it still has that hash, and leaves one changed since", async () => {
    const w = abc();
    logged(w, ["a.txt", "b.txt"], [MARK, named("a.txt"), named("b.txt"), answered("a.txt", "made", "a, changed\n"), answered("b.txt", "made", "b, changed\n")]);
    put(w, "a.txt", "a, changed\n");
    put(w, "b.txt", "someone's b\n");
    expect(await recover(w)).toEqual(undone(w));
    expect(temps(w)).toEqual({ [temp("b.txt")]: "someone's b\n" });
  });

  // The undo walks the files back, b.txt's turn before a.txt's: a.txt's file is changed as b.txt's turn begins.
  it("reads the hash at the removal, not ahead: a file changed after recovery began and before its turn is left", async () => {
    const w = abc();
    logged(w, ["a.txt", "b.txt"], [MARK, named("a.txt"), named("b.txt"), answered("a.txt", "made", "a, changed\n"), answered("b.txt", "made", "b, changed\n")]);
    put(w, "a.txt", "a, changed\n");
    put(w, "b.txt", "b, changed\n");
    let changed = false;
    hooked();
    spy.state.hook = (_call, file) => {
      if (path.resolve(file) !== w.at("b.txt")) return;
      spy.state.hook = undefined;
      put(w, "a.txt", "someone's a\n");
      changed = true;
    };
    expect(await recover(w)).toEqual(undone(w));
    expect(changed).toBe(true);
    expect(temps(w)).toEqual({ [temp("a.txt")]: "someone's a\n" });
  });

  // Answers.md item 27: the undo stops there, not undone, its log kept for the next launch, which tries the file again.
  it("leaves a file logged made that cannot be read, ending not undone with the log kept and the file named; the next launch, the file readable, removes it", async () => {
    const w = abc();
    logged(w, ["a.txt", "b.txt"], [MARK, named("a.txt"), named("b.txt"), answered("a.txt", "made", "a, changed\n"), answered("b.txt", "made", "b, changed\n")]);
    put(w, "a.txt", "a, changed\n");
    put(w, "b.txt", "b, changed\n");
    let refused = 0;
    hooked();
    spy.state.hook = (call, file) => {
      if (call !== "createReadStream" || path.resolve(file) !== w.at(temp("a.txt"))) return;
      refused++;
      throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: "EACCES" });
    };
    // b.txt's turn comes first in the walk back: its file removed by its hash; a.txt's never written, so not named.
    expect(await recover(w)).toEqual({ kind: "notUndone", target: w.target, error: expect.stringContaining("EACCES"), changed: [], notPut: [{ path: temp("a.txt"), unread: true }] });
    expect(refused).toBeGreaterThan(0);
    expect(temps(w)).toEqual({ [temp("a.txt")]: "a, changed\n" });
    expect([(await readLog(w.log)).ended, rows(w.log).at(-1)]).toEqual([undefined, "undo a.txt"]);
    spy.state.hook = undefined;
    expect(await recover(w)).toEqual(undone(w));
    expect([temps(w), rows(w.log).at(-1)]).toEqual([{}, "undone"]);
  });

  // Answers.md item 28: a file gone between its look and its hash read is as a name already gone: nothing to remove.
  it("goes on past a file logged made that is gone just before its hash is read, and ends undone", async () => {
    const w = abc();
    logged(w, ["a.txt", "b.txt"], [MARK, named("a.txt"), named("b.txt"), answered("a.txt", "made", "a, changed\n"), answered("b.txt", "made", "b, changed\n")]);
    put(w, "a.txt", "a, changed\n");
    put(w, "b.txt", "b, changed\n");
    let gone = false;
    hooked();
    spy.state.hook = (call, file) => {
      if (call !== "createReadStream" || path.resolve(file) !== w.at(temp("a.txt"))) return;
      spy.state.hook = undefined;
      unlinkSync(file);
      gone = true;
    };
    expect(await recover(w)).toEqual(undone(w));
    expect([gone, temps(w), rows(w.log).at(-1)]).toEqual([true, {}, "undone"]);
  });

  it("pins a known limit: a file with the same bytes put there by someone else is removed", async () => {
    const w = abc();
    logged(w, ["a.txt"], [MARK, named("a.txt"), answered("a.txt", "made", "a, changed\n")]);
    put(w, "a.txt", "a, changed\n");
    expect(await recover(w)).toEqual(undone(w));
    expect(temps(w)).toEqual({});
  });

  it("pins known limit L2: the name after the last made is removed by name, sent or not, and every name after it is left", async () => {
    const w = abc();
    logged(w, ABC, [MARK, ...ABC.map(named), answered("a.txt", "made", "a, changed\n")]);
    put(w, "a.txt", "a, changed\n");
    put(w, "b.txt", "someone's b\n");
    put(w, "c.txt", "someone's c\n");
    expect(await recover(w)).toEqual(undone(w));
    expect(temps(w)).toEqual({ [temp("c.txt")]: "someone's c\n" });
  });

  it("with no answer at all, removes the first name by name and leaves the rest", async () => {
    const w = abc();
    logged(w, ABC, [MARK, ...ABC.map(named)]);
    for (const rel of ABC) put(w, rel, `someone's ${rel}\n`);
    expect(await recover(w)).toEqual(undone(w));
    expect(temps(w)).toEqual({ [temp("b.txt")]: "someone's b.txt\n", [temp("c.txt")]: "someone's c.txt\n" });
  });

  it("after a failed answer with a hash, checks that hash and leaves every later name", async () => {
    for (const [there, gone] of [
      ["b, wrong\n", true],
      ["someone's b\n", false],
    ] as const) {
      const w = abc();
      logged(w, ABC, [MARK, ...ABC.map(named), answered("a.txt", "made", "a, changed\n"), answered("b.txt", "failed", "b, wrong\n")]);
      put(w, "a.txt", "a, changed\n");
      put(w, "b.txt", there);
      put(w, "c.txt", "someone's c\n");
      expect(await recover(w)).toEqual(undone(w));
      expect(temps(w)).toEqual({ ...(!gone && { [temp("b.txt")]: there }), [temp("c.txt")]: "someone's c\n" });
    }
  });

  it("after a failed answer with no hash, removes it by name (L2) and leaves every later name, files someone put there included", async () => {
    const w = abc();
    logged(w, ABC, [MARK, ...ABC.map(named), answered("a.txt", "made", "a, changed\n"), answered("b.txt", "failed")]);
    put(w, "a.txt", "a, changed\n");
    put(w, "b.txt", "someone's b\n");
    put(w, "c.txt", "someone's c\n");
    expect(await recover(w)).toEqual(undone(w));
    expect(temps(w)).toEqual({ [temp("c.txt")]: "someone's c\n" });
  });

  it("decides by the order of the staged rows though the undo walks back, in a log whose file rows are in another order", async () => {
    const w = abc();
    logged(w, ABC, [MARK, named("c.txt"), named("a.txt"), named("b.txt"), answered("c.txt", "made", "c, changed\n"), answered("a.txt", "taken")]);
    put(w, "c.txt", "c, changed\n");
    put(w, "a.txt", "someone's a\n");
    put(w, "b.txt", "someone's b\n");
    expect(await recover(w)).toEqual(undone(w));
    expect(temps(w)).toEqual({ [temp("a.txt")]: "someone's a\n", [temp("b.txt")]: "someone's b\n" });
  });

  it("a name from an interrupted undo's own row is still removed by name", async () => {
    const w = abc();
    const undoing = "a.txt.1.11111111.tmp";
    logged(w, ["a.txt", "b.txt"], [
      MARK,
      named("a.txt"),
      named("b.txt"),
      answered("a.txt", "made", "a, changed\n"),
      answered("b.txt", "taken"),
      { row: "undo", path: "a.txt" },
      { row: "undo", path: "a.txt", staged: undoing },
    ]);
    put(w, "a.txt", "a, changed\n");
    put(w, "b.txt", "someone's b\n");
    writeFileSync(w.at(undoing), "a\n");
    expect(await recover(w)).toEqual(undone(w));
    expect(temps(w)).toEqual({ [temp("b.txt")]: "someone's b\n" });
  });

  // Logs with no marker: every logged name removed by name, as before release 12d.
  it("a log with no marker, an older batched one with many names, is cleared by name as before and ends undone", async () => {
    const w = abc();
    for (const n of ["a", "b", "c"]) w.writer(`${n}.txt`, `${n}, changed\n`);
    const was = state(w.target);
    await boxCrash(w, cutBox({ record: 1 }));
    // As a batched write logged it before release 12d: no marker and no answer.
    const older = readFileSync(w.log, "utf8").split("\n").filter((line) => !/^\{"row":"(stream|answer)"/.test(line));
    writeFileSync(w.log, older.join("\n"));
    expect(rows(w.log)).toEqual(["merge", ...ABC.map((rel) => `file ${rel}`), ...ABC.map((rel) => `staged ${rel}`)]);
    const names = (await readLog(w.log)).files.map((f) => f.staged!);
    expect(stagedIn(w.target)).toEqual([names[0]]);
    for (const name of names.slice(1)) writeFileSync(path.join(w.target, name), "someone's\n");
    expect(await recover(w)).toEqual(undone(w));
    expect([state(w.target), rows(w.log).at(-1)]).toEqual([was, "undone"]);
  });

  // The check through the plain stand-in, then the write through the box stand-in, cut for good at `rel`'s `at` as crash
  // cuts a write on the host (the step hook holds it), the box then gone; `one`: its batched jobs hidden, as a box with
  // none has them.
  async function boxCut(w: CopyWorld, rel: string, at: StagedStep, one = false): Promise<void> {
    const plan = await checkMerge(w.copy, { box: new BoxWorkspace("box1", cutBox({}).run, w.target) }, { protectedOf: () => undefined });
    const box = cutBox({});
    const ws = new BoxWorkspace("box1", box.run, w.target);
    if (one) Object.assign(ws, { swapMany: undefined, unmakeMany: undefined });
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    const step = (s: StagedStep, p: string) => {
      if (s !== at || p !== rel) return;
      reach();
      return new Promise<void>(() => {});
    };
    const backups = backupsPlace({ kind: "session", data: w.data }, "s1", "t2");
    const ended = writeMerge(w.copy, { box: ws }, w.target, plan, { backups, step }).then((got) => {
      throw new Error(`the merge ended before ${rel}'s ${at}: ${JSON.stringify(got)}`);
    });
    await Promise.race([reached, ended]);
    box.stop();
  }

  for (const [what, cut] of [
    ["a host merge's log", (w: CopyWorld) => crash(w, "z.txt", "read")],
    ["a case-only rename's log through a box", (w: CopyWorld) => boxCut(w, "z.txt", "read")],
    ["the log of a box without the batched jobs", (w: CopyWorld) => boxCut(w, "z.txt", "read", true)],
  ] as const) {
    it(`${what}, with no marker, is cleared by name as before and ends undone`, async (t) => {
      const w = copyWorld({ "Readme.md": "hello\n", "a.txt": "a\n", "z.txt": "z\n" });
      if (what.includes("case-only")) {
        if (!w.copy.manifest.ignoresCase) t.skip("this test's folder does not ignore letter case");
        renameSync(path.join(w.work, "Readme.md"), path.join(w.work, "README.md"));
      }
      w.writer("a.txt", "a, changed\n");
      w.writer("z.txt", "z, changed\n");
      const was = state(w.target);
      await cut(w);
      const log = await readLog(w.log);
      expect([log.streamed, rows(w.log).filter((r) => r === "stream" || r.startsWith("answer"))]).toEqual([undefined, []]);
      // Two names or more, the last one's file there, not yet moved.
      const names = log.files.flatMap((f) => (f.staged === undefined ? [] : [f.staged]));
      expect(names.length).toBeGreaterThan(1);
      expect(stagedIn(w.target)).toEqual([names.at(-1)]);
      expect(await recover(w)).toEqual(undone(w));
      expect([state(w.target), rows(w.log).at(-1)]).toEqual([was, "undone"]);
    });
  }

  it("the log of a batched merge of one changed file is recovered by its answer", async () => {
    const w = copyWorld({ "a.txt": "a\n" });
    w.writer("a.txt", "a, changed\n");
    await boxCrash(w, cutBox({ go: 0 }));
    expect(rows(w.log)).toEqual(["merge", "file a.txt", "stream", "staged a.txt", "answer a.txt", "after a.txt"]);
    // Its file, made, then replaced by someone's before the launch: not the bytes its answer names.
    const name = (await readLog(w.log)).files[0]!.staged!;
    writeFileSync(path.join(w.target, name), "someone's\n");
    expect(await recover(w)).toEqual(undone(w));
    expect(temps(w)).toEqual({ [name]: "someone's\n" });
    expect(readFileSync(w.at("a.txt"), "utf8")).toBe("a\n");
    expect(rows(w.log).at(-1)).toBe("undone");
  });

  it("a torn last answer row is read as no answer for that file", async () => {
    const w = abc();
    logged(w, ABC, [MARK, ...ABC.map(named), answered("a.txt", "made", "a, changed\n")], answered("b.txt", "made", "b, changed\n"));
    expect((await readLog(w.log)).files.map((f) => f.answer)).toEqual(["made", undefined, undefined]);
    put(w, "a.txt", "a, changed\n");
    put(w, "b.txt", "b, part\n");
    put(w, "c.txt", "someone's c\n");
    expect(await recover(w)).toEqual(undone(w));
    expect(temps(w)).toEqual({ [temp("c.txt")]: "someone's c\n" });
  });

  // Q7: refused whole by the reader (step 9), with its own words, wherever the bad row is.
  for (const [what, after] of [
    ["a skipped answer", [MARK, ...ABC.map(named), answered("b.txt", "made", "b, changed\n")]],
    ["reversed answers", [MARK, ...ABC.map(named), answered("b.txt", "made", "b, changed\n"), answered("a.txt", "made", "a, changed\n")]],
    ["a name staged twice", [MARK, named("a.txt"), named("a.txt"), named("b.txt"), named("c.txt")]],
    ["a marker after a staged row", [named("a.txt"), MARK, named("b.txt"), named("c.txt")]],
    ["a staged row after an answer row", [MARK, named("a.txt"), named("b.txt"), answered("a.txt", "made", "a, changed\n"), named("c.txt")]],
    ["a last answer that is whole and well-formed but for the wrong name", [MARK, ...ABC.map(named), answered("a.txt", "made", "a, changed\n"), answered("c.txt", "made", "c, changed\n")]],
  ] as const) {
    it(`a log whose answers do not add up is not acted on: recovery says the reader's words and removes nothing in the folder, and the log is left as it was (${what})`, async () => {
      const w = abc();
      logged(w, ABC, [...after]);
      for (const rel of ABC) put(w, rel, `${rel.slice(0, 1)}, changed\n`);
      const before = [state(w.target), readFileSync(w.log, "utf8")];
      expect(await recover(w)).toEqual({ kind: "unread", error: `${w.log} has a line that is not a merge log row` });
      expect([state(w.target), readFileSync(w.log, "utf8")]).toEqual(before);
      expect(stagedIn(w.target).length).toBe(3);
    });
  }

  // A launch's recovery of a streamed log left by an unconfirmed stop: the finish held before b.txt's rename, its client
  // gone and its kill unable to reach the box, so the sandbox is off and the merge ends not undone; then the box gone.
  // a.txt moved, b.txt's and c.txt's files made and at their names; c.txt's then replaced by someone's.
  async function unconfirmed(pid: number) {
    const w = writersWorld({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
    const was = state(w.project);
    const t2 = await w.copyOf("t2", pid);
    for (const n of ["a", "b", "c"]) t2.change(`${n}.txt`, `${n}, changed\n`);
    const plan = await checkMerge(t2, { box: new BoxWorkspace("box1", cutBox({}).run, w.project) }, { protectedOf: () => undefined });
    const box = cutBox({ hold: { job: "finish", call: "rename", nth: 2 }, killFails: true });
    const backups = backupsPlace({ kind: "session", data: w.data }, "s1", "t2");
    const got = await writeMerge(t2, { box: new BoxWorkspace("box1", box.run, w.project) }, w.project, plan, { backups });
    expect(got).toMatchObject({ kind: "notUndone", undoError: expect.stringContaining("The stop could not reach the box") });
    box.stop();
    const log = path.join(t2.folder, "merge-1.jsonl");
    const each = (r: string) => ["a.txt", "b.txt", "c.txt"].map((rel) => `${r} ${rel}`);
    expect(rows(log)).toEqual(["merge", ...each("file"), "stream", ...each("staged"), ...each("answer"), "after a.txt", "after b.txt"]);
    const [, b, c] = (await readLog(log)).files.map((f) => f.staged!);
    writeFileSync(path.join(w.project, c!), "someone's\n");
    expect(readFileSync(w.at("a.txt"), "utf8")).toBe("a, changed\n");
    expect(stagedIn(w.project).sort()).toEqual([b, c].sort());
    // Once acted on: a.txt put back, b.txt's file removed by its hash, someone's file at c.txt's name left.
    const acted = { ...was, [c!]: sha("someone's\n") };
    return { w, log, acted };
  }

  it("a launch leaves a streamed log untouched, saying nothing, while Docker's state is unknown and while a labelled box runs over the folder; once no box is listed, the answers are acted on and the log ends undone", async () => {
    const { w, log, acted } = await unconfirmed(await gonePid());
    const cut = state(w.project);
    const logged = readFileSync(log, "utf8");
    const label = `label=tachikoma.folder=${path.basename(mergeLockFile(w.project, w.data), ".lock")}`;
    const docker =
      (over: "running" | "fails" | "gone"): DockerRun =>
      async (args) => {
        if (args[0] === "version") return ok("linux\n");
        if (args.includes(label)) return over === "fails" ? { code: 1, out: "", err: "Error response from daemon: boom\n" } : ok(over === "running" ? "b0x\n" : "");
        return ok();
      };
    for (const over of ["fails", "running"] as const) {
      expect(await recoverWriters({ data: w.data, run: docker(over) })).toEqual([]);
      expect([state(w.project), readFileSync(log, "utf8")]).toEqual([cut, logged]);
    }
    expect(await recoverWriters({ data: w.data, run: docker("gone") })).toEqual([mergeUndone("t2", w.project)]);
    expect([state(w.project), rows(log).at(-1)]).toEqual([acted, "undone"]);
  });

  it("pins known limit L4: with Docker missing, and with Docker stopped, a launch's recovery goes ahead on the answers", async () => {
    const stopped: DockerRun = async () => ({ code: 1, out: "", err: "Cannot connect to the Docker daemon. Is the docker daemon running?\n" });
    for (const run of [NO_DOCKER, stopped]) {
      const { w, log, acted } = await unconfirmed(await gonePid());
      expect(await recoverWriters({ data: w.data, run })).toEqual([mergeUndone("t2", w.project)]);
      expect([state(w.project), rows(log).at(-1)]).toEqual([acted, "undone"]);
    }
  });

  // Answers.md item 27: c.txt's turn comes first in the walk back (someone's file, left), then b.txt's, whose file cannot
  // be read: the walk stops there, a.txt still moved; W80 names b.txt's temporary file and a.txt with its backup.
  it("a launch says W80, naming a made file it cannot read, keeps the log, and the next launch, the file readable, acts on the answers and ends undone", async () => {
    const { w, log, acted } = await unconfirmed(await gonePid());
    const { files, backups } = await readLog(log);
    const b = files[1]!.staged!;
    hooked();
    spy.state.hook = (call, file) => {
      if (call === "createReadStream" && path.resolve(file) === path.join(w.project, b)) throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: "EACCES" });
    };
    const W80 = mergeNotUndone("t2", w.project, [{ path: b, unread: true }, { path: "a.txt", backup: path.join(backups, "a.txt") }]);
    expect(await recoverWriters({ data: w.data, run: NO_DOCKER })).toEqual([W80]);
    expect([readFileSync(w.at("a.txt"), "utf8"), existsSync(path.join(w.project, b)), (await readLog(log)).ended]).toEqual(["a, changed\n", true, undefined]);
    spy.state.hook = undefined;
    expect(await recoverWriters({ data: w.data, run: NO_DOCKER })).toEqual([mergeUndone("t2", w.project)]);
    expect([state(w.project), rows(log).at(-1)]).toEqual([acted, "undone"]);
  });

  // Codex review P1 (answers.md item 50): the copy is kept as one whose log cannot be read is (release 12d plan, step
  // 10b), never removed with its log and backups, even when its work/ holds no changes or its manifest is not there.
  for (const how of ["no changes", "no manifest"] as const) {
    it(`a launch that says W80 for a made file it cannot read keeps the copy, its log and backups, for the next launch (${how})`, async () => {
      const { w, log, acted } = await unconfirmed(await gonePid());
      const folder = path.dirname(log);
      if (how === "no changes") for (const n of ["a", "b", "c"]) writeFileSync(path.join(folder, "work", `${n}.txt`), `${n}\n`);
      else unlinkSync(path.join(folder, PENDING));
      const { files, backups } = await readLog(log);
      const b = files[1]!.staged!;
      hooked();
      spy.state.hook = (call, file) => {
        if (call === "createReadStream" && path.resolve(file) === path.join(w.project, b)) throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: "EACCES" });
      };
      const W80 = mergeNotUndone("t2", w.project, [{ path: b, unread: true }, { path: "a.txt", backup: path.join(backups, "a.txt") }]);
      expect(await recoverWriters({ data: w.data, run: NO_DOCKER })).toEqual([W80]);
      expect([existsSync(folder), existsSync(log), existsSync(path.join(backups, "a.txt"))]).toEqual([true, true, true]);
      expect((await readLog(log)).ended).toBe(undefined);
      expect(await keptIds(w)).toEqual(how === "no changes" ? ["t2"] : []);
      spy.state.hook = undefined;
      expect(await recoverWriters({ data: w.data, run: NO_DOCKER })).toEqual([mergeUndone("t2", w.project)]);
      expect(state(w.project)).toEqual(acted);
    });
  }

  // Answers.md item 51: so does any undo that fails, here on a missing backup, its log left for the next launch.
  for (const how of ["no changes", "no manifest"] as const) {
    it(`a launch that says W80 for a backup it cannot find keeps the copy and its log for the next launch (${how})`, async () => {
      const w = writersWorld({ "a.txt": "a\n", "z.txt": "z\n" });
      const t2 = await w.copyOf("t2", await gonePid());
      t2.change("a.txt", "a, changed\n");
      t2.change("z.txt", "z, changed\n");
      await mergeInto(w, t2, "t2", { rel: "z.txt", at: "moved" });
      if (how === "no changes") for (const n of ["a", "z"]) t2.change(`${n}.txt`, `${n}\n`);
      else unlinkSync(path.join(t2.folder, PENDING));
      const backup = path.join(w.data, "copies", "s1", "backups", "t2", "1", "a.txt");
      unlinkSync(backup);
      const log = path.join(t2.folder, "merge-1.jsonl");
      expect(await recoverWriters({ data: w.data, run: NO_DOCKER })).toEqual([mergeNotUndone("t2", w.project, [{ path: "a.txt", backup }])]);
      expect([existsSync(t2.folder), existsSync(log)]).toEqual([true, true]);
      expect((await readLog(log)).ended).toBe(undefined);
      expect(await keptIds(w)).toEqual(how === "no changes" ? ["t2"] : []);
    });
  }

  it("a launch does not recover a streamed log whose writer's process is still alive", async () => {
    const { w, log } = await unconfirmed(process.ppid); // a process that is running, not this one
    const before = [state(w.project), readFileSync(log, "utf8")];
    expect(await recoverWriters({ data: w.data, run: NO_DOCKER })).toEqual([]);
    expect([state(w.project), readFileSync(log, "utf8")]).toEqual(before);
  });
});
