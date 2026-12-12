// Copy mode's snapshot (release 7 plan, Task 17; main design, "Applying a copy-then-review session" and "Links"; choices
// 23 and 24). The project is copied exactly as it is, untracked and ignored files included, into `base/`, which is kept
// as it was, and `work/`, which the box gets as /work, both in a private folder of Tachikoma's data folder. Every `.git`
// and `.tachikoma`, folder or file, at any depth, is left out: the box makes its own repository, and neither is ever
// applied back. No link is followed: one leading inside the project is made again in each copy, pointing at the same
// place there; any other is left out, with its why.
import { createHash } from "node:crypto";
import { type BigIntStats, constants, createReadStream, existsSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { chmod, copyFile as copyBytes, type FileHandle, lstat, mkdir, open, readdir, readlink, rmdir, stat, symlink, unlink } from "node:fs/promises";
import path from "node:path";
import { privateDir, writePrivate } from "../auth/private.js";
import { dataDir } from "../core/datadir.js";
import type { TreeEntry, Workspace } from "../exec/workspace.js";
import { fold } from "../safety/protected.js";
import { leaves } from "../tools/files.js";
import { ignoresCase } from "./mounts.js";

// Each path is the project's own, its parts joined by `/` on every system. A link's `target` is the one stored in the
// project, as written there, to show; `inCopy` is the one work/ holds, read back after it was made, which the changes
// compare work/ against (Task 18), so a rewritten target never shows as a change (main design, "Links"). For a link kept
// as written the two are the same. A file's `size` and `mtimeMs` are work/'s copy's, read just after it was made: the
// changes compare a git-ignored file by them instead of its hash (choice 112). `pid` is the session's process, so `tachi
// review` can tell whether the session that runs the copy's box has ended (Task 21). `ignoresCase`: the project's folder
// ignores letter case (mounts.ts, ignoresCase), read as the copy is made, so the copy, the changes, apply and the
// review's protected files ignore it on any system.
export interface Manifest { session: string; pid: number; root: string; at: string; entries: Record<string, ManifestEntry>; leftOut: { path: string; why: string }[]; ignoresCase?: boolean }
export type ManifestEntry =
  | { type: "file"; sha256: string; exec: boolean; size: number; mtimeMs: number }
  | { type: "folder" }
  | { type: "link"; target: string; inCopy: string };
// How many files the copy holds, for the removing line (Review.tsx, removing).
export const fileCount = (manifest: Manifest) => Object.values(manifest.entries).filter((e) => e.type === "file").length;

export class SnapshotRefused extends Error {}

const windows = process.platform === "win32";

// Compared as protected.ts reads a name (letter case folded on Windows and macOS, and where the manifest says the folder
// ignores it; Windows' trailing dots and spaces dropped), so another spelling of `.git` that reaches it is left out too
// (choice 104's measurement), as Task 19 refuses it.
const RESERVED = [".git", ".tachikoma"];
export const reserved = (name: string, ignoresCase = false) => RESERVED.includes(fold(name, process.platform, ignoresCase));

const LEADS_OUTSIDE = "a link that leads outside the project";
const LEADS_NOWHERE = "a link that leads nowhere";
export const NOT_COPIED = "not a file, folder or link";

// A copy's manifest, and the name it has until the launch keeps the copy, once its box runs (clilib.ts, dropOnExit): a
// copy still launching has no manifest.json, so `tachi review` never takes it (copies.ts; Task 21's spec review).
export const MANIFEST = "manifest.json";
export const PENDING = "manifest.pending.json";

// Copies `root` into `<data>/copies/<session>/`, and writes PENDING, its manifest, last. `copied` is a test's, called after
// each file is copied and before it is hashed again. `signal` is checked at each entry, so a Ctrl-C during a long copy
// stops it with the signal's error, leaving what was made for the launch to remove (clilib.ts, dropOnExit).
// `ignoresCase` is the letter-case check, which tests replace. `folder` puts the copy there instead of
// `copies/<session>/`, made private the same way: a writer's copy, `writers/<session>/<tN>/` (release 12b plan, step 7;
// writerCopy.ts). `box`: `root` is a folder a box runs over, read only through that box's workspace, from its walk
// (release 12b plan, step 9; fromBox below).
export async function snapshot(
  root: string,
  session: string,
  data = dataDir(),
  opts: { copied?: (path: string) => void | Promise<void>; signal?: AbortSignal; ignoresCase?: (folder: string) => boolean; folder?: string; box?: BoxSource } = {},
): Promise<{ manifest: Manifest; base: string; work: string }> {
  const real = realpathSync.native(root);
  const copies = opts.folder ?? path.join(data, "copies", session);
  privateDir(copies); // first, so on Windows base/ and work/ take its owner-only permission as they are made
  const base = path.join(copies, "base");
  const work = path.join(copies, "work");
  // Not recursive: a copy is never made into one already there.
  await mkdir(base);
  await mkdir(work);
  // No prototype, so a file named `__proto__` is an entry like any other, not the object's prototype.
  const manifest: Manifest = { session, pid: process.pid, root: real, at: new Date().toISOString(), entries: Object.create(null), leftOut: [] };
  manifest.ignoresCase = opts.ignoresCase?.(root) ?? (opts.box ? await boxIgnoresCase(opts.box.ws, opts.box.tree) : ignoresCase(root));
  const links: string[] = [];

  const walk = async (rel: string): Promise<void> => {
    const from = path.join(real, ...rel.split("/"));
    for (const d of await readdir(from, { withFileTypes: true })) {
      opts.signal?.throwIfAborted();
      if (reserved(d.name, manifest.ignoresCase)) continue;
      const r = rel ? `${rel}/${d.name}` : d.name;
      const src = path.join(from, d.name);
      const to = (copy: string) => path.join(copy, ...r.split("/"));
      // Windows lists every reparse point as a link, including ones that are not, such as a cloud file; only one with a
      // target is a link, and lstat says what the others are.
      const target = d.isSymbolicLink() ? await readlink(src).catch(() => undefined) : undefined;
      if (target !== undefined) {
        const why = await remake(src, from, target, (place, folder) => Promise.all([base, work].map((copy) => linkIn(copy, to(copy), target, place, folder))));
        if (why) manifest.leftOut.push({ path: r, why });
        else {
          manifest.entries[r] = { type: "link", target, inCopy: await readlink(to(work)) };
          links.push(r);
        }
        continue;
      }
      const kind = d.isSymbolicLink() ? await lstat(src).catch(unreadable) : d;
      if (kind?.isDirectory()) {
        await mkdir(to(base));
        await mkdir(to(work));
        manifest.entries[r] = { type: "folder" };
        await walk(r);
      } else if (kind?.isFile()) manifest.entries[r] = await copyFile(src, r, [to(base), to(work)], opts.copied);
      else manifest.leftOut.push({ path: r, why: NOT_COPIED });
    }
  };

  // Where a link stored as `target` really leads, after every link on the way. Inside the project, `make` is given that
  // place, relative to the project, and whether it is a folder; otherwise the why it is left out. A relative target is
  // also read as text, its `..` steps taken from the link's folder: one that climbs above the project that way is left
  // out, even when its real place is inside (through a link outside that leads back in), as the same text in the copy
  // would climb out of the copy. One that climbs back in by the project folder's own name (`../proj/src`) reads as
  // inside and is kept as written, so in the copy it leads nowhere.
  const remake = async (src: string, from: string, target: string, make: (place: string, folder: boolean) => Promise<unknown>) => {
    let place: string;
    try {
      place = realpathSync.native(src);
    } catch {
      return LEADS_NOWHERE;
    }
    if (leaves(path.relative(real, place))) return LEADS_OUTSIDE;
    if (!path.isAbsolute(target) && leaves(path.relative(real, path.resolve(from, target)))) return LEADS_OUTSIDE;
    await make(path.relative(real, place), (await stat(src)).isDirectory());
    return undefined;
  };

  // Release 12b plan, step 9: the same, for a folder a box runs over, read only through that box's workspace (design,
  // "No host access to a running box's folder"): the walk's entries, sorted as walk sorts them; folders and links made
  // here, in the copy, which no box runs over. Where a link leads is worked out from the walk (placeIn), which gives a
  // link's target only as written, and judged as remake judges it. Release 12b plan, step 25b: the files are then taken
  // out together (settle), and the manifest's rows are added only once every file is settled, in one pass in the walk's
  // order, so the manifest's keys come out in the order adding them entry by entry gives.
  const fromBox = async ({ ws, tree }: BoxSource): Promise<void> => {
    const p = flavour(ws.root);
    const placeOf = placeIn(tree, ws.root, manifest.ignoresCase === true);
    const rows: { rel: string; entry?: ManifestEntry; why?: string }[] = [];
    const files: BoxFile[] = [];
    for (const { rel: r, entry: e } of boxEntries(tree, ws.root, manifest.ignoresCase === true)) {
      opts.signal?.throwIfAborted();
      const to = (copy: string) => path.join(copy, ...r.split("/"));
      if (e.kind === "link") {
        const led = placeOf(e);
        const climbs = !p.isAbsolute(e.target) && leavesIn(p, p.relative(ws.root, p.resolve(p.dirname(e.path), e.target)));
        if (led === "nowhere" || led === "outside" || leavesIn(p, p.relative(ws.root, led.at)) || climbs) {
          rows.push({ rel: r, why: led === "nowhere" ? LEADS_NOWHERE : LEADS_OUTSIDE });
          continue;
        }
        const place = p.relative(ws.root, led.at).split(p.sep).join(path.sep);
        await Promise.all([base, work].map((copy) => linkIn(copy, to(copy), e.target, place, led.folder)));
        rows.push({ rel: r, entry: { type: "link", target: e.target, inCopy: await readlink(to(work)) } });
        links.push(r);
      } else if (e.kind === "folder") {
        await mkdir(to(base));
        await mkdir(to(work));
        rows.push({ rel: r, entry: { type: "folder" } });
      } else if (e.kind === "file") {
        rows.push({ rel: r });
        files.push({ abs: e.path, rel: r, to: { base: to(base), work: to(work) } });
      } else rows.push({ rel: r, why: NOT_COPIED });
    }
    const settled = await settle(ws, files, opts);
    for (const { rel, entry, why } of rows) {
      if (why !== undefined) manifest.leftOut.push({ path: rel, why });
      else manifest.entries[rel] = entry ?? settled.get(rel)!;
    }
  };

  if (opts.box) await fromBox(opts.box);
  else await walk("");
  // Every link in work/ is one made above: the rest are files and folders made new. Each must still resolve inside
  // work/, or the box could reach the real folder through it (main design, "Links"). One that leads nowhere leads
  // nowhere outside either.
  const realWork = realpathSync.native(work);
  for (const r of links) {
    let place: string;
    try {
      place = realpathSync.native(path.join(work, ...r.split("/")));
    } catch {
      continue;
    }
    if (leaves(path.relative(realWork, place))) throw new SnapshotRefused(`The copy was refused: the link ${r} in it leads outside the copy.`);
  }
  // The last stop check, so a copy stopped at any moment before is never kept (release 12b plan, step 25b).
  opts.signal?.throwIfAborted();
  writePrivate(path.join(copies, PENDING), `${JSON.stringify(manifest, null, 2)}\n`);
  return { manifest, base, work };
}

// Makes the link at `at` in `copy`, to `place` (relative to the project) there. A relative target is kept as written,
// which leads to the same place in the copy. An absolute one is rewritten: on Windows a folder's becomes a junction to
// the copy's absolute path, as a junction must be absolute and needs no special rights; any other is written relative,
// so it also holds in the box, where the copy is /work.
async function linkIn(copy: string, at: string, target: string, place: string, folder: boolean): Promise<void> {
  const type = folder ? "dir" : "file"; // Windows needs the kind; other systems ignore it
  if (!path.isAbsolute(target)) return symlink(target, at, type);
  const there = path.join(copy, place);
  if (windows && folder) return symlink(there, at, "junction");
  return symlink(path.relative(path.dirname(at), there) || ".", at, type);
}

// Copies a file into each of `to` and gives its entry. The project is read once, into every copy and the hash at once,
// then read again: a file that changed meanwhile, or is gone, is copied and hashed again, and if it changes again the
// snapshot is refused (main design, "Files that change during copying").
async function copyFile(src: string, rel: string, to: string[], copied?: (path: string) => void | Promise<void>): Promise<ManifestEntry> {
  for (let tries = 1; ; tries++) {
    const st = await lstat(src, { bigint: true }).catch(gone);
    const sha256 = st?.isFile() ? await copyOnce(src, st, to, tries === 1 ? "wx" : "w") : undefined;
    // work/'s copy, the last of `to`, as it was just made.
    const copy = sha256 === undefined ? undefined : await lstat(to.at(-1)!);
    await copied?.(rel);
    if (st && sha256 !== undefined && copy && sha256 === (await hashFile(src).catch(gone))) {
      // The owner's executable bit, as git reads it (git's read-cache.c, ce_permissions). Windows has none.
      return { type: "file", sha256, exec: !windows && (st.mode & 0o100n) !== 0n, size: copy.size, mtimeMs: copy.mtimeMs };
    }
    if (tries === 2) throw new SnapshotRefused(stillWords(rel));
  }
}

const stillWords = (rel: string) => `The project would not hold still while it was copied (${rel} kept changing); try again when nothing is writing to it.`;

// Release 12b plan, step 9: what the walk of a folder a box runs over gave (workspace.ts, tree), and that box's
// workspace, for a copy taken through it (snapshot, fromBox).
export interface BoxSource { ws: Workspace; tree: TreeEntry[] }

// The path rules of the folder's own system: the box's, Linux's, where its root is a Linux path (/work); else this
// system's, as a test's stand-in for the box runs on the host.
const flavour = (root: string) => (path.posix.isAbsolute(root) ? path.posix : path.win32);
const leavesIn = (p: path.PlatformPath, rel: string) => rel === ".." || rel.startsWith(`..${p.sep}`) || p.isAbsolute(rel);

// The box's walk of its folder (workspace.ts, tree). An entry that goes between the walk's listing and its read fails
// the walk with the system's error (step 8's review): the folder is walked once more, as copyFile takes a file once
// more, and a second such failure refuses the copy in copyFile's words, naming the entry the system's error names.
export async function boxTree(ws: Workspace, signal?: AbortSignal): Promise<TreeEntry[]> {
  for (let tries = 1; ; tries++) {
    try {
      return await ws.tree(signal);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      if (tries === 1) continue;
      const p = flavour(ws.root);
      // The system's words end with the call and the path it was given: "..., lstat '/work/a'".
      const named = /, \w+ '(.*)'$/s.exec((err as Error).message)?.[1];
      const rel = named === undefined ? "" : p.relative(ws.root, named);
      if (rel === "" || leavesIn(p, rel)) throw err;
      throw new SnapshotRefused(stillWords(rel.split(p.sep).join("/")));
    }
  }
}

// The walk's entries the copy takes, each with its path in the folder, its parts joined by `/`: every `.git` and
// `.tachikoma` left out with all under it, as walk never enters one.
export function boxEntries(tree: TreeEntry[], root: string, folds: boolean): { rel: string; entry: TreeEntry }[] {
  const p = flavour(root);
  return tree
    .map((entry) => ({ rel: p.relative(root, entry.path).split(p.sep).join("/"), entry }))
    .filter(({ rel }) => !rel.split("/").some((name) => reserved(name, folds)));
}

// Whether a folder a box runs over ignores letter case, as mounts.ts's ignoresCase tells it on the host, but through the
// box's workspace: a name in it, spelled with its letters' case swapped, reaches that same entry. The name is one of the
// folder's own, one that is not a file first, so the look reads no file's bytes where it can; else any under it. A
// folder that lists both spellings holds two entries. No name with letters (an empty folder, or digits only): true,
// as the folders above, which mounts.ts would ask next, are not the box's to see; so more spellings of `.git` and
// `.tachikoma` are set aside, not fewer (step 9's review).
export async function boxIgnoresCase(ws: Workspace, tree: TreeEntry[]): Promise<boolean> {
  const p = flavour(ws.root);
  const named = tree.filter((e) => /[a-z]/i.test(p.basename(e.path)));
  const own = named.filter((e) => p.dirname(e.path) === ws.root);
  const e = own.find((n) => n.kind !== "file") ?? own[0] ?? named[0];
  if (e === undefined) return true;
  const name = p.basename(e.path);
  const swapped = p.join(p.dirname(e.path), name.replace(/[a-z]/gi, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())));
  if (tree.some((t) => t.path === swapped)) return false;
  const seen = await ws.look(swapped);
  if (seen.kind === "file") return p.basename(seen.real) === name;
  return seen.kind !== "absent" && seen.at === e.path;
}

