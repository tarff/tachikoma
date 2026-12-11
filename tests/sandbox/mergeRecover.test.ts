import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { StagedStep } from "../../src/sandbox/apply.js";
import type { DockerRun } from "../../src/sandbox/docker.js";
import { backupsPlace, checkMerge, recoverMerge, writeMerge } from "../../src/sandbox/merge.js";
import { addRow, readLog } from "../../src/sandbox/mergeLog.js";
import { inMergeLock, mergeLockFile } from "../../src/sandbox/mergeLock.js";
import { ignoresCase } from "../../src/sandbox/mounts.js";
import type { Manifest } from "../../src/sandbox/snapshot.js";
import { tempDir } from "../helpers.js";

// Release 12b plan, step 17 (design, section 2, "After a crash"): a writer's merge cut short at a test hook, as a crash
// would cut it, then recovered as a later launch would recover it. The checks on the executable bit are in
// tests/sandbox/mergeLinux.test.ts; a merge written through a real box and recovered by the host once the box is gone, in
// tests/sandbox/boxWorkspace.test.ts.

// Every path this process hands node:fs while `spy.state.on`, in order, for the test that the host reads nothing in the
// folder before Docker is asked (as tests/sandbox/merge.test.ts watches its check). Each call is the real one.
const spy = vi.hoisted(() => {
  const state = { on: false, paths: [] as string[] };
  const wrap = (fn: (...a: unknown[]) => unknown) => {
    const watched = function (this: unknown, ...args: unknown[]) {
      if (state.on) for (const a of args.slice(0, 2)) if (typeof a === "string") state.paths.push(a);
      return fn.apply(this, args);
    };
    // Its own functions too, realpathSync.native among them.
    for (const [name, own] of Object.entries(fn)) (watched as unknown as Record<string, unknown>)[name] = typeof own === "function" ? wrap(own as (...a: unknown[]) => unknown) : own;
    return watched;
  };
  const watch = (mod: Record<string, unknown>) => {
    const out: Record<string, unknown> = { ...mod };
    for (const [name, fn] of Object.entries(mod)) if (typeof fn === "function" && /^[a-z]/.test(name)) out[name] = wrap(fn as (...a: unknown[]) => unknown);
    return out;
  };
  return { state, watch };
});
vi.mock("node:fs", async (original) => spy.watch(await original()));
vi.mock("node:fs/promises", async (original) => spy.watch(await original()));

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
