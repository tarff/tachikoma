import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Checkpoints } from "../../src/core/checkpoints.js";
import { restoreCode } from "../../src/core/restore.js";
import { REWIND_WORDS } from "../../src/core/rewindWords.js";
import { RESTORES } from "../../src/core/sessions.js";
import type { Prompt } from "../../src/core/transcript.js";
import { LocalWorkspace } from "../../src/exec/local.js";
import type { Workspace } from "../../src/exec/workspace.js";
import { BoxWorkspace, RAW } from "../../src/sandbox/boxWorkspace.js";
import { type DockerRun, HostFileError, launch } from "../../src/sandbox/docker.js";
import { BoxState } from "../../src/sandbox/executor.js";
import { tempDir } from "../helpers.js";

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
