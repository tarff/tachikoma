import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, createReadStream, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished, type TestContext, vi } from "vitest";
import { LEFT_OUT } from "../../src/core/writerText.js";
import { onPath } from "../../src/exec/env.js";
import { type GitRun, gitRun, type StagedStep } from "../../src/sandbox/apply.js";
import { BoxWorkspace, LOADER, RAW, TAKE, TALK } from "../../src/sandbox/boxWorkspace.js";
import { NEVER_APPLIED } from "../../src/sandbox/changes.js";
import { type DockerRun, launch } from "../../src/sandbox/docker.js";
import { backupsPlace, checkMerge, type MergePlan, type Target, writeHostFile, writeMerge, type Written } from "../../src/sandbox/merge.js";
import { type Fingerprint, fingerprintOf, readLog, startLog } from "../../src/sandbox/mergeLog.js";
import { ignoresCase } from "../../src/sandbox/mounts.js";
import type { Manifest } from "../../src/sandbox/snapshot.js";
import { RETRY_LIMIT_MS, RETRY_PAUSE_MS, tempDir } from "../helpers.js";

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
// The fast-merge plan, step 10b: the handles of the merge log a test names (`trace.state.file`), watched through the same
// mock (as tests/sandbox/mergeLog.test.ts watches them). Each open of that file is noted with its handle's number, and
// each cut, write, flush and close on that handle, with the moment each flush and close finished, and each read of the
// whole file; each write is named by the row it carries. `writes` makes the calls that write one row, in turn, take part
// of what they are given or be refused; `sync` refuses, once, the flush that follows a row's write; `close` refuses one
// handle's close, which still closes it, and `closing` is told each close before it is made; `slow` holds each flush that
// long before it is made, so a step sent before the flush finished would be seen; `hold` holds the flush that follows
// that row's write, noted "held", until its promise settles (release 12d plan, step 9). Every other call is the real one.
const trace = vi.hoisted(() => {
  type Way = "part" | "refuse" | "whole";
  const state = {
    file: undefined as string | undefined,
    events: [] as string[],
    writes: {} as Record<string, Way[]>,
    sync: undefined as string | undefined,
    close: undefined as number | undefined,
    closing: undefined as ((n: number) => void) | undefined,
    slow: 0,
    hold: undefined as { row: string; until: Promise<void> } | undefined,
  };
  let opens = 0;
  const refused = () => Object.assign(new Error("the disk refused it"), { code: "EIO" });
  const named = (bytes: Buffer) => {
    const r = JSON.parse(bytes.toString("utf8")) as { row: string; path?: string };
    return r.path === undefined ? r.row : `${r.row} ${r.path}`;
  };
  const watched = (h: Record<string | symbol, unknown>, n: number) => {
    const seen = new Map<string, number>();
    let last: string | undefined;
    const call = (name: string, ...args: unknown[]) => (h[name] as (...a: unknown[]) => Promise<unknown>).apply(h, args);
    const own: Record<string, (...a: never[]) => Promise<unknown>> = {
      truncate: async (len: number) => {
        state.events.push(`cut ${n}`);
        return call("truncate", len);
      },
      write: async (buffer: Buffer, offset: number, length: number, position: number) => {
        const row = (last = named(buffer));
        const k = seen.get(row) ?? 0;
        seen.set(row, k + 1);
        const way = state.writes[row]?.[k] ?? "whole";
        state.events.push(`write ${n} ${row}${way === "whole" ? "" : ` (${way})`}`);
        if (way === "refuse") throw refused();
        return call("write", buffer, offset, way === "part" ? Math.ceil(length / 2) : length, position);
      },
      sync: async () => {
        state.events.push(`flush ${n}`);
        if (last !== undefined && last === state.sync) {
          state.sync = undefined;
          throw refused();
        }
        if (state.slow) await new Promise((resolve) => setTimeout(resolve, state.slow));
        if (state.hold && last === state.hold.row) {
          state.events.push(`held ${n}`);
          await state.hold.until;
        }
        await call("sync");
        state.events.push(`flushed ${n}`);
      },
      close: async () => {
        state.closing?.(n);
        state.events.push(`close ${n}`);
        await call("close");
        if (state.close === n) throw refused();
        state.events.push(`closed ${n}`);
      },
    };
    return new Proxy(h, {
      get: (t, key) => (typeof key === "string" && key in own ? own[key] : typeof t[key] === "function" ? (t[key] as (...a: unknown[]) => unknown).bind(t) : t[key]),
    });
  };
  const wrap = (mod: Record<string, unknown>) => {
    const open = mod.open as (...a: unknown[]) => Promise<Record<string | symbol, unknown>>;
    const readFile = mod.readFile as (...a: unknown[]) => Promise<unknown>;
    return {
      ...mod,
      open: async (file: unknown, ...rest: unknown[]) => {
        const h = await open(file, ...rest);
        if (file !== state.file) return h;
        const n = ++opens;
        state.events.push(`open ${n}`);
        return watched(h, n);
      },
      readFile: async (file: unknown, ...rest: unknown[]) => {
        if (file === state.file) state.events.push("read");
        return readFile(file, ...rest);
      },
    };
  };
  // A test's own watch, from nothing.
  const watch = (file: string) => {
    opens = 0;
    return Object.assign(state, { file, events: [], writes: {}, sync: undefined, close: undefined, closing: undefined, slow: 0, hold: undefined });
  };
  return { state, wrap, watch };
});
vi.mock("node:fs", async (original) => spy.watch(await original()));
vi.mock("node:fs/promises", async (original) => spy.watch(trace.wrap(await original())));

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

