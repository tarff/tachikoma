import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { LocalWorkspace } from "../../src/exec/local.js";
import {
  addRow,
  type Fingerprint,
  fingerprintOf,
  fromLook,
  holdLog,
  newestLog,
  nextAttempt,
  readLog,
  type Row,
  sameFingerprint,
  startLog,
} from "../../src/sandbox/mergeLog.js";
import { tempDir } from "../helpers.js";

// Release 12b plan, step 11: a merge's log and the fingerprint its rows carry (design, section 2, "The log").

// The fast-merge plan, step 10b: the handles of the log a test names (`trace.state.file`), watched through the test
// runner's mock of node:fs/promises. Each open of that file is noted with its handle's number, and each cut, write, flush
// and close on that handle, with the moment each flush and close finished; each write is named by the row it carries.
// `writes` makes the calls that write one row, in turn, take part of what they are given or be refused; `sync` refuses,
// once, the flush that follows a row's write; `close` refuses one handle's close, which still closes it. Every other call
// is the real one.
const trace = vi.hoisted(() => {
  type Way = "part" | "refuse" | "whole";
  const state = {
    file: undefined as string | undefined,
    events: [] as string[],
    opens: 0,
    writes: {} as Record<string, Way[]>,
    sync: undefined as string | undefined,
    close: undefined as number | undefined,
  };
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
        await call("sync");
        state.events.push(`flushed ${n}`);
      },
      close: async () => {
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
    return {
      ...mod,
      open: async (file: unknown, ...rest: unknown[]) => {
        const h = await open(file, ...rest);
        if (file !== state.file) return h;
        const n = ++state.opens;
        state.events.push(`open ${n}`);
        return watched(h, n);
      },
    };
  };
  // A test's own watch, from nothing.
  const watch = (file: string) => Object.assign(state, { file, events: [], opens: 0, writes: {}, sync: undefined, close: undefined });
  return { state, wrap, watch };
});
vi.mock("node:fs/promises", async (original) => trace.wrap(await original()));

const windows = process.platform === "win32";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

describe("the fingerprint", () => {
  it("tells a missing path, a folder and a file apart, read on the host and from a workspace's look alike", async () => {
    const root = tempDir("tachikoma-mergelog-");
    mkdirSync(path.join(root, "dir"));
    writeFileSync(path.join(root, "file.txt"), "hello\n");
    const ws = new LocalWorkspace(root);
    const host: Fingerprint[] = [];
    for (const name of ["missing.txt", "dir", "file.txt"]) {
      const file = path.join(root, name);
      const read = await fingerprintOf(file);
      const looked = fromLook(await ws.look(file));
      expect(sameFingerprint(read, looked)).toBe(true);
      host.push(read);
    }
    const [none, folder, file] = host as [Fingerprint, Fingerprint, Fingerprint];
    expect(none).toEqual({ kind: "none" });
    expect(folder.kind).toBe("other");
    expect(file).toMatchObject({ kind: "file", sha256: sha("hello\n") });
    expect(sameFingerprint(none, folder)).toBe(false);
    expect(sameFingerprint(none, file)).toBe(false);
    expect(sameFingerprint(folder, file)).toBe(false);
    expect(sameFingerprint(file, { kind: "file", sha256: sha("other\n") })).toBe(false);
  });

  it("takes a box's look as the same four facts: the owner's executable bit from its mode, no other bit", () => {
    const look = (mode: number) => ({ kind: "file" as const, real: "/work/a", folder: "1:2", file: "1:3", names: 1, sha256: sha("a"), mode });
    expect(fromLook(look(0o755))).toEqual({ kind: "file", sha256: sha("a"), exec: true });
    expect(fromLook(look(0o644))).toEqual({ kind: "file", sha256: sha("a"), exec: false });
    // Other mode bits are not compared, and nor is the number of names.
    expect(sameFingerprint(fromLook(look(0o700)), fromLook({ ...look(0o755), names: 2 }))).toBe(true);
    expect(sameFingerprint(fromLook(look(0o755)), fromLook(look(0o644)))).toBe(false);
    expect(fromLook({ kind: "absent", real: "/work/a" })).toEqual({ kind: "none" });
    expect(fromLook({ kind: "link", at: "/work/a" })).toEqual({ kind: "other" });
    expect(fromLook({ kind: "other", at: "/work/a" })).toEqual({ kind: "other" });
  });

  it("compares a row carrying an executable bit equal, on a side without the bit, to the same bytes read there", () => {
    const withBit: Fingerprint = { kind: "file", sha256: sha("x"), exec: true };
    const without: Fingerprint = { kind: "file", sha256: sha("x") };
    expect(sameFingerprint(withBit, without)).toBe(true);
    expect(sameFingerprint(without, { ...withBit, exec: false })).toBe(true);
    expect(sameFingerprint(without, { kind: "file", sha256: sha("y"), exec: true })).toBe(false);
  });

  it.runIf(windows)("on Windows, the host records no executable bit, so a box's row with one matches the bytes read here", async () => {
    const root = tempDir("tachikoma-mergelog-");
    const file = path.join(root, "run.sh");
    writeFileSync(file, "#!/bin/sh\n");
    const read = await fingerprintOf(file);
    expect(read).toEqual({ kind: "file", sha256: sha("#!/bin/sh\n") });
    expect(sameFingerprint({ kind: "file", sha256: sha("#!/bin/sh\n"), exec: true }, read)).toBe(true);
  });
});

