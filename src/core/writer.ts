// One writer's life (release 12b plan, section 5): its copy, its session, what happens to the copy when the session
// ends, and keeping or removing the copy. Step 18 builds the copy (step 7's, on the host: the sandbox is off), hands the
// copy of a finished writer to the kit's merge, and keeps or removes the copy after; the steps after it add the merge
// itself (step 20), its stops (step 21) and a writer's container (step 26). Tasks (tasks.ts) holds the writer's place and
// runs its session.
import { realpathSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { withLock } from "../auth/lock.js";
import type { Executor } from "../exec/executor.js";
import type { Workspace } from "../exec/workspace.js";
import type { McpBox } from "../mcp/box.js";
import { protectedPart } from "../safety/protected.js";
import { changes } from "../sandbox/changes.js";
import type { ClaudeBox, ClaudeBoxTask } from "../sandbox/claudeBox.js";
import { isBinary } from "../sandbox/diff.js";
import { type BackupsFor, backupsPlace, checkMerge, type MergePlan, type Planned, type Target, writeMerge, type Written } from "../sandbox/merge.js";
import { inMergeLock } from "../sandbox/mergeLock.js";
import { addRow, type LogRecord } from "../sandbox/mergeLog.js";
import type { Manifest } from "../sandbox/snapshot.js";
import { heldChild, keep, keptCopies, removeWriter, writerCopy, writerLock, type WriterRecord } from "../sandbox/writerCopy.js";
import type { Place } from "../tools/files.js";
import type { Tool } from "../tools/tool.js";
import { type Action, Declined, type MergeChanges, type Own, type Owner, type PermissionGate, StoppedFirst, visible } from "./permissions.js";
import type { Ending } from "./checkpoints.js";
import type { Recording, Recordings } from "./session.js";
import { errorText } from "./types.js";
import {
  conflictOff,
  conflictOn,
  COPY_KEPT,
  copyWhy,
  judgeRefused,
  judgeSummary,
  LEFT_OUT,
  merged,
  mergeNotUndone,
  type Merging,
  mergeQuestion,
  NOT_MERGED,
  notMerged,
  nothingChanged,
  nothingMerged,
  notReadForJudge,
  notUndoneWhy,
  otherHalf,
  protectedQuestion,
  undoneWhy,
  type WRITER_STATES,
} from "./writerText.js";

// A writer's copy, as writerCopy made it: its folder `writers/<session>/<tN>/`, the manifest still under its holding
// name, base/, work/ and its record.
export interface WriterCopy { folder: string; manifest: Manifest; base: string; work: string; record: WriterRecord }

// What a writer needs from the launch (the plan's section 5, "the kit"), given to Tasks once (TasksOptions.kit): `folder`,
// the folder the lead works in on the host, which a writer's copy is taken from; `data`, the data folder its copy is made
// in; `session`, read at each writer's start, naming `writers/<session>/`; `tools`, a writer's own tools (WRITER_TOOLS,
// and memory_search while memory is on), and `instructions`, the instruction files' text that follows W63 in its prompt;
// and `merge`, what happens to a finished writer's copy, given the writer's answer: the text the lead gets, and whether
// the copy is kept for `tachi review` (A13). Steps 20 to 26 add the rest the plan names. Step 20: `merge` is given the
// writer too (Merger), and its text may depend on whether the copy really was kept (finish); `kept`, told of a copy
// kept for review, whose work/ and conflicts/ the lead may then read (keptPlaces). `copy`: in copy mode, the session copy's
// name, the launch's id, which a resumed conversation's id is not, recorded with each copy taken from that copy (Codex's
// review, answer 130).
export interface Kit {
  folder: string;
  data: string;
  session: () => string;
  copy?: string;
  tools: Tool[];
  instructions: string;
  merge(copy: WriterCopy, answer: string, writer: Merger): Promise<{ text: string | ((kept: boolean) => string); keep: boolean }>;
  kept?(copy: WriterCopy): void;
  box?: BoxKit;
}

// Release 12b plan, step 26: with the sandbox live or copy, what a writer's container needs (cli.tsx gives it): `lead`, the
// lead's box's workspace, through which a writer's copy is taken (step 9, in step 25b's batched form), as `folder` is the
// folder that box runs over; `shell`, the shell the shell tool names; `start`, a writer's own box over its copy's work/
// (writerBox.ts), or why it could not start, in W72's words, and whether no box is left. Step 27: `fits`, whether one more
// writer's box may start beside `running` writers' boxes (writerBox.ts, writerFits). Release 12c plan, step 15:
// `claude`, a Claude Code task's own box (claudeBox.ts), or why it was not started, and whether no box is left; given
// by cli.tsx, and required, so a box kit without it fails the type check, as a Claude Code task must never run on the
// host with the sandbox on (step 16's review, answer 41).
export interface BoxKit {
  lead: Workspace;
  shell: string;
  start(copy: WriterCopy, id: string): Promise<WriterBox | { refused: string; gone: boolean }>;
  fits(running: number): boolean;
  claude(task: ClaudeBoxTask, id: string): Promise<ClaudeBox | { refused: string; gone: boolean }>;
}

// A writer's running box: its commands' executor, its workspace on /work, and its stop, which gives whether the box is known
// gone (DockerExecutor.stop; step 17). Step 29: `mcp`, the box as its own MCP servers are started in it (Servers.writer):
// its id, its state and Docker, and a test's stand-in docker program; none in a test's stand-in box that starts none.
export interface WriterBox {
  executor: Executor;
  workspace: Workspace;
  stop(): Promise<boolean>;
  mcp?: Omit<McpBox, "kind">;
}

// The writer a merge is for (step 20): its id and description, its W76 state to set (none: its session's own line),
// and what the judge is handed after the lead's calls, its session's own calls (Own). `signal`: the writer's stop that
// cancels its merge (step 21; Tasks): its own stop, Esc in a turn that waits for it and the window's close, never a
// spending limit's stop (A22). `stopped`: called when the user stops the merge at its own question (Ctrl-C), just before it
// is cancelled (release 13a plan-stage2c, piece 5a: a loop's round, whose loop that ends). `merged`: called once every one
// of its changes is written, none left out (piece 10a: a round stopped meanwhile says so).
export interface Merger {
  id: string;
  description: string;
  stage(state?: keyof typeof WRITER_STATES): void;
  own?: Own;
  signal?: AbortSignal;
  stopped?: () => void;
  merged?: () => void;
}

// A kept copy's folders the lead's file tools may read and never write (step 6's places; step 20): its work/ and its
// conflicts/, both inside the data folder.
export const keptPlaces = (copy: { folder: string }): Place[] => [
  { path: path.join(copy.folder, "work"), write: false },
  { path: path.join(copy.folder, "conflicts"), write: false },
];

// With the sandbox off, the lead's places among kept writer copies (`places`, its workspace's): only those of the
// conversation open now (`current`; Codex's review, answer 130). `kept`: a copy just kept, added when it is that
// conversation's (its folder, writers/<session>/<tN>/); `switched`: the window switched to conversation `id`, the places
// then its kept copies, listed afresh, none when the listing cannot be read or the window has switched again meanwhile.
export function leadKept(places: Place[], data: string, current: () => string) {
  return {
    kept: (copy: { folder: string }) => {
      if (path.basename(path.dirname(copy.folder)) === current()) places.push(...keptPlaces(copy));
    },
    switched: async (id: string) => {
      places.length = 0;
      const found = await keptCopies(id, data).catch(() => []);
      if (current() === id) places.push(...found.flatMap(keptPlaces));
    },
  };
}

// The writer's copy, once it has its place, or why it could not be made, in W72's words. The data folder is made first,
// as writerCopy reads its free space and refuses when it is not there yet (step 10's note); one that cannot be made is a
// copy that cannot be made, in W72's words with its error's, one full stop dropped as writerCopy drops it (step 18's
// review). A stop is thrown on. Release 12b plan, step 24: a nested writer's (`writer.parent`, its parent's id) is taken
// from `from`, its parent's copy's work/, and its record names its parent. Step 26: `box`, the box running over `from`
// (the lead's, or a nested writer's parent's), through which alone the copy is taken.
export async function copyFor(
  kit: Kit,
  writer: { id: string; description: string; parent?: string },
  signal: AbortSignal,
  from = kit.folder,
  box?: Workspace,
): Promise<WriterCopy | { refused: string }> {
  try {
    await mkdir(kit.data, { recursive: true, mode: 0o700 });
  } catch (err) {
    return { refused: copyWhy(errorText(err).replace(/\.$/, "")) };
  }
  const { id, description, parent } = writer;
  return writerCopy(from, { session: kit.session(), id, description, ...(parent === undefined ? {} : { parent }), ...(kit.copy === undefined ? {} : { copy: kit.copy }) }, kit.data, {
    signal,
    ...(box ? { box } : {}),
  });
}

// The end of a writer, its session over: a finished one's copy (`answer` given) goes to the kit's merge, whose text the
// lead gets in place of the answer; a stopped or failed one is never merged, and its copy is kept while it holds changes
// (A13). Then, under the copy's own lock (writerLock, so a writer merging into this copy finishes first, A24), a kept copy
// gets its final name, from when `tachi review` lists it (A19), and any other is removed. Either failing leaves the copy
// under its holding name, never listed, for a later launch to settle (step 31), as writerCopy leaves a failed removal.
// A merge's text that says whether the copy is kept is given whether it really was (step 18's review, F3); a copy meant
// to be kept is the kit's to tell (kept), its folders there whatever its name. A stopped or failed writer's text is W71,
// `why` saying which (step 21), for the lead after its own words. Release 12b plan, step 24: a nested writer's copy is
// merged by `nested.merge`, into its parent's copy, and its keep or removal takes its parent's lock first (A24), whose
// folder is `nested.parent`, so its parent's record, which keep reads, is there throughout; kept, its parent is told
// too (`nested.kept`; answer 66).
export async function finish(
  kit: Kit,
  copy: WriterCopy,
  answer: string | undefined,
  writer: Merger,
  why: string = NOT_MERGED.stopped,
  nested?: { merge: Kit["merge"]; parent: string; kept: (copy: WriterCopy) => void },
): Promise<string> {
  let text: string | ((kept: boolean) => string);
  let kept: boolean;
  if (answer === undefined) {
    kept = await holdsChanges(copy);
    text = (kept: boolean) => nothingMerged(writer.id, why, kept);
  } else ({ text, keep: kept } = await (nested ? nested.merge(copy, answer, writer) : kit.merge(copy, answer, writer)));
  // One not kept is left held while a copy of a writer it started is still held (a box not confirmed gone), as that
  // child's keep reads its record; settle removes it once the child is settled (Codex's review, answer 130).
  const own = () =>
    withLock(writerLock(copy.folder), async () => {
      if (kept) await keep(copy.folder);
      else if (!(await heldChild(copy.folder, copy.record.id))) await removeWriter(copy.folder);
    });
  const ended = await (nested ? withLock(writerLock(nested.parent), own) : own()).then(
    () => true,
    () => false,
  );
  if (kept) kit.kept?.(copy);
  if (kept) nested?.kept(copy);
  return typeof text === "function" ? text(kept && ended) : text;
}

// Release 12b plan, step 26: a copy whose writer's box could not start, nothing left running over it, removed as finish
// removes one: under its own lock, a nested writer's parent's first (`parent`, that copy's folder; A24).
export function dropCopy(copy: WriterCopy, parent?: string): Promise<void> {
  const own = () => withLock(writerLock(copy.folder), () => removeWriter(copy.folder));
  return parent === undefined ? own() : withLock(writerLock(parent), own);
}

// What the real merge needs from the launch (step 20; cli.tsx gives it with the sandbox off): the lead's gate, the folder
// merged into on the host and the data folder its lock is kept in, W73's and W74's `where`, the call that tells the
// lead's session files changed (its index and file-change hooks; Session.filesMayHaveChanged), and `say`, a grey line to
// the user (W78 while another process holds the lock, W80). `record` (step 22; Session.recordMergeMany, the fast-merge
// plan, step 8), asked as the merge is written: every file's record for Restore code at once, as the lead's own writes
// are recorded, its answers ending at a file refused, or none. `backups` (step 24):
// where the backups go when `folder` is not the project (A4), a parent writer's copy's beside that copy; by default the
// project's own .tachikoma. `box` (step 26): the box running over `folder` (the lead's, or a nested writer's parent's),
// through which alone the merge reads and writes it (step 16's box target), its files recorded by their paths there.
export interface MergeInto {
  gate: PermissionGate;
  folder: string;
  data: string;
  where: string;
  filesChanged: () => void;
  say: (line: string) => void;
  record?: () => ((abs: string[]) => Promise<Recordings>) | undefined;
  backups?: BackupsFor;
  box?: Workspace;
}

// Release 12b plan, step 20: the real merge of a finished writer's copy into the folder it was taken from, on the host.
// With no change, W68, and the copy removed. Otherwise the copy is checked (step 15), each changed file's protected part
// from the gate's protection as it is at that check; decided (step 19) with no lock held, the writer's W76 state saying
// a question is open, under an owner of the merge's own; then, under the folder's merge lock (`waiting to merge`), the
// gate's version is compared with the one decided under and the copy checked again (`checking the merge`): a change of
// either lets the lock go and decides again from the fresh check, so nothing is asked with the lock held; else it is
// written (`writing the merge`, step 16) in the same hold of the lock. The lead gets the answer, then W66 and W67, and
// its session is told files changed; a conflict keeps the copy (W69); a refusal, a cancelled merge, a failed write or a
// failed check gives W71, the copy kept while it holds changes. Nothing thrown: any failure is W71's `it failed`.
// Step 21 (the design, "When a merge can no longer be stopped"; A22): the writer's stop (`w.signal`) stops the merge's
// own owner, so while it decides, waits for the lock or checks, the merge is cancelled with nothing written (W71's
// `the merge was cancelled before anything was written`) and the copy kept; a check under way is handed the stop and
// waited for to its next look, copy or write (merge.ts, checkMerge), so it writes nothing more into the writer's
// conflicts/ and its scratch is gone before the copy is kept (step 21's review). Once writing has begun nothing
// cancels it: it finishes, or undoes itself. Step 22: as writing begins, under the lock, its files are recorded for
// Restore code (recorded), and told after how the write ended. Step 26: with `m.box`, the target is that box's folder,
// read and written only through it (no host read of `m.folder`), its files' protected parts and records by their /work
// paths; a conflict gives W70, each text conflict's markers read from the writer's own conflicts/ (its box gone by then),
// as the lead cannot read the copy's folders through its box.
export async function mergeCopy(copy: WriterCopy, answer: string, w: Merger, m: MergeInto): Promise<{ text: string | ((kept: boolean) => string); keep: boolean }> {
  const { id, description } = w;
  const after = (line: string) => `${answer}\n\n${line}`;
  const notAt = async (why: string) => ({ text: (kept: boolean) => after(nothingMerged(id, why, kept)), keep: await holdsChanges(copy) });
  const stop = new AbortController();
  const owner: Owner = { name: `${id} (${description})`, signal: stop.signal, stop: () => (w.stopped?.(), stop.abort()), id };
  const cancel = () => stop.abort();
  if (w.signal?.aborted) cancel();
  else w.signal?.addEventListener("abort", cancel, { once: true });
  let writing = false;
  try {
    if ((await changes(copy.manifest, copy.work)).changes.length === 0) return { text: after(nothingChanged(id)), keep: false };
    const box = m.box;
    const root = box ? box.root : realpathSync.native(m.folder);
    const join = (rel: string) => (box ? path.posix.join(root, rel) : path.join(root, ...rel.split("/")));
    const target: Target = box ? { box } : { host: m.folder };
    const protectedOf = (rel: string) => {
      const { hooks, files } = m.gate.protection;
      return protectedPart(root, join(rel), hooks, files, process.platform, copy.manifest.ignoresCase);
    };
    const check = () => checkMerge(copy, target, { protectedOf, signal: stop.signal });
    const session = path.basename(path.dirname(copy.folder));
    const shown: MergeChanges = { session, folder: copy.folder, manifest: copy.manifest, protection: m.gate.protection };
    let plan = await check();
    for (;;) {
      const decided = await decide(plan, {
        gate: m.gate,
        ...(w.own ? { own: w.own } : {}),
        owner,
        writer: { id, description },
        where: m.where,
        changes: shown,
        asking: (open) => w.stage(open ? "answer" : undefined),
      });
      if (decided.kind === "conflict") {
        const list = decided.conflicts.map((c) => ({ path: c.path, ...(c.mark ? { mark: c.mark } : {}) }));
        if (box) {
          const texts: { path: string; markers: string }[] = [];
          for (const c of decided.conflicts) if (c.markers !== undefined) texts.push({ path: c.path, markers: await readFile(c.markers, "utf8") });
          return { text: after(conflictOn(id, list, texts)), keep: true };
        }
        return { text: (kept: boolean) => after(conflictOff(id, list, copy.work, path.join(copy.folder, "conflicts"), kept)), keep: true };
      }
      if (decided.kind === "none") return await notAt(decided.why);
      // Every changed file left out: nothing written, the copy kept and the lead told so after W67 (answer 53).
      if (decided.write.length === 0) return { text: (kept: boolean) => after(`${notMerged(decided.leftOut)}${kept ? COPY_KEPT : ""}`), keep: true };
      w.stage("toMerge");
      const got = await inMergeLock(
        m.folder,
        async (): Promise<{ again: MergePlan } | { written: Written }> => {
          w.stage("checking");
          const fresh = await check();
          if (m.gate.version !== decided.version || fresh.stamp !== decided.stamp || fresh.conflicts.length) return { again: fresh };
          stop.signal.throwIfAborted(); // the last point a stop cancels it (step 21)
          writing = true;
          w.stage("writing");
          const told = await recorded(m.record?.(), join, decided.write);
          if ("refused" in told) return { written: { kind: "refused", why: told.refused } };
          const backups = backupsPlace(m.backups ?? { kind: "project", project: m.folder }, session, id);
          const written = await writeMerge(copy, target, m.folder, { ...fresh, write: decided.write }, { backups, records: told.records });
          told.ended(written);
          // Its records taken back as it ended, so a launch after the session has ended takes none back again (release
          // 12b plan, step 31; answer 112; writerCopy.ts, takeBackRecords).
          if (written.kind === "undone" && told.records.length) await addRow(written.log, { row: "taken" }).catch(() => {});
          return { written };
        },
        { data: m.data, say: m.say, signal: stop.signal },
      );
      w.stage(undefined);
      if ("again" in got) {
        plan = got.again;
        continue;
      }
      const written = got.written;
      if (written.kind === "done") {
        if (!decided.leftOut.length) w.merged?.();
        m.filesChanged();
        const left = decided.leftOut.length ? `\n${notMerged(decided.leftOut)}` : "";
        const files = decided.write.map((f) => ({ path: f.path, how: f.how }));
        return { text: after(`${merged(id, files)}${left}`), keep: false };
      }
      if (written.kind === "refused") return await notAt(undoneWhy(written.why));
      if (written.kind === "undone") {
        return await notAt(undoneWhy(written.error));
      }
      m.filesChanged();
      m.say(mergeNotUndone(id, m.folder, written.notPut));
      return await notAt(notUndoneWhy(written.undoError));
    }
  } catch (err) {
    w.stage(undefined);
    if (stop.signal.aborted && !writing) return await notAt(NOT_MERGED.cancelled);
    return await notAt(NOT_MERGED.failed);
  } finally {
    w.signal?.removeEventListener("abort", cancel);
  }
}

// Release 12b plan, step 22: a merge's files recorded for Restore code as the lead's own writes are (`record`,
// Session.recordMergeMany, all asked in one call: the fast-merge plan, step 8), each announced, with its copy from before
// as the lead's first change of a file under a prompt takes one, before anything is written. A record refused, as no
// record could be kept anywhere (release 9's Q20 (a)), takes back those already announced and refuses the merge with
// nothing written, as the lead's own write is refused.
// Once written (`ended`): each file's "after", its hash and executable bit, or no file for a delete; for a merge undone,
// a file the undo put back as it was is taken back, as a write that never began is, and a file the undo had to leave
// alone, or every file when the undo itself failed, gets no "after", its fingerprint not known, as after a write that
// threw. Nothing is recorded without `record`. `records`: each file's record, as announced, for the merge's log to name
// (release 12b plan, step 31; answers 110 and 111). The fast-merge plan, step 10c: when the recorder offers `endAll`,
// both the take-back after a refusal and the endings after the write go through it in one call; otherwise each file is
// told by itself, as before.
async function recorded(
  record: ((abs: string[]) => Promise<Recordings>) | undefined,
  join: (rel: string) => string,
  files: Planned[],
): Promise<{ refused: string } | { records: LogRecord[]; ended(written: Written): void }> {
  const told: { f: Planned; r: Recording }[] = [];
  const got: Recordings = record ? await record(files.map((f) => join(f.path))) : [];
  for (const [k, r] of got.entries()) {
    const f = files[k]!;
    if (r.refused !== undefined) {
      if (got.endAll) got.endAll(told.map(() => "never"));
      else for (const t of told) t.r.ended("never");
      return { refused: r.refused };
    }
    told.push({ f, r });
  }
  return {
    records: told.flatMap(({ f, r }) => (r.change ? [{ path: f.path, record: r.change }] : [])),
    ended: (written) => {
      const how = (f: Planned): Ending => {
        if (written.kind === "done") return f.source ? { sha256: f.source.sha256, exec: f.source.exec } : { sha256: null };
        if (written.kind === "refused" || (written.kind === "undone" && !written.changed.includes(f.path))) return "never";
        return "threw";
      };
      if (got.endAll) got.endAll(told.map(({ f }) => how(f)));
      else for (const { f, r } of told) r.ended(how(f));
    },
  };
}

// The merge's decisions (release 12b plan, step 19; design, section 2, "Merging back", step 1's table), from a checked
// plan (merge.ts, checkMerge) and the lead's gate, all made with no lock held, so nothing waiting for the user or the
// judge holds up the lead. A plan that holds a conflict asks nothing and nothing merges ("conflict"); a target file with
// another name is one (A21), so it is never offered as a protected file. Otherwise, by the mode in force:
// - ask: one question (W73) naming the subagent and listing every file, protected ones marked; a no, or -p's refusal,
//   merges nothing ("none", with W71's why);
// - project: ordinary files unasked; one question (W74) for the protected ones, whose no leaves those out;
// - auto: ordinary files unasked; the judge decides each protected file (W75), its refusal, or its answer that it could
//   not be asked (judge.ts, a spending stop), leaving that file out with its own words; while auto is paused, the
//   protected files left are put to the user in one W74 question, with the pause's line (the gate's);
// - never: ordinary files unasked; protected ones left out.
// With -p, a protected file that would be asked is left out. The questions go through the lead's gate (A12), made for
// `owner`, the merge's, whose stop is the merge's own and not the writer's model work's (A22): a spending stop that ended
// the model work leaves them open, and the merge's stop cancels the decisions. The judge is handed the writer's calls
// after the lead's (`own`). A "merge" records the gate's version it was decided under and the plan's stamp, for the
// check under the lock (step 20); a change of the mode or the rules while the judge is out decides again from the start.
export type Decided =
  | { kind: "conflict"; conflicts: MergePlan["conflicts"] }
  | { kind: "none"; why: string }
  | { kind: "merge"; write: Planned[]; leftOut: { path: string; why: string }[]; version: number; stamp: string };

// `where`: W73's and W74's; `changes`: the copy each question's changes key shows (step 20); `asking`: told when a
// question opens (true) and when it is answered (false), for W76's `waiting for your answer to merge` (step 20).
export interface Deciding {
  gate: PermissionGate;
  own?: Own;
  owner: Owner;
  writer: { id: string; description: string };
  where: string;
  changes?: MergeChanges;
  asking?: (open: boolean) => void;
}

export async function decide(plan: MergePlan, o: Deciding): Promise<Decided> {
  if (plan.conflicts.length) return { kind: "conflict", conflicts: plan.conflicts };
  const gate = o.gate.for(o.owner, o.own);
  for (;;) {
    const decided = await decideOnce(plan, gate, o);
    if (decided) return decided;
  }
}

// One round of decide's decisions under the version in force at its start; undefined when that changed before or while
// the judge decided a file, so decide starts again.
async function decideOnce(plan: MergePlan, gate: PermissionGate, o: Deciding): Promise<Decided | undefined> {
  const cancelled: Decided = { kind: "none", why: NOT_MERGED.cancelled };
  const stop = o.owner.signal;
  const version = gate.version;
  const { id, description } = o.writer;
  const listed = (files: Planned[]): Merging[] => files.map((f) => ({ path: f.path, how: f.how, ...(f.part === undefined ? {} : { part: f.part }) }));
  // The plan's files as decisions: each its own, but the two halves of a case-only rename (its add's `pair`, merge.ts)
  // one, so neither merges when either is refused and a protected file is never removed while its replacement is
  // refused (step 19's review, answers.md answer 43). The delete comes first in the plan, so it is seen first. A decision
  // is protected when either half is; only its protected halves are asked or judged, and never mode leaves them out.
  const units: Planned[][] = [];
  const deletes = new Map<string, Planned[]>();
  for (const f of plan.write) {
    const half = f.pair === undefined ? undefined : deletes.get(f.pair);
    if (half) half.push(f);
    else {
      units.push([f]);
      if (f.how === "deleted") deletes.set(f.path, units.at(-1)!);
    }
  }
  const marked = units.filter((u) => u.some((f) => f.part !== undefined));
  const shielded = (unit: Planned[]) => unit.filter((f) => f.part !== undefined);
  const refused: { path: string; why: string }[] = [];
  // Leaves a decision out: each half `own` gives a reason keeps it, and any other is left out as the other half of its
  // rename (answer 47), so an unprotected half is never called protected.
  const leave = (unit: Planned[], own: (f: Planned) => string | undefined) => {
    const first = unit.find((f) => own(f) !== undefined)!;
    for (const f of unit) refused.push({ path: f.path, why: own(f) ?? otherHalf(first.path) });
  };
  // One W74 question about the protected halves of `decisions`; a no, or -p's refusal, leaves those decisions out.
  const asked = async (q: { summary: string; detail: string; note?: string }) => {
    o.asking?.(true);
    try {
      return await gate.mergeAsks(q, stop, o.changes);
    } finally {
      o.asking?.(false);
    }
  };
  const ask = async (decisions: Planned[][]) => {
    const said = await asked(protectedQuestion(id, description, o.where, listed(decisions.flatMap(shielded))));
    if (said === "yes") return;
    const why = said === "nobody" ? LEFT_OUT.print : LEFT_OUT.userNo;
    for (const unit of decisions) leave(unit, (f) => (f.part === undefined ? undefined : why));
  };
  try {
    if (stop.aborted) return cancelled;
    const mode = gate.mode;
    if (mode === "ask" && plan.write.length) {
      const said = await asked(mergeQuestion(id, description, o.where, listed(plan.write)));
      if (stop.aborted) return cancelled;
      if (said !== "yes") return { kind: "none", why: said === "nobody" ? NOT_MERGED.print : NOT_MERGED.userNo };
    } else if (mode === "never") for (const unit of marked) leave(unit, (f) => (f.part === undefined ? undefined : LEFT_OUT.never));
    else if (mode === "project" && marked.length) await ask(marked);
    else if (mode === "auto") {
      // Each protected half of a decision is judged; the first refused, or whose new text cannot be read for the judge
      // (answer 45), leaves out the whole decision. Once paused, the decisions left, this one whole, are put to the user.
      // A binary file is never shown to the judge, as a writer can make any text file read as binary with one zero byte
      // (diff.ts): it leaves out the whole decision too (step 19's security review, answer 48).
      units: for (const [u, unit] of marked.entries()) {
        for (const f of shielded(unit)) {
          let detail: string | undefined;
          let binary = false;
          if (f.source) {
            try {
              const bytes = await readFile(f.source.file);
              binary = isBinary(bytes);
              if (!binary) detail = bytes.toString("utf8");
            } catch (err) {
              const why = notReadForJudge(errorText(err));
              leave(unit, (h) => (h === f ? why : undefined));
              break;
            }
          }
          const action: Action = {
            kind: "write",
            outside: false,
            summary: judgeSummary(id, f.path, f.how === "deleted"),
            ...(detail === undefined ? {} : { detail }),
            protectedPart: f.part!,
          };
          if (stop.aborted) return cancelled;
          if (gate.version !== version) return undefined;
          if (gate.paused) {
            await ask(marked.slice(u));
            break units;
          }
          if (binary) {
            leave(unit, (h) => (h === f ? LEFT_OUT.binary : undefined));
            break;
          }
          try {
            if (!(await gate.mergeJudged(action, stop))) return undefined;
          } catch (err) {
            if (!(err instanceof Declined && err.judged)) throw err;
            const why = judgeRefused(visible(err.judged.reason));
            leave(unit, (h) => (h === f ? why : undefined));
            break;
          }
        }
      }
    }
  } catch (err) {
    if (err instanceof StoppedFirst) return cancelled;
    throw err;
  }
  if (stop.aborted) return cancelled;
  const out = new Set(refused.map((r) => r.path));
  const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { kind: "merge", write: plan.write.filter((f) => !out.has(f.path)), leftOut: [...plan.leftOut, ...refused].sort(byPath), version, stamp: plan.stamp };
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
