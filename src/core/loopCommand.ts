import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { constants } from "node:os";
import path from "node:path";
import type { OsLock } from "../memory/oslock.js";
import { copyOfLoop, when } from "../sandbox/copies.js";
import type { Repaired } from "../sandbox/writerCopy.js";
import { FLAG_NAMES, parseCost, parseRequests, parseTime } from "./budgetText.js";
import { listed } from "./datadir.js";
import { lockFolder, loopsDir, makeAndTake, readHolder, recordFolder } from "./loopLock.js";
import { ownLoop, type OwnerOptions, type ResumedLoop, tidyLoop } from "./loopOwner.js";
import { type LoopLimits, type LoopState, readLoop, recordFile, type StartRow } from "./loopRecord.js";
import { chargeUncounted, hasLimit, localUnderCostAlone, usedUp } from "./loopRules.js";
import {
  carryingOn, copyApplied, copyDiscarded, costAlone, HOW, inUse, limitFigures, lockInUse, LOOP_USAGE, loopInUse, type LoopLimit,
  LOOPS_HEADING, loopRow, mergeOutstanding, mergeUnchecked, NEEDS_LIMIT, NO_LOOPS, noSuchLoop, nothingLeft, onHold, OTHER_LOOP, parseRounds,
  recordNotRead, recordNotWritten, sessionGone, sharedName, unreadRow,
} from "./loopText.js";
import { visible } from "./permissions.js";
import { countLeft, lookInto, loopClock, type LoopClock } from "./timerLoop.js";
import { readOutline, sessionPaths } from "./transcript.js";
import { errorText } from "./types.js";

// The parts of `tachi loop` and `tachi loop resume` (release 13a, the plan of its part 2b). `loops` is the project's folder
// of loops (loopLock.ts, loopsDir), which may be a link, as may any folder above it.

// The form randomUUID() gives, as every loop's id is made (src/cli.tsx).
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// The project's loop ids. A folder with any other name, `locks` among them, or a link is no loop. There are none when the
// project has no folder of loops; one that is there but cannot be listed, as a link whose place is away, throws. The data
// folder is two folders up from it, as loopsDir makes it.
export const loopIds = (loops: string) =>
  listed(loops, path.dirname(path.dirname(loops))).filter((e) => e.isDirectory() && ID.test(e.name)).map((e) => e.name);

// A loop as read; "missing" when there is no record, whatever else its folder holds; or why it cannot be read:
// "anotherLoop" when its first row names another loop, for which the caller has the words, else the error's text.
export type LoopRead = LoopState | "missing" | { unreadable: { error: string } | "anotherLoop" };

// Reads the loop with this id, one of loopIds, whether or not its lock is held. Its record may not be a link; one is
// looked for in any letter case, as on Windows each leads there.
export function readById(loops: string, id: string): LoopRead {
  const folder = recordFolder(loops, id);
  const name = path.basename(recordFile(folder));
  try {
    const link = readdirSync(folder, { withFileTypes: true }).find((e) => e.isSymbolicLink() && e.name.toLowerCase() === name);
    if (link) return { unreadable: { error: `${path.join(folder, link.name)} is a link` } };
    const state = readLoop(folder);
    return state === "missing" || state.start.id === id ? state : { unreadable: "anotherLoop" };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing"; // its folder went
    return { unreadable: { error: errorText(err) } };
  }
}

// The loop the user typed: by its id, whatever its state, else the one unfinished loop with that -n name; or the refusal.
// What was typed is only compared, never joined into a path.
export function findLoop(loops: string, typed: string): { id: string } | { refused: string } {
  const ids = loopIds(loops);
  if (ids.includes(typed)) return { id: typed };
  const named = ids.filter((id) => {
    const loop = readById(loops, id);
    return typeof loop === "object" && "state" in loop && loop.state === "unfinished" && loop.start.name === typed;
  });
  if (named.length > 1) return { refused: sharedName(typed, named) };
  return named[0] ? { id: named[0] } : { refused: noSuchLoop(typed) };
}

// What `tachi loop` prints: a row for each unfinished loop of the project, the one changed longest ago first, or that there
// are none. It writes to no record and counts no round; it only removes what finished loops, and those that never ran, left
// behind. `ids` is for a test: one may be of a loop that went after the folders were listed. Throws only when those cannot be.
export function listLoops(loops: string, ids = loopIds(loops)): string[] {
  const rows = ids.map((id) => rowOf(loops, id)).filter((row) => row !== undefined);
  if (!rows.length) return [NO_LOOPS];
  return [LOOPS_HEADING, ...rows.sort((a, b) => a.at - b.at).map((row) => visible(row.text))];
}