// Where a link leads, from the walk alone: the place reached and whether it is a folder; "nowhere" or "outside".
type Led = { at: string; folder: boolean } | "nowhere" | "outside";

// Where each link the walk gave really leads, worked out from the walk alone, as the system's realpath works it out for
// remake on the host: the target's parts in turn, from the link's folder or the target's root; a link on the way
// replaced by the place it leads to, worked out once; `..` taken from what has been reached. "nowhere": a part is not
// there, a file has more after it, or a link needs itself to be worked out. "outside": a part is outside the folder (the
// folders it is in aside), which the walk does not see. Letter case is ignored where the folder ignores it. A known
// difference, kept (step 9's review): a link leading outside to nothing is "outside" here, where remake, which can look
// there, says it leads nowhere; both leave it out.
function placeIn(tree: TreeEntry[], root: string, folds: boolean): (link: TreeEntry & { kind: "link" }) => Led {
  const p = flavour(root);
  const key = (at: string) => (folds ? at.toLowerCase() : at);
  const entries = new Map(tree.map((e) => [key(e.path), e]));
  const known = new Map<string, Led>();
  const working = new Set<string>();
  // The root, or a folder it is in.
  const holdsRoot = (at: string) => !leavesIn(p, p.relative(at, root));
  const from = (start: string, text: string): Led => {
    let at = start;
    let folder = true;
    for (const name of text.split(p === path.win32 ? /[\\/]/ : "/")) {
      if (!folder) return "nowhere";
      if (name === "" || name === ".") continue;
      if (name === "..") {
        at = p.dirname(at);
        continue;
      }
      const next = p.join(at, name);
      if (holdsRoot(next)) {
        at = next;
        continue;
      }
      if (leavesIn(p, p.relative(root, next))) return "outside";
      const e = entries.get(key(next));
      if (e === undefined) return "nowhere";
      if (e.kind === "link") {
        const led = of(e);
        if (typeof led === "string") return led;
        ({ at, folder } = led);
      } else {
        at = e.path;
        folder = e.kind === "folder";
      }
    }
    return { at, folder };
  };
  const of = (link: TreeEntry & { kind: "link" }): Led => {
    const done = known.get(link.path);
    if (done !== undefined) return done;
    if (working.has(link.path)) return "nowhere";
    working.add(link.path);
    const top = p.parse(link.target).root;
    const led = from(top || p.dirname(link.path), link.target.slice(top.length));
    working.delete(link.path);
    known.set(link.path, led);
    return led;
  };
  return of;
}

