import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { type Announced, Checkpoints, type Ending, LIST, takeBackOnce } from "../../src/core/checkpoints.js";
import { REWIND_WORDS } from "../../src/core/rewindWords.js";
import { CHECKPOINTS, INCOMPLETE } from "../../src/core/sessions.js";
import type { Prompt } from "../../src/core/transcript.js";
import { LocalWorkspace } from "../../src/exec/local.js";
import type { Workspace } from "../../src/exec/workspace.js";
import { BoxWorkspace } from "../../src/sandbox/boxWorkspace.js";
import { type DockerRun, launch } from "../../src/sandbox/docker.js";
import { fakeWorkspace, tempDir } from "../helpers.js";

// Release 9 plan, step 11: the store of file copies, over the host's files in the test's own folder.

const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

// Codex round 1, point 3: a stand-in for the system's writeSync that, while `short.on`, writes only half of what each
// call asks (at least one byte), as a call that returns short without an error does; otherwise the real one. While
// `short.zero` (the re-check's point A) it writes nothing and says 0; a second call on the same open file after that
// marks `looped` and throws, so a loop that never ends fails the test instead of holding it (closeSync ends the file).
const short = vi.hoisted(() => ({ on: false, zero: false, pending: false, looped: false }));
// The fast-merge plan, step 10c: each open, write and close of a file named list.jsonl noted in `held.seen` in order
// ("open N", "write N <the bytes asked>", "close N", N the file's number; "open refused", "write refused <the bytes>"),
// and made to fail when a test says so: `open`, asked with the count of lists opened so far, refuses that open; `write`,
// asked with the bytes a write is given, refuses it ("fail") or takes only its first 10 bytes and refuses what follows
// on that file ("part"); `close` closes the file, then refuses the close. A test's own lines go into `seen` too.
const held = vi.hoisted(() => ({
  seen: [] as string[],
  lists: new Set<number>(),
  parted: new Set<number>(),
  opened: 0,
  open: undefined as ((k: number) => boolean) | undefined,
  write: undefined as ((text: string) => "fail" | "part" | undefined) | undefined,
  close: undefined as ((fd: number) => boolean) | undefined,
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const refused = (what: string) => Object.assign(new Error(`EIO: i/o error, ${what}`), { code: "EIO" });
  const openSync = (file: string, ...rest: unknown[]): number => {
    if (!/[\\/]list\.jsonl$/.test(String(file))) return (fs.openSync as (...a: unknown[]) => number)(file, ...rest);
    if (held.open?.(held.opened++)) {
      held.seen.push("open refused");
      throw refused("open");
    }
    const fd = (fs.openSync as (...a: unknown[]) => number)(file, ...rest);
    held.lists.add(fd);
    held.seen.push(`open ${fd}`);
    return fd;
  };
  const closeSync = (fd: number) => {
    short.pending = false;
    const list = held.lists.delete(fd);
    held.parted.delete(fd);
    fs.closeSync(fd);
    if (!list) return;
    held.seen.push(`close ${fd}`);
    if (held.close?.(fd)) throw refused("close");
  };
  const writeSync = (fd: number, data: string | NodeJS.ArrayBufferView, ...rest: unknown[]): number => {
    if (held.lists.has(fd) && typeof data !== "string") {
      const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength).subarray(typeof rest[0] === "number" ? rest[0] : 0);
      const how = held.parted.has(fd) ? "fail" : held.write?.(bytes.toString("utf8"));
      held.seen.push(how === "fail" ? `write refused ${bytes.toString("utf8")}` : `write ${fd} ${bytes.toString("utf8")}`);
      if (how === "fail") throw refused("write");
      if (how === "part") {
        held.parted.add(fd);
        return fs.writeSync(fd, bytes, 0, 10);
      }
    }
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
  return { ...fs, openSync, writeSync, closeSync };
});

// A workspace whose copies all fail, as a full disk would make them.
class Failing extends LocalWorkspace {
  override async copyOut(): Promise<never> {
    throw new Error("disk full");
  }
}

// One whose first copy fails, and the others are made.
class FailingOnce extends LocalWorkspace {
  #failed = false;
  override async copyOut(abs: string, to: string, expect?: { folder: string; file: string }) {
    if (this.#failed) return super.copyOut(abs, to, expect);
    this.#failed = true;
    throw new Error("disk full");
  }
}

// A project and a session's own folder, both in the test's own folder. The project is named by its real place, as the
// store keys a file by the real place the workspace gives (step 11's review, round 2), so `at` names each key.
function setup() {
  const top = tempDir("tachi-ckpt-");
  const folder = path.join(top, "sessions", "s1");
  mkdirSync(path.join(top, "project"), { recursive: true });
  const root = realpathSync.native(path.join(top, "project"));
  const ws = new LocalWorkspace(root);
  const at = (name: string) => path.join(root, name);
  const kept = path.join(folder, CHECKPOINTS);
  // The copies in the checkpoints folder: every file there but the list.
  const copies = () => (existsSync(kept) ? readdirSync(kept).filter((n) => n !== LIST) : []);
  return { root, folder, ws, at, kept, copies };
}

// Every prompt typed, as the conversation file's reader gives them (Read.accepted): prompt i + 1 marked with places[i]
// (undefined: no mark, as a -p run's prompt has), after the start line, each prompt's line followed by its reply's.
const typed = (places: (string | undefined)[]): Prompt[] =>
  places.map((copies, i) => ({ n: i + 1, words: `prompt ${i + 1}`, ...(copies !== undefined && { copies }), at: 2 * i + 1 }));
// The place of the line straight after prompt n's line, where a copies-incomplete line would be.
const after = (n: number) => 2 * n;
const all = (place: string, k: number) => typed(Array.from({ length: k }, () => place));

// The lead's write as step 12 makes it: announced, written, and its fingerprint recorded.
async function write(store: Checkpoints, folder: string, n: number, abs: string, content: string | Buffer) {
  const a = await store.before(folder, n, abs);
  writeFileSync(abs, content);
  store.ended(folder, a.change, sha(content));
  return a;
}

describe("the store of file copies", () => {
  it("keeps one copy of a file for each prompt, holding its bytes as they were before that prompt's first change", async () => {
    const { folder, ws, at, copies } = setup();
    const store = new Checkpoints(ws, "A");
    writeFileSync(at("a.txt"), "v0");
    await write(store, folder, 1, at("a.txt"), "v1");
    await write(store, folder, 1, at("a.txt"), "v2");
    await write(store, folder, 2, at("a.txt"), "v3");
    expect(copies()).toHaveLength(2);
    const kept = store.open(folder, { accepted: all("A", 2), incomplete: [] });
    const [one] = kept.list(1);
    expect(one).toEqual({ path: at("a.txt"), put: { from: expect.any(String), sha256: sha("v0"), mode: expect.any(Number) }, last: { sha256: sha("v3") } });
    expect(readFileSync((one!.put as { from: string }).from, "utf8")).toBe("v0");
    const [two] = kept.list(2);
    expect(readFileSync((two!.put as { from: string }).from, "utf8")).toBe("v2");
  });

  it("counts the different files changed from a prompt on", async () => {
    const { folder, ws, at } = setup();
    const store = new Checkpoints(ws, "A");
    await write(store, folder, 1, at("a.txt"), "1");
    await write(store, folder, 2, at("b.txt"), "2");
    await write(store, folder, 3, at("a.txt"), "3");
    const kept = store.open(folder, { accepted: all("A", 4), incomplete: [] });
    expect([1, 2, 3, 4].map((n) => kept.count(n))).toEqual([2, 2, 1, 0]);
  });

  it("keeps a file that is not text byte for byte", async () => {
    const { folder, ws, at } = setup();
    const store = new Checkpoints(ws, "A");
    const bytes = Buffer.from([0x00, 0xff, 0x0d, 0x0a, 0x80, 0xfe, 0x1a, 0x00]);
    writeFileSync(at("a.bin"), bytes);
    await write(store, folder, 1, at("a.bin"), "text now");
    const [one] = store.open(folder, { accepted: all("A", 1), incomplete: [] }).list(1);
    expect(readFileSync((one!.put as { from: string }).from).equals(bytes)).toBe(true);
    expect(one!.put).toMatchObject({ sha256: sha(bytes) });
  });

  it("puts back a file the lead made by deleting it", async () => {
    const { folder, ws, at, copies } = setup();
    const store = new Checkpoints(ws, "A");
    await write(store, folder, 1, at("new.txt"), "made");
    expect(copies()).toHaveLength(0);
    expect(store.open(folder, { accepted: all("A", 1), incomplete: [] }).list(1)).toEqual([
      { path: at("new.txt"), put: "delete", last: { sha256: sha("made") } },
    ]);
  });

  it("names a file whose first copy failed as one that cannot be put back, never using a later prompt's copy, also when opened afresh", async () => {
    const { root, folder, ws, at } = setup();
    writeFileSync(at("a.txt"), "v0");
    const failing = new Checkpoints(new Failing(root), "A");
    const a = await write(failing, folder, 1, at("a.txt"), "v1");
    expect(a.failed).toEqual({ error: "disk full" });
    expect(a.unwritten).toBeUndefined();
    await write(new Checkpoints(ws, "A"), folder, 2, at("a.txt"), "v2");
    for (const store of [failing, new Checkpoints(ws, "A")]) {
      const kept = store.open(folder, { accepted: all("A", 2), incomplete: [] });
      expect(kept.list(1)).toEqual([{ path: at("a.txt"), put: "cannot", last: { sha256: sha("v2") } }]);
      expect(readFileSync((kept.list(2)[0]!.put as { from: string }).from, "utf8")).toBe("v1");
    }
  });

  it("reports a row that cannot be written, and with the marker line after it refuses that prompt and earlier ones and allows later ones, also when opened afresh", async () => {
    const { folder, ws, at, kept, copies } = setup();
    const store = new Checkpoints(ws, "A");
    writeFileSync(at("a.txt"), "v0");
    await write(store, folder, 1, at("a.txt"), "v1");
    // The list made unwritable for prompt 2: a folder in its place.
    const [list, aside] = [path.join(kept, LIST), path.join(folder, "list.aside")];
    renameSync(list, aside);
    mkdirSync(list);
    const a = await write(store, folder, 2, at("a.txt"), "v2");
    expect(a.unwritten).toEqual(expect.any(String));
    expect(copies()).toHaveLength(1); // the copy no row names is not kept
    rmdirSync(list);
    renameSync(aside, list);
    expect((await write(store, folder, 3, at("a.txt"), "v3")).unwritten).toBeUndefined();
    // Step 12 writes the marker line into the conversation file after prompt 2's line.
    const read = { accepted: all("A", 3), incomplete: [{ at: after(2), branch: false }] };
    for (const s of [store, new Checkpoints(ws, "A")]) {
      const k = s.open(folder, read);
      expect([1, 2, 3].map((n) => k.refused(n))).toEqual([{ why: "incomplete", branch: false }, { why: "incomplete", branch: false }, undefined]);
      expect(readFileSync((k.list(3)[0]!.put as { from: string }).from, "utf8")).toBe("v2");
    }
  });

  it("leaves a file's fingerprint not known after a change announced with no row after it, also when opened afresh", async () => {
    const { folder, ws, at } = setup();
    const store = new Checkpoints(ws, "A");
    await write(store, folder, 1, at("a.txt"), "v1");
    await store.before(folder, 2, at("a.txt")); // the write threw: no row after it
    for (const s of [store, new Checkpoints(ws, "A")]) {
      const k = s.open(folder, { accepted: all("A", 2), incomplete: [] });
      expect(k.list(1)[0]!.last).toBe("unknown");
      expect(k.list(2)[0]!.last).toBe("unknown");
    }
  });

  it("skips a torn last row and starts the next row on a line of its own", async () => {
    const { folder, ws, at, kept } = setup();
    await write(new Checkpoints(ws, "A"), folder, 1, at("a.txt"), "1");
    const list = path.join(kept, LIST);
    appendFileSync(list, '{"t":"about","id":"');
    const store = new Checkpoints(ws, "A");
    await write(store, folder, 2, at("b.txt"), "2");
    const lines = readFileSync(list, "utf8").split("\n");
    expect(lines).toContain('{"t":"about","id":"');
    expect(lines.at(-1)).toBe("");
    for (const line of lines.slice(0, -1).filter((l) => l !== '{"t":"about","id":"')) expect(() => JSON.parse(line)).not.toThrow();
    const k = store.open(folder, { accepted: all("A", 2), incomplete: [] });
    expect(k.count(1)).toBe(2);
    expect(k.list(2)).toEqual([{ path: at("b.txt"), put: "delete", last: { sha256: sha("2") } }]);
  });

  it("takes back the copy of a write that never began, so the lead's next write under that prompt keeps the file as it then is", async () => {
    const { folder, ws, at, copies } = setup();
    const store = new Checkpoints(ws, "A");
    writeFileSync(at("a.txt"), "v0");
    await write(store, folder, 1, at("a.txt"), "v1");
    const a = await store.before(folder, 2, at("a.txt"));
    expect(a.change.copy).toEqual(expect.any(String));
    expect(copies()).toHaveLength(2);
    expect(store.never(folder, a.change)).toBeNull();
    expect(copies()).toHaveLength(1); // the copy just taken is deleted
    let k = store.open(folder, { accepted: all("A", 2), incomplete: [] });
    expect(k.list(2)).toEqual([]); // and does not count
    expect(k.count(2)).toBe(0);
    expect(k.list(1)[0]!.last).toEqual({ sha256: sha("v1") }); // the fingerprint is trusted again
    writeFileSync(at("a.txt"), "outside"); // changed from outside
    await write(store, folder, 2, at("a.txt"), "v2");
    for (const s of [store, new Checkpoints(ws, "A")]) {
      k = s.open(folder, { accepted: all("A", 2), incomplete: [] });
      expect(readFileSync((k.list(2)[0]!.put as { from: string }).from, "utf8")).toBe("outside");
      expect(readFileSync((k.list(1)[0]!.put as { from: string }).from, "utf8")).toBe("v0");
    }
  });

  it("refuses the prompt the marker file names and every one before it, also when opened afresh and after a later good copy", async () => {
    const { folder, ws, at } = setup();
    const store = new Checkpoints(ws, "A");
    for (const n of [1, 2, 3, 4, 5]) await write(store, folder, n, at("a.txt"), `v${n}`);
    expect(store.mark(folder, 5, "disk full", "list")).toBeNull();
    const read = { accepted: all("A", 6), incomplete: [] };
    const refused = (s: Checkpoints) => [1, 2, 3, 4, 5, 6].map((n) => s.open(folder, read).refused(n));
    const firstFive = Array.from({ length: 5 }, () => ({ why: "incomplete", branch: false, reason: "disk full" }));
    expect(refused(store)).toEqual([...firstFive, undefined]);
    await write(store, folder, 6, at("a.txt"), "v6");
    expect(refused(store)).toEqual([...firstFive, undefined]);
    expect(refused(new Checkpoints(ws, "A"))).toEqual([...firstFive, undefined]);
  });

  // Codex round 1, point 3 (the user's choice): a row the system writes only part of at a time is finished, never left
  // torn, so the first copy and its fingerprint are still known.
  it("writes each row of the list whole when the system writes only part of it at a time", async () => {
    const { folder, ws, at, kept } = setup();
    const store = new Checkpoints(ws, "A");
    writeFileSync(at("a.txt"), "v0");
    short.on = true;
    try {
      await write(store, folder, 1, at("a.txt"), "v1");
    } finally {
      short.on = false;
    }
    const rows = readFileSync(path.join(kept, LIST), "utf8").split("\n");
    expect(rows.at(-1)).toBe("");
    expect(rows.slice(0, -1).map((r) => (JSON.parse(r) as { t: string }).t)).toEqual(["about", "ended"]);
    expect(store.open(folder, { accepted: all("A", 1), incomplete: [] }).list(1)).toEqual([
      { path: at("a.txt"), put: { from: expect.any(String), sha256: sha("v0"), mode: expect.any(Number) }, last: { sha256: sha("v1") } },
    ]);
  });

  // Codex round 1's re-check, point A (the user's choice): a write that makes no progress ends the row's write with an
  // error, which is the answer, never a loop.
  it("answers a failure, and never writes again, when the system writes nothing of a row", async () => {
    const { folder, ws, at } = setup();
    const store = new Checkpoints(ws, "A");
    writeFileSync(at("a.txt"), "v0");
    const a = await store.before(folder, 1, at("a.txt"));
    Object.assign(short, { zero: true, pending: false, looped: false });
    let failed: string | null;
    try {
      failed = store.ended(folder, a.change, sha("v1"));
    } finally {
      short.zero = false;
    }
    expect(short.looped).toBe(false);
    expect(failed).toBe(REWIND_WORDS.wroteNothing);
  });

  // Codex round 1, point 1 (the user's choice): the marker's number never goes down, so a later failure under an
  // earlier prompt cannot free prompts the marker refused; the later prompt keeps its own reason and cause.
  it("keeps the marker file naming a later prompt, with its own reason and cause, when a later failure names an earlier one", async () => {
    const { folder, ws } = setup();
    const store = new Checkpoints(ws, "A");
    const text = () => readFileSync(path.join(folder, INCOMPLETE), "utf8");
    expect(store.mark(folder, 3, "the conversation file is gone", "unsaved")).toBeNull();
    expect(store.mark(folder, 2, "disk full", "list")).toBeNull();
    expect(text()).toBe('3\n"the conversation file is gone"\n"unsaved"\n');
    expect(store.open(folder, { accepted: all("A", 4), incomplete: [] }).refused(3)).toStrictEqual({
      why: "incomplete",
      branch: false,
      reason: "the conversation file is gone",
      cause: "unsaved",
    });
    // The same prompt, or a later one, is written afresh.
    expect(store.mark(folder, 3, "disk full", "list")).toBeNull();
    expect(text()).toBe('3\n"disk full"\n"list"\n');
    expect(store.mark(folder, 4, "disk full", "list")).toBeNull();
    expect(text()).toBe('4\n"disk full"\n"list"\n');
    // One cut before its number's line break may have lost digits, so it names every prompt: kept as it is.
    writeFileSync(path.join(folder, INCOMPLETE), "9");
    expect(store.mark(folder, 5, "disk full", "list")).toBeNull();
    expect(text()).toBe("9");
  });

  it("says a marker file that cannot be written failed, and refuses every prompt while the marker file cannot be read", async () => {
    const { folder, ws } = setup();
    const store = new Checkpoints(ws, "A");
    mkdirSync(path.join(folder, INCOMPLETE), { recursive: true });
    expect(store.mark(folder, 2, "disk full", "list")).toEqual(expect.any(String));
    // A marker file that cannot be read is not whole: damaged, with no reason (step 12's review, round 4).
    expect(store.open(folder, { accepted: all("A", 3), incomplete: [] }).refused(3)).toStrictEqual({ why: "incomplete", branch: false, cause: "damaged" });
    // A marker file cut short, with no line break after its number, may have lost digits: damaged too.
    rmdirSync(path.join(folder, INCOMPLETE));
    writeFileSync(path.join(folder, INCOMPLETE), "1");
    expect(store.open(folder, { accepted: all("A", 3), incomplete: [] }).refused(3)).toStrictEqual({ why: "incomplete", branch: false, cause: "damaged" });
  });

  it("gives the reason of the latest marker that applies: a marker line's, or the marker file's", async () => {
    const { folder, ws } = setup();
    const store = new Checkpoints(ws, "A");
    const lines = [
      { at: after(1), branch: false, reason: "first" },
      { at: after(2), branch: false, reason: "second" },
      { at: after(3), branch: true },
    ];
    const refused = (n: number) => store.open(folder, { accepted: all("A", 5), incomplete: lines }).refused(n);
    // A branch's line holds no reason: the latest line that is not a branch's gives it.
    expect([1, 2, 3].map(refused)).toEqual([
      { why: "incomplete", branch: false, reason: "second" },
      { why: "incomplete", branch: false, reason: "second" },
      { why: "incomplete", branch: true },
    ]);
    // The marker file naming prompt 3 came after the line that follows prompt 2; naming prompt 2, it came after it too,
    // as the file is written only once that line could not be. The lower numbers are written by hand, as the store
    // never lowers the number (Codex round 1, point 1).
    const marker = (n: number) => writeFileSync(path.join(folder, INCOMPLETE), `${n}\n"saving stopped"\n"list"\n`);
    store.mark(folder, 3, "saving stopped", "list");
    expect(refused(1)).toEqual({ why: "incomplete", branch: false, reason: "saving stopped" });
    marker(2);
    expect(refused(1)).toEqual({ why: "incomplete", branch: false, reason: "saving stopped" });
    marker(1);
    expect(refused(1)).toEqual({ why: "incomplete", branch: false, reason: "second" });
    // A marker file whose reason line was cut short still names its prompt, damaged, with no reason (round 4).
    writeFileSync(path.join(folder, INCOMPLETE), '4\n"cut');
    expect(refused(4)).toStrictEqual({ why: "incomplete", branch: false, cause: "damaged" });
    expect(refused(5)).toBeUndefined();
  });

  // Step 11's review, round 2 (the user's choice): a whole marker file that applies with no reason of its own (a blank
  // one) gives the latest plain line's that applies. One that is not whole is damaged instead (step 12's review, round
  // 4): see "refuses as damaged ...".
  it("gives the latest plain marker line's reason when the whole marker file that applies holds none", async () => {
    const { folder, ws } = setup();
    const store = new Checkpoints(ws, "A");
    const incomplete = [{ at: after(2), branch: false, reason: "disk full" }];
    const refused = (n: number) => store.open(folder, { accepted: all("A", 3), incomplete }).refused(n);
    store.mark(folder, 2, "", "list"); // naming prompt 2, it wins the tie
    expect(refused(1)).toEqual({ why: "incomplete", branch: false, reason: "disk full" });
  });

  // Step 12's review, round 4 (the user's one rule): a marker file that is not whole, as it cannot be read, or it was
  // cut before its number's line break, inside its reason line, or inside its cause line, or that cause line is
  // neither cause, refuses as damaged, with no reason, over any plain marker line's reason. One that is absent, or a
  // whole older one with no cause line, is as before.
  it.for([
    ["one that cannot be read", undefined],
    ["one cut before its number's line break", "3"],
    ["one cut after its number's line break", "3\n"],
    ["one cut inside its reason line", '3\n"the conv'],
    ["one whose reason line is not JSON text", "3\nthe conversation\n"],
    ["one cut inside its cause line", '3\n"the conversation file is gone"\n"unsa'],
    ["one whose cause line is neither cause", '3\n"the conversation file is gone"\n"other"\n'],
  ])("refuses as damaged, over a plain marker line's reason, a marker file that is not whole: %s", async ([, text]) => {
    const { folder, ws } = setup();
    const store = new Checkpoints(ws, "A");
    const line = [{ at: after(2), branch: false, reason: "disk full" }];
    const refused = (incomplete: { at: number; branch: boolean; reason?: string }[], n = 1) =>
      store.open(folder, { accepted: all("A", 4), incomplete }).refused(n);
    if (text === undefined) mkdirSync(path.join(folder, INCOMPLETE), { recursive: true });
    else {
      mkdirSync(folder, { recursive: true });
      writeFileSync(path.join(folder, INCOMPLETE), text);
    }
    const damaged = { why: "incomplete", branch: false, cause: "damaged" };
    expect([refused([]), refused(line)]).toStrictEqual([damaged, damaged]);
    // One whose number can be read names that prompt and those before it only; one that cannot names every prompt.
    expect(refused([], 4)).toStrictEqual(text === undefined || text === "3" ? damaged : undefined);
  });

  it("gives a plain marker line's reason with no marker file, and a whole older marker file's own", async () => {
    const { folder, ws } = setup();
    const store = new Checkpoints(ws, "A");
    const refused = (incomplete: { at: number; branch: boolean; reason?: string }[]) =>
      store.open(folder, { accepted: all("A", 4), incomplete }).refused(1);
    expect(refused([{ at: after(2), branch: false, reason: "disk full" }])).toStrictEqual({ why: "incomplete", branch: false, reason: "disk full" });
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, INCOMPLETE), '3\n"the list is gone"\n');
    expect(refused([])).toStrictEqual({ why: "incomplete", branch: false, reason: "the list is gone" });
  });

  // Step 12's review (the user's choice): a marker says whether the list of copies could not be written or the
  // conversation could not be saved, and the refusal says "unsaved" for the latter, taken from the marker its reason
  // comes from, so the window can say the right line; a marker with no cause, as earlier ones are, is the list's.
  it("tells a marker written as saving stopped from one written as the list could not be written", async () => {
    const { folder, ws } = setup();
    const store = new Checkpoints(ws, "A");
    const refused = (incomplete: { at: number; branch: boolean; reason?: string; cause?: "list" | "unsaved" }[], n = 1) =>
      store.open(folder, { accepted: all("A", 4), incomplete }).refused(n);
    const listLine = { at: after(2), branch: false, reason: "disk full", cause: "list" as const };
    expect(refused([listLine])).toStrictEqual({ why: "incomplete", branch: false, reason: "disk full" });
    expect(refused([{ ...listLine, cause: "unsaved" }])).toStrictEqual({ why: "incomplete", branch: false, reason: "disk full", cause: "unsaved" });
    // The marker file names prompt 3, so it gives the reason, and its cause.
    expect(store.mark(folder, 3, "the conversation file is gone", "unsaved")).toBeNull();
    expect(readFileSync(path.join(folder, INCOMPLETE), "utf8")).toBe('3\n"the conversation file is gone"\n"unsaved"\n');
    expect(refused([listLine])).toStrictEqual({ why: "incomplete", branch: false, reason: "the conversation file is gone", cause: "unsaved" });
    store.mark(folder, 3, "disk full", "list");
    expect(refused([])).toStrictEqual({ why: "incomplete", branch: false, reason: "disk full" });
    // The older form, with no cause line, is the list's.
    writeFileSync(path.join(folder, INCOMPLETE), '3\n"disk full"\n');
    expect(refused([])).toStrictEqual({ why: "incomplete", branch: false, reason: "disk full" });
  });

  // Step 12's review, round 3 (the reviewer's case): a whole "unsaved" marker file with a blank reason gives the cause
  // unsaved and no reason, for notSavedNoReason. One whose reason line cannot be read is not whole: damaged (round 4).
  it.for([
    ["a blank reason", '3\n""\n"unsaved"\n', { why: "incomplete", branch: false, cause: "unsaved" }],
    ["a reason that cannot be read", '3\n"cut\n"unsaved"\n', { why: "incomplete", branch: false, cause: "damaged" }],
  ] as const)("gives the refusal of an unsaved marker file with %s", async ([, text, expected]) => {
    const { folder, ws } = setup();
    const store = new Checkpoints(ws, "A");
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, INCOMPLETE), text);
    expect(store.open(folder, { accepted: all("A", 4), incomplete: [] }).refused(1)).toStrictEqual(expected);
  });

  // Step 11's review, round 2 (the user's choice): a blank reason is none, so the line without brackets is said.
  it("counts a blank reason as none", async () => {
    const { folder, ws } = setup();
    const store = new Checkpoints(ws, "A");
    const refused = (incomplete: { at: number; branch: boolean; reason?: string }[]) =>
      store.open(folder, { accepted: all("A", 3), incomplete }).refused(1);
    expect(refused([{ at: after(2), branch: false, reason: "" }])).toStrictEqual({ why: "incomplete", branch: false });
    store.mark(folder, 2, "", "list");
    expect(refused([{ at: after(1), branch: false, reason: "disk full" }])).toEqual({ why: "incomplete", branch: false, reason: "disk full" });
    expect(refused([])).toStrictEqual({ why: "incomplete", branch: false });
  });

  // Step 11's review, round 2 (the user's choice): a file named in another letter case is the file the folder lists
  // (by its identity), so one prompt keeps one first copy of it, whichever spelling came first.
  it.for([
    ["the other spelling first", "A.TXT", "a.txt"],
    ["the listed spelling first", "a.txt", "A.TXT"],
  ])("keeps one first copy of a file written in two letter cases under one prompt, %s", async ([, first, second], ctx) => {
    const { folder, ws, at, copies } = setup();
    writeFileSync(at("a.txt"), "v0");
    if (!existsSync(at("A.TXT"))) ctx.skip("this machine's temporary folder minds letter case, so the two names are two files");
    const store = new Checkpoints(ws, "A");
    await write(store, folder, 1, at(first!), "v1");
    await write(store, folder, 1, at(second!), "v2");
    expect(copies()).toHaveLength(1);
    expect(readdirSync(path.dirname(at("a.txt")))).toEqual(["a.txt"]);
    const k = store.open(folder, { accepted: all("A", 1), incomplete: [] });
    expect(k.count(1)).toBe(1);
    const list = k.list(1);
    expect(list).toEqual([{ path: at("a.txt"), put: { from: expect.any(String), sha256: sha("v0"), mode: expect.any(Number) }, last: { sha256: sha("v2") } }]);
    expect(readFileSync((list[0]!.put as { from: string }).from, "utf8")).toBe("v0");
  });

  it("keys a file whose first copy failed under another letter case by the file a look finds, so the listed spelling takes no first copy after it", async (ctx) => {
    const { root, folder, at, copies } = setup();
    writeFileSync(at("a.txt"), "v0");
    if (!existsSync(at("A.TXT"))) ctx.skip("this machine's temporary folder minds letter case, so the two names are two files");
    const store = new Checkpoints(new FailingOnce(root), "A");
    expect((await write(store, folder, 1, at("A.TXT"), "v1")).failed).toEqual({ error: "disk full" });
    await write(store, folder, 1, at("a.txt"), "v2");
    expect(copies()).toEqual([]);
    expect(store.open(folder, { accepted: all("A", 1), incomplete: [] }).list(1)).toEqual([{ path: at("a.txt"), put: "cannot", last: { sha256: sha("v2") } }]);
  });

  it("refuses every prompt while the list of copies cannot be read, saying why, and none while there is no list", async () => {
    const { folder, ws, kept } = setup();
    const store = new Checkpoints(ws, "A");
    const read = { accepted: all("A", 2), incomplete: [] };
    expect([1, 2].map((n) => store.open(folder, read).refused(n))).toEqual([undefined, undefined]);
    mkdirSync(path.join(kept, LIST), { recursive: true }); // a folder where the list should be
    expect([1, 2].map((n) => store.open(folder, read).refused(n))).toEqual(
      Array.from({ length: 2 }, () => ({ why: "incomplete", branch: false, reason: expect.stringContaining("EISDIR") })),
    );
  });

  it("keys a file in the box by the box's own path, as the file tool gave it", async () => {
    const top = tempDir("tachi-ckpt-");
    const folder = path.join(top, "sessions", "s1");
    const { workspace, calls } = fakeWorkspace("/work", { "/work/a.txt": "v0" });
    const store = new Checkpoints(workspace, "live");
    const a = await store.before(folder, 1, "/work/a.txt");
    store.ended(folder, a.change, sha("v1"));
    expect(calls[0]).toMatch(/^copyOut \/work\/a\.txt /);
    expect(store.open(folder, { accepted: all("live", 1), incomplete: [] }).list(1)).toEqual([
      { path: "/work/a.txt", put: { from: expect.any(String), sha256: sha("v0"), mode: 0 }, last: { sha256: sha("v1") } },
    ]);
  });

  // The fast-merge plan, step 8: the many-files form, through a workspace without the batched jobs (the sandbox off, or
  // a box without them), is the one-file route for each file in turn, with today's calls.
  it("records a merge's list file by file with today's calls through a workspace without the batched look and take", async () => {
    const top = tempDir("tachi-ckpt-");
    const folder = path.join(top, "sessions", "s1");
    const { workspace, calls } = fakeWorkspace("/work", { "/work/a.txt": "v0", "/work/b.txt": "w0" });
    const store = new Checkpoints(workspace, "live");
    const told: string[] = [];
    await store.beforeMany(folder, 1, ["/work/a.txt", "/work/b.txt", "/work/c.txt"], (a, k) => (told.push(`${k} ${a.change.path}`), true));
    expect(told).toEqual(["0 /work/a.txt", "1 /work/b.txt", "2 /work/c.txt"]);
    expect(calls.map((c) => c.split(" ").slice(0, 2).join(" "))).toEqual(["copyOut /work/a.txt", "copyOut /work/b.txt", "copyOut /work/c.txt"]);
    expect(store.open(folder, { accepted: all("live", 1), incomplete: [] }).list(1)).toEqual([
      { path: "/work/a.txt", put: { from: expect.any(String), sha256: sha("v0"), mode: 0 }, last: "unknown" },
      { path: "/work/b.txt", put: { from: expect.any(String), sha256: sha("w0"), mode: 0 }, last: "unknown" },
      { path: "/work/c.txt", put: "delete", last: "unknown" },
    ]);
  });

  it("calls a refusal a branch's only when every marker after the prompt is a branch's", async () => {
    const { folder, ws } = setup();
    const store = new Checkpoints(ws, "A");
    const incomplete = [
      { at: after(1), branch: false },
      { at: after(3), branch: true },
    ];
    const k = store.open(folder, { accepted: all("A", 4), incomplete });
    expect([1, 2, 3, 4].map((n) => k.refused(n))).toEqual([
      { why: "incomplete", branch: false },
      { why: "incomplete", branch: true },
      { why: "incomplete", branch: true },
      undefined,
    ]);
    store.mark(folder, 2, "disk full", "list");
    expect(store.open(folder, { accepted: all("A", 4), incomplete }).refused(2)).toEqual({ why: "incomplete", branch: false, reason: "disk full" });
  });

  it("refuses a prompt that edited a file once 100 prompts that edited none came after it, and removes its copies the next time one is taken, nothing else", async () => {
    const { folder, ws, at, kept, copies } = setup();
    const store = new Checkpoints(ws, "A");
    writeFileSync(at("a.txt"), "v0");
    await write(store, folder, 1, at("a.txt"), "v1");
    const [first] = copies();
    const k = store.open(folder, { accepted: all("A", 101), incomplete: [] });
    expect(k.refused(1)).toEqual({ why: "old" });
    expect(k.count(1)).toBe(0);
    expect(k.refused(2)).toBeUndefined(); // the oldest of the 100 most recent, judged by the other rules alone
    expect(copies()).toEqual([first]); // nothing was deleted yet
    writeFileSync(path.join(kept, "notes.txt"), "not a copy");
    writeFileSync(at("b.txt"), "b0");
    await write(store, folder, 102, at("b.txt"), "b1");
    const left = copies();
    expect(left).toHaveLength(2);
    expect(left).toContain("notes.txt");
    expect(left).not.toContain(first);
    const [b] = store.open(folder, { accepted: all("A", 102), incomplete: [] }).list(102);
    expect(readFileSync((b!.put as { from: string }).from, "utf8")).toBe("b0");
  });

  it("allows a prompt only when every prompt from it on was typed in the place the window works in now", async () => {
    const { folder, ws, at } = setup();
    const [a, b] = [new Checkpoints(ws, "A"), new Checkpoints(ws, "B")];
    writeFileSync(at("a.txt"), "v0");
    for (const [n, s] of [[1, a], [2, a], [3, b], [4, a], [5, a]] as const) await write(s, folder, n, at("a.txt"), `v${n}`);
    const accepted = typed(["A", "A", "B", "A", "A"]);
    const inA = a.open(folder, { accepted, incomplete: [] });
    expect([1, 2, 3, 4, 5].map((n) => inA.refused(n))).toEqual([
      ...Array.from({ length: 3 }, () => ({ why: "place", places: ["B"] })),
      undefined,
      undefined,
    ]);
    expect(readFileSync((inA.list(4)[0]!.put as { from: string }).from, "utf8")).toBe("v3");
    expect(readFileSync((inA.list(5)[0]!.put as { from: string }).from, "utf8")).toBe("v4");
    const inB = b.open(folder, { accepted, incomplete: [] });
    expect([1, 2, 3, 4, 5].map((n) => inB.refused(n))).toEqual(Array.from({ length: 5 }, () => ({ why: "place", places: ["A"] })));
    // A prompt with no place mark (a -p run's) between two marked ones.
    const gap = a.open(folder, { accepted: typed(["A", undefined, "A"]), incomplete: [] });
    expect([1, 2, 3].map((n) => gap.refused(n))).toEqual([{ why: "gaps" }, { why: "gaps" }, undefined]);
  });

  it("records each file's state after a restore, so the next check compares against it", async () => {
    const { folder, ws, at } = setup();
    const store = new Checkpoints(ws, "A");
    writeFileSync(at("a.txt"), "v0");
    await write(store, folder, 1, at("a.txt"), "v1");
    await write(store, folder, 1, at("new.txt"), "made");
    expect(store.restored(folder, [{ path: at("a.txt"), sha256: sha("v0") }, { path: at("new.txt"), sha256: null }])).toBeNull();
    for (const s of [store, new Checkpoints(ws, "A")]) {
      const lasts = s.open(folder, { accepted: all("A", 1), incomplete: [] }).list(1).map((e) => [e.path, e.last]);
      expect(lasts).toEqual([
        [at("a.txt"), { sha256: sha("v0") }],
        [at("new.txt"), "absent"],
      ]);
    }
  });

  // Release 12b plan, step 22: a merge's record of each file it writes, kept as the lead's own is, its "after" holding the
  // file's executable bit beside its hash, or that no file is there for a file it deleted; the copy's bit is then given
  // to put back for a file a merge changed from the prompt on, and for no other.
  it("records a merge's after, a deleted file as no file there and a written one with its executable bit, and gives the copy's bit to put back", async () => {
    const { folder, ws, at } = setup();
    const store = new Checkpoints(ws, "A");
    writeFileSync(at("a.txt"), "v0");
    writeFileSync(at("gone.txt"), "bye");
    writeFileSync(at("lead.txt"), "l0");
    const a = await store.before(folder, 1, at("a.txt"));
    writeFileSync(at("a.txt"), "v1");
    expect(store.ended(folder, a.change, sha("v1"), true)).toBeNull();
    const g = await store.before(folder, 1, at("gone.txt"));
    unlinkSync(at("gone.txt"));
    expect(store.ended(folder, g.change, null)).toBeNull();
    const n = await store.before(folder, 1, at("new.txt"));
    writeFileSync(at("new.txt"), "made");
    expect(store.ended(folder, n.change, sha("made"), false)).toBeNull();
    await write(store, folder, 1, at("lead.txt"), "l1");
    for (const s of [store, new Checkpoints(ws, "A")]) {
      expect(s.open(folder, { accepted: all("A", 1), incomplete: [] }).list(1)).toEqual([
        { path: at("a.txt"), put: { from: expect.any(String), sha256: sha("v0"), mode: expect.any(Number), exec: false }, last: { sha256: sha("v1"), exec: true } },
        { path: at("gone.txt"), put: { from: expect.any(String), sha256: sha("bye"), mode: expect.any(Number), exec: false }, last: "absent" },
        { path: at("new.txt"), put: "delete", last: { sha256: sha("made"), exec: false } },
        { path: at("lead.txt"), put: { from: expect.any(String), sha256: sha("l0"), mode: expect.any(Number) }, last: { sha256: sha("l1") } },
      ]);
    }
  });

  // Release 12b plan, step 31 (answer 113): a launch's take-back of a merge's record writes its never row and deletes the
  // copy it took, as never does; one already taken back is left, so a take-back repeated after a later change of the file
  // changes nothing.
  it("takes back a record once: its never row and copy the first time, nothing again", async () => {
    const { folder, ws, at } = setup();
    const store = new Checkpoints(ws, "A");
    writeFileSync(at("a.txt"), "v0");
    const a = await store.before(folder, 1, at("a.txt"));
    const list = path.join(folder, CHECKPOINTS, LIST);
    const rows = () => readFileSync(list, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { t: string; id: string });
    expect(takeBackOnce({ folder, place: "A", ...a.change })).toBeNull();
    expect(rows().map((r) => [r.t, r.id])).toEqual([["about", a.change.id], ["never", a.change.id]]);
    expect(existsSync(path.join(folder, CHECKPOINTS, a.change.copy!))).toBe(false);
    await write(store, folder, 1, at("a.txt"), "v1");
    const before = readFileSync(list, "utf8");
    expect(takeBackOnce({ folder, place: "A", ...a.change })).toBeNull();
    expect(readFileSync(list, "utf8")).toBe(before);
  });

  it("gives the copy's bit for a file a merge changed at or after the prompt, whoever changed it last, and skips a merge's row whose bit is not true or false", async () => {
    const { folder, ws, at } = setup();
    const store = new Checkpoints(ws, "A");
    writeFileSync(at("x.txt"), "x0");
    writeFileSync(at("y.txt"), "y0");
    // x: the lead's edit at prompt 1, a merge's at prompt 2; y: a merge's at prompt 1, the lead's at prompt 2.
    await write(store, folder, 1, at("x.txt"), "x1");
    const x = await store.before(folder, 2, at("x.txt"));
    writeFileSync(at("x.txt"), "x2");
    store.ended(folder, x.change, sha("x2"), false);
    const y = await store.before(folder, 1, at("y.txt"));
    writeFileSync(at("y.txt"), "y1");
    store.ended(folder, y.change, sha("y1"), false);
    await write(store, folder, 2, at("y.txt"), "y2");
    const kept = store.open(folder, { accepted: all("A", 2), incomplete: [] });
    const bits = (n: number) => kept.list(n).map((e) => [path.basename(e.path), typeof e.put === "object" && "exec" in e.put]);
    expect(bits(1)).toEqual([["x.txt", true], ["y.txt", true]]);
    expect(bits(2)).toEqual([["x.txt", true], ["y.txt", false]]);
    // A row naming a bit that is neither: skipped, so the fingerprint after the change is not known.
    const z = await store.before(folder, 3, at("z.txt"));
    writeFileSync(at("z.txt"), "z");
    appendFileSync(path.join(folder, CHECKPOINTS, LIST), `${JSON.stringify({ t: "ended", id: z.change.id, place: "A", path: z.change.path, sha256: sha("z"), exec: "yes" })}\n`);
    expect(store.open(folder, { accepted: all("A", 3), incomplete: [] }).list(3)).toEqual([{ path: at("z.txt"), put: "delete", last: "unknown" }]);
  });
});

