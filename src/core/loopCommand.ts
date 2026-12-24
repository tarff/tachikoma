import { readdirSync } from "node:fs";
import path from "node:path";
import { recordFolder } from "./loopLock.js";
import { foldersIn, type LoopState, readLoop, recordFile } from "./loopRecord.js";
import { noSuchLoop, sharedName } from "./loopText.js";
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
