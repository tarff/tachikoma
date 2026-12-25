import { lstatSync, unlinkSync } from "node:fs";
import path from "node:path";
import type { OsLock } from "../memory/oslock.js";
import { copyOfLoop, retireCopy } from "../sandbox/copies.js";
import type { DockerRun } from "../sandbox/docker.js";
import { SETUP_LIMIT_MS } from "../sandbox/executor.js";
import { recoverWriters } from "../sandbox/writerCopy.js";
import { listed } from "./datadir.js";
import { loopIds, readById } from "./loopCommand.js";
import { lockFolder, makeAndTake, recordFolder, roundFolder } from "./loopLock.js";
import { tidyLoop } from "./loopOwner.js";
import { foldersIn, recordFile, removeRecord } from "./loopRecord.js";
import { lookInto } from "./timerLoop.js";

// The clean-up of loops left unchanged for a number of days (release 13a, the plan of its part 2b, D19). A loop's conversation
// is never opened, locked or removed here: once the loop's record is gone it is an ordinary one, for the sweep of old
// sessions (sessions.ts). Whatever cannot be read or judged is left as it is, and nothing is ever said.

// What an old until-done loop saved in copy mode is handed to, its lock held until this is done.
export type CopyStep = (loops: string, id: string, held: OsLock) => Promise<void>;

// The two removals of removeOld, in order; given only by tests.
export interface Removals {
  record: (file: string) => void;
  rest: typeof removeRecord;
}

// Removes an old loop's folder, only for a caller holding the loop's lock and its rounds'. The loop's own record goes first,
// and when that throws nothing else is touched: with a round gone and the record still there, a resume would take the
// round as having spent nothing. A folder left without its record is no loop any more, and is left alone for good.
export function removeOld(folder: string, held: OsLock, removals: Removals = { record: unlinkSync, rest: removeRecord }): void {
  removals.record(recordFile(folder));
  removals.rest(folder, held);
}

// The step for an old loop that has a copy, made anew for each run of the clean-up, on the same data folder. A subagent's
// merge into the copy that was cut short is undone first, by the loop's owner; then the copy goes when it has nothing to
// review and stays when it has; and only then the loop's folder goes. A copy that is not this loop's, a repair that leaves
// anything but a clear copy, and a copy that could not be retired each leave the loop whole, for a later launch. A command
// Docker has not answered after `limitMs` is stopped, and Docker is asked nothing more in that run (the user's decision,
// answers.md item 252): loops with a copy are then left, those whose copy is gone are not. `removals`: only tests give any.
export function copyStep(
  data: string, docker: DockerRun, limitMs = SETUP_LIMIT_MS, removals: { copy?: (folder: string) => Promise<void>; old?: Removals } = {},
): CopyStep {
  const run = until(docker, limitMs);
  return async (loops, id, held) => {
    const its = copyOfLoop(data, loops, id);
    if (its === "notThisLoops") return;
    if (its !== "none") {
      const { loop } = await recoverWriters({ data, run, owns: id, cleanUp: true });
      if (loop?.kind !== "clear") return;
      if ((await retireCopy(data, loops, id, run, removals.copy)) === "failed") return;
    }
    removeOld(recordFolder(loops, id), held, removals.old);
  };
}

// `docker`, each command stopped after `limitMs`, and none started once one was stopped, by this limit or its caller's. Both
// reject, as "missing" would say that Docker is not installed, and so that no box runs.
function until(docker: DockerRun, limitMs: number): DockerRun {
  let over = false;
  return async (args, opts = {}) => {
    if (over) throw new Error("Docker did not answer in time");
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(), limitMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, limit.signal]) : limit.signal;
    try {
      return await docker(args, { ...opts, signal });
    } finally {
      clearTimeout(timer);
      over ||= signal.aborted;
    }
  };
}

const DAY = 24 * 60 * 60 * 1000; // as the sweep's

// Removes every project's loops left unchanged for `days` days, one at a time, and tidies those that never ran or are
// finished. One in use, or with a round still running, is skipped, and one that fails is left for a later launch.
export async function expireLoops(data: string, days: number, now: Date, copied: CopyStep, removals?: Removals): Promise<void> {
  const top = path.join(data, "loops");
  for (const project of orNone(() => foldersIn(top))) {
    for (const id of orNone(() => loopIds(path.join(top, project)))) {
      try {
        await expire(data, project, id, (changed) => now.getTime() - changed >= days * DAY, copied, removals);
      } catch {
        // left as it is
      }
    }
  }
}

async function expire(
  data: string, project: string, id: string, old: (changed: number) => boolean, copied: CopyStep, removals?: Removals,
): Promise<void> {
  const loops = path.join(data, "loops", project);
  // The lock is the slow part, so it is not tried for an unfinished loop whose record alone is young. Nothing is removed on
  // what is read here: any other loop is read again under its lock.
  const seen = readById(loops, id);
  if (typeof seen === "object" && "state" in seen && seen.state === "unfinished") {
    if (!old(lstatSync(recordFile(recordFolder(loops, id))).mtimeMs)) return;
  }
  const held = makeAndTake(lockFolder(loops, id));
  if (held === "busy") return;
  const locks = [held];
  try {
    // tidyLoop looks for no link and does not compare the record's id, so the loop is read here before it.
    const read = readById(loops, id);
    let rounds: string[] = [];
    if (read !== "missing") {
      if ("unreadable" in read) return;
      if ("every" in read.start.repeat) {
        const looked = lookInto(loops, id, read, true);
        if ("unreadable" in looked) return;
        locks.push(...looked.locks);
        if (looked.alive.length > 0) return;
        rounds = looked.found;
      }
    }
    const loop = tidyLoop(loops, id, held);
    if (typeof loop === "string" || !old(lastChange(data, project, id, rounds))) return;
    if ("until" in loop.start.repeat && loop.start.options.sandbox === "copy") await copied(loops, id, held);
    else removeOld(recordFolder(loops, id), held, removals);
  } finally {
    for (const lock of locks) lock.release();
  }
}

// The latest change among the loop's record, which must be there, those of its rounds, which one never started has not, and
// its conversation, where that is an ordinary file; a timer loop has none. Throws when the folder of conversations is there but
// cannot be listed, as a link whose place is away: the loop's age is then not known.
function lastChange(data: string, project: string, id: string, rounds: string[]): number {
  const loops = path.join(data, "loops", project);
  const changes = [lstatSync(recordFile(recordFolder(loops, id))).mtimeMs];
  for (const round of rounds) {
    const record = lstatSync(recordFile(roundFolder(loops, id, round)), { throwIfNoEntry: false });
    if (record) changes.push(record.mtimeMs);
  }
  const sessions = path.join(data, "sessions", project); // named as its folder of loops is
  const conversation = listed(sessions, data).find((e) => e.name === `${id}.jsonl`);
  if (conversation?.isFile()) changes.push(lstatSync(path.join(sessions, conversation.name)).mtimeMs);
  return Math.max(...changes);
}

function orNone(names: () => string[]): string[] {
  try {
    return names();
  } catch {
    return [];
  }
}
