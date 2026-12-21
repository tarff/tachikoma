// A writer's copy folder (release 12b plan, step 7; design, section 2, "Where a copy lives", "Taking the copy", "Disk
// and refusals" and "Leftovers"): `writers/<session>/<tN>/` in Tachikoma's data folder, apart from copy mode's
// `copies/<session>/`, so removing a copy-mode session's copy never removes a writer's. It holds `base/`, `work/` and
// the manifest, made by the snapshot as copy mode's copy is (untracked and ignored files in, `.git` and `.tachikoma`
// out, links inside kept and never followed, links leading out or nowhere left out), and the writer's record. The
// manifest keeps its holding name (snapshot.ts, PENDING) until the copy is kept (the plan's A19), so a copy a writer or
// its merge still uses is never listed. Step 7 takes the copy on the host; step 9 takes it through a running box, when
// the folder it copies from is one a box runs over.
import { realpathSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, readlink, rename, rmdir, statfs } from "node:fs/promises";
import path from "node:path";
import { withLock } from "../auth/lock.js";
import { privateDir, writePrivate } from "../auth/private.js";
import { takeBackOnce } from "../core/checkpoints.js";
import { dataDir } from "../core/datadir.js";
import { errorText } from "../core/types.js";
import { changedSince, copyWhy, diskWhy, mergeNotUndone, mergeUndone } from "../core/writerText.js";
import type { Workspace } from "../exec/workspace.js";
import { changes } from "./changes.js";
import { docker, type DockerRun } from "./docker.js";
import { alive, boxOver, sweepBoxes } from "./executor.js";
import { recoverMerge } from "./merge.js";
import { addRow, newestLog } from "./mergeLog.js";
import { inMergeLock } from "./mergeLock.js";
import { ignoresCase } from "./mounts.js";
import {
  boxEntries,
  boxIgnoresCase,
  type BoxSource,
  boxTree,
  copyLock,
  MANIFEST,
  type Manifest,
  PENDING,
  removeCopy,
  reserved,
  snapshot,
  unreadable,
} from "./snapshot.js";

// Who started the copy and where its changes go, written once as the copy is made and never changed: the writer's id
// and few words, its parent's id for a nested writer, the session's process (the plan's A23, so a later launch can
// tell the session has ended), and `to`, the folder it copied from, which its changes merge into. Release 12b plan, step
// 32 (answer 115): `project`, for a copy taken from copy mode's session copy, or from a nested writer's parent's that has
// one, the real project, where `tachi review` merges it once the session's copy is gone. A record without it (from
// before step 32, or when the session copy's manifest could not be read) has no such place.
export interface WriterRecord { id: string; description: string; parent?: string; pid: number; to: string; project?: string; copy?: string }
// Where a kept nested writer's copy applies, written into its own folder when it is kept (design, "Leftovers"): its
// parent's copy (that writer's folder) while that is kept, else the parent's own destination.
export interface Applies { copy: string; to: string }
export interface KeptCopy { folder: string; manifest: Manifest; record: WriterRecord; parent?: Applies }

const RECORD = "record.json";
const PARENT = "parent.json";

const writers = (session: string, data: string) => path.join(data, "writers", session);

// The lock two users of one writer folder take turns by, beside it as copy mode's is (snapshot.ts, copyLock).
export const writerLock = copyLock;

