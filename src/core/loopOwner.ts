import { lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { constants } from "node:os";
import path from "node:path";
import type { OsLock } from "../memory/oslock.js";
import { type BlockedFor, Ledger } from "./loopLedger.js";
import { lockFolder, makeAndTake, readHolder, recordFolder, roundFolder, roundLockFolder, take, writeHolder } from "./loopLock.js";
import {
  addRow, createRecord, foldersIn, type HandedRow, type LoopHow, type LoopLimits, type LoopState, readLoop, readRound, recordFile,
  type RecordHooks, removeRecord, type RoundHow, type StartRow,
} from "./loopRecord.js";
import type { LimitsSet } from "./loopRules.js";
import { inUse, recordNotWritten } from "./loopText.js";
import { errorText } from "./types.js";

// The owner of a loop, or of one round of a timer loop (release 13a plan, step 8; its R1, R2, R5 and R6): what a process
// has from the moment it takes the lock to the last row it writes. Its finalizer runs once, at finish(), the last thing
// the process does after everything that can spend has ended, or else from the exit handler, where only synchronous work
// is done; a kill alone leaves no ending. The lock is never let go here: the system does it as the process ends.

export interface OwnerOptions {
  // The time used so far, in milliseconds. running() and runningAgain() let its error out, before their row is written.
  time: () => number;
  stop: (reason: BlockedFor) => void; // stops the loop, or the round, once its ledger is blocked
  say: (line: string) => void; // a loop's own line, said in the exit handler too; a round has none
  hooks?: RecordHooks;
}

// How finish() left the record. A loop's: "finished", its record removed (one that could not be is removed by the next
// process to look, tidyLoop); "unfinished", its ending or its time written, or its record kept as it is (keep);
// "neverRan", which leaves none for a first launch, and a resume's as it was; "notWritten", which the owner has said. W20 is for "unfinished" and "notWritten".
export type LoopEnd = "finished" | "unfinished" | "neverRan" | "notWritten";

interface Owner<How, End> {
  folder: string; // the record's
  ledger: Ledger;
  // How it ended, as far as is known: the last one given before the finalizer runs counts. With none given, a loop has
  // only its time saved and so reads as cut off (the user's choice, answers.md item 41), and a round reads as stopped.
  ended(how: How, reason?: string): void;
  finish(): End;
}
export interface LoopOwner extends Owner<LoopHow, LoopEnd> {
  lock: OsLock; // for removeRecord and tidyLoop, which ask for it; never let go
  // Told when a record of the loop cannot be read or gone on with, a round's included: from then on the finalizer reads,
  // writes, removes and says nothing, and gives "unfinished". The ledger is left as it is.
  keep(): void;
}
// Each writes its row and readies the ledger, or throws with the ledger not ready: the loop has then not run.
export type NewLoop = LoopOwner & { running(): void };
export type ResumedLoop = LoopOwner & { runningAgain(limits: LoopLimits): void };
export interface Round extends Owner<RoundHow, Promise<"written" | RoundMessage>> {
  handed: HandedRow;
}

// What a round tells its loop's process over their channel, and its own caller, when its record cannot be written, with
// the error.
export type RoundMessage = { notWritten: string };

// A first launch's owner, its start row written and its ledger not ready. Throws when it cannot be made, and then leaves no
// record it made: a lock another holds is an error here, as the loop's id is new.
export function ownNewLoop(loops: string, start: StartRow, o: OwnerOptions): NewLoop {
  const locked = lockFolder(loops, start.id);
  const lock = makeAndTake(locked);
  if (lock === "busy") throw new Error(inUse(readHolder(locked)));
  writeHolder(locked, "a running loop");
  const folder = recordFolder(loops, start.id);
  const there = lstatSync(folder, { throwIfNoEntry: false });
  try {
    createRecord(loops, start.id, start, o.hooks);
  } catch (err) {
    if (!there) remove(folder, lock);
    throw err;
  }
  const { run, ...owner } = ownerOf(folder, lock, start.limits, () => remove(folder, lock), o);
  return { ...owner, running: () => run("running", start.limits) };
}

// The owner of a loop that has a record already, "busy" when another process holds its lock. Nothing is written to the
// record before runningAgain, nor at the end when that was never reached.
export function ownLoop(loops: string, id: string, o: OwnerOptions): ResumedLoop | "busy" {
  const locked = lockFolder(loops, id);
  const lock = makeAndTake(locked);
  if (lock === "busy") return lock;
  writeHolder(locked, "a running loop");
  const { run, ...owner } = ownerOf(recordFolder(loops, id), lock, {}, () => {}, o);
  return { ...owner, runningAgain: (limits) => run("running again", limits) };
}

// A round's owner, "began" written and its ledger ready; or why the round must not run: its lock's or its record's folder
// is "missing", as is a record handed to a round with another id, another process holds the lock, or the loop's process
// closed the record. Throws when "began" cannot be written.
export function ownRound(loops: string, id: string, round: string, o: Omit<OwnerOptions, "say">): Round | "busy" | "missing" | "closed" {
  const lock = take(roundLockFolder(loops, id, round));
  if (typeof lock === "string") return lock;
  const folder = roundFolder(loops, id, round);
  const state = readRound(folder);
  if (state === "missing" || state.handed.id !== round) return "missing";
  if (state.closed) return "closed";
  const { handed } = state;
  const ledger = ledgerOn(folder, () => ({ ...handed.limits, rounds: handed.rounds || null }), o, 0);
  addRow(folder, { row: "began", pid: process.pid, time: ledger.time() }, o.hooks);
  ledger.ready();
  let ending: { how: RoundHow; reason: string | null } = { how: "stopped", reason: null };
  const end = once((): string | undefined => {
    try {
      addRow(folder, { row: "round ended", ...ending, time: ledger.time() }, o.hooks);
      return undefined;
    } catch (err) {
      return errorText(err);
    }
  });
  return {
    folder,
    ledger,
    handed,
    ended: (how, reason) => (ending = { how, reason: reason ?? null }),
    // Once its ending is written, or its loop's process has been told that it cannot be, the round lets go of the channel,
    // which would keep this process running (R5). In the exit handler neither is done: the missing ending says it.
    async finish() {
      const error = end();
      if (error !== undefined) await tellLoop(error);
      if (process.connected) process.disconnect();
      return error === undefined ? "written" : { notWritten: error };
    },
  };
}

// Tells the loop's process that this round's record cannot be written; done once the message is handed over, or cannot be.
export function tellLoop(error: string): Promise<void> {
  return new Promise((resolve) => {
    if (!process.connected) return resolve();
    process.send!({ notWritten: error } satisfies RoundMessage, undefined, undefined, () => resolve());
  });
}

// A loop found on disk, its lock held by the caller, which gives it to say so: one that never ran, or that is finished,
// has its record removed; any other is given back as it reads, untouched. "missing" when there is no such record. The id is
// compared with the folders' names, as findRecord does, so none can lead to `locks`, to the folder of loops itself or
// through a link. Throws when a record cannot be read, or not removed.
export function tidyLoop(loops: string, id: string, held: OsLock): LoopState | "removed" | "missing" {
  if (id === "locks" || !foldersIn(loops).includes(id)) return "missing";
  const folder = recordFolder(loops, id);
  const state = readLoop(folder);
  if (state === "missing") return removeLeftover(folder) ? "removed" : state;
  if (state.state !== "starting" && state.state !== "finished") return state;
  removeRecord(folder, held);
  return "removed";
}

// Removes a folder a launch killed while making its record left, holding only the first row under its temporary name,
// prompt and all, or one a removal cut short left empty. Any other is left alone, giving false. Each thing is removed by
// its own name, never with what is in it, so anything unexpected makes this throw.
function removeLeftover(folder: string): boolean {
  const temp = `${recordFile(folder)}.tmp`; // createRecord's
  const inside = readdirSync(folder, { withFileTypes: true });
  if (inside.some((e) => e.name !== path.basename(temp) || !e.isFile())) return false;
  if (inside.length > 0) unlinkSync(temp);
  rmdirSync(folder);
  return true;
}

// What a first launch's owner and a resume's share. `neverRan`: what the finalizer does when `run` was never reached.
function ownerOf(folder: string, lock: OsLock, limits: LimitsSet, neverRan: () => void, o: OwnerOptions) {
  let ran = false;
  let kept = false;
  let how: LoopHow | undefined;
  const ledger = ledgerOn(folder, () => limits, o);
  const finish = once((): LoopEnd => {
    if (kept) return "unfinished";
    if (!ran) {
      neverRan();
      return "neverRan";
    }
    try {
      const time = ledger.time();
      let state = readLoop(folder);
      // A timer loop's time can have run out since its last row; it is then saved before the loop is taken as finished
      // (R2), so its record never says otherwise. With no result given it is saved in place of an ending.
      if (!isFinished(state) && (how === undefined || timeIsUp(state, time))) {
        addRow(folder, { row: "time", time }, o.hooks);
        state = readLoop(folder);
      }
      if (isFinished(state)) {
        remove(folder, lock);
        return "finished";
      }
      if (how !== undefined) addRow(folder, { row: "ended", how, time }, o.hooks);
      return "unfinished";
    } catch (err) {
      // Ctrl-C keeps its own exit code.
      if (process.exitCode !== 128 + constants.signals.SIGINT) process.exitCode = 1;
      o.say(recordNotWritten(errorText(err)));
      return "notWritten";
    }
  });
  return {
    folder,
    lock,
    ledger,
    ended: (now: LoopHow) => void (how = now),
    keep: () => void (kept = true),
    finish,
    run(row: "running" | "running again", now: LoopLimits) {
      const time = ledger.time();
      addRow(folder, row === "running" ? { row, time } : { row, limits: now, time }, o.hooks);
      limits = now;
      ran = true;
      ledger.ready();
    },
  };
}

const isFinished = (state: LoopState | "missing") => state !== "missing" && state.state === "finished";
// Whether a timer loop's time has run out; an until-done loop is never finished by it.
const timeIsUp = (state: LoopState | "missing", time: number) =>
  state !== "missing" && "every" in state.start.repeat && time >= (state.limits.time ?? Infinity);

// A ledger on this record. Once it is ready its time and its stop never throw, or a charge would not reach the budget: a
// clock that does gives the last time read, and with a stop that does the ledger still lets nothing more be spent. A
// clock that throws before any reading throws here, as 0 would wipe the time a resumed loop has used, unless `last`
// gives the time to start from: 0 for a round, which has used none.
function ledgerOn(folder: string, limits: () => LimitsSet, o: Omit<OwnerOptions, "say">, last?: number): Ledger {
  return new Ledger({
    add: (row) => addRow(folder, row, o.hooks),
    time: () => {
      try {
        last = o.time();
      } catch (err) {
        if (last === undefined) throw err; // else the last time read stands
      }
      return last;
    },
    stop: (reason) => {
      try {
        o.stop(reason);
      } catch {
        // the ledger is blocked already
      }
    },
    limits,
  });
}

// Removes a record this process owns. One that cannot be removed is left for tidyLoop.
function remove(folder: string, lock: OsLock): void {
  try {
    removeRecord(folder, lock);
  } catch {
    // nothing is lost: its rows say that it never ran, or is finished
  }
}

// Does it once, at the first call or as the process exits, and gives what that gave.
function once<T>(run: () => T): () => T {
  let done: { got: T } | undefined;
  const go = () => {
    process.off("exit", go);
    return (done ??= { got: run() }).got;
  };
  process.on("exit", go);
  return go;
}
