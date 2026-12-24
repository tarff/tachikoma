// A writer's copy folder (release 12b plan, step 7; design, section 2, "Where a copy lives", "Taking the copy", "Disk
// and refusals" and "Leftovers"): `writers/<session>/<tN>/` in Tachikoma's data folder, apart from copy mode's
// `copies/<session>/`, so removing a copy-mode session's copy never removes a writer's. It holds `base/`, `work/` and
// the manifest, made by the snapshot as copy mode's copy is (untracked and ignored files in, `.git` and `.tachikoma`
// out, links inside kept and never followed, links leading out or nowhere left out), and the writer's record. The
// manifest keeps its holding name (snapshot.ts, PENDING) until the copy is kept (the plan's A19), so a copy a writer or
// its merge still uses is never listed. Step 7 takes the copy on the host; step 9 takes it through a running box, when
// the folder it copies from is one a box runs over.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, readlink, rename, rmdir, statfs } from "node:fs/promises";
import path from "node:path";
import { LockHeld, withLock, withLockOnce } from "../auth/lock.js";
import { privateDir, writePrivate } from "../auth/private.js";
import { takeBackOnce } from "../core/checkpoints.js";
import { dataDir } from "../core/datadir.js";
import { lockFolder, makeAndTake } from "../core/loopLock.js";
import { findRecord } from "../core/loopRecord.js";
import { hasLoop } from "../core/sessions.js";
import { errorText } from "../core/types.js";
import { changedSince, copyWhy, diskWhy, mergeNotUndone, mergeUndone } from "../core/writerText.js";
import type { Workspace } from "../exec/workspace.js";
import { notValidJson } from "../jsonWords.js";
import type { OsLock } from "../memory/oslock.js";
import { changes } from "./changes.js";
import { docker, type DockerRun } from "./docker.js";
import { alive, boxOver, sweepBoxes } from "./executor.js";
import { recoverMerge } from "./merge.js";
import { addRow, newestLog } from "./mergeLog.js";
import { inMergeLock, mergeLockFile } from "./mergeLock.js";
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
  const root = await rootOf(path.dirname(work));
  if (root !== undefined) return { project: root, copy };
  return {};
}