// Copies `source` into `writers/<session>/<id>/` and writes its record, or gives back why not, in W72's words (the
// `<why>`): the disk check (the plan's A15) adds up the sizes of the files the copy would hold, by the same rules the
// snapshot copies by, and twice that (base/ and work/) must fit in the free space of the disk the data folder is on.
// A copy that fails part way, or that the snapshot refuses, is removed whole. A stopped one too, and the stop is thrown
// on. A folder already there is never copied into nor removed. `box`: `source` is a folder a box runs over, and this is
// that box's workspace, through which alone it is read (release 12b plan, step 9): walked once, the walk's sizes giving
// the disk check, and its files taken out by the snapshot (snapshot.ts, fromBox). `free` (the free-space read),
// `copied`, `ignoresCase` and `remove` (the remover) are a test's, as the snapshot's are. `writer.copy`: the name of copy
// mode's session copy, the launch's id, which is not the conversation's (`session`) once a conversation is resumed;
// `session` when none is given.
export async function writerCopy(
  source: string,
  writer: { session: string; id: string; description: string; parent?: string; copy?: string },
  data = dataDir(),
  opts: {
    signal?: AbortSignal;
    box?: Workspace;
    free?: (folder: string) => Promise<number>;
    copied?: (path: string) => void | Promise<void>;
    ignoresCase?: (folder: string) => boolean;
    remove?: (folder: string) => Promise<void>;
  } = {},
): Promise<{ folder: string; manifest: Manifest; base: string; work: string; record: WriterRecord } | { refused: string }> {
  const folder = path.join(writers(writer.session, data), writer.id);
  let made = false;
  // The topmost folder this call made above the copy's, writers/ or writers/<session>/, if it made one (step 18's review).
  let above: string | undefined;
  try {
    const real = realpathSync.native(source);
    const box: BoxSource | undefined = opts.box && { ws: opts.box, tree: await boxTree(opts.box, opts.signal) };
    const folds = opts.ignoresCase?.(real) ?? (box ? await boxIgnoresCase(box.ws, box.tree) : ignoresCase(real));
    const needed = 2 * (box ? sizeIn(box, folds) : await sizeOf(real, folds, opts.signal));
    const free = await (opts.free ?? freeSpace)(data);
    if (needed > free) return { refused: diskWhy(needed, free) };
    above = await mkdir(path.dirname(folder), { recursive: true, mode: 0o700 });
    try {
      await mkdir(folder); // not recursive: never into one already there
    } catch (err) {
      // Another writer of the session, refused, removed the folders it made in between: made again, once, and this
      // call's own refusal or stop removes them as it would have (step 18's review, answer 42).
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      above = await mkdir(path.dirname(folder), { recursive: true, mode: 0o700 });
      await mkdir(folder);
    }
    made = true;
    privateDir(folder);
    const { description, parent } = writer;
    const record: WriterRecord = {
      id: writer.id,
      description,
      ...(parent === undefined ? {} : { parent }),
      pid: process.pid,
      to: real,
      ...(await projectOf(real, writer.copy ?? writer.session, writer.session, parent, data)),
    };
    writePrivate(path.join(folder, RECORD), `${JSON.stringify(record, null, 2)}\n`);
    const got = await snapshot(real, writer.session, data, { folder, signal: opts.signal, copied: opts.copied, ignoresCase: () => folds, box });
    return { folder, ...got, record };
  } catch (err) {
    // A removal that fails leaves the copy under its holding name, never listed, for a later launch to settle (step
    // 31); the reason or the stop is what is given back, not the removal's own error (step 7's review).
    if (made) await (opts.remove ?? removeCopy)(folder).catch(() => {});
    if (above !== undefined) await unmade(path.dirname(folder), above);
    if (opts.signal?.aborted) throw err;
    // One full stop of the copy's own words dropped, as W72 ends with its own (step 7's review).
    return { refused: copyWhy(errorText(err).replace(/\.$/, "")) };
  }
}

// The folders a refused or stopped copy made above its own, removed from `from` (writers/<session>/) up to `top`, the
// first that call made, so nothing is left behind (step 18's review). Each only while empty (rmdir removes nothing
// else), so one that holds another copy, or this copy where its removal failed, stays, with every folder above it.
// Never above writers/, the data folder among them, even when this call made it (answer 42).
async function unmade(from: string, top: string): Promise<void> {
  for (const dir of [from, path.dirname(from)]) {
    try {
      await rmdir(dir);
    } catch {
      return;
    }
    if (dir === top) return;
  }
}