// Release 12b plan, step 9: a file of a folder a box runs over, taken out into work/ with the box's copyOut and its
// checks (boxWorkspace.ts), then looked at again through the box: it must still be the same file with the fingerprint
// copyOut gave, or it is taken once more, as copyFile takes a file again, and a second miss refuses the copy in its
// words. A file gone, or with a link now on its way (which the helper's own walk refuses), counts as one that changed.
// Its entry (the plan's A25): the fingerprint copyOut gave, which the look confirmed; the size and modified time of
// work/'s copy, as copyFile reads them; and the owner's executable bit as the look saw it in the box, where this system
// has such a bit, when work/'s copy is given the box's permission bits, as copyOnce gives a copy the file's own. base/'s
// copy is work/'s, copied. Release 12b plan, step 25b: `tries` is the try it starts at, 2 for a file the batched take
// missed (settle), which is then taken this once more; its look takes the stop too.
async function copyThrough(
  ws: Workspace,
  abs: string,
  rel: string,
  to: { base: string; work: string },
  opts: { copied?: (path: string) => void | Promise<void>; signal?: AbortSignal },
  tries = 1,
): Promise<ManifestEntry> {
  for (; ; tries++) {
    const out = await ws.copyOut(abs, to.work, undefined, opts.signal).catch(moved);
    await opts.copied?.(rel);
    const now = out?.kind === "file" ? await ws.look(abs, opts.signal).catch(moved) : undefined;
    if (out?.kind === "file" && now?.kind === "file" && now.file === out.file && now.sha256 === out.sha256) return accepted(to, out.sha256, now.mode);
    if (out?.kind === "file") await unlink(to.work);
    if (tries === 2) throw new SnapshotRefused(stillWords(rel));
  }
}

