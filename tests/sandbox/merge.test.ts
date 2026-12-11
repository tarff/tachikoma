import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, type TestContext, vi } from "vitest";
import { LEFT_OUT } from "../../src/core/writerText.js";
import { onPath } from "../../src/exec/env.js";
import type { StagedStep } from "../../src/sandbox/apply.js";
import { BoxWorkspace } from "../../src/sandbox/boxWorkspace.js";
import { NEVER_APPLIED } from "../../src/sandbox/changes.js";
import { type DockerRun, launch } from "../../src/sandbox/docker.js";
import { checkMerge, type MergePlan, type Target, writeHostFile } from "../../src/sandbox/merge.js";
import { type Fingerprint, fingerprintOf, readLog, startLog } from "../../src/sandbox/mergeLog.js";
import { ignoresCase } from "../../src/sandbox/mounts.js";
import type { Manifest } from "../../src/sandbox/snapshot.js";
import { tempDir } from "../helpers.js";

// Release 12b plan, step 15: every path this process hands node:fs while `spy.state.on`, for the tests that a check
// through a box opens nothing under the target on the host (as tests/sandbox/writerCopy.test.ts watches a copy). Each
// call is the real one.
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

// Release 12b plan, step 12: one file of a merge written into a host folder in logged steps (design, section 2,
// "Writing" and "The log"). Each test stops or looks at the test hook between the steps, and reads the log there.

const none: Fingerprint = { kind: "none" };

// A test's own folder: the target a merge writes into, a writer's folder holding the log and the files to write, and a
// folder outside the target for a link to reach.
async function world(tree: Record<string, string> = {}) {
  const dir = realpathSync.native(tempDir("tachi-merge-"));
  const target = path.join(dir, "target");
  const writer = path.join(dir, "writer");
  const outside = path.join(dir, "elsewhere");
  for (const folder of [target, writer, path.join(writer, "work"), outside]) mkdirSync(folder);
  const at = (rel: string) => path.join(target, ...rel.split("/"));
  for (const [rel, text] of Object.entries(tree)) {
    mkdirSync(path.dirname(at(rel)), { recursive: true });
    writeFileSync(at(rel), text);
  }
  const source = (name: string, text: string) => {
    const file = path.join(writer, "work", name);
    writeFileSync(file, text);
    return file;
  };
  const log = await startLog(writer, 1, { target, backups: path.join(writer, "backups-1") });
  // Staged files left in a folder of the target.
  const stagedIn = (rel: string) => readdirSync(at(rel)).filter((name) => name.endsWith(".tmp"));
  return { target, writer, outside, at, source, log, stagedIn };
}

// A test hook that stops the write at `step`, as a crash would.
const crashAt = (step: StagedStep) => (at: StagedStep) => {
  if (at === step) throw new Error("crash");
};