// The real project a copy taken from `real` belongs to, when `real` is copy mode's session copy's work/ (release 12b plan,
// step 32; answer 115): the root its manifest names, under its holding name while the session runs, else its final one;
// for a nested writer, its parent's record's. None otherwise, or when that cannot be read. With it, `copy`, that session
// copy's name (`copy` here, the launch's id), so a resumed conversation's writer finds its copy (Codex's review, answer
// 130); a nested writer's from its parent's record too. `session` names the writers' folder.
export const sessionWork = (session: string, data: string) => path.join(data, "copies", session, "work");
async function projectOf(real: string, copy: string, session: string, parent: string | undefined, data: string): Promise<Pick<WriterRecord, "project" | "copy">> {
  if (parent !== undefined) {
    const record = await readJson<WriterRecord>(path.join(writers(session, data), parent, RECORD)).catch(() => undefined);
    return { ...(record?.project === undefined ? {} : { project: record.project }), ...(record?.copy === undefined ? {} : { copy: record.copy }) };
  }
  const work = sessionWork(copy, data);
  try {
    if (realpathSync.native(work) !== real) return {};
  } catch {
    return {};
  }
  for (const name of [PENDING, MANIFEST]) {
    const root = (await readJson<Manifest>(path.join(path.dirname(work), name)).catch(() => undefined))?.root;
    if (typeof root === "string") return { project: root, copy };
  }
  return {};
}

// The bytes of the files the snapshot would copy from `root`: `.git` and `.tachikoma` left out, no link followed (a
// link is made again, holding no bytes), and an entry listed as a link with no target read as lstat says, as the
// snapshot reads it (snapshot.ts, walk).
async function sizeOf(root: string, folds: boolean, signal?: AbortSignal): Promise<number> {
  let total = 0;
  const walk = async (dir: string): Promise<void> => {
    for (const d of await readdir(dir, { withFileTypes: true })) {
      signal?.throwIfAborted();
      if (reserved(d.name, folds)) continue;
      const p = path.join(dir, d.name);
      if (d.isSymbolicLink() && (await readlink(p).catch(() => undefined)) !== undefined) continue;
      const kind = d.isSymbolicLink() ? await lstat(p).catch(unreadable) : d;
      if (kind?.isDirectory()) await walk(p);
      else if (kind?.isFile()) total += (await lstat(p)).size;
    }
  };
  await walk(root);
  return total;
}

// The same, from a box's walk (release 12b plan, step 9): the sizes of the files the copy would take, by its rules.
function sizeIn(box: BoxSource, folds: boolean): number {
  return boxEntries(box.tree, box.ws.root, folds).reduce((n, { entry }) => n + (entry.kind === "file" ? entry.size : 0), 0);
}

// The free space of the disk `folder` is on, as an unprivileged user may use it.
async function freeSpace(folder: string): Promise<number> {
  const s = await statfs(folder);
  return s.bavail * s.bsize;
}

// Keeps a writer's copy: gives its manifest its final name (the plan's A19, as clilib.ts's dropOnExit does), from when
// `tachi review` may list it. A nested writer's folder first gets where it applies, from its parent's record, so a
// listed child always has it, whatever happens to its parent's folder later.
export async function keep(folder: string): Promise<void> {
  const record = await readJson<WriterRecord>(path.join(folder, RECORD));
  if (record.parent !== undefined) {
    const copy = path.join(path.dirname(folder), record.parent);
    const parent = await readJson<WriterRecord>(path.join(copy, RECORD));
    const applies: Applies = { copy, to: parent.to };
    writePrivate(path.join(folder, PARENT), `${JSON.stringify(applies, null, 2)}\n`);
  }
  await rename(path.join(folder, PENDING), path.join(folder, MANIFEST));
}

// The kept copies of a session, each with its record, and where it applies for a nested one: every writer folder whose
// manifest has its final name and whose record reads. The locks beside the folders are files, not folders.
export async function keptCopies(session: string, data = dataDir()): Promise<KeptCopy[]> {
  const kept: KeptCopy[] = [];
  for (const folder of await foldersOf(session, data)) {
    const manifest = await readJson<Manifest>(path.join(folder, MANIFEST)).catch(() => undefined);
    const record = await readJson<WriterRecord>(path.join(folder, RECORD)).catch(() => undefined);
    if (!manifest || !record) continue;
    const parent = await readJson<Applies>(path.join(folder, PARENT)).catch(() => undefined);
    kept.push({ folder, manifest, record, ...(parent ? { parent } : {}) });
  }
  return kept;
}

