// `tachi review` (release 7 plan, Task 21; choice 28): the copies copy mode keeps for review, listed, opened or discarded
// from the command line. A copy is opened or discarded only under the lock beside it (withLock, copyLock), so two reviews
// of one copy take turns, and only once no box of its session is running for a live session (release 7 design: review and
// apply "run on the host only after the box has stopped"). Docker is reached only through a DockerRun (choice 69), and the
// terminal through `ask` and `open`, so tests touch neither.
import { type Dirent, readFileSync, realpathSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { withLock, withLockOnce } from "../auth/lock.js";
import { protectionOf } from "../clilib.js";
import { dataDir, listed, named } from "../core/datadir.js";
import { lockFolder, loopsDir, makeAndTake, readHolder, writeHolder } from "../core/loopLock.js";
import { findRecord } from "../core/loopRecord.js";
import { COPY_IN_USE, copyInUse, type Holder, mergesIntoLoop } from "../core/loopText.js";
import { type Protection, visible } from "../core/permissions.js";
import { hasLoop, sessionsDir } from "../core/sessions.js";
import { errorText } from "../core/types.js";
import {
  changedSince as undoneSince,
  discardNested,
  mergedInto,
  mergeNotUndone,
  mergeUndone,
  NOT_MERGED,
  NOTHING_DISCARDED,
  notMerged,
  nothingMerged,
  parentGone,
  reviewConflict,
  reviewQuestion,
  sessionCopyGone,
  undoneWhy,
  writerRow,
} from "../core/writerText.js";
import type { OsLock } from "../memory/oslock.js";
import { protectedPart } from "../safety/protected.js";
import { type GitSettings, gitSettings } from "../safety/gitconfig.js";
import { NOT_GONE, reviewUnopened } from "../tui/app/constants.js";
import type { Done, ReviewCopy, ReviewEnd } from "../tui/Review.js";
import { DISCARDED, discardAsked, kept, notRemoved, removing } from "../tui/reviewWords.js";
import { appliedSoFar, type ToReview, toReview } from "./apply.js";
import { changes } from "./changes.js";
import { docker, type DockerRun } from "./docker.js";
import { alive, boxOver, SUBAGENT_LABEL } from "./executor.js";
import { type BackupsFor, backupsPlace, checkMerge, recoverMerge, writeMerge, type Written } from "./merge.js";
import { inMergeLock } from "./mergeLock.js";
import { newestLog } from "./mergeLog.js";
import { copyLock, fileCount, MANIFEST, type Manifest, removeCopy } from "./snapshot.js";
import { type KeptCopy, keptCopies, removeWriter, sessionWork, takeBackRecords, writerLock } from "./writerCopy.js";

// The plan's words (Task 21).
const NONE = "No copies are waiting.";
const busy = (name: string) => `The copy ${name} is still in use by a running Tachikoma session; review it after that session ends.`;
// The rest are the user's (Task 21's spec review): the list's head, its rows' change count and its row when the changes
// cannot be read; the usage; an unknown name; no terminal; the wait for another review; a half-done apply's report (main
// design, "After a crash").
const LISTED = "Copies waiting for review (tachi review <name> opens one):";
const counted = (n: number) => `${n} change${n === 1 ? "" : "s"}`;
const uncounted = (why: string) => `changes unreadable (${why})`;
const USAGE = "Usage: tachi review [<name> [--discard]]";
const unknown = (name: string) => `No copy named ${name} is waiting; tachi review lists them.`;
const noTerminal = (name: string) => `tachi review ${name} needs a terminal; with none, nothing is applied or discarded.`;
const WAITING = "Another review of this copy is open; waiting for it to end...";
// The user's (Task 21's quality review): discard's line when the box cannot be removed, before the kept line.
const NOT_DISCARDED = "The box could not be removed, so the copy was not discarded.";
const appliedBefore = (paths: string[]) => `An earlier apply of this copy applied: ${paths.join(", ")}`;
const changedSince = (paths: string[]) => `Changed in your folder since an earlier apply began on it, so left as it is: ${paths.join(", ")}`;
// The user's (choice 121): a copy session's end with nothing to review.
const NOTHING_CHANGED = "Nothing changed in the copy, so it was removed.";
const onlyIgnored = (n: number) => `Nothing to review (${counted(n)} only in paths git ignores, never applied), so the copy was removed.`;

// How the command reaches the user, Docker and git. `ask` and `open` only with a terminal: the discard's y/n question,
// and the review drawn in full screen (cli.tsx), resolving once the screen is gone. `data` is a test's data folder.
// `readOnly`: a writer's copy, drawn as the read-only changes screen (release 12b plan, step 32; Review.tsx).
export interface ReviewIo {
  out: (line: string) => void;
  err: (line: string) => void;
  ask?: (question: string) => Promise<boolean>;
  open?: (copy: ReviewCopy, protection: Protection, readOnly?: boolean) => Promise<ReviewEnd>;
  run?: DockerRun;
  gitSettings?: (root: string) => Promise<GitSettings | undefined>;
  data?: string;
  remove?: (folder: string) => Promise<void>; // a test's stand-in for removeCopy
  // Told the project's folder once a review that applied something has printed its lines (release 11 plan, step 17).
  applied?: (root: string) => Promise<void>;
}

// Whether a review applied something to the project (release 11 plan, step 17, part A): a change applied, or a conflict
// merged with its markers. A review stopped at a conflict's question counts by the changes applied before it.
export const appliedSomething = (outcomes: Done[]) =>
  outcomes.some((o) => o.result === "applied" || (o.result === "conflict" && o.mergedTo !== undefined));

// `tachi review` lists the copies waiting, `tachi review <name>` opens one, and `tachi review <name> --discard` discards
// one after asking. The exit code: 0, or 1 when nothing was done. Release 12b plan, step 32: a writer's kept copy, named
// `<session>/<tN>` as listed, is opened or discarded by reviewWriter. A loop's copy, or a writer's copy that merges into
// one, only under that loop's lock, tried before everything else (release 13a plan, step 15).
export async function reviewCommand(args: string[], io: ReviewIo): Promise<number> {
  const data = io.data ?? dataDir();
  const [name, flag, ...rest] = args;
  if (name === undefined) return list(data, io);
  if (name.startsWith("-") || rest.length || (flag !== undefined && flag !== "--discard")) {
    io.err(USAGE);
    return 1;
  }
  const discard = flag !== undefined;
  const copyMode = await copyNamed(name, data);
  const writer = !copyMode && (await writersWaiting(data)).some((w) => w.name === name);
  if (!copyMode && !writer) {
    io.err(visible(unknown(name)));
    return 1;
  }
  const copy = copyMode ? { name, root: copyMode.manifest.root } : await sessionCopyOf(name, data);
  const refusal = (holder?: Holder) => (copyMode ? copyInUse : mergesIntoLoop)(name, holder);
  return underLoop(copy, data, (holder) => io.err(visible(refusal(holder))), (loop) => reviewNamed(name, writer, discard, loop, data, io));
}

async function reviewNamed(name: string, writer: boolean, discard: boolean, loop: boolean, data: string, io: ReviewIo): Promise<number> {
  if (!io.open || !io.ask) {
    io.err(visible(noTerminal(name)));
    return 1;
  }
  if (writer) return reviewWriter(name, discard, data, io);
  return withLock(copyLock(path.join(data, "copies", name)), async () => {
    // Read again once the lock is held: the review waited for may have removed it.
    const found = await copyNamed(name, data);
    if (!found) {
      io.err(visible(unknown(name)));
      return 1;
    }
    const copy: ReviewCopy = loop ? { ...found, loop } : found;
    const box = await boxCheck(copy.manifest, io.run);
    if (box === "busy") io.err(busy(name));
    else if (box === "stuck" && discard) {
      io.err(NOT_DISCARDED);
      io.err(kept(name));
    } else if (box === "stuck") io.err(NOT_GONE);
    if (box !== "free") return 1;
    return discard ? discardCopy(copy, data, io) : openCopy(copy, data, io);
  }, () => io.out(WAITING));
}

// A session's copy, by its name and the project its manifest names, none when that cannot be read. It is a loop's when the
// project, or then any, has a loop record of its name. Whoever changes, counts or removes a loop's copy holds the loop's
// lock, tried once and before any other lock (release 13a plan, R4).
type SessionCopy = { name: string; root?: string };

// That lock, or "busy", and its folder; undefined for a copy of no loop, and then nothing of a loop's is made. Not knowing
// whether it is a loop's, or a lock that cannot be tried, is thrown, so nothing of the copy is touched.
function takeLoop({ name, root }: SessionCopy, data: string) {
  const loops = root === undefined ? findRecord(name, data) : hasLoop(sessionsDir(root, data), name) ? loopsDir(root, data) : undefined;
  if (loops === undefined) return undefined;
  const folder = lockFolder(loops, name);
  return { folder, lock: makeAndTake(folder) };
}

// `fn` run under that lock, when there is one to take, the note saying a review has it: emptied while the lock is still
// held, however `fn` ends. While another process holds the lock, `busy` is told who, and nothing is done. `fn` is told
// whether the copy is a loop's.
async function underLoop(copy: SessionCopy | undefined, data: string, busy: (holder?: Holder) => void, fn: (loop: boolean) => Promise<number>): Promise<number> {
  const loop = copy && takeLoop(copy, data);
  if (!loop) return fn(false);
  const { folder, lock } = loop;
  if (lock === "busy") {
    busy(readHolder(folder));
    return 1;
  }
  try {
    writeHolder(folder, "a review");
    return await fn(true);
  } finally {
    writeHolder(folder);
    lock.release();
  }
}

// `fn` run inside the merge lock of the copy's work/, as every count and removal of a loop's copy is (release 13a plan,
// R4), W78 said while another process holds it. The caller holds the copy's own lock.
const inWorkLock = <T>(copy: ReviewCopy, data: string, io: ReviewIo, fn: () => Promise<T>) =>
  inMergeLock(path.join(copy.folder, "work"), fn, { data, say: (line) => io.out(visible(line)) });

// Each copy with its project folder, when it was made, and how many changes the review would list (apply.ts, toReview),
// oldest first. Each row is said once counted, as a copy holding a large project takes a second or two (measured at Task
// 21: 1.2-1.8 s on this repo's 15,336 entries). A copy whose box may still run (boxCheck) is listed without its changes,
// as nothing on the host opens a path in the box's folder while the box runs (release 7 design).
// Release 12b plan, step 32: then the writers' kept copies (W81), each session's in the order of its oldest copy, each
// copy under its own name with the folder it applies to now and its changes as its read-only screen lists them; a nested
// one right under its parent, two more spaces in, while the parent's copy is kept, and otherwise alone.
// Release 13a plan, step 15: a loop's copy is counted under its loop's lock, tried at its own row (countOf).
async function list(data: string, io: ReviewIo): Promise<number> {
  const copies = await copiesWaiting(data);
  const writers = await writersWaiting(data);
  if (!copies.length && !writers.length) {
    io.out(NONE);
    return 0;
  }
  io.out(LISTED);
  for (const c of copies.sort((a, b) => (a.manifest.at < b.manifest.at ? -1 : a.manifest.at > b.manifest.at ? 1 : 0))) {
    const n = await countOf(c, data, io);
    if (n !== undefined) io.out(visible(`  ${c.session}  ${c.manifest.root}  ${when(c.manifest.at)}  ${n}`));
  }
  const oldest = (session: string) => writers.filter((w) => w.session === session).map((w) => w.manifest.at).sort()[0]!;
  const sessions = [...new Set(writers.map((w) => w.session))].sort((a, b) => oldest(a).localeCompare(oldest(b)) || a.localeCompare(b));
  for (const session of sessions) {
    const mine = writers.filter((w) => w.session === session).sort(byId);
    const parentOf = (w: WriterKept) => mine.find((p) => p.record.id === w.record.parent);
    for (const top of mine.filter((w) => parentOf(w) === undefined)) {
      await writerLine(top, data, io, false);
      for (const child of mine.filter((w) => parentOf(w) === top)) await writerLine(child, data, io, true);
    }
  }
  return 0;
}

// What a copy's row says of its changes: how many, or why they are not counted. A loop's copy is read again and counted
// under its loop's lock, inside its own lock and then its work/'s merge lock, as a merge into it is written (release 13a
// plan, R4); undefined when it is gone by then. While another process holds the loop's lock, Docker is not asked.
async function countOf(c: ReviewCopy, data: string, io: ReviewIo): Promise<string | undefined> {
  let lock: OsLock | "busy" | undefined;
  try {
    lock = takeLoop({ name: c.session, root: c.manifest.root }, data)?.lock;
  } catch (err) {
    return uncounted(errorText(err));
  }
  if (lock === "busy") return COPY_IN_USE;
  try {
    const manifest = lock ? await manifestIn(c.folder) : c.manifest;
    if (!manifest) return undefined;
    const box = await boxCheck(manifest, io.run);
    if (box === "busy") return busy(c.session);
    if (box === "stuck") return NOT_GONE;
    const count = async () => counted((await toReview(manifest, c.folder, c.session)).changes.length);
    try {
      if (!lock) return await count();
      return await withLock(copyLock(c.folder), () => inWorkLock(c, data, io, count));
    } catch (err) {
      return uncounted(errorText(err));
    }
  } finally {
    lock?.release();
  }
}

// One writer's row (W81); with its changes unreadable, today's words for that in place of its count.
async function writerLine(w: WriterKept, data: string, io: ReviewIo, nested: boolean): Promise<void> {
  const folder = (await appliesTo(w, data))?.folder ?? w.record.to;
  const at = when(w.manifest.at);
  try {
    io.out(visible(writerRow(w.name, w.record.description, folder, at, await listedCount(w), nested)));
  } catch (err) {
    io.out(visible(`${nested ? "  " : ""}  ${w.name} (${w.record.description})  ${folder}  ${at}  ${uncounted(errorText(err))}`));
  }
}

// Local time, to the minute, the same on every system.
export function when(iso: string): string {
  const d = new Date(iso);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

// The copies in the data folder: each folder in copies/ whose manifest.json can be read. One without, a copy whose launch
// has not kept it yet (its manifest under its holding name, snapshot.ts, PENDING), a snapshot stopped midway, or a copy
// half removed (removeCopy deletes the manifest first), is not a copy, and is never listed, opened or discarded here.
// The locks beside the copies are files, not folders.
async function copiesWaiting(data: string): Promise<ReviewCopy[]> {
  const copies = path.join(data, "copies");
  const entries = await readdir(copies, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  const found: ReviewCopy[] = [];
  for (const d of entries) {
    if (!d.isDirectory()) continue;
    const manifest = await manifestIn(path.join(copies, d.name));
    if (manifest) found.push({ session: d.name, folder: path.join(copies, d.name), manifest });
  }
  return found;
}

// A copy by its name exactly as listed, so a name is never read as a path.
async function copyNamed(name: string, data: string): Promise<ReviewCopy | undefined> {
  return (await copiesWaiting(data)).find((c) => c.session === name);
}

async function manifestIn(folder: string): Promise<Manifest | undefined> {
  try {
    return manifestOf(await readFile(path.join(folder, MANIFEST), "utf8"));
  } catch {
    return undefined;
  }
}

// The manifest this text holds, or undefined when it lacks what the review needs; text that is no JSON throws.
function manifestOf(text: string): Manifest | undefined {
  const m = JSON.parse(text) as Manifest;
  const ok = typeof m?.root === "string" && typeof m.at === "string" && typeof m.entries === "object" && m.entries !== null && Array.isArray(m.leftOut);
  return ok ? m : undefined;
}

// Whether the copy of this name is the loop's whose record is in `loops` (loopLock.ts, loopsDir, given the same `data`):
// its folder and manifest when it is, "none" when there is no such copy, else "notThisLoops" (release 13a, the plan of its
// part 2b, D17). A resume mounts what this calls the loop's, and the clean-up may remove it. So its folder, manifest and
// work/ must be the real things, not links, and its manifest must name this loop and a project whose folder of loops is
// `loops`: whoever holds the loop's lock then holds the one `tachi review` takes for the copy (takeLoop). The folder of
// copies itself may be a link. A folder that is there but cannot be listed, or a manifest that cannot be read, throws, as
// that does not say the copy is gone or another's.
export function copyOfLoop(data: string, loops: string, id: string): { folder: string; manifest: Manifest } | "none" | "notThisLoops" {
  const copies = path.join(data, "copies");
  const folder = path.join(copies, id);
  const top = path.dirname(copies); // the data folder, spelled as in the paths below it
  const its = named(listed(copies, top), id);
  if (!its.length) return "none";
  if (!isOnly(its, id, "isDirectory")) return "notThisLoops";
  const inside = listed(folder, top);
  const file = named(inside, MANIFEST);
  if (!file.length) return "none";
  if (!isOnly(file, MANIFEST, "isFile") || !isOnly(named(inside, "work"), "work", "isDirectory")) return "notThisLoops";
  let text: string;
  try {
    text = readFileSync(path.join(folder, MANIFEST), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT" || named(listed(folder, top), MANIFEST).length) throw err;
    return "none"; // it went since
  }
  let manifest: Manifest | undefined;
  try {
    manifest = manifestOf(text);
  } catch {
    return "notThisLoops";
  }
  // A path that is not a full one leads to wherever Tachikoma runs, so it names no project.
  const ours = manifest?.session === id && path.isAbsolute(manifest.root) && loopsDir(manifest.root, data) === loops;
  return manifest && ours ? { folder, manifest } : "notThisLoops";
}

// Whether that is one thing alone, of this kind, in the letters Tachikoma gives it. The kind is the listing's, which gives
// a link as a link.
const isOnly = (found: Dirent[], name: string, kind: "isFile" | "isDirectory") => found.length === 1 && found[0]!.name === name && found[0]![kind]();

// Retires a loop's copy for the clean-up of old loops, the caller holding the loop's lock (release 13a, the plan of its part
// 2b, D19): "removed" when it had nothing to review, "kept" when it has, "absent" when there is none. Everything else is
// "failed", never a throw, with nothing said: a copy that is not this loop's or cannot be looked for or counted, a container
// Docker does not say it removed, a removal cut anywhere, and a lock that is held: each is tried once, never waited for, as
// one a crash left may hold the number of another program (piece 37). Under the copy's own lock, then its work/'s merge lock,
// it is asked again whose copy it is, and the loop's container is removed by the name its launch gave it (cli.tsx), so
// nothing writes to the copy while it is counted. No lock is made for a copy that is not there. `remove`: a test's stand-in.
export async function retireCopy(
  data: string, loops: string, id: string, run: DockerRun, remove: (folder: string) => Promise<void> = removeCopy,
): Promise<"kept" | "removed" | "absent" | "failed"> {
  const notIts = (why: "none" | "notThisLoops") => (why === "none" ? "absent" : "failed");
  try {
    const first = copyOfLoop(data, loops, id);
    if (typeof first === "string") return notIts(first);
    const retire = async () => {
      const its = copyOfLoop(data, loops, id);
      if (typeof its === "string") return notIts(its);
      const got = await run(["rm", "-f", `tachikoma-loop-${id}`]);
      if (got === "missing" || got.code !== 0) return "failed";
      let removed = false; // dropIfNothing gives a line for a removal that failed too
      const left = await dropIfNothing({ session: id, ...its }, () => {}, async (folder) => {
        await remove(folder);
        removed = true;
      });
      if (removed) return "removed";
      return typeof left === "object" ? "kept" : "failed";
    };
    return await withLockOnce(copyLock(first.folder), () => inMergeLock(path.join(first.folder, "work"), retire, { data, once: true }));
  } catch {
    return "failed";
  }
}

// Whether the copy's box is out of the way (release 7 plan, Task 21), asked of Docker by the session's label
// (DockerExecutor.start): "busy" while a box runs and the session's process is alive, as that session may still be
// writing to the copy; otherwise every box of the session is removed (a crash's, or one that stopped), and "stuck" when
// Docker still lists one after. With Docker not running or not installed, no box can be running: "free". The session's
// process is the manifest's pid: this process's own is never alive here, as leave() checks its own copy as it ends
// (cli.tsx), and `tachi review` can only have that pid once the session's process is gone. A pid the system has since
// given to another program reads as alive, so a crash's still-running box then refuses the review until that program
// ends or the box is removed by hand, as the launch's sweep leaves such a box (sweepBoxes). Release 12b plan, step 26:
// the session's copy is the lead's box's alone, so its check leaves the session's writers' boxes out (A9's label, which
// Docker's filters cannot leave out, so they are listed apart and taken away); `writer` checks that writer's box alone.
export async function boxCheck(manifest: Manifest, run: DockerRun = docker, writer?: string): Promise<"free" | "busy" | "stuck"> {
  const label = `label=tachikoma.session=${manifest.session}`;
  const list = async (all: boolean, more: string[]) => {
    const got = await run(["ps", ...(all ? ["-a"] : []), "-q", "--filter", label, ...more]).catch(() => "missing" as const);
    return got === "missing" || got.code !== 0 ? undefined : got.out.split("\n").map((l) => l.trim()).filter(Boolean);
  };
  const ids = async (all: boolean) => {
    if (writer !== undefined) return list(all, ["--filter", `label=${SUBAGENT_LABEL}=${writer}`]);
    const every = await list(all, []);
    if (!every?.length) return every;
    const writers = await list(all, ["--filter", `label=${SUBAGENT_LABEL}`]);
    return writers && every.filter((id) => !writers.includes(id));
  };
  const running = await ids(false);
  if (running === undefined) return "free";
  const pid = manifest.pid;
  if (running.length && Number.isInteger(pid) && pid > 0 && pid !== process.pid && alive(pid)) return "busy";
  const listed = await ids(true);
  if (!listed?.length) return "free";
  await run(["rm", "-f", ...listed]).catch(() => {});
  // Docker answered the listings above, so one that fails now cannot say the box is gone (final review, answer 93).
  const after = await ids(true);
  return after === undefined || after.length ? "stuck" : "free";
}

// The half-done apply's report first, then the review, with the protection git's settings name on the host (as leave()
// works it out); without them, no review, as at the session's end. The review's lines are printed once its screen is gone.
// Then, after one that applied something, the caller is told the project's folder (release 11 plan, step 17).
async function openCopy(copy: ReviewCopy, data: string, io: ReviewIo): Promise<number> {
  await earlierApply(copy, data, io);
  let protection: Protection;
  try {
    protection = protectionOf(await (io.gitSettings ?? gitSettings)(copy.manifest.root));
  } catch (err) {
    io.err(visible(reviewUnopened(errorText(err))));
    io.err(kept(copy.session));
    return 1;
  }
  const end = await io.open!(copy, protection);
  for (const line of end.lines) io.out(line);
  if (appliedSomething(end.outcomes)) await io.applied?.(copy.manifest.root);
  return 0;
}

// What an earlier apply of the copy did, from its log read against the folder (main design, "After a crash"): the files
// it applied, and those it began on that the user has changed since. Said before a review, and before a discard, as both
// stay in the project.
async function earlierApply(copy: ReviewCopy, data: string, io: ReviewIo): Promise<void> {
  const before = await appliedSoFar(copy.session, data);
  const applied = before.filter((o) => o.result === "applied").map((o) => o.path);
  const since = before.filter((o) => o.result === "conflict").map((o) => o.path);
  if (applied.length) io.out(visible(appliedBefore(applied)));
  if (since.length) io.out(visible(changedSince(since)));
}

// Review's own question and lines (Task 20), asked and said here, after what an earlier apply did. Once begun, the
// removal goes on through Ctrl-C, as the review's own does (uninterrupted). A loop's copy is removed inside its work/'s
// merge lock, and Ctrl-C ends the command while that is waited for.
async function discardCopy(copy: ReviewCopy, data: string, io: ReviewIo): Promise<number> {
  await earlierApply(copy, data, io);
  if (!(await io.ask!(discardAsked("y/n")))) {
    io.out(kept(copy.session));
    return 0;
  }
  const remove = () => {
    io.out(removing(fileCount(copy.manifest)));
    return uninterrupted(() => (io.remove ?? removeCopy)(copy.folder));
  };
  try {
    await (copy.loop ? inWorkLock(copy, data, io, remove) : remove());
  } catch (err) {
    io.err(visible(notRemoved(errorText(err), copy.folder)));
    return 1;
  }
  io.out(DISCARDED);
  return 0;
}

// Choice 121 (the user's): a copy session that ends with nothing to review, no change the review would list (apply.ts,
// toReview) and nothing the box left that it notes as never applied, skips the review and removes the copy, at the
// session's end (queue.ts, leave) and with -p (cli.tsx), each once the box is gone and under the copy's lock. Gives the
// line to print, the copy removed or why not; or, with something to review, what toReview gave, so the review does not
// read it again; or undefined when it cannot be read, for the review to say why, or -p to keep the copy, as before.
// `say` gives the removing line first, as a copy holding node_modules takes a while; once begun, the removal goes on
// through Ctrl-C, as discard's does.
export async function dropIfNothing(copy: ReviewCopy, say: (line: string) => void, remove: (folder: string) => Promise<void> = removeCopy): Promise<string | ToReview | undefined> {
  let found: ToReview;
  try {
    found = await toReview(copy.manifest, copy.folder, copy.session);
  } catch {
    return undefined;
  }
  // What the box left in work/ that is never applied, a deeper .git or a .tachikoma, is listed in the review as a note,
  // for the user to see before it is deleted, so it keeps the review; the box's own repository at the top does not, as
  // the review does not list it (choice 114), nor does what the launch left out, said at launch.
  if (found.changes.length || found.leftOut.some((l) => l.path !== ".git")) return found;
  say(removing(fileCount(copy.manifest)));
  try {
    await uninterrupted(() => remove(copy.folder));
  } catch (err) {
    return visible(notRemoved(errorText(err), copy.folder));
  }
  return found.ignored ? onlyIgnored(found.ignored) : NOTHING_CHANGED;
}

// Release 12b plan, step 32 (A10; choices 10, 22, 26; design, "Leftovers"): writers' kept copies, each named
// `<session>/<tN>`, matched against these names exactly and never read as a path. A copy still under its holding name (its
// writer or its merge still running, or left so by a crash or an unconfirmed box) is not among them.
interface WriterKept extends KeptCopy { session: string; name: string }

async function writersWaiting(data: string): Promise<WriterKept[]> {
  const sessions = await readdir(path.join(data, "writers"), { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  const found: WriterKept[] = [];
  for (const s of sessions) {
    if (!s.isDirectory()) continue;
    for (const k of await keptCopies(s.name, data)) found.push({ ...k, session: s.name, name: `${s.name}/${path.basename(k.folder)}` });
  }
  return found;
}

const byId = (a: WriterKept, b: WriterKept) => a.record.id.localeCompare(b.record.id, undefined, { numeric: true });
const there = (p: string) => lstat(p).then(() => true, () => false);

// How many changes a writer's read-only screen lists (Review.tsx, shownOnly): its changes less what git ignores.
const listedCount = async (w: { manifest: Manifest; folder: string }) =>
  (await changes(w.manifest, path.join(w.folder, "work"))).changes.filter((c) => !c.ignored).length;

// Where a writer's copy applies now (part 3; answer 115): the folder it was taken from; a nested one's parent's copy while
// that is kept (its manifest under its final name), else the parent's destination; a destination that is copy mode's
// session copy, that copy while it is kept, else the real project its record names. A copy kept or held is not gone: one
// still under its holding name counts as not kept (answer 115, question 3), and so does one whose newest merge log ended
// done, whose merge finished before a crash cut its removal short (answer 116, finding 1): its changes are already where
// it merged, and the copy is on its way out. `gone`: W82, when that is not the folder it was taken from. None for a copy-mode copy whose record names no project (one recorded before step 32) once the session's
// copy is not kept.
type Applies = { folder: string; backups: BackupsFor; gone?: string };
async function appliesTo(w: WriterKept, data: string): Promise<Applies | undefined> {
  const { id, parent, to, project } = w.record;
  const named = copyName(w);
  const sessionCopy = path.join(data, "copies", named);
  const destination = async (folder: string): Promise<Applies | undefined> => {
    if (!isSessionWork(folder, named, data)) return { folder, backups: { kind: "project", project: folder } };
    if (await keptNow(sessionCopy)) return { folder, backups: { kind: "session", data, copy: named } };
    return project === undefined ? undefined : { folder: project, backups: { kind: "project", project } };
  };
  if (parent !== undefined) {
    const copy = path.join(path.dirname(w.folder), parent);
    if (await keptNow(copy)) return { folder: path.join(copy, "work"), backups: { kind: "writer", data, parent } };
    const at = w.parent?.to === undefined ? undefined : await destination(w.parent.to);
    return at && { ...at, gone: parentGone(id, parent, at.folder) };
  }
  const at = await destination(to);
  return at && (at.folder === to ? at : { ...at, gone: sessionCopyGone(id, at.folder) });
}

// Whether a copy is kept and still to be merged: its manifest under its final name, and its newest merge log, if it has
// one, not ended done. A log that cannot be read leaves it kept, so the changes go where they stay to be reviewed.
async function keptNow(folder: string): Promise<boolean> {
  if (!(await there(path.join(folder, MANIFEST)))) return false;
  return (await newestLog(folder).catch(() => undefined))?.ended !== "done";
}

// The name of copy mode's session copy a writer's copy may have been taken from: the one its record names, the launch's id
// (Codex's review, answer 130), else its session's, as a record written before then names none.
const copyName = (w: WriterKept) => w.record.copy ?? w.session;

// Whether `folder` is copy mode's session copy's work/ of `session`, as a writer's record names it (by its real path).
function isSessionWork(folder: string, session: string, data: string): boolean {
  try {
    return folder === sessionWork(session, realpathSync.native(data));
  } catch {
    return false;
  }
}

// A copy's family (A24), read with no lock held: the session's copy in copy mode, when it is there; its parent's copy,
// kept or held, when it is there; the copy itself; and its kept children, by their ids.
interface Family { session?: string; parent?: string; own: string; children: WriterKept[] }
async function familyOf(name: string, data: string): Promise<{ w: WriterKept; family: Family } | undefined> {
  const all = await writersWaiting(data);
  const w = all.find((k) => k.name === name);
  if (!w) return undefined;
  const { parent, to, project } = w.record;
  const named = copyName(w);
  const copyMode = project !== undefined || isSessionWork(to, named, data) || (w.parent !== undefined && isSessionWork(w.parent.to, named, data));
  const sessionCopy = path.join(data, "copies", named);
  const parentCopy = parent === undefined ? undefined : path.join(path.dirname(w.folder), parent);
  const children = all.filter((k) => k.session === w.session && k.record.parent === w.record.id).sort(byId);
  return {
    w,
    family: {
      ...(copyMode && (await there(sessionCopy)) ? { session: sessionCopy } : {}),
      ...(parentCopy !== undefined && (await there(parentCopy)) ? { parent: parentCopy } : {}),
      own: w.folder,
      children,
    },
  };
}
// The session's copy in a writer's copy's family.
async function sessionCopyOf(name: string, data: string): Promise<SessionCopy | undefined> {
  const folder = (await familyOf(name, data))?.family.session;
  return folder === undefined ? undefined : { name: path.basename(folder), root: (await manifestIn(folder))?.root };
}
const sameFamily = (a: Family, b: Family) =>
  a.session === b.session && a.parent === b.parent && a.own === b.own && a.children.map((c) => c.folder).join("\n") === b.children.map((c) => c.folder).join("\n");

// `fn` run under the family's locks, taken from the top down (A24): the session's copy's, the parent's, the copy's own,
// then its kept children's by their ids, each held until `fn` returns (withLock). With them held everything is read again:
// the copy gone (another command applied or discarded it meanwhile) gives GONE; a family that changed lets every lock go
// and starts again. `waiting` is said while another process holds the copy's own lock.
const GONE = Symbol("gone");
async function inFamily<T>(name: string, data: string, waiting: () => void, fn: (w: WriterKept, family: Family) => Promise<T>): Promise<T | typeof GONE> {
  for (;;) {
    const first = await familyOf(name, data);
    if (!first) return GONE;
    const f = first.family;
    const files = [...(f.session ? [copyLock(f.session)] : []), ...(f.parent ? [writerLock(f.parent)] : []), writerLock(f.own), ...f.children.map((c) => writerLock(c.folder))];
    const own = writerLock(f.own);
    const work = async (): Promise<{ done: T } | { again: true } | typeof GONE> => {
      const now = await familyOf(name, data);
      if (!now) return GONE;
      if (!sameFamily(f, now.family)) return { again: true };
      return { done: await fn(now.w, now.family) };
    };
    const locked = files.reduceRight<() => Promise<{ done: T } | { again: true } | typeof GONE>>(
      (inner, file) => () => withLock(file, inner, file === own ? waiting : undefined),
      work,
    );
    const got = await locked();
    if (got === GONE) return GONE;
    if ("done" in got) return got.done;
  }
}

// Opens or discards a writer's kept copy (part 1 to 6), under its family's locks. An open: where it applies is worked out
// afresh; a box over that folder, or one that cannot be told, refuses it before anything is shown (part 4); its newest
// log's recovery (part 5); then the read-only screen, W83 and, on a yes, the merge (openWriter). A discard: its newest
// log's recovery too (answer 115, question 4), and each kept child's (answer 116, finding 5), then the question and the
// removal (discardWriter).
async function reviewWriter(name: string, discard: boolean, data: string, io: ReviewIo): Promise<number> {
  const run = io.run ?? docker;
  const got = await inFamily(name, data, () => io.out(WAITING), async (w, family) => {
    const at = await appliesTo(w, data);
    if (!discard && at === undefined) {
      io.err(visible(nothingMerged(w.record.id, NOT_MERGED.failed, false)));
      io.err(visible(kept(name)));
      return 1;
    }
    if (!discard && (await boxOver(at!.folder, run)) !== "none") {
      io.err(visible(busy(name)));
      return 1;
    }
    const recovered = await recover(w, data, run, io, discard);
    if (recovered !== undefined) return recovered;
    // Each kept child's too, before W86's yes removes its log with it (answer 116, finding 5).
    for (const child of discard ? family.children : []) {
      const got = await recover(child, data, run, io, true);
      if (got !== undefined) return got;
    }
    return discard ? discardWriter(w, family, io) : openWriter(w, at!, data, run, io);
  });
  if (got === GONE) {
    io.err(visible(unknown(name)));
    return 1;
  }
  return got;
}

// The recovery of the copy's newest log, when a merge of it was cut short (step 17's recoverMerge, which takes that log's
// target's merge lock and asks Docker about that target itself), its records for Restore code taken back as a launch takes
// them (takeBackRecords, takeBackOnce; step 31). W79 or W80 said. A box over the log's target, or one that cannot be told,
// leaves the log for later and refuses with the busy line. A log that cannot be read, or an undo that failed, stops an open
// with the kept line; a discard goes on to its question, the user told.
async function recover(w: WriterKept, data: string, run: DockerRun, io: ReviewIo, discard: boolean): Promise<number | undefined> {
  const { id } = w.record;
  const got = await recoverMerge(w.folder, { data, run, say: (line) => io.out(visible(line)) });
  if (got.kind === "undone" || got.kind === "none") await takeBackRecords(w.folder);
  if (got.kind === "later") {
    io.err(visible(busy(w.name)));
    return 1;
  }
  if (got.kind === "undone") io.out(visible(got.changed.length ? `${mergeUndone(id, got.target)} ${undoneSince(got.changed)}` : mergeUndone(id, got.target)));
  if (got.kind !== "notUndone" && got.kind !== "unread") return undefined;
  io.err(visible(got.kind === "unread" ? got.error : mergeNotUndone(id, got.target, got.notPut)));
  if (discard) return undefined;
  io.err(visible(kept(w.name)));
  return 1;
}

// The read-only screen of the copy's changes (W82 first when it applies elsewhere), with the protection git's settings
// name for the folder it applies to; then W83; on a yes, the merge under that folder's merge lock, taken last of all, a box
// over it asked about again inside it (part 6), checked and written as a merge in a session is (steps 15 and 16), with
// nothing asked inside the lock. W84 (and W67's line) and the copy removed; W85 and the copy kept; or, when the merge
// fails, W71's words and the kept line, W80 before them when an undo failed (answer 115, question 2).
async function openWriter(w: WriterKept, at: Applies, data: string, run: DockerRun, io: ReviewIo): Promise<number> {
  const { id } = w.record;
  let protection: Protection;
  try {
    protection = protectionOf(await (io.gitSettings ?? gitSettings)(at.folder));
  } catch (err) {
    io.err(visible(reviewUnopened(errorText(err))));
    io.err(visible(kept(w.name)));
    return 1;
  }
  if (at.gone) io.out(visible(at.gone));
  const n = await listedCount(w).catch(() => undefined);
  await io.open!({ session: w.name, folder: w.folder, manifest: w.manifest }, protection, true);
  // Changes that cannot be read: the screen said why.
  if (n === undefined || !(await io.ask!(visible(reviewQuestion(n, at.folder))))) {
    io.out(visible(kept(w.name)));
    return n === undefined ? 1 : 0;
  }
  const failed = (why: string) => {
    io.err(visible(nothingMerged(id, why, false)));
    io.err(visible(kept(w.name)));
    return 1;
  };
  type Merged = "busy" | "failed" | { conflicts: string[] } | { written: Written | undefined; count: number; leftOut: { path: string; why: string }[] };
  const merged = await inMergeLock(
    at.folder,
    async (): Promise<Merged> => {
      if ((await boxOver(at.folder, run)) !== "none") return "busy";
      const copy = { folder: w.folder, manifest: w.manifest };
      const root = realpathSync.native(at.folder);
      const protectedOf = (rel: string) => protectedPart(root, path.join(root, ...rel.split("/")), protection.hooks, protection.files, process.platform, w.manifest.ignoresCase);
      const plan = await checkMerge(copy, { host: at.folder }, { protectedOf }).catch(() => undefined);
      if (!plan) return "failed";
      if (plan.conflicts.length) return { conflicts: plan.conflicts.map((c) => c.path) };
      // Every change left out (only git-ignored files, say): nothing to write.
      if (!plan.write.length) return { written: undefined, count: 0, leftOut: plan.leftOut };
      const backups = backupsPlace(at.backups, w.session, id);
      return { written: await writeMerge(copy, { host: at.folder }, at.folder, plan, { backups }), count: plan.write.length, leftOut: plan.leftOut };
    },
    { data, say: (line) => io.out(visible(line)) },
  ).catch((): Merged => "failed");
  if (merged === "busy") {
    io.err(visible(busy(w.name)));
    return 1;
  }
  if (merged === "failed") return failed(NOT_MERGED.failed);
  if ("conflicts" in merged) {
    io.err(visible(reviewConflict(at.folder, merged.conflicts)));
    return 1;
  }
  const { written } = merged;
  if (written?.kind === "refused") return failed(undoneWhy(written.why));
  if (written?.kind === "undone") return failed(undoneWhy(written.error));
  if (written?.kind === "notUndone") {
    io.err(visible(mergeNotUndone(id, at.folder, written.notPut)));
    io.err(visible(kept(w.name)));
    return 1;
  }
  io.out(visible(mergedInto(merged.count, at.folder)));
  if (merged.leftOut.length) io.out(visible(notMerged(merged.leftOut)));
  if (merged.count && at.backups.kind === "project") await io.applied?.(at.folder);
  return (await removeAll([w], io)) ? 0 : 1;
}

// The question, today's or, with kept children, W86 naming them; then the children's copies removed and the copy's own.
async function discardWriter(w: WriterKept, family: Family, io: ReviewIo): Promise<number> {
  const children = family.children;
  if (children.length) {
    if (!(await io.ask!(visible(discardNested(w.record.id, children.map((c) => ({ id: c.record.id, description: c.record.description }))))))) {
      io.out(NOTHING_DISCARDED);
      return 0;
    }
  } else if (!(await io.ask!(discardAsked("y/n")))) {
    io.out(visible(kept(w.name)));
    return 0;
  }
  if (!(await removeAll([...children, w], io))) return 1;
  io.out(DISCARDED);
  return 0;
}

// Each copy removed in turn, as discard removes copy mode's (the removing line first; through Ctrl-C); false, its line
// said, at the first that cannot be.
async function removeAll(copies: WriterKept[], io: ReviewIo): Promise<boolean> {
  for (const c of copies) {
    io.out(removing(fileCount(c.manifest)));
    try {
      await uninterrupted(() => (io.remove ?? removeWriter)(c.folder));
    } catch (err) {
      io.err(visible(notRemoved(errorText(err), c.folder)));
      return false;
    }
  }
  return true;
}

// Runs `fn` with Ctrl-C set aside: removeCopy deletes the manifest first, so a copy stopped midway is never listed again,
// and is left for deleting by hand. Every SIGINT listener (cli.tsx's, which exits) is taken off and one that does
// nothing put in their place, so neither the first Ctrl-C nor a second gets Node's default exit; they are put back after.
async function uninterrupted<T>(fn: () => Promise<T>): Promise<T> {
  const listeners = process.listeners("SIGINT");
  const ignore = () => {};
  process.on("SIGINT", ignore); // first, so SIGINT never has no listener, which would bring back the default exit
  for (const l of listeners) process.off("SIGINT", l);
  try {
    return await fn();
  } finally {
    for (const l of listeners) process.on("SIGINT", l);
    process.off("SIGINT", ignore);
  }
}
