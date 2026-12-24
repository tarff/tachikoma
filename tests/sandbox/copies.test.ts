import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { unlink } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { dropOnExit } from "../../src/clilib.js";
import { lockFolder, loopsDir, makeAndTake, readHolder, recordFolder } from "../../src/core/loopLock.js";
import { recordFile } from "../../src/core/loopRecord.js";
import type { Holder } from "../../src/core/loopText.js";
import { visible } from "../../src/core/permissions.js";
import { mergeUnderWay } from "../../src/core/writerText.js";
import { commandEnv, system32 } from "../../src/exec/env.js";
import type { DockerRun } from "../../src/sandbox/docker.js";
import { applyChange, toReview } from "../../src/sandbox/apply.js";
import { appliedSomething, boxCheck, copyOfLoop, dropIfNothing, retireCopy, type ReviewIo, reviewCommand } from "../../src/sandbox/copies.js";
import { mergeLockFile } from "../../src/sandbox/mergeLock.js";
import { keep, recoverWriters, removeWriter, writerCopy } from "../../src/sandbox/writerCopy.js";
import { copyLock, type Manifest, removeCopy } from "../../src/sandbox/snapshot.js";
import type { Done, ReviewEnd } from "../../src/tui/Review.js";
import { removeTree, shortName, tempDir } from "../helpers.js";

// Told of each path statSync is asked about, each renameSync puts in place, each folder readdirSync lists and each file
// readFileSync reads, before the real call; the tests of a loop's copy use them. A throw comes out as the call's own.
const calls = vi.hoisted(() => ({ stat: (_: string) => {}, rename: (_: string) => {}, list: (_: string) => {}, read: (_: string) => {} }));
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const statSync = (...args: Parameters<typeof real.statSync>) => {
    calls.stat(String(args[0]));
    return real.statSync(...args);
  };
  const renameSync = (...args: Parameters<typeof real.renameSync>) => {
    calls.rename(String(args[1]));
    return real.renameSync(...args);
  };
  const readdirSync = (...args: Parameters<typeof real.readdirSync>) => {
    calls.list(String(args[0]));
    return real.readdirSync(...args);
  };
  const readFileSync = (...args: Parameters<typeof real.readFileSync>) => {
    calls.read(String(args[0]));
    return real.readFileSync(...args);
  };
  return { ...real, statSync, renameSync, readdirSync, readFileSync };
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const ok = (out = "") => ({ code: 0, out, err: "" });
const BUSY = (name: string) => `The copy ${name} is still in use by a running Tachikoma session; review it after that session ends.`;
const ASKED = "Discard the copy and every change in it? [y/n]";

// A test's own data folder, with copies made by hand as the snapshot leaves them (base/, work/, manifest.json in
// copies/<name>/), as tests/tui/review.test.tsx makes one, so no folder is made private; and a project per copy.
function world() {
  const dir = realpathSync.native(tempDir("tachi-copies-"));
  const data = path.join(dir, "data");
  mkdirSync(path.join(data, "copies"), { recursive: true });
  // A copy named `name` of a project holding `tree`, made at `at`, by the session process `pid`; `changed` is what the
  // box wrote in work/ since.
  const copy = (name: string, tree: Record<string, string>, opts: { at?: string; pid?: number; changed?: Record<string, string> } = {}) => {
    const root = path.join(dir, `project-${name}`);
    const folder = path.join(data, "copies", name);
    const manifest: Manifest = { session: name, pid: opts.pid ?? 0, root, at: opts.at ?? new Date().toISOString(), entries: Object.create(null), leftOut: [] };
    for (const where of [root, path.join(folder, "base"), path.join(folder, "work")]) mkdirSync(where, { recursive: true });
    for (const [rel, text] of Object.entries(tree)) {
      for (const where of [root, path.join(folder, "base"), path.join(folder, "work")]) writeFileSync(path.join(where, rel), text);
      const st = lstatSync(path.join(folder, "work", rel));
      manifest.entries[rel] = { type: "file", sha256: sha(text), exec: false, size: st.size, mtimeMs: st.mtimeMs };
    }
    for (const [rel, text] of Object.entries(opts.changed ?? {})) writeFileSync(path.join(folder, "work", rel), text);
    writeFileSync(path.join(folder, "manifest.json"), JSON.stringify(manifest));
    return { root, folder, manifest };
  };
  return { dir, data, copy };
}

// What the command said, and the copies it opened; `answer` is the discard question's, undefined for no terminal.
// Docker is a stand-in that has no box unless the test gives one, and git's settings read as none.
function io(data: string, opts: { answer?: boolean; run?: DockerRun; terminal?: boolean; gitFails?: boolean } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const opened: string[] = [];
  const terminal = opts.terminal ?? opts.answer !== undefined;
  const given: ReviewIo = {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    data,
    run: opts.run ?? (async () => ok()),
    gitSettings: async () => {
      if (opts.gitFails) throw new Error("git was ended by SIGKILL");
      return undefined;
    },
    ...(terminal
      ? {
          ask: async (q: string) => (asked.push(q), opts.answer === true),
          // A writer's copy, drawn read-only (release 12b plan, step 32), is marked so; copy mode's never is.
          open: async (copy, _protection, readOnly): Promise<ReviewEnd> => {
            opened.push(readOnly ? `${copy.session} (read-only)` : copy.session);
            return { how: "later", outcomes: [], removed: false, lines: [`The copy is kept; tachi review ${copy.session} opens it again.`] };
          },
        }
      : {}),
  };
  return { io: given, out, err, asked, opened };
}

// A pid no process has: a child that has exited.
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = child.pid!;
  await new Promise((resolve) => child.on("exit", resolve));
  return pid;
}

// A stand-in for a running session's process: a sleeping node the test kills by its own pid at the end.
function liveSession(): number {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: "ignore" });
  onTestFinished(() => void child.kill());
  return child.pid!;
}

// A stand-in Docker holding the boxes `boxes` (id: running?) of the session given, removed by `rm -f` unless `stuck`.
// `writers`: which of them are writers' boxes, by the id each is labelled with (release 12b plan, step 26; A9), which a
// listing filtered on that label gives alone.
function dockerWith(boxes: Record<string, boolean>, stuck = false, writers: Record<string, string> = {}) {
  const calls: string[][] = [];
  const run: DockerRun = async (args) => {
    calls.push(args);
    const ids = Object.keys(boxes);
    const one = args.find((a) => a.startsWith("label=tachikoma.subagent="))?.slice("label=tachikoma.subagent=".length);
    const labelled = (id: string) => (one !== undefined ? writers[id] === one : !args.includes("label=tachikoma.subagent") || id in writers);
    if (args[0] === "ps") return ok(ids.filter((id) => (args.includes("-a") || boxes[id]) && labelled(id)).map((id) => `${id}\n`).join(""));
    if (args[0] === "rm" && !stuck) for (const id of args.slice(2)) delete boxes[id];
    return ok();
  };
  return { run, calls };
}

const when = (iso: string) => {
  const d = new Date(iso);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
};

describe("tachi review's list", () => {
  it("says when no copies are waiting, with no copies folder and with an empty one", async () => {
    const w = world();
    for (const data of [w.data, path.join(w.dir, "never-made")]) {
      const r = io(data);
      expect(await reviewCommand([], r.io)).toBe(0);
      expect(r.out).toEqual(["No copies are waiting."]);
    }
  });

  it("lists each copy, oldest first, with its project folder, when it was made and its changes, leaving out a half-made one and the locks", async () => {
    const w = world();
    const later = w.copy("s-later", { "a.txt": "made-up a\n", "b.txt": "made-up b\n" }, { at: "2026-11-05T03:04:00.000Z", changed: { "a.txt": "edited\n", "c.txt": "new\n" } });
    const earlier = w.copy("s-earlier", { "a.txt": "made-up a\n" }, { at: "2026-11-04T01:02:00.000Z" });
    mkdirSync(path.join(w.data, "copies", "s-half", "work"), { recursive: true }); // a snapshot stopped before its manifest
    mkdirSync(path.join(w.data, "copies", "s-bad"));
    writeFileSync(path.join(w.data, "copies", "s-bad", "manifest.json"), "{ not json");
    writeFileSync(path.join(w.data, "copies", "s-later.lock"), "1"); // a lock beside a copy (snapshot.ts, copyLock)
    const r = io(w.data);
    expect(await reviewCommand([], r.io)).toBe(0);
    expect(r.out).toEqual([
      "Copies waiting for review (tachi review <name> opens one):",
      `  s-earlier  ${earlier.root}  ${when(earlier.manifest.at)}  0 changes`,
      `  s-later  ${later.root}  ${when(later.manifest.at)}  2 changes`,
    ]);
  });

  it("lists a crash's copy, whose session process is gone, and counts one change as one", async () => {
    const w = world();
    const c = w.copy("s-crash", { "a.txt": "made-up a\n" }, { pid: await deadPid(), changed: { "a.txt": "edited\n" } });
    const r = io(w.data);
    expect(await reviewCommand([], r.io)).toBe(0);
    expect(r.out[1]).toBe(`  s-crash  ${c.root}  ${when(c.manifest.at)}  1 change`);
  });

  it("leaves out the changes an earlier apply applied, as the review does", async () => {
    const w = world();
    const c = w.copy("s1", { "a.txt": "made-up a\n" }, { changed: { "a.txt": "edited\n", "b.txt": "new\n" } });
    writeFileSync(path.join(c.folder, "applied.jsonl"), `${JSON.stringify({ path: "b.txt", state: "pending", before: "", after: sha("new\n") })}\n${JSON.stringify({ path: "b.txt", state: "done" })}\n`);
    const r = io(w.data);
    await reviewCommand([], r.io);
    expect(r.out[1]).toMatch(/ 1 change$/);
  });

  it("says when a copy's changes cannot be read, and lists the next copy", async () => {
    const w = world();
    const broken = w.copy("s-a", { "a.txt": "made-up a\n" }, { at: "2026-11-04T01:02:00.000Z" });
    const next = w.copy("s-b", { "a.txt": "made-up a\n" }, { at: "2026-11-05T01:02:00.000Z" });
    await removeTree(path.join(broken.folder, "work"));
    const r = io(w.data);
    expect(await reviewCommand([], r.io)).toBe(0);
    expect(r.out[1]).toMatch(new RegExp(`^  s-a  .+  changes unreadable \\(ENOENT: `));
    expect(r.out[2]).toBe(`  s-b  ${next.root}  ${when(next.manifest.at)}  0 changes`);
  });

  // Release 7 design: "Nothing on the host opens a path in the box's folder while the box runs". The busy copy's work/
  // is gone, so reading it would say its changes are unreadable.
  it("does not read the changes of a copy whose box runs, saying it is in use, nor of one whose box cannot be removed", async () => {
    const w = world();
    const busy = w.copy("s-busy", { "a.txt": "made-up a\n" }, { at: "2026-11-04T01:02:00.000Z", pid: liveSession() });
    const stuck = w.copy("s-stuck", { "a.txt": "made-up a\n" }, { at: "2026-11-04T02:02:00.000Z", pid: await deadPid() });
    const free = w.copy("s-free", { "a.txt": "made-up a\n" }, { at: "2026-11-05T01:02:00.000Z", changed: { "a.txt": "edited\n" } });
    for (const c of [busy, stuck]) await removeTree(path.join(c.folder, "work"));
    const run: DockerRun = async (args) =>
      args[0] === "ps" && !args.includes("label=tachikoma.session=s-free") && !args.includes("label=tachikoma.subagent") ? ok("b0x\n") : ok();
    const r = io(w.data, { run });
    expect(await reviewCommand([], r.io)).toBe(0);
    expect(r.out.slice(1)).toEqual([
      `  s-busy  ${busy.root}  ${when(busy.manifest.at)}  ${BUSY("s-busy")}`,
      `  s-stuck  ${stuck.root}  ${when(stuck.manifest.at)}  The box could not be removed, so the copy was not reviewed.`,
      `  s-free  ${free.root}  ${when(free.manifest.at)}  1 change`,
    ]);
  });

  // One helper reads what a review lists, for the review (Review.tsx) and the count here alike.
  it("reads a copy's changes as the review lists them: less what git ignores and what an earlier apply applied", async () => {
    const w = world();
    const c = w.copy("s1", { "a.txt": "made-up a\n", ".gitignore": "*.log\n" }, { changed: { "a.txt": "edited\n", "b.txt": "new\n", "x.log": "log\n" } });
    writeFileSync(path.join(c.folder, "applied.jsonl"), `${JSON.stringify({ path: "b.txt", state: "pending", before: "", after: sha("new\n") })}\n${JSON.stringify({ path: "b.txt", state: "done" })}\n`);
    const got = await toReview(c.manifest, c.folder, "s1");
    expect(got.changes.map((ch) => ch.path)).toEqual(["a.txt"]);
    expect(got.ignored).toBe(1);
    expect(got.leftOut).toEqual([]);
  });

  it("says how to use it when given more than a name and --discard", async () => {
    const w = world();
    for (const args of [["a", "b"], ["a", "--discard", "x"], ["--discard"]]) {
      const r = io(w.data);
      expect(await reviewCommand(args, r.io)).toBe(1);
      expect(r.err).toEqual(["Usage: tachi review [<name> [--discard]]"]);
    }
  });
});