// One loop's row and when its record last changed, 0 when no date can be read; undefined for a loop that is not listed. Its
// lock is tried once, and held while the loop is looked at. When it cannot be taken, for a reason other than being held,
// nobody can say whether the loop is in use: it is then left as it is, with the row of one that cannot be read.
function rowOf(loops: string, id: string): { text: string; at: number } | undefined {
  const folder = recordFolder(loops, id);
  const locked = lockFolder(loops, id);
  let lock: OsLock | "busy" | undefined;
  try {
    lock = makeAndTake(locked);
  } catch {
    // said by its row
  }
  try {
    const loop = typeof lock === "object" ? readHeld(loops, id, lock) : readById(loops, id);
    if (loop === "missing") return undefined;
    let at: Date | undefined;
    try {
      at = lstatSync(recordFile(folder), { throwIfNoEntry: false })?.mtime; // a link's own
      if (!at && !("unreadable" in loop)) return undefined; // it went since it was read, as a loop's does when it finishes
    } catch {
      // the row then has no date
    }
    if (!lock || !at || "unreadable" in loop) return { text: unreadRow(id, at && when(at.toISOString())), at: at?.getTime() ?? 0 };
    const { name, repeat } = loop.start;
    const max = loop.limits.rounds ?? undefined;
    const text = loopRow({
      id,
      name: name ?? undefined,
      ...("until" in repeat ? repeat : { every: { shortest: repeat.every.shortest, longest: repeat.every.longest ?? undefined } }),
      round: Math.min(loop.nextRound, max ?? Infinity), // with all used, the last one
      max,
      how: lock === "busy" ? inUse(readHolder(locked)) : HOW[loop.ended],
      when: when(at.toISOString()),
    });
    return { text, at: at.getTime() };
  } finally {
    if (typeof lock === "object") lock.release();
  }
}

// A loop read by the holder of its lock, a timer loop's rounds looked into. One that finished or never ran, or a folder
// with no record, is tidied and "missing"; what cannot be removed is left for the next list to try. `counting`: the caller
// counts the rounds of an unfinished one next, so they are not looked into.
function readHeld(loops: string, id: string, held: OsLock, counting = false): LoopRead {
  const loop = readById(loops, id); // before tidyLoop, which minds neither a link nor a first row naming another loop
  if (loop !== "missing") {
    if ("unreadable" in loop) return loop;
    try {
      const looked = "every" in loop.start.repeat && !(counting && loop.state === "unfinished") ? lookInto(loops, id, loop) : undefined;
      if (looked && "unreadable" in looked) return { unreadable: { error: looked.unreadable } };
    } catch (err) {
      return { unreadable: { error: errorText(err) } };
    }
    if (loop.state === "unfinished") return loop;
  }
  try {
    tidyLoop(loops, id, held);
  } catch {
    // nothing is lost
  }
  return "missing";
}

// The flags `tachi loop resume` takes, each with its limit and its parser.
const FLAGS = new Map<string, [LoopLimit, (value: string) => number]>([
  ["--max-rounds", ["rounds", parseRounds]],
  [FLAG_NAMES.time, ["time", (value) => parseTime(value, FLAG_NAMES.time)]],
  [FLAG_NAMES.requests, ["requests", (value) => parseRequests(value, FLAG_NAMES.requests)]],
  [FLAG_NAMES.cost, ["cost", (value) => parseCost(value, FLAG_NAMES.cost)]],
]);

// What follows `tachi loop`: nothing, for the list; or `resume`, the loop's name as typed and any of the four limits, each
// once, its value joined to the flag or after it, in the budget's units. Else the refusal, not escaped: the usage line, or
// the flag's own for a value it does not take.
export function loopArgs(args: string[]): "list" | { typed: string; limits: Partial<LoopLimits> } | { refused: string } {
  const [verb, typed, ...rest] = args;
  if (verb === undefined) return "list";
  const usage = { refused: LOOP_USAGE };
  if (verb !== "resume" || typed === undefined || typed.startsWith("-")) return usage;
  const values = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const [, flag, joined] = /^([^=]*)(?:=(.*))?$/s.exec(rest[i]!)!;
    const value = joined ?? rest[++i];
    if (!FLAGS.has(flag!) || values.has(flag!) || value === undefined) return usage;
    values.set(flag!, value);
  }
  const limits: Partial<LoopLimits> = {};
  try {
    for (const [flag, value] of values) {
      const [limit, parse] = FLAGS.get(flag)!;
      limits[limit] = parse(value);
    }
  } catch (err) {
    return { refused: errorText(err) };
  }
  return { typed, limits };
}

