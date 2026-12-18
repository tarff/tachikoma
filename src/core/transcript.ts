import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, writeFileSync } from "node:fs";
import path from "node:path";
import { privateDir } from "../auth/private.js";
import { isSetup, type Known, type Told, toldAfter } from "./setup.js";
import {
  errorText,
  type Image,
  keepThinking,
  madeUnder,
  type Message,
  marker,
  type Part,
  type Setup,
  type ToolCall,
  type ToolResult,
  type ToolSpec,
} from "./types.js";

// A session's transcript (release 8a design, "Saving sessions"): one JSON line per event, appended as it happens, as the
// error log writes its rows, so two windows in one project never clash and a crash costs at most the line being written.

// A picture as its line holds it: its file's name in the session's pictures folder, not its data (release 8a plan,
// choice 5).
type SavedImage = Omit<Image, "data"> & { file: string };
export type SavedMessage = Omit<Message, "parts"> & { parts: (Exclude<Part, Image> | SavedImage)[] };

// The line kinds of release 8a plan, choice 4; `ended` is written only in a subagent's own file, `lost` by a resume that
// told the model its answer was lost (user, 2026-11-06: "Report once"). `tools`: the tool specs from that line on;
// `system`: the system prompt and sandbox setting from that line on, written by a resume under another setting; `box`,
// in it and the start line, whether the sandbox was on, absent in a line written before it was recorded (off);
// `interactive`: a -p run opened in the window, a session as any other from then on (release 8a final review, user,
// 2026-11-07).
// `date` and `setup` on the start and shortened lines are those the prompt was built with, `setup` on the system line
// that of a resume's rewritten prompt, `box` kept for older Tachikomas; absent on lines written before them (system
// prompt plan, Task 5, decision 4).
// `M` is the message as given to `write`, its pictures' data in it; the file holds SavedMessage. A shortening is one
// line, so it is saved whole or not at all.
// Why file copies are incomplete (release 9 plan, step 12's review): the list of copies could not be written, or the
// conversation could not be saved.
export type Cause = "list" | "unsaved";
export type Line<M = SavedMessage> =
  | {
      t: "start";
      at: string;
      v: 1;
      id: string;
      project: string;
      lead: string;
      version: string;
      print: boolean;
      system: string;
      box?: boolean;
      date?: string;
      setup?: Setup;
      tools: ToolSpec[];
    }
  // A typed prompt of the lead's session carries its number, `n`, and the place file copies were being taken in for it,
  // `copies`, absent when none were (release 9 plan, step 3; assumption 3). A subagent's lines carry neither. An older
  // Tachikoma reads both as nothing, as its check of the line looks at the message alone.
  | { t: "message"; at: string; message: M; n?: number; copies?: string }
  | { t: "lead"; at: string; lead: string }
  | { t: "tools"; at: string; tools: ToolSpec[] }
  | { t: "system"; at: string; system: string; box: boolean; setup?: Setup }
  | { t: "interactive"; at: string }
  | { t: "name"; at: string; name: string }
  | { t: "shortened"; at: string; system: string; date?: string; setup?: Setup; message: M }
  | { t: "subagent"; at: string; id: string; description: string; file: string }
  | { t: "ended"; at: string; state: "failed" | "stopped" | "lost" | "done" }
  // A Claude Code task's own file's opening line, with the worker's name as listed; its `ended` line is written for
  // every ending, `done` included (release 12c plan, step 9).
  | { t: "worker"; at: string; worker: string }
  // A PreToolUse hook's rewrite of the call `id` of the reply before it, in Tachikoma's fields, written before the call
  // runs (release 8b plan, choice 16).
  | { t: "rewritten"; at: string; id: string; input: unknown }
  // The MCP tools loaded through tool_search so far, all of them, written whenever a search adds to them (release 8c plan,
  // choice 41).
  | { t: "loaded"; at: string; names: string[] }
  // A call the user was shown a question for, whatever the answer, written as the question opens, so a resumed conversation
  // keeps its row unfolded as the live one did (release 8c plan, Task 15).
  | { t: "asked"; at: string; id: string }
  // A background command as it joins the task list, and how it ended, `lost` by a resume that told the model it had not
  // ended (background commands plan, choice 15).
  | { t: "command"; at: string; id: string; command: string }
  | { t: "command-ended"; at: string; id: string; state: "done" | "failed" | "stopped" | "lost" }
  // The end of a typed turn, by its number among the prompts, and that turn's saved record, written once every entry of
  // it is in the palace (8d plan, step 22; Q22). An older Tachikoma skips both, counting them as damaged lines (Q17).
  | { t: "turn"; at: string; n: number }
  | { t: "saved"; at: string; n: number }
  // Parts of the last message line, saved after it: what a tool round's results message takes once its PostToolBatch hook
  // has answered, the results saved before (Codex review 3 of 8e, point 1, the user's choice). A read adds them back to
  // that message; an older Tachikoma skips the line, counting it as damaged, as it does turn and saved.
  | { t: "joined"; at: string; message: M }
  // A rewind of the conversation to before prompt `n` (release 9 plan, step 4; design, "Restore conversation"): a read
  // cuts there, and the lines after it go on from that point. `system`, `date` and `setup`: the window's prompt from then
  // on, when the rewound conversation's would differ from it, as a shortened line carries its own, so a rewind is one
  // line (assumption 18). `id` and `skipped`: a combined restore's, and the files it did not put back (step 15).
  | { t: "rewound"; at: string; n: number; system?: string; date?: string; setup?: Setup; id?: string; skipped?: string[] }
  // A summary in place of one side of prompt `n` (release 9 plan, step 6; design, "Summarize from here", "Summarize up
  // to here"): `from`, the prompt and everything after it, or `up to`, everything before it. A read splits there as a
  // rewind cuts, and every prompt stays listed. An older Tachikoma skips it as a damaged line, and so reads the
  // conversation as if not summarized.
  | { t: "summarized"; at: string; side: "from" | "up to"; n: number; message: M }
  // File copies are incomplete up to here (release 9 plan, step 8; Q12 (a)): a branch's copy ends with one, as it holds
  // none of the original's copies, and the list of copies failing writes one (step 12). Restore code is not offered for a
  // prompt whose line comes before it (step 11). An older Tachikoma skips it as a damaged line, and offers no rewinding.
  // `branch`: a branch's own, so step 11 says why in the branch's words, not as a list that could not be written (step
  // 8's review, the user's choice). `reason`: why the list of copies could not be written, for the line that says
  // Restore code is not offered (step 11's review, the user's choice); a branch's has none. `cause`: which record
  // failed, the list of copies or the conversation's saving, as each has its own line (step 12's review, the user's
  // choice); none, the list's.
  | { t: "copies-incomplete"; at: string; branch?: true; reason?: string; cause?: Cause }
  // A combined restore begun (release 9 plan, step 15; review point 8): its id, the prompt, the files it is to put back
  // and its safety folder in full, written before any file is touched, so a branch's copy of the line names the original
  // session's folder (Q17 (a)). Only a rewound line holding the same id that takes effect, or a restore-reported line of
  // that id, ends it; until then a read reports it as interrupted. An older Tachikoma skips both as damaged lines.
  | { t: "restoring"; at: string; id: string; n: number; files: string[]; folder: string }
  // An interrupted restore said to the user, at an opening (Q17 (a)).
  | { t: "restore-reported"; at: string; id: string }
  // The line before this one was cut short: mend writes it after the line break it adds, so a rewound, summarized,
  // copies-incomplete, restoring or restore-reported line just before it reads as not saved, as the window was told (Q21
  // (a)). An older Tachikoma skips these kinds as damaged lines, and so reads the conversation as if not rewound.
  | { t: "cut-short"; at: string };