describe("writing one file into a host folder", () => {
  it("logs each row before its step: the file, its missing folders, the staged name, the staged file read back, the move", async () => {
    const w = await world();
    const src = w.source("c.txt", "new\n");
    const seen: StagedStep[] = [];
    const step = async (at: StagedStep) => {
      seen.push(at);
      const [f] = (await readLog(w.log)).files;
      expect(f).toMatchObject({ path: "a/b/c.txt", before: none, missing: "a" });
      if (at === "announced") {
        expect(f!.stage).toBe("announced");
        expect(existsSync(w.at("a"))).toBe(false);
      } else if (at === "folder") expect(f!.stage).toBe("announced");
      else if (at === "named") {
        // Beside its place, and named before a byte of it is there.
        expect(f).toMatchObject({ stage: "named", staged: expect.stringMatching(/^a\/b\/c\.txt\..+\.tmp$/) });
        expect(existsSync(w.at(f!.staged!))).toBe(false);
      } else if (at === "written") {
        expect(f!.stage).toBe("named");
        expect(readFileSync(w.at(f!.staged!), "utf8")).toBe("new\n");
      } else if (at === "read") {
        expect(f!.stage).toBe("staged");
        expect(f!.after).toEqual(await fingerprintOf(w.at(f!.staged!)));
        expect(f!.after).toMatchObject({ kind: "file" });
        expect(existsSync(w.at("a/b/c.txt"))).toBe(false);
      } else if (at === "moved") {
        expect(readFileSync(w.at("a/b/c.txt"), "utf8")).toBe("new\n");
        expect(existsSync(w.at(f!.staged!))).toBe(false);
      }
    };
    const file = { path: "a/b/c.txt", expected: none, source: { file: src, exec: false } };
    expect(await writeHostFile(w.log, w.target, file, false, step)).toEqual({ path: "a/b/c.txt", result: "applied" });
    expect(seen).toEqual(["announced", "folder", "folder", "named", "written", "read", "moved"]);
    expect((await readLog(w.log)).made).toEqual(["a"]);
  });

  it("replaces a file with the check's fingerprint as its row's before, and deletes one with no staged row", async () => {
    const w = await world({ "x.txt": "old\n", "gone.txt": "bye\n" });
    const expected = await fingerprintOf(w.at("x.txt"));
    const file = { path: "x.txt", expected, source: { file: w.source("x.txt", "new\n"), exec: false } };
    expect(await writeHostFile(w.log, w.target, file, false)).toEqual({ path: "x.txt", result: "applied" });
    expect(readFileSync(w.at("x.txt"), "utf8")).toBe("new\n");
    const seen: StagedStep[] = [];
    const gone = { path: "gone.txt", expected: await fingerprintOf(w.at("gone.txt")) };
    const step = async (at: StagedStep) => {
      seen.push(at);
      if (at === "read") expect(existsSync(w.at("gone.txt"))).toBe(true);
    };
    expect(await writeHostFile(w.log, w.target, gone, false, step)).toEqual({ path: "gone.txt", result: "applied" });
    expect(existsSync(w.at("gone.txt"))).toBe(false);
    expect(seen).toEqual(["announced", "read", "moved"]);
    const log = await readLog(w.log);
    expect(log.files).toEqual([
      { path: "x.txt", before: expected, stage: "moved", staged: expect.stringMatching(/^x\.txt\..+\.tmp$/), after: await fingerprintOf(w.at("x.txt")) },
      { path: "gone.txt", before: gone.expected, stage: "staged", after: none },
    ]);
    expect(log.made).toEqual([]);
    expect(w.stagedIn("")).toEqual([]);
  });

  it("leaves a row naming the topmost missing folder when stopped while the folders are made", async () => {
    const w = await world();
    const file = { path: "a/b/c.txt", expected: none, source: { file: w.source("c.txt", "new\n"), exec: false } };
    await expect(writeHostFile(w.log, w.target, file, false, crashAt("folder"))).rejects.toThrow("crash");
    // Stopped after the first of the two folders was made.
    expect(existsSync(w.at("a"))).toBe(true);
    expect(existsSync(w.at("a/b"))).toBe(false);
    const log = await readLog(w.log);
    expect(log.files).toEqual([{ path: "a/b/c.txt", before: none, missing: "a", stage: "announced" }]);
    expect(log.made).toEqual(["a"]);
  });

  it("leaves the staged file, named by a row, when stopped after staging", async () => {
    const w = await world({ "x.txt": "old\n" });
    const file = { path: "x.txt", expected: await fingerprintOf(w.at("x.txt")), source: { file: w.source("x.txt", "new\n"), exec: false } };
    await expect(writeHostFile(w.log, w.target, file, false, crashAt("written"))).rejects.toThrow("crash");
    const [f] = (await readLog(w.log)).files;
    expect(f!.stage).toBe("named");
    expect(readFileSync(w.at(f!.staged!), "utf8")).toBe("new\n");
    expect(w.stagedIn("")).toEqual([path.basename(f!.staged!)]);
    expect(readFileSync(w.at("x.txt"), "utf8")).toBe("old\n");
  });

  it("stops with nothing moved when the target changed after the check, before the move", async () => {
    const w = await world({ "x.txt": "old\n", "gone.txt": "bye\n" });
    const cases = [
      { path: "x.txt", expected: await fingerprintOf(w.at("x.txt")), source: { file: w.source("x.txt", "new\n"), exec: false } },
      { path: "added.txt", expected: none, source: { file: w.source("added.txt", "new\n"), exec: false } },
      { path: "gone.txt", expected: await fingerprintOf(w.at("gone.txt")) },
    ];
    for (const [i, file] of cases.entries()) {
      // Each its own attempt, as a stop ends a merge.
      const log = await startLog(w.writer, i + 2, { target: w.target, backups: path.join(w.writer, `backups-${i + 2}`) });
      const someone = (at: StagedStep) => {
        if (at === "read") writeFileSync(w.at(file.path), "someone else's\n");
      };
      expect(await writeHostFile(log, w.target, file, false, someone)).toMatchObject({ path: file.path, result: "conflict" });
      expect(readFileSync(w.at(file.path), "utf8")).toBe("someone else's\n");
      expect((await readLog(log)).files.map((f) => f.stage)).toEqual(["staged"]);
    }
    // Each staged file removed, and none moved in.
    expect(w.stagedIn("")).toEqual([]);
  });

  it("stops with nothing moved when the staged file was swapped for other bytes before the move", async () => {
    const w = await world({ "x.txt": "old\n" });
    const file = { path: "x.txt", expected: await fingerprintOf(w.at("x.txt")), source: { file: w.source("x.txt", "new\n"), exec: false } };
    const swap = async (at: StagedStep) => {
      if (at !== "read") return;
      const [f] = (await readLog(w.log)).files;
      writeFileSync(w.at(f!.staged!), "not new\n");
    };
    expect(await writeHostFile(w.log, w.target, file, false, swap)).toMatchObject({ path: "x.txt", result: "conflict" });
    expect(readFileSync(w.at("x.txt"), "utf8")).toBe("old\n");
    expect(w.stagedIn("")).toEqual([]);
  });

  it("refuses a write through a link in the target, and a file with another name, writing nothing", async () => {
    const w = await world({ "two.txt": "two\n" });
    // A junction on Windows needs no special rights; elsewhere it is an ordinary symlink.
    symlinkSync(w.outside, w.at("lib"), "junction");
    linkSync(w.at("two.txt"), w.at("other-name.txt"));
    const through = { path: "lib/x.txt", expected: none, source: { file: w.source("x.txt", "new\n"), exec: false } };
    expect(await writeHostFile(w.log, w.target, through, false)).toMatchObject({ path: "lib/x.txt", result: "refused", why: expect.stringContaining("lib is a link") });
    expect(readdirSync(w.outside)).toEqual([]);
    const named = { path: "two.txt", expected: await fingerprintOf(w.at("two.txt")), source: { file: w.source("two.txt", "new\n"), exec: false } };
    expect(await writeHostFile(w.log, w.target, named, false)).toMatchObject({ path: "two.txt", result: "refused", why: expect.stringContaining("other names") });
    expect(readFileSync(w.at("two.txt"), "utf8")).toBe("two\n");
    // Refused before anything was made, so no row was written either.
    expect((await readLog(w.log)).files).toEqual([]);
    expect(w.stagedIn("")).toEqual([]);
  });

  it("refuses a path that is or passes through .git or .tachikoma, in any spelling where case is ignored, before any row", async () => {
    const w = await world();
    const cases = [
      { rel: ".git", folds: false },
      { rel: ".tachikoma/settings.json", folds: false },
      { rel: ".GIT", folds: true },
      { rel: "sub/.Tachikoma/x.txt", folds: true },
    ];
    for (const { rel, folds } of cases) {
      const file = { path: rel, expected: none, source: { file: w.source("x.txt", "new\n"), exec: false } };
      expect(await writeHostFile(w.log, w.target, file, folds)).toEqual({ path: rel, result: "refused", why: NEVER_APPLIED });
    }
    // Nothing made, and no row written.
    expect(readdirSync(w.target)).toEqual([]);
    expect((await readLog(w.log)).files).toEqual([]);
  });
});

