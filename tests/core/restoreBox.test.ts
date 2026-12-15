import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { type Announced, Checkpoints, LIST } from "../../src/core/checkpoints.js";
import { PermissionGate } from "../../src/core/permissions.js";
import { restoreCode } from "../../src/core/restore.js";
import { REWIND_WORDS } from "../../src/core/rewindWords.js";
import { Session } from "../../src/core/session.js";
import { CHECKPOINTS, INCOMPLETE, RESTORES } from "../../src/core/sessions.js";
import { type Prompt, Transcript } from "../../src/core/transcript.js";
import { mergeCopy } from "../../src/core/writer.js";
import { WHERE } from "../../src/core/writerText.js";
import { LocalExecutor, LocalWorkspace } from "../../src/exec/local.js";
import type { Workspace } from "../../src/exec/workspace.js";
import { BoxWorkspace, RAW } from "../../src/sandbox/boxWorkspace.js";
import { type DockerRun, HostFileError, launch } from "../../src/sandbox/docker.js";
import { BoxState } from "../../src/sandbox/executor.js";
import { writerCopy } from "../../src/sandbox/writerCopy.js";
import { Bus, FakeProvider, reply, tempDir } from "../helpers.js";

// The fast-merge plan, step 10c: Restore code's list, the conversation file and the marker file, each made to fail when a
// test says so. `write` is asked with the bytes of each write to a list.jsonl: true refuses it. `close` is asked at each
// close of a list.jsonl with the count of those closed before it: true closes it, then refuses the close. While `saving`
// is false every append to the conversation file (s1.jsonl) is refused; `marks` refuses that many of the marker file's
// next writes, and `marked` counts the marker file's writes tried.
const fsx = vi.hoisted(() => ({
  lists: new Set<number>(),
  closed: 0,
  write: undefined as ((text: string) => boolean) | undefined,
  close: undefined as ((k: number) => boolean) | undefined,
  saving: true,
  marks: 0,
  marked: 0,
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const refused = (what: string) => Object.assign(new Error(`EIO: i/o error, ${what}`), { code: "EIO" });
  const openSync = (file: string, ...rest: unknown[]): number => {
    const fd = (fs.openSync as (...a: unknown[]) => number)(file, ...rest);
    if (/[\\/]list\.jsonl$/.test(String(file))) fsx.lists.add(fd);
    return fd;
  };
  const writeSync = (fd: number, data: string | NodeJS.ArrayBufferView, ...rest: unknown[]): number => {
    if (fsx.lists.has(fd) && typeof data !== "string") {
      const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength).subarray(typeof rest[0] === "number" ? rest[0] : 0);
      if (fsx.write?.(bytes.toString("utf8"))) throw refused("write");
    }
    return (fs.writeSync as (...a: unknown[]) => number)(fd, data, ...rest);
  };
  const closeSync = (fd: number) => {
    const list = fsx.lists.delete(fd);
    fs.closeSync(fd);
    if (list && fsx.close?.(fsx.closed++)) throw refused("close");
  };
  const appendFileSync = (file: string, ...rest: unknown[]) => {
    if (!fsx.saving && /[\\/]s1\.jsonl$/.test(String(file))) throw refused("write");
    return (fs.appendFileSync as (...a: unknown[]) => void)(file, ...rest);
  };
  const writeFileSync = (file: string, ...rest: unknown[]) => {
    if (/[\\/]copies-incomplete$/.test(String(file))) {
      fsx.marked++;
      if (fsx.marks > 0) {
        fsx.marks--;
        throw refused("write");
      }
    }
    return (fs.writeFileSync as (...a: unknown[]) => void)(file, ...rest);
  };
  return { ...fs, openSync, writeSync, closeSync, appendFileSync, writeFileSync };
});

// Release 9 plan, step 14: Restore code in the sandbox's two modes, and in mixed places (Q13 (a)), through the box's
// workspace with the host's Node standing in for Docker (as tests/sandbox/boxBytes.test.ts's): no Docker is run.

const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const R = REWIND_WORDS.reasons;
// The new file a swap stages beside its target (step 9, the user's choice of name).
const LEFTOVER = /^.+\.tachikoma-restore\.\d+\.[0-9a-f]{8}\.tmp$/;
const enospc = () => Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });

// The host's Node in Docker's place: a call into the box (`exec -i`) runs what follows the wrapper's "_" as `node -e`,
// and is recorded. `fails` is asked about each raw run (its way, "out" or "in", and its file): when it says so, the
// runner rejects as for the host's own file failing part way (HostFileError), as docker.ts's does. `gone` is asked
// about each helper call (its operation and path): from the first it says yes to, no docker program is there, as when
// Docker stops. Any other docker command (the group kill) is answered with exit 0, and the box is said to run.
function standIn(o: { fails?: (way: string, file: string) => boolean; gone?: (op: string, file: string) => boolean } = {}) {
  const calls: string[][] = [];
  let gone = false;
  const run: DockerRun = async (args, opts = {}) => {
    calls.push(args);
    if (!gone && opts.input && o.gone) {
      const { request } = JSON.parse(opts.input.toString("utf8"));
      gone = o.gone(request.op, request.path ?? "");
    }
    if (gone) return "missing";
    if (args.includes("{{.State.Running}}")) return { code: 0, out: "true\n", err: "" };
    if (args[0] !== "exec" || args[1] !== "-i") return { code: 0, out: "", err: "" };
    const rest = args.slice(args.indexOf("_") + 1);
    if (rest[0] === RAW && o.fails?.(rest[1]!, rest[2]!)) throw new HostFileError(enospc());
    return launch(process.execPath, ["-e", ...rest], opts);
  };
  return { run, calls };
}