// A framed call's request (TALK), read from its header, its first piece, before the call runs; its pieces then given on
// as they come, the header first, a stop handed straight to the caller's own (release 12d plan, step 7: the finish and
// the bytes call are both framed calls, told apart by the job in the header).
async function framed(feed: AsyncIterable<Buffer>): Promise<{ request: Record<string, unknown>; feed: AsyncIterable<Buffer> }> {
  const pieces = feed[Symbol.asyncIterator]();
  const first = await pieces.next();
  const header = first.done ? undefined : first.value;
  const request = header ? (JSON.parse(header.subarray(4).toString("utf8")) as { request: Record<string, unknown> }).request : {};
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
  return { request, feed: { [Symbol.asyncIterator]: () => rest } };
}
// The answer lines of a bytes call, each as `change` gives it, before the caller's reader has them.
const changing = (read: (piece: Buffer) => Promise<"more" | "stop">, change: (line: string) => string) => {
  let held = "";
  return async (piece: Buffer) => {
    held += piece.toString("utf8");
    let said: "more" | "stop" = "more";
    for (let nl = held.indexOf("\n"); nl >= 0; nl = held.indexOf("\n")) {
      const line = held.slice(0, nl);
      held = held.slice(nl + 1);
      if ((await read(Buffer.from(`${change(line)}\n`))) === "stop") said = "stop";
    }
    return said;
  };
};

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
// The fast-merge plan, step 5: a box's merge is written batched, or, with the batched jobs hidden, one file at a time.
type Via = "host" | "box" | "box, one at a time";
const boxOf = (via: Exclude<Via, "host">, run: DockerRun, root: string) => {
  const box = new BoxWorkspace("box1", run, root);
  if (via === "box, one at a time") Object.assign(box, { swapMany: undefined, unmakeMany: undefined });
  return box;
};
// The check goes through the plain stand-in, so a test's `run` sees only the write's calls.
async function write(
  w: CopyWorld,
  via: Via,
  opts: { step?: MergeStep; backups?: { root: string; rel: string }; run?: DockerRun; copy?: { folder: string; manifest: Manifest }; id?: string } = {},
): Promise<{ plan: MergePlan; got: Written }> {
  const target: Target = via === "host" ? { host: w.target } : { box: boxOf(via, opts.run ?? boxRun, w.target) };
  const copy = opts.copy ?? { folder: w.folder, manifest: w.manifest };
  const plan = await checkMerge(copy, via === "host" ? target : { box: new BoxWorkspace("box1", boxRun, w.target) }, { env: w.env, protectedOf: () => undefined });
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

describe.each(["host", "box", "box, one at a time"] as const)("writing a merge through the %s", (via) => {
  // A batched write fails at a later file's "read", where the one-at-a-time ones fail at its "announced": the first
  // point at which the files before it have moved.
  const reached: StagedStep = via === "box" ? "read" : "announced";

  it("writes a clean merge in one go, deletes first, each replaced or deleted file backed up, the log's rows in order and the done row", async () => {
    const w = copyWorld({ "a.txt": "a\n", "gone.txt": "bye\n", "keep.txt": "same\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("new/c.txt", "c\n");
    unlinkSync(path.join(w.work, "gone.txt"));
    const { got } = await write(w, via);
    expect(got).toMatchObject({ kind: "done" });
    // The fast-merge plan, step 5: a batched write logs every file's row, then every name, then each "after" in turn;
    // release 12d plan, step 9: the stream's marker before the names, each answer after them.
    expect(rows(logOf(got))).toEqual(
      via === "box"
        ? ["merge", "file gone.txt", "file a.txt", "file new/c.txt", "stream", "staged a.txt", "staged new/c.txt", "answer a.txt", "answer new/c.txt", "after gone.txt", "after a.txt", "after new/c.txt", "done"]
        : ["merge", "file gone.txt", "after gone.txt", "file a.txt", "staged a.txt", "after a.txt", "file new/c.txt", "staged new/c.txt", "after new/c.txt", "done"],
    );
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
    const { got } = await write(w, via, { step: failAt("z.txt", reached, () => unlinkSync(backupOf(w, "a.txt"))) });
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
    const { got } = await write(w, via, { step: failAt("z.txt", reached, swap) });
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
      // The one-file swap's last request; a batched write's finish has its own test (the fast-merge plan, step 5).
      const { got } = await write(w, "box, one at a time", { run });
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
  describe.each(["box", "box, one at a time"] as const)("removing a box merge's temporary files, by what is known of each, %s", (via) => {
    const NOT_RUNNING = "Error response from daemon: container box1 is not running";
    // What the stand-in does with a call: "fail", answer an error and never run it; else run it, then `after`, then
    // change its output with `out`, or lose its answer when `lose` says so; `answer` changes each answer line of the
    // bytes call.
    type Meddle = void | "fail" | { after?: () => void; lose?: true; out?: (out: string) => string; answer?: (line: string) => string };
    // The box stand-in, told each call into the box before it runs: a helper request, a raw run's arguments, or the
    // bytes call's new files' names (`put`; release 12d plan, step 7).
    const meddled =
      (at: (call: { request?: Record<string, unknown>; raw?: string[]; put?: string[] }) => Meddle): DockerRun =>
      async (args, o = {}) => {
        if (args[0] !== "exec" || args[1] !== "-i") return boxRun(args, o);
        const rest = args.slice(args.indexOf("_") + 1);
        const talk = rest[0] === TALK && o.feed ? await framed(o.feed) : undefined;
        const put = talk?.request.op === "putMany" ? (talk.request.files as { path: string }[]).map((f) => f.path) : undefined;
        const call = rest[0] === RAW ? { raw: rest.slice(1) } : rest[0] === LOADER ? { request: (JSON.parse(o.input!.toString("utf8")) as { request: Record<string, unknown> }).request } : put ? { put } : {};
        const what = at(call);
        if (what === "fail") return { code: 1, out: "", err: NOT_RUNNING };
        const got = await boxRun(args, { ...o, ...(talk && { feed: talk.feed }), ...(what?.answer && o.read && { read: changing(o.read, what.answer) }) });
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
    // z.txt's new file in the check of the new files' bytes: the one-file swapCheck's, or its entry in a batched
    // checkMany (the fast-merge plan, step 5).
    const checkedZ = (request?: Record<string, unknown>): string | undefined => {
      if (request?.op === "swapCheck") return [(request.staged as { path: string }).path].find(isZ);
      if (request?.op === "checkMany") return (request.files as { staged: { path: string } }[]).map((f) => f.staged.path).find(isZ);
      return undefined;
    };

    it("leaves a file put at a temporary name the swap found taken, and undoes the rest", async () => {
      const w = twoChanged();
      const was = state(w.target);
      let foreign = "";
      // Before z.txt's bytes: its raw run, or the start of the bytes call, before any record.
      const run = meddled(({ raw, put }) => {
        const z = raw?.[0] === "in" ? raw[1] : put?.find(isZ);
        if (!isZ(z) || foreign) return;
        foreign = z!;
        writeFileSync(foreign, SOMEONE);
      });
      const { got } = await write(w, via, { run });
      expect(got).toMatchObject({ kind: "undone", changed: [] });
      expect(rows(logOf(got))).toContain("undo z.txt");
      expect(rows(logOf(got)).at(-1)).toBe("undone");
      expect(readFileSync(foreign, "utf8")).toBe(SOMEONE);
      expect(without(w.target, foreign)).toEqual(was);
    });

    it("removes a temporary file whose identity is known only while it is that file", async () => {
      const w = twoChanged();
      const held = path.join(w.dir, "second-name");
      let foreign = "";
      // Put when the undo's removal arrives (its undo row is written first), before it runs: in place of the swap's own
      // file, which a batched write leaves there for the undo (the fast-merge plan, step 5).
      const run = meddled(({ request }) => {
        const staged = checkedZ(request);
        if (staged) {
          // A second name outside the target keeps the swap's own file, and so its number, in use: Linux gives a file
          // made at a name just emptied the removed file's number back (CI run 49657152686).
          if (!existsSync(held)) linkSync(staged, held);
          return;
        }
        if (request?.op !== "unstage" || !isZ(request.staged) || !logRows(w).includes("undo z.txt") || foreign) return;
        foreign = request.staged as string;
        if (existsSync(foreign)) unlinkSync(foreign);
        writeFileSync(foreign, SOMEONE);
      });
      const { got } = await write(w, via, { run, step: failAt("z.txt", "read") });
      expect(got).toMatchObject({ kind: "undone", changed: [] });
      expect(existsSync(held)).toBe(true);
      expect([readFileSync(foreign, "utf8"), readFileSync(w.at("a.txt"), "utf8"), readFileSync(w.at("z.txt"), "utf8")]).toEqual([SOMEONE, "a\n", "z\n"]);
    });

    it("leaves a file put at a temporary name after the swap skipped at its read-back", async () => {
      const w = twoChanged();
      const held = path.join(w.dir, "second-name");
      let foreign = "";
      const run = meddled(({ request }) => {
        const checked = checkedZ(request);
        if (checked) {
          // The new bytes altered in place, so the read-back skips and removes the new file. A second name outside the
          // target keeps that file, and so its number, in use: Linux gives a file made at a name just emptied the
          // removed file's number back (CI run 49657152686).
          writeFileSync(checked, "Z, CHANGED\n", { flag: "r+" });
          if (!existsSync(held)) linkSync(checked, held);
          return;
        }
        if (request?.op !== "unstage" || !isZ(request.staged) || !logRows(w).includes("undo z.txt") || foreign) return;
        foreign = request.staged as string;
        writeFileSync(foreign, SOMEONE);
      });
      const { got } = await write(w, via, { run });
      expect(got).toMatchObject({ kind: "undone", error: "the box's swap skipped it (staged)", changed: [] });
      expect(existsSync(held)).toBe(true);
      expect([readFileSync(foreign, "utf8"), readFileSync(w.at("a.txt"), "utf8"), readFileSync(w.at("z.txt"), "utf8")]).toEqual([SOMEONE, "a\n", "z\n"]);
    });

    it("removes, by its identity, the swap's own file a skip's removal left", async () => {
      const w = twoChanged();
      const keep = path.join(w.dir, "second-name");
      // The new bytes altered in place, so the read-back skips; a second name keeps the file through the helper's
      // removal, and is put back at the new file's name, as a removal that failed would leave it.
      const run = meddled(({ request }) => {
        const staged = checkedZ(request);
        if (!staged) return;
        writeFileSync(staged!, "Z, CHANGED\n", { flag: "r+" });
        linkSync(staged!, keep);
        return { after: () => renameSync(keep, staged!) };
      });
      const { got } = await write(w, via, { run });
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
      const { got } = await write(w, via, { step: failAt("z.txt", "named", put) });
      expect(got).toMatchObject({ kind: "undone", error: "the disk is full", changed: [] });
      expect(rows(logOf(got))).toContain("undo z.txt");
      expect([readFileSync(foreign, "utf8"), readFileSync(w.at("a.txt"), "utf8"), readFileSync(w.at("z.txt"), "utf8")]).toEqual([SOMEONE, "a\n", "z\n"]);
    });

    // A batched write has no clean-up call of its own to fail: the name is left, with nothing known of it, to the undo.
    it("removes a temporary file by its name when the write's answer was lost and the swap's clean-up failed", async () => {
      const w = twoChanged();
      let lost = false;
      let failed = false;
      // z.txt's raw run with its answer lost; or, in the bytes call, z.txt's answer garbled, so it is no answer at all.
      const run = meddled(({ request, raw, put }) => {
        if (raw?.[0] === "in" && isZ(raw[1]) && !lost) {
          lost = true;
          return { lose: true };
        }
        const z = put?.findIndex(isZ) ?? -1;
        if (z >= 0 && !lost) {
          lost = true;
          return { answer: (line) => (line.includes(`"position":${z},`) ? "garbled" : line) };
        }
        if (via === "box, one at a time" && request && lost && !failed) {
          failed = true;
          return "fail";
        }
      });
      const { got } = await write(w, via, { run });
      expect([lost, failed]).toEqual([true, via === "box, one at a time"]);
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
        // Where a.txt has moved: a batched write moves no file before z.txt's "read".
        const { got } = await write(w, via, { run, step: failAt("z.txt", via === "box" ? "read" : "announced", () => (undoing = true)) });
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

// The fast-merge plan, step 5: a merge through a box written batched (its section 3.2): one look, one take of the
// backups, one look at the missing folders, then the box's batched swap (BoxWorkspace.swapMany), every file's row and
// name logged in a group and each file's "after" row just before its own "go"; its undo today's, file by file.

const NOT_RUNNING = "Error response from daemon: container box1 is not running";
const NO_ANSWER = "The file tool stopped in the box before it answered";

// Waits, within the suite's own retry figures (tests/helpers.ts), until `ready` holds.
async function until(ready: () => boolean, what: string): Promise<void> {
  const limit = Date.now() + RETRY_LIMIT_MS;
  while (!ready()) {
    if (Date.now() > limit) throw new Error(`gave up waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
  }
}
const pause = () => new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));

type Job = { job: string; request?: Record<string, unknown>; raw?: string[] };
type Meddle = void | "fail" | { after?: () => void | Promise<void>; lose?: true; out?: (out: string) => string };
type BoxHooks = {
  // Told each call into the box before it runs, by its job (a helper request's op, "raw in", "take", a framed call's
  // job by its header, "finish" for the finish's): "fail" answers an error and runs nothing; `lose` runs it and loses
  // its answer, after `after`; `after` alone runs once it has ended; `out` changes a helper job's answer.
  at?: (call: Job) => Meddle | Promise<Meddle>;
  // Each answer line of the bytes call (putMany) before it is handed on: changed, or kept back (undefined), the call
  // then ended as a client gone.
  answer?: (line: string) => string | undefined;
  // Each finish "go" as it reaches the program, and each finish answer before it is handed on, by its position in that
  // finish call (`nth`, from 1).
  go?: (position: number, nth: number) => void;
  answered?: (position: number, nth: number) => void;
  // The `nth` finish call's run ended at its answer for position `at`: after handing it on, or keeping it back.
  cut?: { nth?: number; at: number; answer: boolean };
  // That job's program held before its `nth` such file call until the test lets it go; the runner ends the call once
  // it is held, as a client gone with its program still alive.
  hold?: { job: string; call: "rename" | "mkdir" | "rmdir"; nth: number };
  // Told each kill, from 1: "fail" as an unreachable box's; a promise is waited for first.
  kill?: (nth: number) => "fail" | void | Promise<"fail" | void>;
  // Code put before a job's program, by its job (release 12d plan, step 8: a fault in the box's bytes job).
  program?: (job: string) => string | undefined;
  // Told each bytes call's record as its start reaches the program, by its position on the wire.
  record?: (n: number) => void;
};
// The box stand-in for a batched write, on the host's Node as boxRun: every call into the box noted in `events` by its
// job, each "go <n>", each bytes call's "record <n>", each kill ("kill", then "killed" or "kill failed") and "held".
function batchBox(hooks: BoxHooks = {}) {
  const events: string[] = [];
  const children = new Map<string, AbortController>();
  const flags = tempDir("tachi-merge-hold-");
  const held = path.join(flags, "held");
  const go = path.join(flags, "go");
  let kills = 0;
  let finishes = 0;
  // A held program the test did not end is ended with it, never let go.
  onTestFinished(() => {
    for (const c of children.values()) c.abort();
  });
  const holding = (h: NonNullable<BoxHooks["hold"]>) =>
    `{const f=require("node:fs"),p=f.promises,real=p.${h.call};let n=0;p.${h.call}=async(...a)=>{if(++n===${h.nth}){f.writeFileSync(${JSON.stringify(held)},"");` +
    `while(!f.existsSync(${JSON.stringify(go)}))await new Promise((r)=>setTimeout(r,${RETRY_PAUSE_MS}))}return real.apply(p,a)}}`;
  const run: DockerRun = async (args, o = {}) => {
    if (args.includes("{{.State.Running}}")) return { code: 0, out: "true\n", err: "" };
    if (args[0] !== "exec") return { code: 0, out: "", err: "" };
    if (args[1] !== "-i") {
      events.push("kill");
      if ((await hooks.kill?.(++kills)) === "fail") {
        events.push("kill failed");
        return { code: 1, out: "", err: `${NOT_RUNNING}\n` };
      }
      const group = /touch (\S+)\.stop/.exec(args.at(-1)!)?.[1];
      if (group) children.get(group)?.abort();
      events.push("killed");
      return { code: 0, out: "", err: "" };
    }
    const at = args.indexOf("_") + 1;
    const rest = args.slice(at);
    // A framed call's place in the events kept from its start, named once its header is read.
    const slot = rest[0] === TALK && o.feed ? events.push("talk") - 1 : -1;
    const talk = slot >= 0 ? await framed(o.feed!) : undefined;
    const request = rest[0] === LOADER || rest[0] === TAKE ? (JSON.parse(o.input!.toString("utf8")) as { request: Record<string, unknown> }).request : talk?.request;
    const job = rest[0] === RAW ? `raw ${rest[1]}` : talk ? (request!.op === "finishMany" ? "finish" : String(request!.op)) : rest[0] === TAKE ? "take" : String(request?.op);
    if (slot >= 0) events[slot] = job;
    else events.push(job);
    const nth = job === "finish" ? ++finishes : 0;
    const what = await hooks.at?.({ job, ...(request && { request }), ...(rest[0] === RAW && { raw: rest.slice(1) }) });
    if (what === "fail") return { code: 1, out: "", err: NOT_RUNNING };
    const group = /> (\/tmp\/tachikoma-[0-9a-f-]+);/.exec(args[5] ?? "")?.[1];
    const own = new AbortController();
    if (group) children.set(group, own);
    const signal = o.signal ? AbortSignal.any([o.signal, own.signal]) : own.signal;
    const hold = hooks.hold?.job === job ? hooks.hold : undefined;
    let ending!: (err: Error) => void;
    const ended = new Promise<never>((_resolve, reject) => (ending = reject));
    ended.catch(() => undefined);
    let cut = false;
    const end = () => {
      cut = true;
      ending(new Error("the client went away"));
    };
    const goes =
      job === "finish" &&
      talk &&
      (async function* (pieces: AsyncIterable<Buffer>) {
        for await (const piece of pieces) {
          if (cut) return;
          if (piece[0] === 0x7b) {
            const k = (JSON.parse(piece.toString("utf8")) as { go: number }).go;
            events.push(`go ${k}`);
            hooks.go?.(k, nth);
          }
          yield piece;
        }
      })(talk.feed);
    // The bytes call's input: each record's start noted as it reaches the program; a stop handed straight on.
    const records = (from: AsyncIterable<Buffer>): AsyncIterable<Buffer> => {
      const it = from[Symbol.asyncIterator]();
      let header = true;
      const next = async (): Promise<IteratorResult<Buffer, undefined>> => {
        const n = await it.next();
        if (n.done || cut) return { value: undefined, done: true };
        if (!header && n.value.length === 5 && n.value[0] === 0x52) {
          events.push(`record ${n.value.readUInt32BE(1)}`);
          hooks.record?.(n.value.readUInt32BE(1));
        }
        header = false;
        return n;
      };
      return { [Symbol.asyncIterator]: () => ({ next, return: () => it.return?.() ?? Promise.resolve({ value: undefined, done: true as const }) }) };
    };
    const feed = goes || (talk && records(talk.feed));
    // The bytes call's answers, line by line, handed on, changed or kept back.
    let said = "";
    const answers =
      job === "putMany" &&
      o.read &&
      (async (piece: Buffer) => {
        said += piece.toString("utf8");
        for (let nl = said.indexOf("\n"); nl >= 0 && !cut; nl = said.indexOf("\n")) {
          const line = said.slice(0, nl);
          said = said.slice(nl + 1);
          const given = hooks.answer ? hooks.answer(line) : line;
          if (given === undefined) end();
          else if ((await o.read!(Buffer.from(`${given}\n`))) === "stop") return "stop" as const;
        }
        return "more" as const;
      });
    let lines = "";
    const finishing =
      job === "finish" &&
      o.read &&
      (async (piece: Buffer) => {
        lines += piece.toString("utf8");
        for (let nl = lines.indexOf("\n"); nl >= 0 && !cut; nl = lines.indexOf("\n")) {
          const line = lines.slice(0, nl);
          lines = lines.slice(nl + 1);
          const k = (JSON.parse(line) as { position: number }).position;
          const cutHere = hooks.cut !== undefined && (hooks.cut.nth ?? 1) === nth && k === hooks.cut.at;
          if (!cutHere || hooks.cut!.answer) {
            hooks.answered?.(k, nth);
            await o.read!(Buffer.from(`${line}\n`));
          }
          if (cutHere) end();
        }
        return "more" as const;
      });
    const read = answers || finishing;
    const program = (hold ? holding(hold) : "") + (hooks.program?.(job) ?? "") + rest[0]!;
    const running = launch(process.execPath, ["-e", program, ...rest.slice(1)], { ...o, signal, ...(feed && { feed }), ...(read && { read }) });
    running.catch(() => undefined);
    if (hold) {
      void until(() => existsSync(held), "the hold").then(
        () => {
          events.push("held");
          end();
        },
        () => undefined,
      );
    }
    const got = await Promise.race([running, ended]);
    await what?.after?.();
    if (what?.lose) return { ...got, code: 1, out: "", err: NOT_RUNNING };
    return what?.out ? { ...got, out: what.out(got.out) } : got;
  };
  // The calls into the box but the raw runs, "go" lines, records, kills and holds.
  const jobs = () => events.filter((e) => !/^(raw|go|record|kill|held)/.test(e));
  return { run, events, jobs, letGo: () => writeFileSync(go, "") };
}

// The check through the plain stand-in, then the write through `run`, not awaited: the write's own calls alone reach
// `run`. Backups beside a session copy, as `write` puts them. `meddle`, given the write's workspace before it starts.
async function batched(w: CopyWorld, run: DockerRun, step?: MergeStep, meddle?: (box: BoxWorkspace) => void) {
  const plan = await checkMerge({ folder: w.folder, manifest: w.manifest }, { box: new BoxWorkspace("box1", boxRun, w.target) }, { env: w.env, protectedOf: () => undefined });
  const box = new BoxWorkspace("box1", run, w.target);
  meddle?.(box);
  const backups = backupsPlace({ kind: "session", data: w.data }, "s1", "t2");
  const writing = writeMerge({ folder: w.folder, manifest: w.manifest }, { box }, w.target, plan, { backups, ...(step && { step }) });
  return { box, plan, writing };
}
// A `meddle` for batched(): every removal or put-back the merge asks its workspace for, noted in `asked` as asked, before
// the workspace's own check that the box stopped refuses it, so a test shows the merge itself asking for none, not only
// the box receiving none (release 12d plan, step 8's review).
const noting = (asked: string[]) => (box: BoxWorkspace) => {
  for (const name of ["unstage", "unmakeMany", "swapIn"] as const) {
    const real = box[name].bind(box) as (...a: unknown[]) => Promise<unknown>;
    Object.assign(box, { [name]: (...a: unknown[]) => (asked.push(name), real(...a)) });
  }
};
const logRowsOf = (w: CopyWorld) => rows(path.join(w.folder, "merge-1.jsonl"));
const tmpIn = (folder: string) => Object.keys(state(folder)).filter((p) => p.endsWith(".tmp"));
const read = (w: CopyWorld, rel: string) => (existsSync(w.at(rel)) ? readFileSync(w.at(rel), "utf8") : undefined);

describe("writing a merge through the box, batched (the fast-merge plan, step 5)", () => {
  it("makes the same calls for a small batch and a larger one, the bytes included", async () => {
    const small = copyWorld({ "a.txt": "a\n", "gone.txt": "bye\n" });
    small.writer("a.txt", "a, changed\n");
    small.writer("new/c.txt", "c\n");
    unlinkSync(path.join(small.work, "gone.txt"));
    const s = batchBox();
    expect(await (await batched(small, s.run)).writing).toMatchObject({ kind: "done" });
    const large = copyWorld({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n", "g1.txt": "1\n", "g2.txt": "2\n" });
    for (const n of ["a", "b", "c"]) large.writer(`${n}.txt`, `${n}, changed\n`);
    for (const n of ["d", "e", "f", "g"]) large.writer(`new/${n}.txt`, `${n}\n`);
    for (const n of ["g1", "g2"]) unlinkSync(path.join(large.work, `${n}.txt`));
    const l = batchBox();
    expect(await (await batched(large, l.run)).writing).toMatchObject({ kind: "done" });
    expect(s.jobs()).toEqual(["lookMany", "take", "lookMany", "startMany", "putMany", "checkMany", "finish"]);
    expect(l.jobs()).toEqual(s.jobs());
    expect([s.events, l.events].map((e) => e.filter((x) => x.startsWith("record")).length)).toEqual([2, 7]);
    expect([read(large, "a.txt"), read(large, "new/g.txt"), read(large, "g2.txt")]).toEqual(["a, changed\n", "g\n", undefined]);
  });

  it("logs every row before the step it names: the first rows before start many, the names before any byte, each after row before its own go, done after the last answer", async () => {
    const w = copyWorld({ "a.txt": "a\n", "gone.txt": "bye\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("new/c.txt", "c\n");
    unlinkSync(path.join(w.work, "gone.txt"));
    const seen: Record<string, string[]> = {};
    const order = ["gone.txt", "a.txt", "new/c.txt"];
    const b = batchBox({
      at: ({ job }) => {
        if (job === "startMany") seen.start = logRowsOf(w);
        if (job === "putMany") seen.bytes = logRowsOf(w);
      },
      go: (k) => void (seen[`go ${k}`] = logRowsOf(w)),
      answered: (k) => void (seen[`answer ${k}`] = logRowsOf(w)),
    });
    expect(await (await batched(w, b.run)).writing).toMatchObject({ kind: "done" });
    const firsts = ["merge", "file gone.txt", "file a.txt", "file new/c.txt"];
    // Release 12d plan, step 9: the stream's marker before the names, and each file's answer before any after row.
    const names = [...firsts, "stream", "staged a.txt", "staged new/c.txt"];
    const answered = [...names, "answer a.txt", "answer new/c.txt"];
    expect([seen.start, seen.bytes]).toEqual([firsts, names]);
    for (const [k, rel] of order.entries()) {
      expect(seen[`go ${k}`]).toEqual([...answered, ...order.slice(0, k + 1).map((r) => `after ${r}`)]);
      expect(seen[`answer ${k}`]).not.toContain("done");
    }
    expect(seen["go 2"]!.at(-1)).toBe("after new/c.txt");
    expect(logRowsOf(w).at(-1)).toBe("done");
  });

  it("undoes only what was reached: a later file given its planned bytes by hand and a later delete made by hand are left, each named as changed", async () => {
    const w = copyWorld({ "d1.txt": "d1\n", "d2.txt": "d2\n", "d3.txt": "d3\n", "a.txt": "a\n", "b.txt": "b\n" });
    for (const n of ["d1", "d2", "d3"]) unlinkSync(path.join(w.work, `${n}.txt`));
    w.writer("a.txt", "a, changed\n");
    w.writer("b.txt", "b, changed\n");
    // The finish's run ends after its answer for d1.txt; d2.txt is sent its "go", never answered, and found not moved.
    const b = batchBox({ cut: { at: 0, answer: true } });
    const hand = (at: StagedStep, rel: string) => {
      if (at !== "moved" || rel !== "d1.txt") return;
      writeFileSync(w.at("b.txt"), "b, changed\n");
      unlinkSync(w.at("d3.txt"));
    };
    const got = await (await batched(w, b.run, hand)).writing;
    expect(got).toMatchObject({ kind: "undone", error: expect.stringContaining(NO_ANSWER), changed: ["b.txt", "d3.txt"] });
    expect(["d1.txt", "d2.txt", "d3.txt", "a.txt", "b.txt"].map((rel) => read(w, rel))).toEqual(["d1\n", "d2\n", undefined, "a\n", "b, changed\n"]);
    expect(logRowsOf(w).filter((r) => r.startsWith("left"))).toEqual(["left b.txt", "left d3.txt"]);
    expect([tmpIn(w.target), logRowsOf(w).at(-1)]).toEqual([[], "undone"]);
  });

  it("undoes a batched write with today's one-file requests, file by file in reverse, then the folders, and no batched job", async () => {
    const w = copyWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("new/c.txt", "c\n");
    w.writer("z.txt", "z, changed\n");
    const was = state(w.target);
    const b = batchBox();
    const got = await (await batched(w, b.run, failAt("z.txt", "read", () => b.events.push("failed here")))).writing;
    expect(got).toMatchObject({ kind: "undone", changed: [] });
    expect(state(w.target)).toEqual(was);
    const undoing = b.events.slice(b.events.indexOf("failed here") + 1).filter((e) => !/^(kill|go)/.test(e));
    expect(undoing).toEqual([
      // z.txt, never moved: its look, then its temporary file removed by its identity.
      "look",
      "unstage",
      // new/c.txt, moved: its look, then the one-file swap's look and its delete.
      "look",
      "look",
      "swapStart",
      "swapEnd",
      // a.txt, moved: its look, then the one-file swap putting its backup back.
      "look",
      "look",
      "swapStart",
      "raw in",
      "swapCheck",
      "swapEnd",
      // The folder new/c.txt's start made.
      "unstage",
    ]);
  });

  const backups: [string, (w: CopyWorld) => void][] = [
    ["replaced in place by other bytes", (w) => writeFileSync(w.at("sub/a.txt"), "someone's\n")],
    [
      "replaced by another file with the same bytes",
      (w) => {
        writeFileSync(w.at("sub/other"), "a\n");
        renameSync(w.at("sub/other"), w.at("sub/a.txt"));
      },
    ],
    [
      "kept, its parent folder replaced",
      (w) => {
        renameSync(w.at("sub"), w.at("old"));
        mkdirSync(w.at("sub"));
        renameSync(w.at("old/a.txt"), w.at("sub/a.txt"));
      },
    ],
  ];
  for (const [what, meddle] of backups) {
    it(`takes every backup in one take before any file row, and stops as changed, no file row, at a file ${what}`, async () => {
      const w = copyWorld({ "sub/a.txt": "a\n", "b.txt": "b\n" });
      w.writer("sub/a.txt", "a, changed\n");
      w.writer("b.txt", "b, changed\n");
      let asked: unknown;
      let logged: string[] = [];
      const b = batchBox({
        at: ({ job, request }) => {
          if (job !== "take") return;
          asked = request?.paths;
          logged = logRowsOf(w);
          meddle(w);
        },
      });
      const got = await (await batched(w, b.run)).writing;
      expect(got).toMatchObject({ kind: "undone", error: "changed in the folder since the merge was checked" });
      expect([asked, logged, logRowsOf(w)]).toEqual([[w.at("b.txt"), w.at("sub/a.txt")], ["merge"], ["merge", "undone"]]);
      expect(b.jobs().filter((j) => j === "take")).toEqual(["take"]);
      expect([existsSync(backupOf(w, "sub/a.txt")), read(w, "b.txt")]).toEqual([false, "b\n"]);
    });
  }

  // Codex's review: a skipped file's backup was never made by the take, so a file at its place is not the merge's.
  it("stops as changed at a file the take skipped, and leaves a file at its backup's place that the take did not make", async () => {
    const w = copyWorld({ "sub/a.txt": "a\n", "b.txt": "b\n" });
    w.writer("sub/a.txt", "a, changed\n");
    w.writer("b.txt", "b, changed\n");
    const b = batchBox({
      at: ({ job }) => {
        if (job !== "take") return;
        writeFileSync(backupOf(w, "b.txt"), "someone's\n");
        writeFileSync(w.at("other"), "b\n");
        renameSync(w.at("other"), w.at("b.txt"));
      },
    });
    const got = await (await batched(w, b.run)).writing;
    expect(got).toMatchObject({ kind: "undone", error: "changed in the folder since the merge was checked" });
    const kept = existsSync(backupOf(w, "b.txt")) ? readFileSync(backupOf(w, "b.txt"), "utf8") : undefined;
    expect([kept, read(w, "b.txt"), read(w, "sub/a.txt")]).toEqual(["someone's\n", "b\n", "a\n"]);
  });

  // The same rule for the one-file write: a copy the box skipped made no backup, so a file at its place is not the merge's.
  it("stops the one-file write as changed at a file its copy skipped, and leaves a file at its backup's place that the copy did not make", async () => {
    const w = copyWorld({ "b.txt": "b\n" });
    w.writer("b.txt", "b, changed\n");
    let meddled = false;
    const run: DockerRun = async (args, o = {}) => {
      let op: string | undefined;
      try {
        op = o.input ? (JSON.parse(o.input.toString("utf8")) as { request: { op: string } }).request.op : undefined;
      } catch {}
      if (op === "copyOut" && !meddled) {
        meddled = true;
        writeFileSync(backupOf(w, "b.txt"), "someone's\n");
        writeFileSync(w.at("other"), "b\n");
        renameSync(w.at("other"), w.at("b.txt"));
      }
      return boxRun(args, o);
    };
    const { got } = await write(w, "box, one at a time", { run });
    expect(meddled).toBe(true);
    expect(got).toMatchObject({ kind: "undone", error: "changed in the folder since the merge was checked" });
    const kept = existsSync(backupOf(w, "b.txt")) ? readFileSync(backupOf(w, "b.txt"), "utf8") : undefined;
    expect([kept, read(w, "b.txt")]).toEqual(["someone's\n", "b\n"]);
  });

  it("stops as changed, nothing written, when a target changed between the check and the write's look", async () => {
    const w = copyWorld({ "a.txt": "a\n" });
    w.writer("a.txt", "a, changed\n");
    let once = false;
    const b = batchBox({
      at: ({ job }) => {
        if (job !== "lookMany" || once) return;
        once = true;
        writeFileSync(w.at("a.txt"), "someone's\n");
      },
    });
    const got = await (await batched(w, b.run)).writing;
    expect(got).toMatchObject({ kind: "undone", error: "changed in the folder since the merge was checked" });
    expect([logRowsOf(w), read(w, "a.txt"), b.jobs()]).toEqual([["merge", "undone"], "someone's\n", ["lookMany"]]);
  });

  it("leaves a file put at a name whose bytes were never sent, and removes by its name one whose bytes' answer was lost", async () => {
    const w = copyWorld({ "a.txt": "a\n", "z.txt": "z\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("z.txt", "z, changed\n");
    let foreign = "";
    // a.txt's bytes sent with their answer lost, the call ended there; someone's file at z.txt's name, whose bytes are
    // then never sent.
    const b = batchBox({
      at: ({ job }) => {
        if (job !== "putMany" || foreign) return;
        const staged = readFileSync(path.join(w.folder, "merge-1.jsonl"), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { row: string; path?: string; staged?: string })
          .find((r) => r.row === "staged" && r.path === "z.txt")!.staged!;
        foreign = w.at(staged);
        writeFileSync(foreign, "someone else's\n");
      },
      answer: (line) => (line.includes('"position":0,') ? undefined : line),
    });
    const got = await (await batched(w, b.run)).writing;
    expect(got).toMatchObject({ kind: "undone", error: expect.stringContaining(NO_ANSWER), changed: [] });
    expect(b.events.filter((e) => e.startsWith("record"))).toEqual(["record 0"]);
    expect([readFileSync(foreign, "utf8"), tmpIn(w.target), read(w, "a.txt"), read(w, "z.txt")]).toEqual(["someone else's\n", [path.relative(w.target, foreign)], "a\n", "z\n"]);
    expect(logRowsOf(w).at(-1)).toBe("undone");
  });

  it("removes every folder a failed batch made, shared and nested, and keeps one that was there before or that someone put a file in", async () => {
    for (const someone of [false, true]) {
      const w = copyWorld({ "old/keep.txt": "k\n" });
      for (const rel of ["deep/x/d.txt", "deep/x/y/c.txt", "new/a.txt", "new/b.txt", "old/e.txt"]) w.writer(rel, `${rel}\n`);
      const was = state(w.target);
      const b = batchBox();
      const got = await (await batched(w, b.run, failAt("new/b.txt", "read", () => someone && writeFileSync(w.at("deep/x/someone.txt"), "s\n")))).writing;
      expect(got).toMatchObject({ kind: "undone", error: "the disk is full", changed: [] });
      expect(logRowsOf(w).at(-1)).toBe("undone");
      // Start many answered, so its folders are known: no removal by path.
      expect(b.jobs()).not.toContain("unmakeMany");
      if (!someone) expect(state(w.target)).toEqual(was);
      else expect([existsSync(w.at("deep/x/someone.txt")), existsSync(w.at("deep/x/y")), existsSync(w.at("new")), read(w, "old/keep.txt")]).toEqual([true, false, false, "k\n"]);
    }
  });

  it("writes the files after one whose finish answer was lost in one more finish call when a look shows it moved", async () => {
    const w = copyWorld({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
    for (const n of ["a", "b", "c"]) w.writer(`${n}.txt`, `${n}, changed\n`);
    // b.txt renamed, its answer kept back and the finish's run ended.
    const b = batchBox({ cut: { at: 1, answer: false } });
    const got = await (await batched(w, b.run)).writing;
    expect(got).toMatchObject({ kind: "done" });
    expect(["a.txt", "b.txt", "c.txt"].map((rel) => read(w, rel))).toEqual(["a, changed\n", "b, changed\n", "c, changed\n"]);
    expect(b.jobs()).toEqual(["lookMany", "take", "startMany", "putMany", "checkMany", "finish", "look", "finish"]);
    const log = await readLog(logOf(got));
    expect([log.ended, log.files.map((f) => f.stage), tmpIn(w.target)]).toEqual(["done", ["moved", "moved", "moved"], []]);
  });

  it("fails and undoes the write when a file sent its go with no answer is found not moved", async () => {
    const w = copyWorld({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
    for (const n of ["a", "b", "c"]) w.writer(`${n}.txt`, `${n}, changed\n`);
    const was = state(w.target);
    // The finish's run ends after a.txt's answer, before b.txt's "go" reaches the program.
    const b = batchBox({ cut: { at: 0, answer: true } });
    const got = await (await batched(w, b.run)).writing;
    expect(got).toMatchObject({ kind: "undone", error: expect.stringContaining(NO_ANSWER), changed: [] });
    expect(state(w.target)).toEqual(was);
    expect(b.jobs().filter((j) => j === "finish")).toEqual(["finish"]);
    expect(logRowsOf(w).at(-1)).toBe("undone");
  });

  describe("with the client gone and its program still alive", () => {
    it("looks at the file whose answer was lost only once the kill has answered, undoes, and the file is never renamed", async () => {
      const w = copyWorld({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
      for (const n of ["a", "b", "c"]) w.writer(`${n}.txt`, `${n}, changed\n`);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const b = batchBox({ hold: { job: "finish", call: "rename", nth: 2 }, kill: () => gate });
      const { writing } = await batched(w, b.run);
      await until(() => b.events.includes("kill"), "the kill");
      await pause();
      expect(b.events.slice(b.events.indexOf("kill"))).toEqual(["kill"]);
      release();
      const got = await writing;
      expect(got).toMatchObject({ kind: "undone", error: expect.stringContaining(NO_ANSWER), changed: [] });
      expect(b.events.slice(b.events.indexOf("kill"), b.events.indexOf("kill") + 3)).toEqual(["kill", "killed", "look"]);
      b.letGo();
      await pause();
      expect(["a.txt", "b.txt", "c.txt"].map((rel) => read(w, rel))).toEqual(["a\n", "b\n", "c\n"]);
      expect(logRowsOf(w).at(-1)).toBe("undone");
    });

    it("sends nothing more into the box when the finish's kill fails: no look, no undo, the log with every name and no last row", async () => {
      const w = copyWorld({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
      for (const n of ["a", "b", "c"]) w.writer(`${n}.txt`, `${n}, changed\n`);
      const b = batchBox({ hold: { job: "finish", call: "rename", nth: 2 }, kill: () => "fail" });
      const asked: string[] = [];
      const got = await (await batched(w, b.run, undefined, noting(asked))).writing;
      expect(got).toMatchObject({ kind: "notUndone", undoError: expect.stringContaining("The stop could not reach the box") });
      expect(asked).toEqual([]);
      expect(b.events.slice(b.events.indexOf("kill failed") + 1)).toEqual([]);
      const log = await readLog(path.join(w.folder, "merge-1.jsonl"));
      expect([log.ended, log.files.map((f) => f.staged !== undefined)]).toEqual([undefined, [true, true, true]]);
      // Release 12d plan, step 9: and every answer the box gave.
      expect(log.files.map((f) => f.answer)).toEqual(["made", "made", "made"]);
    });
  });

  it("removes, once start many's answer was lost, the folders the log names missing that are still empty, deepest first, and one made by hand at such a path too", async () => {
    const w = copyWorld({ "keep/k.txt": "k\n" });
    for (const rel of ["f1/a.txt", "f2/b.txt", "f3/c.txt", "keep/d.txt"]) w.writer(rel, `${rel}\n`);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let removal: unknown;
    // f1 and f2 made; start many held before making f3, and its call ended.
    const b = batchBox({
      hold: { job: "startMany", call: "mkdir", nth: 3 },
      kill: (n) => (n === 1 ? gate : undefined),
      at: ({ job, request }) => void (job === "unmakeMany" && (removal = request?.files)),
    });
    const { writing } = await batched(w, b.run);
    await until(() => b.events.includes("kill"), "the kill");
    // Someone's file put in a folder the start made, and an empty folder made by hand at a logged missing path (L3).
    writeFileSync(w.at("f2/someone.txt"), "s\n");
    mkdirSync(w.at("f3"));
    release();
    const got = await writing;
    expect(got).toMatchObject({ kind: "undone", error: expect.stringContaining(NO_ANSWER), changed: [] });
    expect([existsSync(w.at("f1")), read(w, "f2/someone.txt"), existsSync(w.at("f3")), readdirSync(w.at("keep"))]).toEqual([false, "s\n", false, ["k.txt"]]);
    // Only the paths the log names missing are asked about.
    expect(removal).toEqual(
      expect.arrayContaining([
        { path: w.at("f1/a.txt"), missing: w.at("f1") },
        { path: w.at("f2/b.txt"), missing: w.at("f2") },
        { path: w.at("f3/c.txt"), missing: w.at("f3") },
      ]),
    );
    expect((removal as unknown[]).length).toBe(3);
    expect(logRowsOf(w).at(-1)).toBe("undone");
  });

  it("sorts the removal of folders by path deepest first", async () => {
    const w = copyWorld({ "keep.txt": "k\n" });
    // Logged n/m/c.txt, n/m/l/b.txt, n/z.txt: the undo's reverse order is not the deepest first.
    for (const rel of ["n/m/c.txt", "n/m/l/b.txt", "n/z.txt"]) w.writer(rel, `${rel}\n`);
    let removal: { path: string }[] = [];
    const b = batchBox({
      at: ({ job, request }) => {
        if (job === "startMany") return { out: () => "" };
        if (job === "unmakeMany") removal = request!.files as { path: string }[];
      },
    });
    expect(await (await batched(w, b.run)).writing).toMatchObject({ kind: "undone" });
    expect(removal.map((f) => path.relative(w.target, f.path).split(path.sep).join("/"))).toEqual(["n/m/l/b.txt", "n/m/c.txt", "n/z.txt"]);
    expect(existsSync(w.at("n"))).toBe(false);
  });

  describe("start many's answer lost, then the removal of folders by path with its client gone and its program still alive", () => {
    for (const kill of ["fails", "is answered"] as const) {
      it(`ends not undone with no last row when the removal's kill ${kill}${kill === "fails" ? ", sending nothing after it" : ", the held removal removing nothing"}`, async () => {
        const w = copyWorld({ "keep.txt": "k\n" });
        for (const rel of ["f1/a.txt", "f2/b.txt"]) w.writer(rel, `${rel}\n`);
        const b = batchBox({
          at: ({ job }) => (job === "startMany" ? { out: () => "" } : undefined),
          hold: { job: "unmakeMany", call: "rmdir", nth: 1 },
          kill: (n) => (n === 2 && kill === "fails" ? "fail" : undefined),
        });
        const { box, writing } = await batched(w, b.run);
        const got = await writing;
        expect(got).toMatchObject({ kind: "notUndone" });
        expect((await readLog(path.join(w.folder, "merge-1.jsonl"))).ended).toBeUndefined();
        expect(b.jobs().filter((j) => j === "unmakeMany")).toEqual(["unmakeMany"]);
        if (kill === "fails") {
          expect(b.events.slice(b.events.indexOf("kill failed") + 1)).toEqual([]);
          const before = b.events.length;
          await expect(box.look(w.at("keep.txt"))).rejects.toThrow("The stop could not reach the box");
          expect(b.events.length).toBe(before);
        } else {
          b.letGo();
          await pause();
          expect([existsSync(w.at("f1")), existsSync(w.at("f2"))]).toEqual([true, true]);
        }
      });
    }
  });

  it("writes a plan holding a case-only rename one file at a time, and undoes a failure at a later file with the original spelling back and one last row", async (t) => {
    const w = copyWorld({ "Readme.md": "hello\n", "z.txt": "z\n" });
    if (!w.manifest.ignoresCase) t.skip("this test's folder does not ignore letter case");
    renameSync(path.join(w.work, "Readme.md"), path.join(w.work, "README.md"));
    w.writer("z.txt", "z, changed\n");
    const b = batchBox();
    const got = await (await batched(w, b.run, failAt("z.txt", "read"))).writing;
    expect(got).toMatchObject({ kind: "undone", error: "the disk is full", changed: [] });
    expect(b.jobs().some((j) => j.endsWith("Many") || j === "take" || j === "finish")).toBe(false);
    expect(readdirSync(w.target).filter((name) => name !== ".tachikoma")).toEqual(["Readme.md", "z.txt"]);
    expect(logRowsOf(w).filter((r) => r === "done" || r === "undone")).toEqual(["undone"]);
  });
});

// Release 12d plan, step 8: a batched merge's bytes go into the box in one stream (BoxWorkspace.swapMany's bytes call),
// and the merge's own undo removes each temporary name by what the stream's answers made known of it (the plan's shared
// table): a file the box made, or made and then failed on, giving its identity, only while it is that very file; a name
// found taken, and one never sent, never; the one name sent with no usable answer (its answer lost, not made, or failed
// with no identity) by its name, once the program is known ended (known limit L2); and nothing at all once the stop could
// not reach the box.

// Node's own size for a file read stream's pieces, as the host reads it for the stream's limit (boxWorkspace.ts,
// takeLimit), so a file of several of them goes in several pieces.
const ownSize = (() => {
  const probe = createReadStream(import.meta.filename);
  const n = probe.readableHighWaterMark;
  probe.destroy();
  return n;
})();
const IDENTITY = /^\d+:\d+$/;

describe("a merge whose bytes go in one stream (release 12d plan, step 8)", () => {
  const SOMEONE = "someone else's\n";
  // A large file: 64 of this Node's read pieces, as tests/sandbox/boxBytes.test.ts's, so much of it is still to send when
  // the box answers early.
  const big = (byte: number) => Buffer.alloc(ownSize * 64, byte);
  // A file's temporary name, as its staged row in the log has it, under the target.
  const stagedOf = (w: CopyWorld, rel: string) => {
    const row = readFileSync(path.join(w.folder, "merge-1.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { row: string; path?: string; staged?: string })
      .find((r) => r.row === "staged" && r.path === rel);
    return w.at(row!.staged!);
  };
  // A bytes call's answer line for the file at wire position `k`.
  const isFor = (line: string, k: number) => line.startsWith(`{"position":${k},`);
  // Code put before the box's bytes job: the create of the file whose name holds `match` fails for another reason than
  // a name taken, or its second write fails, the identity then readable or not (as tests/sandbox/boxBytes.test.ts's).
  const fault = (match: string, how: "create" | "write" | "write, no identity") =>
    `{const p=require("node:fs").promises,real=p.open,m=${JSON.stringify(match)},no=(m,code)=>Object.assign(new Error(m),{code});p.open=async(...a)=>{` +
    `if(!String(a[0]).includes(m))return real.apply(p,a);` +
    (how === "create"
      ? `throw no("EACCES: permission denied, open '"+a[0]+"'","EACCES")}}`
      : `const h=await real.apply(p,a),w=h.write.bind(h);let n=0;h.write=async(...b)=>{if(++n>1)throw no("ENOSPC: no space left on device, write","ENOSPC");return w(...b)};` +
        (how === "write, no identity" ? `h.stat=async()=>{throw no("EIO: i/o error, fstat","EIO")};` : "") +
        "return h}}");
  const forPut = (code: string) => (job: string) => (job === "putMany" ? code : undefined);
  // The undo's removal of `rel`'s temporary name, told before it runs.
  const removing = (w: CopyWorld, rel: string, job: string, request?: Record<string, unknown>) => job === "unstage" && request?.staged === stagedOf(w, rel);
  // `rel`'s source in the writer's copy made a folder: it opens for reading, and its first read fails (as
  // tests/sandbox/boxBytes.test.ts's source failing part way).
  const folderFor = (w: CopyWorld, rel: string) => {
    unlinkSync(path.join(w.work, ...rel.split("/")));
    mkdirSync(path.join(w.work, ...rel.split("/")));
  };
  const records = (events: string[]) => events.filter((e) => e.startsWith("record"));
  const changed = (tree: Record<string, string>) => {
    const w = copyWorld(tree);
    for (const rel of Object.keys(tree)) w.writer(rel, `${rel}, changed\n`);
    return w;
  };

  it("a host source failing mid-batch: after the undo the files made so far are gone and files someone put at later, never-sent names are still there", async () => {
    const w = changed({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n", "d.txt": "d\n" });
    const was = own(w.target);
    const later: string[] = [];
    let made = "";
    const b = batchBox({
      at: ({ job }) => {
        if (job !== "putMany") return;
        for (const rel of ["c.txt", "d.txt"]) later.push(stagedOf(w, rel));
        for (const f of later) writeFileSync(f, SOMEONE);
      },
      // a.txt made by the box; b.txt's source fails once its turn comes, its record begun.
      answer: (line) => {
        if (isFor(line, 0)) {
          made = stagedOf(w, "a.txt");
          folderFor(w, "b.txt");
        }
        return line;
      },
    });
    const got = await (await batched(w, b.run)).writing;
    expect(got).toMatchObject({ kind: "undone", error: "EISDIR: illegal operation on a directory, read", changed: [] });
    expect(records(b.events)).toEqual(["record 0", "record 1"]);
    expect(b.events).toContain("killed");
    expect([made !== "", existsSync(made)]).toEqual([true, false]);
    expect(later.map((f) => readFileSync(f, "utf8"))).toEqual([SOMEONE, SOMEONE]);
    expect(tmpIn(w.target).sort()).toEqual(later.map((f) => path.relative(w.target, f)).sort());
    expect(Object.fromEntries(Object.entries(own(w.target)).filter(([p]) => !p.endsWith(".tmp")))).toEqual(was);
    expect(logRowsOf(w).at(-1)).toBe("undone");
  });

  it("a failure after some bytes were written: the part-written file is removed by the undo while it is that very file", async () => {
    const w = changed({ "a.txt": "a\n", "m.txt": "m\n", "z.txt": "z\n" });
    w.writer("m.txt", big(0x6d));
    const was = state(w.target);
    let seen: { size: number; file: unknown } | undefined;
    const b = batchBox({
      program: forPut(fault("m.txt.tachikoma-restore", "write")),
      at: ({ job, request }) => {
        if (!removing(w, "m.txt", job, request)) return;
        seen = { size: statSync(request!.staged as string).size, file: request!.file };
      },
    });
    const got = await (await batched(w, b.run)).writing;
    expect(got).toMatchObject({ kind: "undone", error: "ENOSPC: no space left on device, write", changed: [] });
    expect(records(b.events)).toEqual(["record 0", "record 1"]);
    // Part of its bytes written, then named for its removal by the identity the box gave.
    expect(seen!.size).toBeGreaterThan(0);
    expect(seen!.size).toBeLessThan(ownSize * 64);
    expect(seen!.file).toMatch(IDENTITY);
    expect([tmpIn(w.target), state(w.target), logRowsOf(w).at(-1)]).toEqual([[], was, "undone"]);
  });

  it("a part-written file replaced by another before the undo is left", async () => {
    const w = changed({ "a.txt": "a\n", "m.txt": "m\n", "z.txt": "z\n" });
    w.writer("m.txt", big(0x6d));
    const held = path.join(w.dir, "second-name");
    let foreign = "";
    const b = batchBox({
      program: forPut(fault("m.txt.tachikoma-restore", "write")),
      at: ({ job, request }) => {
        if (!removing(w, "m.txt", job, request) || foreign) return;
        foreign = request!.staged as string;
        // A second name outside the target keeps the box's own file, and so its number, in use: Linux gives a file made
        // at a name just emptied the removed file's number back (CI run 49657152686, as the tests above).
        linkSync(foreign, held);
        unlinkSync(foreign);
        writeFileSync(foreign, SOMEONE);
      },
    });
    const got = await (await batched(w, b.run)).writing;
    expect(got).toMatchObject({ kind: "undone", error: "ENOSPC: no space left on device, write", changed: [] });
    expect([foreign !== "", readFileSync(foreign, "utf8"), tmpIn(w.target)]).toEqual([true, SOMEONE, [path.relative(w.target, foreign)]]);
    expect(["a.txt", "m.txt", "z.txt"].map((rel) => read(w, rel))).toEqual(["a\n", "m\n", "z\n"]);
    expect(logRowsOf(w).at(-1)).toBe("undone");
  });

  for (const kind of ["a plain file", "a dangling link", "a folder"] as const) {
    const link = kind === "a dangling link";
    it(`a name taken by ${kind}: left as it was, the merge undone${link ? " (skipped where links cannot be made)" : ""}`, async (t) => {
      const w = changed({ "a.txt": "a\n", "z.txt": "z\n" });
      if (link) {
        // The box's helper runs on this system in the stand-in, and a create here has no no-follow on Windows (release 12d
        // build, step 5: it followed a dangling junction); the box itself is Linux, where this runs.
        if (windows) t.skip("the stand-in's create follows a dangling link on Windows; the box is Linux");
        try {
          symlinkSync(path.join(w.dir, "nowhere"), path.join(w.dir, "probe"));
        } catch (err) {
          t.skip(`this system cannot make a link: ${(err as Error).message}`);
        }
      }
      const was = state(w.target);
      let taken = "";
      const b = batchBox({
        at: ({ job }) => {
          if (job !== "putMany" || taken) return;
          taken = stagedOf(w, "z.txt");
          if (kind === "a plain file") writeFileSync(taken, SOMEONE);
          else if (kind === "a folder") mkdirSync(taken);
          else symlinkSync(path.join(w.dir, "nowhere"), taken);
        },
      });
      const got = await (await batched(w, b.run)).writing;
      expect(got).toMatchObject({ kind: "undone", error: expect.stringContaining("EEXIST"), changed: [] });
      expect(records(b.events)).toEqual(["record 0", "record 1"]);
      const st = lstatSync(taken);
      if (kind === "a plain file") expect([st.isFile(), readFileSync(taken, "utf8")]).toEqual([true, SOMEONE]);
      else if (kind === "a folder") expect([st.isDirectory(), readdirSync(taken)]).toEqual([true, []]);
      else expect([st.isSymbolicLink(), existsSync(path.join(w.dir, "nowhere"))]).toEqual([true, false]);
      const rel = path.relative(w.target, taken);
      expect(Object.fromEntries(Object.entries(state(w.target)).filter(([p]) => p !== rel))).toEqual(was);
      expect(logRowsOf(w).at(-1)).toBe("undone");
    });
  }

  it("a name the box refused at once while a large file was being sent is left as it was", async () => {
    const w = changed({ "a.txt": "a\n", "z.txt": "z\n" });
    w.writer("z.txt", big(0x7a));
    const was = state(w.target);
    let taken = "";
    const b = batchBox({
      at: ({ job }) => {
        if (job !== "putMany" || taken) return;
        taken = stagedOf(w, "z.txt");
        writeFileSync(taken, SOMEONE);
      },
    });
    const got = await (await batched(w, b.run)).writing;
    expect(got).toMatchObject({ kind: "undone", error: `EEXIST: file already exists, open '${taken}'`, changed: [] });
    expect(records(b.events)).toEqual(["record 0", "record 1"]);
    expect([readFileSync(taken, "utf8"), tmpIn(w.target)]).toEqual([SOMEONE, [path.relative(w.target, taken)]]);
    const rel = path.relative(w.target, taken);
    expect(Object.fromEntries(Object.entries(state(w.target)).filter(([p]) => p !== rel))).toEqual(was);
    expect(logRowsOf(w).at(-1)).toBe("undone");
  });

  it("a wrong hash stops the merge at that file; its file is removed by identity; nothing was moved", async () => {
    const w = changed({ "a.txt": "a\n", "z.txt": "z\n" });
    const was = state(w.target);
    let named: unknown;
    const b = batchBox({
      at: ({ job, request }) => {
        // z.txt's source changed after the check, so the box writes other bytes than the planned ones.
        if (job === "putMany") writeFileSync(path.join(w.work, "z.txt"), "z, changed again\n");
        if (removing(w, "z.txt", job, request)) named = request!.file;
      },
    });
    const got = await (await batched(w, b.run)).writing;
    expect(got).toMatchObject({ kind: "undone", error: "the box's swap skipped it (staged)", changed: [] });
    expect(named).toMatch(IDENTITY);
    expect(b.jobs().filter((j) => j === "checkMany" || j === "finish")).toEqual([]);
    expect(b.events.filter((e) => e.startsWith("go"))).toEqual([]);
    expect([tmpIn(w.target), state(w.target), logRowsOf(w).at(-1)]).toEqual([[], was, "undone"]);
  });

  it("pins known limit L2: a file someone put at the name whose answer was lost is removed by name by the undo", async () => {
    const w = changed({ "a.txt": "a\n", "z.txt": "z\n" });
    let foreign = "";
    let named: unknown = "unset";
    const b = batchBox({
      // z.txt's answer kept back, the call then ended as a client gone; its program killed.
      answer: (line) => (isFor(line, 1) ? undefined : line),
      at: ({ job, request }) => {
        if (!removing(w, "z.txt", job, request) || foreign) return;
        foreign = request!.staged as string;
        named = request!.file;
        if (existsSync(foreign)) unlinkSync(foreign);
        writeFileSync(foreign, SOMEONE);
      },
    });
    const got = await (await batched(w, b.run)).writing;
    expect(got).toMatchObject({ kind: "undone", error: expect.stringContaining(NO_ANSWER), changed: [] });
    expect(b.events.indexOf("killed")).toBeLessThan(b.events.indexOf("unstage"));
    expect([foreign !== "", named, existsSync(foreign), tmpIn(w.target)]).toEqual([true, undefined, false, []]);
    expect(logRowsOf(w).at(-1)).toBe("undone");
  });

  it("pins known limit L2: the same for a name the box could not make a file at for another reason", async () => {
    const w = changed({ "a.txt": "a\n", "z.txt": "z\n" });
    let foreign = "";
    let named: unknown = "unset";
    const b = batchBox({
      program: forPut(fault("z.txt.tachikoma-restore", "create")),
      at: ({ job, request }) => {
        if (!removing(w, "z.txt", job, request) || foreign) return;
        foreign = request!.staged as string;
        named = request!.file;
        writeFileSync(foreign, SOMEONE);
      },
    });
    const got = await (await batched(w, b.run)).writing;
    expect(got).toMatchObject({ kind: "undone", changed: [] });
    expect((got as { error: string }).error).toBe(`EACCES: permission denied, open '${foreign}'`);
    expect(b.events.indexOf("killed")).toBeLessThan(b.events.indexOf("unstage"));
    expect([foreign !== "", named, existsSync(foreign), tmpIn(w.target)]).toEqual([true, undefined, false, []]);
    expect(logRowsOf(w).at(-1)).toBe("undone");
  });

  it("pins known limit L2: the same for a file the box made and then failed on without giving its identity, and files someone put at the later names are still there", async () => {
    const w = changed({ "a.txt": "a\n", "m.txt": "m\n", "x.txt": "x\n", "z.txt": "z\n" });
    w.writer("m.txt", big(0x6d));
    const later: string[] = [];
    let foreign = "";
    let named: unknown = "unset";
    const b = batchBox({
      program: forPut(fault("m.txt.tachikoma-restore", "write, no identity")),
      at: ({ job, request }) => {
        if (job === "putMany") {
          for (const rel of ["x.txt", "z.txt"]) later.push(stagedOf(w, rel));
          for (const f of later) writeFileSync(f, SOMEONE);
        }
        if (!removing(w, "m.txt", job, request) || foreign) return;
        foreign = request!.staged as string;
        named = request!.file;
        unlinkSync(foreign);
        writeFileSync(foreign, SOMEONE);
      },
    });
    const got = await (await batched(w, b.run)).writing;
    expect(got).toMatchObject({ kind: "undone", error: "ENOSPC: no space left on device, write", changed: [] });
    expect(records(b.events)).toEqual(["record 0", "record 1"]);
    expect([foreign !== "", named, existsSync(foreign)]).toEqual([true, undefined, false]);
    expect(later.map((f) => readFileSync(f, "utf8"))).toEqual([SOMEONE, SOMEONE]);
    expect(tmpIn(w.target).sort()).toEqual(later.map((f) => path.relative(w.target, f)).sort());
    expect(logRowsOf(w).at(-1)).toBe("undone");
  });

  for (const how of ["a host source failure", "a broken stream"] as const) {
    it(`a stop that cannot reach the box, after ${how}: no removal is sent, the workspace says the box stopped, the merge ends not undone, and the log holds every temporary name and no undone row`, async () => {
      const w = changed({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
      const b = batchBox({
        // After a.txt's answer: b.txt's source fails once its turn comes, or the answer is kept back, the call ended.
        answer: (line) => {
          if (!isFor(line, 0)) return line;
          if (how === "a broken stream") return undefined;
          folderFor(w, "b.txt");
          return line;
        },
        kill: () => "fail",
      });
      const asked: string[] = [];
      const { box, writing } = await batched(w, b.run, undefined, noting(asked));
      const got = await writing;
      expect(got).toMatchObject({ kind: "notUndone", undoError: expect.stringContaining("The stop could not reach the box") });
      expect(asked).toEqual([]);
      expect(b.events.slice(b.events.indexOf("kill failed") + 1)).toEqual([]);
      expect(b.jobs()).not.toContain("unstage");
      const before = b.events.length;
      await expect(box.look(w.at("a.txt"))).rejects.toThrow("The stop could not reach the box");
      expect(b.events.length).toBe(before);
      const log = await readLog(path.join(w.folder, "merge-1.jsonl"));
      expect([log.ended, log.files.map((f) => f.staged !== undefined)]).toEqual([undefined, [true, true, true]]);
      expect(logRowsOf(w).filter((r) => r === "undone" || r.startsWith("undo"))).toEqual([]);
      // Release 12d plan, step 9: and every answer the box gave: a.txt's, unless it was kept back.
      expect(log.files.map((f) => f.answer)).toEqual([how === "a broken stream" ? undefined : "made", undefined, undefined]);
    });
  }

  it("the log's order holds: every file's row, then every name, then, per file, its after row before its own go", async () => {
    const w = copyWorld({ "a.txt": "a\n", "gone.txt": "bye\n" });
    w.writer("a.txt", "a, changed\n");
    w.writer("new/c.txt", "c\n");
    unlinkSync(path.join(w.work, "gone.txt"));
    const seen: Record<string, string[]> = {};
    const order = ["gone.txt", "a.txt", "new/c.txt"];
    const b = batchBox({
      record: (n) => void (seen[`record ${n}`] = logRowsOf(w)),
      go: (k) => void (seen[`go ${k}`] = logRowsOf(w)),
    });
    expect(await (await batched(w, b.run)).writing).toMatchObject({ kind: "done" });
    const names = ["merge", "file gone.txt", "file a.txt", "file new/c.txt", "stream", "staged a.txt", "staged new/c.txt"];
    // Both files with bytes in the one bytes call, each record sent once every name is logged and before any after row,
    // and the second once the first's answer is logged (release 12d plan, step 9).
    expect(b.jobs().filter((j) => j === "putMany")).toEqual(["putMany"]);
    expect([seen["record 0"], seen["record 1"]]).toEqual([names, [...names, "answer a.txt"]]);
    for (const [k, rel] of order.entries()) {
      expect(seen[`go ${k}`]).toEqual([...names, "answer a.txt", "answer new/c.txt", ...order.slice(0, k + 1).map((r) => `after ${r}`)]);
      expect(seen[`go ${k}`]!.at(-1)).toBe(`after ${rel}`);
    }
    expect(logRowsOf(w).at(-1)).toBe("done");
  });

  // Release 12d plan, step 9: the log of a merge whose bytes go in one stream: the stream's marker, flushed before the
  // first name; each file's answer from the box, kept for the undo first, then written and flushed before the next file's
  // record is sent; none for a name the box could not make (Q6). The log's handles are watched by `trace` (above).
  describe("its log: the stream's marker and each answer (release 12d plan, step 9)", () => {
    const row = (r: string, n = 1) => [`write ${n} ${r}`, `flush ${n}`, `flushed ${n}`];
    const watched = (w: CopyWorld) => {
      trace.watch(path.join(w.folder, "merge-1.jsonl"));
      return w;
    };
    // A merge's answer rows, as written, without their kind.
    const answersOf = (w: CopyWorld) =>
      readFileSync(path.join(w.folder, "merge-1.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { row: string; path: string; answer: string; sha256?: string })
        .filter((r) => r.row === "answer")
        .map(({ row: _row, ...rest }) => rest);
    const abc = () => watched(changed({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" }));

    it("the marker is flushed before the first name is written", async () => {
      const w = watched(changed({ "a.txt": "a\n", "b.txt": "b\n" }));
      expect(await (await batched(w, batchBox().run)).writing).toMatchObject({ kind: "done" });
      const at = trace.state.events.indexOf("write 1 stream");
      expect(trace.state.events.slice(at - 3, at + 4)).toEqual([...row("file b.txt"), ...row("stream"), "write 1 staged a.txt"]);
    });

    it("each answer is written and flushed before the next file's position is sent: with an answer's flush held open, nothing more is sent", async () => {
      const w = abc();
      let release!: () => void;
      trace.state.hold = { row: "answer a.txt", until: new Promise<void>((resolve) => (release = resolve)) };
      const b = batchBox();
      const { writing } = await batched(w, b.run);
      try {
        await until(() => trace.state.events.includes("held 1"), "the answer's flush");
        await pause();
        expect([records(b.events), trace.state.events.at(-1)]).toEqual([["record 0"], "held 1"]);
      } finally {
        release();
      }
      expect(await writing).toMatchObject({ kind: "done" });
      expect(records(b.events)).toEqual(["record 0", "record 1", "record 2"]);
      const at = trace.state.events.indexOf("held 1");
      expect(trace.state.events.slice(at - 2, at + 2)).toEqual(["write 1 answer a.txt", "flush 1", "held 1", "flushed 1"]);
    });

    for (const at of ["answer b.txt", "answer c.txt"] as const) {
      for (const way of ["an answer row written only in part", "an answer row whose flush fails"] as const) {
        it(`${way} stops the stream, at ${at === "answer c.txt" ? "the last file's" : "a file's"} answer: no later file is sent and the merge is undone`, async () => {
          const w = abc();
          const was = state(w.target);
          if (way === "an answer row whose flush fails") trace.state.sync = at;
          else trace.state.writes[at] = ["part", "refuse"];
          const b = batchBox();
          const got = await (await batched(w, b.run)).writing;
          expect(got).toMatchObject({ kind: "undone", error: "the disk refused it", changed: [] });
          expect(records(b.events)).toEqual(at === "answer b.txt" ? ["record 0", "record 1"] : ["record 0", "record 1", "record 2"]);
          expect(b.jobs().filter((j) => j === "checkMany" || j === "finish")).toEqual([]);
          expect([state(w.target), logRowsOf(w).at(-1)]).toEqual([was, "undone"]);
        });
      }
    }

    it("ownership is kept before the row is written: with the answer's row failing and the staged file replaced by another before the undo, the replacement is left", async () => {
      const w = abc();
      trace.state.writes["answer b.txt"] = ["refuse"];
      const held = path.join(w.dir, "second-name");
      let foreign = "";
      const b = batchBox({
        at: ({ job, request }) => {
          if (!removing(w, "b.txt", job, request) || foreign) return;
          foreign = request!.staged as string;
          // A second name keeps the box's file, and so its number, in use (as "a part-written file replaced by another
          // before the undo is left" above).
          linkSync(foreign, held);
          unlinkSync(foreign);
          writeFileSync(foreign, SOMEONE);
        },
      });
      const got = await (await batched(w, b.run)).writing;
      expect(got).toMatchObject({ kind: "undone", error: "the disk refused it", changed: [] });
      expect([foreign !== "", readFileSync(foreign, "utf8"), tmpIn(w.target)]).toEqual([true, SOMEONE, [path.relative(w.target, foreign)]]);
      expect(logRowsOf(w).at(-1)).toBe("undone");
    });

    it("logs made with its hash, taken, failed with the written hash for a wrong hash, failed with no hash for a write failure with an identity, failed with no hash for a write failure with no identity (the name still held as sent), and no row for a file the box could not make", async () => {
      const made = (rel: string) => ({ path: rel, answer: "made", sha256: sha(`${rel}, changed\n`) });
      const az = () => changed({ "a.txt": "a\n", "z.txt": "z\n" });
      const clean = az();
      expect(await (await batched(clean, batchBox().run)).writing).toMatchObject({ kind: "done" });
      expect(answersOf(clean)).toEqual([made("a.txt"), made("z.txt")]);
      // Taken: someone's file at z.txt's name.
      const taken = az();
      const t = batchBox({ at: ({ job }) => void (job === "putMany" && writeFileSync(stagedOf(taken, "z.txt"), SOMEONE)) });
      expect(await (await batched(taken, t.run)).writing).toMatchObject({ kind: "undone", error: expect.stringContaining("EEXIST") });
      expect(answersOf(taken)).toEqual([made("a.txt"), { path: "z.txt", answer: "taken" }]);
      // A wrong hash: z.txt's source changed after the check.
      const wrong = az();
      const h = batchBox({ at: ({ job }) => void (job === "putMany" && writeFileSync(path.join(wrong.work, "z.txt"), "z, changed again\n")) });
      expect(await (await batched(wrong, h.run)).writing).toMatchObject({ kind: "undone", error: "the box's swap skipped it (staged)" });
      expect(answersOf(wrong)).toEqual([made("a.txt"), { path: "z.txt", answer: "failed", sha256: sha("z, changed again\n") }]);
      // A write failing after some bytes, the identity readable or not.
      for (const how of ["write", "write, no identity"] as const) {
        const w = changed({ "a.txt": "a\n", "m.txt": "m\n", "z.txt": "z\n" });
        w.writer("m.txt", big(0x6d));
        let named: unknown = "unset";
        const f = batchBox({ program: forPut(fault("m.txt.tachikoma-restore", how)), at: ({ job, request }) => void (removing(w, "m.txt", job, request) && (named = request!.file)) });
        expect(await (await batched(w, f.run)).writing).toMatchObject({ kind: "undone", error: "ENOSPC: no space left on device, write" });
        expect(answersOf(w)).toEqual([made("a.txt"), { path: "m.txt", answer: "failed" }]);
        // Removed by the identity the box gave; with none, by its name, the name still held as sent.
        if (how === "write") expect(named).toMatch(IDENTITY);
        else expect(named).toBeUndefined();
      }
      // Not made: z.txt's create failing for another reason than a name taken.
      const notMade = az();
      const n = batchBox({ program: forPut(fault("z.txt.tachikoma-restore", "create")) });
      expect(await (await batched(notMade, n.run)).writing).toMatchObject({ kind: "undone", error: expect.stringContaining("EACCES") });
      expect(answersOf(notMade)).toEqual([made("a.txt")]);
    });

    it("a merge of one changed file through a box goes the batched way: its log has the marker and one answer", async () => {
      const w = changed({ "a.txt": "a\n" });
      const b = batchBox();
      expect(await (await batched(w, b.run)).writing).toMatchObject({ kind: "done" });
      expect(b.jobs()).toContain("putMany");
      expect(logRowsOf(w)).toEqual(["merge", "file a.txt", "stream", "staged a.txt", "answer a.txt", "after a.txt", "done"]);
    });

    const unstreamed: [string, (t: TestContext) => Promise<{ log: string; jobs?: string[] }>][] = [
      [
        "a batch of deletes",
        async () => {
          const w = copyWorld({ "d1.txt": "1\n", "d2.txt": "2\n" });
          for (const n of ["d1", "d2"]) unlinkSync(path.join(w.work, `${n}.txt`));
          const b = batchBox();
          expect(await (await batched(w, b.run)).writing).toMatchObject({ kind: "done" });
          return { log: path.join(w.folder, "merge-1.jsonl"), jobs: b.jobs() };
        },
      ],
      [
        "a case-only rename through a box",
        async (t) => {
          const w = copyWorld({ "Readme.md": "hello\n" });
          if (!w.manifest.ignoresCase) t.skip("this test's folder does not ignore letter case");
          renameSync(path.join(w.work, "Readme.md"), path.join(w.work, "README.md"));
          const { got } = await write(w, "box");
          expect(got).toMatchObject({ kind: "done" });
          return { log: logOf(got) };
        },
      ],
      ...(["box, one at a time", "host"] as const).map((via): (typeof unstreamed)[number] => [
        via === "host" ? "a write on the host" : "a box without the batched jobs",
        async () => {
          const w = copyWorld({ "a.txt": "a\n" });
          w.writer("a.txt", "a, changed\n");
          w.writer("new/c.txt", "c\n");
          const { got } = await write(w, via);
          expect(got).toMatchObject({ kind: "done" });
          return { log: logOf(got) };
        },
      ]),
    ];
    for (const [name, how] of unstreamed) {
      it(`${name} logs no marker and no answer`, async (t) => {
        const { log, jobs } = await how(t);
        // The batch of deletes went the batched way, with no bytes call.
        if (jobs) expect([jobs.includes("startMany"), jobs.includes("putMany")]).toEqual([true, false]);
        expect(rows(log).filter((r) => r === "stream" || r.startsWith("answer"))).toEqual([]);
        expect(rows(log).at(-1)).toBe("done");
      });
    }
  });
});

// The fast-merge plan, step 10b: a batched write holds its log open, one open and one close, every row still flushed
// before its step; the "done" row, the undo and everything after the write use addRow, one open and close a row. The
// log's handles are watched by `trace` (above); handle 1 is the batched write's, as startLog writes its first row under
// another name.
describe("the merge log held open for a batched write (the fast-merge plan, step 10b)", () => {
  const three = () => {
    const w = copyWorld({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
    for (const n of ["a", "b", "c"]) w.writer(`${n}.txt`, `${n}, changed\n`);
    trace.watch(path.join(w.folder, "merge-1.jsonl"));
    return w;
  };
  const abc = (w: CopyWorld) => ["a.txt", "b.txt", "c.txt"].map((rel) => read(w, rel));
  // A row written and flushed on handle `n`.
  const row = (r: string, n = 1) => [`write ${n} ${r}`, `flush ${n}`, `flushed ${n}`];
  // The box's steps that rows come before, put in the trace's timeline: start many, the bytes call, each go.
  const marked = (more: BoxHooks = {}): BoxHooks => {
    return {
      ...more,
      at: (call) => {
        if (call.job === "startMany") trace.state.events.push("box startMany");
        if (call.job === "putMany") trace.state.events.push("box putMany");
        return more.at?.(call);
      },
      go: (k, nth) => {
        trace.state.events.push(`go ${k}`);
        more.go?.(k, nth);
      },
    };
  };
  // Each handle's own events, by its number.
  const byHandle = () => {
    const by = new Map<number, string[]>();
    for (const e of trace.state.events) {
      const n = /^(open|write|flush|flushed|cut|close|closed) (\d+)/.exec(e)?.[2];
      if (n !== undefined) by.set(Number(n), [...(by.get(Number(n)) ?? []), e]);
    }
    return by;
  };
  const count = (e: string) => trace.state.events.filter((x) => x === e).length;

  it("opens the log for writing as often for a small list as for a larger one: once held, once for the done row", async () => {
    const small = copyWorld({ "a.txt": "a\n", "gone.txt": "bye\n" });
    small.writer("a.txt", "a, changed\n");
    small.writer("new/c.txt", "c\n");
    unlinkSync(path.join(small.work, "gone.txt"));
    trace.watch(path.join(small.folder, "merge-1.jsonl"));
    expect(await (await batched(small, batchBox().run)).writing).toMatchObject({ kind: "done" });
    const s = trace.state.events.filter((e) => e.startsWith("open ")).length;
    const large = copyWorld({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n", "g1.txt": "1\n", "g2.txt": "2\n" });
    for (const n of ["a", "b", "c"]) large.writer(`${n}.txt`, `${n}, changed\n`);
    for (const n of ["d", "e", "f", "g"]) large.writer(`new/${n}.txt`, `${n}\n`);
    for (const n of ["g1", "g2"]) unlinkSync(path.join(large.work, `${n}.txt`));
    trace.watch(path.join(large.folder, "merge-1.jsonl"));
    expect(await (await batched(large, batchBox().run)).writing).toMatchObject({ kind: "done" });
    const l = trace.state.events.filter((e) => e.startsWith("open ")).length;
    expect([s, l]).toEqual([2, 2]);
  });

  it("has each row's flush finished before its step goes: the first rows before start many, the names before the first bytes, each after row before its go; closed before the done row", async () => {
    const w = three();
    trace.state.slow = RETRY_PAUSE_MS;
    const seen: Record<string, string[]> = {};
    const b = batchBox(
      marked({
        at: ({ job }) => {
          if (job === "startMany") seen.start = logRowsOf(w);
          if (job === "putMany") seen.bytes = logRowsOf(w);
        },
      }),
    );
    expect(await (await batched(w, b.run)).writing).toMatchObject({ kind: "done" });
    expect(trace.state.events).toEqual([
      "open 1",
      ...row("file a.txt"),
      ...row("file b.txt"),
      ...row("file c.txt"),
      "box startMany",
      ...row("stream"),
      ...row("staged a.txt"),
      ...row("staged b.txt"),
      ...row("staged c.txt"),
      "box putMany",
      ...row("answer a.txt"),
      ...row("answer b.txt"),
      ...row("answer c.txt"),
      ...row("after a.txt"),
      "go 0",
      ...row("after b.txt"),
      "go 1",
      ...row("after c.txt"),
      "go 2",
      "close 1",
      "closed 1",
      "open 2",
      ...row("done", 2),
      "close 2",
      "closed 2",
    ]);
    // Read by the test's own handle while the write held the log.
    const firsts = ["merge", "file a.txt", "file b.txt", "file c.txt"];
    expect([seen.start, seen.bytes]).toEqual([firsts, [...firsts, "stream", "staged a.txt", "staged b.txt", "staged c.txt"]]);
  });

  for (const [at, step] of [
    ["file b.txt", "box startMany"],
    ["staged b.txt", "box putMany"],
    ["after b.txt", "go 1"],
  ] as const) {
    for (const way of ["is written in part and then refused", "has its flush refused"] as const) {
      it(`never sends ${step} when ${at}'s row ${way}, and undoes the write with the row's error`, async () => {
        const w = three();
        const was = state(w.target);
        if (way === "has its flush refused") trace.state.sync = at;
        else trace.state.writes[at] = ["part", "refuse"];
        let atClose: (string | undefined)[] = [];
        trace.state.closing = (n) => void (n === 1 && (atClose = abc(w)));
        const got = await (await batched(w, batchBox(marked()).run)).writing;
        expect(got).toMatchObject({ kind: "undone", error: "the disk refused it", changed: [] });
        expect(trace.state.events).not.toContain(step);
        // At the close, before the undo: only a.txt moved when b.txt's after row failed, none before.
        expect(atClose).toEqual(at === "after b.txt" ? ["a, changed\n", "b\n", "c\n"] : ["a\n", "b\n", "c\n"]);
        if (at === "after b.txt") expect(trace.state.events).toContain("go 0");
        expect(trace.state.events.indexOf("closed 1")).toBeLessThan(trace.state.events.indexOf("read"));
        expect([state(w.target), logRowsOf(w).at(-1)]).toEqual([was, "undone"]);
      });
    }
  }

  // Each way a batched write ends, with its own result: in each, the held log is opened once and closed once, its close
  // finished before the done row's open or the undo's first read; the undo's rows are added one handle a row.
  const pick = (w: CopyWorld, request: Record<string, unknown> | undefined) =>
    (request?.files as { staged: { path: string } }[]).map((f) => f.staged.path).find((p) => path.basename(p).startsWith("b.txt."))!;
  const endings: [string, (w: CopyWorld) => { hooks?: BoxHooks; step?: MergeStep }, "done" | "undone" | "notUndone"][] = [
    ["a clean merge", () => ({}), "done"],
    [
      "a skip at b.txt",
      (w) => ({ hooks: { at: ({ job, request }) => void (job === "checkMany" && writeFileSync(pick(w, request), "B, CHANGED\n", { flag: "r+" })) } }),
      "undone",
    ],
    ["a lost finish reply settled as moved", () => ({ hooks: { cut: { at: 1, answer: false } } }), "done"],
    ["a lost finish reply settled as not moved", () => ({ hooks: { cut: { at: 0, answer: true } } }), "undone"],
    ["start many's answer lost", () => ({ hooks: { at: ({ job }) => (job === "startMany" ? { out: () => "" } : undefined) } }), "undone"],
    ["the finish's kill that could not run", () => ({ hooks: { hold: { job: "finish", call: "rename", nth: 2 }, kill: () => "fail" } }), "notUndone"],
    ...(["announced", "named", "read", "moved"] as const).map((at): (typeof endings)[number] => [`the step hook throwing at b.txt's ${at}`, () => ({ step: failAt("b.txt", at) }), "undone"]),
  ];
  for (const [name, how, kind] of endings) {
    it(`opens and closes the held log once, closed before the log is next touched: ${name}`, async () => {
      const w = three();
      const was = state(w.target);
      const { hooks, step } = how(w);
      const b = batchBox(hooks);
      const got = await (await batched(w, b.run, step)).writing;
      expect(got.kind).toBe(kind);
      expect([count("open 1"), count("close 1"), count("closed 1")]).toEqual([1, 1, 1]);
      // Handle 1 carried every row of the write: at least b.txt's row and the one before it.
      expect(byHandle().get(1)!.filter((e) => e.startsWith("write ")).length).toBeGreaterThan(1);
      if (kind === "done") expect(trace.state.events.filter((e) => e.startsWith("open ")).length).toBe(2);
      const after = trace.state.events.slice(trace.state.events.indexOf("closed 1") + 1);
      expect(after.find((e) => e === "read" || e.startsWith("open "))).toBe(kind === "done" ? "open 2" : "read");
      // One handle a row after the batched write's: the done row, or the undo's rows one at a time.
      for (const [n, own] of byHandle()) if (n > 1) expect(own.filter((e) => e.startsWith("write ")).length).toBe(1);
      const log = await readLog(path.join(w.folder, "merge-1.jsonl"));
      if (kind === "done") {
        expect([log.ended, abc(w)]).toEqual(["done", ["a, changed\n", "b, changed\n", "c, changed\n"]]);
        if (name.includes("moved")) expect(b.jobs().filter((j) => j === "finish")).toEqual(["finish", "finish"]);
      } else if (kind === "undone") expect([log.ended, state(w.target)]).toEqual(["undone", was]);
      else {
        // The sandbox off: the undo's first box call is never sent; the log keeps every row written, and no last row.
        expect(b.events.slice(b.events.indexOf("kill failed") + 1)).toEqual([]);
        expect([log.ended, logRowsOf(w)]).toEqual([
          undefined,
          ["merge", "file a.txt", "file b.txt", "file c.txt", "stream", "staged a.txt", "staged b.txt", "staged c.txt", "answer a.txt", "answer b.txt", "answer c.txt", "after a.txt", "after b.txt"],
        ]);
      }
    });
  }

  // Limit L10: the one close comes after every file's move, so a refused close undoes them all.
  it("undoes every file, all of them moved, when the held log's one close is refused after a clean write", async () => {
    const w = three();
    const was = state(w.target);
    trace.state.close = 1;
    let atClose: { files: (string | undefined)[]; rows: string[] } | undefined;
    trace.state.closing = (n) => void (n === 1 && (atClose = { files: abc(w), rows: logRowsOf(w) }));
    const got = await (await batched(w, batchBox().run)).writing;
    expect(atClose).toEqual({ files: ["a, changed\n", "b, changed\n", "c, changed\n"], rows: expect.not.arrayContaining(["done"]) });
    expect(got).toMatchObject({ kind: "undone", error: "the disk refused it", changed: [] });
    expect(state(w.target)).toEqual(was);
    // Each put back by today's undo, which logs its own rows for each.
    expect([[...new Set(logRowsOf(w).filter((r) => r.startsWith("undo ")))].sort(), logRowsOf(w).at(-1)]).toEqual([["undo a.txt", "undo b.txt", "undo c.txt"], "undone"]);
    expect(count("close 1")).toBe(1);
  });

  it("keeps the write's own error when the held log's close is refused too, and puts back the files before it", async () => {
    const w = three();
    const was = state(w.target);
    trace.state.close = 1;
    const got = await (await batched(w, batchBox().run, failAt("b.txt", "read"))).writing;
    expect(got).toMatchObject({ kind: "undone", error: "the disk is full", changed: [] });
    expect([state(w.target), logRowsOf(w).at(-1), count("close 1")]).toEqual([was, "undone", 1]);
  });

  // Run on this PC: shows only that another process can read the log whole while the write holds it (limit L8).
  it("lets a second process read the held log whole, with every row written so far", async () => {
    const w = three();
    const log = path.join(w.folder, "merge-1.jsonl");
    let other = "";
    let open: boolean | undefined;
    const step: MergeStep = (at, rel) => {
      if (at !== "read" || rel !== "b.txt") return;
      open = trace.state.events.includes("open 1") && !trace.state.events.includes("close 1");
      other = execFileSync(process.execPath, ["-e", `process.stdout.write(require("node:fs").readFileSync(${JSON.stringify(log)}, "utf8"))`], { encoding: "utf8", windowsHide: true });
    };
    expect(await (await batched(w, batchBox().run, step)).writing).toMatchObject({ kind: "done" });
    expect(open).toBe(true);
    const named = other
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { row: string; path?: string })
      .map((r) => (r.path === undefined ? r.row : `${r.row} ${r.path}`));
    expect(named).toEqual(["merge", "file a.txt", "file b.txt", "file c.txt", "stream", "staged a.txt", "staged b.txt", "staged c.txt", "answer a.txt", "answer b.txt", "answer c.txt", "after a.txt", "after b.txt"]);
  });

  it("never holds the log open for the host's or the box's one-at-a-time writes: one row a handle", async () => {
    for (const via of ["host", "box, one at a time"] as const) {
      const w = copyWorld({ "a.txt": "a\n", "gone.txt": "bye\n" });
      w.writer("a.txt", "a, changed\n");
      w.writer("new/c.txt", "c\n");
      unlinkSync(path.join(w.work, "gone.txt"));
      trace.watch(path.join(w.folder, "merge-1.jsonl"));
      const { got } = await write(w, via);
      expect(got).toMatchObject({ kind: "done" });
      const all = [...byHandle()];
      expect(all.length).toBe(rows(logOf(got)).length - 1);
      for (const [n, own] of all) expect(own).toEqual([`open ${n}`, own[1], `flush ${n}`, `flushed ${n}`, `close ${n}`, `closed ${n}`]);
    }
  });

  // An outcome, not proof of the close: Node lets a folder go while a file in it is held open.
  it("leaves the writer's folder removable whole straight after the write returns, clean and failed", async () => {
    for (const step of [undefined, failAt("b.txt", "read")]) {
      const w = three();
      const got = await (await batched(w, batchBox().run, step)).writing;
      expect(got.kind).toBe(step ? "undone" : "done");
      rmSync(w.folder, { recursive: true });
      expect(existsSync(w.folder)).toBe(false);
    }
  });
});
