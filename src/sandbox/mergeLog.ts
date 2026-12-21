// A writer's merge log and the fingerprint its rows carry (release 12b plan, step 11; design, section 2, "The log",
// "Undoing" and "After a crash"). A fingerprint is whether a path holds anything, what kind of entry, a file's bytes'
// hash and its owner's executable bit, the one mode bit a merge carries; the other mode bits are not compared. It is read
// on the host, or taken from a workspace's look for a folder a box runs over (the host never opens such a folder). A side
// with no executable bit, a Windows host, records none and never compares it, also against a row a box wrote with one,
// so a merge written through a box can be recovered by a Windows host.
//
// One log per attempt (the plan's A20): `merge-<n>.jsonl` in the writer's folder, numbered from 1; a later try starts a
// new one and never adds to an old one. Each row is appended and flushed to disk before the step it names, as copy
// mode's apply log is (apply.ts, logRow). The rows, in order (the plan, section 5): the first, naming the folder the
// merge writes into and where its backups go; for each file, a row before anything is made for it, with its fingerprint
// before the merge and the topmost folder above it that is missing then, so a crash while missing folders are made
// still leaves a row that finds them; a row naming its staged file before any byte is staged (a delete stages none); a
// row with the staged file's fingerprint as read back, the "after", before it is moved; undo rows; and a last row, done
// or undone. A file's "after" row is written only once the file before it was moved into place, so a later file's
// "after" row, or the done row, says the files before it with their own "after" row were moved; a file written one at a
// time logs its next file's row after that move too, so that row says the same of a file with its "after" row. A batched
// write (the fast-merge plan, step 5) logs every file's row, then every staged name, then each "after" in turn; with its
// bytes in one stream (release 12d plan, step 9), the stream's marker before the first name and each answer after them.
import { type FileHandle, lstat, open, readdir, readFile, rename } from "node:fs/promises";
import path from "node:path";
import type { Recorded } from "../core/checkpoints.js";
import type { Looked } from "../exec/local.js";
import { stateOf } from "./apply.js";

export type Fingerprint = { kind: "none" } | { kind: "file"; sha256: string; exec?: boolean } | { kind: "other" };

// A file of the merge (`path`, from the target) and its record for Restore code, as announced before the write
// (Session.recordMergeMany), named in the first row so a launch's undo of a merge cut off can take it back (release 12b
// plan, step 31; answers 110 and 111). A log written before then names none.
export type LogRecord = { path: string; record: Recorded };

// One row of a log. `missing`: the topmost folder above the file that did not exist when its row was written, from the
// target, as the path is. `staged` (an undo row's): the file the undo stages to put a file back, named before it is made.
// `left`: a file the undo leaves alone, changed by someone since; `taken`, after the undone row: the first row's records
// taken back, so no later launch takes them back again (release 12b plan, step 31; answer 112). `stream`: a batched
// write whose bytes go in one stream, written once before its first staged row (release 12d plan, step 9); `answer`: the
// box's answer for one file's name, in the order the names were staged: made, with the hash of the bytes written; taken;
// failed, with the written hash only when it was not the planned one. A name the box could not make logs none.
export type Row =
  | { row: "merge"; target: string; backups: string; records?: LogRecord[] }
  | { row: "file"; path: string; before: Fingerprint; missing?: string }
  | { row: "stream" }
  | { row: "staged"; path: string; staged: string }
  | { row: "answer"; path: string; answer: "made" | "taken" | "failed"; sha256?: string }
  | { row: "after"; path: string; after: Fingerprint }
  | { row: "undo"; path: string; staged?: string }
  | { row: "left"; path: string }
  | { row: "done" }
  | { row: "undone" }
  | { row: "taken" };

// One file of a log, in the order begun: announced (its row only), named (its staged file named), staged (its "after"
// read back), moved (a later row says so: a later file's row or "after" row, once this file has its own "after" row).
// `answer` and `sha256`: the box's logged answer for its name and the hash it carries, only when so.
export interface FileStep {
  path: string;
  before: Fingerprint;
  missing?: string;
  stage: "announced" | "named" | "staged" | "moved";
  staged?: string;
  after?: Fingerprint;
  answer?: "made" | "taken" | "failed";
  sha256?: string;
}