describe("tachi review <name>", () => {
  // Task 21's spec review: until the launch keeps the copy, once its box runs, the manifest has its holding name, so a
  // copy still launching is never listed, opened or discarded, and nothing of it is removed; then it is listed.
  it("leaves a copy still launching alone until the launch keeps it", async () => {
    const w = world();
    const c = w.copy("s1", { "a.txt": "made-up a\n" });
    renameSync(path.join(c.folder, "manifest.json"), path.join(c.folder, "manifest.pending.json"));
    const r = io(w.data);
    await reviewCommand([], r.io);
    expect(r.out).toEqual(["No copies are waiting."]);
    for (const args of [["s1"], ["s1", "--discard"]]) {
      const t = io(w.data, { answer: true });
      expect(await reviewCommand(args, t.io)).toBe(1);
      expect(t.err).toEqual(["No copy named s1 is waiting; tachi review lists them."]);
      expect(t.opened).toEqual([]);
    }
    expect(existsSync(path.join(c.folder, "manifest.pending.json"))).toBe(true);
    dropOnExit(c.folder, { on: () => {}, off: () => {} } as never)();
    const kept = io(w.data);
    await reviewCommand([], kept.io);
    expect(kept.out[1]).toMatch(/^  s1  /);
  });

  it("names a copy that is not waiting, and opens nothing, a path among them", async () => {
    const w = world();
    w.copy("s1", { "a.txt": "made-up a\n" });
    mkdirSync(path.join(w.data, "copies", "s-half"));
    for (const name of ["nope", "s-half", "..", "s1/../s1", "s1.lock"]) {
      const r = io(w.data, { answer: true });
      expect(await reviewCommand([name], r.io)).toBe(1);
      expect(r.err).toEqual([`No copy named ${name} is waiting; tachi review lists them.`]);
      expect(r.opened).toEqual([]);
    }
  });

  it("opens the copy, and prints the review's lines after", async () => {
    const w = world();
    w.copy("s1", { "a.txt": "made-up a\n" });
    const r = io(w.data, { terminal: true });
    expect(await reviewCommand(["s1"], r.io)).toBe(0);
    expect(r.opened).toEqual(["s1"]);
    expect(r.out).toEqual(["The copy is kept; tachi review s1 opens it again."]);
  });

  // Release 12b plan, step 32: a writer's kept copy of the same session is listed after it, and changes nothing here.
  it("lists and opens a copy-mode copy as before beside a writer's kept copy of its session", async () => {
    const w = world();
    const c = w.copy("s1", { "a.txt": "made-up a\n" }, { changed: { "a.txt": "changed a\n" } });
    const t2 = await writerCopy(c.root, { session: "s1", id: "t2", description: "fix it" }, w.data, { free: async () => Number.MAX_SAFE_INTEGER });
    if ("refused" in t2) throw new Error(t2.refused);
    await keep(t2.folder);
    const l = io(w.data);
    expect(await reviewCommand([], l.io)).toBe(0);
    expect(l.out.slice(0, 2)).toEqual(["Copies waiting for review (tachi review <name> opens one):", `  s1  ${c.root}  ${when(c.manifest.at)}  1 change`]);
    expect(l.out[2]).toMatch(/^  s1\/t2 \(fix it\)  .+  0 changes$/);
    const r = io(w.data, { terminal: true });
    expect(await reviewCommand(["s1"], r.io)).toBe(0);
    expect(r.opened).toEqual(["s1"]);
  });

  it("needs a terminal, opening nothing without one", async () => {
    const w = world();
    w.copy("s1", { "a.txt": "made-up a\n" });
    const r = io(w.data);
    expect(await reviewCommand(["s1"], r.io)).toBe(1);
    expect(r.err).toEqual(["tachi review s1 needs a terminal; with none, nothing is applied or discarded."]);
  });

  it("first says which files a half-done apply applied, and which it left changed in the folder since", async () => {
    const w = world();
    const c = w.copy("s1", { "a.txt": "made-up a\n", "b.txt": "made-up b\n", "c.txt": "made-up c\n" }, { changed: { "a.txt": "A\n", "b.txt": "B\n", "c.txt": "C\n" } });
    // a.txt applied and logged done; b.txt begun, swapped in, the crash before its done row; c.txt begun, then the user
    // edited it; and a half-written row, as a crash leaves.
    writeFileSync(path.join(c.root, "a.txt"), "A\n");
    writeFileSync(path.join(c.root, "b.txt"), "B\n");
    writeFileSync(path.join(c.root, "c.txt"), "the user's own\n");
    const row = (rel: string, before: string, after: string) => JSON.stringify({ path: rel, state: "pending", before: sha(before), after: sha(after) });
    const log = [row("a.txt", "made-up a\n", "A\n"), JSON.stringify({ path: "a.txt", state: "done" }), row("b.txt", "made-up b\n", "B\n"), row("c.txt", "made-up c\n", "C\n"), '{"path":"d'];
    writeFileSync(path.join(c.folder, "applied.jsonl"), log.join("\n"));
    const r = io(w.data, { terminal: true });
    let atOpen: string[] = [];
    r.io.open = async (copy) => {
      atOpen = [...r.out];
      return { how: "later", outcomes: [], removed: false, lines: [`The copy is kept; tachi review ${copy.session} opens it again.`] };
    };
    await reviewCommand(["s1"], r.io);
    expect(atOpen).toEqual([
      "An earlier apply of this copy applied: a.txt, b.txt",
      "Changed in your folder since an earlier apply began on it, so left as it is: c.txt",
    ]);
  });

  it("does not open without git's settings, and keeps the copy", async () => {
    const w = world();
    w.copy("s1", { "a.txt": "made-up a\n" });
    const r = io(w.data, { terminal: true, gitFails: true });
    expect(await reviewCommand(["s1"], r.io)).toBe(1);
    expect(r.opened).toEqual([]);
    expect(r.err).toEqual([
      "The review did not open: git's settings could not be read (git was ended by SIGKILL), so the hooks folders they name could not be protected.",
      "The copy is kept; tachi review s1 opens it again.",
    ]);
  });

  // Release 11 plan, step 17, part A: the review's outcomes reach the caller, which is told the project's folder after
  // a review that applied something: a change applied, or a conflict merged; a review stopped at a conflict's question
  // still counts when an earlier change was applied. "Later", a discard, and a review whose every change was skipped,
  // refused or failed tell it nothing.
  const ended = (outcomes: Done[], how: ReviewEnd["how"] = "applied"): ReviewEnd =>
    ({ how, outcomes, removed: false, lines: ["made-up summary"] });
  it.each([
    ["one change applied", [{ path: "a.txt", result: "applied" }]],
    ["a conflict merged", [{ path: "a.txt", result: "conflict", mergedTo: "a.txt.tachikoma-merge" }]],
    ["one applied, then stopped at a conflict's question",
      [{ path: "a.txt", result: "applied" }, { path: "b.txt", result: "conflict", why: "changed" }]],
  ] as [string, Done[]][])("tells the caller the project's folder after a review with %s", async (_what, outcomes) => {
    const w = world();
    const c = w.copy("s1", { "a.txt": "made-up a\n" });
    const r = io(w.data, { terminal: true });
    const applied: string[] = [];
    r.io.open = async () => ended(outcomes);
    r.io.applied = async (root) => void applied.push(root);
    expect(await reviewCommand(["s1"], r.io)).toBe(0);
    expect(applied).toEqual([c.root]);
    expect(r.out).toEqual(["made-up summary"]); // the lines first
    expect(appliedSomething(outcomes)).toBe(true);
  });

  it.each([
    ["left for later", ended([], "later")],
    ["discarded in the review", ended([], "discarded")],
    ["every change skipped, refused or failed", ended([
      { path: "a.txt", result: "skipped" },
      { path: "b.txt", result: "refused", why: "links are applied by hand" },
      { path: "c.txt", result: "failed", why: "made-up disk failure" },
      { path: "d.txt", result: "conflict", why: "a binary file; resolve it by hand" },
    ])],
  ])("tells the caller nothing after a review %s", async (_what, end) => {
    const w = world();
    w.copy("s1", { "a.txt": "made-up a\n" });
    const r = io(w.data, { terminal: true });
    const applied: string[] = [];
    r.io.open = async () => end;
    r.io.applied = async (root) => void applied.push(root);
    expect(await reviewCommand(["s1"], r.io)).toBe(0);
    expect(applied).toEqual([]);
    expect(appliedSomething(end.outcomes)).toBe(false);
  });
});

describe("tachi review <name> --discard", () => {
  it("discards the copy after a yes", async () => {
    const w = world();
    const c = w.copy("s1", { "a.txt": "made-up a\n", "b.txt": "made-up b\n" });
    const r = io(w.data, { answer: true });
    expect(await reviewCommand(["s1", "--discard"], r.io)).toBe(0);
    expect(r.asked).toEqual([ASKED]);
    expect(r.out).toEqual(["Removing the copy (2 files)...", "The copy was discarded."]);
    expect(existsSync(c.folder)).toBe(false);
    expect(readdirSync(c.root).sort()).toEqual(["a.txt", "b.txt"]);
  });

  // Release 11 plan, step 17: a discard applies nothing, so the caller is told nothing.
  it("tells the caller nothing after a discard", async () => {
    const w = world();
    w.copy("s1", { "a.txt": "made-up a\n" }, { changed: { "a.txt": "A\n" } });
    const r = io(w.data, { answer: true });
    const applied: string[] = [];
    r.io.applied = async (root) => void applied.push(root);
    expect(await reviewCommand(["s1", "--discard"], r.io)).toBe(0);
    expect(r.out.at(-1)).toBe("The copy was discarded.");
    expect(applied).toEqual([]);
  });

  it("keeps the copy after a no", async () => {
    const w = world();
    const c = w.copy("s1", { "a.txt": "made-up a\n" });
    const r = io(w.data, { answer: false });
    expect(await reviewCommand(["s1", "--discard"], r.io)).toBe(0);
    expect(r.out).toEqual(["The copy is kept; tachi review s1 opens it again."]);
    expect(existsSync(path.join(c.folder, "manifest.json"))).toBe(true);
  });

  it("discards nothing without a terminal, and says why", async () => {
    const w = world();
    const c = w.copy("s1", { "a.txt": "made-up a\n" });
    const r = io(w.data);
    expect(await reviewCommand(["s1", "--discard"], r.io)).toBe(1);
    expect(r.err).toEqual(["tachi review s1 needs a terminal; with none, nothing is applied or discarded."]);
    expect(existsSync(path.join(c.folder, "manifest.json"))).toBe(true);
  });

  it("refuses while the copy's box runs and its session is alive, asking nothing", async () => {
    const w = world();
    const c = w.copy("s1", { "a.txt": "made-up a\n" }, { pid: liveSession() });
    const docker = dockerWith({ b0x: true });
    const r = io(w.data, { answer: true, run: docker.run });
    expect(await reviewCommand(["s1", "--discard"], r.io)).toBe(1);
    expect(r.err).toEqual([BUSY("s1")]);
    expect(r.asked).toEqual([]);
    expect(existsSync(path.join(c.folder, "manifest.json"))).toBe(true);
  });

  it("says, when the box cannot be removed, that the copy was not discarded, and that it is kept", async () => {
    const w = world();
    const c = w.copy("s1", { "a.txt": "made-up a\n" }, { pid: await deadPid() });
    const r = io(w.data, { answer: true, run: dockerWith({ b0x: true }, true).run });
    expect(await reviewCommand(["s1", "--discard"], r.io)).toBe(1);
    expect(r.err).toEqual(["The box could not be removed, so the copy was not discarded.", "The copy is kept; tachi review s1 opens it again."]);
    expect(r.asked).toEqual([]);
    expect(existsSync(path.join(c.folder, "manifest.json"))).toBe(true);
  });

  // The quality review: the files an earlier apply applied stay in the project when the copy is discarded, so they are
  // said before the question.
  it("first says which files an earlier apply applied", async () => {
    const w = world();
    const c = w.copy("s1", { "a.txt": "made-up a\n" }, { changed: { "a.txt": "A\n" } });
    writeFileSync(path.join(c.root, "a.txt"), "A\n");
    writeFileSync(path.join(c.folder, "applied.jsonl"), `${JSON.stringify({ path: "a.txt", state: "pending", before: sha("made-up a\n"), after: sha("A\n") })}\n`);
    const r = io(w.data, { answer: false });
    let atAsk: string[] = [];
    const ask = r.io.ask!;
    r.io.ask = async (q) => ((atAsk = [...r.out]), ask(q));
    await reviewCommand(["s1", "--discard"], r.io);
    expect(atAsk).toEqual(["An earlier apply of this copy applied: a.txt"]);
  });

  // The quality review: Ctrl-C while the copy is removed would leave it half removed, its manifest gone first, so never
  // listed again; the removal goes on, as the review's own does. Windows cannot send a process SIGINT, so the signal is
  // emitted in this process, to its listeners, as Node gives it; the test's own listener stands for cli.tsx's, which
  // exits.
  it("goes on removing through Ctrl-C, twice, and listens for it again after", async () => {
    const w = world();
    const c = w.copy("s1", { "a.txt": "made-up a\n" });
    const exits: string[] = [];
    const exit = () => exits.push("SIGINT");
    process.on("SIGINT", exit);
    onTestFinished(() => void process.off("SIGINT", exit));
    const r = io(w.data, { answer: true });
    let during = 0;
    r.io.remove = async (folder) => {
      process.emit("SIGINT");
      process.emit("SIGINT");
      during = process.listenerCount("SIGINT");
      await removeTree(folder);
    };
    expect(await reviewCommand(["s1", "--discard"], r.io)).toBe(0);
    expect(r.out.at(-1)).toBe("The copy was discarded.");
    // The shared remover only warns when a removal is refused, so the test sees for itself that the copy is gone.
    expect(existsSync(c.folder)).toBe(false);
    expect(exits).toEqual([]);
    expect(during).toBeGreaterThan(0); // a listener is there, so Node does not end the process
    expect(process.listeners("SIGINT")).toContain(exit);
  });
});