// The limits an unfinished loop is carried on with, those typed laid over the ones in force, with the round to run and the
// line that says so; or why they do not let it go on, the first that applies. `time`: what it has used by now; `models`:
// those that take part, for the rule on the cost limit alone. The lines name the loop by its id and are not escaped.
export function resumeLimits(
  loop: LoopState, typed: Partial<LoopLimits>, time: number, models: readonly (string | null | undefined)[],
): { limits: LoopLimits; round: number; line: string } | { refused: string } {
  const { start: { id }, nextRound: round } = loop;
  const limits = { ...loop.limits, ...typed };
  if (!hasLimit(limits)) return { refused: NEEDS_LIMIT };
  const used = { time, cost: loop.used.units, requests: loop.used.requests, rounds: loop.roundsUsed };
  const out = usedUp(limits, { ...used, units: used.cost });
  if (out) {
    const { used: shown, max, example } = limitFigures(out, used[out], limits[out]!);
    return { refused: nothingLeft(id, out, shown, max, example) };
  }
  if (chargeUncounted(limits, loop.used.unknown)) return { refused: onHold(id) };
  const model = localUnderCostAlone(limits, models);
  if (model !== undefined) return { refused: costAlone(FLAG_NAMES.cost, model) };
  return { limits, round, line: carryingOn(id, round, limits.rounds ?? undefined) };
}

// Why an until-done loop cannot be carried on with what is on disk, or undefined when it can: its conversation, then with a
// sandbox that copies the project its copy, which no review may have begun to apply. `loops` is what loopsDir gives. Nothing
// is changed. Only what is seen not to be there is said to be gone; whatever cannot be looked at, as when a folder is a link
// whose place is away, gives the system's own line. The lines name the loop by its id and are not escaped.
export function diskRefusal(loops: string, loop: LoopState): { refused: string } | undefined {
  const { id, options } = loop.start;
  const data = path.dirname(path.dirname(loops)); // spelled as in `loops`, which copyOfLoop compares as text
  try {
    if (!hasConversation(data, loops, id)) return { refused: sessionGone(id) };
    if (options.sandbox !== "copy") return undefined;
    const copy = copyOfLoop(data, loops, id);
    if (typeof copy === "string") return { refused: copyDiscarded(id) };
    // The review's list of what it applied (src/sandbox/apply.ts), in any letter case, as on Windows each leads there.
    const begun = listed(copy.folder, data).some((e) => e.name.toLowerCase() === "applied.jsonl");
    return begun ? { refused: copyApplied(id) } : undefined;
  } catch (err) {
    return { refused: errorText(err) };
  }
}

// Whether the loop's session is there as an ordinary file whose first line names this loop and a project with this folder of
// loops. Throws when that cannot be seen.
function hasConversation(data: string, loops: string, id: string): boolean {
  const sessions = path.join(data, "sessions", path.basename(loops)); // named as its folder of loops is
  if (!listed(sessions, data).find((e) => e.name === `${id}.jsonl`)?.isFile()) return false;
  const { file } = sessionPaths(sessions, id);
  const start = readOutline(file)?.start;
  // Throws for one that cannot be read, which readOutline does not tell from a damaged one; as text, as that reads it.
  if (!start) readFileSync(file, "utf8");
  // A path that is not a full one leads to wherever Tachikoma runs, so it names no project.
  return start?.id === id && path.isAbsolute(start.project) && loopsDir(start.project, data) === loops;
}

// What the merge repair's answer to the holder of a loop's lock (src/sandbox/writerCopy.ts, recoverWriters with `owns`)
// means for carrying the loop on: undefined when its copy is clear, the repair's lines then being the caller's to say as at
// any launch; else the refusal, those lines first. Not escaped.
export function repairRefusal(id: string, { lines, loop }: Required<Repaired>): string[] | undefined {
  if (loop.kind === "clear") return undefined;
  return [...lines, loop.kind === "unknown" ? mergeUnchecked(id, loop.held ? lockInUse(loop.error) : loop.error) : mergeOutstanding(id)];
}

