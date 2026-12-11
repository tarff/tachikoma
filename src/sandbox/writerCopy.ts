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
import { privateDir, writePrivate } from "../auth/private.js";
import { dataDir } from "../core/datadir.js";
import { errorText } from "../core/types.js";
import { copyWhy, diskWhy } from "../core/writerText.js";
import type { Workspace } from "../exec/workspace.js";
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
// tell the session has ended), and `to`, the folder it copied from, which its changes merge into.
export interface WriterRecord { id: string; description: string; parent?: string; pid: number; to: string }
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
// `copied`, `ignoresCase` and `remove` (the remover) are a test's, as the snapshot's are.
export async function writerCopy(
  source: string,
  writer: { session: string; id: string; description: string; parent?: string },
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
    const record: WriterRecord = { id: writer.id, description, ...(parent === undefined ? {} : { parent }), pid: process.pid, to: real };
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
