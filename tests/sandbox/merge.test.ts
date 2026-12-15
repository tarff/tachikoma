import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, type TestContext, vi } from "vitest";
import { LEFT_OUT } from "../../src/core/writerText.js";
import { onPath } from "../../src/exec/env.js";
import { type GitRun, gitRun, type StagedStep } from "../../src/sandbox/apply.js";
import { BoxWorkspace, LOADER, RAW } from "../../src/sandbox/boxWorkspace.js";
import { NEVER_APPLIED } from "../../src/sandbox/changes.js";
import { type DockerRun, launch } from "../../src/sandbox/docker.js";
import { backupsPlace, checkMerge, type MergePlan, type Target, writeHostFile, writeMerge, type Written } from "../../src/sandbox/merge.js";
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

  it("refuses a path that is or passes through .git or .tachikoma, and .GIT or sub/.Tachikoma where case is ignored, before any row", async () => {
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
  // A data folder of the test's own, for a merge's backups beside a copy (step 16).
  const data = path.join(dir, "data");
  for (const f of [target, base, work, outside, home, data]) mkdirSync(f, { recursive: true });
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
    data,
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

  // Release 12b plan, step 21's review: a check its merge's stop cancels writes nothing more into the writer's
  // conflicts/, as its copy may be kept by then, and removes its own scratch. Stopped here as git's merge ends.
  it("writes nothing into conflicts/ when stopped during a three-way merge, its scratch removed", async (t) => {
    const w = copyWorld({ "m.txt": "one\ntwo\nthree\nfour\nfive\n" });
    needGit(t, w);
    w.writer("m.txt", "one\ntwo\nthree\nfour\nFIVE\n");
    w.user("m.txt", "ONE\ntwo\nthree\nfour\nfive\n");
    // What an earlier check kept there, which a whole check would clear as stale.
    mkdirSync(path.join(w.folder, "conflicts"));
    writeFileSync(w.conflicts("old.txt"), "earlier\n");
    const was = state(path.join(w.folder, "conflicts"));
    const stop = new AbortController();
    const real = gitRun({ env: w.env })!;
    const git: GitRun = async (args, cwd) => {
      const ran = await real(args, cwd);
      stop.abort();
      return ran;
    };
    await expect(check(w, via, { git, signal: stop.signal })).rejects.toThrow();
    expect(state(path.join(w.folder, "conflicts"))).toEqual(was);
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

  // Release 12b plan, step 16 (carry-forward from step 15's review): a check removes, by name, what an earlier check of
  // the copy left in conflicts/ and this one did not make again, so W69 never points at a stale file.
  it("removes what an earlier check left in conflicts/ and this one did not make again", async (t) => {
    const w = copyWorld({ "m.txt": "one\ntwo\n", "k.txt": "one\ntwo\nthree\nfour\nfive\n" });
    needGit(t, w);
    w.writer("m.txt", "one\nthe writer's\n");
    w.user("m.txt", "one\nthe user's\n");
    w.writer("k.txt", "one\ntwo\nthree\nfour\nFIVE\n");
    w.user("k.txt", "ONE\ntwo\nthree\nfour\nfive\n");
    const first = (await check(w, via)).plan;
    expect(first.conflicts).toEqual([{ path: "m.txt", markers: w.conflicts("m.txt") }]);
    expect(existsSync(w.conflicts("k.txt"))).toBe(true);
    // The user puts m.txt back as the copy found it: no longer merged with git, so its markers file is stale.
    w.user("m.txt", "one\ntwo\n");
    const then = (await check(w, via)).plan;
    expect(then.conflicts).toEqual([]);
    expect(readdirSync(path.join(w.folder, "conflicts"))).toEqual(["k.txt"]);
  });
});

// The fast-merge plan, step 3: a check through the box asks the box's batched look once, before its loop, for every
// ordinary changed path holding no left-out name, and uses a path's answer only where it would have looked at that
// path on its own.
describe("checking a merge through the box, in one look", () => {
  type Asked = { op: string; paths?: string[] };
  // The box stand-in, told each helper request (its op, and a batched look's paths) before it runs; `answers`, when
  // given, changes a batched look's answers.
  const told =
    (asked: Asked[], answers?: (paths: string[], ok: Record<string, unknown>[]) => Record<string, unknown>[]): DockerRun =>
    async (args, o = {}) => {
      if (args[0] !== "exec" || args[1] !== "-i" || args.at(-1) !== LOADER) return boxRun(args, o);
      const { op, paths } = (JSON.parse(o.input!.toString("utf8")) as { request: Asked }).request;
      asked.push({ op, ...(paths ? { paths } : {}) });
      const got = await boxRun(args, o);
      if (got === "missing" || !answers || op !== "lookMany") return got;
      return { ...got, out: JSON.stringify({ ok: answers(paths!, (JSON.parse(got.out) as { ok: Record<string, unknown>[] }).ok) }) };
    };
  const checkThrough = (w: CopyWorld, ws: BoxWorkspace, signal?: AbortSignal) =>
    checkMerge({ folder: w.folder, manifest: w.manifest }, { box: ws }, { env: w.env, protectedOf: () => undefined, ...(signal && { signal }) });
  // An answer for `at` changed into the error a look failed with.
  const DENIED = "EACCES: permission denied, open";
  const deniedAt = (at: string) => (paths: string[], ok: Record<string, unknown>[]) =>
    ok.map((a, i) => (paths[i] === at ? { position: i, kind: "error", error: `${DENIED} '${at}'`, code: "EACCES" } : a));

  it("asks the box once for a small batch and once for a larger one, with no look at a single file", async () => {
    const small = copyWorld({ "a.txt": "a\n" });
    small.writer("a.txt", "a, changed\n");
    const tree = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`f${i}.txt`, `${i}\n`]));
    const large = copyWorld(tree);
    for (let i = 0; i < 5; i++) large.writer(`f${i}.txt`, `${i}, changed\n`);
    for (let i = 5; i < 10; i++) unlinkSync(path.join(large.work, `f${i}.txt`));
    for (let i = 0; i < 5; i++) large.writer(`new/n${i}.txt`, `n${i}\n`);
    for (const [w, count] of [[small, 1], [large, 15]] as const) {
      const asked: Asked[] = [];
      const plan = await checkThrough(w, new BoxWorkspace("box1", told(asked), w.target));
      expect(plan.write).toHaveLength(count);
      expect(asked.map((a) => a.op)).toEqual(["lookMany"]);
      expect(asked[0]!.paths).toHaveLength(count);
    }
  });

  it("leaves a path into .git out of the batched look's request", async () => {
    const w = copyWorld({ "a.txt": "a\n" });
    w.writer("a.txt", "a, changed\n");
    // As "leaves out a path into .git with copy mode's words" above makes one reach the check.
    w.user(".git/config", "[core]\n");
    mkdirSync(path.join(w.folder, "base", ".git"));
    writeFileSync(path.join(w.folder, "base", ".git", "config"), "[core]\n");
    const st = lstatSync(w.at(".git/config"));
    w.manifest.entries[".git/config"] = { type: "file", sha256: sha("[core]\n"), exec: !windows && (st.mode & 0o100) !== 0, size: st.size, mtimeMs: st.mtimeMs };
    const asked: Asked[] = [];
    const plan = await checkThrough(w, new BoxWorkspace("box1", told(asked), w.target));
    expect(plan.leftOut).toEqual([{ path: ".git/config", why: LEFT_OUT.own }]);
    expect(plan.write.map((f) => f.path)).toEqual(["a.txt"]);
    expect(asked).toEqual([{ op: "lookMany", paths: [w.at("a.txt")] }]);
  });

  it("fails the check with the error a batched look gave for an ordinary path", async () => {
    const w = copyWorld({ "a.txt": "a\n", "b.txt": "b\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("b.txt", "b, changed\n");
    const asked: Asked[] = [];
    await expect(checkThrough(w, new BoxWorkspace("box1", told(asked, deniedAt(w.at("b.txt"))), w.target))).rejects.toThrow(`${DENIED} '${w.at("b.txt")}'`);
    expect(asked.map((a) => a.op)).toEqual(["lookMany"]);
  });

  it("ignores an error answer for a case-only rename's add, and uses the add's own answer when no pair forms", async (t) => {
    const w = copyWorld({ "Readme.md": "hello\n" });
    if (!w.manifest.ignoresCase) t.skip("this test's folder does not ignore letter case");
    renameSync(path.join(w.work, "Readme.md"), path.join(w.work, "README.md"));
    const asked: Asked[] = [];
    const plan = await checkThrough(w, new BoxWorkspace("box1", told(asked, deniedAt(w.at("README.md"))), w.target));
    // The add was asked, and its error answer never read: the plan is the pair's.
    expect(asked).toEqual([{ op: "lookMany", paths: [w.at("Readme.md"), w.at("README.md")] }]);
    expect(plan.write).toMatchObject([
      { path: "Readme.md", how: "deleted", expected: { kind: "file", sha256: sha("hello\n") } },
      { path: "README.md", how: "added", expected: { kind: "none" }, pair: "Readme.md", source: { sha256: sha("hello\n") } },
    ]);
    expect(plan.conflicts).toEqual([]);
    // The user changes Readme.md, so its delete is a conflict and no pair forms: the add is looked at, its answer used.
    w.user("Readme.md", "hello, the user's\n");
    await expect(checkThrough(w, new BoxWorkspace("box1", told([], deniedAt(w.at("README.md"))), w.target))).rejects.toThrow(`${DENIED} '${w.at("README.md")}'`);
  });

  // The stand-in answers a kill without killing anything (boxRun), so this runner holds the batched look open and ends
  // it, as a killed docker client ends, only once the kill for that call's own process group is sent.
  it("stops a check at its batched look: the kill for that call's own group is sent, and nothing is kept in conflicts/", async () => {
    const w = copyWorld({ "a.txt": "a\n" });
    w.writer("a.txt", "a, changed\n");
    const stop = new AbortController();
    const kills: string[] = [];
    let group = "";
    let sent!: () => void;
    const killed = new Promise<void>((resolve) => (sent = resolve));
    const run: DockerRun = async (args, o = {}) => {
      const kill = args[0] === "exec" && args[1] !== "-i" ? /^touch (\/tmp\/tachikoma-[0-9a-f-]+)\.stop;/.exec(args.at(-1)!) : null;
      if (kill) {
        kills.push(kill[1]!);
        if (kill[1] === group) sent();
        return boxRun(args, o);
      }
      if (args.at(-1) !== LOADER || (JSON.parse(o.input!.toString("utf8")) as { request: Asked }).request.op !== "lookMany") return boxRun(args, o);
      group = /> (\/tmp\/tachikoma-[0-9a-f-]+);/.exec(args[5]!)![1]!;
      stop.abort();
      // A call not given the stop runs as asked.
      if (!o.signal?.aborted) return boxRun(args, o);
      await killed;
      throw new Error("the docker client was killed");
    };
    await expect(checkThrough(w, new BoxWorkspace("box1", run, w.target), stop.signal)).rejects.toThrow(/^Cancelled$/);
    expect(group).not.toBe("");
    expect(kills).toEqual([group]);
    expect(existsSync(path.join(w.folder, "conflicts"))).toBe(false);
  });

  it("gives the same plan and stamp, file by file, through a workspace without the batched look", async () => {
    const w = copyWorld({ "a.txt": "a\n", "gone.txt": "bye\n", "two.txt": "two\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("new/c.txt", "c\n");
    w.writer("two.txt", "two, changed\n");
    unlinkSync(path.join(w.work, "gone.txt"));
    linkSync(w.at("two.txt"), w.at("other-name.txt"));
    const batched: Asked[] = [];
    const single: Asked[] = [];
    const plain = new BoxWorkspace("box1", told(single), w.target);
    Object.defineProperty(plain, "lookMany", { value: undefined });
    const one = await checkThrough(w, new BoxWorkspace("box1", told(batched), w.target));
    const each = await checkThrough(w, plain);
    expect(batched.map((a) => a.op)).toEqual(["lookMany"]);
    expect(single.map((a) => a.op)).toEqual(["look", "look", "look", "look"]);
    expect(each).toEqual(one);
    expect(one.conflicts).toEqual([{ path: "two.txt", mark: "otherName" }]);
  });
});

// Release 12b plan, step 16: a merge checked and then written (design, section 2, "Writing", "The log" and "Undoing"),
// into the host folder or through the box stand-in over it. Backups go where A4 says for a session copy, in the test's
// own data folder, unless a test says otherwise. `step` is the test's hook, given each file's step and path.
type MergeStep = (at: StagedStep, rel: string) => void | Promise<void>;
async function write(
  w: CopyWorld,
  via: "host" | "box",
  opts: { step?: MergeStep; backups?: { root: string; rel: string }; run?: DockerRun; copy?: { folder: string; manifest: Manifest }; id?: string } = {},
): Promise<{ plan: MergePlan; got: Written }> {
  const target: Target = via === "host" ? { host: w.target } : { box: new BoxWorkspace("box1", opts.run ?? boxRun, w.target) };
  const copy = opts.copy ?? { folder: w.folder, manifest: w.manifest };
  const plan = await checkMerge(copy, target, { env: w.env, protectedOf: () => undefined });
  const backups = opts.backups ?? backupsPlace({ kind: "session", data: w.data }, "s1", opts.id ?? "t2");
  return { plan, got: await writeMerge(copy, target, w.target, plan, { backups, ...(opts.step && { step: opts.step }) }) };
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

// A test's hook that stops the merge, as a failing write would, at `rel`'s `at`, after doing `first`.
const failAt =
  (rel: string, at: StagedStep, first?: () => void): MergeStep =>
  (step, path) => {
    if (step !== at || path !== rel) return;
    first?.();
    throw new Error("the disk is full");
  };

// Where a merge's backup of `rel` is, for attempt `n` of writer `id`, beside a session copy in the test's data folder.
const backupOf = (w: CopyWorld, rel: string, n = 1, id = "t2") => path.join(w.data, "copies", "s1", "backups", id, String(n), ...rel.split("/"));

// What a target holds, but for Tachikoma's own .tachikoma folder, so a test can tell it is as it was.
const own = (folder: string) => Object.fromEntries(Object.entries(state(folder)).filter(([p]) => p !== ".tachikoma" && !p.startsWith(`.tachikoma${path.sep}`)));

// The merge's log, as a done or an undone write gives it.
function logOf(got: Written): string {
  if (!("log" in got)) throw new Error(`no log: ${JSON.stringify(got)}`);
  return got.log;
}

describe.each(["host", "box"] as const)("writing a merge through the %s", (via) => {
  it("writes a clean merge in one go, deletes first, each replaced or deleted file backed up, the log's rows in order and the done row", async () => {
    const w = copyWorld({ "a.txt": "a\n", "gone.txt": "bye\n", "keep.txt": "same\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("new/c.txt", "c\n");
    unlinkSync(path.join(w.work, "gone.txt"));
    const { got } = await write(w, via);
    expect(got).toMatchObject({ kind: "done" });
    expect(rows(logOf(got))).toEqual([
      "merge",
      "file gone.txt",
      "after gone.txt",
      "file a.txt",
      "staged a.txt",
      "after a.txt",
      "file new/c.txt",
      "staged new/c.txt",
      "after new/c.txt",
      "done",
    ]);
    expect([readFileSync(w.at("a.txt"), "utf8"), readFileSync(w.at("new/c.txt"), "utf8"), existsSync(w.at("gone.txt"))]).toEqual(["a, changed\n", "c\n", false]);
    expect([readFileSync(backupOf(w, "a.txt"), "utf8"), readFileSync(backupOf(w, "gone.txt"), "utf8"), existsSync(backupOf(w, "new/c.txt"))]).toEqual(["a\n", "bye\n", false]);
    const log = await readLog(logOf(got));
    expect(log).toMatchObject({ target: w.target, backups: path.dirname(backupOf(w, "a.txt")), made: ["new"], ended: "done" });
    expect(log.files.map((f) => f.stage)).toEqual(["moved", "moved", "moved"]);
    // No staged file is left anywhere in the target.
    expect(Object.keys(state(w.target)).filter((p) => p.endsWith(".tmp"))).toEqual([]);
  });

  it("writes a case-only rename's delete before its add, and its undo puts the original spelling back", async (t) => {
    const w = copyWorld({ "Readme.md": "hello\n", "z.txt": "z\n" });
    if (!w.manifest.ignoresCase) t.skip("this test's folder does not ignore letter case");
    renameSync(path.join(w.work, "Readme.md"), path.join(w.work, "README.md"));
    w.writer("z.txt", "z, changed\n");
    const { got } = await write(w, via, { step: failAt("z.txt", "announced") });
    expect(got).toMatchObject({ kind: "undone", error: "the disk is full", changed: [] });
    expect(rows(logOf(got)).slice(0, 7)).toEqual(["merge", "file Readme.md", "after Readme.md", "file README.md", "staged README.md", "after README.md", "file z.txt"]);
    expect(rows(logOf(got)).at(-1)).toBe("undone");
    expect(readdirSync(w.target).filter((name) => name !== ".tachikoma")).toEqual(["Readme.md", "z.txt"]);
    expect(readFileSync(w.at("Readme.md"), "utf8")).toBe("hello\n");
  });

  it("undoes a failed merge: a file added in folders it made and a file replaced, the target as before, the folders gone", async () => {
    const w = copyWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("new/deep/c.txt", "c\n");
    w.writer("z.txt", "z, changed\n");
    const was = state(w.target);
    const { got } = await write(w, via, { step: failAt("z.txt", "read") });
    expect(got).toMatchObject({ kind: "undone", error: "the disk is full", changed: [] });
    // The staged file of z.txt and every folder the merge made are gone too.
    expect(state(w.target)).toEqual(was);
    const log = await readLog(logOf(got));
    expect(log.ended).toBe("undone");
    expect(log.undo.map((u) => u.path)).toEqual(expect.arrayContaining(["new/deep/c.txt", "a.txt"]));
  });

  it("leaves alone, and reports, a file someone changed after its write and before the undo", async () => {
    const w = copyWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("z.txt", "z, changed\n");
    const someone = () => writeFileSync(w.at("a.txt"), "someone's\n");
    const { got } = await write(w, via, { step: failAt("z.txt", "announced", someone) });
    expect(got).toMatchObject({ kind: "undone", changed: ["a.txt"] });
    expect([readFileSync(w.at("a.txt"), "utf8"), readFileSync(w.at("z.txt"), "utf8")]).toEqual(["someone's\n", "z\n"]);
  });

  it("stops an undo at a step that fails, reporting the file with its backup's path, the log left without its undone row", async () => {
    const w = copyWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("z.txt", "z, changed\n");
    const { got } = await write(w, via, { step: failAt("z.txt", "announced", () => unlinkSync(backupOf(w, "a.txt"))) });
    expect(got).toMatchObject({ kind: "notUndone", error: "the disk is full", notPut: [{ path: "a.txt", backup: backupOf(w, "a.txt") }] });
    expect(readFileSync(w.at("a.txt"), "utf8")).toBe("a, changed\n");
    expect((await readLog(logOf(got))).ended).toBeUndefined();
  });

  it("merges a file a first writer already merged from a second writer too, each with its own backup", async (t) => {
    const w = copyWorld({ "m.txt": "one\ntwo\nthree\nfour\nfive\n" });
    needGit(t, w);
    // A second writer's copy, taken when the first's was.
    const second = { folder: path.join(w.dir, "writer3"), manifest: w.manifest };
    cpSync(path.join(w.folder, "base"), path.join(second.folder, "base"), { recursive: true });
    cpSync(path.join(w.folder, "base"), path.join(second.folder, "work"), { recursive: true });
    w.writer("m.txt", "ONE\ntwo\nthree\nfour\nfive\n");
    writeFileSync(path.join(second.folder, "work", "m.txt"), "one\ntwo\nthree\nfour\nFIVE\n");
    expect((await write(w, via)).got).toMatchObject({ kind: "done" });
    expect((await write(w, via, { copy: second, id: "t3" })).got).toMatchObject({ kind: "done" });
    expect(readFileSync(w.at("m.txt"), "utf8")).toBe("ONE\ntwo\nthree\nfour\nFIVE\n");
    expect(readFileSync(backupOf(w, "m.txt"), "utf8")).toBe("one\ntwo\nthree\nfour\nfive\n");
    expect(readFileSync(backupOf(w, "m.txt", 1, "t3"), "utf8")).toBe("ONE\ntwo\nthree\nfour\nfive\n");
  });

  it("merges a copy again after an undone try, with a new log and a new backups folder, nothing of the first read", async () => {
    const w = copyWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("z.txt", "z, changed\n");
    const first = (await write(w, via, { step: failAt("z.txt", "announced") })).got;
    expect(first).toMatchObject({ kind: "undone" });
    const again = (await write(w, via)).got;
    expect(again).toMatchObject({ kind: "done" });
    expect(readdirSync(w.folder).filter((name) => name.startsWith("merge-")).sort()).toEqual(["merge-1.jsonl", "merge-2.jsonl"]);
    expect([(await readLog(logOf(first))).ended, (await readLog(logOf(again))).ended]).toEqual(["undone", "done"]);
    expect((await readLog(logOf(again))).backups).toBe(path.dirname(backupOf(w, "a.txt", 2)));
    expect(rows(logOf(again)).filter((r) => r.startsWith("undo"))).toEqual([]);
    expect([readFileSync(backupOf(w, "a.txt", 1), "utf8"), readFileSync(backupOf(w, "a.txt", 2), "utf8"), readFileSync(backupOf(w, "z.txt", 2), "utf8")]).toEqual(["a\n", "a\n", "z\n"]);
    expect([readFileSync(w.at("a.txt"), "utf8"), readFileSync(w.at("z.txt"), "utf8")]).toEqual(["a, changed\n", "z, changed\n"]);
  });

  it("stops and undoes the write when the target changed between the check and a file's move", async () => {
    const w = copyWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("z.txt", "z, changed\n");
    const { got } = await write(w, via, { step: (at, rel) => void (at === "read" && rel === "z.txt" && writeFileSync(w.at("z.txt"), "someone's\n")) });
    expect(got).toMatchObject({ kind: "undone", changed: ["z.txt"] });
    expect([readFileSync(w.at("a.txt"), "utf8"), readFileSync(w.at("z.txt"), "utf8")]).toEqual(["a\n", "someone's\n"]);
  });

  // Step 16's review: the undo finds each backup as the write found its place, so a backups folder made a link after the
  // write is never read through.
  it("puts nothing back from a backups folder made a link after the write, naming the file and its backup (skipped where links cannot be made)", async (t) => {
    const w = copyWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("z.txt", "z, changed\n");
    const attempt = path.dirname(backupOf(w, "a.txt"));
    const moved = path.join(w.dir, "moved-backups");
    let linked = "";
    // The attempt's backups folder moved away, and a junction to it put in its place.
    const swap = () => {
      renameSync(attempt, moved);
      try {
        symlinkSync(moved, attempt, "junction");
      } catch (err) {
        linked = (err as Error).message;
      }
    };
    const { got } = await write(w, via, { step: failAt("z.txt", "announced", swap) });
    if (linked) t.skip(`this PC cannot make a link: ${linked}`);
    expect(got).toMatchObject({ kind: "notUndone", undoError: expect.stringContaining("is a link"), notPut: [{ path: "a.txt", backup: backupOf(w, "a.txt") }] });
    expect(readFileSync(w.at("a.txt"), "utf8")).toBe("a, changed\n");
    expect((await readLog(logOf(got))).ended).toBeUndefined();
  });

  it("stops and undoes the write when a target file is given a second name between the check and its move", async () => {
    const w = copyWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("z.txt", "z, changed\n");
    const { got } = await write(w, via, { step: (at, rel) => void (at === "read" && rel === "z.txt" && linkSync(w.at("z.txt"), w.at("z-too.txt"))) });
    expect(got).toMatchObject({ kind: "undone", changed: [] });
    expect([readFileSync(w.at("a.txt"), "utf8"), readFileSync(w.at("z.txt"), "utf8")]).toEqual(["a\n", "z\n"]);
  });
});

describe("writing a merge", () => {
  // Step 16's review: a backups' root that cannot be read is a refusal with its error, as a refused place is, not a throw.
  it("refuses, with nothing written, a merge whose backups' root folder is not there", async () => {
    const w = copyWorld({ "a.txt": "a\n" });
    w.writer("a.txt", "a, changed\n");
    const was = state(w.target);
    const { got } = await write(w, "host", { backups: { root: path.join(w.dir, "no-such-folder"), rel: "copies/s1/backups/t2" } });
    expect(got).toMatchObject({ kind: "refused", why: expect.stringContaining("no-such-folder") });
    expect(state(w.target)).toEqual(was);
    expect(readdirSync(w.folder).filter((name) => name.startsWith("merge-"))).toEqual([]);
  });

  it("never writes a plan that holds a conflict, nor starts a log for it", async () => {
    const w = copyWorld({ "two.txt": "two\n" });
    w.writer("two.txt", "two, changed\n");
    linkSync(w.at("two.txt"), w.at("other-name.txt"));
    const { plan, got } = await write(w, "host");
    expect(plan.conflicts).toEqual([{ path: "two.txt", mark: "otherName" }]);
    expect(got).toMatchObject({ kind: "refused" });
    expect(readdirSync(w.folder).filter((name) => name.startsWith("merge-"))).toEqual([]);
  });

  it("puts backups where A4 says for the real project, a session's copy and a parent writer's copy, nothing in the target but the merged files", async () => {
    const data = path.join("D", "data");
    expect(backupsPlace({ kind: "project", project: path.join("D", "project") }, "s1", "t2")).toEqual({ root: path.join("D", "project"), rel: ".tachikoma/backups/s1/t2" });
    expect(backupsPlace({ kind: "session", data }, "s1", "t2")).toEqual({ root: data, rel: "copies/s1/backups/t2" });
    expect(backupsPlace({ kind: "writer", data, parent: "t1" }, "s1", "t3")).toEqual({ root: data, rel: "writers/s1/t1/backups/t3" });
    for (const into of ["project", "session", "writer"] as const) {
      const w = copyWorld({ "a.txt": "a\n", "b.txt": "b\n" });
      w.writer("a.txt", "a, changed\n");
      const where = into === "project" ? { kind: into, project: w.target } : into === "session" ? { kind: into, data: w.data } : { kind: into, data: w.data, parent: "t1" };
      const backups = backupsPlace(where, "s1", "t2");
      const was = state(w.target);
      expect((await write(w, "host", { backups })).got).toMatchObject({ kind: "done" });
      expect(readFileSync(path.join(backups.root, ...backups.rel.split("/"), "1", "a.txt"), "utf8")).toBe("a\n");
      if (into === "project") continue;
      // A copy's target, as its work/ would be: only the merged file changed, nothing added beside it.
      expect(Object.keys(state(w.target))).toEqual(Object.keys(was));
      expect(state(w.target)["b.txt"]).toBe(was["b.txt"]);
    }
  });

  // Each made with a junction, which needs no special rights on Windows and is an ordinary symlink elsewhere.
  for (const linked of [".tachikoma/backups", ".tachikoma"] as const) {
    it(`stops the merge before its first row, nothing written, when ${linked} is a link to another folder (skipped where links cannot be made)`, async (t) => {
      const w = copyWorld({ "a.txt": "a\n" });
      w.writer("a.txt", "a, changed\n");
      if (linked === ".tachikoma/backups") mkdirSync(w.at(".tachikoma"));
      try {
        symlinkSync(w.outside, w.at(linked), "junction");
      } catch (err) {
        t.skip(`this PC cannot make a link: ${(err as Error).message}`);
      }
      const was = state(w.target);
      const { got } = await write(w, "host", { backups: backupsPlace({ kind: "project", project: w.target }, "s1", "t2") });
      expect(got).toMatchObject({ kind: "refused", why: expect.stringContaining("is a link") });
      expect(readdirSync(w.outside)).toEqual([]);
      expect(readdirSync(w.folder).filter((name) => name.startsWith("merge-"))).toEqual([]);
      expect(state(w.target)).toEqual(was);
    });
  }

  // The design's "a swap whose answer was lost": the second request ran, or did not, and its answer never came.
  for (const ran of [true, false]) {
    it(`settles a box swap whose answer was lost ${ran ? "after" : "before"} the rename by looking at the target again`, async () => {
      const w = copyWorld({ "a.txt": "a\n", "z.txt": "z\n" });
      w.writer("a.txt", "a, changed\n");
      w.writer("z.txt", "z, changed\n");
      let lost = false;
      const run: DockerRun = async (args, o = {}) => {
        let op: string | undefined;
        try {
          op = o.input ? (JSON.parse(o.input.toString("utf8")) as { request: { op: string } }).request.op : undefined;
        } catch {}
        if (op !== "swapEnd" || lost) return boxRun(args, o);
        lost = true;
        if (ran) await boxRun(args, o);
        return { code: 1, out: "", err: "Error response from daemon: container box1 is not running" };
      };
      const was = state(w.target);
      const { got } = await write(w, "box", { run });
      expect(lost).toBe(true);
      if (ran) {
        expect(got).toMatchObject({ kind: "done" });
        expect([readFileSync(w.at("a.txt"), "utf8"), readFileSync(w.at("z.txt"), "utf8")]).toEqual(["a, changed\n", "z, changed\n"]);
        expect((await readLog(logOf(got))).ended).toBe("done");
      } else {
        expect(got).toMatchObject({ kind: "undone", changed: [] });
        // The staged file never moved in is gone.
        expect(state(w.target)).toEqual(was);
        expect((await readLog(logOf(got))).ended).toBe("undone");
      }
    });
  }

  // The fast-merge plan, step 2b (its section 3.2's table): a temporary name is removed, by the swap's own clean-up and
  // by the undo, only by what this process knows of it: never when no byte was sent or the name was found taken; by
  // the new file's identity once the raw program's answer gave it, a skip's among them; by its exact name otherwise.
  describe("removing a box merge's temporary files, by what is known of each", () => {
    const NOT_RUNNING = "Error response from daemon: container box1 is not running";
    // What the stand-in does with a call: "fail", answer an error and never run it; else run it, then `after`, then
    // change its output with `out`, or lose its answer when `lose` says so.
    type Meddle = void | "fail" | { after?: () => void; lose?: true; out?: (out: string) => string };
    // The box stand-in, told each call into the box before it runs: a helper request, or a raw run's arguments.
    const meddled =
      (at: (call: { request?: Record<string, unknown>; raw?: string[] }) => Meddle): DockerRun =>
      async (args, o = {}) => {
        if (args[0] !== "exec" || args[1] !== "-i") return boxRun(args, o);
        const rest = args.slice(args.indexOf("_") + 1);
        const call = rest[0] === RAW ? { raw: rest.slice(1) } : rest[0] === LOADER ? { request: (JSON.parse(o.input!.toString("utf8")) as { request: Record<string, unknown> }).request } : {};
        const what = at(call);
        if (what === "fail") return { code: 1, out: "", err: NOT_RUNNING };
        const got = await boxRun(args, o);
        if (got === "missing") return got;
        what?.after?.();
        if (what?.lose) return { ...got, code: 1, out: "", err: NOT_RUNNING };
        return what?.out ? { ...got, out: what.out(got.out) } : got;
      };
    // z.txt's temporary file, by its name; the merge's log rows so far; and what a target holds but `extra`.
    const isZ = (file: unknown) => typeof file === "string" && path.basename(file).startsWith("z.txt.");
    const logRows = (w: CopyWorld) => rows(path.join(w.folder, "merge-1.jsonl"));
    const without = (folder: string, extra: string) => Object.fromEntries(Object.entries(state(folder)).filter(([p]) => p !== path.relative(folder, extra)));
    const twoChanged = () => {
      const w = copyWorld({ "a.txt": "a\n", "z.txt": "z\n" });
      w.writer("a.txt", "a, changed\n");
      w.writer("z.txt", "z, changed\n");
      return w;
    };
    const SOMEONE = "someone else's\n";

    it("leaves a file put at a temporary name the swap found taken, and undoes the rest", async () => {
      const w = twoChanged();
      const was = state(w.target);
      let foreign = "";
      const run = meddled(({ raw }) => {
        if (raw?.[0] !== "in" || !isZ(raw[1]) || foreign) return;
        foreign = raw[1]!;
        writeFileSync(foreign, SOMEONE);
      });
      const { got } = await write(w, "box", { run });
      expect(got).toMatchObject({ kind: "undone", changed: [] });
      expect(rows(logOf(got))).toContain("undo z.txt");
      expect(rows(logOf(got)).at(-1)).toBe("undone");
      expect(readFileSync(foreign, "utf8")).toBe(SOMEONE);
      expect(without(w.target, foreign)).toEqual(was);
    });

    it("removes a temporary file whose identity is known only while it is that file", async () => {
      const w = twoChanged();
      let foreign = "";
      // Put when the undo's removal arrives (its undo row is written first), before it runs.
      const run = meddled(({ request }) => {
        if (request?.op !== "unstage" || !isZ(request.staged) || !logRows(w).includes("undo z.txt") || foreign) return;
        foreign = request.staged as string;
        writeFileSync(foreign, SOMEONE);
      });
      const { got } = await write(w, "box", { run, step: failAt("z.txt", "read") });
      expect(got).toMatchObject({ kind: "undone", changed: [] });
      expect([readFileSync(foreign, "utf8"), readFileSync(w.at("a.txt"), "utf8"), readFileSync(w.at("z.txt"), "utf8")]).toEqual([SOMEONE, "a\n", "z\n"]);
    });

    it("leaves a file put at a temporary name after the swap skipped at its read-back", async () => {
      const w = twoChanged();
      let foreign = "";
      const run = meddled(({ request }) => {
        if (request?.op === "swapCheck" && isZ((request.staged as { path: string }).path)) {
          // The new bytes altered in place, so the read-back skips and removes the new file.
          writeFileSync((request.staged as { path: string }).path, "Z, CHANGED\n", { flag: "r+" });
          return;
        }
        if (request?.op !== "unstage" || !isZ(request.staged) || !logRows(w).includes("undo z.txt") || foreign) return;
        foreign = request.staged as string;
        writeFileSync(foreign, SOMEONE);
      });
      const { got } = await write(w, "box", { run });
      expect(got).toMatchObject({ kind: "undone", error: "the box's swap skipped it (staged)", changed: [] });
      expect([readFileSync(foreign, "utf8"), readFileSync(w.at("a.txt"), "utf8"), readFileSync(w.at("z.txt"), "utf8")]).toEqual([SOMEONE, "a\n", "z\n"]);
    });

    it("removes, by its identity, the swap's own file a skip's removal left", async () => {
      const w = twoChanged();
      const keep = path.join(w.dir, "second-name");
      // The new bytes altered in place, so the read-back skips; a second name keeps the file through the helper's
      // removal, and is put back at the new file's name, as a removal that failed would leave it.
      const run = meddled(({ request }) => {
        const staged = (request?.staged as { path?: string } | undefined)?.path;
        if (request?.op !== "swapCheck" || !isZ(staged)) return;
        writeFileSync(staged!, "Z, CHANGED\n", { flag: "r+" });
        linkSync(staged!, keep);
        return { after: () => renameSync(keep, staged!) };
      });
      const { got } = await write(w, "box", { run });
      expect(got).toMatchObject({ kind: "undone", error: "the box's swap skipped it (staged)", changed: [] });
      expect(Object.keys(state(w.target)).filter((p) => p.endsWith(".tmp"))).toEqual([]);
      expect((await readLog(logOf(got))).ended).toBe("undone");
    });

    it("leaves a file put at a temporary name before any byte was sent, through the swap's clean-up and the undo", async () => {
      const w = twoChanged();
      let foreign = "";
      // At z.txt's "named" point its staged row is in the log, with the temporary name.
      const put = () => {
        const line = readFileSync(path.join(w.folder, "merge-1.jsonl"), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { row: string; path?: string; staged?: string })
          .find((r) => r.row === "staged" && r.path === "z.txt");
        foreign = w.at(line!.staged!);
        writeFileSync(foreign, SOMEONE);
      };
      const { got } = await write(w, "box", { step: failAt("z.txt", "named", put) });
      expect(got).toMatchObject({ kind: "undone", error: "the disk is full", changed: [] });
      expect(rows(logOf(got))).toContain("undo z.txt");
      expect([readFileSync(foreign, "utf8"), readFileSync(w.at("a.txt"), "utf8"), readFileSync(w.at("z.txt"), "utf8")]).toEqual([SOMEONE, "a\n", "z\n"]);
    });

    it("removes a temporary file by its name when the write's answer was lost and the swap's clean-up failed", async () => {
      const w = twoChanged();
      let lost = false;
      let failed = false;
      const run = meddled(({ request, raw }) => {
        if (raw?.[0] === "in" && isZ(raw[1]) && !lost) {
          lost = true;
          return { lose: true };
        }
        if (request && lost && !failed) {
          failed = true;
          return "fail";
        }
      });
      const { got } = await write(w, "box", { run });
      expect([lost, failed]).toEqual([true, true]);
      expect(got).toMatchObject({ kind: "undone", changed: [] });
      expect(Object.keys(state(w.target)).filter((p) => p.endsWith(".tmp"))).toEqual([]);
      expect((await readLog(logOf(got))).ended).toBe("undone");
    });

    // A put-back whose last request ran with its answer lost is settled by what it put back: the backup's bytes and
    // its executable bit. On this PC the stand-in's files have no bit, so the other bit is given by the look's answer
    // for a.txt once that answer was lost.
    for (const bit of ["as put back", "the other one"] as const) {
      it(`settles an undo's put-back whose answer was lost by its bytes and executable bit, the bit ${bit}`, async () => {
        const w = twoChanged();
        let undoing = false;
        let lost = false;
        const run = meddled(({ request }) => {
          if (!undoing) return;
          if (request?.op === "swapEnd" && !lost) {
            lost = true;
            return { lose: true };
          }
          if (lost && bit === "the other one" && request?.op === "look" && request.path === w.at("a.txt")) {
            return {
              out: (out) => {
                const answer = JSON.parse(out) as { ok: { mode: number } };
                answer.ok.mode |= 0o100;
                return JSON.stringify(answer);
              },
            };
          }
        });
        const { got } = await write(w, "box", { run, step: failAt("z.txt", "announced", () => (undoing = true)) });
        expect(lost).toBe(true);
        if (bit === "as put back") {
          expect(got).toMatchObject({ kind: "undone", changed: [] });
          expect([readFileSync(w.at("a.txt"), "utf8"), (await readLog(logOf(got))).ended]).toEqual(["a\n", "undone"]);
        } else {
          expect(got).toMatchObject({
            kind: "notUndone",
            error: "the disk is full",
            undoError: `The file tool stopped in the box before it answered: ${NOT_RUNNING}.`,
            notPut: [{ path: "a.txt", backup: backupOf(w, "a.txt") }],
          });
          expect((await readLog(logOf(got))).ended).toBeUndefined();
        }
      });
    }
  });

  it("writes, and undoes, a merge through the box stand-in with no host read or write under the target", async () => {
    for (const fails of [false, true]) {
      const w = copyWorld({ "a.txt": "a\n", "gone.txt": "bye\n", "z.txt": "z\n" });
      w.writer("a.txt", "a, changed\n");
      w.writer("new/c.txt", "c\n");
      w.writer("z.txt", "z, changed\n");
      unlinkSync(path.join(w.work, "gone.txt"));
      const target: Target = { box: new BoxWorkspace("box1", boxRun, w.target) };
      const plan = await checkMerge({ folder: w.folder, manifest: w.manifest }, target, { env: w.env, protectedOf: () => undefined });
      const was = state(w.target);
      spy.state.paths = [];
      spy.state.on = true;
      let got: Written;
      try {
        const backups = backupsPlace({ kind: "session", data: w.data }, "s1", "t2");
        got = await writeMerge({ folder: w.folder, manifest: w.manifest }, target, w.target, plan, { backups, ...(fails && { step: failAt("z.txt", "read") }) });
      } finally {
        spy.state.on = false;
      }
      const under = spy.state.paths.filter((p) => {
        const rel = path.relative(w.target, path.resolve(p));
        return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
      });
      expect(under).toEqual([]);
      if (fails) {
        expect(got).toMatchObject({ kind: "undone", changed: [] });
        expect(state(w.target)).toEqual(was);
      } else {
        expect(got).toMatchObject({ kind: "done" });
        expect([readFileSync(w.at("a.txt"), "utf8"), readFileSync(w.at("new/c.txt"), "utf8"), existsSync(w.at("gone.txt"))]).toEqual(["a, changed\n", "c\n", false]);
      }
      expect(own(w.target)).toEqual(state(w.target));
    }
  });
});