// Choice 121 (the user's): a copy session that ends with nothing to review removes the copy, with no review, at the
// session's end and with -p (tests/tui/app.test.tsx and tests/cli.test.ts).
describe("a copy with nothing to review", () => {
  const said = () => {
    const lines: string[] = [];
    return { lines, say: (line: string) => lines.push(line) };
  };

  it("is removed when nothing changed, the box's own repository not counting, saying so", async () => {
    const w = world();
    const c = w.copy("s1", { "a.txt": "made-up a\n" });
    mkdirSync(path.join(c.folder, "work", ".git")); // made in the box at launch (choice 24)
    const s = said();
    expect(await dropIfNothing({ session: "s1", ...c }, s.say)).toBe("Nothing changed in the copy, so it was removed.");
    expect(s.lines).toEqual(["Removing the copy (1 file)..."]);
    expect(existsSync(c.folder)).toBe(false);
  });

  // What the launch left out was said at launch (manifest.leftOut), so it is nothing to review.
  it("is removed when nothing changed, what the launch left out not counting", async () => {
    const w = world();
    const c = w.copy("s1", { "a.txt": "made-up a\n" });
    c.manifest.leftOut.push({ path: "out", why: "a link that leads outside the project" });
    writeFileSync(path.join(c.folder, "manifest.json"), JSON.stringify(c.manifest));
    const s = said();
    expect(await dropIfNothing({ session: "s1", ...c }, s.say)).toBe("Nothing changed in the copy, so it was removed.");
    expect(s.lines).toEqual(["Removing the copy (1 file)..."]);
    expect(existsSync(c.folder)).toBe(false);
  });

  it("is removed when its only changes are in paths git ignores, counting them", async () => {
    const w = world();
    const tree = { ".gitignore": "*.log\n", "a.txt": "made-up a\n" };
    for (const [name, changed, count] of [["s1", { "one.log": "x\n" }, "1 change"], ["s2", { "one.log": "x\n", "two.log": "y\n" }, "2 changes"]] as const) {
      const c = w.copy(name, tree, { changed });
      const s = said();
      expect(await dropIfNothing({ session: name, ...c }, s.say)).toBe(`Nothing to review (${count} only in paths git ignores, never applied), so the copy was removed.`);
      expect(s.lines).toEqual(["Removing the copy (2 files)..."]);
      expect(existsSync(c.folder)).toBe(false);
    }
  });

  it("is kept with a change to review, giving what toReview gave, so the review does not read it again", async () => {
    const w = world();
    const c = w.copy("s1", { "a.txt": "made-up a\n", ".gitignore": "*.log\n" }, { changed: { "a.txt": "A\n", "one.log": "x\n" } });
    const s = said();
    const got = await dropIfNothing({ session: "s1", ...c }, s.say);
    expect(got).toEqual(await toReview(c.manifest, c.folder, "s1"));
    expect(typeof got === "object" && got.changes.map((ch) => ch.path)).toEqual(["a.txt"]);
    expect(s.lines).toEqual([]);
    expect(existsSync(path.join(c.folder, "manifest.json"))).toBe(true);
  });

  // The coordinator's ruling on choice 121: what the box left that is never applied is listed in the review, for the
  // user to see before it is deleted.
  it("is kept for the review when the box left a deeper .git or a .tachikoma, never applied", async () => {
    const w = world();
    for (const [name, made] of [["s1", "sub/.git"], ["s2", ".tachikoma"]] as const) {
      const c = w.copy(name, { "a.txt": "made-up a\n" });
      mkdirSync(path.join(c.folder, "work", ...made.split("/")), { recursive: true });
      const s = said();
      const got = await dropIfNothing({ session: name, ...c }, s.say);
      expect(typeof got === "object" && got.leftOut.map((l) => l.path)).toEqual([made]);
      expect(typeof got === "object" && got.changes).toEqual([]);
      expect(s.lines).toEqual([]);
      expect(existsSync(path.join(c.folder, "manifest.json"))).toBe(true);
    }
  });

  it("is kept when its changes cannot be read, for the review to say why", async () => {
    const w = world();
    const c = w.copy("s1", { "a.txt": "made-up a\n" });
    renameSync(path.join(c.folder, "work"), path.join(c.folder, "elsewhere"));
    const s = said();
    expect(await dropIfNothing({ session: "s1", ...c }, s.say)).toBeUndefined();
    expect(s.lines).toEqual([]);
    expect(existsSync(path.join(c.folder, "manifest.json"))).toBe(true);
  });

  it("says, escaped, when it cannot be removed, as discard does", async () => {
    const w = world();
    const c = w.copy("s1", { "a.txt": "made-up a\n" });
    const s = said();
    const got = await dropIfNothing({ session: "s1", ...c }, s.say, async () => {
      throw new Error("made-up failure\u001b[8m");
    });
    expect(got).toBe(`The copy could not be removed (made-up failure\\u001b[8m); delete ${c.folder} by hand.`);
    expect(s.lines).toEqual(["Removing the copy (1 file)..."]);
    expect(existsSync(path.join(c.folder, "manifest.json"))).toBe(true);
  });
});

// The check before the review lists changes or applies anything (release 7 plan, Task 21), with a stand-in Docker; the
// real one is in tests/sandbox/copy.test.ts.
describe("the box check before a review", () => {
  it("refuses while the box runs and the session's process is alive, removing nothing and opening nothing", async () => {
    const w = world();
    w.copy("s1", { "a.txt": "made-up a\n" }, { pid: liveSession() });
    const docker = dockerWith({ b0x: true });
    const r = io(w.data, { terminal: true, run: docker.run });
    expect(await reviewCommand(["s1"], r.io)).toBe(1);
    expect(r.err).toEqual([BUSY("s1")]);
    expect(r.opened).toEqual([]);
    expect(docker.calls.some((a) => a[0] === "rm")).toBe(false);
    expect(docker.calls.every((a) => a.includes("label=tachikoma.session=s1"))).toBe(true);
  });

  it("removes a crash's box, running or not, then opens the copy", async () => {
    const w = world();
    w.copy("s1", { "a.txt": "made-up a\n" }, { pid: await deadPid() });
    const docker = dockerWith({ b0x: true, old: false });
    const r = io(w.data, { terminal: true, run: docker.run });
    expect(await reviewCommand(["s1"], r.io)).toBe(0);
    expect(docker.calls).toContainEqual(["rm", "-f", "b0x", "old"]);
    expect(r.opened).toEqual(["s1"]);
  });

  it("removes a stopped box of a live session, which cannot be running anything, then opens the copy", async () => {
    const w = world();
    w.copy("s1", { "a.txt": "made-up a\n" }, { pid: liveSession() });
    const docker = dockerWith({ b0x: false });
    const r = io(w.data, { terminal: true, run: docker.run });
    expect(await reviewCommand(["s1"], r.io)).toBe(0);
    expect(r.opened).toEqual(["s1"]);
  });

  it("does not open while Docker still lists the box after removing it", async () => {
    const w = world();
    w.copy("s1", { "a.txt": "made-up a\n" }, { pid: await deadPid() });
    const r = io(w.data, { terminal: true, run: dockerWith({ b0x: true }, true).run });
    expect(await reviewCommand(["s1"], r.io)).toBe(1);
    expect(r.err).toEqual(["The box could not be removed, so the copy was not reviewed."]);
    expect(r.opened).toEqual([]);
  });

  // Final review fix (answers.md items 92 (3) and 93, option B): Docker answered the first listing, so a failed listing
  // after the removal (an exit code or a runner failure) cannot say the box is gone, and the copy is not opened. A
  // failed first listing keeps release 7's rule (the next test).
  it("does not open when the listing after removing the box fails", async () => {
    const w = world();
    w.copy("s1", { "a.txt": "made-up a\n" }, { pid: await deadPid() });
    const failures: (() => Promise<Awaited<ReturnType<DockerRun>>>)[] = [
      async () => ({ code: 1, out: "", err: "made-up: listing failed\n" }),
      async () => Promise.reject(new Error("made-up: docker could not be run")),
    ];
    for (const fail of failures) {
      const docker = dockerWith({ b0x: true });
      const run: DockerRun = async (args, o) => (args[0] === "ps" && docker.calls.some((c) => c[0] === "rm") ? fail() : docker.run(args, o));
      const r = io(w.data, { terminal: true, run });
      expect(await reviewCommand(["s1"], r.io)).toBe(1);
      expect(docker.calls).toContainEqual(["rm", "-f", "b0x"]);
      expect(r.err).toEqual(["The box could not be removed, so the copy was not reviewed."]);
      expect(r.opened).toEqual([]);
    }
  });

  it("goes on when Docker is not running or not installed, as no box can be running", async () => {
    const w = world();
    w.copy("s1", { "a.txt": "made-up a\n" }, { pid: liveSession() });
    const answers: Awaited<ReturnType<DockerRun>>[] = [{ code: 1, out: "", err: "error during connect: made-up\n" }, "missing"];
    for (const answer of answers) {
      const r = io(w.data, { terminal: true, run: async () => answer });
      expect(await reviewCommand(["s1"], r.io)).toBe(0);
      expect(r.opened).toEqual(["s1"]);
    }
    const r = io(w.data, { terminal: true, run: async () => Promise.reject(new Error("spawn EACCES")) });
    expect(await reviewCommand(["s1"], r.io)).toBe(0);
  });

  // leave() (queue.ts, through cli.tsx) checks its own copy: the session is this process, ending, so its box is removed,
  // never refused.
  it("removes the box of this process's own session, never refusing it", async () => {
    const w = world();
    const c = w.copy("s1", { "a.txt": "made-up a\n" }, { pid: process.pid });
    const docker = dockerWith({ b0x: true });
    expect(await boxCheck(c.manifest, docker.run)).toBe("free");
    expect(docker.calls).toContainEqual(["rm", "-f", "b0x"]);
  });

  // Release 12b plan, step 26: the session's copy is the lead's box's alone, so its check ignores the session's writers'
  // boxes, running or stuck: a live session whose only running box is a writer's is not busy, and only the lead's box is
  // removed; a writer's box can be checked alone, by its id.
  it("for the session's copy ignores writers' boxes, and can check one writer's alone", async () => {
    const w = world();
    const live = w.copy("s1", { "a.txt": "made-up a\n" }, { pid: liveSession() });
    const docker = dockerWith({ lead: false, w3: true, w4: false }, false, { w3: "t3", w4: "t4" });
    expect(await boxCheck(live.manifest, docker.run)).toBe("free");
    expect(docker.calls.filter((c) => c[0] === "rm")).toEqual([["rm", "-f", "lead"]]);
    const stuck = dockerWith({ w3: true }, true, { w3: "t3" });
    expect(await boxCheck(live.manifest, stuck.run)).toBe("free");
    expect(stuck.calls.some((c) => c[0] === "rm")).toBe(false);
    // One writer's: t3's box runs while the session lives (busy); t4's, stopped, is removed (free); t3's, its session
    // gone and Docker still listing it, is stuck.
    expect(await boxCheck(live.manifest, docker.run, "t3")).toBe("busy");
    expect(await boxCheck(live.manifest, docker.run, "t4")).toBe("free");
    expect(docker.calls.filter((c) => c[0] === "rm").at(-1)).toEqual(["rm", "-f", "w4"]);
    const dead = w.copy("s2", { "a.txt": "made-up a\n" }, { pid: await deadPid() });
    expect(await boxCheck(dead.manifest, dockerWith({ w3: true }, true, { w3: "t3" }).run, "t3")).toBe("stuck");
  });
});