// A take-over refused: the lines to say, of which there can be none, and the exit code.
export type Refusal = { refused: string[]; code: number };
// A loop taken over, ready to run again: its owner, its record as read last, a timer loop's clock, the limits it goes on
// with, the round to run, and the line to say once "running again" is written.
export interface TakenOver {
  owner: ResumedLoop;
  loop: LoopState;
  clock?: LoopClock;
  limits: LoopLimits;
  round: number;
  line: string;
}
// What the launch hands in. For a timer loop only: `count`, which counts the rounds left behind and gives the loop's clock, set
// by the record after that, or why the record cannot be read, or its own refusal, `limit` being the time limit there will
// be; and `models`, those its next round will use.
export interface TakeOver {
  owner: OwnerOptions;
  count: (loop: LoopState, limit: number | null) => Promise<{ clock: LoopClock } | { unreadable: string } | Refusal>;
  models: (start: StartRow) => readonly (string | undefined)[];
}

// Takes over the loop the user typed, to be carried on with the limits typed (loopArgs): matched, its lock taken, its record
// read under it, its rounds counted or what it needs on disk looked at, then its limits. Never throws. Every line it gives is
// escaped, whichever part it is from. Its record is changed by the count alone, but for one tidied away. The lock is held from
// here until the process ends, so after a refusal too the launch ends.
export async function takeOver(
  loops: string, { typed, limits }: { typed: string; limits: Partial<LoopLimits> }, { owner: given, count, models }: TakeOver,
): Promise<TakenOver | Refusal> {
  const refuse = (lines: string[], code = 1): Refusal => ({ refused: lines.map((line) => visible(line)), code });
  try {
    const found = findLoop(loops, typed);
    if ("refused" in found) return refuse([found.refused]);
    const { id } = found;
    const owner = ownLoop(loops, id, given);
    if (owner === "busy") return refuse([loopInUse(id, readHolder(lockFolder(loops, id)))]);
    const notRead = (error: string) => {
      owner.keep();
      return refuse([recordNotRead(id, error)]);
    };
    const read = (): LoopState | Refusal => {
      const loop = readHeld(loops, id, owner.lock, true);
      if (loop !== "missing" && "unreadable" in loop) return notRead(loop.unreadable === "anotherLoop" ? OTHER_LOOP : loop.unreadable.error);
      // tidyLoop gives an unfinished one back untouched, but "missing" when its folder has become a link.
      return loop === "missing" || tidyLoop(loops, id, owner.lock) === "missing" ? refuse([noSuchLoop(typed)]) : loop;
    };
    let loop = read();
    if ("refused" in loop) return loop;
    let clock: LoopClock | undefined;
    if ("every" in loop.start.repeat) {
      const counted = await count(loop, { ...loop.limits, ...limits }.time);
      if ("unreadable" in counted) return notRead(counted.unreadable);
      if ("refused" in counted) return refuse(counted.refused, counted.code);
      clock = counted.clock;
      loop = read(); // as the count left it, which can have finished it
      if ("refused" in loop) return loop;
    } else {
      const gone = diskRefusal(loops, loop);
      if (gone) return refuse([gone.refused]);
    }
    const { lead, fallback, worker, judge } = loop.start.options;
    const got = resumeLimits(loop, limits, clock?.time() ?? loop.used.time, clock ? models(loop.start) : [lead, fallback, worker, judge]);
    if ("refused" in got) return refuse([got.refused]);
    return { owner, loop, clock, ...got, line: visible(got.line) };
  } catch (err) {
    return refuse([errorText(err)]);
  }
}

// takeOver's `count`: counts the rounds a timer loop's process left behind, each once, and gives the loop's clock set by the
// record after that. `limit`: the time limit there will be; `launched`: when this process was. A round that is still stopping is
// waited for, with nothing said; a Ctrl-C ends that wait, and only the wait, what is not counted yet being left for the next time.
export async function countRounds(
  loops: string, { start, used }: LoopState, limit: number | null, launched: number,
): ReturnType<TakeOver["count"]> {
  const { id, options: { timeCounts: counts } } = start;
  const clock = loopClock({ counts, held: used.time, limit, launched });
  const wait = new AbortController();
  const stop = () => wait.abort();
  process.on("SIGINT", stop);
  try {
    const left = await countLeft(loops, id, () => (counts === "working" ? counts : clock.time()), wait.signal);
    if ("unreadable" in left) return left;
    if (left.cut === "stopped") return { refused: [], code: 128 + constants.signals.SIGINT };
    if (left.cut) return { refused: [recordNotWritten(left.cut.notWritten)], code: 1 };
    clock.read(left.loop);
    return { clock };
  } finally {
    process.off("SIGINT", stop);
  }
}
