// A writer's merge (release 12b plan, section 5; design, section 2, "Merging back"). Release 12b plan, step 12: one
// file's write into a host folder, in the logged steps the design's "Writing" orders, each row appended to the
// attempt's log (mergeLog.ts) and flushed before the step it names. The file system's part, and the place found as
// apply finds its own, is apply's stagedWrite; this gives it the rows and the fingerprints.
import { type Outcome, type StagedStep, stagedWrite } from "./apply.js";
import { addRow, type Fingerprint, fingerprintOf, sameFingerprint } from "./mergeLog.js";

// One file a merge writes: its path from the target, with "/"; the target's fingerprint the check saw; and the exact
// file to write with the executable bit it must have, or none for a delete.
export interface HostFile {
  path: string;
  expected: Fingerprint;
  source?: { file: string; exec: boolean };
}

// Writes `file` into the host folder `target`, logging to `log` (an attempt's, begun by startLog): the file's row, with
// the check's fingerprint as its "before" and the topmost folder that is missing; the staged file's name (none for a
// delete); the staged file's fingerprint as read back, the "after" (none for a delete). Just before the move, the target
// must still have the fingerprint the check saw, its executable bit included, and the staged file the one just logged,
// a plain file. `folds`: the copy's manifest's ignoresCase. `step`: a test's hook between the steps.
export async function writeHostFile(log: string, target: string, file: HostFile, folds: boolean, step?: (at: StagedStep) => void | Promise<void>): Promise<Outcome> {
  const rel = file.path;
  const read = async (at: string | undefined): Promise<Fingerprint> => (at === undefined ? { kind: "none" } : fingerprintOf(at));
  let after: Fingerprint = { kind: "none" };
  return stagedWrite(target, rel, file.source, folds, {
    announce: (missing) => addRow(log, { row: "file", path: rel, before: file.expected, ...(missing === undefined ? {} : { missing }) }),
    name: (staged) => addRow(log, { row: "staged", path: rel, staged }),
    readBack: async (staged) => {
      after = await read(staged);
      await addRow(log, { row: "after", path: rel, after });
    },
    asChecked: async (at) => sameFingerprint(await read(at), file.expected),
    asRead: async (staged) => after.kind === "file" && sameFingerprint(await fingerprintOf(staged), after),
    ...(step ? { step } : {}),
  });
}