// Release 12b plan, step 15: checking a merge, with nothing written (design, section 2, "Merging back", step 3), into a
// host folder and through the box stand-in over the same kind of folder.

const windows = process.platform === "win32";
const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
// The variables a test sets itself, so the user's own never reach git: as in tests/sandbox/apply.test.ts.
const OWN = /^(path|home|homedrive|homepath|userprofile|xdg_config_home|git_.*)$/i;

// A writer's copy made by hand as the snapshot leaves one (base/, work/ and the manifest, in the writer's folder) of a
// target holding `tree`, as apply's tests make theirs (snapshot() would make the folder private), the manifest's
// executable bits and letter case read as the snapshot reads them; a folder outside the target for links to reach; and
// a home with empty git settings files for every git run. The test then changes work/ as the writer would, and the
// target as the user would.
function copyWorld(tree: Record<string, string | Buffer>) {
  const dir = realpathSync.native(tempDir("tachi-merge-check-"));
  const target = path.join(dir, "target");
  const folder = path.join(dir, "writer");
  const base = path.join(folder, "base");
  const work = path.join(folder, "work");
  const outside = path.join(dir, "elsewhere");
  const home = path.join(dir, "home");
  for (const f of [target, base, work, outside, home]) mkdirSync(f, { recursive: true });
  const put = (file: string, text: string | Buffer) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const manifest: Manifest = { session: "s1", pid: process.pid, root: target, at: new Date().toISOString(), entries: Object.create(null), leftOut: [] };
  for (const [rel, text] of Object.entries(tree)) {
    for (const copy of [target, base, work]) put(path.join(copy, ...rel.split("/")), text);
    const st = lstatSync(path.join(work, ...rel.split("/")));
    manifest.entries[rel] = { type: "file", sha256: sha(text), exec: !windows && (st.mode & 0o100) !== 0, size: st.size, mtimeMs: st.mtimeMs };
    for (let i = rel.indexOf("/"); i !== -1; i = rel.indexOf("/", i + 1)) manifest.entries[rel.slice(0, i)] = { type: "folder" };
  }
  manifest.ignoresCase = ignoresCase(target);
  const system = path.join(dir, "system.cfg");
  const global = path.join(dir, "global.cfg");
  writeFileSync(system, "");
  writeFileSync(global, "");
  const drive = path.parse(home).root.replace(/[\\/]$/, ""); // "C:" on Windows, "" elsewhere
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !OWN.test(name))),
    PATH: process.env.PATH,
    HOME: home,
    HOMEDRIVE: drive,
    HOMEPATH: home.slice(drive.length),
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    GIT_CONFIG_SYSTEM: system,
    GIT_CONFIG_GLOBAL: global,
  };
  const at = (rel: string) => path.join(target, ...rel.split("/"));
  return {
    dir,
    target,
    folder,
    work,
    outside,
    env,
    manifest,
    at,
    // Where the check keeps a file it merged with git, or a text conflict's markers.
    conflicts: (rel: string) => path.join(folder, "conflicts", ...rel.split("/")),
    // As the writer would change its copy, and the user the target.
    writer: (rel: string, text: string | Buffer) => put(path.join(work, ...rel.split("/")), text),
    user: (rel: string, text: string | Buffer) => put(at(rel), text),
  };
}
type CopyWorld = ReturnType<typeof copyWorld>;