// The project a session copy was made of, as its manifest names it; undefined when neither name of it can be read.
async function rootOf(copy: string): Promise<string | undefined> {
  for (const name of [PENDING, MANIFEST]) {
    const root = (await readJson<Manifest>(path.join(copy, name)).catch(() => undefined))?.root;
    if (typeof root === "string") return root;
  }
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
// what to say (`lines`): W79 (with the files changed since, in the same line), W80, or the reader's own words for a newest
// log it cannot read. `say` is told W78 while another process holds a lock waited for. A copy a step cannot get through is
// left as it is, for a later launch.
// Release 13a plan, step 16 (R4): a tree with a folder that touches a loop's copy (copiesOf) is repaired only under that
// loop's lock, tried once and before the tree's first writer lock, and let go after the tree; while another process
// holds it, or it cannot be tried, the tree is left whole and nothing is said. A log that names such a copy only once its
// writer's lock is held is left for later. No note is written in the lock.
// `owns`: this process holds the lock of the loop of this id, so that one is not tried, and its trees are repaired
// whatever process their records name: a round's process can outlive the loop's, and none of them may write once its
// loop's lock is another's. The answer (`loop`) then says whether the loop's copy is clear of half-done merges. It is
// clear only when every folder that touches the copy was looked at and left nothing to undo; whatever could not be read
// or done on the way to that is `unknown`, with the first such error, before anything known to be outstanding. The user's
// decisions on step 16's review (answers.md item 72): the writer and merge locks of its trees are tried once, and one that
// is held is such an error, as a crash's leftover may hold the number of a program that is no Tachikoma; a folder filed
// under the loop's id with no record at all counts for nothing when it has no log or its newest one ended, as a removal
// cut short leaves it (the record is there before a merge begins); and one so filed whose log cannot be read is such an
// error whatever its record names.
// `cleanUp`, with `owns`: the clean-up of old loops asks (loopExpiry.ts; part 2b, piece 37), which never waits for a lock and
// says nothing. So only merges into that loop's copy are repaired: another session's folders, and a merge of the loop's own
// into any other folder, the project above all, are left for the launch's own repair, which says what it did; and so is a
// copy one of them was going into.
export async function recoverWriters(
  o: { data?: string; run?: DockerRun; say?: (line: string) => void; signal?: AbortSignal; owns?: string; cleanUp?: boolean } = {},
): Promise<Repaired> {
  const data = o.data ?? dataDir();
  const run = o.run ?? docker;
  const { owns } = o;
  const said: string[] = [];
  let first: { error: string; held?: true } | undefined;
  const failed = (err: unknown) => void (first ??= { error: errorText(err), ...(err instanceof LockHeld && { held: true }) });
  // The folders that touch the owned copy and are not known to leave nothing to undo.
  const open = new Set<string>();
  // The folders of the trees that touch it: whose locks are tried once.
  const mine = new Set<Recorded>();
  const filed = (folder: string) => path.basename(path.dirname(folder)) === owns;
  const answer = (): Repaired => ({
    lines: said,
    ...(owns !== undefined && { loop: first ? { kind: "unknown", ...first } : { kind: open.size ? "outstanding" : "clear" } }),
  });
  let copies: Recorded[];
  try {
    const missed = async (session: string, err: unknown, folder?: string) => {
      if (session !== owns) {
        if (folder !== undefined && (await mergingInto(folder, data)) === owns) failed(err);
        return;
      }
      const gone = folder !== undefined && (err as NodeJS.ErrnoException).code === "ENOENT";
      if (!gone || (await newestLog(folder).then((log) => log !== undefined && !log.ended, () => true))) failed(err);
    };
    const all = await everyCopy(data, owns === undefined ? undefined : missed);
    if (owns !== undefined) for (const c of all) {
      if ((await copiesOf(c, data)).has(owns)) mine.add(c), open.add(c.folder);
      if (filed(c.folder)) await newestLog(c.folder).catch(failed);
    }
    // The rest of each such folder's tree with it.
    for (let size = -1; size !== mine.size; ) {
      size = mine.size;
      for (const c of all) if ([...mine].some((m) => isParent(m, c) || isParent(c, m))) mine.add(c);
    }
    copies = all.filter((c) => mine.has(c) || (!o.cleanUp && !alive(c.record.pid)));
    if (!copies.length) return answer();
    await sweepBoxes(run);
  } catch (err) {
    if (owns === undefined) throw err;
    failed(err);
    return answer();
  }
  const lock = { data, ...(o.say && { say: o.say }), ...(o.signal && { signal: o.signal }) };
  // The loops' locks this process took for the tree at hand, by the loop's id.
  const held = new Map<string, OsLock>();
  const around = async (tree: Recorded[], repair: () => Promise<void>) => {
    try {
      for (const c of tree) {
        for (const name of await copiesOf(c, data)) {
          const folder = name === owns || held.has(name) ? undefined : await loopLock(name, data);
          if (folder === undefined) continue;
          const got = makeAndTake(folder);
          if (got === "busy") return;
          held.set(name, got);
        }
      }
      await repair();
    } catch (err) {
      if (tree.some((c) => open.has(c.folder))) failed(err);
    } finally {
      for (const got of held.values()) got.release();
      held.clear();
    }
  };
  // recoverMerge, with the merge lock tried once: a try of its own first, then a wait for one taken since is ended.
  const recoverOnce = async (c: Recorded) => {
    if (o.cleanUp) return recoverMerge(c.folder, { ...lock, run, once: true }); // one try in all
    const log = await newestLog(c.folder).catch(() => undefined);
    if (!log || log.ended) return recoverMerge(c.folder, { ...lock, run });
    await inMergeLock(log.target, async () => {}, { ...lock, once: true });
    const waits = new AbortController();
    const signal = o.signal ? AbortSignal.any([o.signal, waits.signal]) : waits.signal;
    return recoverMerge(c.folder, { data, run, signal, say: () => waits.abort(new LockHeld(mergeLockFile(log.target, data))) });
  };
  const recover = async (c: Recorded) => {
    for (const name of await copiesOf(c, data)) {
      if (name === owns) mine.add(c), open.add(c.folder); // a log first readable, or first there, only now
      else if (!held.has(name) && (await loopLock(name, data)) !== undefined) return undefined;
    }
    const into = o.cleanUp ? await cutInto(c.folder) : undefined;
    if (into !== undefined && copyAt(into, data) !== owns) return undefined;
    const got = await (mine.has(c) ? recoverOnce(c) : recoverMerge(c.folder, { ...lock, run }));
    const { id } = c.record;
    if (got.kind === "undone") said.push(got.changed.length ? `${mergeUndone(id, got.target)} ${changedSince(got.changed)}` : mergeUndone(id, got.target));
    else if (got.kind === "notUndone") said.push(mergeNotUndone(id, got.target, got.notPut));
    else if (got.kind === "unread") said.push(got.error);
    // Just undone, or undone earlier by a launch that died before taking the records back (answer 112).
    if (got.kind === "undone" || got.kind === "none") await takeBackRecords(c.folder);
    // An undo that failed keeps the copy as an unreadable log does: its log is for the next launch (Codex review P1,
    // answers.md items 50 and 51).
    const unread = got.kind === "unread" || got.kind === "notUndone";
    if (got.kind === "unread" && (open.has(c.folder) || filed(c.folder))) failed(got.error);
    if (got.kind === "none" || got.kind === "done" || got.kind === "undone") open.delete(c.folder);
    return got.kind === "later" ? undefined : { done: got.kind === "done", unread };
  };
  const settled = async (c: Recorded, got: Merged) => {
    // With half a merge in it, as one the clean-up leaves, a copy must not be offered for review: left for later too.
    if (o.cleanUp) for (const k of copies) if ((await cutInto(k.folder)) === realPath(path.join(c.folder, "work"))) return;
    await settle(c.folder, c.record.id, { ...lock, ...got, run, boxes: true, once: mine.has(c) });
  };
  await inTrees(copies, recover, settled, {
    around,
    once: (c) => mine.has(c),
    failed: (c, err) => {
      if (open.has(c.folder) || err instanceof LockHeld) failed(err);
    },
  });
  return answer();
}

// What recoverWriters gives back: the lines to say, and, to the holder of a loop's lock, whether that loop's copy is clear.
// `held`: the error is a lock that was held, and its text the lock's file.
export interface Repaired { lines: string[]; loop?: { kind: "clear" | "outstanding" } | { kind: "unknown"; error: string; held?: true } }

// The names of the session copies a writer's folder touches (release 13a plan, R4): the one its record names, the one its
// changes merge into, and the one a merge begun and not ended was writing to.
async function copiesOf(c: Recorded, data: string): Promise<Set<string>> {
  const { copy, to } = c.record;
  const names = [copy, typeof to === "string" ? copyAt(to, data) : undefined, await mergingInto(c.folder, data)];
  return new Set(names.filter((name) => typeof name === "string"));
}

// The name of the session copy that a writer folder's newest log was merging into, when that merge has not ended; none for
// a log that cannot be read, which names no folder.
async function mergingInto(folder: string, data: string): Promise<string | undefined> {
  const into = await cutInto(folder);
  return into === undefined ? undefined : copyAt(into, data);
}

// The folder that merge was writing to, by its real path.
async function cutInto(folder: string): Promise<string | undefined> {
  const log = await newestLog(folder).catch(() => undefined);
  return log && !log.ended ? realPath(log.target) : undefined;
}

function realPath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

// The name of the session copy whose work/ this folder, given by its real path, is, or is in; undefined for any other
// folder. The two are compared as text, the system asked nothing about the folder: it may be on a drive that does not
// answer, where asking stops the launch, nothing said (step 16's review). So a record's `to`, a real path as it was
// written, is compared as it is, and only the folder an unfinished log names, which its repair opens anyway, is looked up.
function copyAt(folder: string, data: string): string | undefined {
  const rel = path.relative(realPath(path.join(data, "copies")), folder);
  const [name, work] = rel.split(path.sep);
  return !path.isAbsolute(rel) && name !== ".." && work === "work" ? name : undefined;
}

// The folder of the lock of the loop a session copy belongs to, told as `tachi review` tells it (copies.ts, takeLoop): the
// loop's record in the project the copy's manifest names, or in any when that cannot be read. None for a copy of no loop.
// The project's folder of loops is named from the manifest's root as it stands, a real path (snapshot.ts), as projectFile
// (datadir.ts) names it: that one asks the system about the project, whose drive may not answer.
async function loopLock(name: string, data: string): Promise<string | undefined> {
  const root = await rootOf(path.join(data, "copies", name));
  if (root === undefined) {
    const loops = findRecord(name, data);
    return loops && lockFolder(loops, name);
  }
  const project = createHash("sha256").update(root).digest("hex");
  return hasLoop(path.join(data, "sessions", project), name) ? lockFolder(path.join(data, "loops", project), name) : undefined;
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
// `around` runs each whole tree, told its copies, and may leave it; `once` says whether a copy's locks are tried once
// rather than waited for; `failed` is told of a `first` that failed, and of a lock so tried that was held.
async function inTrees(
  copies: Recorded[],
  first: (c: Recorded) => Promise<Merged | undefined>,
  then: (c: Recorded, got: Merged) => Promise<void>,
  o: { around?: (tree: Recorded[], run: () => Promise<void>) => Promise<void>; once?: (c: Recorded) => boolean; failed?: (c: Recorded, err: unknown) => void } = {},
): Promise<void> {
  const byId = (a: Recorded, b: Recorded) => a.record.id.localeCompare(b.record.id, undefined, { numeric: true });
  const session = (c: Recorded) => path.dirname(c.folder);
  const parentOf = (c: Recorded) => copies.find((p) => isParent(p, c));
  const childrenOf = (c: Recorded) => copies.filter((k) => k !== c && parentOf(k) === c).sort(byId);
  const whole = (c: Recorded): Recorded[] => [c, ...childrenOf(c).flatMap(whole)];
  const tree = async (c: Recorded, parent?: string): Promise<void> => {
    const locked = <T>(fn: () => Promise<T>) => {
      const take = <R>(folder: string, run: () => Promise<R>) => (o.once?.(c) ? withLockOnce : withLock)(writerLock(folder), run);
      const own = () => take(c.folder, fn);
      return parent === undefined ? own() : take(parent, own);
    };
    const got = await locked(() => first(c)).catch((err: unknown) => void o.failed?.(c, err));
    for (const child of childrenOf(c)) await tree(child, c.folder);
    if (got) await locked(() => then(c, got)).catch((err: unknown) => void (err instanceof LockHeld && o.failed?.(c, err)));
  };
  const tops = copies.filter((c) => c.record.parent === undefined || parentOf(c) === undefined);
  for (const c of tops.sort((a, b) => session(a).localeCompare(session(b)) || byId(a, b))) await (o.around ? o.around(whole(c), () => tree(c)) : tree(c));
}

const isParent = (p: Recorded, c: Recorded) => path.dirname(p.folder) === path.dirname(c.folder) && p.record.id === c.record.parent;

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
  o: { done: boolean; unread?: boolean; boxes: boolean; run: DockerRun; data: string; say?: (line: string) => void; signal?: AbortSignal; once?: boolean },
): Promise<void> {
  if (!(await there(folder)) || (await there(path.join(folder, MANIFEST)))) return;
  const work = path.join(folder, "work");
  const lock = { data: o.data, ...(o.say && { say: o.say }), ...(o.signal && { signal: o.signal }), ...(o.once && { once: true }) };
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
// alone, as whether its session has ended cannot be told. `missed`, when given, is told of each of those with why, and of a
// session's folder that is none or cannot be listed, or that holds a link, never followed, and the rest are read; without
// it a listing that fails is thrown.
async function everyCopy(data: string, missed?: (session: string, err: unknown, folder?: string) => Promise<void>): Promise<Recorded[]> {
  const sessions = await readdir(path.join(data, "writers"), { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  const found: Recorded[] = [];
  for (const s of sessions) {
    if (!s.isDirectory()) {
      const dir = writers(s.name, data);
      await missed?.(s.name, await readdir(dir).then(() => dir, (err: unknown) => err));
      continue;
    }
    let folders: string[];
    const links: string[] = [];
    try {
      folders = await foldersOf(s.name, data, links);
    } catch (err) {
      if (!missed) throw err;
      await missed(s.name, err);
      continue;
    }
    for (const link of links) await missed?.(s.name, link);
    for (const folder of folders) {
      const file = path.join(folder, RECORD);
      let why: unknown = file;
      const record = await readFile(file, "utf8").then(
        (text) => {
          try {
            return JSON.parse(text) as WriterRecord;
          } catch {
            why = notValidJson(file, text); // the parser's own words would quote the file
          }
        },
        (err: unknown) => void (why = err),
      );
      if (typeof record?.id === "string" && Number.isInteger(record.pid) && record.pid > 0) found.push({ folder, record });
      else await missed?.(s.name, why, folder);
    }
  }
  return found;
}

// The writer folders of a session; `links` is given the links beside them, which are none.
async function foldersOf(session: string, data: string, links: string[] = []): Promise<string[]> {
  const dir = writers(session, data);
  const entries = await readdir(dir, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  links.push(...entries.filter((d) => d.isSymbolicLink()).map((d) => path.join(dir, d.name)));
  return entries.filter((d) => d.isDirectory()).map((d) => path.join(dir, d.name));
}

async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, "utf8")) as T;
}