// Omit on a union keeps only the shared fields, so each variant is omitted on its own, as boxWorkspace.ts:106 does.
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

// A session's transcript, its pictures folder and its subagents folder: <id>.jsonl, <id>/pictures and <id>/subagents in
// the sessions folder (release 8a design, "Saving sessions"). The subagents folder inherits the sessions folder's
// permission only while this layout holds (tasks.ts).
export function sessionPaths(dir: string, id: string): { file: string; pictures: string; subagents: string } {
  return { file: path.join(dir, `${id}.jsonl`), pictures: path.join(dir, id, "pictures"), subagents: path.join(dir, id, "subagents") };
}

// The same paths, from the session's transcript.
export const pathsOf = (file: string) => sessionPaths(path.dirname(file), path.basename(file, ".jsonl"));

// The file name a picture is saved under, by its format (release 8a plan, choice 5).
const EXT: Record<Image["mediaType"], string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

export class Transcript {
  #failed: string | null = null;

  // `file` is <id>.jsonl, `pictures` <id>/pictures. `inherits`: the file's folder is made inside a folder already made
  // private, whose permission it inherits, as the pictures folder does, so it is made plainly: privateDir would start
  // PowerShell again on Windows, which holds the window still (a subagent's file, tasks.ts).
  constructor(
    readonly file: string,
    readonly pictures: string,
    private readonly opts: { inherits?: boolean } = {},
  ) {}

  // The reason saving stopped, or null while it goes on.
  get failed(): string | null {
    return this.#failed;
  }

