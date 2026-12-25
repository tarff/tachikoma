import { MAX_TOOL_OUTPUT } from "../exec/executor.js";
import { NEVER_APPLIED } from "../sandbox/changes.js";
import { NOT_COPIED } from "../sandbox/snapshot.js";

// The words of subagents that write (release 12b plan, step 3): every line of the plan's section 3.1 to 3.3, W62 to
// W90, approved by the user with the plan on 2026-12-11 (answers.md item 9), copied as written, with the formatters they
// need: the file lists with their marks, the counts ("1 file", "2 files"), W72's sizes (the plan's A14) and W70 within
// the tool output limit.
// W87 adds no line: a writer's copy that is unknown, or whose writer still runs, gets `tachi review`'s unknown line in
// src/sandbox/copies.ts, unchanged.

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
// Paths are listed as `tachi review` lists them (src/sandbox/copies.ts, `changedSince`): joined with ", ".
const paths = (list: string[]) => list.join(", ");
// Names in a sentence: "a", "a and b", "a, b and c", as today's subagent prompt names its tools (src/core/prompt.ts).
const listed = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : (names[0] ?? ""));

// W62: the delegate tool's description, for the lead and for a writer that may delegate.
export const DELEGATE_DESCRIPTION =
  "Hand a task to a subagent. Without write it can only read: it has read_file, find_files and search_files and " +
  "reports what it found with file paths and line numbers. With write: true it works in its own copy of the project, " +
  "where it can write and edit files, and run shell commands only when the sandbox is on. When it finishes, its " +
  "changes are merged back into the folder you work in, and the result says what merged. Nothing is merged if the " +
  "merge is not approved, or if any file was also changed in your folder in a way that cannot be merged; the result " +
  "says which. Files git ignores, links, and files changed to another kind are never merged. Give writing subagents " +
  "separate pieces of work that do not touch the same files, and check a subagent's changes before you build on them. " +
  "Write the task for someone who has not seen this conversation, and give a description of a few words naming it, " +
  "which is shown on screen. Several delegate calls in one reply run at the same time. With background: true the call " +
  "returns at once and the answer comes in a later message; otherwise it waits for the answer.";

// W63's third line, also a reader's whose skill took a tool away (prompt.ts, readerTold).
export const toolsLine = (names: string[]) => `Your tools include ${listed(names)}. Call them directly.`;

// W63: a writer's system prompt, one line each. `names`: Tachikoma's own tools this writer really has, after any a skill
// took away, with no line about them when none is left; the line about its own subagents only when `delegate` is among them.
export function writerPrompt(root: string, names: string[]): string {
  return [
    "You are a Tachikoma subagent. The lead agent gave you one task, which may change files.",
    `You work in your own copy of the user's project, at ${root}. File paths are relative to it. A path outside the copy is refused.`,
    ...(names.length ? [toolsLine(names)] : []),
    "When you finish, your changes are merged back into the folder your copy was taken from, unless the merge is not " +
      "approved or a file conflicts; then nothing is merged. Files git ignores, links, and files changed to another kind " +
      "are never merged.",
    ...(names.includes("delegate")
      ? ["You can hand parts of the task to subagents of your own with delegate; a writing one's changes merge into your copy."]
      : []),
    "When you are done, reply with what you changed, file by file, and anything left undone. Your last reply is all the " +
      "lead sees, so put everything it needs there.",
  ].join("\n");
}

// W64, W65: the file tools' refusals.
export const outsideCopy = (shown: string) => `${shown} is outside the copy of the project this subagent works in, so it is refused.`;
export const inKeptCopy = (p: string) => `${p} is in a subagent's kept copy, which the file tools read but never write.`;

// A file a merge adds, changes or deletes; `part` is the protected part, when it is protected (W73, W74).
export interface Merging {
  path: string;
  how: "added" | "changed" | "deleted";
  part?: string;
}

// W66: what merged, each path marked when it was added or deleted.
export const merged = (id: string, files: Merging[]) =>
  `Merged ${count(files.length, "file")} from ${id}: ${paths(files.map((f) => (f.how === "changed" ? f.path : `${f.path} (${f.how})`)))}.`;

