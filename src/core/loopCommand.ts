import { lstatSync, readdirSync } from "node:fs";
import path from "node:path";
import type { OsLock } from "../memory/oslock.js";
import { when } from "../sandbox/copies.js";
import { lockFolder, makeAndTake, readHolder, recordFolder } from "./loopLock.js";
import { tidyLoop } from "./loopOwner.js";
import { foldersIn, type LoopState, readLoop, recordFile } from "./loopRecord.js";
import { HOW, inUse, LOOPS_HEADING, loopRow, NO_LOOPS, noSuchLoop, sharedName, unreadRow } from "./loopText.js";
import { visible } from "./permissions.js";
import { lookInto } from "./timerLoop.js";
import { errorText } from "./types.js";

// The parts of `tachi loop` and `tachi loop resume` (release 13a, the plan of its part 2b). `loops` is the project's folder
// of loops (loopLock.ts, loopsDir), which may be a link, as may any folder above it.

// The form randomUUID() gives, as every loop's id is made (src/cli.tsx).
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// The project's loop ids. A folder with any other name, `locks` among them, or a link is no loop.
export const loopIds = (loops: string) => foldersIn(loops).filter((name) => ID.test(name));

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
    const at = changedAt(recordFile(folder));
    const loop = typeof lock === "object" ? readHeld(loops, id, lock) : readById(loops, id);
    if (loop === "missing") return undefined;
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
// with no record, is tidied and "missing"; what cannot be removed is left for the next list to try.
function readHeld(loops: string, id: string, held: OsLock): LoopRead {
  const loop = readById(loops, id); // before tidyLoop, which minds neither a link nor a first row naming another loop
  if (loop !== "missing") {
    if ("unreadable" in loop) return loop;
    try {
      const looked = "every" in loop.start.repeat ? lookInto(loops, id, loop) : undefined;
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

// When a loop's record last changed, a link's own date; undefined when it is not there or cannot be asked.
function changedAt(file: string): Date | undefined {
  try {
    return lstatSync(file, { throwIfNoEntry: false })?.mtime;
  } catch {
    return undefined;
  }
}