// What a log says: the target and backups' place from its first row (never from the manifest), each file's stage, the
// folders the attempt may have made (each file's `missing`), the undo steps so far, and how it ended, if it did. `left`:
// the files the undo left alone; `taken`: the records were taken back after it ended (answer 112); `streamed`: a log
// with the stream's marker, the paths of its files in the order their staged rows were written, which is the order the
// names were sent in (the files' list keeps the order of their own rows); each only when so.
export interface MergeLog {
  file: string;
  attempt: number;
  target: string;
  backups: string;
  records?: LogRecord[];
  streamed?: string[];
  files: FileStep[];
  made: string[];
  undo: { path: string; staged?: string }[];
  left?: string[];
  ended?: "done" | "undone";
  taken?: true;
}

const windows = process.platform === "win32";
const NAME = /^merge-(\d+)\.jsonl$/;
const SHA256 = /^[0-9a-f]{64}$/;
const logName = (attempt: number) => `merge-${attempt}.jsonl`;
const NL = "\n".charCodeAt(0);

// The fingerprint of a path on the host, following no link.
export async function fingerprintOf(file: string): Promise<Fingerprint> {
  const now = await stateOf(file);
  if (now.kind !== "file") return { kind: now.kind };
  return windows ? { kind: "file", sha256: now.sha256 } : { kind: "file", sha256: now.sha256, exec: now.exec };
}

// The same four facts from a workspace's look (a box's helper is a Linux one, and has the bit): a link or anything else
// that is not a plain file is "other", as the host's read has it.
export function fromLook(looked: Looked): Fingerprint {
  if (looked.kind === "file") return { kind: "file", sha256: looked.sha256, exec: (looked.mode & 0o100) !== 0 };
  return looked.kind === "absent" ? { kind: "none" } : { kind: "other" };
}

// Whether two fingerprints are the same; the executable bit only when both sides have it.
export function sameFingerprint(a: Fingerprint, b: Fingerprint): boolean {
  if (a.kind !== "file" || b.kind !== "file") return a.kind === b.kind;
  return a.sha256 === b.sha256 && (a.exec === undefined || b.exec === undefined || a.exec === b.exec);
}

// The number of the next attempt in a writer's folder: one past the newest log's, from 1.
export async function nextAttempt(folder: string): Promise<number> {
  return Math.max(0, ...(await attempts(folder))) + 1;
}

// Starts attempt `attempt`'s log with its first row, and gives its path. The row is written and flushed under another
// name and then renamed into place, so a log is never there without its first row. A number that already has a log is
// refused, as a later try never writes over an earlier one's (the plan's A20; step 11's review). A rename replaces
// whatever has the name, so the name is looked at first; the writer's lock, held by whoever starts a try, keeps two
// tries from starting in one folder at once.
export async function startLog(folder: string, attempt: number, first: { target: string; backups: string; records?: LogRecord[] }): Promise<string> {
  const file = path.join(folder, logName(attempt));
  const there = await lstat(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return undefined;
    throw err;
  });
  if (there) throw new Error(`${file} is already there; a later try starts a log of its own`);
  const temp = `${file}.tmp`;
  const out = await open(temp, "w", 0o600);
  try {
    await out.writeFile(line({ row: "merge", ...first }), "utf8");
    await out.sync();
  } finally {
    await out.close();
  }
  await rename(temp, file);
  return file;
}

// One row appended to a log and flushed to disk, before the step it names goes on. A log that is not there is refused,
// never made, so none is without its first row. A torn last line a crash left is cut off first, and that cut flushed,
// so the row starts a line of its own (step 11's review): a crash at any point here leaves a log readLog reads the same,
// with or without the new row. A log with no whole row, its first row torn by a crash, is refused as readLog refuses it,
// never cut to nothing (the final review, answer 127).
export async function addRow(file: string, row: Exclude<Row, { row: "merge" }>): Promise<void> {
  const out = await open(file, "r+");
  try {
    await rowAt(out, file, row);
  } finally {
    await out.close();
  }
}

// A log held open for a batched write (the fast-merge plan, step 10b): opened once, each row then added as addRow adds
// one, its end found afresh, a torn last line cut and flushed, the row written whole and flushed before `add` returns;
// closed once, by its owner, as the held log never closes itself. A row that fails throws, and the log stays open for its
// owner to close; a row added once it is closed fails with the system's own error, and the log is not opened again. The
// log has one writer at a time, as with addRow: the end found is right only while nobody else adds to it.
export interface HeldLog {
  add(row: Exclude<Row, { row: "merge" }>): Promise<void>;
  close(): Promise<void>;
}

export async function holdLog(file: string): Promise<HeldLog> {
  const out = await open(file, "r+");
  return { add: (row) => rowAt(out, file, row), close: () => out.close() };
}