// Two reviews of one copy take turns by the lock beside it (withLock, auth/lock.ts). Two terminals cannot be run here,
// so the first review is a lock file the test makes by hand, holding a live stand-in's pid, as withLock's own holds its
// owner's; the second is the command, which waits, saying so, until the test removes the file. 15 s, as for the tests
// that start processes (tests/cli.test.ts), which is past withLock's 5 s recheck should the folder's change be missed.
describe("two reviews of one copy at once", { timeout: 15_000 }, () => {
  // Settles at the command's first line on stdout.
  const said = (given: ReviewIo) =>
    new Promise<void>((resolve) => {
      const out = given.out;
      given.out = (line) => (out(line), resolve());
    });

  it("makes the second wait for the first, saying so, then open", async () => {
    const w = world();
    const c = w.copy("s1", { "a.txt": "made-up a\n" });
    const lock = `${c.folder}.lock`;
    writeFileSync(lock, String(liveSession()));
    const r = io(w.data, { terminal: true });
    const waiting = said(r.io);
    const done = reviewCommand(["s1"], r.io);
    await waiting;
    expect(r.out).toEqual(["Another review of this copy is open; waiting for it to end..."]);
    expect(r.opened).toEqual([]);
    unlinkSync(lock);
    expect(await done).toBe(0);
    expect(r.opened).toEqual(["s1"]);
  });

  it("finds the copy gone when the first review removed it", async () => {
    const w = world();
    const c = w.copy("s1", { "a.txt": "made-up a\n" });
    const lock = `${c.folder}.lock`;
    writeFileSync(lock, String(liveSession()));
    const r = io(w.data, { terminal: true });
    const waiting = said(r.io);
    const done = reviewCommand(["s1"], r.io);
    await waiting;
    await removeTree(c.folder);
    unlinkSync(lock);
    expect(await done).toBe(1);
    expect(r.err).toEqual(["No copy named s1 is waiting; tachi review lists them."]);
    expect(r.opened).toEqual([]);
  });
});