// A three-way merge needs a git that runs; a test is skipped, with the reason, where there is none (as apply's tests).
let gitRuns: string | undefined;
function needGit(t: TestContext, w: CopyWorld) {
  if (gitRuns === undefined) {
    const exe = onPath("git", w.env);
    gitRuns = "";
    if (!exe) gitRuns = "no git on PATH";
    else {
      try {
        execFileSync(exe, ["--version"], { cwd: w.dir, env: w.env, stdio: "pipe", windowsHide: true });
      } catch {
        gitRuns = `git on PATH (${exe}) does not run`;
      }
    }
  }
  if (gitRuns) t.skip(gitRuns);
}

// Every entry under a folder, links not followed, each file with its bytes' hash, so a test can tell nothing changed.
function state(folder: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(folder, { withFileTypes: true, recursive: true }).map((d) => {
      const p = path.join(d.parentPath, d.name);
      return [path.relative(folder, p), d.isFile() ? sha(readFileSync(p)) : d.isSymbolicLink() ? "link" : "folder"];
    }),
  );
}

// The host's Node in Docker's place, running the box's helper as tests/sandbox/writerCopy.test.ts's stand-in does: in
// another process, so the spy sees none of its reads, only this process's.
const boxRun: DockerRun = async (args, o = {}) => {
  if (args.includes("{{.State.Running}}")) return { code: 0, out: "true\n", err: "" };
  if (args[0] !== "exec" || args[1] !== "-i") return { code: 0, out: "", err: "" };
  return launch(process.execPath, ["-e", ...args.slice(args.indexOf("_") + 1)], o);
};