// A file taken out into work/ and confirmed by the look after: base/'s copy made first, while work/'s can still be
// read: the box's bits may deny the owner reading it (step 9's review); then both get them, as copyOnce leaves both.
// Its entry: the fingerprint given, the look's executable bit, work/'s size and modified time.
async function accepted(to: { base: string; work: string }, sha256: string, mode: number): Promise<ManifestEntry> {
  await copyBytes(to.work, to.base, constants.COPYFILE_EXCL);
  if (!windows) for (const copy of [to.base, to.work]) await chmod(copy, mode & 0o777 & ~process.umask());
  const copy = await lstat(to.work);
  return { type: "file", sha256, exec: !windows && (mode & 0o100) !== 0, size: copy.size, mtimeMs: copy.mtimeMs };
}

// A file of a folder a box runs over, for the copy (fromBox): its path in the box, its path in the project, and where
// its copies go.
type BoxFile = { abs: string; rel: string; to: { base: string; work: string } };

// Release 12b plan, step 25b: the files of a copy through a box, settled. All are taken out in one call (takeMany);
// `copied` runs once for each, taken or skipped; the files taken are looked at in one call (lookMany), none when every
// file was skipped. Then, in the walk's order, each file is accepted when its look shows a file with the identity and
// the fingerprint the take gave; any other is a miss: skipped, or a look that shows anything else, or that failed with
// "not there" or "not a folder", as `moved` counts those. Any other error a look gave fails the copy. A missed file has
// the take's file removed, if one was written, and is taken once more by copyThrough, whose second miss refuses the
// copy. A workspace without either batched job has every file copied by copyThrough, as before. The stop is checked
// at each file.
async function settle(
  ws: Workspace,
  files: BoxFile[],
  opts: { copied?: (path: string) => void | Promise<void>; signal?: AbortSignal },
): Promise<Map<string, ManifestEntry>> {
  const settled = new Map<string, ManifestEntry>();
  if (!ws.takeMany || !ws.lookMany) {
    for (const f of files) {
      opts.signal?.throwIfAborted();
      settled.set(f.rel, await copyThrough(ws, f.abs, f.rel, f.to, opts));
    }
    return settled;
  }
  if (files.length === 0) return settled;
  const taken = await ws.takeMany(
    files.map((f) => f.abs),
    files.map((f) => f.to.work),
    opts.signal,
  );
  for (const f of files) await opts.copied?.(f.rel);
  const took = files.flatMap((_, i) => (taken[i]!.kind === "file" ? [i] : []));
  const looks = took.length ? await ws.lookMany(took.map((i) => files[i]!.abs), opts.signal) : [];
  const lookOf = new Map(took.map((i, n) => [i, looks[n]!]));
  for (const [i, f] of files.entries()) {
    opts.signal?.throwIfAborted();
    const out = taken[i]!;
    const now = lookOf.get(i);
    if (out.kind === "file" && now?.kind === "file" && now.file === out.file && now.sha256 === out.sha256) {
      settled.set(f.rel, await accepted(f.to, out.sha256, now.mode));
      continue;
    }
    if (now?.kind === "error") moved(Object.assign(new Error(now.error), now.code === undefined ? {} : { code: now.code }));
    if (out.kind === "file") await unlink(f.to.work);
    settled.set(f.rel, await copyThrough(ws, f.abs, f.rel, f.to, opts, 2));
  }
  return settled;
}