// W67: what was left out, and why. A path under .git or .tachikoma has copy mode's own words.
export const LEFT_OUT = {
  ignored: "git ignores it",
  link: "a link",
  retyped: "changed to another kind of file",
  userNo: "protected, and the user said no",
  never: "protected, and never mode leaves protected files out",
  print: "protected, and nobody can be asked in -p",
  own: NEVER_APPLIED,
  // An entry of work/ that is not a file, folder or link (a socket or pipe), in copy mode's own words (answers.md,
  // answer 30).
  notCopied: NOT_COPIED,
  // A binary protected file in auto mode, never shown to the judge (step 19's security review, answers.md answer 48).
  binary: "protected, and binary, so the judge could not read it",
} as const;
export const judgeRefused = (reason: string) => `protected, and the judge refused it: ${reason}`;
// A protected file whose new text could not be read for the judge, with the system's own words; and the half of a
// case-only rename that was not itself refused, left out with the other (step 19's review, answers.md answers 45 and 47).
export const notReadForJudge = (error: string) => `protected, and it could not be read for the judge: ${error}`;
export const otherHalf = (other: string) => `left out with ${other}, the other half of its rename`;
export const notMerged = (left: { path: string; why: string }[]) => `Not merged: ${left.map((l) => `${l.path} (${l.why})`).join("; ")}.`;

// The labels git's conflict markers carry in a writer's merge, in every mode, for the folder merged into, the copy as it
// was taken and the writer's copy (answers.md, answer 29). Copy mode's own apply keeps its labels (sandbox/apply.ts).
export const MARKER_LABELS = ["your folder", "the snapshot", "the writer's copy"] as const;

// W68.
export const nothingChanged = (id: string) => `${id} changed no file, so there was nothing to merge.`;

// A file that conflicts, with the mark that says why when it is not a text conflict (W69, W70).
export interface Conflict {
  path: string;
  mark?: "binary" | "deleted" | "notFile" | "otherName";
}
const MARKS = {
  binary: " (binary)",
  deleted: " (deleted on one side)",
  notFile: " (not an ordinary file there)",
  otherName: " (has another name there)",
} as const;
const conflicting = (id: string, list: Conflict[]) =>
  `Nothing was merged from ${id}: these files were also changed in the folder since its copy was taken and could not be merged: ` +
  `${paths(list.map((c) => `${c.path}${c.mark ? MARKS[c.mark] : ""}`))}.`;
const KEPT = "The copy is kept for the user's tachi review.";
const NOT_KEPT = "The copy could not be kept for the user's tachi review.";

// W69: a conflict with the sandbox off, naming the copy's work and conflicts folders, which the lead may read. `kept`
// false, keeping the copy failed, its folders still there under its holding name (step 20's review, F4).
export const conflictOff = (id: string, list: Conflict[], work: string, conflicts: string, kept: boolean) =>
  `${conflicting(id, list)} Its versions are kept in ${work}, and each text conflict's markers in ${conflicts}; you can ` +
  `read both, not write them. ${kept ? KEPT : NOT_KEPT}`;

// W70: a conflict with the sandbox on, each text conflict's markers numbered as read_file numbers a file's lines
// (src/tools/files.ts, `row`), all within the tool output limit with the last line kept: the text before it is cut as
// the session's own `truncateLeaving` cuts (src/core/session.ts), its marker included.
export function conflictOn(id: string, list: Conflict[], texts: { path: string; markers: string }[]): string {
  const numbered = (s: string) =>
    s.replace(/\r?\n$/, "").split(/\r?\n/).map((line, i) => `${String(i + 1).padStart(6)}\t${line}`).join("\n");
  const body = [conflicting(id, list), ...texts.flatMap((t) => [`${t.path}, with both versions marked:`, numbered(t.markers)])].join("\n");
  const room = MAX_TOOL_OUTPUT - KEPT.length - 1;
  if (body.length <= room) return `${body}\n${KEPT}`;
  const marker = (n: number) => `\n[cut: ${n} more characters]`;
  const keep = Math.max(0, room - marker(body.length).length);
  return `${body.slice(0, keep)}${marker(body.length - keep)}\n${KEPT}`;
}