// A session's writer folders still under their holding name (no manifest with its final name), with their record when
// it reads: a copy in use, or one a crash or an unconfirmed box left (for the launch's settling, step 31).
export async function heldCopies(session: string, data = dataDir()): Promise<{ folder: string; record?: WriterRecord }[]> {
  const held: { folder: string; record?: WriterRecord }[] = [];
  for (const folder of await foldersOf(session, data)) {
    if (await lstat(path.join(folder, MANIFEST)).then(() => true, () => false)) continue;
    const record = await readJson<WriterRecord>(path.join(folder, RECORD)).catch(() => undefined);
    held.push({ folder, ...(record ? { record } : {}) });
  }
  return held;
}

// Removes a writer's folder whole, as copy mode's copy is removed: the manifest first, no link followed.
export const removeWriter = removeCopy;

// Release 12b plan, step 31 (choice 10; design, "Leftovers" and "After a crash"): what a launch does, before its sandbox
// is set up and before anything else writes to the project, with the writer copies of every session that has ended (A23:
// the process its record names is gone, whether or not it had a sandbox). If there are any, the sweep that clears boxes
// removes the leftover boxes and networks first, writers' among them. Then, under each copy's own lock, its parent's
// taken first (A24), parents before children: a newest log that is neither done nor undone is recovered (recoverMerge,
// which holds its target's lock and asks whether a box runs over the target); then its children's copies; then, its log
// not left for later, a copy still under its holding name is settled (settle): one whose newest log cannot be read, or
// whose undo failed (its log left for the next launch; answers.md items 50 and 51), is kept, never removed, or, with no
// manifest under its holding name, left as it is (release 12d plan, step 10b). Gives back
// what to say: W79 (with the files changed since, in the same line), W80, or the reader's own words for a newest log it
// cannot read. `say` is told W78 while another process holds a lock waited for. A copy a step cannot get through is left
// as it is, for a later launch.
export async function recoverWriters(o: { data?: string; run?: DockerRun; say?: (line: string) => void; signal?: AbortSignal } = {}): Promise<string[]> {
  const data = o.data ?? dataDir();
  const run = o.run ?? docker;
  const dead = (await everyCopy(data)).filter((c) => !alive(c.record.pid));
  if (!dead.length) return [];
  await sweepBoxes(run);
  const said: string[] = [];
  const lock = { data, ...(o.say && { say: o.say }), ...(o.signal && { signal: o.signal }) };
  const recover = async (c: Recorded) => {
    const got = await recoverMerge(c.folder, { ...lock, run });
    const { id } = c.record;
    if (got.kind === "undone") said.push(got.changed.length ? `${mergeUndone(id, got.target)} ${changedSince(got.changed)}` : mergeUndone(id, got.target));
    else if (got.kind === "notUndone") said.push(mergeNotUndone(id, got.target, got.notPut));
    else if (got.kind === "unread") said.push(got.error);
    // Just undone, or undone earlier by a launch that died before taking the records back (answer 112).
    if (got.kind === "undone" || got.kind === "none") await takeBackRecords(c.folder);
    // An undo that failed keeps the copy as an unreadable log does: its log is for the next launch (Codex review P1,
    // answers.md items 50 and 51).
    const unread = got.kind === "unread" || got.kind === "notUndone";
    return got.kind === "later" ? undefined : { done: got.kind === "done", unread };
  };
  await inTrees(dead, recover, (c, got) => settle(c.folder, c.record.id, { ...lock, ...got, run, boxes: true }));
  return said;
}

