import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { symlink } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, onTestFinished, type TestContext, vi } from "vitest";
import { Checkpoints, LIST } from "../../src/core/checkpoints.js";
import { begin, check, clearLeftovers, IN_FLIGHT, INDEX, putBack, type RestoreHooks, restoreCode } from "../../src/core/restore.js";
import { REWIND_WORDS } from "../../src/core/rewindWords.js";
import { CHECKPOINTS, RESTORES } from "../../src/core/sessions.js";
import type { Prompt } from "../../src/core/transcript.js";
import { LocalWorkspace } from "../../src/exec/local.js";
import type { Workspace } from "../../src/exec/workspace.js";
import { BoxWorkspace, RAW } from "../../src/sandbox/boxWorkspace.js";
import { type DockerRun, launch } from "../../src/sandbox/docker.js";
import { BoxState } from "../../src/sandbox/executor.js";
import { inMergeLock } from "../../src/sandbox/mergeLock.js";
import { RETRY_LIMIT_MS, RETRY_PAUSE_MS, tempDir } from "../helpers.js";

// Release 9 plan, step 13: Restore code, over real files in the test's own folder, the store of copies made as the
// lead's edits make it (step 12).

const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const R = REWIND_WORDS.reasons;

// Codex round 1, point 3: a stand-in for the system's writeSync that, while `short.on`, writes only half of what each
// call asks (at least one byte), as a call that returns short without an error does; otherwise the real one. While
// `short.zero` (the re-check's point A) it writes nothing and says 0; a second call on the same open file after that
// marks `looped` and throws, so a loop that never ends fails the test instead of holding it (closeSync ends the file).
const short = vi.hoisted(() => ({ on: false, zero: false, pending: false, looped: false }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const closeSync = (fd: number) => {
    short.pending = false;
    fs.closeSync(fd);
  };
  const writeSync = (fd: number, data: string | NodeJS.ArrayBufferView, ...rest: unknown[]): number => {
    if (short.zero) {
      if (short.pending) {
        short.looped = true;
        throw new Error("the stand-in was asked again after writing nothing");
      }
      short.pending = true;
      return 0;
    }
    if (!short.on) return (fs.writeSync as (...a: unknown[]) => number)(fd, data, ...rest);
    const bytes = typeof data === "string" ? Buffer.from(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const from = typeof data === "string" || typeof rest[0] !== "number" ? 0 : rest[0];
    const end = typeof data !== "string" && typeof rest[1] === "number" ? from + rest[1] : bytes.length;
    return fs.writeSync(fd, bytes, from, Math.max(1, Math.floor((end - from) / 2)));
  };
  return { ...fs, writeSync, closeSync };
});
// The new file a swap stages beside its target (step 9, the user's choice of name).
const LEFTOVER = /^.+\.tachikoma-restore\.\d+\.[0-9a-f]{8}\.tmp$/;

// A project and a session's own folder, both in the test's own folder; the project named by its real place, as the
// store keys each file by it, so `at` names each key.
function setup(place = "off", ws?: (root: string) => Workspace) {
  const top = tempDir("tachi-restore-");
  const folder = path.join(top, "sessions", "s1");
  mkdirSync(path.join(top, "project"), { recursive: true });
  const root = realpathSync.native(path.join(top, "project"));
  const workspace = ws?.(root) ?? new LocalWorkspace(root);
  const at = (p: string) => path.join(root, ...p.split("/"));
  return { top, root, folder, ws: workspace, at, place, store: new Checkpoints(workspace, place) };
}
type Setup = ReturnType<typeof setup>;

// A file of the project's own, with its folders.
function put(s: Setup, p: string, body: string) {
  mkdirSync(path.dirname(s.at(p)), { recursive: true });
  writeFileSync(s.at(p), body);
}
const text = (s: Setup, p: string) => readFileSync(s.at(p), "utf8");

// The lead's write as step 12 makes it: announced, written, and its fingerprint recorded.
async function write(s: Setup, n: number, p: string, body: string, store = s.store) {
  const a = await store.before(s.folder, n, s.at(p));
  put(s, p, body);
  store.ended(s.folder, a.change, sha(body));
}

// `k` prompts typed, each with copies taken in `place`, as the conversation file's reader gives them (Read.accepted).
const typed = (k: number, place = "off"): Prompt[] => Array.from({ length: k }, (_, i) => ({ n: i + 1, words: `prompt ${i + 1}`, copies: place, at: 2 * i + 1 }));

// Restore code to before prompt `n`, `prompts` having been typed, answering the question with `answer`; what it was
// asked is kept.
async function restore(
  s: Setup,
  n: number,
  o: { prompts?: number | Prompt[]; answer?: boolean; hooks?: RestoreHooks; ws?: Workspace; store?: Checkpoints; signal?: AbortSignal } = {},
) {
  const asked: string[][] = [];
  const accepted = Array.isArray(o.prompts) ? o.prompts : typed(o.prompts ?? n, s.place);
  const got = await restoreCode({
    store: o.store ?? s.store,
    workspace: o.ws ?? s.ws,
    folder: s.folder,
    read: { accepted, incomplete: [] },
    n,
    ask: async (names) => (asked.push(names), o.answer ?? true),
    ...(o.hooks && { hooks: o.hooks }),
    ...(o.signal && { signal: o.signal }),
  });
  return { got, asked };
}

const rows = (file: string) =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
// The safety copies a restore kept, as its index names them: each file's path and the bytes kept for it.
const safety = (folder: string) => (existsSync(path.join(folder, INDEX)) ? rows(path.join(folder, INDEX)).map((r) => [r.path, readFileSync(path.join(folder, r.copy as string), "utf8")]) : []);
const restores = (s: Setup) => (existsSync(path.join(s.folder, RESTORES)) ? readdirSync(path.join(s.folder, RESTORES)) : []);
const leftovers = (folder: string) => readdirSync(folder).filter((n) => LEFTOVER.test(n));
const done = <T extends { kind: string }>(got: T) => {
  if (got.kind !== "done") throw new Error(`expected a restore, got ${JSON.stringify(got)}`);
  return got as Extract<T, { kind: "done" }>;
};

// As tests/sandbox/helper.test.ts makes one: a junction on Windows, a symbolic link elsewhere, inside the test's own
// folder; the test is skipped where none can be made.
async function folderLink(ctx: TestContext, target: string, link: string): Promise<void> {
  const made = await symlink(target, link, "junction").then(
    () => true,
    (err: NodeJS.ErrnoException) => {
      if (err.code !== "EPERM" && err.code !== "EACCES") throw err;
      return false;
    },
  );
  if (!made) ctx.skip("this system cannot make a link here without more rights");
}

describe("Restore code (release 9 plan, step 13)", () => {
  it("puts the files two prompts changed back as they were before the first, keeping a safety copy of each", async () => {
    const s = setup();
    put(s, "a.txt", "a0");
    put(s, "b.txt", "b0");
    await write(s, 1, "a.txt", "a1");
    await write(s, 2, "a.txt", "a2");
    await write(s, 2, "b.txt", "b2");
    const { got, asked } = await restore(s, 1, { prompts: 2 });
    const r = done(got);
    expect(r).toMatchObject({ put: 2, notPut: [], cannot: [] });
    expect([text(s, "a.txt"), text(s, "b.txt")]).toEqual(["a0", "b0"]);
    expect(asked).toEqual([]);
    expect(r.folder).toBe(path.join(s.folder, RESTORES, r.id));
    expect(safety(r.folder)).toEqual([
      [s.at("a.txt"), "a2"],
      [s.at("b.txt"), "b2"],
    ]);
    expect(leftovers(s.root)).toEqual([]);
  });

  it("deletes a file the lead made, and leaves the folder it made", async () => {
    const s = setup();
    await write(s, 1, "made/new.txt", "made");
    const r = done((await restore(s, 1)).got);
    expect(r).toMatchObject({ put: 1, notPut: [] });
    expect(existsSync(s.at("made/new.txt"))).toBe(false);
    expect(readdirSync(s.at("made"))).toEqual([]);
    expect(safety(r.folder)).toEqual([[s.at("made/new.txt"), "made"]]);
  });

  it("asks about a file changed by hand: no changes nothing, yes restores it", async () => {
    const s = setup();
    put(s, "a.txt", "a0");
    put(s, "b.txt", "b0");
    await write(s, 1, "a.txt", "a1");
    await write(s, 1, "b.txt", "b1");
    put(s, "b.txt", "by hand");
    const no = await restore(s, 1, { answer: false });
    expect(no.asked).toEqual([[s.at("b.txt")]]);
    expect(no.got).toEqual({ kind: "declined" });
    expect([text(s, "a.txt"), text(s, "b.txt")]).toEqual(["a1", "by hand"]);
    expect(restores(s)).toEqual([]);
    const yes = await restore(s, 1, { answer: true });
    expect(yes.asked).toEqual([[s.at("b.txt")]]);
    expect(done(yes.got)).toMatchObject({ put: 2, notPut: [] });
    expect([text(s, "a.txt"), text(s, "b.txt")]).toEqual(["a0", "b0"]);
  });

  it("asks about a file whose last fingerprint is not known", async () => {
    const s = setup();
    put(s, "a.txt", "a0");
    // Announced and written, but no fingerprint recorded after it, as a write that threw leaves it (assumption 16).
    await s.store.before(s.folder, 1, s.at("a.txt"));
    put(s, "a.txt", "a1");
    const { got, asked } = await restore(s, 1);
    expect(asked).toEqual([[s.at("a.txt")]]);
    expect(done(got)).toMatchObject({ put: 1 });
    expect(text(s, "a.txt")).toBe("a0");
  });

  it("skips a file changed between the question and its turn, removing its safety copy, and restores the others", async () => {
    const s = setup();
    put(s, "a.txt", "a0");
    put(s, "b.txt", "b0");
    await write(s, 1, "a.txt", "a1");
    await write(s, 1, "b.txt", "b1");
    const r = done((await restore(s, 1, { hooks: { between: () => put(s, "b.txt", "by hand") } })).got);
    expect(r).toMatchObject({ put: 1, notPut: [{ path: s.at("b.txt"), reason: R.changedWhileAsked }] });
    expect([text(s, "a.txt"), text(s, "b.txt")]).toEqual(["a0", "by hand"]);
    expect(safety(r.folder)).toEqual([[s.at("a.txt"), "a1"]]);
    expect(readdirSync(r.folder).sort()).toEqual(["1", IN_FLIGHT, INDEX].sort());
  });

  it("skips a file changed after its safety copy and before the last check, leaving it as the user made it", async () => {
    const s = setup();
    put(s, "a.txt", "a0");
    await write(s, 1, "a.txt", "a1");
    const r = done((await restore(s, 1, { hooks: { copied: () => put(s, "a.txt", "by hand") } })).got);
    expect(r).toMatchObject({ put: 0, notPut: [{ path: s.at("a.txt"), reason: R.changedWhileRestored }] });
    expect(text(s, "a.txt")).toBe("by hand");
    expect(leftovers(s.root)).toEqual([]);
  });

  // Rev 3: with the fingerprint the only link between the question and the safety copy, this passes the wrong file.
  it("skips a file whose folder is replaced, after the question, by another holding a file with the very same bytes", async () => {
    const s = setup();
    put(s, "src/a.txt", "a0");
    await write(s, 1, "src/a.txt", "a1");
    let standIn = "";
    const hooks = {
      begun: () => {
        renameSync(s.at("src"), s.at("src.old"));
        put(s, "src/a.txt", "a1");
        standIn = `${statSync(s.at("src/a.txt")).ino}`;
      },
    };
    const r = done((await restore(s, 1, { hooks })).got);
    expect(r).toMatchObject({ put: 0, notPut: [{ path: s.at("src/a.txt"), reason: R.folderReplaced }] });
    expect(safety(r.folder)).toEqual([]);
    expect(readdirSync(r.folder)).toEqual([]);
    expect([text(s, "src/a.txt"), `${statSync(s.at("src/a.txt")).ino}`, text(s, "src.old/a.txt")]).toEqual(["a1", standIn, "a1"]);
  });

  it("skips a file whose safety copy cannot be saved, leaving it untouched", async () => {
    // Only the restore's safety copy of `failing` fails, as a full disk would make it.
    class FailsSafety extends LocalWorkspace {
      failing = "";
      override async copyOut(abs: string, to: string, expect?: { folder: string; file: string }) {
        if (abs === this.failing && to.includes(`${path.sep}${RESTORES}${path.sep}`)) throw new Error("disk full");
        return super.copyOut(abs, to, expect);
      }
    }
    const s = setup("off", (root) => new FailsSafety(root));
    (s.ws as FailsSafety).failing = s.at("b.txt");
    put(s, "a.txt", "a0");
    put(s, "b.txt", "b0");
    await write(s, 1, "a.txt", "a1");
    await write(s, 1, "b.txt", "b1");
    const r = done((await restore(s, 1)).got);
    expect(r).toMatchObject({ put: 1, notPut: [{ path: s.at("b.txt"), reason: R.safetyCopy("disk full") }] });
    expect([text(s, "a.txt"), text(s, "b.txt")]).toEqual(["a0", "b1"]);
  });

  it("leaves the original whole and its safety copy there when the write fails", async () => {
    // The rename refused after the last check, as a locked file refuses it.
    class FailsWrite extends LocalWorkspace {
      override swapIn(...[abs, bytes, expect, opts]: Parameters<LocalWorkspace["swapIn"]>) {
        const step = async (at: "staged" | "checked") => {
          if (at === "checked") throw Object.assign(new Error("EBUSY: resource busy or locked, rename"), { code: "EBUSY" });
        };
        return super.swapIn(abs, bytes, expect, { ...opts, step });
      }
    }
    const s = setup("off", (root) => new FailsWrite(root));
    put(s, "a.txt", "a0");
    await write(s, 1, "a.txt", "a1");
    const r = done((await restore(s, 1)).got);
    expect(r).toMatchObject({ put: 0, notPut: [{ path: s.at("a.txt"), reason: "EBUSY: resource busy or locked, rename" }] });
    expect(text(s, "a.txt")).toBe("a1");
    expect(safety(r.folder)).toEqual([[s.at("a.txt"), "a1"]]);
    expect(leftovers(s.root)).toEqual([]);
  });

  it("skips a junction at the file, a junction on the way, one swapped in after the question, and a hard link, naming each link's place", async (ctx) => {
    const s = setup();
    for (const p of ["j.txt", "sub/b.txt", "late/d.txt", "c.txt"]) put(s, p, "0");
    for (const p of ["j.txt", "sub/b.txt", "late/d.txt", "c.txt"]) await write(s, 1, p, "1");
    unlinkSync(s.at("j.txt"));
    mkdirSync(s.at("jt"));
    await folderLink(ctx, s.at("jt"), s.at("j.txt"));
    renameSync(s.at("sub"), s.at("subreal"));
    await folderLink(ctx, s.at("subreal"), s.at("sub"));
    linkSync(s.at("c.txt"), s.at("c2.txt"));
    const hooks = {
      begun: async () => {
        renameSync(s.at("late"), s.at("latereal"));
        await folderLink(ctx, s.at("latereal"), s.at("late"));
      },
    };
    const { got, asked } = await restore(s, 1, { hooks });
    expect(asked).toEqual([]);
    expect(done(got)).toMatchObject({
      put: 0,
      notPut: [
        { path: s.at("j.txt"), reason: R.link, at: s.at("j.txt") },
        { path: s.at("sub/b.txt"), reason: R.link, at: s.at("sub") },
        { path: s.at("c.txt"), reason: R.hardLink },
        { path: s.at("late/d.txt"), reason: R.link, at: s.at("late") },
      ],
    });
    expect([text(s, "subreal/b.txt"), text(s, "latereal/d.txt"), text(s, "c.txt")]).toEqual(["1", "1", "1"]);
  });

  it("names a file whose first copy could not be kept, and never puts back a later prompt's copy in its place", async () => {
    // The store's first copy fails, as a full disk would make it; the later ones are made.
    class FailingOnce extends LocalWorkspace {
      failed = false;
      override async copyOut(abs: string, to: string, expect?: { folder: string; file: string }) {
        if (this.failed) return super.copyOut(abs, to, expect);
        this.failed = true;
        throw new Error("disk full");
      }
    }
    const s = setup("off", (root) => new FailingOnce(root));
    put(s, "a.txt", "a0");
    await write(s, 1, "a.txt", "a1");
    await write(s, 2, "a.txt", "a2");
    const one = done((await restore(s, 1, { prompts: 2 })).got);
    expect(one).toMatchObject({ put: 0, notPut: [], cannot: [s.at("a.txt")] });
    expect(text(s, "a.txt")).toBe("a2");
    expect(done((await restore(s, 2)).got)).toMatchObject({ put: 1, cannot: [] });
    expect(text(s, "a.txt")).toBe("a1");
  });

  it("skips a file whose copy no longer holds the bytes it was recorded with, saying the copy did not arrive whole", async () => {
    const s = setup();
    put(s, "a.txt", "a0");
    await write(s, 1, "a.txt", "a1");
    const [kept] = s.store.open(s.folder, { accepted: typed(1), incomplete: [] }).list(1);
    writeFileSync((kept!.put as { from: string }).from, "damaged");
    const r = done((await restore(s, 1)).got);
    expect(r).toMatchObject({ put: 0, notPut: [{ path: s.at("a.txt"), reason: R.notWholeNoError }] });
    expect(text(s, "a.txt")).toBe("a1");
    expect(leftovers(s.root)).toEqual([]);
  });

  // Step 13's review (the user's choice): a "no", or a refusal, changes nothing, earlier leftovers included.
  it("removes an earlier swap's leftovers only after a yes, never on a no or a refusal", async () => {
    const s = setup();
    put(s, "a.txt", "a0");
    await write(s, 1, "a.txt", "a1");
    put(s, "a.txt", "by hand");
    const name = "a.txt.tachikoma-restore.1.0123abcd.tmp";
    put(s, name, "left");
    const earlier = path.join(s.folder, RESTORES, "earlier");
    mkdirSync(earlier, { recursive: true });
    writeFileSync(path.join(earlier, IN_FLIGHT), `${JSON.stringify({ t: "start", key: 1, place: "off", staged: s.at(name), made: [] })}\n`);
    expect((await restore(s, 1, { answer: false })).got).toEqual({ kind: "declined" });
    expect((await restore(s, 1, { prompts: 101 })).got).toEqual({ kind: "refused", refusal: { why: "old" } });
    expect([existsSync(s.at(name)), rows(path.join(earlier, IN_FLIGHT)).length]).toEqual([true, 1]);
    expect(done((await restore(s, 1, { answer: true })).got)).toMatchObject({ put: 1 });
    expect(existsSync(s.at(name))).toBe(false);
    expect(rows(path.join(earlier, IN_FLIGHT)).map((r) => r.t)).toEqual(["start", "end"]);
  });

  // Step 13's review (the user's choice): another file at the path is "replaced", the same file with new contents
  // "changed while it was being restored".
  it("says a file was replaced when another file sits at its path after its safety copy", async () => {
    const s = setup();
    put(s, "a.txt", "a0");
    await write(s, 1, "a.txt", "a1");
    const hooks = {
      copied: () => {
        put(s, "a.new", "a1");
        renameSync(s.at("a.new"), s.at("a.txt"));
      },
    };
    const r = done((await restore(s, 1, { hooks })).got);
    expect(r).toMatchObject({ put: 0, notPut: [{ path: s.at("a.txt"), reason: R.replaced }] });
    expect(text(s, "a.txt")).toBe("a1");
    expect(leftovers(s.root)).toEqual([]);
  });

  // Codex round 1, point 3 (the user's choice): the safety copies' index and the swaps' record, written only part at a
  // time by the system, are finished whole, so each copy's path and each swap's end are still known.
  it("writes the safety copies' index and the swaps' record whole when the system writes only part of a row at a time", async () => {
    const s = setup();
    put(s, "a.txt", "a0");
    await write(s, 1, "a.txt", "a1");
    short.on = true;
    const r = done((await restore(s, 1).finally(() => (short.on = false))).got);
    expect(r).toMatchObject({ put: 1, notPut: [] });
    for (const file of [INDEX, IN_FLIGHT]) expect(readFileSync(path.join(r.folder, file), "utf8").endsWith("\n")).toBe(true);
    expect(safety(r.folder)).toEqual([[s.at("a.txt"), "a1"]]);
    expect(rows(path.join(r.folder, IN_FLIGHT)).map((x) => x.t)).toEqual(["start", "wrote", "end"]);
  });

  // Codex round 1's re-check, point A (the user's choice): a safety copy's index row the system writes nothing of fails
  // that file's safety copy, with an error, never a loop, and the file is not touched.
  it("skips a file whose safety copy's index row the system writes nothing of, never writing again, leaving it untouched", async () => {
    const s = setup();
    put(s, "a.txt", "a0");
    await write(s, 1, "a.txt", "a1");
    Object.assign(short, { zero: true, pending: false, looped: false });
    const r = done((await restore(s, 1).finally(() => (short.zero = false))).got);
    expect(short.looped).toBe(false);
    expect(r).toMatchObject({ put: 0, notPut: [{ path: s.at("a.txt"), reason: R.safetyCopy(REWIND_WORDS.wroteNothing) }] });
    expect(text(s, "a.txt")).toBe("a1");
  });

  // The final review (the user's choice): a file that appears where the question saw none is another file too.
  it("says a file was replaced when another file appears at its path where the question saw none", async () => {
    const s = setup();
    put(s, "a.txt", "a0");
    await write(s, 1, "a.txt", "a1");
    unlinkSync(s.at("a.txt"));
    const { got, asked } = await restore(s, 1, { hooks: { begun: () => put(s, "a.txt", "another") } });
    expect(asked).toEqual([[s.at("a.txt")]]);
    expect(done(got)).toMatchObject({ put: 0, notPut: [{ path: s.at("a.txt"), reason: R.replaced }] });
    expect(text(s, "a.txt")).toBe("another");
    expect(leftovers(s.root)).toEqual([]);
  });

  // Step 13's review (the user's choice): with no restore folder, no file is touched, one to be made again included.
  it("touches no file when the restore's folder cannot be made, not even one that would be made again", async () => {
    const s = setup();
    put(s, "a.txt", "a0");
    put(s, "b.txt", "b0");
    await write(s, 1, "a.txt", "a1");
    await write(s, 1, "b.txt", "b1");
    unlinkSync(s.at("b.txt"));
    // A file where the restores folder would be.
    writeFileSync(path.join(s.folder, RESTORES), "");
    const r = done((await restore(s, 1)).got);
    const failed = { reason: expect.stringMatching(/^its safety copy could not be saved \(.+\)$/) };
    expect(r).toMatchObject({ put: 0, notPut: [{ path: s.at("a.txt"), ...failed }, { path: s.at("b.txt"), ...failed }] });
    expect([text(s, "a.txt"), existsSync(s.at("b.txt"))]).toEqual(["a1", false]);
  });

  // Step 13's review (the user's choice): Esc stops a restore; the core part. A file is put back whole or left whole.
  it("stops between files when the signal is aborted, naming the files it did not reach", async () => {
    const s = setup();
    for (const p of ["a.txt", "b.txt", "c.txt"]) put(s, p, "0");
    for (const p of ["a.txt", "b.txt", "c.txt"]) await write(s, 1, p, "1");
    const stop = new AbortController();
    const r = done((await restore(s, 1, { signal: stop.signal, hooks: { between: () => stop.abort() } })).got);
    expect(r).toMatchObject({ put: 1, notPut: [], stopped: [s.at("b.txt"), s.at("c.txt")] });
    expect([text(s, "a.txt"), text(s, "b.txt"), text(s, "c.txt")]).toEqual(["0", "1", "1"]);
    // The file put back is recorded as put back: a second restore asks nothing about it.
    expect((await restore(s, 1)).asked).toEqual([]);
  });

  // Step 13's review, round 2: the host's swap reads no stop, so the stop is looked for again after the safety copy.
  it("leaves a file whole on the host when the stop comes after its safety copy, naming it as stopped", async () => {
    const s = setup();
    put(s, "a.txt", "a0");
    put(s, "b.txt", "b0");
    await write(s, 1, "a.txt", "a1");
    await write(s, 1, "b.txt", "b1");
    const stop = new AbortController();
    const r = done((await restore(s, 1, { signal: stop.signal, hooks: { copied: () => stop.abort() } })).got);
    expect(r).toMatchObject({ put: 0, notPut: [], stopped: [s.at("a.txt"), s.at("b.txt")] });
    expect([text(s, "a.txt"), text(s, "b.txt"), leftovers(s.root)]).toEqual(["a1", "b1", []]);
  });

  it("asks nothing at a second restore straight after the first", async () => {
    const s = setup();
    put(s, "a.txt", "a0");
    await write(s, 1, "a.txt", "a1");
    put(s, "a.txt", "by hand");
    expect((await restore(s, 1)).asked).toEqual([[s.at("a.txt")]]);
    const again = await restore(s, 1);
    expect(again.asked).toEqual([]);
    expect(done(again.got)).toMatchObject({ put: 1, notPut: [] });
    expect(text(s, "a.txt")).toBe("a0");
  });

  it("refuses a prompt too old, or one with a gap after it, saying why and touching nothing", async () => {
    const s = setup();
    put(s, "a.txt", "a0");
    await write(s, 1, "a.txt", "a1");
    expect((await restore(s, 1, { prompts: 101 })).got).toEqual({ kind: "refused", refusal: { why: "old" } });
    const gap = typed(2).map((p) => (p.n === 2 ? { n: 2, words: p.words, at: p.at } : p));
    expect((await restore(s, 1, { prompts: gap })).got).toEqual({ kind: "refused", refusal: { why: "gaps" } });
    expect(text(s, "a.txt")).toBe("a1");
    expect(restores(s)).toEqual([]);
  });
});

// Release 9 plan, step 13, with step 10's proposal (a), the user's choice: a record of each put-back in flight in the
// restore's folder, so leftovers a stopped Docker could not remove are removed by the next Restore code in that place.
describe("Restore code's record of a put-back in flight", () => {
  // The host's Node in Docker's place (as tests/sandbox/boxBytes.test.ts's): each call into the box runs what follows
  // the wrapper's "_" as `node -e`. `stops`: Docker gone from the helper call of that operation on. `raw`: a program
  // run in the raw-byte program's place when it writes a new file. `loses`: that operation's call runs, then `then`,
  // and its answer is lost as Docker stops: the exec ends with Docker's words, and Docker is gone from then on.
  const standIn = (stops?: string, raw?: string, loses?: { op: string; then: () => void }): DockerRun => {
    let gone = false;
    return async (args, o = {}) => {
      if (gone) return "missing";
      if (args.includes("{{.State.Running}}")) return { code: 0, out: "true\n", err: "" };
      if (args[0] !== "exec" || args[1] !== "-i") return { code: 0, out: "", err: "" };
      const op = o.input ? JSON.parse(o.input.toString("utf8")).request.op : undefined;
      if (op !== undefined && op === stops) gone = true;
      if (gone) return "missing";
      const rest = args.slice(args.indexOf("_") + 1);
      if (raw !== undefined && rest[0] === RAW && rest[1] === "in") rest[0] = raw;
      const got = await launch(process.execPath, ["-e", ...rest], o);
      if (loses === undefined || op !== loses.op) return got;
      loses.then();
      gone = true;
      return { code: 1, out: "", err: "Error response from daemon: container box1 is not running" };
    };
  };

  // Step 13's review, round 2: the finish is never given the stop, so its failure is never a stop's, even with the
  // stop set by then; whether its rename was done cannot be told from a lost answer, so such a file is "not known"
  // (the user's choice, (b)), and the store is told nothing of it.
  it("names a file not known to be put back when the box's finish loses its answer, never as stopped, and tells the store nothing", async () => {
    const s = setup("live", (root) => new BoxWorkspace("box1", standIn(), root));
    put(s, "a.txt", "a0");
    await write(s, 1, "a.txt", "a1");
    const stop = new AbortController();
    const box = new BoxWorkspace("box1", standIn(undefined, undefined, { op: "swapEnd", then: () => stop.abort() }), s.root);
    const r = done((await restore(s, 1, { ws: box, signal: stop.signal })).got);
    expect(r.stopped).toBeUndefined();
    expect(r).toMatchObject({ put: 0, notPut: [], unknown: [{ path: s.at("a.txt"), error: expect.stringMatching(/^The sandbox stopped working: /) }] });
    // The finish ran to its end before its answer was lost: a.txt holds a0, the bytes put back (the lead had written
    // a1), and no new file is left beside it, as the rename took it. The store, told nothing, still holds the lead's
    // last (a1), so the next restore asks.
    expect([text(s, "a.txt"), leftovers(s.root)]).toEqual(["a0", []]);
    expect((await restore(s, 1, { ws: new BoxWorkspace("box1", standIn(), s.root) })).asked).toEqual([[s.at("a.txt")]]);
  });

  // Step 13's review, round 3: a finish that never ran is plain "not put back", never "not known".
  it("says a file was not put back when the box's finish never reaches the box", async () => {
    const s = setup("live", (root) => new BoxWorkspace("box1", standIn(), root));
    put(s, "a.txt", "a0");
    await write(s, 1, "a.txt", "a1");
    // No Docker program from the finish's call on: the call never starts.
    const r = done((await restore(s, 1, { ws: new BoxWorkspace("box1", standIn("swapEnd"), s.root) })).got);
    expect(r).toMatchObject({ put: 0, notPut: [{ path: s.at("a.txt"), reason: expect.stringMatching(/^The sandbox stopped working: /) }] });
    expect(r.unknown).toBeUndefined();
    expect([text(s, "a.txt"), leftovers(s.root)]).toEqual(["a1", [expect.stringMatching(/^a\.txt\.tachikoma-restore\./)]]);
  });

  it("says a file was not put back when the box had stopped before its finish was sent", async () => {
    const s = setup("live", (root) => new BoxWorkspace("box1", standIn(), root));
    put(s, "a.txt", "a0");
    await write(s, 1, "a.txt", "a1");
    // The box found stopped (as by another tool's call) once the new file is written, before the finish.
    const inner = standIn();
    let state!: BoxState;
    const run: DockerRun = async (args, o) => {
      const got = await inner(args, o);
      if (args.includes(RAW) && args[args.indexOf(RAW) + 1] === "in") state.fail("the box stopped");
      return got;
    };
    state = new BoxState("box1", run);
    const r = done((await restore(s, 1, { ws: new BoxWorkspace("box1", run, s.root, state) })).got);
    expect(r).toMatchObject({ put: 0, notPut: [{ path: s.at("a.txt"), reason: expect.stringMatching(/^The sandbox stopped working: the box stopped/) }] });
    expect(r.unknown).toBeUndefined();
    expect(text(s, "a.txt")).toBe("a1");
  });

  it("says a file was not put back when the box's finish answers with its own error", async () => {
    const s = setup("live", (root) => new BoxWorkspace("box1", standIn(), root));
    put(s, "a.txt", "a0");
    await write(s, 1, "a.txt", "a1");
    const inner = standIn();
    // The helper's finish answering an error of its own, which it gives only before its rename.
    const run: DockerRun = async (args, o = {}) =>
      o.input && JSON.parse(o.input.toString("utf8")).request.op === "swapEnd"
        ? { code: 0, out: JSON.stringify({ error: "EBUSY: resource busy or locked, rename", code: "EBUSY" }), err: "" }
        : inner(args, o);
    const r = done((await restore(s, 1, { ws: new BoxWorkspace("box1", run, s.root) })).got);
    expect(r).toMatchObject({ put: 0, notPut: [{ path: s.at("a.txt"), reason: "EBUSY: resource busy or locked, rename" }] });
    expect(r.unknown).toBeUndefined();
  });

  // Step 13's review (the user's choice): Esc stops a restore part way through a box swap.
  it("leaves a file whole when a stop comes during its put-back in the box, and the swap's record closed", async () => {
    // A raw write that makes the new file, as the real one does, and then never ends.
    const hangs = 'require("node:fs").writeFileSync(process.argv[2],"x",{flag:"wx"});setInterval(()=>{})';
    const s = setup("live", (root) => new BoxWorkspace("box1", standIn(), root));
    put(s, "a.txt", "a0");
    await write(s, 1, "a.txt", "a1");
    const stop = new AbortController();
    onTestFinished(() => stop.abort());
    const box = new BoxWorkspace("box1", standIn(undefined, hangs), s.root);
    const got = restore(s, 1, { ws: box, signal: stop.signal });
    await vi.waitFor(() => expect(leftovers(s.root)).toHaveLength(1), { timeout: RETRY_LIMIT_MS, interval: RETRY_PAUSE_MS });
    stop.abort();
    const r = done((await got).got);
    expect(r).toMatchObject({ put: 0, notPut: [], stopped: [s.at("a.txt")] });
    expect([text(s, "a.txt"), leftovers(s.root)]).toEqual(["a1", []]);
    expect(rows(path.join(r.folder, IN_FLIGHT)).map((x) => x.t)).toEqual(["start", "end"]);
  });

  it("keeps the record when Docker stops before the finish, and the next Restore code in that place removes exactly its leftovers", async () => {
    const s = setup("live", (root) => new BoxWorkspace("box1", standIn(), root));
    put(s, "d/deeper/a.txt", "a0");
    await write(s, 1, "d/deeper/a.txt", "a1");
    // The user removes the folder, so putting the file back makes it again.
    rmSync(s.at("d"), { recursive: true });
    const stopped = new BoxWorkspace("box1", standIn("swapEnd"), s.root);
    const r = done((await restore(s, 1, { ws: stopped })).got);
    expect(r).toMatchObject({ put: 0, notPut: [{ path: s.at("d/deeper/a.txt"), reason: expect.stringMatching(/^The sandbox stopped working: /) }] });
    const left = leftovers(s.at("d/deeper"));
    expect(left).toHaveLength(1);
    const flight = path.join(r.folder, IN_FLIGHT);
    expect(rows(flight).map((x) => x.t)).toEqual(["start", "wrote"]);
    // A leftover-style name no record holds, which must stay.
    put(s, "keep/b.txt.tachikoma-restore.1.0123abcd.tmp", "not ours");
    // Another place's clean-up leaves the record and the leftovers.
    await clearLeftovers(s.folder, "copy other", new BoxWorkspace("box1", standIn(), s.root));
    expect([leftovers(s.at("d/deeper")), rows(flight).length]).toEqual([left, 2]);
    // The next Restore code in the same place, with Docker back.
    put(s, "e.txt", "e0");
    await write(s, 2, "e.txt", "e1");
    expect(done((await restore(s, 2, { ws: new BoxWorkspace("box1", standIn(), s.root) })).got)).toMatchObject({ put: 1 });
    expect(existsSync(s.at("d"))).toBe(false);
    expect(readdirSync(s.at("keep"))).toEqual(["b.txt.tachikoma-restore.1.0123abcd.tmp"]);
    expect(rows(flight).map((x) => x.t)).toEqual(["start", "wrote", "end"]);
  });

  // Step 15's review: two clean-ups of one record. An unstage of a leftover already gone does nothing; two clean-ups at
  // once remove exactly its leftovers and never reject, but one of them can fail inside, its walk meeting a folder the
  // other just removed, leaving the record closed only by the other (seen on the host). So Restore code waits for the
  // launch's clean-up before its own (session.ts, `leftovers`).
  for (const where of ["host", "box"] as const) {
    it(`does nothing more at a second unstage of a leftover already gone, and two clean-ups of one record at once remove only its leftovers (${where})`, async () => {
      const s = setup("live", (root) => new BoxWorkspace("box1", standIn(), root));
      put(s, "d/deeper/a.txt", "a0");
      await write(s, 1, "d/deeper/a.txt", "a1");
      rmSync(s.at("d"), { recursive: true });
      const r = done((await restore(s, 1, { ws: new BoxWorkspace("box1", standIn("swapEnd"), s.root) })).got);
      const flight = path.join(r.folder, IN_FLIGHT);
      expect([leftovers(s.at("d/deeper")).length, rows(flight).map((x) => x.t)]).toEqual([1, ["start", "wrote"]]);
      put(s, "keep/b.txt.tachikoma-restore.1.0123abcd.tmp", "not ours");
      put(s, "e.txt", "e0");
      const ws = () => (where === "host" ? new LocalWorkspace(s.root) : new BoxWorkspace("box1", standIn(), s.root));
      await expect(Promise.all([clearLeftovers(s.folder, "live", ws()), clearLeftovers(s.folder, "live", ws())])).resolves.toEqual([undefined, undefined]);
      expect(existsSync(s.at("d"))).toBe(false);
      expect([readdirSync(s.at("keep")), text(s, "e.txt")]).toEqual([["b.txt.tachikoma-restore.1.0123abcd.tmp"], "e0"]);
      // Closed by one of them at least, by both when neither failed inside.
      const [start, wrote, ...ends] = rows(flight);
      expect([start!.t, wrote!.t, ends.length >= 1 && ends.length <= 2 && ends.every((x) => x.t === "end")]).toEqual(["start", "wrote", true]);
      // The record's leftover, once more, with it gone: nothing thrown, nothing touched.
      const left = { staged: start!.staged as string, file: wrote!.file as string, made: start!.made as { folder: string; id: string }[] };
      await expect(ws().unstage(left)).resolves.toBeUndefined();
      expect([existsSync(s.at("d")), readdirSync(s.at("keep")), text(s, "e.txt")]).toEqual([false, ["b.txt.tachikoma-restore.1.0123abcd.tmp"], "e0"]);
    });
  }

  // Step 15's re-check (the user's choice (a)): Esc stops a clean-up whose box call hangs. A stand-in that runs, for
  // the box's unstage, a program that never ends, killed by the call's stop or at the test's end; `seen`: each unstage
  // call's stop.
  const hanging = () => {
    const end = new AbortController();
    onTestFinished(() => end.abort());
    const seen: (AbortSignal | undefined)[] = [];
    const inner = standIn();
    const run: DockerRun = async (args, o = {}) => {
      if (!o.input || JSON.parse(o.input.toString("utf8")).request.op !== "unstage") return inner(args, o);
      seen.push(o.signal);
      const signal = o.signal ? AbortSignal.any([o.signal, end.signal]) : end.signal;
      return launch(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { ...o, signal });
    };
    return { run, seen };
  };
  // A put-back's leftovers and their record, Docker having stopped before its finish.
  const leftBehind = async (s: Setup) => {
    put(s, "d/deeper/a.txt", "a0");
    await write(s, 1, "d/deeper/a.txt", "a1");
    rmSync(s.at("d"), { recursive: true });
    const r = done((await restore(s, 1, { ws: new BoxWorkspace("box1", standIn("swapEnd"), s.root) })).got);
    return path.join(r.folder, IN_FLIGHT);
  };

  it("passes the box's unstage its stop, which ends a call that hangs", async () => {
    const s = setup("live", (root) => new BoxWorkspace("box1", standIn(), root));
    const flight = await leftBehind(s);
    const [start] = rows(flight);
    const h = hanging();
    const esc = new AbortController();
    const left = { staged: start!.staged as string, made: start!.made as { folder: string; id: string }[] };
    const got = new BoxWorkspace("box1", h.run, s.root).unstage(left, esc.signal);
    await vi.waitFor(() => expect(h.seen).toHaveLength(1), { timeout: RETRY_LIMIT_MS, interval: RETRY_PAUSE_MS });
    expect(h.seen[0]).toBe(esc.signal);
    esc.abort();
    await expect(got).rejects.toThrow();
  });

  it("stops at Esc a restore whose own clean-up of earlier leftovers hangs, touching no file and leaving the record open", async () => {
    const s = setup("live", (root) => new BoxWorkspace("box1", standIn(), root));
    const flight = await leftBehind(s);
    put(s, "e.txt", "e0");
    await write(s, 2, "e.txt", "e1");
    const h = hanging();
    const esc = new AbortController();
    const got = restore(s, 2, { ws: new BoxWorkspace("box1", h.run, s.root), signal: esc.signal });
    await vi.waitFor(() => expect(h.seen).toHaveLength(1), { timeout: RETRY_LIMIT_MS, interval: RETRY_PAUSE_MS });
    esc.abort();
    expect(done((await got).got)).toMatchObject({ put: 0, notPut: [], stopped: [s.at("e.txt")] });
    expect(text(s, "e.txt")).toBe("e1");
    expect(leftovers(s.at("d/deeper"))).toHaveLength(1);
    expect(rows(flight).map((x) => x.t)).toEqual(["start", "wrote"]);
  });

  it("closes the record of each put-back that ended, so the next restore has nothing to remove", async () => {
    const s = setup();
    put(s, "a.txt", "a0");
    await write(s, 1, "a.txt", "a1");
    const r = done((await restore(s, 1)).got);
    expect(rows(path.join(r.folder, IN_FLIGHT)).map((x) => x.t)).toEqual(["start", "wrote", "end"]);
  });
});

// Release 12b plan, step 22: a writer's merge records each file it writes as the lead's own edit is recorded, its "after"
// holding the executable bit, or no file for a file it deleted (merged, below, as writer.ts records one). Only a merge's
// records carry, check and restore the bit; the lead's own, and every record saved before 12b, work as before.
describe("Restore code after a writer's merge (release 12b plan, step 22)", () => {
  // A merge's record of one file under prompt `n`: announced, written (null: deleted) and its after recorded.
  async function merged(s: Setup, n: number, p: string, body: string | null, exec = false) {
    const a = await s.store.before(s.folder, n, s.at(p));
    if (body === null) unlinkSync(s.at(p));
    else put(s, p, body);
    s.store.ended(s.folder, a.change, body === null ? null : sha(body), body === null ? undefined : exec);
  }
  // A workspace whose look, on every system, sees each file's owner execute bit set, as a merged file whose bit alone
  // was changed by hand would be seen where the system has the bit; and one whose safety copy sees it so, as when the
  // bit is changed after the question.
  class SeesExec extends LocalWorkspace {
    override async look(abs: string) {
      const l = await super.look(abs);
      return l.kind === "file" ? { ...l, mode: l.mode | 0o100 } : l;
    }
  }
  class CopiesExec extends LocalWorkspace {
    override async copyOut(abs: string, to: string, expect?: { folder: string; file: string }) {
      const got = await super.copyOut(abs, to, expect);
      return got.kind === "file" ? { ...got, mode: got.mode | 0o100 } : got;
    }
  }

  it("puts back a file a merge changed, deletes one it added and restores one it deleted, asking nothing", async () => {
    const s = setup();
    put(s, "a.txt", "a0");
    put(s, "gone.txt", "bye");
    await merged(s, 1, "a.txt", "a1");
    await merged(s, 1, "new/c.txt", "c");
    await merged(s, 1, "gone.txt", null);
    const { got, asked } = await restore(s, 1);
    expect(done(got)).toMatchObject({ put: 3, notPut: [], cannot: [] });
    expect(asked).toEqual([]);
    expect([text(s, "a.txt"), existsSync(s.at("new/c.txt")), text(s, "gone.txt")]).toEqual(["a0", false, "bye"]);
  });

  it("restores a record saved before this release, comparing it by hash alone, its rows holding no bit", async () => {
    const s = setup(undefined, (root) => new SeesExec(root));
    put(s, "a.txt", "a0");
    await write(s, 1, "a.txt", "a1");
    expect(rows(path.join(s.folder, CHECKPOINTS, LIST)).filter((r) => r.t === "ended").map((r) => "exec" in r)).toEqual([false]);
    const { got, asked } = await restore(s, 1);
    expect(asked).toEqual([]);
    expect(done(got)).toMatchObject({ put: 1, notPut: [] });
    expect(text(s, "a.txt")).toBe("a0");
  });

  it("asks about a merged file whose executable bit is not the one the merge left, its bytes the same", async () => {
    const s = setup(undefined, (root) => new SeesExec(root));
    put(s, "a.txt", "a0");
    await merged(s, 1, "a.txt", "a1", false);
    const { asked } = await restore(s, 1, { answer: false });
    expect(asked).toEqual([[s.at("a.txt")]]);
    expect(text(s, "a.txt")).toBe("a1");
  });

  it("skips a merged file whose executable bit differs at its safety copy from the question's look, as changed while asked", async () => {
    const s = setup(undefined, (root) => new CopiesExec(root));
    put(s, "a.txt", "a0");
    put(s, "b.txt", "b0");
    await merged(s, 1, "a.txt", "a1", false);
    await write(s, 1, "b.txt", "b1");
    const r = done((await restore(s, 1)).got);
    expect(r).toMatchObject({ put: 1, notPut: [{ path: s.at("a.txt"), reason: R.changedWhileAsked }] });
    expect([text(s, "a.txt"), text(s, "b.txt")]).toEqual(["a1", "b0"]);
  });

  it("gives the swap the copy's bit to set and the question's bit to expect for a merge's record, and neither for the lead's own", async () => {
    const s = setup();
    put(s, "a.txt", "a0");
    put(s, "b.txt", "b0");
    const bit = (file: string) => (statSync(file).mode & 0o100) !== 0;
    const copied = bit(s.at("a.txt"));
    await merged(s, 1, "a.txt", "a1", true);
    await write(s, 1, "b.txt", "b1");
    const seen = bit(s.at("a.txt"));
    const swaps = vi.spyOn(s.ws, "swapIn");
    done((await restore(s, 1)).got);
    const calls = Object.fromEntries(swaps.mock.calls.map(([file, bytes, expect]) => [path.basename(file), { bytes, expect }]));
    expect(calls["a.txt"]!.bytes).toMatchObject({ sha256: sha("a0"), exec: copied });
    expect(calls["a.txt"]!.expect.file).toEqual({ id: expect.any(String), sha256: sha("a1"), exec: seen });
    expect(calls["b.txt"]!.bytes).not.toHaveProperty("exec");
    expect(calls["b.txt"]!.expect.file).not.toHaveProperty("exec");
  });
});

// Release 12b plan, step 14 (A6): Restore code puts files back inside the merge lock of the folder it writes, given as
// `locked`, both through restoreCode and through putBack called directly, as the rewind calls it (session.ts). The check
// and the question come first, outside the lock.
describe("Restore code inside the folder's merge lock", () => {
  const tick = () => new Promise((r) => setTimeout(r, 50));
  // The project's lock, in a data folder of the test's own, held until `open` is called.
  function locking(s: Setup) {
    const data = tempDir("tachi-restore-data-");
    const locked = <T,>(fn: () => Promise<T>, signal?: AbortSignal) => inMergeLock(s.root, fn, { data, ...(signal && { signal }) });
    let open!: () => void;
    const holding = locked(() => new Promise<void>((resolve) => (open = resolve)));
    return { locked, holding, open: () => open() };
  }

  it("waits for the lock before putting files back through restoreCode, after asking", async () => {
    const s = setup();
    put(s, "a.txt", "a0");
    await write(s, 1, "a.txt", "a1");
    put(s, "a.txt", "by hand");
    const l = locking(s);
    await tick();
    const asked: string[][] = [];
    const restoring = restoreCode({
      store: s.store, workspace: s.ws, folder: s.folder, read: { accepted: typed(1), incomplete: [] }, n: 1,
      ask: async (names) => (asked.push(names), true), locked: l.locked,
    });
    await tick();
    expect(asked).toEqual([[s.at("a.txt")]]);
    expect(text(s, "a.txt")).toBe("by hand");
    l.open();
    await l.holding;
    expect(done(await restoring)).toMatchObject({ put: 1 });
    expect(text(s, "a.txt")).toBe("a0");
  });

  // Step 14's review: Esc during the wait ends it, every file then named as stopped and left untouched, as a stop between
  // files names those not reached.
  it("ends its wait for the lock on Esc, naming every file as stopped and touching none", async () => {
    const s = setup();
    put(s, "a.txt", "a0");
    put(s, "b.txt", "b0");
    await write(s, 1, "a.txt", "a1");
    await write(s, 1, "b.txt", "b1");
    const l = locking(s);
    await tick();
    const esc = new AbortController();
    const restoring = restoreCode({
      store: s.store, workspace: s.ws, folder: s.folder, read: { accepted: typed(1), incomplete: [] }, n: 1,
      ask: async () => true, signal: esc.signal, locked: l.locked,
    });
    await tick();
    esc.abort();
    try {
      const got = await Promise.race([restoring, tick().then(() => "still waiting" as const)]);
      expect(got).toMatchObject({ kind: "done", put: 0, notPut: [], cannot: [], stopped: [s.at("a.txt"), s.at("b.txt")] });
      expect([text(s, "a.txt"), text(s, "b.txt")]).toEqual(["a1", "b1"]);
    } finally {
      l.open();
      await l.holding;
    }
  });

  it("waits the same way through putBack called directly, as the rewind calls it", async () => {
    const s = setup();
    put(s, "a.txt", "a0");
    await write(s, 1, "a.txt", "a1");
    const checked = await check(s.store, s.ws, s.folder, { accepted: typed(1), incomplete: [] }, 1);
    if (!("files" in checked)) throw new Error(`expected a check, got ${JSON.stringify(checked)}`);
    const l = locking(s);
    await tick();
    const restoring = putBack(s.store, s.ws, s.folder, checked, begin(s.folder), {}, undefined, l.locked);
    await tick();
    expect(text(s, "a.txt")).toBe("a1");
    l.open();
    await l.holding;
    expect(await restoring).toMatchObject({ put: 1 });
    expect(text(s, "a.txt")).toBe("a0");
  });
});