// The check, into the host folder or through the box stand-in over it, and every path under the target this process
// handed node:fs meanwhile: through the box, none.
// No file is protected unless a test says so.
async function check(w: CopyWorld, via: "host" | "box", opts: Partial<Parameters<typeof checkMerge>[2]> = {}): Promise<{ plan: MergePlan; under: string[] }> {
  const target: Target = via === "host" ? { host: w.target } : { box: new BoxWorkspace("box1", boxRun, w.target) };
  spy.state.paths = [];
  spy.state.on = true;
  let plan: MergePlan;
  try {
    plan = await checkMerge({ folder: w.folder, manifest: w.manifest }, target, { env: w.env, protectedOf: () => undefined, ...opts });
  } finally {
    spy.state.on = false;
  }
  const under = spy.state.paths.filter((p) => {
    const rel = path.relative(w.target, path.resolve(p));
    return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  });
  if (via === "box") expect(under).toEqual([]);
  return { plan, under };
}

describe.each(["host", "box"] as const)("checking a merge through the %s, with nothing written", (via) => {
  it("plans a clean batch, deletes first, each with the target's fingerprint and the exact file to write", async () => {
    const w = copyWorld({ "a.txt": "a\n", "gone.txt": "bye\n", "keep.txt": "same\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("new/c.txt", "c\n");
    unlinkSync(path.join(w.work, "gone.txt"));
    const was = state(w.target);
    const { plan, under } = await check(w, via);
    expect(plan.write).toMatchObject([
      { path: "gone.txt", how: "deleted", expected: { kind: "file", sha256: sha("bye\n") } },
      { path: "a.txt", how: "changed", expected: { kind: "file", sha256: sha("a\n") }, source: { file: path.join(w.work, "a.txt"), sha256: sha("a, changed\n"), exec: false } },
      { path: "new/c.txt", how: "added", expected: { kind: "none" }, source: { file: path.join(w.work, "new", "c.txt"), sha256: sha("c\n"), exec: false } },
    ]);
    expect(plan.write[0]).not.toHaveProperty("source");
    expect(plan).toMatchObject({ conflicts: [], leftOut: [] });
    expect(state(w.target)).toEqual(was);
    // The spy sees the host's own reads there, so its seeing none through the box means none.
    if (via === "host") expect(under.length).toBeGreaterThan(0);
  });

  it("merges a file changed on both sides with git into conflicts/, the file to write, the stamp holding its hash", async (t) => {
    const w = copyWorld({ "m.txt": "one\ntwo\nthree\nfour\nfive\n" });
    needGit(t, w);
    w.writer("m.txt", "one\ntwo\nthree\nfour\nFIVE\n");
    w.user("m.txt", "ONE\ntwo\nthree\nfour\nfive\n");
    const was = state(w.target);
    const { plan } = await check(w, via);
    const merged = "ONE\ntwo\nthree\nfour\nFIVE\n";
    expect(readFileSync(w.conflicts("m.txt"), "utf8")).toBe(merged);
    expect(plan).toMatchObject({
      conflicts: [],
      write: [{ path: "m.txt", how: "changed", expected: { kind: "file", sha256: sha("ONE\ntwo\nthree\nfour\nfive\n") }, source: { file: w.conflicts("m.txt"), sha256: sha(merged) } }],
    });
    expect(plan.stamp).toContain(sha(merged));
    expect(plan.stamp).not.toContain(sha("one\ntwo\nthree\nfour\nFIVE\n"));
    expect(state(w.target)).toEqual(was);
    // Git's own scratch files are gone.
    expect(readdirSync(path.join(w.folder, "conflicts"))).toEqual(["m.txt"]);
  });

  it("leaves a text conflict's markers in conflicts/, the target's bytes and listing as they were", async (t) => {
    const w = copyWorld({ "m.txt": "one\ntwo\n", "a.txt": "a\n" });
    needGit(t, w);
    w.writer("m.txt", "one\nthe writer's\n");
    w.user("m.txt", "one\nthe user's\n");
    w.writer("a.txt", "a, changed\n");
    const was = state(w.target);
    const { plan } = await check(w, via);
    expect(plan.conflicts).toEqual([{ path: "m.txt", markers: w.conflicts("m.txt") }]);
    const markers = readFileSync(w.conflicts("m.txt"), "utf8");
    for (const part of ["<<<<<<<", "the writer's", "the user's", ">>>>>>>"]) expect(markers).toContain(part);
    // A writer's labels (answers.md, answer 29); copy mode's own apply keeps "the box's copy" (apply.test.ts).
    expect(markers).toContain("<<<<<<< your folder\n");
    expect(markers).toContain(">>>>>>> the writer's copy\n");
    expect(markers).not.toContain("the box's copy");
    expect(plan.write.map((f) => f.path)).toEqual(["a.txt"]);
    // No markers file, nor anything else, in the target.
    expect(state(w.target)).toEqual(was);
  });

  it("counts a binary file changed on both sides, and a delete against a change either way, conflicts with their marks", async () => {
    const w = copyWorld({ "bin.dat": Buffer.from([0, 1, 2, 3]), "d1.txt": "one\n", "d2.txt": "two\n" });
    w.writer("bin.dat", Buffer.from([0, 9, 9]));
    w.user("bin.dat", Buffer.from([0, 8, 8]));
    unlinkSync(path.join(w.work, "d1.txt"));
    w.user("d1.txt", "one, the user's\n");
    w.writer("d2.txt", "two, the writer's\n");
    unlinkSync(w.at("d2.txt"));
    const was = state(w.target);
    const { plan } = await check(w, via);
    expect(plan.conflicts).toEqual([
      { path: "bin.dat", mark: "binary" },
      { path: "d1.txt", mark: "deleted" },
      { path: "d2.txt", mark: "deleted" },
    ]);
    expect(plan.write).toEqual([]);
    expect(state(w.target)).toEqual(was);
  });

  it("with no git on PATH, counts every change made on both sides a conflict, with no markers", async () => {
    const w = copyWorld({ "m.txt": "one\ntwo\n", "a.txt": "a\n" });
    w.writer("m.txt", "one\nTWO\n");
    w.user("m.txt", "ONE\ntwo\n");
    w.writer("a.txt", "a, changed\n");
    const empty = path.join(w.dir, "empty");
    mkdirSync(empty);
    const { plan } = await check(w, via, { env: { ...w.env, PATH: empty } });
    expect(plan.conflicts).toEqual([{ path: "m.txt" }]);
    expect(plan.write.map((f) => f.path)).toEqual(["a.txt"]);
    expect(existsSync(w.conflicts("m.txt"))).toBe(false);
  });

  it("plans a batch's ordinary changes and leaves out an ignored file, a link, a type change and .tachikoma with W67's reasons", async () => {
    const w = copyWorld({ ".gitignore": "*.log\n", "a.txt": "a\n", "t.txt": "t\n", "sub/s.txt": "s\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("b.txt", "b\n");
    w.writer("debug.log", "noise\n");
    w.writer(".tachikoma/notes.txt", "mine\n");
    // A junction on Windows needs no special rights; elsewhere it is an ordinary symlink.
    symlinkSync(path.join(w.work, "sub"), path.join(w.work, "ln"), "junction");
    unlinkSync(path.join(w.work, "t.txt"));
    w.writer("t.txt/inside.txt", "now a folder\n");
    const { plan } = await check(w, via);
    expect(plan.write.map((f) => [f.path, f.how])).toEqual([
      ["a.txt", "changed"],
      ["b.txt", "added"],
    ]);
    expect(plan.leftOut).toEqual([
      { path: ".tachikoma", why: LEFT_OUT.own },
      { path: "debug.log", why: LEFT_OUT.ignored },
      { path: "ln", why: LEFT_OUT.link },
      { path: "t.txt", why: LEFT_OUT.retyped },
    ]);
    expect(plan.conflicts).toEqual([]);
  });

  it("leaves out a path into .git with copy mode's words, the box's look refused as the host's finder refuses it", async () => {
    const w = copyWorld({ "a.txt": "a\n" });
    // A manifest entry no snapshot makes, so the path reaches the target's read: a file under .git, which work/ (whose
    // .git is never listed) no longer holds, so it reads as deleted, and the target still holds it as the copy found it.
    w.user(".git/config", "[core]\n");
    mkdirSync(path.join(w.folder, "base", ".git"));
    writeFileSync(path.join(w.folder, "base", ".git", "config"), "[core]\n");
    const st = lstatSync(w.at(".git/config"));
    w.manifest.entries[".git/config"] = { type: "file", sha256: sha("[core]\n"), exec: !windows && (st.mode & 0o100) !== 0, size: st.size, mtimeMs: st.mtimeMs };
    const was = state(w.target);
    const { plan } = await check(w, via);
    expect(plan.leftOut).toEqual([{ path: ".git/config", why: LEFT_OUT.own }]);
    expect(plan).toMatchObject({ write: [], conflicts: [] });
    expect(state(w.target)).toEqual(was);
  });

  it("marks a protected file with its part, for the decisions", async () => {
    const w = copyWorld({ ".npmrc": "a=1\n", "a.txt": "a\n" });
    w.writer(".npmrc", "a=2\n");
    w.writer("a.txt", "a, changed\n");
    const { plan } = await check(w, via, { protectedOf: (rel) => (rel === ".npmrc" ? ".npmrc" : undefined) });
    expect(plan.write).toMatchObject([{ path: ".npmrc", part: ".npmrc" }, { path: "a.txt" }]);
    expect(plan.write[1]).not.toHaveProperty("part");
  });

  it("counts a target file with a second name a conflict, marked, though its bytes are as the copy found them", async () => {
    const w = copyWorld({ "two.txt": "two\n" });
    w.writer("two.txt", "two, changed\n");
    linkSync(w.at("two.txt"), w.at("other-name.txt"));
    const was = state(w.target);
    const { plan } = await check(w, via);
    expect(plan.conflicts).toEqual([{ path: "two.txt", mark: "otherName" }]);
    expect(plan.write).toEqual([]);
    expect(state(w.target)).toEqual(was);
  });

  it("counts a target path that became a folder, and one reached through a link, conflicts marked as not ordinary files", async () => {
    const w = copyWorld({ "f.txt": "f\n", "lib/x.txt": "x\n" });
    w.writer("f.txt", "f, changed\n");
    w.writer("lib/x.txt", "x, changed\n");
    unlinkSync(w.at("f.txt"));
    mkdirSync(w.at("f.txt"));
    // lib now a link to a folder outside holding the same file.
    writeFileSync(path.join(w.outside, "x.txt"), "x\n");
    unlinkSync(w.at("lib/x.txt"));
    rmdirSync(w.at("lib"));
    symlinkSync(w.outside, w.at("lib"), "junction");
    const { plan } = await check(w, via);
    expect(plan.conflicts).toEqual([
      { path: "f.txt", mark: "notFile" },
      { path: "lib/x.txt", mark: "notFile" },
    ]);
    expect(plan.write).toEqual([]);
    expect(readdirSync(w.outside)).toEqual(["x.txt"]);
    expect(readFileSync(path.join(w.outside, "x.txt"), "utf8")).toBe("x\n");
  });

  it("plans a case-only rename on a folder that ignores case as one pair: the delete first, the add checked as if it were made", async (t) => {
    const w = copyWorld({ "Readme.md": "hello\n" });
    if (!w.manifest.ignoresCase) t.skip("this test's folder does not ignore letter case");
    renameSync(path.join(w.work, "Readme.md"), path.join(w.work, "README.md"));
    const was = state(w.target);
    const { plan } = await check(w, via);
    expect(plan.write).toMatchObject([
      { path: "Readme.md", how: "deleted", expected: { kind: "file", sha256: sha("hello\n") } },
      { path: "README.md", how: "added", expected: { kind: "none" }, pair: "Readme.md", source: { sha256: sha("hello\n") } },
    ]);
    expect(plan.conflicts).toEqual([]);
    expect(state(w.target)).toEqual(was);
  });

  it("gives the same stamp for the same plan, and another when a target file's bytes or a file's protected mark change", async (t) => {
    const w = copyWorld({ "m.txt": "one\ntwo\nthree\nfour\nfive\n", ".npmrc": "a=1\n" });
    needGit(t, w);
    w.writer("m.txt", "one\ntwo\nthree\nfour\nFIVE\n");
    w.writer(".npmrc", "a=2\n");
    w.user("m.txt", "ONE\ntwo\nthree\nfour\nfive\n");
    const first = (await check(w, via)).plan.stamp;
    expect((await check(w, via)).plan.stamp).toBe(first);
    expect((await check(w, via, { protectedOf: (rel) => (rel === ".npmrc" ? ".npmrc" : undefined) })).plan.stamp).not.toBe(first);
    // The target now holds the writer's change too: git's result is the same bytes, and only the target differs.
    const merged = sha("ONE\ntwo\nthree\nfour\nFIVE\n");
    w.user("m.txt", "ONE\ntwo\nthree\nfour\nFIVE\n");
    const after = (await check(w, via)).plan;
    expect(after.conflicts).toEqual([]);
    expect(after.write.find((f) => f.path === "m.txt")?.source?.sha256).toBe(merged);
    expect(JSON.parse(first)).toContainEqual(expect.objectContaining({ path: "m.txt", sha256: merged }));
    expect(after.stamp).not.toBe(first);
  });
});