describe("the log", () => {
  const first = { target: "C:/project", backups: "C:/project/.tachikoma/backups/s1/t1/1" };
  const before: Fingerprint = { kind: "file", sha256: sha("old"), exec: false };
  const after: Fingerprint = { kind: "file", sha256: sha("new"), exec: true };

  it("numbers attempts from 1, and writes each row as one line", async () => {
    const folder = tempDir("tachikoma-mergelog-");
    expect(await nextAttempt(folder)).toBe(1);
    const file = await startLog(folder, 1, first);
    expect(path.basename(file)).toBe("merge-1.jsonl");
    expect(await nextAttempt(folder)).toBe(2);
    await addRow(file, { row: "done" });
    const lines = readFileSync(file, "utf8").split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe("");
    expect(JSON.parse(lines[0]!)).toEqual({ row: "merge", ...first });
    // Nothing else is left in the folder: the first row's own file was renamed into place.
    expect(readdirSync(folder)).toEqual(["merge-1.jsonl"]);
  });

  it("round-trips every kind of row", async () => {
    const folder = tempDir("tachikoma-mergelog-");
    const file = await startLog(folder, 1, first);
    const rows: Exclude<Row, { row: "merge" }>[] = [
      { row: "file", path: "new/deep/a.txt", before: { kind: "none" }, missing: "new" },
      { row: "staged", path: "new/deep/a.txt", staged: "C:/project/new/deep/a.txt.123.ab.tmp" },
      { row: "after", path: "new/deep/a.txt", after },
      { row: "file", path: "b.txt", before },
      { row: "after", path: "b.txt", after: { kind: "none" } },
      { row: "undo", path: "b.txt", staged: "C:/project/b.txt.9.cd.tmp" },
      { row: "undo", path: "new/deep/a.txt" },
      { row: "undone" },
    ];
    for (const row of rows) await addRow(file, row);
    const log = await readLog(file);
    expect(log).toEqual({
      file,
      attempt: 1,
      ...first,
      files: [
        { path: "new/deep/a.txt", before: { kind: "none" }, missing: "new", stage: "moved", staged: "C:/project/new/deep/a.txt.123.ab.tmp", after },
        { path: "b.txt", before, stage: "staged", after: { kind: "none" } },
      ],
      made: ["new"],
      undo: [{ path: "b.txt", staged: "C:/project/b.txt.9.cd.tmp" }, { path: "new/deep/a.txt" }],
      ended: "undone",
    });
  });

  // Release 12b plan, step 31 (answers 110 and 111): the first row may name each file's record for Restore code; a log
  // from before names none, and is read as it was.
  it("reads back the records the first row names, and none from a first row without them", async () => {
    const folder = tempDir("tachikoma-mergelog-");
    const records = [
      { path: "a.txt", record: { folder: "C:/sessions/s1", place: "off", id: "id-a", path: "C:/project/a.txt", copy: "copy-a" } },
      { path: "new.txt", record: { folder: "C:/sessions/s1", place: "off", id: "id-n", path: "C:/project/new.txt" } },
    ];
    const file = await startLog(folder, 1, { ...first, records });
    expect(JSON.parse(readFileSync(file, "utf8").split("\n")[0]!)).toEqual({ row: "merge", ...first, records });
    expect((await readLog(file)).records).toEqual(records);
    const old = await startLog(folder, 2, first);
    expect("records" in (await readLog(old))).toBe(false);
  });

  it("refuses a first row whose records are not records", async () => {
    const folder = tempDir("tachikoma-mergelog-");
    const file = path.join(folder, "merge-1.jsonl");
    writeFileSync(file, `${JSON.stringify({ row: "merge", ...first, records: [{ path: "a.txt", record: { id: 1 } }] })}\n`);
    await expect(readLog(file)).rejects.toThrow(/first row/);
  });

  it("refuses a log without its first row", async () => {
    const folder = tempDir("tachikoma-mergelog-");
    const file = path.join(folder, "merge-1.jsonl");
    writeFileSync(file, `${JSON.stringify({ row: "file", path: "a.txt", before })}\n`);
    await expect(readLog(file)).rejects.toThrow(/first row/);
    await expect(newestLog(folder)).rejects.toThrow(/first row/);
    writeFileSync(file, "");
    await expect(readLog(file)).rejects.toThrow(/first row/);
  });

  it("ignores a torn last line, and only the last", async () => {
    const folder = tempDir("tachikoma-mergelog-");
    const file = await startLog(folder, 1, first);
    await addRow(file, { row: "file", path: "a.txt", before });
    await addRow(file, { row: "staged", path: "a.txt", staged: "a.tmp" });
    const whole = readFileSync(file, "utf8");
    // Cut part way through a row, as a crash leaves it: no line break at its end.
    appendFileSync(file, '{"row":"after","path":"a.t');
    expect((await readLog(file)).files).toEqual([{ path: "a.txt", before, stage: "named", staged: "a.tmp" }]);
    // A last line that has its break but is not a row (a file system can leave zeros there) is passed over the same way.
    writeFileSync(file, `${whole}${String.fromCharCode(0).repeat(8)}\n`);
    expect((await readLog(file)).files[0]!.stage).toBe("named");
    // A broken row with rows after it is not a torn end: the log is refused.
    writeFileSync(file, `${whole}{"row":"aft\n${JSON.stringify({ row: "done" })}\n`);
    await expect(readLog(file)).rejects.toThrow(/merge-1\.jsonl/);
    // A row whole but for its line break was cut short too: its flush never ended, so its step never began.
    writeFileSync(file, `${whole}${JSON.stringify({ row: "done" })}`);
    expect((await readLog(file)).ended).toBeUndefined();
  });

  // Step 11's review, finding 1: recovery adds undo rows to a log a crash left torn.
  it("adds a row after a torn last line, which is cut off first, and more rows after that", async () => {
    const folder = tempDir("tachikoma-mergelog-");
    const file = await startLog(folder, 1, first);
    await addRow(file, { row: "file", path: "a.txt", before });
    await addRow(file, { row: "staged", path: "a.txt", staged: "a.tmp" });
    const whole = readFileSync(file, "utf8");
    const zero = String.fromCharCode(0);
    for (const torn of ['{"row":"after","path":"a.t', `${zero.repeat(8)}\n`, JSON.stringify({ row: "done" })]) {
      writeFileSync(file, `${whole}${torn}`);
      await addRow(file, { row: "undo", path: "a.txt", staged: "a.undo.tmp" });
      await addRow(file, { row: "undone" });
      expect(readFileSync(file, "utf8")).toBe(`${whole}${JSON.stringify({ row: "undo", path: "a.txt", staged: "a.undo.tmp" })}\n${JSON.stringify({ row: "undone" })}\n`);
      const log = await readLog(file);
      expect(log.files).toEqual([{ path: "a.txt", before, stage: "named", staged: "a.tmp" }]);
      expect(log.undo).toEqual([{ path: "a.txt", staged: "a.undo.tmp" }]);
      expect(log.ended).toBe("undone");
    }
  });

  it("finds a torn end in a log of many blocks, its rows longer than a block", async () => {
    const folder = tempDir("tachikoma-mergelog-");
    const file = await startLog(folder, 1, first);
    // Paths that make each row span more than one of the blocks the end is read back by.
    const long = (n: number) => `${String(n).repeat(5000)}.txt`;
    // The file system's block size, by which the end is read back, is under a row's length, or this tests one block.
    const { blksize } = statSync(file);
    expect(blksize).toBeGreaterThan(0);
    expect(blksize).toBeLessThan(5000);
    for (let n = 1; n <= 4; n++) await addRow(file, { row: "file", path: long(n), before });
    const whole = readFileSync(file, "utf8");
    for (const torn of [JSON.stringify({ row: "after", path: long(4), after }), `${String.fromCharCode(0).repeat(9000)}\n`]) {
      writeFileSync(file, `${whole}${torn}`);
      await addRow(file, { row: "after", path: long(4), after });
      expect(readFileSync(file, "utf8")).toBe(`${whole}${JSON.stringify({ row: "after", path: long(4), after })}\n`);
      const log = await readLog(file);
      // The first three files have no "after" row, so none is known moved (the fast-merge plan, step 5).
      expect(log.files.map((f) => f.stage)).toEqual(["announced", "announced", "announced", "staged"]);
    }
  });

  // The final review (answers.md, answer 127; step 11's re-check, low point c).
  it("adds a row to a log holding only its first row, also after a torn line that follows it", async () => {
    const folder = tempDir("tachikoma-mergelog-");
    const file = await startLog(folder, 1, first);
    const whole = readFileSync(file, "utf8");
    for (const torn of ["", '{"row":"file","pa', `${String.fromCharCode(0).repeat(8)}\n`]) {
      writeFileSync(file, `${whole}${torn}`);
      await addRow(file, { row: "done" });
      expect(readFileSync(file, "utf8")).toBe(`${whole}${JSON.stringify({ row: "done" })}\n`);
      expect((await readLog(file)).ended).toBe("done");
    }
  });

  // The final review (answer 127): a log with no whole row, its first row torn by a crash, is refused with readLog's own
  // words, never cut to nothing and written into.
  it("refuses a row for a log with no whole row, as readLog refuses it, and leaves the log as it was", async () => {
    const folder = tempDir("tachikoma-mergelog-");
    const file = path.join(folder, "merge-1.jsonl");
    const torn = JSON.stringify({ row: "merge", ...first }).slice(0, 20);
    for (const text of [torn, `${String.fromCharCode(0).repeat(8)}\n`, ""]) {
      writeFileSync(file, text);
      const read = await readLog(file).then(
        () => "",
        (err: Error) => err.message,
      );
      expect(read).toBe(`${file} has no first row naming the folder it writes into`);
      await expect(addRow(file, { row: "done" })).rejects.toThrow(new Error(read));
      expect(readFileSync(file, "utf8")).toBe(text);
    }
  });

  // The final review (answer 127): the end is found from the bytes each read gave, so none it never read is searched.
  describe("with reads that give fewer bytes than asked", () => {
    type Read = (this: FileHandle, buffer: Buffer, offset: number, length: number, position: number) => Promise<{ bytesRead: number; buffer: Buffer }>;
    // FileHandle.read, made to give at most what `most` allows for a read at `position`, while `run` runs.
    const shortReads = async (file: string, most: (position: number, length: number) => number, run: () => Promise<void>) => {
      const handle = await open(file, "r");
      const proto = Object.getPrototypeOf(handle) as { read: Read };
      await handle.close();
      const read = proto.read;
      const spy = vi.spyOn(proto, "read").mockImplementation(function (this: FileHandle, buffer: Buffer, offset: number, length: number, position: number) {
        return read.call(this, buffer, offset, most(position, length), position);
      } as never);
      try {
        await run();
      } finally {
        spy.mockRestore();
      }
    };

    it("reads on from where a short read stopped", async () => {
      const folder = tempDir("tachikoma-mergelog-");
      const file = await startLog(folder, 1, first);
      await addRow(file, { row: "file", path: "a.txt", before });
      const whole = readFileSync(file, "utf8");
      writeFileSync(file, `${whole}{"row":"after","pa`);
      await shortReads(file, (_, length) => Math.min(length, 5), () => addRow(file, { row: "staged", path: "a.txt", staged: "a.tmp" }));
      expect(readFileSync(file, "utf8")).toBe(`${whole}${JSON.stringify({ row: "staged", path: "a.txt", staged: "a.tmp" })}\n`);
      expect((await readLog(file)).files).toEqual([{ path: "a.txt", before, stage: "named", staged: "a.tmp" }]);
    });

    it("takes a read that gives nothing as the file's end, and nothing read after it as there", async () => {
      const folder = tempDir("tachikoma-mergelog-");
      const file = await startLog(folder, 1, first);
      const head = readFileSync(file, "utf8");
      await addRow(file, { row: "file", path: "a.txt", before });
      // The file ends, for each read, part way through its second row.
      const end = Buffer.byteLength(head) + 10;
      await shortReads(file, (position, length) => Math.max(0, Math.min(length, end - position)), () => addRow(file, { row: "done" }));
      expect(readFileSync(file, "utf8")).toBe(`${head}${JSON.stringify({ row: "done" })}\n`);
    });
  });

  // Step 11's review, finding 2: a later try never writes over an earlier try's log (the plan's A20).
  it("refuses to start a log under a number that already has one, leaving that log as it was", async () => {
    const folder = tempDir("tachikoma-mergelog-");
    const file = await startLog(folder, 1, first);
    await addRow(file, { row: "file", path: "a.txt", before });
    const was = readFileSync(file, "utf8");
    await expect(startLog(folder, 1, { ...first, backups: "elsewhere" })).rejects.toThrow(/merge-1\.jsonl/);
    expect(readFileSync(file, "utf8")).toBe(was);
    expect(readdirSync(folder)).toEqual(["merge-1.jsonl"]);
  });

  // Step 11's review, finding 3: no row makes a log, so none is ever without its first row.
  it("refuses a row for a log that is not there, and makes none", async () => {
    const folder = tempDir("tachikoma-mergelog-");
    await expect(addRow(path.join(folder, "merge-1.jsonl"), { row: "done" })).rejects.toThrow();
    expect(readdirSync(folder)).toEqual([]);
  });

  // Step 11's review, finding 4.
  it("lists each folder the attempt may have made once", async () => {
    const folder = tempDir("tachikoma-mergelog-");
    const file = await startLog(folder, 1, first);
    await addRow(file, { row: "file", path: "x/a.txt", before: { kind: "none" }, missing: "x" });
    await addRow(file, { row: "file", path: "y/b.txt", before: { kind: "none" }, missing: "y" });
    await addRow(file, { row: "file", path: "x/c.txt", before: { kind: "none" }, missing: "x" });
    expect((await readLog(file)).made).toEqual(["x", "y"]);
  });

  it("gives each file's stage for a log cut after each kind of row", async () => {
    const folder = tempDir("tachikoma-mergelog-");
    const file = await startLog(folder, 1, first);
    const read = () => readLog(file);

    let log = await read();
    expect(log).toMatchObject({ target: first.target, backups: first.backups, files: [], made: [], undo: [] });
    expect(log.ended).toBeUndefined();

    await addRow(file, { row: "file", path: "x/y/a.txt", before: { kind: "none" }, missing: "x" });
    log = await read();
    expect(log.files).toEqual([{ path: "x/y/a.txt", before: { kind: "none" }, missing: "x", stage: "announced" }]);
    expect(log.made).toEqual(["x"]);

    await addRow(file, { row: "staged", path: "x/y/a.txt", staged: "x/y/a.txt.1.tmp" });
    expect((await read()).files[0]).toMatchObject({ stage: "named", staged: "x/y/a.txt.1.tmp" });

    await addRow(file, { row: "after", path: "x/y/a.txt", after });
    expect((await read()).files[0]).toMatchObject({ stage: "staged", staged: "x/y/a.txt.1.tmp", after });

    // A file's row comes only once the file before it was moved into place.
    await addRow(file, { row: "file", path: "b.txt", before });
    log = await read();
    expect(log.files.map((f) => [f.path, f.stage])).toEqual([
      ["x/y/a.txt", "moved"],
      ["b.txt", "announced"],
    ]);

    await addRow(file, { row: "staged", path: "b.txt", staged: "b.txt.2.tmp" });
    await addRow(file, { row: "after", path: "b.txt", after });
    expect((await read()).files[1]!.stage).toBe("staged");

    // Undo rows: the file whose move was never confirmed stays as it was logged.
    await addRow(file, { row: "undo", path: "b.txt" });
    log = await read();
    expect(log.files.map((f) => f.stage)).toEqual(["moved", "staged"]);
    expect(log.undo).toEqual([{ path: "b.txt" }]);
    expect(log.ended).toBeUndefined();

    await addRow(file, { row: "undo", path: "x/y/a.txt" });
    await addRow(file, { row: "undone" });
    log = await read();
    expect(log.undo.map((u) => u.path)).toEqual(["b.txt", "x/y/a.txt"]);
    expect(log.ended).toBe("undone");
  });

  // The fast-merge plan, step 5: a batched write logs every file's row, then every staged name, then each file's "after"
  // just before its own move, so a file is known moved only once a later file's "after" row follows its own.
  it("gives each file's stage for a log whose first rows and names are grouped, cut after each group and each after row", async () => {
    const folder = tempDir("tachikoma-mergelog-");
    const file = await startLog(folder, 1, first);
    const stages = async () => (await readLog(file)).files.map((f) => f.stage);
    await addRow(file, { row: "file", path: "gone.txt", before });
    await addRow(file, { row: "file", path: "a.txt", before });
    await addRow(file, { row: "file", path: "new/c.txt", before: { kind: "none" }, missing: "new" });
    expect(await stages()).toEqual(["announced", "announced", "announced"]);
    await addRow(file, { row: "staged", path: "a.txt", staged: "a.txt.1.tmp" });
    await addRow(file, { row: "staged", path: "new/c.txt", staged: "new/c.txt.2.tmp" });
    expect(await stages()).toEqual(["announced", "named", "named"]);
    await addRow(file, { row: "after", path: "gone.txt", after: { kind: "none" } });
    expect(await stages()).toEqual(["staged", "named", "named"]);
    await addRow(file, { row: "after", path: "a.txt", after });
    expect(await stages()).toEqual(["moved", "staged", "named"]);
    await addRow(file, { row: "after", path: "new/c.txt", after });
    expect(await stages()).toEqual(["moved", "moved", "staged"]);
    await addRow(file, { row: "done" });
    const log = await readLog(file);
    expect([log.files.map((f) => f.stage), log.ended, log.made]).toEqual([["moved", "moved", "moved"], "done", ["new"]]);
  });

  it("marks the last file moved once the done row is written", async () => {
    const folder = tempDir("tachikoma-mergelog-");
    const file = await startLog(folder, 1, first);
    await addRow(file, { row: "file", path: "gone.txt", before });
    // A delete stages nothing: its "after" is that nothing is there.
    await addRow(file, { row: "after", path: "gone.txt", after: { kind: "none" } });
    expect((await readLog(file)).files[0]!.stage).toBe("staged");
    await addRow(file, { row: "done" });
    const log = await readLog(file);
    expect(log.files[0]!.stage).toBe("moved");
    expect(log.ended).toBe("done");
  });

  // Codex's review: each "after" row copied and walked the list of earlier files, so reading a large batched log grew
  // with the square of its files. Counted, not timed: the reader's Array slice and indexOf calls on its own list of
  // files (the arrays whose entries carry a stage), the same for a log of 400 files as for one of 20. Only those two are
  // counted: readLog's stepOf, which finds each row's file with Array find, still walks the list once per row, and is
  // not guarded here.
  it("reads a batched log of many files without passing over the earlier files again at each after row", async () => {
    const scans = vi.spyOn(Array.prototype, "slice");
    const finds = vi.spyOn(Array.prototype, "indexOf");
    const own = (spy: typeof scans | typeof finds) => spy.mock.contexts.filter((a) => Array.isArray(a) && a.length > 0 && a.every((f) => typeof f === "object" && f !== null && "stage" in f)).length;
    const read = async (n: number) => {
      const file = await startLog(tempDir("tachikoma-mergelog-"), 1, first);
      const paths = Array.from({ length: n }, (_v, i) => `f${i}.txt`);
      const rows: Row[] = [
        ...paths.map((p): Row => ({ row: "file", path: p, before })),
        ...paths.map((p, i): Row => ({ row: "staged", path: p, staged: `${p}.${i}.tmp` })),
        ...paths.map((p): Row => ({ row: "after", path: p, after })),
      ];
      appendFileSync(file, rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
      scans.mockClear();
      finds.mockClear();
      const stages = (await readLog(file)).files.map((f) => f.stage);
      return { stages, scans: own(scans) + own(finds) };
    };
    try {
      const small = await read(20);
      const large = await read(400);
      expect(small.stages).toEqual([...Array<string>(19).fill("moved"), "staged"]);
      expect(large.stages).toEqual([...Array<string>(399).fill("moved"), "staged"]);
      expect(large.scans).toBe(small.scans);
    } finally {
      scans.mockRestore();
      finds.mockRestore();
    }
  });

  it("gives the newest of two attempts, and tells one that ended undone from one cut short", async () => {
    const folder = tempDir("tachikoma-mergelog-");
    expect(await newestLog(folder)).toBeUndefined();
    // Numbered, not ordered as text: 10 is newer than 9.
    const older = await startLog(folder, 9, { ...first, backups: `${first.backups}-9` });
    await addRow(older, { row: "file", path: "a.txt", before });
    await addRow(older, { row: "undo", path: "a.txt" });
    await addRow(older, { row: "undone" });
    expect(await newestLog(folder)).toMatchObject({ attempt: 9, ended: "undone" });

    const newer = await startLog(folder, 10, { ...first, backups: `${first.backups}-10` });
    await addRow(newer, { row: "file", path: "a.txt", before });
    const log = await newestLog(folder);
    expect(log).toMatchObject({ file: newer, attempt: 10, backups: `${first.backups}-10` });
    expect(log!.ended).toBeUndefined();
    expect(log!.undo).toEqual([]);
    expect(await nextAttempt(folder)).toBe(11);
  });
});

// Release 12d plan, step 9: a merge whose bytes go in one stream logs a marker before its first name, then each file's
// answer from the box in the order the names were staged; a streamed log whose answers do not add up is refused whole,
// with the reader's own words (Q7), and only a last row that is not a row is dropped as torn.
describe("a streamed log (release 12d plan, step 9)", () => {
  const first = { target: "C:/project", backups: "C:/project/.tachikoma/backups/s1/t1/1" };
  const before: Fingerprint = { kind: "file", sha256: sha("old"), exec: false };
  const after: Fingerprint = { kind: "file", sha256: sha("new"), exec: true };
  // A log of these rows after its first row, each on a line of its own, then `tail`.
  const logOf = async (rows: Record<string, unknown>[], tail = "") => {
    const file = await startLog(tempDir("tachikoma-mergelog-"), 1, first);
    appendFileSync(file, rows.map((r) => `${JSON.stringify(r)}\n`).join("") + tail);
    return file;
  };
  const refused = (file: string) => `${file} has a line that is not a merge log row`;
  const files = (...paths: string[]) => paths.map((p) => ({ row: "file", path: p, before }));
  const staged = (...paths: string[]) => paths.map((p) => ({ row: "staged", path: p, staged: `${p}.1.tmp` }));
  const STREAM = { row: "stream" };
  const made = (p: string) => ({ row: "answer", path: p, answer: "made", sha256: sha(p) });
  const taken = (p: string) => ({ row: "answer", path: p, answer: "taken" });
  const failed = (p: string, hash?: string) => ({ row: "answer", path: p, answer: "failed", ...(hash !== undefined && { sha256: hash }) });
  const answers = async (file: string) => (await readLog(file)).files.map((f) => f.answer);

  it("reads a streamed log: the marker, each file's answer with its hash, and the names in the order of their staged rows", async () => {
    // Staged c, a, b, where the file rows are a, b, c, d; d is a delete, with no name.
    const log = await readLog(await logOf([...files("a.txt", "b.txt", "c.txt", "d.txt"), STREAM, ...staged("c.txt", "a.txt", "b.txt"), made("c.txt"), made("a.txt"), failed("b.txt", sha("other"))]));
    expect(log.streamed).toEqual(["c.txt", "a.txt", "b.txt"]);
    expect(log.files).toEqual([
      { path: "a.txt", before, stage: "named", staged: "a.txt.1.tmp", answer: "made", sha256: sha("a.txt") },
      { path: "b.txt", before, stage: "named", staged: "b.txt.1.tmp", answer: "failed", sha256: sha("other") },
      { path: "c.txt", before, stage: "named", staged: "c.txt.1.tmp", answer: "made", sha256: sha("c.txt") },
      { path: "d.txt", before, stage: "announced" },
    ]);
    const more = await readLog(await logOf([...files("a.txt", "b.txt"), STREAM, ...staged("a.txt", "b.txt"), made("a.txt"), taken("b.txt")]));
    expect(more.files.map((f) => [f.answer, f.sha256])).toEqual([["made", sha("a.txt")], ["taken", undefined]]);
    expect("sha256" in more.files[1]!).toBe(false);
    const none = await readLog(await logOf([...files("a.txt"), STREAM, ...staged("a.txt"), failed("a.txt")]));
    expect(none.files).toEqual([{ path: "a.txt", before, stage: "named", staged: "a.txt.1.tmp", answer: "failed" }]);
    // A marker with no name after it yet: streamed, no names.
    expect((await readLog(await logOf([...files("a.txt"), STREAM]))).streamed).toEqual([]);
  });

  it("drops a torn last answer row", async () => {
    const rows = [...files("a.txt", "b.txt"), STREAM, ...staged("a.txt", "b.txt"), made("a.txt")];
    const cut = JSON.stringify(made("b.txt")).slice(0, 30);
    // Cut with no line break, and a last line with its break that is not a row.
    for (const tail of [cut, `${cut}\n`]) {
      const log = await readLog(await logOf(rows, tail));
      expect([log.streamed, log.files.map((f) => f.answer)]).toEqual([["a.txt", "b.txt"], ["made", undefined]]);
    }
  });

  it("refuses a malformed answer row with a whole row after it, and drops the same row when it is the last", async () => {
    const rows = [...files("a.txt"), STREAM, ...staged("a.txt")];
    const bad = [
      { row: "answer", path: "a.txt", answer: "maybe" },
      { row: "answer", answer: "taken" },
      { row: "answer", path: "a.txt", answer: "made" },
      { row: "answer", path: "a.txt", answer: "taken", sha256: sha("a") },
      { row: "answer", path: "a.txt", answer: "failed", sha256: 1 },
    ];
    for (const row of bad) {
      const file = await logOf([...rows, row, { row: "undone" }]);
      await expect(readLog(file)).rejects.toThrow(refused(file));
      expect(await answers(await logOf([...rows, row]))).toEqual([undefined]);
    }
  });

  it("refuses a marker with the wrong form", async () => {
    for (const marker of [{ row: "stream", names: [] }, { row: "stream", streamed: true }]) {
      const file = await logOf([...files("a.txt"), marker, ...staged("a.txt")]);
      await expect(readLog(file)).rejects.toThrow(refused(file));
    }
  });

  it("refuses an answer with no marker", async () => {
    const file = await logOf([...files("a.txt"), ...staged("a.txt"), made("a.txt")]);
    await expect(readLog(file)).rejects.toThrow(refused(file));
  });

  it("refuses a second marker, and a marker after a staged row", async () => {
    const twice = await logOf([...files("a.txt"), STREAM, STREAM, ...staged("a.txt")]);
    await expect(readLog(twice)).rejects.toThrow(refused(twice));
    const late = await logOf([...files("a.txt", "b.txt"), ...staged("a.txt"), STREAM, ...staged("b.txt")]);
    await expect(readLog(late)).rejects.toThrow(refused(late));
  });

  it("refuses a name staged twice in a streamed log, and reads one staged twice in a log with no marker as before", async () => {
    const again = { row: "staged", path: "a.txt", staged: "a.txt.2.tmp" };
    const file = await logOf([...files("a.txt"), STREAM, ...staged("a.txt"), again]);
    await expect(readLog(file)).rejects.toThrow(refused(file));
    const log = await readLog(await logOf([...files("a.txt"), ...staged("a.txt"), again]));
    expect(log.files).toEqual([{ path: "a.txt", before, stage: "named", staged: "a.txt.2.tmp" }]);
    expect("streamed" in log).toBe(false);
  });

  it("refuses a streamed log with a staged row after an answer row, also when that staged row is the log's last whole row", async () => {
    const rows = [...files("a.txt", "b.txt"), STREAM, ...staged("a.txt"), made("a.txt"), ...staged("b.txt")];
    for (const tail of [[{ row: "after", path: "a.txt", after }], []]) {
      const file = await logOf([...rows, ...tail]);
      await expect(readLog(file)).rejects.toThrow(refused(file));
    }
  });

  it("refuses an answer for a file with no name", async () => {
    // b.txt has its file row and no staged row; z.txt has neither.
    for (const p of ["b.txt", "z.txt"]) {
      const file = await logOf([...files("a.txt", "b.txt"), STREAM, ...staged("a.txt"), made("a.txt"), made(p)]);
      await expect(readLog(file)).rejects.toThrow(refused(file));
    }
  });

  it("refuses a second answer for one file", async () => {
    const file = await logOf([...files("a.txt", "b.txt"), STREAM, ...staged("a.txt", "b.txt"), made("a.txt"), made("a.txt")]);
    await expect(readLog(file)).rejects.toThrow(refused(file));
  });

  it("refuses a skipped answer: a, b and c staged, the only answer b's", async () => {
    const file = await logOf([...files("a.txt", "b.txt", "c.txt"), STREAM, ...staged("a.txt", "b.txt", "c.txt"), made("b.txt")]);
    await expect(readLog(file)).rejects.toThrow(refused(file));
  });

  it("refuses answers in reverse order", async () => {
    const file = await logOf([...files("a.txt", "b.txt", "c.txt"), STREAM, ...staged("a.txt", "b.txt", "c.txt"), made("c.txt"), made("b.txt"), made("a.txt")]);
    await expect(readLog(file)).rejects.toThrow(refused(file));
  });

  it("refuses an answer after one that ended the stream", async () => {
    for (const end of [taken("a.txt"), failed("a.txt"), failed("a.txt", sha("other"))]) {
      const file = await logOf([...files("a.txt", "b.txt"), STREAM, ...staged("a.txt", "b.txt"), end, made("b.txt")]);
      await expect(readLog(file)).rejects.toThrow(refused(file));
    }
  });

  it("refuses a log whose last row is a whole, well-formed answer for the wrong name, where a torn last row is dropped", async () => {
    const rows = [...files("a.txt", "b.txt"), STREAM, ...staged("a.txt", "b.txt")];
    const file = await logOf([...rows, made("b.txt")]);
    await expect(readLog(file)).rejects.toThrow(refused(file));
    expect(await answers(await logOf(rows, JSON.stringify(made("b.txt"))))).toEqual([undefined, undefined]);
  });

  // Step 9's review (answers.md item 25): three more rows its write cannot leave.
  it("refuses a file row after the marker, also when it is the log's last whole row, and reads one after a staged row in a log with no marker as before", async () => {
    const rows = [...files("a.txt"), STREAM, ...staged("a.txt"), made("a.txt"), ...files("b.txt")];
    for (const tail of [[{ row: "after", path: "a.txt", after }], []]) {
      const file = await logOf([...rows, ...tail]);
      await expect(readLog(file)).rejects.toThrow(refused(file));
    }
    // The one-file route logs each file's row after the file before it was staged and read back.
    const log = await readLog(await logOf([...files("a.txt"), ...staged("a.txt"), { row: "after", path: "a.txt", after }, ...files("b.txt")]));
    expect(log.files.map((f) => [f.path, f.stage])).toEqual([["a.txt", "moved"], ["b.txt", "announced"]]);
  });

  it("refuses an after row for a named file before its answer, also when it is the log's last whole row, and reads one after its answer and a delete's", async () => {
    const rows = [...files("a.txt", "d.txt"), STREAM, ...staged("a.txt"), { row: "after", path: "a.txt", after }];
    for (const tail of [[made("a.txt")], []]) {
      const file = await logOf([...rows, ...tail]);
      await expect(readLog(file)).rejects.toThrow(refused(file));
    }
    // As the write leaves it: every answer, then each file's after row in turn, a delete's (no name, no answer) first.
    const log = await readLog(await logOf([...files("d.txt", "a.txt"), STREAM, ...staged("a.txt"), made("a.txt"), { row: "after", path: "d.txt", after: { kind: "none" } }, { row: "after", path: "a.txt", after }]));
    expect(log.files.map((f) => [f.path, f.stage, f.answer])).toEqual([["d.txt", "moved", undefined], ["a.txt", "staged", "made"]]);
  });

  // Codex review P2 (answers.md item 50): a taken or failed answer ends the stream before the finish, so the write logs
  // no after row once one is logged: not the file's own, nor a made file's, nor a delete's.
  it("refuses an after row once an answer ended the stream, also when it is the log's last whole row", async () => {
    for (const end of [taken("b.txt"), failed("b.txt"), failed("b.txt", sha("other"))]) {
      for (const p of ["b.txt", "a.txt", "d.txt"]) {
        const rows = [...files("d.txt", "a.txt", "b.txt"), STREAM, ...staged("a.txt", "b.txt"), made("a.txt"), end, { row: "after", path: p, after }];
        for (const tail of [[{ row: "undone" }], []]) {
          const file = await logOf([...rows, ...tail]);
          await expect(readLog(file)).rejects.toThrow(refused(file));
        }
      }
    }
  });

  // Second Codex pass (answers.md item 54): the finish begins only once every staged name has its made answer, so the
  // write logs no after row before the last answer: not a made file's, nor a delete's.
  it("refuses an after row while a staged name has no answer yet, also when it is the log's last whole row, and reads after rows once every answer is in", async () => {
    const head = [...files("d.txt", "a.txt", "b.txt"), STREAM, ...staged("a.txt", "b.txt"), made("a.txt")];
    for (const p of ["a.txt", "d.txt"]) {
      for (const tail of [[made("b.txt")], []]) {
        const file = await logOf([...head, { row: "after", path: p, after }, ...tail]);
        await expect(readLog(file)).rejects.toThrow(refused(file));
      }
    }
    const log = await readLog(await logOf([...head, made("b.txt"), { row: "after", path: "d.txt", after: { kind: "none" } }, { row: "after", path: "a.txt", after }, { row: "after", path: "b.txt", after }]));
    expect(log.files.map((f) => [f.path, f.stage, f.answer])).toEqual([["d.txt", "moved", undefined], ["a.txt", "moved", "made"], ["b.txt", "staged", "made"]]);
  });

  // PR #39 review P1 (answers.md item 66): the done row is written only once the finish has read every file back, so
  // only once every staged name has its made answer and every file, a delete's included, its after row.
  it("refuses a done row before every staged name has its made answer and every file its after row", async () => {
    const head = [...files("d.txt", "a.txt", "b.txt"), STREAM, ...staged("a.txt", "b.txt"), made("a.txt")];
    const D = { row: "after", path: "d.txt", after: { kind: "none" } };
    const A = { row: "after", path: "a.txt", after };
    const B = { row: "after", path: "b.txt", after };
    const cases = [
      // b.txt's answer taken, failed, failed with a hash, or not there.
      [...head, taken("b.txt")],
      [...head, failed("b.txt")],
      [...head, failed("b.txt", sha("other"))],
      head,
      // Every answer made, one file's after row not there: b.txt's, a.txt's, the delete's, or every one.
      [...head, made("b.txt"), D, A],
      [...head, made("b.txt"), D, B],
      [...head, made("b.txt"), A, B],
      [...head, made("b.txt")],
    ];
    for (const rows of cases) {
      const file = await logOf([...rows, { row: "done" }]);
      await expect(readLog(file)).rejects.toThrow(refused(file));
    }
  });

  it("reads a streamed log as done once every answer is made and every after row is in, and one that ended undone or has no marker as before", async () => {
    const head = [...files("d.txt", "a.txt", "b.txt"), STREAM, ...staged("a.txt", "b.txt"), made("a.txt")];
    const whole = await readLog(await logOf([...head, made("b.txt"), { row: "after", path: "d.txt", after: { kind: "none" } }, { row: "after", path: "a.txt", after }, { row: "after", path: "b.txt", after }, { row: "done" }]));
    expect(whole.ended).toBe("done");
    expect(whole.files.map((f) => [f.path, f.stage, f.answer])).toEqual([["d.txt", "moved", undefined], ["a.txt", "moved", "made"], ["b.txt", "moved", "made"]]);
    // An undo after a taken answer, or after no answer, ends undone as before.
    for (const tail of [[taken("b.txt")], []]) {
      const undone = await readLog(await logOf([...head, ...tail, { row: "undo", path: "a.txt" }, { row: "undone" }]));
      expect(undone.ended).toBe("undone");
    }
    // A log with no marker: a done row with a file not read back reads as before.
    const old = await readLog(await logOf([...files("a.txt"), ...staged("a.txt"), { row: "after", path: "a.txt", after }, ...files("b.txt"), { row: "done" }]));
    expect("streamed" in old).toBe(false);
    expect(old.ended).toBe("done");
    expect(old.files.map((f) => [f.path, f.stage])).toEqual([["a.txt", "moved"], ["b.txt", "moved"]]);
  });

  it("refuses a made answer whose hash is not a real hash with a whole row after it, and drops the same row when it is the last; a failed answer's hash is still read", async () => {
    const rows = [...files("a.txt"), STREAM, ...staged("a.txt")];
    for (const hash of ["abc", sha("a.txt").toUpperCase(), sha("a.txt").slice(1), `${sha("a.txt")}0`, ""]) {
      const bad = { row: "answer", path: "a.txt", answer: "made", sha256: hash };
      const file = await logOf([...rows, bad, { row: "undone" }]);
      await expect(readLog(file)).rejects.toThrow(refused(file));
      expect(await answers(await logOf([...rows, bad]))).toEqual([undefined]);
    }
    expect((await readLog(await logOf([...rows, failed("a.txt", sha("other"))]))).files[0]).toMatchObject({ answer: "failed", sha256: sha("other") });
  });

  it("a log with no marker reads as before, not streamed", async () => {
    const log = await readLog(await logOf([...files("a.txt", "b.txt"), ...staged("a.txt", "b.txt"), { row: "after", path: "a.txt", after }]));
    expect("streamed" in log).toBe(false);
    expect(log.files).toEqual([
      { path: "a.txt", before, stage: "staged", staged: "a.txt.1.tmp", after },
      { path: "b.txt", before, stage: "named", staged: "b.txt.1.tmp" },
    ]);
  });
});

// The fast-merge plan, step 10b: the log held open for a batched write, one open and one close, each row added as addRow
// adds it, flushed before it is called added.
describe("the log held open", () => {
  const first = { target: "C:/project", backups: "C:/project/.tachikoma/backups/s1/t1/1" };
  const before: Fingerprint = { kind: "file", sha256: sha("old"), exec: false };
  const after: Fingerprint = { kind: "file", sha256: sha("new"), exec: true };
  const rows: Exclude<Row, { row: "merge" }>[] = [
    { row: "file", path: "a.txt", before },
    { row: "file", path: "new/b.txt", before: { kind: "none" }, missing: "new" },
    { row: "staged", path: "a.txt", staged: "a.txt.1.tmp" },
    { row: "after", path: "a.txt", after },
    { row: "after", path: "new/b.txt", after },
  ];
  const text = (row: Row) => `${JSON.stringify(row)}\n`;
  // A log holding its first row, watched.
  const watched = async () => {
    const file = await startLog(tempDir("tachikoma-mergelog-"), 1, first);
    trace.watch(file);
    return file;
  };

  it("gives a log byte for byte the same as addRow's, with one open and one close", async () => {
    const one = await startLog(tempDir("tachikoma-mergelog-"), 1, first);
    for (const row of rows) await addRow(one, row);
    const file = await watched();
    const held = await holdLog(file);
    for (const row of rows) await held.add(row);
    await held.close();
    expect(readFileSync(file)).toEqual(readFileSync(one));
    expect(trace.state.events.filter((e) => /^(open|close) /.test(e))).toEqual(["open 1", "close 1"]);
  });

  it("cuts a torn last line, flushes the cut, then writes and flushes the row on a line of its own", async () => {
    const file = await watched();
    const whole = readFileSync(file, "utf8");
    appendFileSync(file, '{"row":"file","pa');
    const held = await holdLog(file);
    await held.add(rows[0]!);
    await held.close();
    expect(trace.state.events).toEqual(["open 1", "cut 1", "flush 1", "flushed 1", "write 1 file a.txt", "flush 1", "flushed 1", "close 1", "closed 1"]);
    expect(readFileSync(file, "utf8")).toBe(`${whole}${text(rows[0]!)}`);
  });

  it("refuses a row for a log whose first row is torn, with addRow's words, and leaves the log as it was", async () => {
    const folder = tempDir("tachikoma-mergelog-");
    const file = path.join(folder, "merge-1.jsonl");
    const torn = JSON.stringify({ row: "merge", ...first }).slice(0, 20);
    writeFileSync(file, torn);
    const said = await addRow(file, { row: "done" }).then(
      () => "",
      (err: Error) => err.message,
    );
    expect(said).toBe(`${file} has no first row naming the folder it writes into`);
    const held = await holdLog(file);
    await expect(held.add({ row: "done" })).rejects.toThrow(new Error(said));
    await held.close();
    expect(readFileSync(file, "utf8")).toBe(torn);
  });

  it("cuts a torn tail that a second handle appended between two rows before the next row", async () => {
    const file = await watched();
    const held = await holdLog(file);
    await held.add(rows[0]!);
    const whole = readFileSync(file, "utf8");
    appendFileSync(file, '{"row":"file","path":"new/b');
    trace.state.events = [];
    await held.add(rows[1]!);
    await held.close();
    expect(trace.state.events.slice(0, 4)).toEqual(["cut 1", "flush 1", "flushed 1", "write 1 file new/b.txt"]);
    expect(readFileSync(file, "utf8")).toBe(`${whole}${text(rows[1]!)}`);
  });

  it("has each row's flush finished after the row's last write and before the row is called added", async () => {
    const file = await watched();
    const held = await holdLog(file);
    for (const row of rows) {
      await held.add(row);
      trace.state.events.push("added");
    }
    await held.close();
    const each = rows.flatMap((row) => [`write 1 ${row.row} ${"path" in row ? row.path : ""}`, "flush 1", "flushed 1", "added"]);
    expect(trace.state.events).toEqual(["open 1", ...each, "close 1", "closed 1"]);
  });

  it("carries on a write the system takes only part of, the row whole and written once, flushed only after its last piece", async () => {
    const file = await watched();
    const whole = readFileSync(file, "utf8");
    trace.state.writes["file a.txt"] = ["part"];
    const held = await holdLog(file);
    await held.add(rows[0]!);
    await held.close();
    expect(trace.state.events).toEqual(["open 1", "write 1 file a.txt (part)", "write 1 file a.txt", "flush 1", "flushed 1", "close 1", "closed 1"]);
    expect(readFileSync(file, "utf8")).toBe(`${whole}${text(rows[0]!)}`);
  });

  it("throws the error of a write refused after part of the row, its handle left open for its owner, and addRow then cuts the part row", async () => {
    const file = await watched();
    const whole = readFileSync(file, "utf8");
    trace.state.writes["file a.txt"] = ["part", "refuse"];
    const held = await holdLog(file);
    await expect(held.add(rows[0]!)).rejects.toThrow("the disk refused it");
    expect(trace.state.events).toEqual(["open 1", "write 1 file a.txt (part)", "write 1 file a.txt (refuse)"]);
    expect(readFileSync(file, "utf8")).not.toBe(whole);
    await held.close();
    expect(trace.state.events.slice(-2)).toEqual(["close 1", "closed 1"]);
    await addRow(file, rows[1]!);
    expect(trace.state.events.slice(-9)).toEqual(["open 2", "cut 2", "flush 2", "flushed 2", "write 2 file new/b.txt", "flush 2", "flushed 2", "close 2", "closed 2"]);
    expect(readFileSync(file, "utf8")).toBe(`${whole}${text(rows[1]!)}`);
  });

  it("throws the error of a refused flush, never calling the row added", async () => {
    const file = await watched();
    trace.state.sync = "file a.txt";
    const held = await holdLog(file);
    const got = await held.add(rows[0]!).then(
      () => "added",
      (err: Error) => err.message,
    );
    await held.close();
    expect(got).toBe("the disk refused it");
    expect(trace.state.events).toEqual(["open 1", "write 1 file a.txt", "flush 1", "close 1", "closed 1"]);
  });

  it("hands its caller the error of a refused close", async () => {
    const file = await watched();
    trace.state.close = 1;
    const held = await holdLog(file);
    await held.add(rows[0]!);
    await expect(held.close()).rejects.toThrow("the disk refused it");
  });

  it("fails a row added after the close with the system's error, opening the log no more", async () => {
    const file = await watched();
    const held = await holdLog(file);
    await held.add(rows[0]!);
    await held.close();
    const was = readFileSync(file, "utf8");
    await expect(held.add(rows[1]!)).rejects.toMatchObject({ code: "EBADF" });
    expect([trace.state.opens, readFileSync(file, "utf8")]).toEqual([1, was]);
  });
});