// The fast-merge plan, step 10c: the list written through one open and one close per batch, in the records stage
// (beforeMany) and as the records are ended (endedMany), row for row what the one-row form writes, with no flush, as
// today. Through a box with the batched look and take: the host's Node in Docker's place, as
// tests/core/restoreBox.test.ts's stand-in.
describe("the list held open for a batch (the fast-merge plan, step 10c)", () => {
  const run: DockerRun = async (args, o = {}) => {
    if (args.includes("{{.State.Running}}")) return { code: 0, out: "true\n", err: "" };
    if (args[0] !== "exec" || args[1] !== "-i") return { code: 0, out: "", err: "" };
    const rest = args.slice(args.indexOf("_") + 1);
    return launch(process.execPath, ["-e", ...rest], o);
  };
  // A project holding `files`, a store over it through the box, and a second session's folder beside the first.
  function boxed(files: string[]) {
    const s = setup();
    for (const f of files) {
      mkdirSync(path.dirname(s.at(f)), { recursive: true });
      writeFileSync(s.at(f), `${f} before`);
    }
    const store = new Checkpoints(new BoxWorkspace("box1", run, s.root), "live");
    const other = path.join(path.dirname(s.folder), "s2");
    return { ...s, store, given: files.map((f) => s.at(f)), other, otherKept: path.join(other, CHECKPOINTS) };
  }
  // The many-files form, each announcement kept, and the close's error it hands back; `each` decides whether it goes
  // on, yes when not given.
  async function many(store: Checkpoints, folder: string, given: string[], each?: (a: Announced, k: number) => boolean) {
    const told: Announced[] = [];
    const closed = await store.beforeMany(folder, 1, given, (a, k) => (told.push(a), each ? each(a, k) : true));
    return { told, closed };
  }
  // The trace started afresh, with the failures a test asks for, which end with the test.
  function watch(o: Partial<Pick<typeof held, "open" | "write" | "close">> = {}) {
    Object.assign(held, { seen: [], opened: 0, open: undefined, write: undefined, close: undefined }, o);
    onTestFinished(() => void Object.assign(held, { open: undefined, write: undefined, close: undefined }));
  }
  const opens = () => held.seen.filter((e) => /^open \d/.test(e)).length;
  const closes = () => held.seen.filter((e) => e.startsWith("close ")).length;
  // The list's lines as written (the last one empty when it ends in a line break), and its rows.
  const lines = (kept: string) => readFileSync(path.join(kept, LIST), "utf8").split("\n");
  type Row = { t: string; id: string; path: string; sha256?: string | null; exec?: boolean; copy?: { name: string } | string };
  const rows = (kept: string) =>
    lines(kept)
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Row);
  // The rows, each id numbered by its first row and each copy's name left out, so two lists can be compared.
  const plain = (kept: string) => {
    const ids = new Map<string, number>();
    const no = (id: string) => {
      if (!ids.has(id)) ids.set(id, ids.size);
      return ids.get(id);
    };
    return rows(kept).map((r) => ({ ...r, ...(r.id !== undefined && { id: no(r.id) }), ...(typeof r.copy === "object" && { copy: { ...r.copy, name: "" } }) }));
  };
  const ended = (sha256: string | null, exec?: boolean): Ending => ({ sha256, ...(exec !== undefined && { exec }) });
  const read = { accepted: all("live", 1), incomplete: [] };
  const states = (store: Checkpoints, folder: string) =>
    store
      .open(folder, read)
      .list(1)
      .map((e) => [e.path, typeof e.put === "object" ? "copy" : e.put, e.last]);

  it("opens the list once in the records stage and once as the records are ended, for a short list and a longer one", async () => {
    const counts: number[][] = [];
    for (const k of [2, 5]) {
      const b = boxed(["a.txt", "b.txt", "c.txt", "d.txt", "sub/e.txt"].slice(0, k));
      watch();
      const { told } = await many(b.store, b.folder, b.given);
      const stage = [opens(), closes()];
      watch();
      expect(b.store.endedMany(b.folder, told.map((a) => ({ change: a.change, how: ended(sha("after"), false) })), () => {})).toBeNull();
      counts.push([...stage, opens(), closes()]);
      expect(rows(b.kept).map((r) => r.t)).toEqual([...told.map(() => "about"), ...told.map(() => "ended")]);
    }
    expect(counts).toEqual([
      [1, 1, 1, 1],
      [1, 1, 1, 1],
    ]);
  });

  it("writes the rows the one-row form writes, row for row, the ids and copy names aside, in both batches", async () => {
    const b = boxed(["a.txt", "b.txt", "sub/c.txt"]);
    const given = [...b.given, b.at("new/d.txt")];
    watch();
    const kept = await many(b.store, b.folder, given);
    // The second session's list by the one-row form: its held list refused, so every row goes by itself.
    watch({ open: (k) => k === 0 });
    const one = await many(b.store, b.other, given);
    expect(held.seen.filter((e) => e.startsWith("open"))).toEqual(["open refused", ...given.map(() => expect.stringMatching(/^open \d/))]);
    expect(plain(b.kept)).toEqual(plain(b.otherKept));
    const hows: Ending[] = [ended(sha("a after"), true), "never", "threw", ended(null)];
    watch();
    expect(b.store.endedMany(b.folder, kept.told.map((a, k) => ({ change: a.change, how: hows[k]! })), () => {})).toBeNull();
    // Today's: each record ended by itself.
    for (const [k, a] of one.told.entries()) {
      const how = hows[k]!;
      if (how === "never") b.store.never(b.other, a.change);
      else if (how !== "threw") b.store.ended(b.other, a.change, how.sha256, how.exec);
    }
    expect(plain(b.kept)).toEqual(plain(b.otherKept));
    expect(rows(b.kept).map((r) => r.t)).toEqual(["about", "about", "about", "about", "ended", "never", "ended"]);
  });

  it("holds an about row for every file up to a refusal at file k and none after it, keeps no copy for a file after k, and closes the list before it returns", async () => {
    const b = boxed(["a.txt", "b.txt", "c.txt", "d.txt"]);
    watch();
    let asked: number[] = [];
    const { told } = await many(b.store, b.folder, b.given, (_a, k) => ((asked = [opens(), closes()]), k < 1));
    expect(asked).toEqual([1, 0]); // the list held while file k is asked about
    expect([opens(), closes()]).toEqual([1, 1]);
    expect(told).toHaveLength(2);
    expect(rows(b.kept).map((r) => [r.t, r.path])).toEqual([
      ["about", b.given[0]],
      ["about", b.given[1]],
    ]);
    expect(b.copies().sort()).toEqual([told[0]!.change.copy, told[1]!.change.copy].sort());
  });

  it("answers file k's error when its about row cannot be written, keeping no row and no copy for it, and none for a later file once each says no", async () => {
    const b = boxed(["a.txt", "b.txt", "c.txt", "d.txt"]);
    watch({ write: (text) => (text.includes("b.txt") ? "fail" : undefined) });
    const { told } = await many(b.store, b.folder, b.given, (a) => a.unwritten === undefined);
    expect(told.map((a) => a.unwritten)).toEqual([undefined, "EIO: i/o error, write"]);
    expect(rows(b.kept).map((r) => r.path)).toEqual([b.given[0]]);
    expect(b.copies()).toEqual([told[0]!.change.copy]);
    expect(closes()).toBe(opens());
  });

  it("closes the list when each throws at file k, and the error goes on", async () => {
    const b = boxed(["a.txt", "b.txt", "c.txt"]);
    watch();
    const each = (_a: Announced, k: number) => {
      if (k === 1) throw new Error("each threw");
      return true;
    };
    await expect(many(b.store, b.folder, b.given, each)).rejects.toThrow("each threw");
    expect(opens()).toBeGreaterThan(0);
    expect(closes()).toBe(opens());
    expect(held.lists.size).toBe(0);
  });

  it("puts the row of a path sent to the one-file route in the middle of the list between its neighbours' rows", async () => {
    const b = boxed(["a.txt", "b.txt"]);
    mkdirSync(b.at("elsewhere"));
    symlinkSync(b.at("elsewhere"), b.at("l.txt"), "junction");
    const given = [b.given[0]!, b.at("l.txt"), b.given[1]!];
    watch();
    const { told } = await many(b.store, b.folder, given);
    expect(told[1]!.failed).toMatchObject({ kind: "skipped", why: "link" });
    expect(rows(b.kept).map((r) => r.path)).toEqual(given);
    // The held list's open and close, and the one-file route's own.
    expect([opens(), closes()]).toEqual([2, 2]);
  });

  it("starts its first row on a line of its own after a part row that is not valid, which the reader skips", async () => {
    const b = boxed(["a.txt", "b.txt"]);
    mkdirSync(b.kept, { recursive: true });
    writeFileSync(path.join(b.kept, LIST), '{"t":"about","id":"');
    watch();
    await many(b.store, b.folder, b.given);
    const got = lines(b.kept);
    expect(got[0]).toBe('{"t":"about","id":"');
    expect(got.slice(1).map((l) => (l ? (JSON.parse(l) as Row).path : l))).toEqual([...b.given, ""]);
    expect(b.store.open(b.folder, read).count(1)).toBe(2);
  });

  it("counts a last row that is whole but lacks its line break, and starts its first row on a line of its own", async () => {
    const b = boxed(["a.txt"]);
    const z = JSON.stringify({ t: "about", id: randomUUID(), n: 1, place: "live", path: b.at("z.txt"), abs: b.at("z.txt"), copy: "absent" });
    mkdirSync(b.kept, { recursive: true });
    writeFileSync(path.join(b.kept, LIST), z);
    watch();
    await many(b.store, b.folder, b.given);
    expect(lines(b.kept)[0]).toBe(z);
    expect(rows(b.kept).map((r) => r.path)).toEqual([b.at("z.txt"), b.given[0]]);
    expect(b.store.open(b.folder, read).count(1)).toBe(2);
  });

  it("writes every row by the one-row form, each with its own answer, when the list cannot be held open, and leaves nothing open", async () => {
    const b = boxed(["a.txt", "b.txt", "c.txt"]);
    watch({ open: (k) => k === 0 });
    const { told, closed } = await many(b.store, b.folder, b.given);
    expect([told.map((a) => a.unwritten), closed]).toEqual([[undefined, undefined, undefined], null]);
    // Each row by its own open, write and close.
    expect(held.seen.map((e) => e.split(" ")[0])).toEqual(["open", ...b.given.flatMap(() => ["open", "write", "close"])]);
    expect(rows(b.kept).map((r) => r.path)).toEqual(b.given);
    // No list can be opened: each row's answer is its own error, and no copy is kept.
    const c = boxed(["a.txt", "b.txt"]);
    watch({ open: () => true });
    const none = await many(c.store, c.folder, c.given);
    expect(none.told.map((a) => a.unwritten)).toEqual(["EIO: i/o error, open", "EIO: i/o error, open"]);
    expect(held.seen).toEqual(["open refused", "open refused", "open refused"]);
    expect(c.copies()).toEqual([]);
    expect(held.lists.size).toBe(0);
  });

  it("answers row j's error after a write that took part of it, never writes it again, and writes each later row by the one-row form on a line of its own", async () => {
    const b = boxed(["a.txt", "b.txt", "c.txt", "d.txt"]);
    watch({ write: (text) => (text.includes("b.txt") ? "part" : undefined) });
    const { told } = await many(b.store, b.folder, b.given);
    expect(told.map((a) => a.unwritten)).toEqual([undefined, "EIO: i/o error, write", undefined, undefined]);
    // The part stops inside the row's text, so it is not a row; it is in the list once.
    const got = lines(b.kept);
    const part = got[1]!;
    expect(part).toBe(JSON.stringify({ t: "about" }).slice(0, 10));
    expect(got.filter((l) => l === part)).toHaveLength(1);
    expect(got.at(-1)).toBe("");
    expect(got.filter((l) => l && l !== part).map((l) => (JSON.parse(l) as Row).path)).toEqual([b.given[0], b.given[2], b.given[3]]);
    // The held list closed after the failed row; each later row by its own open, write and close.
    expect(held.seen.map((e) => e.split(" ")[0])).toEqual(["open", "write", "write", "write", "close", "open", "write", "close", "open", "write", "close"]);
    expect(b.copies().sort()).toEqual([told[0]!, told[2]!, told[3]!].map((a) => a.change.copy).sort());
    expect(b.store.open(b.folder, read).count(1)).toBe(3);
  });

  it("hands back the one close's error apart from the rows' answers in both batches, every row written and counted and no copy dropped for it", async () => {
    const b = boxed(["a.txt", "b.txt", "c.txt"]);
    watch({ close: () => true });
    const { told, closed } = await many(b.store, b.folder, b.given);
    expect([closed, told.map((a) => a.unwritten)]).toEqual(["EIO: i/o error, close", [undefined, undefined, undefined]]);
    expect([opens(), closes()]).toEqual([1, 1]);
    expect(rows(b.kept).map((r) => [r.t, r.path])).toEqual(b.given.map((g) => ["about", g]));
    expect(b.copies().sort()).toEqual(told.map((a) => a.change.copy).sort());
    const failed: string[] = [];
    watch({ close: () => true });
    const ends = [
      { change: told[0]!.change, how: ended(sha("a"), false) },
      { change: told[1]!.change, how: "never" as const },
      { change: told[2]!.change, how: ended(null) },
    ];
    expect([b.store.endedMany(b.folder, ends, (e) => void failed.push(e)), failed]).toEqual(["EIO: i/o error, close", []]);
    expect([opens(), closes()]).toEqual([1, 1]);
    expect(rows(b.kept).map((r) => r.t)).toEqual(["about", "about", "about", "ended", "never", "ended"]);
    // b.txt's copy goes as its never row was written, as never does; the others stay.
    expect(b.copies().sort()).toEqual([told[0]!.change.copy, told[2]!.change.copy].sort());
    expect(states(b.store, b.folder)).toEqual([
      [b.given[0], "copy", { sha256: sha("a"), exec: false }],
      [b.given[2], "copy", "absent"],
    ]);
  });

  it("ends many records: an ended row with its hash and bit, a never row with its copy gone, a copy kept when its never row could not be written, nothing for one that threw", async () => {
    const b = boxed(["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"]);
    const { told } = await many(b.store, b.folder, b.given);
    const failed: string[] = [];
    watch({ write: (text) => (text.includes('"never"') && text.includes("c.txt") ? "fail" : undefined) });
    const hows: Ending[] = [ended(sha("a1"), true), "never", "never", "threw", ended(null)];
    expect(b.store.endedMany(b.folder, told.map((a, k) => ({ change: a.change, how: hows[k]! })), (e) => void failed.push(e))).toBeNull();
    expect(failed).toEqual(["EIO: i/o error, write"]);
    expect(rows(b.kept).slice(5)).toEqual([
      { t: "ended", id: told[0]!.change.id, place: "live", path: b.given[0], sha256: sha("a1"), exec: true },
      { t: "never", id: told[1]!.change.id, place: "live", path: b.given[1] },
      { t: "ended", id: told[4]!.change.id, place: "live", path: b.given[4], sha256: null },
    ]);
    expect(b.copies().sort()).toEqual([told[0]!, told[2]!, told[3]!, told[4]!].map((a) => a.change.copy).sort());
  });

  it("goes on ending the records after a row that fails, and tells each failure before the next row is tried", async () => {
    const b = boxed(["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"]);
    const { told } = await many(b.store, b.folder, b.given);
    watch({ write: (text) => (/[bc]\.txt/.test(text) ? "fail" : undefined) });
    const tell = (e: string) => void held.seen.push(`told ${e}`);
    expect(b.store.endedMany(b.folder, told.map((a) => ({ change: a.change, how: ended(sha("x"), false) })), tell)).toBeNull();
    expect(rows(b.kept).slice(5).map((r) => r.path)).toEqual([b.given[0], b.given[3], b.given[4]]);
    const file = (e: string) => path.basename((JSON.parse(e.slice(e.indexOf("{"))) as Row).path);
    const order = held.seen.flatMap((e) =>
      e.startsWith("told ") ? [e] : e.startsWith("write refused ") ? [`refused ${file(e)}`] : e.startsWith("write ") ? [`write ${file(e)}`] : [],
    );
    expect(order).toEqual([
      "write a.txt",
      "refused b.txt",
      "told EIO: i/o error, write",
      "refused c.txt",
      "told EIO: i/o error, write",
      "write d.txt",
      "write e.txt",
    ]);
  });

  it("leaves, cut after row j, the rows and states the one-row form leaves cut at the same row, in both batches", async () => {
    const cut = (j: number) => {
      let n = 0;
      return () => (n++ >= j ? ("fail" as const) : undefined);
    };
    // The records stage: the session's folder by the held list, the second by the one-row form.
    const b = boxed(["a.txt", "b.txt", "c.txt", "d.txt"]);
    watch({ write: cut(2) });
    await many(b.store, b.folder, b.given);
    watch({ write: cut(2), open: (k) => k === 0 });
    await many(b.store, b.other, b.given);
    expect(rows(b.kept).map((r) => r.path)).toEqual(b.given.slice(0, 2));
    expect(plain(b.kept)).toEqual(plain(b.otherKept));
    expect(states(b.store, b.folder)).toEqual(b.given.slice(0, 2).map((g) => [g, "copy", "unknown"]));
    expect(states(b.store, b.folder)).toEqual(states(b.store, b.other));
    // The ending, in two folders whose records are whole.
    const c = boxed(["a.txt", "b.txt", "c.txt", "d.txt"]);
    watch();
    const one = (await many(c.store, c.folder, c.given)).told;
    const two = (await many(c.store, c.other, c.given)).told;
    watch({ write: cut(2) });
    c.store.endedMany(c.folder, one.map((a) => ({ change: a.change, how: ended(sha("after"), false) })), () => {});
    watch({ write: cut(2) });
    for (const a of two) c.store.ended(c.other, a.change, sha("after"), false);
    expect(plain(c.kept)).toEqual(plain(c.otherKept));
    const after = { sha256: sha("after"), exec: false };
    expect(states(c.store, c.folder).map((s) => s[2])).toEqual([after, after, "unknown", "unknown"]);
    expect(states(c.store, c.folder)).toEqual(states(c.store, c.other));
  });

  // A real second process (checkpoints-child.ts, run with tsx as tests/sandbox/merge-child.ts is) records five files
  // through a box stand-in and is killed outright inside `each` at the third, the list held open.
  it("leaves, when its process is killed while it holds the list, each row up to the file it was at whole, no row for a later file, and the later copies named by no row", { timeout: 60_000 }, async () => {
    const dir = realpathSync.native(tempDir("tachi-ckpt-killed-"));
    const project = path.join(dir, "project");
    const session = path.join(dir, "session");
    mkdirSync(project);
    const names = ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"];
    for (const n of names) writeFileSync(path.join(project, n), `${n} before`);
    const child = spawn(process.execPath, ["--import", "tsx", path.resolve("tests/core/checkpoints-child.ts"), dir, "2"], { stdio: ["ignore", "pipe", "inherit"] });
    const gone = new Promise<void>((resolve) => child.on("close", () => resolve()));
    onTestFinished(() => void child.kill());
    const said = new Promise<{ kind: string; text?: string }>((resolve) => {
      let rest = "";
      child.stdout.setEncoding("utf8").on("data", (d: string) => {
        rest += d;
        if (rest.includes("\n")) resolve(JSON.parse(rest.slice(0, rest.indexOf("\n"))));
      });
      // A child that ends without a line fails the test at once, with its exit code.
      child.on("close", (code) => resolve({ kind: "exited", text: `code ${code}` }));
    });
    expect(await said).toEqual({ kind: "held" });
    child.kill("SIGKILL");
    await gone;
    const kept = path.join(session, CHECKPOINTS);
    expect(lines(kept).at(-1)).toBe("");
    const got = rows(kept);
    expect(got.map((r) => [r.t, r.path])).toEqual(names.slice(0, 3).map((n) => ["about", path.join(project, n)]));
    const store = new Checkpoints(new LocalWorkspace(project), "live");
    expect(states(store, session)).toEqual(names.slice(0, 3).map((n) => [path.join(project, n), "copy", "unknown"]));
    // The later files' copies, which the one take made, stay in the folder, named by no row.
    const named = got.map((r) => (r.copy as { name: string }).name);
    const files = readdirSync(kept).filter((n) => n !== LIST);
    expect([files.filter((n) => named.includes(n)).length, files.filter((n) => !named.includes(n)).length]).toEqual([3, 2]);
  });

  // On this PC only: what another process can do to the list while a batch holds it (limit L8).
  it("lets a second process read the held list whole and add a row of its own between two of the batch's rows", async () => {
    const b = boxed(["a.txt", "b.txt", "c.txt"]);
    const list = path.join(b.kept, LIST);
    const other = JSON.stringify({ t: "restored", place: "live", path: b.at("x.txt"), sha256: null });
    const script = "const f=require('node:fs');process.stdout.write(f.readFileSync(process.argv[1],'utf8'));f.appendFileSync(process.argv[1],process.argv[2]+'\\n')";
    let seen = "";
    let holding = 0;
    watch();
    await many(b.store, b.folder, b.given, (_a, k) => {
      if (k === 1) {
        holding = held.lists.size;
        seen = execFileSync(process.execPath, ["-e", script, list, other], { encoding: "utf8" });
      }
      return true;
    });
    expect(holding).toBe(1);
    expect(seen.split("\n")).toEqual([...rows(b.kept).slice(0, 2).map((r) => JSON.stringify(r)), ""]);
    const got = lines(b.kept);
    expect(got.at(-1)).toBe("");
    expect(got.slice(0, -1).map((l) => (JSON.parse(l) as Row).path)).toEqual([b.given[0], b.given[1], b.at("x.txt"), b.given[2]]);
    expect(b.store.open(b.folder, read).count(1)).toBe(3);
  });

  it("says the store batches over a workspace with both batched jobs and not over one lacking either, and takes the batched route exactly then", async () => {
    const top = tempDir("tachi-ckpt-");
    const folder = path.join(top, "sessions", "s1");
    const { workspace } = fakeWorkspace("/work", { "/work/a.txt": "v0" });
    const asked: string[] = [];
    const refuse = (job: string) => async () => {
      asked.push(job);
      throw new Error(`${job} made to fail`);
    };
    const kinds: [string, Workspace, boolean][] = [
      ["both", { ...workspace, lookMany: refuse("lookMany"), takeMany: refuse("takeMany") }, true],
      ["the look alone", { ...workspace, lookMany: refuse("lookMany") }, false],
      ["the take alone", { ...workspace, takeMany: refuse("takeMany") }, false],
      ["neither", workspace, false],
    ];
    for (const [name, ws, batches] of kinds) {
      const store = new Checkpoints(ws, "live");
      asked.length = 0;
      await store.beforeMany(folder, 1, ["/work/a.txt"], () => true);
      expect([name, store.batches(), asked]).toEqual([name, batches, batches ? ["lookMany"] : []]);
    }
  });
});