// Release 13a plan, step 15 (R4): a copy whose name has a loop record in its project is a loop's, and the loop's lock is
// tried before anything of it is touched. The other process is a real one: tests/core/loopLock-child.ts holds the loop's
// lock, and mergeLock.ts, run by a node of its own, a folder's merge lock.
describe("a loop's copy", { timeout: 60_000 }, () => {
  type World = ReturnType<typeof world>;
  type Copy = ReturnType<World["copy"]>;
  type Said = ReturnType<typeof io>;
  const HEAD = "Copies waiting for review (tachi review <name> opens one):";
  const KEPT = (name: string) => `The copy is kept; tachi review ${name} opens it again.`;
  const NO_TERMINAL = (name: string) => `tachi review ${name} needs a terminal; with none, nothing is applied or discarded.`;
  const OLD = "2026-11-04T01:02:00.000Z";
  const NEW = "2026-11-05T01:02:00.000Z";
  const row = (c: Copy, last: string) => `  ${c.manifest.session}  ${c.root}  ${when(c.manifest.at)}  ${last}`;
  const text = (file: string) => readFileSync(file, "utf8");

  // Makes the copy a loop's: its record is there, whatever it says.
  const looped = (w: World, c: Copy) => {
    const folder = recordFolder(loopsDir(c.root, w.data), c.manifest.session);
    mkdirSync(folder, { recursive: true });
    writeFileSync(recordFile(folder), "");
    return c;
  };
  const place = (w: World, c: Copy) => lockFolder(loopsDir(c.root, w.data), c.manifest.session);
  const noteOf = (w: World, c: Copy) => path.join(place(w, c), "holder.json");
  // The copy's own lock and the merge lock of its work/, as files.
  const itsLock = (c: Copy) => `${c.folder}.lock`;

  // A second process, ended at the test's end at the latest; its answer is the first line it says that `line` matches.
  const process2 = async (args: string[], line: RegExp) => {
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
    return { answer, pid: child.pid!, end, closed };
  };
  // One that tries the loop's lock once, and holds one it took until it is ended.
  const other = (w: World, c: Copy, mode: "take" | "make", what?: Holder["what"]) => {
    const go = path.join(w.dir, "go");
    writeFileSync(go, "");
    return process2([path.resolve("tests/core/loopLock-child.ts"), mode, place(w, c), go, ...(what ? [what] : [])], /^ready\r?\n(\w+)\r?\n/);
  };
  const holding = async (w: World, c: Copy, what?: Holder["what"]) => {
    const h = await other(w, c, "make", what);
    expect(h.answer).toBe("took");
    return h;
  };
  // What a second process's try is told, the lock let go again.
  const tried = async (w: World, c: Copy) => {
    const { answer, end } = await other(w, c, "take");
    await end();
    return answer;
  };
  // One that holds the merge lock of the copy's work/ until the file `go` is there.
  const merging = async (w: World, c: Copy, go: string) => {
    const code = `import { existsSync } from "node:fs";
      const { inMergeLock } = await import(${JSON.stringify(pathToFileURL(path.resolve("src/sandbox/mergeLock.ts")).href)});
      process.stdin.on("close", () => process.exit()).resume();
      await inMergeLock(${JSON.stringify(path.join(c.folder, "work"))}, async () => {
        console.log("took");
        while (!existsSync(${JSON.stringify(go)})) await new Promise((r) => setTimeout(r, 20));
      }, { data: ${JSON.stringify(w.data)} });
      process.exit();`;
    return process2(["--input-type=module", "-e", code], /^(took)\r?\n/);
  };
  // Settles once a line the command says makes `check` hold.
  const until = (r: Said, check: () => boolean) =>
    new Promise<void>((resolve) => {
      const { out } = r.io;
      r.io.out = (line) => {
        out(line);
        if (check()) resolve();
      };
      if (check()) resolve();
    });
  // Every file of a folder with what it holds.
  const tree = (folder: string) =>
    Object.fromEntries(
      readdirSync(folder, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => path.join(e.parentPath, e.name))
        .map((file) => [file, text(file)]),
    );
  const nothingDone = (r: Said) => expect([r.out, r.asked, r.opened]).toEqual([[], [], []]);
  // The command ended with the loop's lock let go and its own note emptied.
  const letGo = async (w: World, c: Copy) => {
    expect(text(noteOf(w, c))).toBe("{}");
    expect(await tried(w, c)).toBe("took");
  };

  // A writer's kept copy taken from the session's copy `c`, or from its parent's; its conversation is not named as the
  // copy is, as after a resume.
  const writer = async (w: World, c: Copy, id: string, change: Record<string, string>, from?: { id: string; work: string }) => {
    const made = { session: "talk", id, description: `the ${id}`, copy: c.manifest.session, ...(from ? { parent: from.id } : {}) };
    const got = await writerCopy(from?.work ?? path.join(c.folder, "work"), made, w.data, { free: async () => Number.MAX_SAFE_INTEGER });
    if ("refused" in got) throw new Error(got.refused);
    for (const [rel, to] of Object.entries(change)) writeFileSync(path.join(got.work, rel), to);
    await keep(got.folder);
    return { ...got, id };
  };

  afterEach(() => {
    calls.stat = () => {};
    calls.rename = () => {};
  });

  describe("in the list", () => {
    it("is said to be in use while another process holds the loop's lock, Docker not asked about it; then it is counted", async () => {
      const w = world();
      const loop = looped(w, w.copy("lp1", { "a.txt": "made-up a\n" }, { at: OLD, changed: { "a.txt": "edited\n" } }));
      const plain = w.copy("s1", { "a.txt": "made-up a\n" }, { at: NEW });
      const holder = await holding(w, loop, "a running loop");
      const d = dockerWith({});
      const r = io(w.data, { run: d.run });
      expect(await reviewCommand([], r.io)).toBe(0);
      expect(r.out).toEqual([HEAD, row(loop, "in use: a loop's copy"), row(plain, "0 changes")]);
      expect(new Set(d.calls.flat().filter((a) => a.startsWith("label=tachikoma.session=")))).toEqual(new Set(["label=tachikoma.session=s1"]));
      await holder.end();
      const again = dockerWith({ b1: false });
      const after = io(w.data, { run: again.run });
      expect(await reviewCommand([], after.io)).toBe(0);
      expect(after.out).toEqual([HEAD, row(loop, "1 change"), row(plain, "0 changes")]);
      expect(await tried(w, loop)).toBe("took");
    });

    it("is tried at its own row: one taken while the row before is worked out is in use", async () => {
      const w = world();
      const first = w.copy("s1", { "a.txt": "made-up a\n" }, { at: OLD });
      const second = looped(w, w.copy("lp1", { "a.txt": "made-up a\n" }, { at: NEW }));
      const taken = path.join(w.dir, "taken");
      let asked!: () => void;
      const begun = new Promise<void>((resolve) => (asked = resolve));
      const run: DockerRun = async () => {
        asked();
        while (!existsSync(taken)) await new Promise((r) => setTimeout(r, 20));
        return ok();
      };
      const r = io(w.data, { run });
      const done = reviewCommand([], r.io);
      await begun;
      await holding(w, second);
      writeFileSync(taken, "");
      expect(await done).toBe(0);
      expect(r.out).toEqual([HEAD, row(first, "0 changes"), row(second, "in use: a loop's copy")]);
    });

    it("is counted inside the loop's lock, then its own, then its work folder's merge lock; another copy waits for none", async () => {
      const w = world();
      const plain = w.copy("s1", { "a.txt": "made-up a\n" }, { at: OLD });
      const loop = looped(w, w.copy("lp1", { "a.txt": "made-up a\n" }, { at: NEW, changed: { "a.txt": "edited\n" } }));
      const go = path.join(w.dir, "merged");
      writeFileSync(itsLock(plain), String(liveSession()));
      await merging(w, plain, path.join(w.dir, "never"));
      const merge = await merging(w, loop, go);
      const r = io(w.data);
      const waiting = until(r, () => r.out.length === 3);
      const done = reviewCommand([], r.io);
      await waiting;
      const waits = mergeUnderWay(path.join(loop.folder, "work"));
      expect(r.out).toEqual([HEAD, row(plain, "0 changes"), waits]);
      expect(text(itsLock(loop))).toBe(String(process.pid));
      expect(await tried(w, loop)).toBe("busy");
      writeFileSync(go, "");
      expect(await done).toBe(0);
      expect(r.out).toEqual([HEAD, row(plain, "0 changes"), waits, row(loop, "1 change")]);
      await merge.closed;
      expect(existsSync(itsLock(loop))).toBe(false);
      expect(await tried(w, loop)).toBe("took");
    });

    // The loop's process ended, and changed or removed its copy, just before the lock was taken.
    it("is read again under the lock, and left out when it is gone", async () => {
      const w = world();
      const changed = looped(w, w.copy("lp1", { "a.txt": "made-up a\n" }, { at: OLD, pid: liveSession() }));
      const gone = looped(w, w.copy("lp2", { "a.txt": "made-up a\n" }, { at: NEW }));
      calls.stat = (file) => {
        if (file === recordFile(recordFolder(loopsDir(changed.root, w.data), "lp1")))
          writeFileSync(path.join(changed.folder, "manifest.json"), JSON.stringify({ ...changed.manifest, pid: 0 }));
        if (file === recordFile(recordFolder(loopsDir(gone.root, w.data), "lp2"))) rmSync(path.join(gone.folder, "manifest.json"), { force: true });
      };
      const r = io(w.data, { run: dockerWith({ b1: true }).run });
      expect(await reviewCommand([], r.io)).toBe(0);
      expect(r.out).toEqual([HEAD, row(changed, "0 changes")]);
      expect([await tried(w, changed), await tried(w, gone)]).toEqual(["took", "took"]);
    });

    it("is counted from the manifest read under the lock", async () => {
      const w = world();
      const loop = looped(w, w.copy("lp1", { "a.txt": "made-up a\n" }));
      calls.stat = (file) => {
        if (file === recordFile(recordFolder(loopsDir(loop.root, w.data), "lp1")))
          writeFileSync(path.join(loop.folder, "manifest.json"), JSON.stringify({ ...loop.manifest, entries: {} }));
      };
      const r = io(w.data);
      expect(await reviewCommand([], r.io)).toBe(0);
      expect(r.out).toEqual([HEAD, row(loop, "1 change")]); // a.txt, which that manifest does not hold, is new
    });

    it("leaves no note", async () => {
      const w = world();
      const loop = looped(w, w.copy("lp1", { "a.txt": "made-up a\n" }));
      expect(await reviewCommand([], io(w.data).io)).toBe(0);
      expect(readdirSync(place(w, loop))).toEqual(["use.lock"]);
    });

    it("lets the loop go when its changes cannot be read, or its box runs or cannot be removed", async () => {
      const w = world();
      const unread = looped(w, w.copy("lp1", { "a.txt": "made-up a\n" }, { at: OLD }));
      await removeTree(path.join(unread.folder, "work"));
      const r = io(w.data);
      expect(await reviewCommand([], r.io)).toBe(0);
      expect(r.out[1]!.startsWith(row(unread, "changes unreadable (ENOENT: "))).toBe(true);
      expect(await tried(w, unread)).toBe("took");
      const stuck = io(w.data, { run: dockerWith({ b1: true }, true).run });
      expect(await reviewCommand([], stuck.io)).toBe(0);
      expect(stuck.out).toEqual([HEAD, row(unread, "The box could not be removed, so the copy was not reviewed.")]);
      expect(await tried(w, unread)).toBe("took");
    });
  });

  // Nobody can say whether another process has the loop, so nothing of the copy is touched.
  describe.each([
    [
      "the system will not say whether its loop's record is there",
      "EACCES: permission denied, stat",
      (w: World, c: Copy) => {
        const file = recordFile(recordFolder(loopsDir(c.root, w.data), c.manifest.session));
        calls.stat = (asked) => {
          if (asked === file) throw Object.assign(new Error("EACCES: permission denied, stat"), { code: "EACCES" });
        };
      },
    ],
    [
      "its loop's lock cannot be tried",
      "unable to open database file",
      (w: World, c: Copy) => void mkdirSync(path.join(place(w, c), "use.lock"), { recursive: true }),
    ],
  ] as [string, string, (w: World, c: Copy) => void][])("when %s", (_what, why, broken) => {
    it("is listed without its changes, Docker not asked, and the next copy is listed", async () => {
      const w = world();
      const loop = looped(w, w.copy("lp1", { "a.txt": "made-up a\n" }, { at: OLD }));
      const plain = w.copy("s1", { "a.txt": "made-up a\n" }, { at: NEW });
      broken(w, loop);
      const d = dockerWith({});
      const r = io(w.data, { run: d.run });
      expect(await reviewCommand([], r.io)).toBe(0);
      expect(r.out).toEqual([HEAD, row(loop, `changes unreadable (${why})`), row(plain, "0 changes")]);
      expect(d.calls.flat()).not.toContain("label=tachikoma.session=lp1");
    });

    it("is neither opened nor discarded, nor a writer's copy that merges into it, the error coming out", async () => {
      const w = world();
      const loop = looped(w, w.copy("lp1", { "a.txt": "made-up a\n" }));
      await writer(w, loop, "t1", { "a.txt": "t1's a\n" });
      broken(w, loop);
      const before = tree(path.join(w.data, "copies"));
      for (const args of [["lp1"], ["lp1", "--discard"], ["talk/t1"], ["talk/t1", "--discard"]]) {
        const d = dockerWith({ b1: false });
        const r = io(w.data, { answer: true, run: d.run });
        await expect(reviewCommand(args, r.io)).rejects.toThrow(why);
        nothingDone(r);
        expect([r.err, d.calls]).toEqual([[], []]);
      }
      expect(tree(path.join(w.data, "copies"))).toEqual(before);
    });
  });

  // Release 13a, piece 34 of the plan of its part 2b: as when the folder was moved to another disk by a link, and that disk is
  // not connected for now. A copy is then never taken for one of no loop.
  describe.each([
    ["the folder of loops", (w: World) => path.join(w.data, "loops")],
    ["its project's folder of loops", (w: World, c: Copy) => loopsDir(c.root, w.data)],
  ])("while %s is a link", (_what, at) => {
    // The link, and its place taken away and brought back.
    const linked = (w: World, c: Copy) => {
      const [link, there, away] = [at(w, c), path.join(w.dir, "there"), path.join(w.dir, "away")];
      renameSync(link, there);
      symlinkSync(there, link, "junction");
      return {
        why: `ENOENT: no such file or directory, scandir '${link}'`,
        away: () => renameSync(there, away),
        back: () => renameSync(away, there),
      };
    };

    it("is listed without its changes, Docker not asked, while the link's place is away, and counted under the loop's lock once it is back", async () => {
      const w = world();
      const loop = looped(w, w.copy("lp1", { "a.txt": "made-up a\n" }, { changed: { "a.txt": "edited\n" } }));
      const l = linked(w, loop);
      l.away();
      const d = dockerWith({});
      const r = io(w.data, { run: d.run });
      expect(await reviewCommand([], r.io)).toBe(0);
      expect(r.out).toEqual([HEAD, row(loop, `changes unreadable (${l.why})`)]);
      expect([r.err, d.calls]).toEqual([[], []]);
      l.back();
      const holder = await holding(w, loop, "a running loop");
      const held = io(w.data);
      expect(await reviewCommand([], held.io)).toBe(0);
      expect(held.out).toEqual([HEAD, row(loop, "in use: a loop's copy")]);
      await holder.end();
      const after = io(w.data);
      expect(await reviewCommand([], after.io)).toBe(0);
      expect(after.out).toEqual([HEAD, row(loop, "1 change")]);
    });

    // Its manifest unread, the loop is looked for in every project's folder (findRecord).
    it.each([
      ["", ["lp1"], (_: Copy) => {}],
      [", a writer's copy that merges into it neither", ["talk/t1"], (_: Copy) => {}],
      [", nor one whose own copy's manifest cannot be read", ["talk/t1"], (c: Copy) => writeFileSync(path.join(c.folder, "manifest.json"), "{")],
    ] as [string, string[], (c: Copy) => void][])("is neither opened nor discarded while the link's place is away%s, and is refused as in use once it is back", async (_which, names, arrange) => {
      const w = world();
      const loop = looped(w, w.copy("lp1", { "a.txt": "made-up a\n" }));
      await writer(w, loop, "t1", { "a.txt": "t1's a\n" });
      arrange(loop);
      const l = linked(w, loop);
      l.away();
      const before = tree(path.join(w.data, "copies"));
      for (const args of names.flatMap((name) => [[name], [name, "--discard"]])) {
        const d = dockerWith({ b1: false });
        const r = io(w.data, { answer: true, run: d.run });
        await expect(reviewCommand(args, r.io)).rejects.toThrow(l.why);
        nothingDone(r);
        expect([r.err, d.calls]).toEqual([[], []]);
      }
      expect(tree(path.join(w.data, "copies"))).toEqual(before);
      l.back();
      await holding(w, loop, "a running loop");
      const r = io(w.data, { answer: true });
      expect(await reviewCommand(names, r.io)).toBe(1);
      expect(r.err).toHaveLength(1);
      expect(r.err[0]).toMatch(/ the copy of a loop that is in use by process \d+ \(a running loop\); try again when it has ended\.$/);
    });

    // A launch's repair of what writers left behind (writerCopy.ts, loopLock).
    it.each([
      ["", (_: Copy) => {}],
      [", the copy's manifest unread", (c: Copy) => writeFileSync(path.join(c.folder, "manifest.json"), "{")],
    ] as [string, (c: Copy) => void][])("has what a crashed writer of its session left kept whole, nothing said, until the link's place is back%s", async (_which, arrange) => {
      const w = world();
      const loop = looped(w, w.copy("lp1", { "a.txt": "made-up a\n" }));
      const made = { session: "talk", id: "t1", description: "the t1", copy: "lp1" };
      const got = await writerCopy(path.join(loop.folder, "work"), made, w.data, { free: async () => Number.MAX_SAFE_INTEGER });
      if ("refused" in got) throw new Error(got.refused);
      writeFileSync(path.join(got.work, "a.txt"), "t1's a\n");
      writeFileSync(path.join(got.folder, "record.json"), JSON.stringify({ ...got.record, pid: await deadPid() }));
      arrange(loop);
      const l = linked(w, loop);
      l.away();
      const before = tree(path.join(w.data, "writers"));
      const said: string[] = [];
      const repair = () => recoverWriters({ data: w.data, run: async () => "missing", say: (line) => void said.push(line) });
      expect(await repair()).toStrictEqual({ lines: [] });
      expect(tree(path.join(w.data, "writers"))).toEqual(before);
      l.back();
      expect(await repair()).toStrictEqual({ lines: [] });
      expect(existsSync(path.join(got.folder, "manifest.json"))).toBe(true); // kept, as an ended session's is
      expect(said).toEqual([]);
    });
  });

  describe("opened or discarded by name", () => {
    it.each([[[] as string[]], [["--discard"]]])("is refused while another process holds the loop's lock, with a terminal or without (%j)", async (more) => {
      const w = world();
      const loop = looped(w, w.copy("lp1", { "a.txt": "made-up a\n" }));
      const holder = await holding(w, loop, "a running loop");
      const before = tree(w.data);
      for (const terminal of [true, false]) {
        const d = dockerWith({ b1: false });
        const r = io(w.data, { terminal, run: d.run });
        expect(await reviewCommand(["lp1", ...more], r.io)).toBe(1);
        expect(r.err).toEqual([`lp1 is the copy of a loop that is in use by process ${holder.pid} (a running loop); try again when it has ended.`]);
        nothingDone(r);
        expect(d.calls).toEqual([]);
      }
      expect(tree(w.data)).toEqual(before);
      await holder.end();
      const none = io(w.data, { terminal: false });
      expect(await reviewCommand(["lp1", ...more], none.io)).toBe(1);
      expect(none.err).toEqual([NO_TERMINAL("lp1")]);
      const r = io(w.data, { answer: true });
      expect(await reviewCommand(["lp1", ...more], r.io)).toBe(0);
      expect(r.err).toEqual([]);
      expect([r.opened, r.asked]).toEqual(more.length ? [[], [ASKED]] : [["lp1"], []]);
      expect(existsSync(loop.folder)).toBe(more.length === 0);
    });

    it("says another process has the loop when its holder left no note", async () => {
      const w = world();
      const loop = looped(w, w.copy("lp1", { "a.txt": "made-up a\n" }));
      await holding(w, loop);
      const r = io(w.data);
      expect(await reviewCommand(["lp1"], r.io)).toBe(1);
      expect(r.err).toEqual(["lp1 is the copy of a loop that is in use by another Tachikoma process; try again when it has ended."]);
    });

    // The characters a name can hold on every system: one that turns the text after it around, and a terminal's own.
    it("has its name made safe for the screen in the refusal, as in every other line", async () => {
      const w = world();
      const loop = looped(w, w.copy("lp\u202e\u009b1", { "a.txt": "made-up a\n" }));
      await holding(w, loop);
      const r = io(w.data);
      expect(await reviewCommand([loop.manifest.session], r.io)).toBe(1);
      expect(r.err).toEqual([visible(`${loop.manifest.session} is the copy of a loop that is in use by another Tachikoma process; try again when it has ended.`)]);
      expect(r.err[0]).not.toMatch(/[\u202e\u009b]/);
    });

    it("is discarded inside its work folder's merge lock, waited for after the question, where Ctrl-C still ends the command", async () => {
      const w = world();
      const loop = looped(w, w.copy("lp1", { "a.txt": "made-up a\n" }));
      const go = path.join(w.dir, "merged");
      await merging(w, loop, go);
      const lock = mergeLockFile(path.join(loop.folder, "work"), w.data);
      const listener = () => {};
      process.on("SIGINT", listener);
      onTestFinished(() => void process.off("SIGINT", listener));
      const listening = () => process.listeners("SIGINT").includes(listener);
      const r = io(w.data, { answer: true });
      let during: unknown;
      r.io.remove = async (folder) => {
        during = [text(lock), listening()];
        await removeCopy(folder);
      };
      const waiting = until(r, () => r.out.length === 1);
      const done = reviewCommand(["lp1", "--discard"], r.io);
      await waiting;
      const waits = mergeUnderWay(path.join(loop.folder, "work"));
      expect([r.out, r.asked]).toEqual([[waits], [ASKED]]);
      expect([existsSync(path.join(loop.folder, "manifest.json")), text(itsLock(loop)), listening()]).toEqual([true, String(process.pid), true]);
      expect(await tried(w, loop)).toBe("busy");
      writeFileSync(go, "");
      expect(await done).toBe(0);
      expect(during).toEqual([String(process.pid), false]);
      expect(r.out).toEqual([waits, "Removing the copy (1 file)...", "The copy was discarded."]);
      expect([existsSync(loop.folder), existsSync(lock)]).toEqual([false, false]);
      await letGo(w, loop);
    });

    it("is marked a loop's for its review; another copy is not, and is discarded without waiting for the merge lock", async () => {
      const w = world();
      const loop = looped(w, w.copy("lp1", { "a.txt": "made-up a\n" }));
      const plain = w.copy("s1", { "a.txt": "made-up a\n" });
      const given: unknown[] = [];
      for (const name of ["lp1", "s1"]) {
        const r = io(w.data, { terminal: true });
        r.io.open = async (copy) => (given.push(copy), { how: "later", outcomes: [], removed: false, lines: [] });
        expect(await reviewCommand([name], r.io)).toBe(0);
      }
      expect(given).toStrictEqual([loop, plain].map((c, i) => ({
        session: c.manifest.session,
        folder: c.folder,
        manifest: { ...c.manifest, entries: { ...c.manifest.entries } },
        ...(i === 0 ? { loop: true } : {}),
      })));
      await merging(w, plain, path.join(w.dir, "never"));
      const r = io(w.data, { answer: true });
      expect(await reviewCommand(["s1", "--discard"], r.io)).toBe(0);
      expect(r.out).toEqual(["Removing the copy (1 file)...", "The copy was discarded."]);
      expect(existsSync(plain.folder)).toBe(false);
    });

    it("holds the loop's lock from before its own lock to the command's end, its note saying a review", async () => {
      const w = world();
      const loop = looped(w, w.copy("lp1", { "a.txt": "made-up a\n" }));
      writeFileSync(itsLock(loop), String(liveSession()));
      const r = io(w.data, { terminal: true });
      const seen: unknown[] = [];
      const look = async (at: string) => void seen.push([at, readHolder(place(w, loop)), await tried(w, loop)]);
      r.io.open = async () => {
        await look("open");
        return { how: "applied", outcomes: [{ path: "a.txt", result: "applied" }], removed: false, lines: ["made-up summary"] };
      };
      r.io.applied = () => look("applied");
      const waiting = until(r, () => r.out.length === 1);
      const done = reviewCommand(["lp1"], r.io);
      await waiting;
      expect(r.out).toEqual(["Another review of this copy is open; waiting for it to end..."]);
      await look("waiting");
      unlinkSync(itsLock(loop));
      expect(await done).toBe(0);
      const review = { pid: process.pid, what: "a review" };
      expect(seen).toEqual([["waiting", review, "busy"], ["open", review, "busy"], ["applied", review, "busy"]]);
      await letGo(w, loop);
    });

    it("empties its note while the lock is still held, and only then lets it go", async () => {
      const w = world();
      const loop = looped(w, w.copy("lp1", { "a.txt": "made-up a\n" }));
      const seen: string[][] = [];
      calls.rename = (to) => {
        if (to !== noteOf(w, loop)) return;
        const got = makeAndTake(place(w, loop));
        if (got !== "busy") got.release();
        seen.push([text(`${to}.tmp`), got === "busy" ? "held" : "let go"]);
      };
      expect(await reviewCommand(["lp1"], io(w.data, { terminal: true }).io)).toBe(0);
      expect(seen).toEqual([[JSON.stringify({ pid: process.pid, what: "a review" }), "held"], ["{}", "held"]]);
      await letGo(w, loop);
    });

    // Ctrl-C, a closed terminal and a kill all end the process, and the system lets its lock go.
    it("is let go when the process of its review ends at a question", async () => {
      const w = world();
      const loop = looped(w, w.copy("lp1", { "a.txt": "made-up a\n" }));
      const review = await process2([path.resolve("tests/sandbox/review-child.ts"), w.data, "lp1", "--discard"], /"kind":"(ask)"/);
      const r = io(w.data, { terminal: true });
      expect(await reviewCommand(["lp1"], r.io)).toBe(1);
      expect(r.err).toEqual([`lp1 is the copy of a loop that is in use by process ${review.pid} (a review); try again when it has ended.`]);
      await review.end();
      const after = io(w.data, { terminal: true });
      expect(await reviewCommand(["lp1"], after.io)).toBe(0);
      expect([after.err, after.opened]).toEqual([[], ["lp1"]]);
    });

    type Way = { args?: string[]; opts?: Parameters<typeof io>[1]; pid?: () => number; arrange?: (r: Said, c: Copy) => void | Promise<void>; code?: number; err?: string[]; error?: RegExp };
    const fails = (said: string) => async () => {
      throw new Error(said);
    };
    const left = (outcomes: Done[]) => async (): Promise<ReviewEnd> => ({ how: outcomes.length ? "applied" : "later", outcomes, removed: false, lines: [] });
    it.each([
      ["no terminal", { code: 1, err: [NO_TERMINAL("lp1")] }],
      ["the review left for later", { opts: { terminal: true }, code: 0, err: [] }],
      ["git's settings unread", { opts: { terminal: true, gitFails: true }, code: 1, err: ["The review did not open: git's settings could not be read (git was ended by SIGKILL), so the hooks folders they name could not be protected.", KEPT("lp1")] }],
      ["a box still running", { opts: { terminal: true, run: dockerWith({ b1: true }).run }, pid: liveSession, code: 1, err: [BUSY("lp1")] }],
      ["a box that cannot be removed", { opts: { terminal: true, run: dockerWith({ b1: false }, true).run }, code: 1, err: ["The box could not be removed, so the copy was not reviewed."] }],
      ["a box that cannot be removed, at a discard", { args: ["--discard"], opts: { answer: true, run: dockerWith({ b1: false }, true).run }, code: 1, err: ["The box could not be removed, so the copy was not discarded.", KEPT("lp1")] }],
      ["a discard answered no", { args: ["--discard"], opts: { answer: false }, code: 0, err: [] }],
      ["a discard", { args: ["--discard"], opts: { answer: true }, code: 0, err: [] }],
      ["a discard that fails", { args: ["--discard"], opts: { answer: true }, arrange: (r) => void (r.io.remove = fails("EBUSY")), code: 1 }],
      ["a merge lock that cannot be taken", {
        args: ["--discard"],
        opts: { answer: true },
        arrange: (_, c) => writeFileSync(path.join(path.dirname(path.dirname(c.folder)), "merge-locks"), "a file where the folder goes"),
        code: 1,
      }],
      ["the copy gone once its own lock is held", {
        opts: { terminal: true },
        arrange: (r, c) => {
          writeFileSync(itsLock(c), String(liveSession()));
          void until(r, () => r.out.length === 1).then(async () => {
            await removeTree(c.folder);
            unlinkSync(itsLock(c));
          });
        },
        code: 1,
        err: ["No copy named lp1 is waiting; tachi review lists them."],
      }],
      ["its own lock that cannot be taken", { opts: { terminal: true }, arrange: (_, c) => void mkdirSync(`${itsLock(c)}.${process.pid}`), error: /^E/ }],
      ["the review failing", { opts: { terminal: true }, arrange: (r) => void (r.io.open = fails("the screen broke")), error: /^the screen broke$/ }],
      ["the question failing", { args: ["--discard"], opts: { answer: true }, arrange: (r) => void (r.io.ask = fails("no input")), error: /^no input$/ }],
      ["what follows an apply failing", {
        opts: { terminal: true },
        arrange: (r) => {
          r.io.open = left([{ path: "a.txt", result: "applied" }]);
          r.io.applied = fails("the index broke");
        },
        error: /^the index broke$/,
      }],
    ] as [string, Way][])("lets the loop go after %s", async (_what, way) => {
      const w = world();
      const loop = looped(w, w.copy("lp1", { "a.txt": "made-up a\n" }, { pid: way.pid?.() }));
      const r = io(w.data, way.opts);
      await way.arrange?.(r, loop);
      const done = reviewCommand(["lp1", ...(way.args ?? [])], r.io);
      if (way.error) await expect(done.catch((err: Error) => Promise.reject(err.message))).rejects.toMatch(way.error);
      else expect(await done).toBe(way.code);
      if (way.err) expect(r.err).toEqual(way.err);
      await letGo(w, loop);
    });
  });

  describe("that a writer's kept copy merges into", () => {
    const REFUSED = (name: string, pid: number) => `${name} merges into the copy of a loop that is in use by process ${pid} (a running loop); try again when it has ended.`;

    it("keeps the writer's copy from being merged or discarded while another process holds the loop's lock, a nested one's too", async () => {
      const w = world();
      const loop = looped(w, w.copy("lp1", { "a.txt": "made-up a\n" }));
      const t1 = await writer(w, loop, "t1", { "a.txt": "t1's a\n" });
      await writer(w, loop, "t2", { "a.txt": "t2's a\n" }, t1);
      const holder = await holding(w, loop, "a running loop");
      const before = tree(w.data);
      for (const name of ["talk/t1", "talk/t2"])
        for (const more of [[], ["--discard"]])
          for (const terminal of [true, false]) {
            const d = dockerWith({ b1: false });
            const r = io(w.data, { ...(terminal ? { answer: true } : {}), run: d.run });
            expect(await reviewCommand([name, ...more], r.io)).toBe(1);
            expect(r.err).toEqual([REFUSED(name, holder.pid)]);
            nothingDone(r);
            expect(d.calls).toEqual([]);
          }
      expect(tree(w.data)).toEqual(before);
      await holder.end();
      const none = io(w.data);
      expect(await reviewCommand(["talk/t1"], none.io)).toBe(1);
      expect(none.err).toEqual([NO_TERMINAL("talk/t1")]);
      await letGo(w, loop);
      const r = io(w.data, { answer: true });
      expect(await reviewCommand(["talk/t1"], r.io)).toBe(0);
      expect(r.err).toEqual([]);
      expect(text(path.join(loop.folder, "work", "a.txt"))).toBe("t1's a\n");
      expect(text(path.join(loop.root, "a.txt"))).toBe("made-up a\n");
      await letGo(w, loop);
    });

    // Its manifest goes first when a copy is removed (snapshot.ts, removeCopy), and with it the project's name.
    it("counts as the loop's while it is half removed", async () => {
      const w = world();
      const loop = looped(w, w.copy("lp1", { "a.txt": "made-up a\n" }));
      await writer(w, loop, "t1", { "a.txt": "t1's a\n" });
      unlinkSync(path.join(loop.folder, "manifest.json"));
      const holder = await holding(w, loop, "a running loop");
      const r = io(w.data, { answer: true });
      expect(await reviewCommand(["talk/t1"], r.io)).toBe(1);
      expect(r.err).toEqual([REFUSED("talk/t1", holder.pid)]);
    });

    it("has its loop held from before the family's locks to the command's end", async () => {
      const w = world();
      const loop = looped(w, w.copy("lp1", { "a.txt": "made-up a\n" }));
      const t1 = await writer(w, loop, "t1", { "a.txt": "t1's a\n" });
      const lock = `${t1.folder}.lock`;
      writeFileSync(lock, String(liveSession()));
      const r = io(w.data, { answer: true });
      const seen: unknown[] = [];
      const look = async (at: string) => void seen.push([at, readHolder(place(w, loop)), await tried(w, loop)]);
      const ask = r.io.ask!;
      r.io.ask = async (q) => (await look("ask"), ask(q));
      r.io.remove = async (folder) => (await look("remove"), removeWriter(folder));
      const waiting = until(r, () => r.out.length === 1);
      const done = reviewCommand(["talk/t1"], r.io);
      await waiting;
      await look("waiting");
      unlinkSync(lock);
      expect(await done).toBe(0);
      const review = { pid: process.pid, what: "a review" };
      expect(seen).toEqual([["waiting", review, "busy"], ["ask", review, "busy"], ["remove", review, "busy"]]);
      await letGo(w, loop);
    });

    type Way = { args?: string[]; opts?: Parameters<typeof io>[1]; arrange?: (r: Said, t1: string, c: Copy) => void; code?: number; err?: string[]; error?: string };
    const kept = KEPT("talk/t1");
    it.each([
      ["a question answered no", { opts: { answer: false }, code: 0, err: [] }],
      ["a discard", { args: ["--discard"], opts: { answer: true }, code: 0, err: [] }],
      ["a box over the folder", { opts: { answer: true, run: async () => ok("b1\n") }, code: 1, err: [BUSY("talk/t1")] }],
      ["git's settings unread", { opts: { answer: true, gitFails: true }, code: 1, err: ["The review did not open: git's settings could not be read (git was ended by SIGKILL), so the hooks folders they name could not be protected.", kept] }],
      ["a conflict", { opts: { answer: true }, arrange: (_, _t1, c) => writeFileSync(path.join(c.folder, "work", "a.txt"), "the loop's own\n"), code: 1 }],
      ["the copy gone once the family's locks are held", {
        opts: { answer: true },
        arrange: (r, t1) => {
          writeFileSync(`${t1}.lock`, String(liveSession()));
          void until(r, () => r.out.length === 1).then(async () => {
            await removeTree(t1);
            unlinkSync(`${t1}.lock`);
          });
        },
        code: 1,
        err: ["No copy named talk/t1 is waiting; tachi review lists them."],
      }],
      ["the screen failing", { opts: { answer: true }, arrange: (r) => void (r.io.open = async () => Promise.reject(new Error("the screen broke"))), error: "the screen broke" }],
    ] as [string, Way][])("has its loop let go after %s", async (_what, way) => {
      const w = world();
      const loop = looped(w, w.copy("lp1", { "a.txt": "made-up a\n" }));
      const t1 = await writer(w, loop, "t1", { "a.txt": "t1's a\n" });
      const r = io(w.data, way.opts);
      way.arrange?.(r, t1.folder, loop);
      const done = reviewCommand(["talk/t1", ...(way.args ?? [])], r.io);
      if (way.error) await expect(done).rejects.toThrow(way.error);
      else expect(await done).toBe(way.code);
      if (way.err) expect(r.err).toEqual(way.err);
      await letGo(w, loop);
    });
  });

  it("is not one for a loop record of its name in another project, whose lock is neither tried nor waited for", async () => {
    const w = world();
    const c = w.copy("s1", { "a.txt": "made-up a\n" });
    const elsewhere = { ...c, root: path.join(w.dir, "another project") };
    await holding(w, looped(w, elsewhere));
    const l = io(w.data);
    expect(await reviewCommand([], l.io)).toBe(0);
    expect(l.out).toEqual([HEAD, row(c, "0 changes")]);
    const r = io(w.data, { terminal: true });
    expect(await reviewCommand(["s1"], r.io)).toBe(0);
    expect(r.opened).toEqual(["s1"]);
    expect(existsSync(loopsDir(c.root, w.data))).toBe(false);
  });

  it("is not one without a loop record: nothing of a loop's is made for it, whatever is asked of it", async () => {
    const w = world();
    const c = w.copy("s1", { "a.txt": "made-up a\n" });
    await writer(w, c, "t1", { "a.txt": "t1's a\n" });
    for (const opts of [{}, { answer: true }]) for (const args of [[], ["s1"], ["talk/t1"], ["s1", "--discard"]]) await reviewCommand(args, io(w.data, opts).io);
    expect(existsSync(c.folder)).toBe(false);
    expect(existsSync(path.join(w.data, "loops"))).toBe(false);
  });
});