// W71: nothing merged for another reason, then the kept-copy sentence when the copy holds changes, never after the last
// reason, which says itself what happens to the copy.
export const NOT_MERGED = {
  stopped: "it was stopped",
  failed: "it failed",
  userNo: "the user said no to the merge",
  print: "the merge needs the user's yes, and nobody can be asked in -p",
  cancelled: "the merge was cancelled before anything was written",
  stuck: "the model reported it was stuck", // W74 of release 13a's plan: a loop's round in the window
  unconfirmed:
    "its container could not be confirmed stopped, so its copy was not read; it is kept and looked at again when " +
    "Tachikoma next starts",
} as const;
export const undoneWhy = (error: string) => `writing failed and every change was undone (${error})`;
export const notUndoneWhy = (error: string) => `writing failed, and not every change could be undone (${error}); the user was told which files`;
// W71's kept-copy sentence, said too after W67 when every changed file was left out and the copy is kept (step 20;
// answers.md, answer 53).
export const COPY_KEPT = " Its copy is kept for the user's tachi review.";
export const nothingMerged = (id: string, why: string, kept: boolean) =>
  `Nothing was merged from ${id}: ${why}.${kept && why !== NOT_MERGED.unconfirmed ? COPY_KEPT : ""}`;

// W72: a writer that could not start, as its failed result. Sizes are in GB of 2^30 bytes, as Docker reads g
// (src/sandbox/executor.ts, UNIT.g), with one decimal: what is needed rounded up, what is free rounded down (the plan's
// A14).
const GB = 2 ** 30;
const tenths = (t: number) => `${Math.floor(t / 10)}.${t % 10} GB`;
export const writerNotStarted = (id: string, why: string) => `${id} was not started: ${why}.`;
export const diskWhy = (needed: number, free: number) =>
  `its copy of the project needs ${tenths(Math.ceil((needed * 10) / GB))} of free disk space, and ${tenths(Math.floor((free * 10) / GB))} is free`;
export const copyWhy = (words: string) => `the project could not be copied: ${words}`;
// A nested writer whose parent's record or copy is missing at its start (answer 72; W82's "copy is gone").
export const parentCopyGone = (parent: string) => `${parent}'s copy is gone`;
export const containerWhy = (words: string) => `its container could not start: ${words}`;
export const networkWhy = (words: string) => `its container's network could not be set up: ${words}`;

// W75: auto mode's judge's summary for one protected file of a merge.
export const judgeSummary = (id: string, p: string, deleted: boolean) => `merge ${id}'s ${deleted ? "deletion of" : "change to"} ${p}`;

// W73, W74: the merge questions, as the gate's summary, detail and the note under them. `where`: WHERE's two, or
// parentCopy for a nested writer. W73's "<key> shows the changes" is the window's own line under either question,
// naming the key bound to confirm:changes (showsChanges; step 20, answers.md answers 49 to 51), so W73 has no note.
export const WHERE = { project: "your project", copy: "this session's copy of your project" } as const;
export const parentCopy = (parent: string) => `${parent}'s copy`;
const detailOf = (files: Merging[]) => files.map((f) => `${f.how} ${f.path}${f.part === undefined ? "" : ` (protected: ${f.part})`}`).join("\n");
export const mergeQuestion = (id: string, description: string, where: string, files: Merging[]) => ({
  summary: `merge ${id} (${description})'s changes into ${where}: ${count(files.length, "file")}`,
  detail: detailOf(files),
});
export const showsChanges = (key: string) => `${key} shows the changes`;
export const protectedQuestion = (id: string, description: string, where: string, files: Merging[]) => ({
  summary: `merge ${id} (${description})'s changes to protected files into ${where}: ${count(files.length, "file")}`,
  detail: detailOf(files),
  note: "A no leaves these out; its other changes merge either way.",
});