// Release 12b plan, step 31: at a session's end, once every writer this process started has ended (Tasks, finishing), its
// copies still under their holding name (a keep or removal that failed, a box not confirmed gone) are settled as a launch
// settles an ended session's (settle), each newest log telling whether its merge was done, or that it cannot be read
// (release 12d plan, step 10b). `boxes`: the sandbox is on, so each copy's work/ may be read only once Docker says no box
// runs over it; with it off there never was one. Gives back how many of this process's copies are kept, for W88. Another
// process's copies are left, for a later launch.
export async function endWriters(o: { data?: string; run?: DockerRun; boxes: boolean }): Promise<number> {
  const data = o.data ?? dataDir();
  const run = o.run ?? docker;
  const mine = (await everyCopy(data)).filter((c) => c.record.pid === process.pid);
  const done = (c: Recorded) => newestLog(c.folder).then((log) => ({ done: log?.ended === "done" }), () => ({ done: false, unread: true }));
  await inTrees(mine, done, (c, got) => settle(c.folder, c.record.id, { data, run, boxes: o.boxes, ...got }));
  let kept = 0;
  for (const c of mine) if (await there(path.join(c.folder, MANIFEST))) kept++;
  return kept;
}

type Recorded = { folder: string; record: WriterRecord };
// What settle is told of a copy's newest log: its merge was done, or the log cannot be read (release 12d plan, step 10b).
type Merged = { done: boolean; unread?: boolean };

// The records for Restore code of a merge undone (answers 110 to 112), as its log's first row names them, each taken back
// (a never row) unless the undo left its file alone (its "left" rows), as the live undo takes them back (writer.ts,
// recorded): a file put back as it was, or never begun. Then the log's "taken" row, so no later launch takes them back
// again; a launch that dies before it leaves the log as the next launch needs it to finish. Nothing for a log that did not
// end undone, that names no records (one written before its first row named them: the undo stands, no record is
// touched), or that has its "taken" row. A row that cannot be written leaves its record not known, which Restore code
// asks about. A record already taken back (its "taken" row failed, or a launch died before it) is not taken back again
// (takeBackOnce; answer 113).
// `tachi review` takes them back the same way after its own recovery (release 12b plan, step 32).
export async function takeBackRecords(folder: string): Promise<void> {
  const log = await newestLog(folder).catch(() => undefined);
  if (log?.ended !== "undone" || !log.records?.length || log.taken) return;
  for (const r of log.records) if (!log.left?.includes(r.path)) takeBackOnce(r.record);
  await addRow(log.file, { row: "taken" }).catch(() => {});
}

// Each copy's tree in turn: `first` under the copy's own lock, its parent's taken first (A24), then its children's trees,
// brothers and sisters by their ids, then, unless `first` gave back nothing, `then` under the same locks, given what
// `first` gave back. So a child's copy is settled before its parent's, whose record is still there as the child is kept
// (keep). A step that fails leaves the copy as it is. A copy whose parent is not among `copies` is a tree's top.
async function inTrees(
  copies: Recorded[],
  first: (c: Recorded) => Promise<Merged | undefined>,
  then: (c: Recorded, got: Merged) => Promise<void>,
): Promise<void> {
  const byId = (a: Recorded, b: Recorded) => a.record.id.localeCompare(b.record.id, undefined, { numeric: true });
  const session = (c: Recorded) => path.dirname(c.folder);
  const parentOf = (c: Recorded) => copies.find((p) => session(p) === session(c) && p.record.id === c.record.parent);
  const tree = async (c: Recorded, parent?: string): Promise<void> => {
    const locked = <T>(fn: () => Promise<T>) => {
      const own = () => withLock(writerLock(c.folder), fn);
      return parent === undefined ? own() : withLock(writerLock(parent), own);
    };
    const got = await locked(() => first(c)).catch(() => undefined);
    for (const child of copies.filter((k) => k !== c && parentOf(k) === c).sort(byId)) await tree(child, c.folder);
    if (got) await locked(() => then(c, got)).catch(() => {});
  };
  const tops = copies.filter((c) => c.record.parent === undefined || parentOf(c) === undefined);
  for (const c of tops.sort((a, b) => session(a).localeCompare(session(b)) || byId(a, b))) await tree(c);
}