// A path the box's helper found gone, or whose folder is no longer one, between its walk and its read, counts as one
// that changed.
function moved(err: NodeJS.ErrnoException): undefined {
  if (err.code === "ENOENT" || err.code === "ENOTDIR") return undefined;
  throw err;
}

// An entry listed as a link that is none, and that lstat cannot read either: Docker Desktop on Windows keeps a socket
// or pipe a box made that way (measured on Windows at Task 18's quality review: readlink fails with EINVAL, lstat with
// EACCES). It is not a file, folder or link, and is left out as one, rather than failing the copy or the changes.
export function unreadable(err: NodeJS.ErrnoException): undefined {
  if (err.code === "EACCES") return undefined;
  throw err;
}

// A file that is gone counts as one that changed.
function gone(err: NodeJS.ErrnoException): undefined {
  if (err.code === "ENOENT") return undefined;
  throw err;
}

// One read of `src` into each of `to` (new files, never links to it) and the hash, streamed, so a big file is never
// held whole. Undefined when what was opened is not the file `st` describes: it was replaced meanwhile, perhaps by a
// link, which is never followed. `flags` is "wx" the first time, so nothing already there is written over, and "w" when
// the copies made then are written again. On other systems a copy keeps the file's permission bits, its executable
// flag among them; on Windows the default, as a read-only mode would make the copy read-only there.
async function copyOnce(src: string, st: BigIntStats, to: string[], flags: string): Promise<string | undefined> {
  const from = await open(src, "r").catch(gone);
  if (!from) return undefined;
  try {
    const now = await from.stat({ bigint: true });
    if (now.dev !== st.dev || now.ino !== st.ino) return undefined;
    const outs: FileHandle[] = [];
    try {
      for (const file of to) outs.push(await open(file, flags, windows ? undefined : Number(st.mode & 0o777n)));
      const hash = createHash("sha256");
      for await (const chunk of from.createReadStream({ autoClose: false }) as AsyncIterable<Buffer>) {
        hash.update(chunk);
        for (const out of outs) await writeAll(out, chunk);
      }
      return hash.digest("hex");
    } finally {
      for (const out of outs) await out.close();
    }
  } finally {
    await from.close();
  }
}