// The test's own folder: the project's real folder, the box's folder (`work`: the real folder in live mode; in copy
// mode the copy, which the box sees as /work whichever launch made it, so one host folder plays every copy), and the
// sessions' folders. Each named by its real place, as the store keys each file by it.
function setup() {
  const top = tempDir("tachi-restorebox-");
  for (const d of ["project", "work"]) mkdirSync(path.join(top, d));
  const real = realpathSync.native(path.join(top, "project"));
  const work = realpathSync.native(path.join(top, "work"));
  const folder = (id: string) => path.join(top, "sessions", id);
  return { real, work, folder };
}
const at = (root: string, p: string) => path.join(root, ...p.split("/"));
function put(root: string, p: string, body: string | Buffer) {
  mkdirSync(path.dirname(at(root, p)), { recursive: true });
  writeFileSync(at(root, p), body);
}
const text = (root: string, p: string) => readFileSync(at(root, p), "utf8");

// A copy-mode launch's copy: the box's folder made afresh from the real folder, as each launch makes its own.
function copyOf(real: string, work: string) {
  rmSync(work, { recursive: true });
  cpSync(real, work, { recursive: true });
}

// Every entry under `root`, each file with its bytes, so a folder can be compared byte for byte.
function snapshot(root: string): Record<string, string> {
  const all: Record<string, string> = {};
  const walk = (rel: string) => {
    for (const e of readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const p = path.join(rel, e.name);
      if (e.isDirectory()) {
        all[`${p}${path.sep}`] = "";
        walk(p);
      } else all[p] = readFileSync(path.join(root, p)).toString("base64");
    }
  };
  walk("");
  return all;
}

// The lead's write as step 12 makes it, in the session's `folder`: announced, written, and its fingerprint recorded.
async function write(store: Checkpoints, folder: string, n: number, root: string, p: string, body: string | Buffer) {
  const a = await store.before(folder, n, at(root, p));
  put(root, p, body);
  store.ended(folder, a.change, sha(body));
}

// Prompts `from` to `to`, each typed with copies taken in its place, as the conversation file's reader gives them.
const typed = (...runs: [from: number, to: number, place: string][]): Prompt[] =>
  runs.flatMap(([from, to, place]) => Array.from({ length: to - from + 1 }, (_, i) => ({ n: from + i, words: `prompt ${from + i}`, copies: place, at: 2 * (from + i) - 1 })));

// Restore code to before prompt `n` in the session's `folder`, the question answered yes; what it was asked is kept.
async function restore(store: Checkpoints, workspace: Workspace, folder: string, n: number, prompts: Prompt[]) {
  const asked: string[][] = [];
  const got = await restoreCode({ store, workspace, folder, read: { accepted: prompts, incomplete: [] }, n, ask: async (names) => (asked.push(names), true) });
  return { got, asked };
}
const done = <T extends { kind: string }>(got: T) => {
  if (got.kind !== "done") throw new Error(`expected a restore, got ${JSON.stringify(got)}`);
  return got as Extract<T, { kind: "done" }>;
};
const restores = (folder: string) => (existsSync(path.join(folder, RESTORES)) ? readdirSync(path.join(folder, RESTORES)) : []);
const leftovers = (root: string) => readdirSync(root, { recursive: true, encoding: "utf8" }).filter((n) => LEFTOVER.test(path.basename(n)));

