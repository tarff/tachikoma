// One writer's life (release 12b plan, section 5): its copy, its session, what happens to the copy when the session
// ends, and keeping or removing the copy. Step 18 builds the copy (step 7's, on the host: the sandbox is off), hands the
// copy of a finished writer to the kit's merge, and keeps or removes the copy after; the steps after it add the merge
// itself (step 20), its stops (step 21) and a writer's container (step 26). Tasks (tasks.ts) holds the writer's place and
// runs its session.
import { mkdir } from "node:fs/promises";
import { withLock } from "../auth/lock.js";
import { changes } from "../sandbox/changes.js";
import type { Manifest } from "../sandbox/snapshot.js";
import { keep, removeWriter, writerCopy, writerLock, type WriterRecord } from "../sandbox/writerCopy.js";
import type { Tool } from "../tools/tool.js";
import { errorText } from "./types.js";
import { copyWhy } from "./writerText.js";

// A writer's copy, as writerCopy made it: its folder `writers/<session>/<tN>/`, the manifest still under its holding
// name, base/, work/ and its record.
export interface WriterCopy { folder: string; manifest: Manifest; base: string; work: string; record: WriterRecord }

// What a writer needs from the launch (the plan's section 5, "the kit"), given to Tasks once (TasksOptions.kit): `folder`,
// the folder the lead works in on the host, which a writer's copy is taken from; `data`, the data folder its copy is made
// in; `session`, read at each writer's start, naming `writers/<session>/`; `tools`, a writer's own tools (WRITER_TOOLS,
// and memory_search while memory is on), and `instructions`, the instruction files' text that follows W63 in its prompt;
// and `merge`, what happens to a finished writer's copy, given the writer's answer: the text the lead gets, and whether
// the copy is kept for `tachi review` (A13). Steps 20 to 26 add the rest the plan names.
export interface Kit {
  folder: string;
  data: string;
  session: () => string;
  tools: Tool[];
  instructions: string;
  merge(copy: WriterCopy, answer: string): Promise<{ text: string; keep: boolean }>;
}

// The writer's copy, once it has its place, or why it could not be made, in W72's words. The data folder is made first,
// as writerCopy reads its free space and refuses when it is not there yet (step 10's note); one that cannot be made is a
// copy that cannot be made, in W72's words with its error's, one full stop dropped as writerCopy drops it (step 18's
// review). A stop is thrown on.
export async function copyFor(kit: Kit, writer: { id: string; description: string }, signal: AbortSignal): Promise<WriterCopy | { refused: string }> {
  try {
    await mkdir(kit.data, { recursive: true, mode: 0o700 });
  } catch (err) {
    return { refused: copyWhy(errorText(err).replace(/\.$/, "")) };
  }
  return writerCopy(kit.folder, { session: kit.session(), id: writer.id, description: writer.description }, kit.data, { signal });
}

// The end of a writer, its session over: a finished one's copy (`answer` given) goes to the kit's merge, whose text the
// lead gets in place of the answer; a stopped or failed one is never merged, and its copy is kept while it holds changes
// (A13). Then, under the copy's own lock (writerLock, so a writer merging into this copy finishes first, A24), a kept copy
// gets its final name, from when `tachi review` lists it (A19), and any other is removed. Either failing leaves the copy
// under its holding name, never listed, for a later launch to settle (step 31), as writerCopy leaves a failed removal.
export async function finish(kit: Kit, copy: WriterCopy, answer: string | undefined): Promise<string | undefined> {
  let text: string | undefined;
  let kept: boolean;
  if (answer === undefined) kept = await holdsChanges(copy);
  else ({ text, keep: kept } = await kit.merge(copy, answer));
  await withLock(writerLock(copy.folder), () => (kept ? keep(copy.folder) : removeWriter(copy.folder))).catch(() => {});
  return text;
}

// Whether work/ differs from the copy as it was taken, by copy mode's comparison (changes.ts); one that cannot be read is
// kept, so nothing the writer made is lost unseen.
async function holdsChanges(copy: WriterCopy): Promise<boolean> {
  try {
    return (await changes(copy.manifest, copy.work)).changes.length > 0;
  } catch {
    return true;
  }
}