// What addRow does between its open and its close.
async function rowAt(out: FileHandle, file: string, row: Exclude<Row, { row: "merge" }>): Promise<void> {
  const { end, size } = await wholeEnd(out);
  if (end === 0) throw noFirstRow(file);
  if (end < size) {
    await out.truncate(end);
    await out.sync();
  }
  const bytes = Buffer.from(line(row), "utf8");
  for (let done = 0; done < bytes.length; ) done += (await out.write(bytes, done, bytes.length - done, end + done)).bytesWritten;
  await out.sync();
}

// Where a log's whole rows end, as readLog counts them: just past its last line break, or, when the line that break
// ends is not a row, just past the one before. Read back from the end a block at a time, until two line breaks are
// read or the start is reached, so a long log is not read whole for each row.
async function wholeEnd(out: FileHandle): Promise<{ end: number; size: number }> {
  const { size, blksize } = await out.stat();
  // A file system that gives no block size has the rest read at once.
  const block = blksize > 0 ? blksize : size;
  let from = size;
  let tail = Buffer.alloc(0);
  while (from > 0 && tail.indexOf(NL) === tail.lastIndexOf(NL)) {
    const start = Math.max(0, from - block);
    const chunk = Buffer.alloc(from - start);
    let got = 0;
    for (let n = -1; n !== 0 && got < chunk.length; got += n) n = (await out.read(chunk, got, chunk.length - got, start + got)).bytesRead;
    // A read that gives nothing ends where the file now ends, so nothing read after that point is still there.
    tail = got < chunk.length ? chunk.subarray(0, got) : Buffer.concat([chunk, tail]);
    from = start;
  }
  const last = tail.lastIndexOf(NL);
  if (last < 0) return { end: 0, size };
  const before = last > 0 ? tail.lastIndexOf(NL, last - 1) : -1;
  const whole = parse(tail.subarray(before + 1, last).toString("utf8")) !== undefined;
  return { end: from + (whole ? last + 1 : before + 1), size };
}

// A writer's folder's newest log, read; undefined when it has none.
export async function newestLog(folder: string): Promise<MergeLog | undefined> {
  const all = await attempts(folder);
  return all.length === 0 ? undefined : readLog(path.join(folder, logName(Math.max(...all))));
}

// A log, read. A torn last line, as a crash leaves it, is ignored: what follows the last line break (a row is whole only
// with its break, step 11's review), and a last line that is not a row; any other line that is not a row, or a log
// whose first row does not name its target, is refused. A streamed log is refused with the same words, wherever the row
// is, its last whole row included, when it is not what its write can leave (release 12d plan, step 9; Q7): every file's
// row, then the marker once, before any staged row; each name staged once, every name before any answer; then the
// answers in the staged order, none skipped, none after a taken or failed one; an "after" row, a delete's included,
// only once every staged name has its made answer (step 9's review; Codex reviews, answers.md items 50 and 54); the done
// row only once every file has its after row too (PR #39 review, answers.md item 66). A log with no marker is read as
// before.
export async function readLog(file: string): Promise<MergeLog> {
  const lines = (await readFile(file, "utf8")).split("\n");
  lines.pop();
  const rows = lines.map(parse);
  if (rows.at(-1) === undefined) rows.pop();
  if (rows.includes(undefined)) throw notRow(file);
  const [head, ...rest] = rows as Row[];
  if (head?.row !== "merge") throw noFirstRow(file);
  const log: MergeLog = { file, attempt: Number(NAME.exec(path.basename(file))?.[1]), target: head.target, backups: head.backups, ...(head.records && { records: head.records }), files: [], made: [], undo: [] };
  const stepOf = (rel: string) => {
    const step = log.files.find((f) => f.path === rel);
    if (!step) throw new Error(`${file} names ${rel} before its row`);
    return step;
  };
  let waiting: FileStep | undefined;
  // A streamed log's: whether a staged row was read, the answers read so far, and whether one ended the stream.
  let named = false;
  let answered = 0;
  let stopped = false;
  for (const row of rest) {
    if (log.ended) {
      if (row.row === "taken") log.taken = true;
      continue;
    }
    if (row.row === "file") {
      // Every file's row comes before the stream's marker (step 9's review, answers.md item 25).
      if (log.streamed) throw notRow(file);
      const last = log.files.at(-1);
      if (last?.after !== undefined) last.stage = "moved";
      log.files.push({ path: row.path, before: row.before, ...(row.missing === undefined ? {} : { missing: row.missing }), stage: "announced" });
      if (row.missing !== undefined && !log.made.includes(row.missing)) log.made.push(row.missing);
    } else if (row.row === "stream") {
      if (log.streamed || named) throw notRow(file);
      log.streamed = [];
    } else if (row.row === "staged") {
      if (log.streamed) {
        if (answered > 0 || log.streamed.includes(row.path)) throw notRow(file);
        log.streamed.push(row.path);
      }
      named = true;
      Object.assign(stepOf(row.path), { stage: "named", staged: row.staged });
    } else if (row.row === "answer") {
      // Only for the next staged name that has no answer yet.
      if (!log.streamed || stopped || log.streamed[answered] !== row.path) throw notRow(file);
      answered++;
      stopped = row.answer !== "made";
      Object.assign(stepOf(row.path), { answer: row.answer, ...(row.sha256 !== undefined && { sha256: row.sha256 }) });
    } else if (row.row === "after") {
      const step = stepOf(row.path);
      // No file of a streamed log, a delete's included, is read back before every staged name has its answer, each one
      // made: the finish begins only then (answers.md items 25, 50 and 54).
      if (log.streamed && (stopped || answered < log.streamed.length)) throw notRow(file);
      // The file whose "after" row came last is the only one an earlier row has not already marked (Codex's review).
      if (waiting !== undefined && waiting !== step) waiting.stage = "moved";
      waiting = step;
      Object.assign(step, { stage: "staged", after: row.after });
    }
    else if (row.row === "undo") log.undo.push(row.staged === undefined ? { path: row.path } : { path: row.path, staged: row.staged });
    else if (row.row === "left") (log.left ??= []).push(row.path);
    else if (row.row === "done" || row.row === "undone") {
      // A streamed log's done row comes only once every staged name has its made answer and every file, a delete's
      // included, its after row: the done row follows the finish, which reads every file back (PR #39 review, P1).
      if (row.row === "done" && log.streamed && (stopped || answered < log.streamed.length || log.files.some((f) => f.after === undefined))) throw notRow(file);
      const last = log.files.at(-1);
      if (row.row === "done" && last) last.stage = "moved";
      log.ended = row.row;
    }
  }
  return log;
}