  // One append per line. The first failure stops saving for the rest of the session, so no later line can follow a gap
  // (release 8a design, "Saving sessions"). privateDir remembers a folder once made private, as the error log relies on.
  write(line: DistributiveOmit<Line<Message>, "at">): void {
    if (this.#failed !== null) return;
    try {
      if (this.opts.inherits) mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      else privateDir(path.dirname(this.file));
      const { t, ...rest } = "message" in line ? { ...line, message: this.#save(line.message) } : line;
      appendFileSync(this.file, `${JSON.stringify({ t, at: new Date().toISOString(), ...rest })}\n`, { encoding: "utf8", mode: 0o600 });
    } catch (err) {
      this.#failed = errorText(err);
    }
  }

  // Each picture is written to its own file before the line naming it. A picture already saved, by this transcript or
  // by the one it was read back from (a kept prompt's picture in a shortening line), is never written again, as `wx`
  // refuses an existing file (release 8a plan, choice 5). A file half-written at a crash is never named by a line, and
  // its number is never handed out again (readTranscript's nextPicture). The pictures folder is inside the private
  // sessions folder, whose permission it inherits, as files made there do (auth/private.ts).
  #save(m: Message): SavedMessage {
    const parts = m.parts.map((p): SavedMessage["parts"][number] => {
      if (p.type !== "image") return p;
      const file = `${p.id}.${EXT[p.mediaType]}`;
      mkdirSync(this.pictures, { recursive: true, mode: 0o700 });
      try {
        writeFileSync(path.join(this.pictures, file), p.data, { flag: "wx", mode: 0o600 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      return { type: "image", id: p.id, mediaType: p.mediaType, file, ...(p.from && { from: p.from }) };
    });
    return { ...m, parts };
  }

  // A file not ending in a line break gets one before anything is added, so a torn last line stays one skipped line,
  // never joined to the next. Nothing is ever cut (release 8a design, "When something goes wrong"). The cut-short mark
  // follows it, so a whole rewound or summarized line that lost only its break reads as not saved (release 9 plan, steps
  // 4 and 6; Q21 (a)).
  mend(): void {
    if (this.#failed !== null) return;
    try {
      const last = Buffer.alloc(1);
      const fd = openSync(this.file, "r");
      try {
        const { size } = fstatSync(fd);
        if (size) readSync(fd, last, 0, 1, size - 1);
        else last[0] = 0x0a; // an empty file has no line to mend
      } finally {
        closeSync(fd);
      }
      if (last[0] !== 0x0a) {
        appendFileSync(this.file, `\n${JSON.stringify({ t: "cut-short", at: new Date().toISOString() })}\n`, { encoding: "utf8", mode: 0o600 });
      }
    } catch (err) {
      this.#failed = errorText(err);
    }
  }
}

export interface Read {
  start: Extract<Line, { t: "start" }>;
  messages: Message[];
  system: string;
  lead: string;
  name?: string;
  firstPrompt?: string;
  damaged: number;
  // The subagents, and the background commands, `kind: "command"`, that had not ended when the session did (background
  // commands plan, choice 15).
  unfinished: ({ kind?: undefined; id: string; description: string } | { kind: "command"; id: string; command: string })[];
  // From the whole file, before and after its shortenings (release 8a plan, choice 6), without the prompts a rewind took
  // away (release 9 plan, step 4); the calls too, so the judge sees the conversation as it stands (Q5 (a)).
  prompts: string[];
  numbers: number[]; // each prompt's number, beside `prompts` (release 9 plan, step 3)
  listed: Prompt[]; // the prompts `prompts` and `numbers` come from: the conversation's as it stands, oldest first (step 4)
  accepted: Prompt[]; // every prompt typed, in file order, those a rewind took away too (steps 3 and 4)
  // Each copies-incomplete line's place among the file's lines, as a prompt's `at` is, in file order, whatever rewinds came
  // after it, as files follow time; one the cut-short mark follows was not saved and is left out (step 8; Q21 (a)).
  // `branch`: the line a branch's copy ended with (step 8's review). `reason` and `cause`: the line's own, when it has
  // them (step 11's review; step 12's).
  incomplete: { at: number; branch: boolean; reason?: string; cause?: Cause }[];
  // The combined restores begun and not ended, in file order, each with its id, prompt, files and safety folder (step 15;
  // Q17 (a)).
  interrupted: Interrupted[];
  calls: { name: string; input: unknown }[];
  nextPicture: number; // choice 5
  nextTask: number; // choice 4
  tools: ToolSpec[]; // the tools the history was last saved under: the last start or tools line
  print: boolean; // a -p run not opened in the window since, as the session list reads it (readOutline)
  // An older Tachikoma's shortened line has no setup, and leaves the one before it (system prompt plan, decision 10).
  setup: Known; // the prompt's: the last start, system or shortened line's
  told: Told; // what the model was told: the start or last shortened line's date and setup, then each note since
  loaded: string[]; // the MCP tools loaded through tool_search: the last loaded line's, kept by a shortening (release 8c plan, choice 41)
  asked: string[]; // the calls the user was asked about, from the whole file (release 8c plan, Task 15)
  unsaved: Unsaved[]; // the turns not yet saved, for a resumed session's saver (8d plan, step 22)
  lastTurn: number; // the highest number on a turn or saved line or of a prompt, 0 with none, so a resume never numbers one again
  // The history for a launch with these tools and system prompt: an Anthropic reply keeps its own content only when the
  // tools and system prompt it was saved under are these, as Anthropic refuses a thinking block once either changed
  // before it (release 8a design, "Before the build", check 2; plan, choice 4); other providers' replies keep theirs
  // (release 8c plan, choice 70). `dropped`: whether any reply's was left out.
  withTools(tools: ToolSpec[], system: string): { messages: Message[]; dropped: boolean };
  // A listed prompt's typed parts, by its number: its text and pictures with no `from` mark, as `own` takes them, each
  // picture read back from its file (release 9 plan, step 4, for step 18); undefined for a number not listed.
  typedOf(n: number): Part[] | undefined;
  // The system prompt and setup in force just before a listed prompt's line, which a rewound line to it without its own
  // puts back (release 9 plan, step 5, for the window's check of the setup before the line is written); undefined for a
  // number not listed.
  inForce(n: number): { system: string; setup: Known } | undefined;
  // The conversation as it stands split at a listed prompt, by the rule a summarized line is read by (splitAt), each
  // part's pictures read back and its calls paired, and whether the split went `through` an earlier summary (release 9
  // plan, step 6, for step 7's Summarize choices); undefined for a number not listed. After "up to" the reader gives the
  // part from the prompt on back without its replies' own content; on a plain split `from` still holds it, so the caller
  // takes it out there for "up to" (through an earlier summary both parts are already without it). `now`: each part's
  // replies keep their own content by withTools's rule under these tools and system prompt, taken over that part alone,
  // as the reader gives a summarized line's kept part back (step 7, for the session's fit check).
  splitAt(n: number, now?: { tools: ToolSpec[]; system: string }): { before: Message[]; from: Message[]; through: boolean } | undefined;
}

// The result given to a call left without one (release 8a design, "Resuming"; approved as worded).
const UNKNOWN =
  "Outcome unknown: the session ended while this was running, or before its result was saved. It may have run in full or in part. " +
  "Check what it would have changed before running it again.";

// How session.ts begins the result of each call of a cut-off reply, so a saved session's reader knows those calls by it
// (release 8a plan, choice 6).
export const CUT_OFF = "Not run: the response was cut off (";

// Whether a reply was cut off, so its calls never ran: the message after it is exactly what session.ts writes for one,
// an error result for each call, in the reply's order, each starting CUT_OFF.
function cutOff(reply: SavedMessage, next: SavedMessage | undefined): boolean {
  const calls = reply.parts.filter((p) => p.type === "tool_call");
  return (
    calls.length > 0 &&
    next?.role === "user" &&
    next.parts.length === calls.length &&
    next.parts.every((p, i) => p.type === "tool_result" && p.isError && p.callId === calls[i]!.id && p.output.startsWith(CUT_OFF))
  );
}

// A part of a user message as the user typed it: its text, or a picture's marker; never a result, waiting text or what a
// server supplied, such as a tool answer's picture, a resource's text or a prompt command's messages (release 8c plan,
// choice 34), nor the note from long-term memory (8d plan, step 24).
const own = (p: SavedMessage["parts"][number]) =>
  p.type === "image" && p.from === undefined ? [marker(p.id)] : p.type === "text" && p.from === undefined ? [p.text] : [];

// An accepted prompt (release 9 plan, step 3): a user message line with words of the user's own, its number, the place
// its file copies were taken in, and its line's place among the file's lines, from 0 (the start line).
export interface Prompt {
  n: number;
  words: string;
  copies?: string;
  at: number;
}

// A combined restore its file shows begun and not ended (release 9 plan, step 15): its restoring line's fields.
export type Interrupted = Omit<Extract<Line, { t: "restoring" }>, "t" | "at">;

// The one list of accepted prompts everything else is cut by (release 9 plan, step 3). A prompt's number is its line's
// own; for a line saved before release 9, the number on its turn's own boundary line, so it agrees with what long-term
// memory was told (unsavedOf); else the number after the highest seen before it. Its turn's boundary line is the first
// one after it, before the next prompt, with no damaged line between, as unsavedOf pairs them.
function acceptedOf(rows: (Line | undefined)[]): Prompt[] {
  // A line's typed words: a user message's own parts, "" for any other line.
  const typed = (l: Line) => (l.t === "message" && l.message.role === "user" ? l.message.parts.flatMap(own).join("") : "");
  const accepted: Prompt[] = [];
  let seen = 0;
  for (const [at, l] of rows.entries()) {
    if (l === undefined) continue;
    if ((l.t === "turn" || l.t === "saved") && l.n > seen) seen = l.n;
    const words = typed(l);
    if (l.t !== "message" || !words) continue;
    let n = l.n;
    for (let i = at + 1; n === undefined && i < rows.length; i++) {
      const next = rows[i];
      if (next === undefined || typed(next)) break;
      if (next.t === "turn") n = next.n;
    }
    n ??= seen + 1;
    if (n > seen) seen = n;
    accepted.push({ n, words, ...(l.copies !== undefined && { copies: l.copies }), at });
  }
  return accepted;
}

// A rewind that takes effect: the prompt it goes back to, and its line's place among the file's lines.
interface Cut {
  to: Prompt;
  row: number;
}

// The rewinds a file's lines make, and the prompts of the conversation as it stands after them (release 9 plan, step 4).
// A rewound line takes effect only when its number is a prompt of the conversation as it stands there, and not when the
// cut-short mark follows it (Q21 (a)); every reader goes by these, so one that names any other number is ignored by all.
// A summarized line takes effect by the same rule and leaves every prompt listed (step 6). `named`: the prompt each
// rewound or summarized line that takes effect names, by its line's place.
function cutsOf(rows: (Line | undefined)[], accepted: Prompt[]): { cuts: Cut[]; listed: Prompt[]; named: Map<number, Prompt> } {
  const prompts = new Map(accepted.map((p) => [p.at, p]));
  const listed: Prompt[] = [];
  const cuts: Cut[] = [];
  const named = new Map<number, Prompt>();
  for (const [row, l] of rows.entries()) {
    const p = prompts.get(row);
    if (p) listed.push(p);
    if ((l?.t !== "rewound" && l?.t !== "summarized") || rows[row + 1]?.t === "cut-short") continue;
    const k = listed.findIndex((q) => q.n === l.n);
    if (k < 0) continue;
    named.set(row, listed[k]!);
    if (l.t === "summarized") continue;
    cuts.push({ to: listed[k]!, row });
    listed.length = k;
  }
  return { cuts, listed, named };
}

// Whether a line is one a rewind took away, by its place, not by comparing numbers: from the prompt's line up to the
// rewound line (release 9 plan, step 4). `by`: only the rewinds before that place count.
const cutAway = (cuts: Cut[], row: number, by = Infinity) => cuts.some((c) => c.row < by && c.to.at <= row && row < c.row);

// The combined restores begun and not ended (release 9 plan, step 15): each restoring line, in file order, whose id no
// rewound line that takes effect (`named`, cutsOf) and no restore-reported line holds; a conversation-only rewind, or
// another restore, ends none. A restoring or restore-reported line the cut-short mark follows was not saved (Q21 (a)).
function interruptedOf(rows: (Line | undefined)[], named: Map<number, Prompt>): Interrupted[] {
  const saved = (row: number) => rows[row + 1]?.t !== "cut-short";
  const ended = new Set<string>();
  for (const [row, l] of rows.entries()) {
    if (l?.t === "rewound" && l.id !== undefined && named.has(row)) ended.add(l.id);
    if (l?.t === "restore-reported" && saved(row)) ended.add(l.id);
  }
  return rows.flatMap((l, row) =>
    l?.t === "restoring" && saved(row) && !ended.has(l.id) ? [{ id: l.id, n: l.n, files: l.files, folder: l.folder }] : [],
  );
}

// A reply without its provider's own content, for a conversation rebuilt from the saved messages, whose replies no longer
// follow exactly what they were made after (release 9 plan, step 4; Q16 (a); assumption 17).
function unmade(m: SavedMessage): SavedMessage {
  if (m.native === undefined) return m;
  const { native: _, ...rest } = m;
  return rest;
}

// A saved message line with the tools and system prompt it was saved under, and its line's place among the file's lines,
// as the rewinds go by (release 9 plan, step 4).
type Entry = { m: SavedMessage; tools: ToolSpec[]; system: string; row: number };

// The conversation split at a prompt: the one rule a rewound line cuts by and a summarized line puts its summary in by
// (release 9 plan, step 6; review point 10). When the prompt's own message is in the conversation as itself, the part
// before it and the part from it on, both as they stand, an earlier summary kept; else, `through` an earlier summary,
// the saved messages before it and from it on that no rewind before `here` took away, every summary dropped and each
// reply without its provider's own content (Q16 (a); assumption 17).
function splitAt(history: Entry[], saved: Entry[], cuts: Cut[], to: Prompt, here: number): { before: Entry[]; from: Entry[]; through: boolean } {
  const k = history.findIndex((h) => h.row === to.at);
  if (k >= 0) return { before: history.slice(0, k), from: history.slice(k), through: false };
  const kept = saved.filter((h) => !cutAway(cuts, h.row, here)).map((h) => ({ ...h, m: unmade(h.m) }));
  return { before: kept.filter((h) => h.row < to.at), from: kept.filter((h) => h.row >= to.at), through: true };
}

export function readTranscript(file: string, pictures: string): Read | { problem: string } {
  try {
    const text = readFileSync(file, "utf8");
    const rows = parse(text);
    const { lines, places, dropped } = joinedIn(rows);
    const damaged = rows.filter((l) => l === undefined).length + dropped;
    // The start line is written first, once (choice 4); without it there is no system prompt or tool list to go on.
    const start = rows[0];
    if (start?.t !== "start") return { problem: `${file} could not be read as a session (its first line is missing or damaged).` };
    let { system, lead, tools, print } = start;
    // The setup a line records, or on an older line its `box` alone (design, "Sessions saved before this change").
    const known = (l: { box?: boolean; setup?: Setup }): Known => l.setup ?? { sandbox: l.box === true ? "on" : "off" };
    let setup = known(start);
    // A resume's system line tells the model nothing by itself, as the replies before it were made under the old prompt
    // (design, "What the model was told"); a shortening's prompt begins again.
    let told: Told = start.date === undefined ? { setup } : { date: start.date, setup };
    // What was told at the line that began it, and that line's place, which a summarized line works it out again from,
    // over the messages from that place on (release 9 plan, step 6; its review, fix 1).
    let base = told;
    let baseRow = 0;
    let name: string | undefined;
    let loaded: string[] = [];
    // A call's mark goes with a later message's call of its id, as a provider may use an id again (release 8c plan, Task 15).
    const asked = new Set<string>();
    let history: Entry[] = [];
    const saved: Entry[] = []; // every message line as saved, across the shortenings, for a rewind that rebuilds
    const accepted = acceptedOf(rows);
    const { cuts, listed, named } = cutsOf(rows, accepted);
    const prompts = listed.map((p) => p.words);
    // What was in force just before each prompt's line, by its place, for a rewind to it.
    const promptRows = new Set(accepted.map((p) => p.at));
    const before = new Map<number, { system: string; setup: Known; told: Told; base: Told; baseRow: number }>();
    const calls: { name: string; input: unknown }[] = [];
    const subagents: Extract<Line, { t: "subagent" }>[] = [];
    const commands: Extract<Line, { t: "command" }>[] = [];
    const ended = new Set<string>(); // the commands with a command-ended line
    const used: number[] = [];
    const said = lines.flatMap((l, i) => (l.t === "message" ? [{ m: l.message, row: places[i]! }] : []));
    // Each rewrite a PreToolUse hook made, by its call's id, under the message it follows, its call's reply, so the record
    // holds the input that ran (release 8b plan, choice 16; design, review finding 4).
    const rewrites: Map<string, unknown>[] = [];
    let at = -1;
    for (const l of lines) {
      if (l.t === "message") at++;
      else if (l.t === "rewritten" && at >= 0) (rewrites[at] ??= new Map()).set(l.id, l.input);
    }
    for (const [i, { m, row }] of said.entries()) {
      // As session.ts keeps them for the judge: the calls of each reply that was run, as the prompts are the user's own
      // words, each picture as its marker (acceptedOf). A shortening's message is never one of them, so a summary never
      // stands in for what the user typed. A cut-off reply's calls are never run (session.ts's "Not run" results); a reply
      // a crash left without results cannot be told from one that ran, so its calls count. A reply a rewind took away is
      // not in the conversation (release 9 plan, step 4; Q5 (a)).
      if (!cutAway(cuts, row) && !cutOff(m, said[i + 1]?.m)) {
        for (const p of m.parts) if (p.type === "tool_call") calls.push({ name: p.name, input: rewrites[i]?.has(p.id) ? rewrites[i].get(p.id) : p.input });
      }
    }
    for (const [i, l] of lines.entries()) {
      const row = places[i]!;
      if (promptRows.has(row)) before.set(row, { system, setup, told, base, baseRow });
      if (l.t === "tools") tools = l.tools;
      if (l.t === "system") {
        system = l.system;
        setup = known(l);
        // For a summarized line alone, it begins what was told again, from what was told just before it (release 9 plan,
        // step 6's review, fix 3, the user's choice (a)); what was told itself goes on as before.
        base = told;
        baseRow = row;
      }
      if (l.t === "interactive") print = false;
      if (l.t === "message") {
        const entry = { m: l.message, tools, system, row };
        history.push(entry);
        saved.push(entry);
      }
      if (l.t === "message") told = toldAfter(told, l.message.parts);
      // The history starts at the last whole shortening, as Claude Code resumes "the last compaction's summary".
      if (l.t === "shortened") {
        system = l.system;
        history = [{ m: l.message, tools, system, row }];
        // Its message can carry a due setup note (system prompt plan, Task 9), as the session reads it.
        setup = l.setup ?? setup;
        base = l.date === undefined ? { setup } : { date: l.date, setup };
        baseRow = row;
        told = toldAfter(base, l.message.parts);
      }
      // A rewind that takes effect (cutsOf) leaves the conversation before its prompt (release 9 plan, step 4; design,
      // "The conversation side"): as it stands, an earlier summary kept, when the prompt's own message is still in it;
      // else rebuilt from the saved messages before the prompt that no rewind took away, every summary dropped and each
      // reply without its provider's own content (Q16 (a); assumption 17). The system prompt, setup and what the model was
      // told are those in force just before the prompt's line, or the line's own, what was told starting again from them,
      // as at a shortening (assumption 18). The cut is the part before the prompt by the split (splitAt; step 6).
      const to = named.get(row);
      if (l.t === "rewound" && to) {
        history = splitAt(history, saved, cuts, to, row).before;
        const was = before.get(to.at)!;
        system = was.system;
        setup = was.setup;
        told = was.told;
        base = was.base;
        baseRow = was.baseRow;
        if (l.system !== undefined) {
          system = l.system;
          setup = l.setup ?? setup;
          base = told = l.date === undefined ? { setup } : { date: l.date, setup };
          baseRow = row;
        }
      }
      // A summarized line that takes effect (cutsOf) puts its summary in place of one side of its prompt (release 9 plan,
      // step 6): "from" after the part before the prompt, "up to" before the part from it on, whose replies no longer
      // follow what they were made after and so lose their provider's own content, as the part before does when the split
      // went through an earlier summary (splitAt; Q16 (a); assumption 17). The system prompt stays; what was told is worked
      // out again from the line that began it, over the messages left, so a note only in the summarized part was not told.
      // A message from before that line, kept by a split through an earlier summary, adds nothing: its notes were told
      // before the line began what was told again (the step's review, fix 1).
      if (l.t === "summarized" && to) {
        const split = splitAt(history, saved, cuts, to, row);
        const summary = { m: l.message, tools, system, row };
        history = l.side === "from" ? [...split.before, summary] : [summary, ...split.from.map((h) => ({ ...h, m: unmade(h.m) }))];
        told = history.filter((h) => h.row >= baseRow).reduce((was, h) => toldAfter(was, h.m.parts), base);
      }
      if (l.t === "lead") lead = l.lead;
      if (l.t === "name") name = l.name;
      if (l.t === "loaded") loaded = l.names;
      if (l.t === "asked") asked.add(l.id);
      if (l.t === "message") for (const p of l.message.parts) if (p.type === "tool_call") asked.delete(p.id);
      if (l.t === "subagent") subagents.push(l);
      if (l.t === "command") commands.push(l);
      if (l.t === "command-ended") ended.add(l.id);
      if ("message" in l) for (const p of l.message.parts) if (p.type === "image") used.push(p.id);
    }
    const subagentsDir = pathsOf(file).subagents;
    // The numbers to hand out next follow every one used, in a line or by a file whose line a crash lost (choices 4, 5);
    // a background command's id too, as commands share the ids with subagents (background commands plan, choice 15).
    const nextPicture = Math.max(0, ...used, ...numbered(pictures, /^(\d+)\.(png|jpg|gif|webp)$/)) + 1;
    const ids = [...subagents, ...commands].map((s) => Number(/^t(\d+)$/.exec(s.id)?.[1] ?? 0));
    const nextTask = Math.max(0, ...ids, ...numbered(subagentsDir, /^t(\d+)\.jsonl$/)) + 1;
    // Each reply with the tools and system prompt it was saved under; pair() keeps a reply as the same object.
    const restored = history.map((h) => ({ m: restore(h.m, pictures), under: madeUnder(h.system, h.tools) }));
    const savedUnder = new Map(restored.map((h) => [h.m, h]));
    const messages = pair(restored.map((h) => h.m));
    // The session's own rule (keepThinking), so a resume sends what the live session would have.
    const withTools = (now: ToolSpec[], nowSystem: string) => {
      const kept = keepThinking(messages, (m) => savedUnder.get(m)?.under, madeUnder(nowSystem, now));
      return { messages: kept, dropped: kept.some((m, i) => m !== messages[i]) };
    };
    const typedOf = (n: number): Part[] | undefined => {
      const l = rows[listed.find((p) => p.n === n)?.at ?? -1];
      if (l?.t !== "message") return undefined;
      const typed = l.message.parts.filter((p) => (p.type === "text" || p.type === "image") && p.from === undefined);
      return restore({ ...l.message, parts: typed }, pictures).parts;
    };
    const inForce = (n: number) => {
      const was = before.get(listed.find((p) => p.n === n)?.at ?? -1);
      return was && { system: was.system, setup: was.setup };
    };
    const splitOf = (n: number, now?: { tools: ToolSpec[]; system: string }) => {
      const to = listed.find((p) => p.n === n);
      if (!to) return undefined;
      const { before, from, through } = splitAt(history, saved, cuts, to, rows.length);
      const back = (part: Entry[]) => {
        const made = part.map((h) => ({ m: restore(h.m, pictures), under: madeUnder(h.system, h.tools) }));
        const under = new Map(made.map((h) => [h.m, h.under]));
        const paired = pair(made.map((h) => h.m));
        return now ? keepThinking(paired, (m) => under.get(m), madeUnder(now.system, now.tools)) : paired;
      };
      return { before: back(before), from: back(from), through };
    };
    // In a loop: a spread of every turn and saved line into one call can pass Node's limit on its arguments (PR #26
    // Codex review 5).
    // The prompts' numbers count too, and so does a line that cannot be read but may have held a number (release 9 plan,
    // step 3; the review's fix 3, narrowed): the number it shows, or the next one when it was cut before its number
    // (lostNumber).
    let lastTurn = 0;
    const raw = text.split("\n");
    const promptAt = new Map(accepted.map((p) => [p.at, p.n]));
    for (const [i, l] of rows.entries()) {
      const n =
        l === undefined ? lostNumber(raw[i]!, lastTurn) : l.t === "turn" || l.t === "saved" ? l.n : (promptAt.get(i) ?? 0);
      if (n > lastTurn) lastTurn = n;
    }
    return {
      start,
      messages,
      system,
      lead,
      name,
      firstPrompt: accepted[0]?.words, // the file's, as the session list's (readOutline)
      damaged,
      // A subagent's file is named after its id (release 8a plan, Task 5: `<id>/subagents/<tN>.jsonl`); a command's ending
      // is a line in this file (background commands plan, choice 15).
      unfinished: [
        ...subagents.filter((s) => !finished(path.join(subagentsDir, `${s.id}.jsonl`))).map(({ id, description }) => ({ id, description })),
        ...commands.filter((c) => !ended.has(c.id)).map(({ id, command }) => ({ kind: "command" as const, id, command })),
      ],
      prompts,
      numbers: listed.map((p) => p.n),
      listed,
      accepted,
      incomplete: rows.flatMap((l, row) =>
        l?.t === "copies-incomplete" && rows[row + 1]?.t !== "cut-short"
          ? [{ at: row, branch: l.branch === true, ...(l.reason !== undefined && { reason: l.reason }), ...(l.cause !== undefined && { cause: l.cause }) }]
          : [],
      ),
      interrupted: interruptedOf(rows, named),
      calls,
      nextPicture,
      nextTask,
      tools,
      print,
      setup,
      told,
      loaded,
      asked: [...asked],
      unsaved: unsavedOf(rows),
      lastTurn,
      withTools,
      typedOf,
      inForce,
      splitAt: splitOf,
    };
  } catch (err) {
    return { problem: `${file} could not be read as a session (${errorText(err)}).` };
  }
}

// What the session list shows of a transcript (release 8a plan, choice 9): its start line, last name, last lead and first
// prompt, whether it holds any conversation, and whether it is a -p run not opened in the window since, read from its
// lines alone: no pictures, pairing or subagents' files.
export interface Outline {
  start: Extract<Line, { t: "start" }>;
  print: boolean;
  name?: string;
  lead: string;
  firstPrompt?: string;
  said: boolean;
}

// Null for a file that cannot be read, or whose first line is not a whole start line, as readTranscript refuses it.
export function readOutline(file: string): Outline | null {
  let rows: (Line | undefined)[];
  try {
    rows = parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  const start = rows[0];
  if (start?.t !== "start") return null;
  const outline: Outline = { start, print: start.print, lead: start.lead, said: false };
  for (const l of rows) {
    if (l?.t === "interactive") outline.print = false;
    if (l?.t === "name") outline.name = l.name;
    if (l?.t === "lead") outline.lead = l.lead;
    if (l?.t === "message" || l?.t === "shortened") outline.said = true;
    // The first of readTranscript's prompts: a user message's own words, from a message line, never a shortening's.
    if (l?.t === "message" && l.message.role === "user") outline.firstPrompt ??= l.message.parts.flatMap(own).join("") || undefined;
  }
  return outline;
}

// The text up to its last line break: what a copy of a session takes (release 8a design, "When something goes wrong").
export function wholeLines(file: string): string {
  const text = readFileSync(file, "utf8");
  return text.slice(0, text.lastIndexOf("\n") + 1);
}

// The good lines, each joined line's parts added back to the last message line before it, as the live session holds that
// message, so every read after sees the one line the session would have written without the wait (Codex review 3 of 8e,
// point 1). Good lines of other kinds between them, as a saved or command-ended line written while the hook ran, are
// passed over; a damaged line or another joined line between them, or no message line before it, drops it, counted as
// damaged (`dropped`; the re-check, the user's choice (b)).
// `places`: each good line's place among the rows, as the rewinds go by (release 9 plan, step 4).
function joinedIn(rows: (Line | undefined)[]): { lines: Line[]; places: number[]; dropped: number } {
  const lines: Line[] = [];
  const places: number[] = [];
  let dropped = 0;
  let last = -1; // the message line a joined line may fold into; none since a damaged or joined line
  for (const [row, l] of rows.entries()) {
    if (l === undefined || l.t === "joined") {
      // Only a tool round's results message, as the session writes one before its joined line: a user message with a
      // result in it (Codex review 4 of 8e, point 2, the user's choice).
      const m = lines[last];
      const results = m?.t === "message" && m.message.role === "user" && m.message.parts.some((p) => p.type === "tool_result");
      if (l && results) lines[last] = { ...m, message: { ...m.message, parts: [...m.message.parts, ...l.message.parts] } };
      else if (l) dropped++;
      last = -1;
      continue;
    }
    if (l.t === "message") last = lines.length;
    lines.push(l);
    places.push(row);
  }
  return { lines, places, dropped };
}

// The kinds of line the cut-short mark after them says were not saved (Q21 (a)): cutsOf, interruptedOf and the
// incomplete list go by it.
const OPERATIONS: ReadonlySet<string> = new Set(["rewound", "summarized", "restoring", "restore-reported", "copies-incomplete"]);

// Each line in the file's order, undefined for a bad one: a killed process or a full disk can leave a half-written line,
// which is skipped and counted, as the error log skips its own (choice 6). A whole last line of an operation kind with
// no line break after it is read with the cut-short mark after it, as mend writes one, so it reads as not saved also
// when mend could not write it (Codex round 1, point 4, the user's choice); a message line there is read as before.
function parse(text: string): (Line | undefined)[] {
  const rows = text.split("\n");
  const torn = rows.at(-1) !== "";
  if (!torn) rows.pop();
  const lines = rows.map((row) => {
    try {
      const l = JSON.parse(row);
      return valid(l) ? fieldsKept(l) : undefined;
    } catch {
      return undefined;
    }
  });
  const last = lines.at(-1);
  if (torn && last !== undefined && OPERATIONS.has(last.t)) lines.push({ t: "cut-short", at: "" });
  return lines;
}

// A message line's number that is not a whole number of 1 or more, or place mark that is not text, is left out and the
// message kept, its prompt numbered as an older line's is (release 9 plan, step 3; the review's fix 2). A copies-incomplete
// line's branch mark that is not true is left out the same way, the line kept as a plain one (step 8's review), and so
// is its reason when that is not text (step 11's review), and its cause when it is neither cause (step 12's review).
function fieldsKept(l: Line): Line {
  if (l.t === "copies-incomplete" && l.branch !== true) delete l.branch;
  if (l.t === "copies-incomplete" && typeof l.reason !== "string") delete l.reason;
  if (l.t === "copies-incomplete" && l.cause !== "list" && l.cause !== "unsaved") delete l.cause;
  if (l.t !== "message") return l;
  if (!Number.isInteger(l.n) || (l.n as number) < 1) delete l.n;
  if (typeof l.copies !== "string") delete l.copies;
  return l;
}

// The number a line that cannot be read may have held, given the highest before it (release 9 plan, step 3; the review's
// fix 3, narrowed by the user's rule, "bump only if cut before the number"). A prompt's, turn or saved line is written
// with its number straight after its time (Session's #push). One that shows its number whole counts it; one cut before
// its number is whole, its kind not yet shown among them, counts the next number, as numbers go on from the highest
// before; any other, such as a reply's line torn after its time or a whole line that is not valid, counts none.
function lostNumber(row: string, last: number): number {
  const shown = /^\{"t":"(?:message|turn|saved)","at":"[^"]*","n":(\d+)[,}]/.exec(row);
  if (shown) return Number.isSafeInteger(Number(shown[1])) ? Number(shown[1]) : 0;
  const kind = row !== "" && ["message", "turn", "saved"].some((k) => `{"t":"${k}","at":"`.startsWith(row));
  const cut = kind || /^\{"t":"(?:message|turn|saved)","at":"[^"]*(?:"(?:,(?:"(?:n(?:"(?::\d*)?)?)?)?)?)?$/.test(row);
  return cut ? last + 1 : 0;
}

const isMessage = (m: unknown): m is SavedMessage => {
  const { role, parts } = (m ?? {}) as { role?: unknown; parts?: unknown };
  return (role === "user" || role === "assistant") && Array.isArray(parts) && parts.every((p) => typeof p?.type === "string");
};

function valid(l: unknown): l is Line {
  const r = (l ?? {}) as Record<string, unknown>;
  const strings = (...keys: string[]) => keys.every((k) => typeof r[k] === "string");
  // The date and setup a start or shortened line may hold, and a system line's setup (system prompt plan, Task 5).
  const date = r.date === undefined || typeof r.date === "string";
  const setup = r.setup === undefined || isSetup(r.setup);
  if (!strings("at")) return false;
  if (r.t === "start") {
    const box = r.box === undefined || typeof r.box === "boolean";
    const fields = strings("id", "project", "lead", "version", "system") && typeof r.print === "boolean";
    return r.v === 1 && fields && box && date && setup && Array.isArray(r.tools);
  }
  if (r.t === "message") return isMessage(r.message);
  if (r.t === "lead") return strings("lead");
  if (r.t === "tools") return Array.isArray(r.tools);
  if (r.t === "system") return strings("system") && typeof r.box === "boolean" && setup;
  if (r.t === "interactive") return true;
  if (r.t === "name") return strings("name");
  if (r.t === "shortened") return strings("system") && date && setup && isMessage(r.message);
  if (r.t === "subagent") return strings("id", "description", "file");
  if (r.t === "ended") return r.state === "failed" || r.state === "stopped" || r.state === "lost" || r.state === "done";
  if (r.t === "worker") return strings("worker");
  if (r.t === "rewritten") return strings("id") && typeof r.input === "object" && r.input !== null && !Array.isArray(r.input);
  if (r.t === "loaded") return Array.isArray(r.names) && r.names.every((n) => typeof n === "string");
  if (r.t === "asked") return strings("id");
  if (r.t === "command") return strings("id", "command");
  if (r.t === "command-ended") return strings("id") && (r.state === "done" || r.state === "failed" || r.state === "stopped" || r.state === "lost");
  if (r.t === "turn" || r.t === "saved") return Number.isInteger(r.n) && (r.n as number) >= 1;
  if (r.t === "joined") return isMessage(r.message);
  // A rewound line's prompt number, and the prompt, setup and restore it may hold (release 9 plan, step 4).
  if (r.t === "rewound") {
    const text = (k: string) => r[k] === undefined || typeof r[k] === "string";
    const skipped = r.skipped === undefined || (Array.isArray(r.skipped) && r.skipped.every((s) => typeof s === "string"));
    return Number.isInteger(r.n) && (r.n as number) >= 1 && text("system") && text("id") && date && setup && skipped;
  }
  // A summarized line's side, prompt number and summary (release 9 plan, step 6).
  if (r.t === "summarized") return (r.side === "from" || r.side === "up to") && Number.isInteger(r.n) && (r.n as number) >= 1 && isMessage(r.message);
  if (r.t === "copies-incomplete") return true; // release 9 plan, step 8
  // A restoring line's id, prompt number, files and safety folder, and a restore-reported line's id (step 15).
  if (r.t === "restoring") {
    const files = Array.isArray(r.files) && r.files.every((f) => typeof f === "string");
    return strings("id", "folder") && Number.isInteger(r.n) && (r.n as number) >= 1 && files;
  }
  if (r.t === "restore-reported") return strings("id");
  if (r.t === "cut-short") return true;
  return false;
}

// A typed turn not yet saved (8d plan, step 22): its number among the prompts, its typed words, each picture as its
// marker, and the model's text in it, in order (Q4, Q5).
export interface Unsaved {
  n: number;
  typed: string;
  texts: string[];
}

// The typed turns with a boundary line and no saved record, each with the model's text between its typed message and
// its boundary line, from message lines alone, so a shortening's summary is never part of one. These are the texts the
// live session gathered, letter for letter. A turn with no boundary line is never one of them: one a crash cut off,
// and every turn of a session saved before release 8d; nor is a turn with no model text (Q4). Each turn's number is
// its boundary line's, the one it had live, as a damaged line may have been a prompt; a turn with a damaged line in it
// cannot be rebuilt and is set apart, the turns after it kept (design, "The rule for cutting old transcripts into
// turns"; PR #26 review, finding 2; the user's choice "Only that turn", 2026-11-22).
function unsavedOf(rows: (Line | undefined)[]): Unsaved[] {
  const ended: Unsaved[] = [];
  const saved = new Set<number>();
  // Each turn begins at an accepted prompt, the readers' one boundary (release 9 plan, step 3). One a rewind took away,
  // its prompt's line at or after the rewind's prompt's and before the rewound line, is never among them, whatever its
  // number (step 4).
  const accepted = acceptedOf(rows);
  const starts = new Map(accepted.map((p) => [p.at, p.words]));
  const { cuts } = cutsOf(rows, accepted);
  let now: (Omit<Unsaved, "n"> & { from: number }) | undefined;
  for (const [at, l] of rows.entries()) {
    if (l === undefined) {
      now = undefined;
      continue;
    }
    if (l.t === "message") {
      const words = starts.get(at);
      if (words !== undefined) now = { typed: words, texts: [], from: at };
      else if (l.message.role === "assistant") {
        for (const p of l.message.parts) if (p.type === "text" && p.text) now?.texts.push(p.text);
      }
    }
    if (l.t === "turn" && now) {
      const { from, ...turn } = now;
      if (!cutAway(cuts, from)) ended.push({ n: l.n, ...turn });
      now = undefined;
    }
    if (l.t === "saved") saved.add(l.n);
  }
  return ended.filter((t) => t.texts.length && !saved.has(t.n));
}

// The same, from a transcript's text: what a copy marks saved (sessions.ts, copySession).
export const unsavedIn = (text: string): Unsaved[] => unsavedOf(parse(text));

// Each picture read back from its file, named from its number and format as #save names it, so a line cannot lead the
// read elsewhere; one that cannot be read becomes a note in its place (choice 5).
function restore(m: SavedMessage, pictures: string): Message {
  const parts = m.parts.map((p): Part => {
    if (p.type !== "image") return p;
    const ext: string | undefined = EXT[p.mediaType];
    try {
      if (ext === undefined) throw new Error("not a format Tachikoma saves");
      const data = readFileSync(path.join(pictures, `${p.id}.${ext}`));
      return { type: "image", id: p.id, mediaType: p.mediaType, data, ...(p.from === "server" && { from: p.from }) };
    } catch {
      return { type: "text", text: `[Image #${p.id}: not found]` };
    }
  });
  return { ...m, parts };
}

// Every call has exactly one result, in the message right after its reply (choice 6): one left without, by a skipped
// line or a crash during the turn, gets UNKNOWN and is never run again; a result whose call is gone is dropped.
function pair(history: Message[]): Message[] {
  const others = (n: Message) => n.parts.filter((p) => p.type !== "tool_result");
  const unknown = (c: ToolCall): ToolResult => ({ type: "tool_result", callId: c.id, output: UNKNOWN, isError: true });
  const out: Message[] = [];
  for (let i = 0; i < history.length; i++) {
    const m = history[i]!;
    if (m.role === "user") {
      const parts = others(m);
      if (parts.length) out.push({ ...m, parts });
      continue;
    }
    out.push(m);
    const calls = m.parts.filter((p): p is ToolCall => p.type === "tool_call");
    if (!calls.length) continue;
    const next: Message = history[i + 1]?.role === "user" ? history[++i]! : { role: "user", parts: [] };
    const results = next.parts.filter((p): p is ToolResult => p.type === "tool_result");
    const paired = calls.map((c) => results.find((r) => r.callId === c.id) ?? unknown(c));
    out.push({ ...next, parts: [...paired, ...others(next)] });
  }
  return out;
}

// The numbers in a folder's file names, none when it is not there or is a file.
function numbered(dir: string, name: RegExp): number[] {
  try {
    return readdirSync(dir).map((n) => Number(name.exec(n)?.[1] ?? 0));
  } catch (err) {
    if (["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) return [];
    throw err;
  }
}

// Whether a subagent's file shows it finished: an `ended` line, as the lead was told it failed, was stopped or was lost
// (choice 4), or its answer last, a reply with words and no calls, as tasks.ts takes the last reply's text for its
// answer. A file that is gone or cannot be read shows neither. A Claude Code task's file, which says so in its opening
// line, shows it by its end line alone, as Claude Code's own text between two calls is a reply with words and no calls
// too (release 12c plan, step 9).
function finished(file: string): boolean {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return false;
  }
  const lines = parse(text);
  if (lines.some((l) => l?.t === "ended")) return true;
  if (lines.some((l) => l?.t === "worker")) return false;
  const last = lines.flatMap((l) => (l?.t === "message" || l?.t === "shortened" ? [l.message] : [])).at(-1);
  return last?.role === "assistant" && !last.parts.some((p) => p.type === "tool_call") && last.parts.some((p) => p.type === "text" && p.text.trim() !== "");
}
