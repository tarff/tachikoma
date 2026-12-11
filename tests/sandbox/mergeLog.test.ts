import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LocalWorkspace } from "../../src/exec/local.js";
import {
  addRow,
  type Fingerprint,
  fingerprintOf,
  fromLook,
  newestLog,
  nextAttempt,
  readLog,
  type Row,
  sameFingerprint,
  startLog,
} from "../../src/sandbox/mergeLog.js";
import { tempDir } from "../helpers.js";

// Release 12b plan, step 11: a merge's log and the fingerprint its rows carry (design, section 2, "The log").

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