// W76: a writer's second line in the task panel and /tasks, where `waiting` stays for a --max-tasks place.
export const WRITER_STATES = {
  copying: "copying the project",
  container: "waiting for a container",
  starting: "starting its container",
  subagents: "waiting for its subagents",
  answer: "waiting for your answer to merge",
  toMerge: "waiting to merge",
  checking: "checking the merge",
  writing: "writing the merge",
} as const;

// W77, W78: the waits.
export const finishingMerge = (id: string) => `Waiting for ${id} to finish writing its merge...`;
export const mergeUnderWay = (folder: string) => `A merge into ${folder} is under way; waiting for it to end...`;

// W79, W80: a merge cut short, at the next launch or tachi review.
export const mergeUndone = (id: string, folder: string) => `A merge of ${id}'s changes into ${folder} was cut short and has been undone.`;
export const changedSince = (list: string[]) => `Changed since it began, so left as they are: ${paths(list)}.`;
// A file the merge added has no backup: one the undo could not remove is named in the same list with its own words
// (step 20; answers.md, answer 52). A streamed merge's temporary file whose contents the undo could not read is left, and
// named by its own name with its own words, its file never written (`unread`; release 12d build, answers.md item 27).
export const mergeNotUndone = (id: string, folder: string, left: { path: string; backup?: string; unread?: true }[]) =>
  `A merge of ${id}'s changes into ${folder} was cut short and could not be fully undone. Not put back: ` +
  `${left.map((l) => `${l.path} (${l.unread ? "a temporary file of the merge whose contents could not be read; the undo left it" : l.backup === undefined ? "added by the merge; the undo could not remove it" : `its backup: ${l.backup}`})`).join("; ")}. The README's "If a merge cannot be undone" says ` +
  "how to put them back by hand.";

// W88: in the window's last lines, and on stderr with -p.
export const keptCopies = (n: number) => `Changes of ${count(n, "subagent")} are kept for review; tachi review lists them.`;

// W89: the skill list's note; W90: the hooks rule for subagent_type.
export const agentNotRead = (name: string) => `agent ${name} is not read; runs as a reader`;
export const SUBAGENT_TYPES = "Tachikoma's subagents are Explore or general-purpose";
// A hook's rewrite of the Agent call to another subagent_type, refused around W90, the name quoted as JSON writes it,
// as the hook rules quote a value (src/hooks/tools.ts; answers.md, answer 64).
export const notSubagentType = (value: unknown) => `"subagent_type" cannot be ${JSON.stringify(value)}: ${SUBAGENT_TYPES}`;

// W81: a writer's row in tachi review's list, under today's head; a nested writer's two more spaces in.
export const writerRow = (name: string, description: string, folder: string, when: string, n: number, nested = false) =>
  `${nested ? "  " : ""}  ${name} (${description})  ${folder}  ${when}  ${count(n, "change")}`;

// W82: where a copy applies when the place it was taken from is gone.
export const parentGone = (id: string, parent: string, folder: string) =>
  `${id} was started by ${parent}, whose copy is gone, so its changes apply to ${folder}.`;
export const sessionCopyGone = (id: string, root: string) => `This session's copy is gone, so ${id}'s changes apply to your project, ${root}.`;

// W83 to W86: the review's question and its outcomes. W83's form for one change, "Merge this 1 change", is the user's
// answer of 2026-12-11 (the plan gives only the plural).
export const reviewQuestion = (n: number, folder: string) =>
  `Merge ${n === 1 ? "this" : "these"} ${count(n, "change")} into ${folder}? [y/n]`;
export const mergedInto = (n: number, folder: string) => `Merged ${count(n, "file")} into ${folder}.`;
export const reviewConflict = (folder: string, list: string[]) =>
  `Nothing was merged: these files were also changed in ${folder} and could not be merged: ${paths(list)}. The copy is kept.`;
export const discardNested = (id: string, nested: { id: string; description: string }[]) =>
  `${id} has kept work of its own subagents: ${nested.map((t) => `${t.id} (${t.description})`).join(", ")}. Discard all of it? [y/n]`;
export const NOTHING_DISCARDED = "Nothing was discarded.";