// A writer's copy still under its holding name, its writer and its merge over, settled under its lock, which the caller
// holds (release 12b plan, step 31): removed when its merge was done (`done`) or it holds no changes, else kept and given
// its final name (keep). Its work/ is read only once no box can run over it: with `boxes`, step 17's question is asked of
// Docker for it (boxOver), inside its merge lock, and any answer but "none" leaves it unread under its holding name, for a
// later launch. A copy whose manifest is not there under its holding name (one cut short as it was taken, or half
// removed) holds nothing a writer did, and is removed; one whose manifest cannot be read is kept, as a copy whose changes
// cannot be read is (writer.ts). One already kept, or gone, is left. A keep or removal that fails leaves it held. One to
// be removed is left held while a copy of a writer it started (`id`, its own) is still held, as that child's keep reads
// its record (keep, parent.json); the launch after the child is settled removes it (answer 112, finding 3). One whose
// newest merge log cannot be read (`unread`) is never removed, whatever it holds and whether or not a child's copy is
// held: it is kept, or, its manifest not there under its holding name, left as it is, its log with it (release 12d plan,
// step 10b; Q9, A12).
async function settle(
  folder: string,
  id: string,
  o: { done: boolean; unread?: boolean; boxes: boolean; run: DockerRun; data: string; say?: (line: string) => void; signal?: AbortSignal },
): Promise<void> {
  if (!(await there(folder)) || (await there(path.join(folder, MANIFEST)))) return;
  const work = path.join(folder, "work");
  const lock = { data: o.data, ...(o.say && { say: o.say }), ...(o.signal && { signal: o.signal }) };
  await inMergeLock(
    work,
    async () => {
      if (o.boxes && (await boxOver(work, o.run)) !== "none") return;
      if (o.unread) {
        if (await there(path.join(folder, PENDING))) await keep(folder);
        return;
      }
      const manifest = o.done
        ? null
        : await readJson<Manifest>(path.join(folder, PENDING)).catch((err: NodeJS.ErrnoException) => (err.code === "ENOENT" ? null : undefined));
      const holds = manifest === undefined || (manifest !== null && (await changes(manifest, work).then((c) => c.changes.length > 0, () => true)));
      if (holds) await keep(folder);
      else if (!(await heldChild(folder, id))) await removeWriter(folder);
    },
    lock,
  );
}

const there = (p: string) => lstat(p).then(() => true, () => false);

// Whether the session holds a copy of a writer that the writer `id` started, still under its holding name.
export async function heldChild(folder: string, id: string): Promise<boolean> {
  const session = path.dirname(folder);
  for (const entry of await readdir(session, { withFileTypes: true })) {
    const child = path.join(session, entry.name);
    if (!entry.isDirectory() || child === folder) continue;
    const record = await readJson<WriterRecord>(path.join(child, RECORD)).catch(() => undefined);
    if (record?.parent === id && !(await there(path.join(child, MANIFEST)))) return true;
  }
  return false;
}

// Every writer folder of every session under writers/ whose record reads and names a process; one whose does not is left
// alone, as whether its session has ended cannot be told.
async function everyCopy(data: string): Promise<Recorded[]> {
  const sessions = await readdir(path.join(data, "writers"), { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  const found: Recorded[] = [];
  for (const s of sessions) {
    if (!s.isDirectory()) continue;
    for (const folder of await foldersOf(s.name, data)) {
      const record = await readJson<WriterRecord>(path.join(folder, RECORD)).catch(() => undefined);
      if (typeof record?.id === "string" && Number.isInteger(record.pid) && record.pid > 0) found.push({ folder, record });
    }
  }
  return found;
}

async function foldersOf(session: string, data: string): Promise<string[]> {
  const dir = writers(session, data);
  const entries = await readdir(dir, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  return entries.filter((d) => d.isDirectory()).map((d) => path.join(dir, d.name));
}

async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, "utf8")) as T;
}