// Release 13a plan of part 2b, piece 6: a resume mounts what copyOfLoop calls the loop's, and the clean-up may remove it.
describe("whether a copy is this loop's", () => {
  const ID = "4be0c1d2-6f3a-4b5c-8d7e-9fa0b1c2d3e4";
  const OTHER = "a1b2c3d4-0000-4000-8000-00000000abcd";

  // Everything under this folder, links not followed: each file with its bytes, each link with where it leads.
  const under = (dir: string) =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .map((e) => {
        const at = path.join(e.parentPath, e.name);
        return [at, e.isSymbolicLink() ? `-> ${readlinkSync(at)}` : e.isFile() ? readFileSync(at, "base64") : "folder"];
      })
      .sort();
  // The loop's copy, with an edit of the box's in it, its project's folder of loops, and beside them a folder that is not
  // the loop's, for links to lead to: it holds a marker, and a manifest and a work/ that would pass.
  const made = () => {
    const w = world();
    const c = w.copy(ID, { "a.txt": "made-up a\n" }, { changed: { "a.txt": "edited\n" } });
    const sibling = path.join(w.dir, "sibling");
    mkdirSync(path.join(sibling, "work"), { recursive: true });
    writeFileSync(path.join(sibling, "marker"), "not the loop's\n");
    writeFileSync(path.join(sibling, "manifest.json"), JSON.stringify(c.manifest));
    return { ...w, ...c, sibling, loops: loopsDir(c.root, w.data), at: (name: string) => path.join(c.folder, name) };
  };
  type Made = ReturnType<typeof made>;
  // The answer, with everything in the test's folder as before.
  const asked = (m: Made, loops = m.loops, data = m.data) => {
    const before = under(m.dir);
    const got = copyOfLoop(data, loops, ID);
    expect(under(m.dir)).toEqual(before);
    return got;
  };
  const its = (m: Made, over: Partial<Manifest> = {}, data = m.data) => ({
    folder: path.join(data, "copies", ID),
    manifest: JSON.parse(JSON.stringify({ ...m.manifest, ...over })),
  });
  const says = (m: Made, over: object) => writeFileSync(m.at("manifest.json"), JSON.stringify({ ...m.manifest, ...over }));
  const link = (to: string, at: string) => symlinkSync(to, at, "junction");
  const cut = (at: string) => rmSync(at, { recursive: true });
  const cased = process.platform === "win32" || process.platform === "darwin";

  it("gives its folder and its manifest when it is", () => {
    const m = made();
    expect(asked(m)).toEqual(its(m));
  });

  it("is so by any route to the project folder: a link to it, its other letter case, its short name", () => {
    const m = made();
    const linked = path.join(m.dir, "linked");
    link(m.root, linked);
    const short = shortName(m.dir, path.basename(m.root));
    for (const route of [linked, ...(cased ? [m.root.toUpperCase()] : []), ...(short ? [path.join(m.dir, short)] : [])]) {
      expect(asked(m, loopsDir(route, m.data))).toEqual(its(m)); // the launch's route
      says(m, { root: route }); // the manifest's
      expect(asked(m)).toEqual(its(m, { root: route }));
      says(m, {});
    }
  });

  it("is so when the project folder is gone, its path saved as the real one", () => {
    const m = made();
    cut(m.root);
    expect(loopsDir(m.root, m.data)).toBe(m.loops);
    expect(asked(m)).toEqual(its(m));
  });

  it("is so through a data folder, or a folder of copies, that is a link", () => {
    const m = made();
    const data = path.join(m.dir, "data link");
    link(m.data, data);
    expect(asked(m, loopsDir(m.root, data), data)).toEqual(its(m, {}, data));
    renameSync(path.join(m.data, "copies"), path.join(m.dir, "bigger place"));
    link(path.join(m.dir, "bigger place"), path.join(m.data, "copies"));
    expect(asked(m)).toEqual(its(m));
  });

  it.each<[string, (m: Made) => void]>([
    ["there is no folder of copies", (m) => cut(path.join(m.data, "copies"))],
    ["it has no entry of the loop's name", (m) => renameSync(m.folder, path.join(m.data, "copies", OTHER))],
    ["its folder is empty", (m) => {
      cut(m.folder);
      mkdirSync(m.folder);
    }],
    ["its folder holds an edit but no manifest", (m) => unlinkSync(m.at("manifest.json"))],
    ["its launch had not kept it yet", (m) => renameSync(m.at("manifest.json"), m.at("manifest.pending.json"))],
  ])("is none when %s", (_, change) => {
    const m = made();
    change(m);
    expect(asked(m)).toBe("none");
  });

  it.each<[string, object]>([
    ["names another session", { session: OTHER }],
    ["names no session", { session: undefined }],
    ["names the session in other letters", { session: ID.toUpperCase() }],
    ["names no project folder", { root: undefined }],
    ["has no date", { at: 0 }],
    ["has no entries", { entries: null }],
    ["has no list of what was left out", { leftOut: {} }],
  ])("is not this loop's when its manifest %s", (_, over) => {
    const m = made();
    says(m, over);
    expect(asked(m)).toBe("notThisLoops");
  });

  it("is not this loop's when its manifest names another project folder, there or gone", () => {
    const m = made();
    const root = path.join(m.dir, "another project");
    says(m, { root });
    expect(asked(m)).toBe("notThisLoops");
    mkdirSync(root);
    expect(asked(m)).toBe("notThisLoops");
    expect(asked(m, loopsDir(root, m.data))).toEqual(its(m, { root }));
  });

  // Such a path leads to whatever folder Tachikoma runs in, so it says nothing of whose copy this is.
  it.each(["", "."])("is not this loop's when its manifest's project folder is %j, though Tachikoma runs in that project", (root) => {
    const m = made();
    says(m, { root });
    expect(asked(m, loopsDir(process.cwd(), m.data))).toBe("notThisLoops");
  });

  it.each(["", "not a manifest", "null", "[]", '{"session":'])("is not this loop's when its manifest holds %j", (text) => {
    const m = made();
    writeFileSync(m.at("manifest.json"), text);
    expect(asked(m)).toBe("notThisLoops");
  });

  // On Windows and macOS the name in other letters leads there too. The manifest's link leads to a folder, as not every
  // machine can make one to a file; the test after these has that one, which followed would pass, as the other two would.
  const places: [string, (m: Made) => string, string, (m: Made) => string][] = [
    ["its folder", (m) => m.folder, ID.toUpperCase(), (m) => m.sibling],
    ["its manifest", (m) => m.at("manifest.json"), "Manifest.json", (m) => m.sibling],
    ["its work folder", (m) => m.at("work"), "Work", (m) => path.join(m.sibling, "work")],
  ];
  describe.each(places)("%s", (_, where, other, to) => {
    const spelled = (m: Made) => [where(m), path.join(path.dirname(where(m)), other)];

    it.each([["its own letters", 0], ["other letters", 1]] as const)("is not this loop's as a link, in %s", (_, n) => {
      const m = made();
      cut(where(m));
      link(to(m), spelled(m)[n]!);
      expect(asked(m)).toBe("notThisLoops");
    });

    it.each([["its own letters", 0], ["other letters", 1]] as const)("is not this loop's as a link that leads nowhere, in %s", (_, n) => {
      const m = made();
      cut(where(m));
      link(path.join(m.dir, "nowhere"), spelled(m)[n]!);
      expect(asked(m)).toBe("notThisLoops");
    });

    it("is not this loop's as the real one under other letters, which Tachikoma never makes", () => {
      const m = made();
      renameSync(where(m), spelled(m)[1]!);
      expect(asked(m)).toBe("notThisLoops");
    });

    it("is not this loop's as another kind of thing", () => {
      const m = made();
      const folder = lstatSync(where(m)).isDirectory();
      cut(where(m));
      if (folder) writeFileSync(where(m), "a file");
      else mkdirSync(where(m));
      expect(asked(m)).toBe("notThisLoops");
    });
  });

  it("is not this loop's when its manifest is a link to a file", (ctx) => {
    const m = made();
    unlinkSync(m.at("manifest.json"));
    try {
      symlinkSync(path.join(m.sibling, "manifest.json"), m.at("manifest.json"), "file");
    } catch {
      return ctx.skip("this machine cannot make a link to a file without more rights");
    }
    expect(asked(m)).toBe("notThisLoops");
  });

  it("is not this loop's without a work folder", () => {
    const m = made();
    cut(m.at("work"));
    expect(asked(m)).toBe("notThisLoops");
  });

  // Where the two are two things, the link must not hide behind the real one.
  it("is not this loop's with a link in other letters beside the real one", (ctx) => {
    if (cased) return ctx.skip("the two names are one here");
    for (const [, where, other, to] of places) {
      const m = made();
      link(to(m), path.join(path.dirname(where(m)), other));
      expect(asked(m)).toBe("notThisLoops");
    }
  });

  it("is not said to be none when the folder of copies cannot be listed: the error comes out", () => {
    const m = made();
    cut(path.join(m.data, "copies"));
    writeFileSync(path.join(m.data, "copies"), "a file");
    expect(() => asked(m)).toThrow("ENOTDIR");
  });

  it("is not said to be none when the folder of copies is a link whose place is away, and is the loop's again once it is back", () => {
    for (const name of ["copies", "Copies"]) {
      const m = made();
      const away = path.join(m.dir, "away");
      renameSync(path.join(m.data, "copies"), path.join(m.dir, "elsewhere"));
      link(away, path.join(m.data, name));
      expect(() => asked(m)).toThrow("ENOENT");
      if (name !== "copies" && !cased) continue; // two names here, so the copy is not found by this one
      renameSync(path.join(m.dir, "elsewhere"), away);
      expect(asked(m)).toEqual(its(m));
    }
  });

  it("is none when there is no data folder", () => {
    const m = made();
    cut(m.data);
    expect(asked(m)).toBe("none");
  });

  // What happens to the copy just before its own folder is listed, its name found in the folder of copies.
  const atItsListing = (m: Made, act: () => void) => {
    calls.list = (folder) => {
      if (folder !== m.folder) return;
      calls.list = () => {};
      act();
    };
    onTestFinished(() => void (calls.list = () => {}));
  };

  it("is not said to be none when its own folder may not be listed: the error comes out", () => {
    const m = made();
    atItsListing(m, () => {
      throw Object.assign(new Error("EPERM: made-up refusal"), { code: "EPERM" });
    });
    expect(() => asked(m)).toThrow("EPERM: made-up refusal");
    expect(asked(m)).toEqual(its(m));
  });

  it("is none when its folder goes while it is looked at", () => {
    const m = made();
    atItsListing(m, () => cut(m.folder));
    expect(copyOfLoop(m.data, m.loops, ID)).toBe("none");
    expect(existsSync(m.folder)).toBe(false);
  });

  it.each<[string, (m: Made) => void]>([
    ["its folder becomes a link that leads nowhere", (m) => {
      renameSync(m.folder, path.join(m.dir, "moved"));
      link(path.join(m.dir, "nowhere"), m.folder);
    }],
    ["the place a linked folder of copies leads to goes", (m) => renameSync(path.join(m.dir, "bigger place"), path.join(m.dir, "away"))],
  ])("is not said to be none when %s while it is looked at", (_, change) => {
    const m = made();
    renameSync(path.join(m.data, "copies"), path.join(m.dir, "bigger place"));
    link(path.join(m.dir, "bigger place"), path.join(m.data, "copies"));
    atItsListing(m, () => change(m));
    expect(() => copyOfLoop(m.data, m.loops, ID)).toThrow("ENOENT");
  });

  // What happens just before its manifest is read, the manifest found in its folder; not for asked(), which reads it too.
  const atItsReading = (m: Made, act: () => void) => {
    calls.read = (file) => {
      if (file !== m.at("manifest.json")) return;
      calls.read = () => {};
      act();
    };
    onTestFinished(() => void (calls.read = () => {}));
  };

  it("is not called another's when its manifest may not be read: the error comes out", () => {
    const m = made();
    atItsReading(m, () => {
      throw Object.assign(new Error("EPERM: made-up refusal"), { code: "EPERM" });
    });
    expect(() => copyOfLoop(m.data, m.loops, ID)).toThrow("EPERM: made-up refusal");
    expect(asked(m)).toEqual(its(m));
  });

  it.runIf(process.platform === "win32")("is not called another's while another program holds its manifest open: the error comes out", async () => {
    const m = made();
    // It lets go when its input ends, so also when this process does.
    const script = "$f = [IO.File]::Open($env:P, 'Open', 'Read', 'None'); 'held'; [void][Console]::In.ReadLine(); $f.Close()";
    const holder = spawn(system32("WindowsPowerShell/v1.0/powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", script], {
      env: { ...commandEnv(), P: m.at("manifest.json") },
    });
    const ended = new Promise<void>((resolve) => holder.on("close", () => resolve()));
    onTestFinished(async () => {
      holder.kill();
      await ended;
    });
    await new Promise<void>((resolve, reject) => {
      holder.stdout.on("data", (d) => String(d).includes("held") && resolve());
      void ended.then(() => reject(new Error("the helper ended before it held the file")));
    });
    expect(() => copyOfLoop(m.data, m.loops, ID)).toThrow("EBUSY");
    holder.stdin.end();
    await ended;
    expect(asked(m)).toEqual(its(m));
  });

  it("is none when its manifest goes just before it is read", () => {
    const m = made();
    atItsReading(m, () => unlinkSync(m.at("manifest.json")));
    expect(copyOfLoop(m.data, m.loops, ID)).toBe("none");
  });

  it("is not said to be none when the place a linked folder of copies leads to goes just before its manifest is read", () => {
    const m = made();
    renameSync(path.join(m.data, "copies"), path.join(m.dir, "bigger place"));
    link(path.join(m.dir, "bigger place"), path.join(m.data, "copies"));
    atItsReading(m, () => renameSync(path.join(m.dir, "bigger place"), path.join(m.dir, "away")));
    expect(() => copyOfLoop(m.data, m.loops, ID)).toThrow("ENOENT");
  });

  it("is not said to be none when its manifest is still listed though it could not be found: the error comes out", () => {
    const m = made();
    atItsReading(m, () => {
      throw Object.assign(new Error("ENOENT: made-up refusal"), { code: "ENOENT" });
    });
    expect(() => copyOfLoop(m.data, m.loops, ID)).toThrow("ENOENT: made-up refusal");
  });

  // The same plan, piece 30: the clean-up of old loops, which holds the loop's lock, removes the loop's copy by this. The
  // Docker given is a stand-in; the container's name is the one a launch gives it (cli.tsx).
  describe("and retired by the clean-up", () => {
    const REMOVAL = ["rm", "-f", `tachikoma-loop-${ID}`];
    // As made(), and with `changed` left out nothing in the copy is to be reviewed.
    const unchanged = () => {
      const m = made();
      writeFileSync(m.at("work/a.txt"), "made-up a\n");
      return m;
    };
    // Its answer; the Docker commands it gave are in `asked`, after each of which `answer` answers.
    const retire = async (m: Made, o: { answer?: DockerRun; remove?: (folder: string) => Promise<void> } = {}) => {
      const asked: string[][] = [];
      const run: DockerRun = async (args) => {
        asked.push(args);
        return o.answer ? o.answer(args) : ok();
      };
      return { answer: await retireCopy(m.data, m.loops, ID, run, o.remove), asked };
    };
    // Everything in the test's folder, less the folder of the merge locks, which taking one makes: a lock left behind shows.
    const all = (m: Made) => under(m.dir).filter(([at]) => at !== path.dirname(mergeLockFile(m.folder, m.data)));
    const besides = (m: Made, was = all(m)) => was.filter(([at]) => at !== m.folder && !at!.startsWith(m.folder + path.sep));
    const locks = (m: Made) => [copyLock(m.folder), mergeLockFile(m.at("work"), m.data)];

    it("is removed with nothing to review, once Docker has removed the loop's container by its name, both its locks held", async () => {
      const m = unchanged();
      const before = all(m);
      const seen: unknown[] = [];
      const answer: DockerRun = async () => {
        seen.push(locks(m).map((file) => existsSync(file)), all(m).filter(([at]) => !locks(m).includes(at!)));
        return ok();
      };
      expect(await retire(m, { answer })).toEqual({ answer: "removed", asked: [REMOVAL] });
      expect(seen).toEqual([[true, true], before]);
      expect(existsSync(m.folder)).toBe(false);
      expect(all(m)).toEqual(besides(m, before));
    });

    it("is kept as it was with a change to review, for tachi review to list", async () => {
      const m = made();
      const before = all(m);
      expect(await retire(m)).toEqual({ answer: "kept", asked: [REMOVAL] });
      expect(all(m)).toEqual(before);
      const r = io(m.data);
      expect(await reviewCommand([], r.io)).toBe(0);
      expect(r.out).toEqual(["Copies waiting for review (tachi review <name> opens one):", `  ${ID}  ${m.root}  ${when(m.manifest.at)}  1 change`]);
    });

    it("is kept with only what the box left that is never applied, which the review lists", async () => {
      const m = unchanged();
      mkdirSync(m.at("work/sub/.git"), { recursive: true });
      const before = all(m);
      expect((await retire(m)).answer).toBe("kept");
      expect(all(m)).toEqual(before);
    });

    it("is counted only once its container is gone, so what that wrote until then is kept", async () => {
      const m = unchanged();
      const answer: DockerRun = async () => (writeFileSync(m.at("work/a.txt"), "the last edit\n"), ok());
      expect(await retire(m, { answer })).toEqual({ answer: "kept", asked: [REMOVAL] });
      expect(readFileSync(m.at("work/a.txt"), "utf8")).toBe("the last edit\n");
    });

    // A review that applied a.txt and was cut short before it removed the copy.
    it("is kept when a file that was applied has changed in it since, and is removed when none has", async () => {
      for (const [since, want] of [["the last edit\n", "kept"], [undefined, "removed"]] as const) {
        const m = made();
        const [change, ...more] = (await toReview(m.manifest, m.folder, ID)).changes;
        expect(more).toEqual([]);
        expect(await applyChange(change!, { root: m.root, work: m.at("work"), base: m.at("base"), session: ID, manifest: m.manifest })).toEqual({ path: "a.txt", result: "applied" });
        expect(readFileSync(path.join(m.root, "a.txt"), "utf8")).toBe("edited\n");
        if (since !== undefined) writeFileSync(m.at("work/a.txt"), since);
        const before = all(m);
        expect(await retire(m)).toEqual({ answer: want, asked: [REMOVAL] });
        expect(all(m)).toEqual(want === "kept" ? before : besides(m, before));
      }
    });

    it.each<[string, (m: Made) => void]>([
      ["no folder of copies", (m) => cut(path.join(m.data, "copies"))],
      ["no folder of the loop's name", (m) => cut(m.folder)],
      ["a folder with an edit but no manifest", (m) => unlinkSync(m.at("manifest.json"))],
    ])("is absent with %s: nothing is touched, no lock is made and Docker is not asked", async (_, change) => {
      const m = made();
      change(m);
      const before = under(m.dir);
      expect(await retire(m)).toEqual({ answer: "absent", asked: [] });
      expect(under(m.dir)).toEqual(before);
    });

    const swapped = (m: Made, where: string, to = path.join(m.dir, "nowhere")) => {
      renameSync(where, path.join(m.dir, "moved"));
      link(to, where);
    };
    it.each<[string, (m: Made) => void]>([
      ["it names another session", (m) => says(m, { session: OTHER })],
      ["it names another project", (m) => says(m, { root: path.join(m.dir, "another project") })],
      ["its manifest cannot be read", (m) => writeFileSync(m.at("manifest.json"), "not a manifest")],
      ["the folder of copies is a link whose place is away", (m) => swapped(m, path.join(m.data, "copies"))],
      ["its folder is a link whose place is away", (m) => swapped(m, m.folder)],
      ["its folder is a link to another folder", (m) => swapped(m, m.folder, m.sibling)],
      ["its manifest is a link that leads nowhere", (m) => swapped(m, m.at("manifest.json"))],
      ["its work folder is a link whose place is away", (m) => swapped(m, m.at("work"))],
      ["the folder of copies cannot be listed", (m) => {
        cut(path.join(m.data, "copies"));
        writeFileSync(path.join(m.data, "copies"), "a file");
      }],
      ["its folder may not be listed", (m) => {
        calls.list = (folder) => {
          if (folder === m.folder) throw Object.assign(new Error("EPERM: made-up refusal"), { code: "EPERM" });
        };
        onTestFinished(() => void (calls.list = () => {}));
      }],
    ])("fails when %s: nothing is touched, no lock is made and Docker is not asked", async (_, change) => {
      const m = unchanged();
      change(m);
      const list = calls.list;
      const everything = () => {
        calls.list = () => {};
        const got = under(m.dir);
        calls.list = list;
        return got;
      };
      const before = everything();
      expect(await retire(m)).toEqual({ answer: "failed", asked: [] });
      expect(everything()).toEqual(before);
    });

    // The copy changes while its merge lock is taken over from a process that is gone, its own lock held by then.
    it.each<[string, string, (m: Made) => void]>([
      ["is gone", "absent", (m) => cut(m.folder)],
      ["is another session's", "failed", (m) => says(m, { session: OTHER })],
      ["is out of reach", "failed", (m) => {
        const copies = path.join(m.data, "copies");
        unlinkSync(copies); // the link alone
        link(path.join(m.dir, "nowhere"), copies);
      }],
      ["has a change", "kept", (m) => writeFileSync(m.at("work/a.txt"), "edited since\n")],
    ])("is looked at again under its locks: one that %s by then is %s", async (_, want, change) => {
      const m = unchanged();
      renameSync(path.join(m.data, "copies"), path.join(m.dir, "bigger place"));
      link(path.join(m.dir, "bigger place"), path.join(m.data, "copies"));
      const [own, merges] = locks(m) as [string, string];
      mkdirSync(path.dirname(merges), { recursive: true });
      writeFileSync(merges, "4242");
      const asks = vi.spyOn(process, "kill").mockImplementation(() => {
        expect(existsSync(own)).toBe(true);
        change(m);
        throw Object.assign(new Error("made-up: no such process"), { code: "ESRCH" });
      });
      onTestFinished(() => asks.mockRestore());
      expect(await retire(m)).toEqual({ answer: want, asked: want === "kept" ? [REMOVAL] : [] });
      expect(asks.mock.calls).toEqual([[4242, 0]]);
    });

    // As a crash leaves one, its process number another program's since.
    it.each([["its own lock", 0], ["the merge lock of its work folder", 1]] as const)(
      "fails while another process holds %s, not waited for: nothing is touched and Docker is not asked; the next call removes it",
      async (_, n) => {
        const m = unchanged();
        const lock = locks(m)[n]!;
        const before = all(m);
        mkdirSync(path.dirname(lock), { recursive: true });
        writeFileSync(lock, String(liveSession()));
        const held = all(m);
        expect(await retire(m)).toEqual({ answer: "failed", asked: [] });
        expect(all(m)).toEqual(held);
        unlinkSync(lock);
        expect((await retire(m)).answer).toBe("removed");
        expect(all(m)).toEqual(besides(m, before));
      },
    );

    it.each<[string, DockerRun]>([
      ["with an error", async () => ({ code: 1, out: "", err: "Error response from daemon: made-up failure\n" })],
      ["with an exit code and the name all the same", async () => ({ code: 1, out: `${REMOVAL[2]}\n`, err: "" })],
      ["by not being there", async () => "missing"],
      ["by not starting", async () => {
        throw new Error("spawn EPERM");
      }],
    ])("fails, the copy whole, when Docker answers the container's removal %s", async (_, answer) => {
      const m = unchanged();
      const before = all(m);
      expect(await retire(m, { answer })).toEqual({ answer: "failed", asked: [REMOVAL] });
      expect(all(m)).toEqual(before);
    });

    it.each<[string, (m: Made) => void]>([
      ["its work folder has gone", (m) => renameSync(m.at("work"), m.at("elsewhere"))],
      ["a file changed and its copy from the launch is out of reach", (m) => (writeFileSync(m.at("work/a.txt"), "edited\n"), swapped(m, m.at("base")))],
    ])("fails when it cannot be counted, as when %s", async (_, change) => {
      const m = unchanged();
      let left: unknown;
      const answer: DockerRun = async () => {
        change(m);
        left = all(m).filter(([at]) => !locks(m).includes(at!));
        return ok();
      };
      expect(await retire(m, { answer })).toEqual({ answer: "failed", asked: [REMOVAL] });
      expect(all(m)).toEqual(left);
    });

    // The two sides of the unlink of manifest.json, which removeCopy does first.
    it("fails when its removal is cut before the manifest goes: the copy is whole, and the next call removes it", async () => {
      const m = unchanged();
      const before = all(m);
      const remove = async () => {
        throw new Error("made-up failure");
      };
      expect((await retire(m, { remove })).answer).toBe("failed");
      expect(all(m)).toEqual(before);
      expect((await retire(m)).answer).toBe("removed");
      expect(all(m)).toEqual(besides(m, before));
    });

    it("fails when its removal is cut after the manifest went: the next call finds none, and leaves the files there", async () => {
      const m = unchanged();
      const before = all(m);
      const remove = async (folder: string) => {
        await unlink(path.join(folder, "manifest.json"));
        throw new Error("made-up failure");
      };
      expect((await retire(m, { remove })).answer).toBe("failed");
      const left = before.filter(([at]) => at !== m.at("manifest.json"));
      expect(all(m)).toEqual(left);
      expect(await retire(m)).toEqual({ answer: "absent", asked: [] });
      expect(all(m)).toEqual(left);
    });
  });
});