async function writeAll(out: FileHandle, chunk: Buffer): Promise<void> {
  for (let done = 0; done < chunk.length; ) done += (await out.write(chunk, done)).bytesWritten;
}

// Removes a copy's folder (`copies/<session>/`) and all it holds, for the review (Task 20). manifest.json goes first, so
// a copy that cannot be removed whole is never listed or applied half removed. No link is followed: each folder is read
// by its entries' types as readdir gives them, and a link, a Windows junction, or a box's socket or pipe (which Windows
// lists as a link, unreadable; the host can remove one, measured with Docker Desktop at Task 20) is removed as the entry
// it is, never entered. lstat is not asked, as on Windows it can follow a junction to a volume named by its ID.
export async function removeCopy(folder: string): Promise<void> {
  await unlink(path.join(folder, "manifest.json")).catch(gone);
  const remove = async (dir: string): Promise<void> => {
    for (const d of await readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) await remove(p);
      else await unlink(p);
    }
    await rmdir(dir);
  };
  await remove(folder);
}

// removeCopy, synchronously, the same way, for an "exit" handler, which cannot wait (clilib.ts, dropOnExit). A folder
// that is not there is no error.
export function removeCopySync(folder: string): void {
  try {
    unlinkSync(path.join(folder, "manifest.json"));
  } catch (err) {
    gone(err as NodeJS.ErrnoException);
  }
  const remove = (dir: string): void => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) remove(p);
      else unlinkSync(p);
    }
    rmdirSync(dir);
  };
  if (existsSync(folder)) remove(folder);
}

// The lock two reviews of one copy take turns by (withLock, auth/lock.ts; release 7 plan, Task 21): beside the copy's
// folder, not in it, as removeCopy deletes the folder.
export const copyLock = (folder: string) => `${folder}.lock`;

// A file's SHA-256, streamed. Copy mode's later steps hash the real files with it too.
export async function hashFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file) as AsyncIterable<Buffer>) hash.update(chunk);
  return hash.digest("hex");
}