describe("Restore code in the sandbox's two modes, and in mixed places (release 9 plan, step 14)", () => {
  it("changes nothing in live mode when the box has stopped, and answers that the sandbox has stopped", async () => {
    const { real, folder } = setup();
    const s1 = folder("s1");
    put(real, "a.txt", "a0");
    const store = new Checkpoints(new BoxWorkspace("box1", standIn().run, real), "live");
    await write(store, s1, 1, real, "a.txt", "a1");
    const fake = standIn();
    const state = new BoxState("box1", fake.run);
    state.fail("the box stopped");
    const box = new BoxWorkspace("box1", fake.run, real, state);
    expect(box.stopped).toBe(true);
    const { got, asked } = await restore(store, box, s1, 1, typed([1, 1, "live"]));
    expect(got).toEqual({ kind: "boxStopped" });
    expect(asked).toEqual([]);
    expect([text(real, "a.txt"), restores(s1), fake.calls]).toEqual(["a1", [], []]);
    // The store's refusal comes first: starting again would not help a prompt too old either.
    expect((await restore(store, box, s1, 1, typed([1, 101, "live"]))).got).toEqual({ kind: "refused", refusal: { why: "old" } });
  });

  // The user's choice (step 14, A (a)): the flag is looked at again once the files have been looked at, as a look can
  // be the call that finds Docker gone.
  it("changes nothing in live mode when the box stops while the files are looked at, and answers that the sandbox has stopped", async () => {
    const { real, folder } = setup();
    const s1 = folder("s1");
    put(real, "a.txt", "a0");
    put(real, "b.txt", "b0");
    const store = new Checkpoints(new BoxWorkspace("box1", standIn().run, real), "live");
    await write(store, s1, 1, real, "a.txt", "a1");
    await write(store, s1, 1, real, "b.txt", "b1");
    const box = new BoxWorkspace("box1", standIn({ gone: (op, file) => op === "look" && path.basename(file) === "b.txt" }).run, real);
    expect(box.stopped).toBe(false);
    const { got, asked } = await restore(store, box, s1, 1, typed([1, 1, "live"]));
    expect([got, asked, box.stopped]).toEqual([{ kind: "boxStopped" }, [], true]);
    expect([text(real, "a.txt"), text(real, "b.txt"), restores(s1)]).toEqual(["a1", "b1", []]);
  });

  // The user's choice (step 14, A (a)): "changed nothing" is said only while it is true.
  it("names each file not put back when the box stops part way through the files, after one was put back", async () => {
    const { real, folder } = setup();
    const s1 = folder("s1");
    for (const p of ["a.txt", "b.txt", "c.txt"]) put(real, p, `${p[0]}0`);
    const store = new Checkpoints(new BoxWorkspace("box1", standIn().run, real), "live");
    for (const p of ["a.txt", "b.txt", "c.txt"]) await write(store, s1, 1, real, p, `${p[0]}1`);
    const box = new BoxWorkspace("box1", standIn({ gone: (op, file) => op === "copyOut" && path.basename(file) === "b.txt" }).run, real);
    const r = done((await restore(store, box, s1, 1, typed([1, 1, "live"]))).got);
    const lost = { reason: expect.stringMatching(/^its safety copy could not be saved \(The sandbox stopped working: /) };
    expect(r).toMatchObject({ put: 1, notPut: [{ path: at(real, "b.txt"), ...lost }, { path: at(real, "c.txt"), ...lost }] });
    expect([text(real, "a.txt"), text(real, "b.txt"), text(real, "c.txt"), box.stopped]).toEqual(["a0", "b1", "c1", true]);
  });

  // Step 14's review (the user's choice): the flag is looked at again after the yes, before any folder is made.
  it("changes nothing in live mode when the box stops while the question is open, and answers that the sandbox has stopped", async () => {
    const { real, folder } = setup();
    const s1 = folder("s1");
    put(real, "a.txt", "a0");
    const store = new Checkpoints(new BoxWorkspace("box1", standIn().run, real), "live");
    await write(store, s1, 1, real, "a.txt", "a1");
    put(real, "a.txt", "by hand");
    const fake = standIn();
    const state = new BoxState("box1", fake.run);
    const box = new BoxWorkspace("box1", fake.run, real, state);
    const asked: string[][] = [];
    // The box found stopped (as by another tool's call) while the user answers.
    const ask = async (names: string[]) => (asked.push(names), state.fail("the box stopped"), true);
    const got = await restoreCode({ store, workspace: box, folder: s1, read: { accepted: typed([1, 1, "live"]), incomplete: [] }, n: 1, ask });
    expect([got, asked]).toEqual([{ kind: "boxStopped" }, [[at(real, "a.txt")]]]);
    expect([text(real, "a.txt"), restores(s1)]).toEqual(["by hand", []]);
  });

  // The user's choice (step 14, A (i)): the "sandbox has stopped" answer is live mode's alone, as its line's "start
  // Tachikoma again" would not help in copy mode, where a new launch makes a new copy; copy mode keeps each file's
  // line.
  it("names each file not put back in copy mode when the box has stopped, never the live-mode answer", async () => {
    const { real, work, folder } = setup();
    const s1 = folder("s1");
    put(real, "a.txt", "a0");
    copyOf(real, work);
    const store = new Checkpoints(new BoxWorkspace("box1", standIn().run, work), "copy L1");
    await write(store, s1, 1, work, "a.txt", "a1");
    const fake = standIn();
    const state = new BoxState("box1", fake.run);
    state.fail("the box stopped");
    const r = done((await restore(store, new BoxWorkspace("box1", fake.run, work, state), s1, 1, typed([1, 1, "copy L1"]))).got);
    expect(r).toMatchObject({ put: 0, notPut: [{ path: at(work, "a.txt"), reason: expect.stringMatching(/^The sandbox stopped working: the box stopped/) }] });
    expect([text(work, "a.txt"), fake.calls]).toEqual(["a1", []]);
  });

  it("puts back only the copy's folder in copy mode, leaving the project's real folder byte for byte as it was", async () => {
    const { real, work, folder } = setup();
    const s1 = folder("s1");
    // A file that is not UTF-8, with CRLF endings, as well as text.
    const binary = Buffer.from([0xff, 0xfe, 0x00, 0x0d, 0x0a, 0x80]);
    put(real, "a.txt", "a0");
    put(real, "sub/b.bin", binary);
    put(real, "c.txt", "c0");
    copyOf(real, work);
    const was = snapshot(real);
    const store = new Checkpoints(new BoxWorkspace("box1", standIn().run, work), "copy L1");
    await write(store, s1, 1, work, "a.txt", "a1");
    await write(store, s1, 1, work, "made/new.txt", "made");
    await write(store, s1, 2, work, "sub/b.bin", "b2");
    const r = done((await restore(store, new BoxWorkspace("box1", standIn().run, work), s1, 1, typed([1, 2, "copy L1"]))).got);
    expect(r).toMatchObject({ put: 3, notPut: [], cannot: [] });
    expect([text(work, "a.txt"), readFileSync(at(work, "sub/b.bin")), existsSync(at(work, "made/new.txt")), text(work, "c.txt")]).toEqual(["a0", binary, false, "c0"]);
    expect(snapshot(real)).toEqual(was);
    expect(leftovers(work)).toEqual([]);
  });

  it("refuses Restore code when its copies were taken in another place, naming that place beside this one, and touches nothing", async () => {
    const { real, work, folder } = setup();
    // Another copy's: copy A's launch took them, and copy B's launch, in the same box folder, is asked.
    const s1 = folder("s1");
    put(real, "a.txt", "a0");
    copyOf(real, work);
    await write(new Checkpoints(new BoxWorkspace("box1", standIn().run, work), "copy A"), s1, 1, work, "a.txt", "a1");
    copyOf(real, work);
    const inB = new Checkpoints(new BoxWorkspace("box2", standIn().run, work), "copy B");
    const fromB = await restore(inB, new BoxWorkspace("box2", standIn().run, work), s1, 1, typed([1, 1, "copy A"]));
    expect([fromB.got, inB.place]).toEqual([{ kind: "refused", refusal: { why: "place", places: ["copy A"] } }, "copy B"]);
    expect([text(work, "a.txt"), restores(s1)]).toEqual(["a0", []]);
    // Live mode's, then asked with no sandbox, in the real folder.
    const s2 = folder("s2");
    await write(new Checkpoints(new BoxWorkspace("box3", standIn().run, real), "live"), s2, 1, real, "a.txt", "a1");
    const off = new Checkpoints(new LocalWorkspace(real), "off");
    const fromOff = await restore(off, new LocalWorkspace(real), s2, 1, typed([1, 1, "live"]));
    expect([fromOff.got, off.place]).toEqual([{ kind: "refused", refusal: { why: "place", places: ["live"] } }, "off"]);
    expect([text(real, "a.txt"), restores(s2)]).toEqual(["a1", []]);
  });

  it("in a session resumed in copy B, restores a prompt typed in B in B's copy alone, and refuses one typed in copy A", async () => {
    const { real, work, folder } = setup();
    const s1 = folder("s1");
    put(real, "x.txt", "x0");
    // Copy A's launch: prompts 1 and 2 edit x.txt, and the review applies them to the real folder at the exit.
    copyOf(real, work);
    const inA = new Checkpoints(new BoxWorkspace("box1", standIn().run, work), "copy A");
    await write(inA, s1, 1, work, "x.txt", "xA1");
    await write(inA, s1, 2, work, "x.txt", "xA2");
    put(real, "x.txt", text(work, "x.txt"));
    // Copy B's launch resumes the session: its copy is made afresh, and prompts 3 and 4 edit the same file.
    copyOf(real, work);
    const inB = new Checkpoints(new BoxWorkspace("box2", standIn().run, work), "copy B");
    await write(inB, s1, 3, work, "x.txt", "xB3");
    await write(inB, s1, 4, work, "x.txt", "xB4");
    const was = snapshot(real);
    const prompts = typed([1, 2, "copy A"], [3, 4, "copy B"]);
    const boxB = new BoxWorkspace("box2", standIn().run, work);
    const toA = await restore(inB, boxB, s1, 1, prompts);
    expect(toA.got).toEqual({ kind: "refused", refusal: { why: "place", places: ["copy A"] } });
    expect([text(work, "x.txt"), restores(s1)]).toEqual(["xB4", []]);
    const toB = await restore(inB, boxB, s1, 3, prompts);
    expect(toB.asked).toEqual([]);
    expect(done(toB.got)).toMatchObject({ put: 1, notPut: [], cannot: [] });
    expect(text(work, "x.txt")).toBe("xA2");
    expect(snapshot(real)).toEqual(was);
  });

  // queue.ts's switchTo: the window's sandbox carries on across an in-window /resume, so its place does too.
  it("still restores code after an in-window /resume, as the window keeps its box and so its place", async () => {
    const { real, work, folder } = setup();
    const [s1, s2] = [folder("s1"), folder("s2")];
    put(real, "a.txt", "a0");
    put(real, "b.txt", "b0");
    copyOf(real, work);
    // One launch's box and store, as the window's: session 1, then /resume into session 2, then back into session 1.
    const box = new BoxWorkspace("box1", standIn().run, work);
    const store = new Checkpoints(box, "copy L1");
    await write(store, s1, 1, work, "a.txt", "a1");
    await write(store, s2, 1, work, "b.txt", "b1");
    await write(store, s1, 2, work, "a.txt", "a2");
    const one = await restore(store, box, s1, 1, typed([1, 2, "copy L1"]));
    expect(one.asked).toEqual([]);
    expect(done(one.got)).toMatchObject({ put: 1, notPut: [] });
    expect([text(work, "a.txt"), text(work, "b.txt")]).toEqual(["a0", "b1"]);
    expect(done((await restore(store, box, s2, 1, typed([1, 1, "copy L1"]))).got)).toMatchObject({ put: 1, notPut: [] });
    expect([text(work, "a.txt"), text(work, "b.txt")]).toEqual(["a0", "b0"]);
  });

  it("skips a file whose stream fails on the host, restores the others, and leaves the box on", async () => {
    const { real, folder } = setup();
    const s1 = folder("s1");
    for (const p of ["a.txt", "b.txt", "c.txt"]) put(real, p, `${p[0]}0`);
    const store = new Checkpoints(new BoxWorkspace("box1", standIn().run, real), "live");
    for (const p of ["a.txt", "b.txt", "c.txt"]) await write(store, s1, 1, real, p, `${p[0]}1`);
    // b.txt's safety copy fails writing on the host; c.txt's put-back fails reading its copy on the host.
    const fake = standIn({ fails: (way, file) => (way === "out" && path.basename(file) === "b.txt") || (way === "in" && path.basename(file).startsWith("c.txt.")) });
    const state = new BoxState("box1", fake.run);
    const box = new BoxWorkspace("box1", fake.run, real, state);
    const r = done((await restore(store, box, s1, 1, typed([1, 1, "live"]))).got);
    expect(r).toMatchObject({
      put: 1,
      notPut: [
        { path: at(real, "b.txt"), reason: R.safetyCopy("ENOSPC: no space left on device, write") },
        { path: at(real, "c.txt"), reason: "ENOSPC: no space left on device, write" },
      ],
    });
    expect([text(real, "a.txt"), text(real, "b.txt"), text(real, "c.txt"), leftovers(real)]).toEqual(["a0", "b1", "c1", []]);
    expect(state.broken).toBeUndefined();
    expect(await box.readText(at(real, "a.txt"))).toBe("a0");
  });
});

// The fast-merge plan, step 8: a merge's files recorded for Restore code through the box with one batched look and one
// batched take, each record one moment's state, as one copy out's is today.
describe("a merge's records for Restore code through the box, batched (the fast-merge plan, step 8)", () => {
  type Request = { op: string; path?: string; paths?: string[]; expect?: ({ folder: string; file: string } | null)[] };
  // The stand-in's runner, each call into the box named by its helper job, or "raw out" and "raw in" for a raw run, its
  // request kept; `on` is told each job and its request before it runs, and an answer it gives is that call's instead.
  function counting(on?: (op: string, request: Request) => { code: number; out: string; err: string } | void) {
    const { run } = standIn();
    const jobs: { op: string; request?: Request }[] = [];
    const counted: DockerRun = async (args, o = {}) => {
      if (args[0] === "exec" && args[1] === "-i") {
        const rest = args.slice(args.indexOf("_") + 1);
        const request = rest[0] === RAW ? undefined : (JSON.parse(o.input!.toString("utf8")) as { request: Request }).request;
        const op = request?.op ?? `raw ${rest[1]}`;
        jobs.push({ op, ...(request && { request }) });
        const answer = on?.(op, request!);
        if (answer) return answer;
      }
      return run(args, o);
    };
    return { run: counted, jobs, ops: () => jobs.map((j) => j.op) };
  }
  // The store's many-files form, each announcement kept; `each` decides whether it goes on, yes when not given.
  async function many(store: Checkpoints, folder: string, n: number, given: string[], each?: (a: Announced, k: number) => boolean) {
    const told: Announced[] = [];
    await store.beforeMany(folder, n, given, (a, k) => (told.push(a), each ? each(a, k) : true));
    return told;
  }
  type Row = { t: string; id: string; path: string; abs?: string; copy?: { name: string; sha256: string; mode: number } | string };
  const rows = (folder: string) =>
    readFileSync(path.join(folder, CHECKPOINTS, LIST), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Row);
  // The copy files in the store's folder, and the names its rows give.
  const copyFiles = (folder: string) => readdirSync(path.join(folder, CHECKPOINTS)).filter((n) => n !== LIST).sort();
  const named = (folder: string) => rows(folder).flatMap((r) => (typeof r.copy === "object" ? [r.copy.name] : [])).sort();
  const looks = async (real: string, given: string[]) => (await new BoxWorkspace("box1", standIn().run, real).lookMany(given)) as Extract<Awaited<ReturnType<BoxWorkspace["look"]>>, { kind: "file" }>[];
  // A link to a folder at `p`, which every system here can make (a junction on Windows), and its removal, never followed.
  const link = (real: string, p: string) => {
    mkdirSync(at(real, "elsewhere"), { recursive: true });
    symlinkSync(at(real, "elsewhere"), at(real, p), "junction");
  };
  const unlink = (real: string, p: string) => (process.platform === "win32" ? rmdirSync(at(real, p)) : unlinkSync(at(real, p)));

  it("records a short list and a longer one with the same calls into the box: one batched look and one batched take, each file expected by its look's identities", async () => {
    const { real, folder } = setup();
    const names = ["a.txt", "b.txt", "c.txt", "d.txt", "sub/e.txt"];
    for (const p of names) put(real, p, `${p} before`);
    for (const list of [names.slice(0, 2), names]) {
      const s = folder(`s${list.length}`);
      const given = list.map((p) => at(real, p));
      const box = counting();
      await many(new Checkpoints(new BoxWorkspace("box1", box.run, real), "live"), s, 1, given);
      expect(box.ops()).toEqual(["lookMany", "takeMany"]);
      expect(box.jobs.map((j) => j.request!.paths)).toEqual([given, given]);
      expect(box.jobs[1]!.request!.expect).toEqual((await looks(real, given)).map((l) => ({ folder: l.folder, file: l.file })));
    }
  });

  it("keeps each copy's bytes from before with the look's hash and mode, and Restore code puts back a merge recorded so", async () => {
    const { real, folder } = setup();
    const s1 = folder("s1");
    const binary = Buffer.from([0xff, 0xfe, 0x00, 0x0d, 0x0a, 0x80]);
    put(real, "a.txt", "a0");
    put(real, "sub/b.bin", binary);
    const given = [at(real, "a.txt"), at(real, "sub/b.bin")];
    const seen = await looks(real, given);
    const store = new Checkpoints(new BoxWorkspace("box1", standIn().run, real), "live");
    const told = await many(store, s1, 1, given);
    expect(rows(s1).map((r) => [r.t, r.path, r.copy])).toEqual([
      ["about", given[0], { name: told[0]!.change.copy, sha256: sha("a0"), mode: seen[0]!.mode }],
      ["about", given[1], { name: told[1]!.change.copy, sha256: sha(binary), mode: seen[1]!.mode }],
    ]);
    expect([readFileSync(path.join(s1, CHECKPOINTS, told[0]!.change.copy!), "utf8"), readFileSync(path.join(s1, CHECKPOINTS, told[1]!.change.copy!))]).toEqual(["a0", binary]);
    // The merge's write, and its "after" rows with the executable bit, as a merge's are.
    put(real, "a.txt", "a1");
    put(real, "sub/b.bin", "b1");
    store.ended(s1, told[0]!.change, sha("a1"), false);
    store.ended(s1, told[1]!.change, sha("b1"), false);
    const r = done((await restore(store, new BoxWorkspace("box1", standIn().run, real), s1, 1, typed([1, 1, "live"]))).got);
    expect(r).toMatchObject({ put: 2, notPut: [], cannot: [] });
    expect([text(real, "a.txt"), readFileSync(at(real, "sub/b.bin"))]).toEqual(["a0", binary]);
    expect(leftovers(real)).toEqual([]);
  });

  it("records a file not there as absent from its look, with no copy file, and never asks the take for it", async () => {
    const { real, folder } = setup();
    const s1 = folder("s1");
    put(real, "a.txt", "a0");
    const given = [at(real, "a.txt"), at(real, "c.txt"), at(real, "new/d.txt")];
    const box = counting();
    const told = await many(new Checkpoints(new BoxWorkspace("box1", box.run, real), "live"), s1, 1, given);
    expect(box.ops()).toEqual(["lookMany", "takeMany"]);
    expect(box.jobs[1]!.request!.paths).toEqual([given[0]]);
    expect(rows(s1).map((r) => [r.path, typeof r.copy === "object" ? "a copy" : r.copy])).toEqual([
      [given[0], "a copy"],
      [given[1], "absent"],
      [given[2], "absent"],
    ]);
    expect(told.map((a) => a.change.copy !== undefined)).toEqual([true, false, false]);
    expect(copyFiles(s1)).toEqual([told[0]!.change.copy]);
    // A list of files none of which is there: no take at all.
    const s2 = folder("s2");
    const only = counting();
    await many(new Checkpoints(new BoxWorkspace("box1", only.run, real), "live"), s2, 1, [given[1]!]);
    expect(only.ops()).toEqual(["lookMany"]);
    expect(copyFiles(s2)).toEqual([]);
  });

  // As the one-file route removes them for every file that is not already a first change under the prompt, whether a
  // copy is then taken or not (Checkpoints.before).
  it("removes the copies of prompts no longer among the 100 most recent when its list takes no copy, as its files are not there", async () => {
    const { real, folder } = setup();
    const s1 = folder("s1");
    put(real, "a.txt", "a0");
    const store = new Checkpoints(new BoxWorkspace("box1", standIn().run, real), "live");
    const old = await store.before(s1, 1, at(real, "a.txt"));
    expect(copyFiles(s1)).toEqual([old.change.copy]);
    const box = counting();
    await many(new Checkpoints(new BoxWorkspace("box1", box.run, real), "live"), s1, 101, [at(real, "c.txt")]);
    expect(box.ops()).toEqual(["lookMany"]);
    expect(copyFiles(s1)).toEqual([]);
  });

  it("sends a path that is a link at the look, and one that becomes a link before the take and is gone before any later call, through the one-file route, never recording one absent from the take's skip", async () => {
    const { real, folder } = setup();
    const s1 = folder("s1");
    put(real, "a.txt", "a0");
    put(real, "b.txt", "b0");
    link(real, "l.txt");
    const box = counting((op, request) => {
      if (op === "takeMany") {
        rmSync(at(real, "b.txt"));
        link(real, "b.txt");
      }
      if (op === "copyOut" && request.path === at(real, "b.txt")) unlink(real, "b.txt");
    });
    const given = [at(real, "a.txt"), at(real, "b.txt"), at(real, "l.txt")];
    const told = await many(new Checkpoints(new BoxWorkspace("box1", box.run, real), "live"), s1, 1, given);
    // b.txt was in the take, which skipped it as a link; the one-file route then found it gone. l.txt was never taken.
    expect(box.jobs[1]!.request!.paths).toEqual([given[0], given[1]]);
    expect(box.jobs.slice(2).map((j) => [j.op, j.request?.path])).toEqual([
      ["copyOut", given[1]],
      ["copyOut", given[2]],
      ["look", given[2]],
    ]);
    expect(rows(s1).map((r) => [r.path, typeof r.copy === "object" ? "a copy" : r.copy])).toEqual([
      [given[0], "a copy"],
      [given[1], "absent"],
      [given[2], "failed"],
    ]);
    expect(told[2]!.failed).toMatchObject({ kind: "skipped", why: "link" });
    expect(copyFiles(s1)).toEqual(named(s1));
  });

  // The executable bit can change alone on Linux; on Windows the one mode a file's own change can give is read-only.
  it("keeps the look's mode with the bytes when only the file's mode changed between the look and the take", async () => {
    const { real, folder } = setup();
    const s1 = folder("s1");
    put(real, "a.txt", "a0");
    const [was, now] = process.platform === "win32" ? [0o666, 0o444] : [0o644, 0o755];
    chmodSync(at(real, "a.txt"), was);
    onTestFinished(() => chmodSync(at(real, "a.txt"), 0o666)); // so the test's folder can be removed
    const box = counting((op) => void (op === "takeMany" && chmodSync(at(real, "a.txt"), now)));
    const told = await many(new Checkpoints(new BoxWorkspace("box1", box.run, real), "live"), s1, 1, [at(real, "a.txt")]);
    expect(statSync(at(real, "a.txt")).mode & 0o777).toBe(now);
    expect(box.ops()).toEqual(["lookMany", "takeMany"]);
    expect(rows(s1).map((r) => r.copy)).toEqual([{ name: told[0]!.change.copy, sha256: sha("a0"), mode: was }]);
  });

  it("sends a file changed between the look and the take, and one whose folder was replaced, through the one-file route, the batch's copy of each gone", async () => {
    const { real, folder } = setup();
    const s1 = folder("s1");
    put(real, "a.txt", "a0");
    put(real, "sub/b.txt", "b0");
    const box = counting((op) => {
      if (op !== "takeMany") return;
      writeFileSync(at(real, "a.txt"), "a, changed"); // the same file, other bytes
      renameSync(at(real, "sub"), at(real, "sub-was"));
      put(real, "sub/b.txt", "b0"); // the same bytes, in another folder
    });
    const given = [at(real, "a.txt"), at(real, "sub/b.txt")];
    const told = await many(new Checkpoints(new BoxWorkspace("box1", box.run, real), "live"), s1, 1, given);
    expect(box.jobs.slice(2).map((j) => [j.op, j.request?.path])).toEqual([
      ["copyOut", given[0]],
      ["raw out", undefined],
      ["copyOut", given[1]],
      ["raw out", undefined],
    ]);
    expect(rows(s1).map((r) => [r.path, (r.copy as { sha256: string }).sha256])).toEqual([
      [given[0], sha("a, changed")],
      [given[1], sha("b0")],
    ]);
    expect(copyFiles(s1)).toEqual([told[0]!.change.copy, told[1]!.change.copy].sort());
  });

  it("asks neither the look nor the take about a spelling already changed under the prompt, looks but takes no other spelling of it, and takes one copy of a file given in two spellings", async (ctx) => {
    const { real, folder } = setup();
    const s1 = folder("s1");
    put(real, "a.txt", "a0");
    put(real, "b.txt", "b0");
    if (!existsSync(at(real, "A.TXT"))) ctx.skip("this machine's temporary folder minds letter case, so the two names are two files");
    // The lead's own first change of a.txt under prompt 1, in this spelling.
    const lead = await new Checkpoints(new BoxWorkspace("box1", standIn().run, real), "live").before(s1, 1, at(real, "a.txt"));
    const box = counting();
    const given = [at(real, "a.txt"), at(real, "A.TXT"), at(real, "b.txt"), at(real, "B.TXT")];
    const told = await many(new Checkpoints(new BoxWorkspace("box1", box.run, real), "live"), s1, 1, given);
    expect(box.ops()).toEqual(["lookMany", "takeMany"]);
    expect(box.jobs.map((j) => j.request!.paths)).toEqual([given.slice(1), [given[2]]]);
    expect(told.map((a) => [a.change.path, a.change.copy !== undefined])).toEqual([
      [given[0], false],
      [given[0], false],
      [given[2], true],
      [given[2], false],
    ]);
    expect(rows(s1).map((r) => [r.path, r.abs, "copy" in r])).toEqual([
      [given[0], given[0], true],
      [given[0], given[0], false],
      [given[0], given[1], false],
      [given[2], given[2], true],
      [given[2], given[3], false],
    ]);
    expect(copyFiles(s1)).toEqual([lead.change.copy, told[2]!.change.copy].sort());
  });

  it("records file by file, as the one-file route does, when the batched look fails, and when the batched take fails, the box left on", async () => {
    for (const failing of ["lookMany", "takeMany"]) {
      const { real, folder } = setup();
      const s1 = folder("s1");
      put(real, "a.txt", "a0");
      put(real, "b.txt", "b0");
      const box = counting((op) => (op === failing ? { code: 1, out: "", err: "made to fail" } : undefined));
      const ws = new BoxWorkspace("box1", box.run, real);
      const given = [at(real, "a.txt"), at(real, "b.txt")];
      const told = await many(new Checkpoints(ws, "live"), s1, 1, given);
      expect(box.ops()).toEqual([...(failing === "lookMany" ? ["lookMany"] : ["lookMany", "takeMany"]), "copyOut", "raw out", "copyOut", "raw out"]);
      expect(rows(s1).map((r) => [r.path, (r.copy as { sha256: string }).sha256])).toEqual([
        [given[0], sha("a0")],
        [given[1], sha("b0")],
      ]);
      expect(copyFiles(s1)).toEqual([told[0]!.change.copy, told[1]!.change.copy].sort());
      expect(ws.stopped).toBe(false);
    }
  });

  // As Session's refusal at a file whose record could not be kept anywhere: that file's announcement taken back, then
  // nothing more (Session.#change); the writer takes back those before it (writer.ts, recorded).
  it("writes no row for any file after a refusal at file k of n, and removes the copies the batch took for them by their exact names", async () => {
    const { real, folder } = setup();
    const s1 = folder("s1");
    for (const p of ["a.txt", "b.txt", "c.txt", "d.txt"]) put(real, p, `${p[0]}0`);
    const store = new Checkpoints(new BoxWorkspace("box1", standIn().run, real), "live");
    const given = ["a.txt", "b.txt", "c.txt", "d.txt"].map((p) => at(real, p));
    const told = await many(store, s1, 1, given, (a, k) => k < 1 || (store.never(s1, a.change), false));
    expect(told).toHaveLength(2);
    expect(rows(s1).map((r) => [r.t, r.path])).toEqual([
      ["about", given[0]],
      ["about", given[1]],
      ["never", given[1]],
    ]);
    expect(copyFiles(s1)).toEqual([told[0]!.change.copy]);
  });
});

// The fast-merge plan, step 10c: a writer's merge of a.txt, b.txt and c.txt through the box (mergeCopy, the box stand-in
// above) recorded by a real Session (recordMergeMany) whose store is over the box, so it batches: its records ended
// through one call, and each gap recorded as the session records one, and when.
describe("a merge through the box recorded by the real session, its records ended at once (the fast-merge plan, step 10c)", { timeout: 60_000 }, () => {
  const LINE = REWIND_WORDS.listNotWritten;
  // The failures a test asks for, from now on; none once it ends.
  function watch(o: Partial<Pick<typeof fsx, "write" | "close">> = {}) {
    Object.assign(fsx, { closed: 0, write: undefined, close: undefined, saving: true, marks: 0, marked: 0 }, o);
    onTestFinished(() => void Object.assign(fsx, { write: undefined, close: undefined, saving: true, marks: 0 }));
  }
  // The lead's session after its first prompt, its store over the box, and the merge; `hide` hands mergeCopy the
  // session's recordings without its one call to end them all, so they are ended file by file, as today. `ready` is
  // given the conversation file's marker lines before the merge begins.
  type Marker = { reason?: string; cause?: string };
  async function merged(o: { hide?: boolean; ready?: (markers: () => Marker[]) => void } = {}) {
    const top = realpathSync.native(tempDir("tachi-restorebox-merge-"));
    const [project, data, sessions] = ["project", "data", "sessions"].map((d) => path.join(top, d)) as [string, string, string];
    for (const d of [project, sessions]) mkdirSync(d);
    for (const p of ["a.txt", "b.txt", "c.txt"]) put(project, p, `${p} before\n`);
    const box = new BoxWorkspace("box1", standIn().run, project);
    const store = new Checkpoints(box, "live");
    const calls = { endedMany: vi.spyOn(store, "endedMany"), ended: vi.spyOn(store, "ended"), never: vi.spyOn(store, "never") };
    const bus = new Bus();
    const said: string[] = [];
    bus.on("error", (e) => void said.push(e.message));
    const folder = path.join(sessions, "s1");
    const conversation = `${folder}.jsonl`;
    const transcript = new Transcript(conversation, path.join(folder, "pictures"));
    transcript.write({ t: "start", v: 1, id: "s1", project, lead: "fake:a", version: "0.8.0", print: false, system: "t", tools: [] });
    const gate = new PermissionGate("never", async () => false, undefined, { root: project });
    const ctx = { root: project, executor: new LocalExecutor(), workspace: box, gate };
    const session = new Session({ lead: new FakeProvider("a", [reply("ok")]), tools: [], system: "t", ctx, bus, id: "s1", transcript, copies: "live", checkpoints: store });
    await session.send("first");
    const copy = await writerCopy(project, { session: "s1", id: "t2", description: "changes three files" }, data, { free: async () => Number.MAX_SAFE_INTEGER });
    if ("refused" in copy) throw new Error(copy.refused);
    for (const p of ["a.txt", "b.txt", "c.txt"]) put(copy.work, p, `${p}, changed\n`);
    const record = () => {
      const r = session.recordMergeMany();
      return r && o.hide ? async (abs: string[]) => [...(await r(abs))] : r;
    };
    // The conversation file's marker lines, each its reason and cause.
    const markers = (): Marker[] =>
      readFileSync(conversation, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { t: string } & Marker)
        .filter((l) => l.t === "copies-incomplete")
        .map(({ reason, cause }) => ({ reason, cause }));
    o.ready?.(markers);
    const writer = { id: "t2", description: "changes three files", stage: () => {} };
    const got = await mergeCopy(copy, "done", writer, { gate, folder: project, data, where: WHERE.project, filesChanged: () => {}, say: () => {}, record, backups: { kind: "session", data }, box });
    const mark = path.join(folder, INCOMPLETE);
    const kept = path.join(folder, CHECKPOINTS);
    const list = () =>
      readFileSync(path.join(kept, LIST), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { t: string; path: string; copy?: { name: string } });
    return { got, session, project, said, calls, markers, mark, kept, list, conversation };
  }
  const MERGED = "done\n\nMerged 3 files from t2: a.txt, b.txt, c.txt.";
  // Each file's rows, its about row's copy file still in the store's folder.
  const whole = (m: Awaited<ReturnType<typeof merged>>) => {
    const rows = m.list();
    expect(rows.map((r) => [r.t, path.basename(r.path)])).toEqual([
      ["about", "a.txt"],
      ["about", "b.txt"],
      ["about", "c.txt"],
      ["ended", "a.txt"],
      ["ended", "b.txt"],
      ["ended", "c.txt"],
    ]);
    const files = readdirSync(m.kept);
    for (const r of rows.slice(0, 3)) expect(files).toContain(r.copy!.name);
  };

  it("ends the merge's records through one call of the store's endedMany and none of ended or never, and Restore code then puts every file back", async () => {
    watch();
    const m = await merged();
    expect(m.got.text).toBe(MERGED);
    expect([m.calls.endedMany.mock.calls.length, m.calls.ended.mock.calls.length, m.calls.never.mock.calls.length]).toEqual([1, 0, 0]);
    whole(m);
    expect(await m.session.restoreCode(1, async () => true)).toMatchObject({ kind: "done", put: 3, notPut: [], cannot: [] });
    for (const p of ["a.txt", "b.txt", "c.txt"]) expect(text(m.project, p)).toBe(`${p} before\n`);
  });

  it("records two failed ended rows as the per-file route does, each gap on disk before the next row is tried, and tries the marker file again after a failed write", async () => {
    // First file by file (today's), then through the one call; each failed row's gap seen at the next row's write.
    const runs: unknown[] = [];
    for (const hide of [true, false]) {
      let markers!: () => Marker[];
      let seen: Marker[] | undefined;
      watch({
        write: (text) => {
          if (!text.includes('"ended"')) return false;
          if (text.includes("c.txt")) seen = markers();
          return /[bc]\.txt/.test(text);
        },
      });
      const m = await merged({ hide, ready: (got) => (markers = got) });
      runs.push({ said: m.said, markers: m.markers(), seen, text: m.got.text, calls: m.calls.endedMany.mock.calls.length });
    }
    expect(runs[1]).toEqual({ ...(runs[0] as object), calls: 1 });
    expect(runs[0]).toEqual({
      said: [LINE("EIO: i/o error, write")],
      markers: [{ reason: "EIO: i/o error, write", cause: "list" }],
      seen: [{ reason: "EIO: i/o error, write", cause: "list" }],
      text: MERGED,
      calls: 0,
    });
  });

  it("tries the marker file again at the second failed row, as the per-file route does, once the conversation is no longer saved and the marker file's first write failed", async () => {
    const runs: unknown[] = [];
    for (const hide of [true, false]) {
      watch({
        write: (text) => {
          if (!text.includes('"ended"')) return false;
          // From the first ended row on: the conversation file refused, and the marker file's next write.
          if (fsx.saving) Object.assign(fsx, { saving: false, marks: 1 });
          return /[bc]\.txt/.test(text);
        },
      });
      const m = await merged({ hide });
      const said = m.said.filter((l) => !l.startsWith("Saving this session stopped"));
      runs.push({ said, markers: m.markers(), marked: fsx.marked, mark: readFileSync(m.mark, "utf8"), text: m.got.text, calls: m.calls.endedMany.mock.calls.length });
    }
    expect(runs[1]).toEqual({ ...(runs[0] as object), calls: 1 });
    expect(runs[0]).toEqual({ said: [LINE("EIO: i/o error, write")], markers: [], marked: 2, mark: '1\n"EIO: i/o error, write"\n"list"\n', text: MERGED, calls: 0 });
  });

  // Q14 (a): the one close's error is recorded once as a gap in the prompt's file copies, by the session's record for a
  // row that could not be written; no record is counted lost and no copy dropped.
  it.for([
    ["the records stage's", 0],
    ["the ending's", 1],
  ] as const)("records %s close error once as a gap, says the line once with it, loses no record, drops no copy and does not refuse the merge", async ([, k]) => {
    watch({ close: (j) => j === k });
    const m = await merged();
    expect([m.got.text, m.calls.endedMany.mock.calls.length]).toEqual([MERGED, 1]);
    whole(m);
    expect(m.markers()).toEqual([{ reason: "EIO: i/o error, close", cause: "list" }]);
    expect(m.said).toEqual([LINE("EIO: i/o error, close")]);
    // The gap refuses Restore code to the prompt, with the close's error as its reason.
    expect(await m.session.restoreCode(1, async () => true)).toEqual({ kind: "refused", refusal: { why: "incomplete", branch: false, reason: "EIO: i/o error, close" } });
  });

  // A known limit, pinned (section 2, Q14): a close's error comes alone at the end of a batch, so when the marker cannot
  // be written either, nothing tries again: the gap is recorded nowhere and nothing is said.
  it.for([
    ["the records stage's", 0],
    ["the ending's", 1],
  ] as const)("pins a known limit: %s lone close error, the conversation no longer saved and the marker file's write failing, leaves no marker, says no line, tries nothing again and does not refuse the merge", async ([, k]) => {
    watch({ close: (j) => j === k && (Object.assign(fsx, { saving: false, marks: Number.POSITIVE_INFINITY }), true) });
    const m = await merged();
    expect([m.got.text, m.calls.endedMany.mock.calls.length]).toEqual([MERGED, 1]);
    whole(m);
    expect([m.markers(), existsSync(m.mark), fsx.marked]).toEqual([[], false, 1]);
    expect(m.said.filter((l) => !l.startsWith("Saving this session stopped"))).toEqual([]);
  });
});