const line = (row: Row) => `${JSON.stringify(row)}\n`;
const noFirstRow = (file: string) => new Error(`${file} has no first row naming the folder it writes into`);
const notRow = (file: string) => new Error(`${file} has a line that is not a merge log row`);

// The numbers of the logs in a writer's folder; none when the folder is not there.
async function attempts(folder: string): Promise<number[]> {
  const names = await readdir(folder).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [] as string[];
    throw err;
  });
  return names.flatMap((name) => {
    const m = NAME.exec(name);
    return m ? [Number(m[1])] : [];
  });
}

function parse(text: string): Row | undefined {
  try {
    const r = JSON.parse(text);
    const str = (v: unknown) => typeof v === "string";
    switch (r?.row) {
      case "merge":
        return str(r.target) && str(r.backups) && (r.records === undefined || (Array.isArray(r.records) && r.records.every(recordOf))) ? r : undefined;
      case "file":
        return str(r.path) && print(r.before) && (r.missing === undefined || str(r.missing)) ? r : undefined;
      case "stream":
        return Object.keys(r).length === 1 ? r : undefined;
      case "staged":
        return str(r.path) && str(r.staged) ? r : undefined;
      case "answer":
        if (!str(r.path)) return undefined;
        // A hash with every made answer, in the form the box's answer is checked for (boxWorkspace.ts, SHA256); none
        // with a taken one; with a failed one only when given.
        if (r.answer === "made") return str(r.sha256) && SHA256.test(r.sha256) ? r : undefined;
        if (r.answer === "taken") return r.sha256 === undefined ? r : undefined;
        return r.answer === "failed" && (r.sha256 === undefined || str(r.sha256)) ? r : undefined;
      case "after":
        return str(r.path) && print(r.after) ? r : undefined;
      case "undo":
        return str(r.path) && (r.staged === undefined || str(r.staged)) ? r : undefined;
      case "left":
        return str(r.path) ? r : undefined;
      case "done":
      case "undone":
      case "taken":
        return r;
    }
  } catch {}
  return undefined;
}

function recordOf(v: unknown): v is LogRecord {
  const r = (v as LogRecord | undefined)?.record;
  const str = (s: unknown) => typeof s === "string";
  return str((v as LogRecord).path) && str(r?.folder) && str(r?.place) && str(r?.id) && str(r?.path) && (r?.copy === undefined || str(r.copy));
}

function print(v: unknown): v is Fingerprint {
  const f = v as Fingerprint | undefined;
  if (f?.kind === "none" || f?.kind === "other") return true;
  return f?.kind === "file" && typeof f.sha256 === "string" && (f.exec === undefined || typeof f.exec === "boolean");
}
