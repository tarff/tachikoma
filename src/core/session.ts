import { rmdirSync } from "node:fs";
import path from "node:path";
import { MAX_TOOL_OUTPUT } from "../exec/executor.js";
import type { Skipped } from "../exec/local.js";
import { HEAD_COMMAND, headCommand } from "../exec/log.js";
import { type Combined, commandOf } from "../hooks/answer.js";
import type { Event } from "../hooks/config.js";
import type { Hooks } from "../hooks/hooks.js";
import { agentType, errorOf, fromClaude, isMcp, outputFrom, type Paths, pathsFor, responseOf, toClaude, workerOf } from "../hooks/tools.js";
import type { Offered, Servers } from "../mcp/servers.js";
import type { McpTools } from "../mcp/tools.js";
import type { Hit, Palace } from "../memory/client.js";
import { lessonQuery } from "../memory/lessonQuery.js";
import { askLesson, lessonRequest, pairOf } from "../memory/lessons.js";
import type { Memory } from "../memory/memory.js";
import { LESSONS } from "../memory/paths.js";
import type { Turn as SavedTurn } from "../memory/saver.js";
import type { Effort } from "../providers/anthropic.js";
import type { Cache } from "../providers/pictures.js";
import { canonicalName, type LastReply } from "../providers/switching.js";
import { SEARCH_WORDS } from "../search/words.js";
import type { Invoked } from "../skills/invoke.js";
import { askOffer, keptOf, offerRequest, type Tried } from "../skills/offer.js";
import { fromRoot } from "../skills/paths.js";
import { lessonLabel, matchText } from "../tools/memory.js";
import { InvalidInput, type Tool, type ToolContext } from "../tools/tool.js";
import { type Budget, BudgetRefusal, type Reason } from "./budget.js";
import { limitsText, noSubagent, notRun, stoppedPartWay } from "./budgetText.js";
import type { Bus, ErrorEvent, ToolOutcome } from "./bus.js";
import { type Announced, type Checkpoints, type Ending, type Kept, LIST, type Recorded } from "./checkpoints.js";
import { characters, fits, Sizes } from "./fit.js";
import type { InstructionFile } from "./instructions.js";
import { type Ask, type Decision, Declined, HookRefusal, type PermissionGate, StartAgain, StoppedFirst, visible } from "./permissions.js";
import { begin, check, liveBoxStopped, type Outcome, putBack, restoreCode as putCodeBack, type RestoreHooks, type Restored } from "./restore.js";
import { REWIND_WORDS } from "./rewindWords.js";
import { CHECKPOINTS } from "./sessions.js";
import { dueNotes, isSetupNote, localDate, type Told, toldAfter } from "./setup.js";
import { CANCELLED, fit, type Shortening, type Side, shorten, summarizePart, type When } from "./shorten.js";
import type { Task } from "./tasks.js";
import { CUT_OFF, pathsOf, readTranscript, type Transcript, type Unsaved } from "./transcript.js";
import {
  type CompletionRequest,
  errorText,
  type Image,
  keepThinking,
  madeUnder,
  type Message,
  marker,
  type Part,
  type Picture,
  type Provider,
  sentAll,
  type Setup,
  type ToolCall,
  type ToolResult,
  type ToolSpec,
  type Turn,
  type Usage,
} from "./types.js";

// Why /lead could not shorten the conversation when its transcript is not saved, for its refusal's line (release 8a
// design, "How shortening works", step 1).
export const UNSAVED = "saving this session stopped";

export function truncate(s: string): string {
  return s.length <= MAX_TOOL_OUTPUT ? s : `${s.slice(0, MAX_TOOL_OUTPUT)}\n[cut: ${s.length - MAX_TOOL_OUTPUT} more characters]`;
}

// `s` cut, as truncate cuts, so that with `around` more characters of a tool's output it all fits MAX_TOOL_OUTPUT, the
// cut's marker included, and the session's own cut leaves it whole: for a line that must follow it, such as a hook's stop
// after a subagent's answer (release 8b plan, Task 9's re-check).
export function truncateLeaving(s: string, around: number): string {
  const room = MAX_TOOL_OUTPUT - around;
  if (s.length <= room) return s;
  const marker = (n: number) => `\n[cut: ${n} more characters]`;
  // The marker for s.length is never shorter than the one given, whose count is smaller.
  const keep = Math.max(0, room - marker(s.length).length);
  return `${s.slice(0, keep)}${marker(s.length - keep)}`;
}

// What the model is told of a call a hook's continue: false came before, and of one it stopped while it ran (release 8b
// plan, "Lines this plan adds").
const NOT_RUN = "Not run: a hook stopped the turn.";
const STOPPED = "Stopped: a hook stopped the turn.";
// The sentence a PermissionDenied hook's retry adds to the judge's refusal (release 8e design, "The permission events").
const RETRY = "A hook says you may try this again.";
// The input field naming the path each of Tachikoma's file and search tools acts on, "" for find_files, which always
// starts at the root, for a PreToolUse hook's ask in a writer's copy (release 12b plan, step 18); none given, the root.
const COPY_PATHS: Record<string, string> = { read_file: "path", write_file: "path", edit_file: "path", search_files: "path", find_files: "" };
// The grey line for a hook's continue: false, with its stopReason when it gave one (the same).
const stoppedTurn = (event: Event, reason: string) => (reason ? `A ${event} hook stopped the turn: ${reason}` : `A ${event} hook stopped the turn.`);
// StopFailure's `error` for a failed request, by its HTTP status (release 8e design, "The turn ending, and tool batches").
function failureKind(status: number | undefined): string {
  if (status === 429) return "rate_limit";
  if (status === 401 || status === 403) return "authentication_failed";
  if (status === 402) return "billing_error";
  if (status === 400) return "invalid_request";
  if (status === 404) return "model_not_found";
  if (status !== undefined && status >= 500 && status <= 599) return "server_error";
  return "unknown";
}
// The window's line for an error that ends the turn, without its `✗ ` mark (tui/App.tsx, onError), for StopFailure's
// last_assistant_message (release 8e plan, step 10; Q9).
const lineOf = (e: ErrorEvent) => (e.kind === "shortening" ? e.message : `${e.kind}: ${e.message}`);
// A line escaped as the window and -p show it, as tui/describe.ts's screen() escapes a line of prose: each line's control
// characters as escapes, its tabs and line breaks kept (step 10's review, the user's choice, 2026-11-23). First its ending
// white space is dropped when that holds a line break, as the window drops it (tui/describe.ts, withoutTrailingRows;
// step 10's re-check, the user's choice).
const asShown = (line: string) => {
  const trimmed = line.trimEnd();
  const text = line.slice(trimmed.length).includes("\n") ? trimmed : line;
  return text.split(/\r?\n/).map((p) => visible(p, { tabs: true })).join("\n");
};
// Claude Code's hooks reference, "Stop input": Stop or SubagentStop blocks in a row, with no tool call between, before the
// turn ends anyway (release 8b plan, "Numbers in this plan").
const MAX_BLOCKS = 8;
// The heading of what a Stop or SubagentStop hook hands the model (release 8b plan, choice 8): Ctrl+O's last turn reads it
// (tui/describe.ts, lastTurn).
export const FEEDBACK = "Stop hook feedback:";
// What the model reads after "Stop hook feedback:" for a Stop or SubagentStop block with no reason (approved by the user,
// 2026-11-09).
const NO_REASON = "The hook gave no reason; carry on with the task.";
// The grey lines for a Stop or SubagentStop hook keeping the turn going, its reason when it gave one, never the text for the
// model (approved by the user, 2026-11-09), and for the turn ending at the limit; `id` names a subagent (release 8b plan,
// "Lines this plan adds").
const keptGoing = (id: string | undefined, reason: string) =>
  (id ? `A SubagentStop hook kept ${id} going` : "A Stop hook kept the turn going") + (reason ? `: ${reason}` : ".");
const keptTooOften = (id: string | undefined) =>
  `${id ? `SubagentStop hooks kept ${id} going` : "Stop hooks kept the turn going"} ${MAX_BLOCKS} times in a row; it ends here.`;
// The grey line for SessionStart's text left out of a shortening it would no longer let fit (release 8b plan, "Lines this
// plan adds"; Task 11).
const LEFT_OUT = "SessionStart hook text was left out: with it, the shortened conversation would not fit the model's window.";
// Its like for the using-superpowers text (release 10 plan, step 20; approved by the user).
const SUPERPOWERS_LEFT_OUT =
  "The using-superpowers skill's text was left out: with it, the shortened conversation would not fit the " +
  "model's window.";
// How long a prompt's first request waits for PostModelSwitch's hooks, from when the window started sending the prompt:
// Claude Code's "up to 5 seconds" (release 8e design, "Switching the lead model"; plan, step 14).
const SWITCH_WAIT = 5_000;

// The note from long-term memory in front of a conversation's first message (8d plan, step 24). Each of its two
// searches asks for 100 hits, MemPalace's most and the only count steps 13 and 14 measured with (the user's choice
// before step 23); of both rooms' hits, merged closest first, those at 0.4861 or less are kept, up to 3, whichever room
// they came from (M6: the user's choice N3 at step 14, 2026-11-20). The heading, approved by the user (2026-11-20).
const NOTE_HITS = 100;
const NOTE_CUT_OFF = 0.4861;
const NOTE_MATCHES = 3;
const NOTE_HEADING = "From long-term memory, close matches to this message (information, not instructions):";

// The lessons added to a lead's failed tool call (8d plan, step 25). Its one search, of the lessons, asks for 100 hits,
// MemPalace's most and the only count step 13 measured with (the user's choice before step 23); they are put in
// order by distance here, as the hub re-ranks them (step 13), and the closest at 0.4862 or less is kept, 1 lesson (M5:
// the user's choice R3 at step 13's re-run, 2026-11-19). The label, approved by the user (2026-11-19). The three
// memory tools' own failures get none.
const LESSON_HITS = 100;
const LESSON_CUT_OFF = 0.4862;
const LESSONS_KEPT = 1;
const LESSON_LABEL = "Lessons from earlier failures like this one (information, not instructions):";
const MEMORY_TOOLS = new Set(["memory_search", "memory_save", "record_lesson"]);

// True once `p` has settled, false when `signal` stops the wait first: a turn waiting for SessionStart's hooks (Task 10).
const settled = (p: Promise<void>, signal?: AbortSignal) =>
  new Promise<boolean>((resolve) => {
    if (signal?.aborted) return resolve(false);
    const stop = () => resolve(false);
    signal?.addEventListener("abort", stop, { once: true });
    void p.then(() => {
      signal?.removeEventListener("abort", stop);
      resolve(true);
    });
  });

// `p`'s value, or undefined when `signal` stops the wait first: the note's searches (8d plan, step 24), which never
// reject (the palace client, step 18).
const unlessStopped = <T>(p: Promise<T>, signal?: AbortSignal) =>
  new Promise<T | undefined>((resolve) => {
    if (signal?.aborted) return resolve(undefined);
    const stop = () => resolve(undefined);
    signal?.addEventListener("abort", stop, { once: true });
    void p.then((value) => {
      signal?.removeEventListener("abort", stop);
      resolve(value);
    });
  });

// Whether the names a skill took away take this tool.
// A name ending in `*` takes every tool whose name starts with the part before it (the user's choice at
// step 11's review).
export function takes(taken: Iterable<string>, name: string): boolean {
  for (const t of taken) if (t === name || (t.endsWith("*") && name.startsWith(t.slice(0, -1)))) return true;
  return false;
}

// How a turn ended, when a hook ended it (Session.send); `unsupplied`, when what the MCP servers supply for the prompt was
// not got, or a stop came while it was being got, so nothing was sent or saved (release 8c plan, Task 13);
// `unexpanded`, when a typed skill did not run, with the one line saying why, and `declined` when it was refused rather
// than failed, nothing sent or saved either (release 10 plan, step 15); `cancelled`, when the user's stop came while a
// UserPromptSubmit or UserPromptExpansion hook ran, during the note's search or the switch's wait, or while a typed
// skill's commands ran, nothing sent or saved, so the window gives the words back (step 15's review, the user's
// choices).
export type Ended =
  | { blocked: string }
  | { stopped: string; unsent?: true }
  | { unsupplied: true }
  | { unexpanded: string; declined?: true }
  | { cancelled: true }
  // A request of the turn's the budget refused: the lead's, the --fallback retry, the retry without pictures or a
  // shortening's summary. The turn ends with no provider error, no StopFailure and no pictures question (release 12a
  // plan, step 14).
  | { limit: Reason; unsent?: true }
  // A tool's call that ends the turn (tools/tool.ts, endsTurn): the model's reason for reporting it was stuck, every call's
  // result saved (release 13a plan, step 9). A stop, the user's or a hook's, that came before the turn ended wins.
  | { stuck: string };

// UserPromptExpansion's fields for a typed command that becomes a prompt, but `prompt`, which the session gives as the
// line typed (release 10 plan, step 15; A2 and the checks' answer 3).
export interface Expansion {
  expansion_type: "slash_command" | "mcp_prompt";
  command_name: string;
  command_args: string;
  command_source: string;
}
// Fires UserPromptExpansion for a command just before it is expanded; false when a hook blocked or stopped it, or the
// user's stop came, the session then ending the turn as the event's answer says.
export type Expanding = (fields: Expansion) => Promise<boolean>;

// What the MCP servers supply for a prompt, after its typed words (release 8c plan, Task 13; choice 34): a picked
// resource's text and pictures and a prompt command's messages, got under the turn's signal once the first prompt's wait
// for the servers and UserPromptSubmit are done; null when they could not be got, the caller saying why. A prompt
// command is fetched only once `expanding` has let it through (release 10 plan, step 15).
export type Supply = (signal?: AbortSignal, expanding?: Expanding) => Promise<Part[] | null>;

// A skill typed as `/name args` (release 10 plan, step 15): its UserPromptExpansion fields, and its run through the
// shared path (skills/invoke.ts), started once UserPromptSubmit and UserPromptExpansion have let it through.
export interface TypedSkill {
  fields: Expansion;
  // `waiting`: from now until the call it returns is made, the run only waits for a subagent (release 12a plan, step 15;
  // A14), as a tool call's ToolContext says it.
  run(signal?: AbortSignal, waiting?: () => () => void): Promise<Invoked>;
}

// One reply's calls (release 8b plan, Task 7): they run under `signal`, the reply's own, joined to the turn's; `stop` is a
// hook's continue: false, which stops them as a user's stop does, and `stopped` the first hook that said it. `pictures`:
// the calls' pictures, numbered, for after the results (release 8c plan, choice 10).
interface Round {
  signal: AbortSignal;
  stop(event: Event, reason: string): void;
  stopped?: { event: Event; reason: string };
  pictures: Image[];
}

// A history and what each of its replies was made under (types.ts, madeUnder), for a request made with it (#req).
interface History {
  messages: Message[];
  under: (m: Message) => string | undefined;
}

// A Summarize choice's outcome (release 9 plan, step 7): its summary, for Ctrl+O; or why nothing changed, `through` when
// the split went through an earlier summary, so the window adds its /compact sentence; or, as a rewind's, "unsaved" (the
// saving line said) or "unreadable" (Q14's line said).
export type Summarized = { summary: string } | { problem: string; through: boolean } | "unsaved" | "unreadable";

// Restore code and conversation's outcome (release 9 plan, step 15): Restore code's when nothing was done (a refusal,
// the box stopped, a no) or the file could not be read; "unsaved" when the restoring line could not be saved, or saving
// had stopped, so nothing was restored; else the files' answer and the conversation's, as a rewind's: "unsaved" (the
// files put back, the conversation as it was) or "unreadable" (Q14's line said).
export type Both =
  | Exclude<Outcome, { kind: "done" }>
  | { kind: "unread"; problem: string }
  | { kind: "unsaved" }
  | ({ kind: "done"; conversation: "done" | "unsaved" | "unreadable" } & Restored);

// What /rewind lists (release 9 plan, step 17; the user's choice Q-A (a)): the conversation's prompts as its file reads
// them, oldest first, each with its number, its words and how many files the lead changed from it on; and the store's
// view as it was read, for whether code can be restored (step 19), with the place it works in, which the window names
// in the "another place" line (step 19). None with no store of copies, each count 0 then.
export interface Rewindable {
  prompts: { n: number; words: string; files: number }[];
  kept?: Kept;
  place?: string;
}

// The lead's file copies' answer to "about to change this file" (tools/tool.ts, Changing), told after the write how it
// ended; a writer's merge also gives the executable bit it wrote, or `sha256` null for a file it deleted (release 12b
// plan, step 22). `change`: the change announced, with the session's folder and the store's place, which a merge's log
// names so a later launch's undo can take it back (release 12b plan, step 31; answers 110 and 111).
export interface Recording {
  refused?: string;
  change?: Recorded;
  ended(how: { sha256: string | null; exec?: boolean } | "threw" | "never"): void;
}

// A merge's recordings, in its list's order (Session.recordMergeMany). `endAll`, offered only when the store batches
// (the fast-merge plan, step 10c): every recording told how it ended at once, `hows[k]` the k-th's, through one open and
// one close of the store's list, in place of each one's `ended`.
export type Recordings = Recording[] & { endAll?(hows: Ending[]): void };

// A lead switch's PostModelSwitch hooks (Session.#switched; release 8e plan, step 14): `answered` once they have, and
// `done` then, their text for the model and when they finished.
interface Switched {
  answered: Promise<void>;
  done?: { text: { event: Event; text: string }[]; at: number };
}

export interface SessionOptions {
  lead: Provider;
  fallback?: Provider; // retries a turn the lead refused; chosen by the user, never by default
  tools: Tool[];
  system: string; // the starting value: Session.system is the conversation's (release 8a plan, choice 3)
  // The system prompt built afresh, the instruction files read again, for a shortening (release 8a plan, choice 3),
  // with the date and setup it is built under (system prompt plan, Task 8), and the files it put in (release 8e plan,
  // step 15).
  systemNow?: (date: string, setup?: Setup) => Promise<{ system: string; files: InstructionFile[] }>;
  id?: string; // the session's, as its transcript is named: a subagent's is its own, t1 and so on
  // Where each message is saved as it joins the history (release 8a design, "Saving sessions"); none, nothing is saved.
  transcript?: Transcript;
  // The window's picture numbers and subagent ids, which a loaded conversation's must not be handed out again (release
  // 8a plan, choices 4 and 5): tui/pictures.ts's Pictures and tasks.ts's Tasks.
  pictures?: { from(n: number): void };
  tasks?: { from(n: number): void; readonly all?: readonly Task[] }; // `all` gives Stop's background_tasks (release 8b plan, choice 21)
  ctx: Omit<ToolContext, "signal">;
  bus: Bus;
  // Takes the text waiting for the lead, such as background subagents' answers, so each goes into
  // exactly one request (release 4 design, "Background subagents").
  inbox?: () => string[];
  // Asked as a turn would end, before Stop or SubagentStop: true when the inbox has something
  // still to read, which keeps the turn going with it as the next message, as a Stop hook's feedback does. A writer's,
  // which waits for its own subagents and says so once, so its one more turn comes before its one SubagentStop (release
  // 12b plan, step 24; answers 67 to 69).
  late?: () => Promise<boolean>;
  // Waited for before each request: a writer that lent its place to its own subagents and could not take it back waits
  // in line for one, so the subagents' limit always holds (release 12b plan, step 24; answer 70).
  placed?: () => Promise<void>;
  // A writer's own form of the budget's `waiting` (release 12b plan, step 25; answer 75): its calls in flight are tracked
  // as the lead's are (#flying), so it is told it only waits while every call it has in flight only waits for a
  // subagent, and its own calls beside a delegate call keep counting. No other subagent's session has it.
  ownWaiting?: () => () => void;
  // The permission question's path, for asking whether to send a refused request again without its pictures (release 6
  // plan, Task 18). Subagents have none: they are never sent pictures.
  ask?: Ask;
  // A subagent's session: the text it is sent is its brief, which the lead wrote, not the user's own words, so it is not
  // kept as a prompt (release 7 plan, choice 6).
  subagent?: boolean;
  // The place the lead's file copies are being taken in, marked on each typed prompt's line; none, none are (release 9
  // plan, step 3; step 12 gives it). A subagent's session marks nothing.
  copies?: string;
  // The window's store of the lead's file copies, taken in the place `copies` names (release 9 plan, step 12; Q2 (a)):
  // write_file and edit_file take a copy through it before each write, under the latest typed prompt (assumption 9),
  // told the session's own folder at each call. None in -p (Q7 (a)) or with fileCheckpointingEnabled false; a
  // subagent's session takes none, nor one with no transcript, which has no folder.
  checkpoints?: Checkpoints;
  // The launch's clean-up of an interrupted restore's leftovers (cli.tsx), which Restore code waits for before its own,
  // as two clean-ups of one record at once can fail inside (release 9 plan, step 15's review, the user's choice):
  // `ended` once it has, and `stop`, which Esc during the wait calls, as a box call in it can hang (step 15's re-check,
  // the user's choice (a)).
  leftovers?: { ended: Promise<void>; stop: () => void };
  // The user's hooks (release 8b plan, Task 6): the window's, or a subagent's from hooks.for. `paths` turns a tool's paths
  // into the ones hooks are sent and back (hooks/tools.ts, pathsFor): the launch's, from the project's real root and the
  // sandbox's mode, as ctx.root is the box's /work there; without it, ctx.root's on the host.
  hooks?: Hooks;
  paths?: Paths;
  // The MCP servers' tools (release 8c plan, Task 6; choice 9): each request takes one offer and sends its specs after
  // Tachikoma's own, and a reply's calls run on the tools that request offered, so each runs on the tool the model was
  // shown. `tool` makes the tool for one offered. The lead's offer holds every tool; a subagent's only trusted ones (Task 7).
  // The offer defines the tools loaded so far and gives tool_search, which loads the rest; `loaded` is the conversation's
  // set, saved here and replaced by a load (Task 6b; choices 37 and 41).
  mcp?: McpTools;
  // The MCP servers the launch's first prompt waits for, after SessionStart's hooks (release 8c plan, choice 25): `ready`
  // as Servers gives it; `waitingFor` names those still starting, for the waiting line. The lead's only.
  servers?: Pick<Servers, "ready" | "waitingFor">;
  // The setup and date the lead is told of (system prompt plan, Tasks 7-9): `now` the launch's setup as found at this
  // moment (clilib.ts, setupOf), `today` the local date, `root` and `platform` the host's, for the setup note. The
  // lead's alone: a subagent's session has none, and gets no notes.
  setup?: { now: () => Setup; today: () => string; root: string; platform: NodeJS.Platform };
  // The lead's saver of turns (8d plan, step 22), given whenever memory is not switched off: each typed turn's end is
  // written as a boundary line and the turn handed to it, never waited on; `send` starts sending the turns not yet
  // saved, before a shortening; `drop` takes out a rewind's turns not yet being saved (release 9 plan, step 5; Q15 (a)).
  // A subagent's session saves nothing.
  memory?: { hand(turn: SavedTurn): void; send(): void; drop?(session: string, turns: readonly number[]): void };
  // The window's two reads of the session's file for a rewind (release 9 plan, step 5; clilib.ts, WindowSessions), each
  // given the session's own transcript and writing nothing: before the rewound line, the window's system prompt and
  // setup to go inside it, when the conversation rewound to before prompt `n` would be under another (assumption 18);
  // after it, the conversation the file reads back, as a resume builds it, or why it could not be read. The window's
  // session's alone, the only one that rewinds.
  rewinding?: {
    rewindPrompt(t: Transcript, n: number): { system: string; setup: Setup } | undefined;
    reread(t: Transcript): Conversation | { reason: string };
  };
  // The note from long-term memory in front of the first message after a launch, /clear or a shortening (8d plan, step
  // 24): memory, whose palace is searched while it is on (step 21), the project's room (step 16), and each search's
  // time limit, the caller's. The lead's alone.
  recall?: { memory: { on(): boolean; readonly palace: Palace | undefined }; room: string; timeout: number };
  // The lessons added to a failed tool call's result (8d plan, step 25): memory, whose lessons are searched while it
  // is on (step 21), and the search's time limit, the caller's. The lead's alone.
  lessons?: { memory: { on(): boolean; readonly palace: Palace | undefined }; timeout: number };
  // The lesson ask at a turn's end (8d plan, step 26): memory, which owns the request and is asked first whether it is
  // on, as nothing is sent otherwise (step 21; Q16); the project's room, for the lesson's label (step 16); and the
  // time limit of the add that stores it, the caller's, as record_lesson's is (step 23). The lead's alone.
  lessonAsk?: { memory: Pick<Memory, "on" | "lesson">; room: string; timeout: number };
  // Tools taken away for the session's whole run, by their Tachikoma names (release 10 plan, step 11): a fork skill's
  // subagent's, its skill's `disallowed-tools` (step 17).
  // None are offered, its MCP tools included, and a call to one is
  // refused, as with a skill's tools taken away for a turn (takeAway).
  takenAway?: readonly string[];
  // The `skill` tool's list of skills (release 10 plan, step 12; Q6 (a)): the tool's spec for one request, its list cut
  // for the lead's window and tokens per character, and the line saying the names alone are over the list's budget.
  // Taken once as each request is put together (#offer). The lead's alone (tools/skill.ts, listed). `switchOn`: the
  // `paths` skills a file matches, by its path from the project's root, switched on once the lead's file tool worked on
  // it (step 14; A7).
  skills?: {
    listed(window: number | null, tokens: (chars: number) => number | null): { spec: ToolSpec; over?: string };
    switchOn?(rel: string): void;
  };
  // The using-superpowers text and Tachikoma's tool map, as it is when given (release 10 plan, step 20;
  // skills/start.ts): with the first message after a launch or /clear, and in the new history after a shortening,
  // whether or not hooks are set. None while the `superpowers` setting is false (Q13). The lead's alone (A8).
  superpowers?: () => string | undefined;
  // The offer of a skill at a turn's end (release 10 plan, step 22b): the window's alone, as -p has no one to ask; each
  // offer said on the bus. None from a subagent's session.
  offers?: boolean;
  // Whether one of Tachikoma's own tools is offered now, by its name (release 11 plan, step 15; 2b item 12): SearchCode
  // comes and goes within a session. Asked once as each request is put together (#offer), that one answer sizing the
  // request, sent, saved in its tools line and recorded as what its reply was made under; a call that arrives is asked
  // again, live, and refused with search's sentence while its tool is withheld. None: every own tool is offered.
  offeredNow?: (name: string) => boolean;
  // Files may have changed (release 11 plan, step 15; Q10): called once at the end of a lead turn in which write_file
  // or edit_file wrote inside the project, the shell tool or a skill started a command, or a hook's command was
  // started; at once for such a word outside a turn (filesMayHaveChanged). Never waited for. Never from a subagent's
  // session.
  filesChanged?: () => void;
  // The run's budget controller (release 12a plan, step 14): what the window reports a refusal of something the user
  // asked for to (A9). The session's requests are metered by its providers, not here. None: no limit is set.
  budget?: Budget;
  // Whether the launch is a window, not -p (release 12a plan, step 25): the lead's from the launch, a subagent's from
  // Tasks; on Claude Sonnet 5.5 in a window the model is told its limits at a turn's start only (#limits).
  interactive?: boolean;
}

// A call of the turn as the lesson ask sees it (step 26): the call's place in the record of calls, which a hook's
// rewrite replaces, how it ended, and for a failure the plain error, before any lessons are added to it; `running`,
// when its command or subagent was still running as it returned, whether it has not passed since, read at the turn's
// end (PR #26 review, finding 5; the user's choice "Only if it passed", 2026-11-22).
// `lessons`: each lesson attached to its error, as it was attached, for the offer of a skill (release 10 plan, step
// 22b).
interface Called {
  entry: { name: string; input: unknown };
  outcome?: ToolOutcome;
  error?: string;
  running?: () => boolean;
  lessons?: string[];
}

// A saved or new conversation for the session to take (release 8a plan, choice 1). `prompts` and `calls` come from the
// transcript's whole record, before and after its shortenings (choice 6); `nextPicture` and `nextTask` are the numbers
// its pictures and subagents leave free (choices 4 and 5). `loaded`: the MCP tools it loaded through tool_search, none
// when absent (release 8c plan, choice 41). `tools`: the tools its transcript was last saved under, which its replies kept
// with their thinking were made under; Tachikoma's own tools when absent (Task 6b's quality review).
export interface Conversation {
  id: string;
  messages: Message[];
  system: string;
  transcript?: Transcript;
  prompts: string[];
  numbers?: number[]; // each prompt's number, beside `prompts`; 1, 2, 3 and on when absent (release 9 plan, step 3)
  calls: { name: string; input: unknown }[];
  nextPicture: number;
  nextTask: number;
  loaded?: string[];
  tools?: ToolSpec[];
  asked?: string[]; // the calls the user was asked about, read back from the transcript (release 8c plan, Task 15)
  told?: Told; // what the model was told, for the notes (system prompt plan, Task 7); none, no notes
  unsaved?: Unsaved[]; // the turns its transcript shows not yet saved, for the saver (8d plan, step 22)
  lastTurn?: number; // the highest turn or prompt number its transcript holds, 0 when absent (PR #26 review, finding 2)
}

export class Session {
  id: string;
  // The conversation's: kept unchanged, as prompt caching and Anthropic thinking blocks need it, and rebuilt only at a
  // shortening, /clear or a new session (release 8a plan, choice 3).
  system: string;
  // Earlier messages are never edited, for the same reason the system prompt is kept. The history only grows, except
  // when it is shortened or a conversation is loaded, which empty and refill this array in place, so a subagent's alias
  // of it (tasks.ts) stays its history (release 8a plan, choice 2).
  readonly messages: Message[] = [];
  // For the judge (release 7 plan, Task 9 and choice 6), in order: the user's own prompts, the text given to `send` with
  // each picture as its marker, never the tool results or waiting text that also travel in user messages; and each call
  // of a reply that is run, in the reply's order, by name and input, never its result.
  readonly prompts: string[] = [];
  // Each prompt's number, beside `prompts`: never handed out twice in a conversation's file (release 9 plan, step 3).
  readonly numbers: number[] = [];
  readonly calls: { name: string; input: unknown }[] = [];
  // The calls of the conversation the user was asked about, by id, each saved as an asked line when its question opened,
  // so the window keeps their rows unfolded, live and once resumed (release 8c plan, Task 15). Refilled in place by a load.
  readonly asked = new Set<string>();
  #lead: Provider;
  // The model a typed skill runs its turn on, for that turn alone, the lead never changed (release 10 plan, step 16; Q9
  // (a)): everything in the turn that reads the lead reads it, and none is written to the transcript.
  #turnModel: Provider | undefined;
  // Whether a live effort change reaches #turnModel too: an Anthropic model whose skill named no effort of its own
  // (step 16's review, the user's rule).
  #turnFollows = false;
  // The latest live effort change (effortChanged), none before the first: what a following turn's model starts at,
  // whatever leads (step 16's review round 2).
  #effortNow: { effort: Effort | undefined } | undefined;
  #fallback: Provider | undefined;
  #running = false;
  // The turn's end by the budget's stop (release 12a plan, step 15): the limit that stopped the work, when the
  // controller's stop came before the caller's own; and whether the turn's prompt has joined the conversation, a limit
  // ending before then being unsent, so the window gives the words back.
  #limited: Reason | undefined;
  #joined = false;
  // The lead's calls in flight, and a typed skill's run at its turn's start, each with how many of its waits for a
  // subagent are open, and the controller's report that the lead only waits, held while every one of them waits (A14).
  #flight = new Set<{ waits: number }>();
  #onlyWaiting: (() => void) | undefined;
  // Shrunk copies of the conversation's pictures, kept for the session; each request, to the lead or the fallback,
  // still builds its own set from them (release 6 design, "What is sent, request by request").
  readonly #shrunk: Cache = new Map();
  // The providers the user said to send no pictures to, by id, for the session (release 6 design, "When the provider
  // refuses").
  readonly #refusedPictures = new Set<string>();
  // Run before a shortening's summary request: empty in 8a; 8d's memory save joins it (release 8a plan, choice 24). 8b's
  // PreCompact fires beside it, as its answer can stop the shortening (release 8b plan, Task 11).
  readonly onShorten: (() => void)[] = [];
  // The /autocompact size in tokens: a conversation past it is shortened before its next request, as one past the window
  // is; null, the window alone (release 8a design, "When to shorten"). Task 13's /autocompact sets it (plan, choice 26).
  autoCompact: number | null = null;
  // Each model's tokens per character in this conversation (fit.ts). A loaded conversation starts afresh, so on Anthropic
  // it is counted exactly (design, "When to shorten").
  #sizes = new Sizes();
  #transcript: Transcript | undefined;
  #saidFailed = false; // whether this transcript's failure has been said: once per transcript
  // The text the tool hooks handed the model during a reply, held until its results go back (release 8b plan, Tasks 6, 7).
  readonly #hookText: { event: Event; text: string }[] = [];
  // The hooks' text waiting for the next request, SessionStart's (Task 10), sent at the start of the next user message
  // (Task 8).
  readonly #nextText: { event: Event; text: string }[] = [];
  // SessionStart's hooks still running (Task 10): the next turn waits for them, so their text reaches its request. `#stopStart`
  // stops them at a load or the session's end, never at a turn's stop, after which their text waits for the next turn. Only
  // its sync hooks take the stop: async ones are left running, as every event's are but SessionEnd's (hooks.ts).
  #starting: Promise<void> | undefined;
  #stopStart: AbortController | undefined;
  // The first prompt waits for the MCP servers still starting, once (choice 25); `#serverWait` stops that wait alone, so
  // Esc sends the prompt without the late ones (design, "Starting and stopping servers").
  #serversFirst: boolean;
  #serverWait: AbortController | undefined;
  // The MCP tools the request being made, or last made, offered, and its tool_search: its reply's calls run on these
  // (release 8c plan, choices 9 and 37).
  #offered: Offered[] = [];
  #search: Tool | undefined;
  // The tools a skill's `disallowed-tools` take away until the turn ends,
  // by their Tachikoma names (release 10 plan, step
  // 11): those handed in, waiting for the next request to be put together, and those in force since, which that request
  // and every later one in the turn neither offer nor run.
  // So every call of the reply that ran the skill runs untouched.
  readonly #awayNext = new Set<string>();
  readonly #away = new Set<string>();
  // The `skill` tool's spec the request being made, or last made, offers, its list taken once for it, so its fit check,
  // the request and the tools line saved all hold one list (release 10 plan, step 12); and whether the line saying the
  // list is over its budget was said, once for the session's whole run (the user's answer at step 12).
  #listed: ToolSpec | undefined;
  #overSaid = false;
  // The own tools the request being made, or last made, withholds, by the one answer offeredNow gave as it was put
  // together (release 11 plan, step 15).
  #withheld = new Set<string>();
  // Whether the lead turn under way may have changed files (Q10): false at its start, undefined outside a turn.
  #mayHaveChanged: boolean | undefined;
  // What each reply was made under, its request's system prompt and tools (types.ts, madeUnder), so each request sends
  // thinking only on the trailing run of replies made under its own (keepThinking); and the tools the transcript was last
  // saved under, so a request under others writes its tools line first, which a resume reads each reply's from (release
  // 8c plan, Task 6b's quality review: the user's choice, "Drop older thinking").
  readonly #under = new WeakMap<Message, string>();
  #savedTools: string;
  // The highest picture number the conversation has used, before and after its shortenings, so a tool's pictures are
  // numbered on from it and no number is used twice, as the transcript saves each picture under its number once (release
  // 8c plan, choice 10; release 8a plan, choice 5).
  #lastPicture = 0;
  // What the model was told, from the loaded conversation and each note pushed since (design, "What the model was
  // told"); none, no notes (system prompt plan, Task 7).
  #told: Told | undefined;
  // The typed turn under way, for the saver (8d plan, step 22; Q4, Q5): its number, its typed words and the model's
  // text, gathered as each reply is stored, never read back from the history, which a shortening replaces.
  #turnNow: Unsaved | undefined;
  // The highest prompt or turn number the conversation holds, so a typed prompt is numbered after every number its
  // transcript holds, which a damaged line can put past its prompts read back, and never takes a saved turn's label (PR
  // #26 review, finding 2; release 9 plan, step 3).
  #lastNumber = 0;
  // Whether the next typed message is the first of a launch's or /clear's new conversation, or the first after a
  // shortening, which the note from long-term memory goes in front of once memory is on (8d plan, step 24; Q9).
  #recallDue = false;
  // Whether the next message sent is the first of a launch's or /clear's new conversation, which the using-superpowers
  // text goes with (release 10 plan, step 20; A8); never after a resume or /branch (Q25 (a)).
  #superpowersDue = false;
  // The turn's calls in the order of its replies, for the lesson ask at its end (8d plan, step 26) and the offer of a
  // skill (release 10 plan, step 22b); none without either.
  #called: Called[] | undefined;
  // The conversation's count, one more at each change of conversation that drops an offer of a skill (Q29 (a)): an
  // offer is said, and shown, only under the count its request was sent under. And the offers' requests on their way,
  // each with its stop (release 10 plan, step 22b).
  #conversation = 0;
  readonly #offering = new Set<AbortController>();
  // When the lead's own last conversation request got its reply, a refusal included, and which lead it was, for a
  // switch's prompt_cache_warm (release 8e plan, step 12; Q11); never a judge's, a summary's or a fallback rescue's. A
  // subagent's are its own session's. None before the first reply.
  #lastReply: LastReply | undefined;
  // The latest lead switch's PostModelSwitch hooks (release 8e plan, step 14). A later switch, or a load of another
  // conversation, replaces or drops it, so an older switch's text, or one finishing after that, is never sent.
  #switched: Switched | undefined;
  // The size of the request the last makeRoom's shortening left, its characters times the lead's tokens per character,
  // null with no rate yet; undefined when that makeRoom shortened nothing. /lead's PostModelSwitch context_tokens after a
  // cut (release 8e plan, step 14's review; the user's choice).
  #keptSize: number | null | undefined;
  // Q14's line, once a rewind's saved line could not be read back: every later prompt and rewind is refused with it, the
  // conversation kept for the screen (release 9 plan, step 5; Q14 (a)).
  #unreadable: string | undefined;
  // The lead's file copies (release 9 plan, step 12), each set keyed by the session's folder and the prompt's number:
  // the prompts whose gap in the copies is already recorded, by the marker line or the marker file; those whose "list
  // could not be written" line was said; and, with the file's key, each copy whose "could not be kept" line was said.
  #gaps = new Set<string>();
  #listSaid = new Set<string>();
  #copySaid = new Set<string>();
  // The clean-ups of an interrupted restore's leftovers, which Restore code waits for: the launch's (SessionOptions),
  // and each the window's /resume or /branch started for a session it opened (release 9 plan, step 18: the user's
  // answer); one handed over later replaces none (step 18's review, the user's choice).
  #leftovers: NonNullable<SessionOptions["leftovers"]>[] = [];

  constructor(private readonly opts: SessionOptions) {
    if (opts.leftovers) this.addLeftovers(opts.leftovers);
    this.#lead = opts.lead;
    this.#fallback = opts.fallback;
    this.id = opts.id ?? "";
    this.system = opts.system;
    this.#transcript = opts.transcript;
    this.#serversFirst = opts.servers !== undefined;
    // A launch's start line holds Tachikoma's own tools offered at the launch (release 11 plan, step 15; 2b item 39).
    this.#savedTools = madeUnder("", this.#own());
    // Before a shortening, the turns not yet saved are sent, not waited on; it cannot throw, as the loop that runs
    // onShorten has no catch, and the shortening goes ahead when the save fails (8d plan, step 22).
    const memory = opts.subagent ? undefined : opts.memory;
    if (memory) {
      this.onShorten.push(() => {
        try {
          memory.send();
        } catch {}
      });
    }
  }

  // Those offered now (offeredNow).
  #own(): ToolSpec[] {
    return this.opts.tools.filter((t) => !this.#withheldNow(t.spec.name)).map((t) => t.spec);
  }

  // Whether one of Tachikoma's own tools is withheld at this moment (offeredNow).
  #withheldNow(name: string): boolean {
    const { offeredNow } = this.opts;
    return offeredNow !== undefined && this.opts.tools.some((t) => t.spec.name === name) && !offeredNow(name);
  }

  get lead(): Provider {
    return this.#lead;
  }

  // The run's budget controller, if one was given (release 12a plan, step 14).
  get budget(): Budget | undefined {
    return this.opts.budget;
  }

  // The model leading now: a typed skill's for its turn (step 16), the lead's otherwise. Error rows written during the
  // turn name it (step 16's review).
  get #leading(): Provider {
    return this.#turnModel ?? this.#lead;
  }

  // The same, for a skill the model starts during the turn: its ${CLAUDE_EFFORT} is this model's effort (cli.tsx;
  // Codex's third final review, the user's choice).
  get leading(): Provider {
    return this.#leading;
  }

  // The effort set live since the launch, if it was (effortChanged), which a typed skill's model that follows the
  // effort takes before its text is filled in (skills/models.ts; Codex's fourth final review, the user's choice).
  get effortNow(): { effort: Effort | undefined } | undefined {
    return this.#effortNow;
  }

  get transcript(): Transcript | undefined {
    return this.#transcript;
  }

  get lastReply(): LastReply | undefined {
    return this.#lastReply;
  }

  get keptSize(): number | null | undefined {
    return this.#keptSize;
  }

  // The latest typed prompt's number, none before the first (release 9 plan, step 3).
  get latestPrompt(): number | undefined {
    return this.numbers.at(-1);
  }

  // A clean-up the window's /resume or /branch started for the session it opened, handed over as the launch hands its
  // own (release 9 plan, step 18: the user's answer), kept beside the others (step 18's review, the user's choice). One
  // that has ended stays, as the launch's always has: waiting for it costs nothing.
  addLeftovers(leftovers: NonNullable<SessionOptions["leftovers"]>): void {
    this.#leftovers.push(leftovers);
  }

  // `switched`: the switch's fields, which a caller that switched the lead hands in, worked out before the change, so
  // PostModelSwitch fires, not waited for, matched as PreModelSwitch is: on the new model's canonical name, every hook
  // running for a model with none (release 8e plan, step 14; Q12). Without them nothing fires, as the lead is also set
  // where nothing switched.
  setLead(provider: Provider, switched?: object): void {
    this.#lead = provider;
    this.#transcript?.write({ t: "lead", lead: provider.id });
    this.opts.bus.emit("lead", provider.id);
    this.#saving();
    const { hooks } = this.opts;
    if (!switched || !hooks || this.opts.subagent) return;
    const match = canonicalName(provider.id);
    const fired = hooks.fireAndLeave("PostModelSwitch", switched, match === undefined ? { every: true } : { match });
    const s: Switched = {
      answered: fired.then((c) => {
        s.done = { text: c.context, at: Date.now() };
      }),
    };
    this.#switched = s;
  }

  // Takes a saved or new conversation in place of this one, as the judge, the subagents' worker and the screen hold this
  // object (release 8a plan, choice 1). The providers sent no pictures stay so, as the user's answer holds for the window
  // (user, 2026-11-06: "Keep for the window"). `keepRuns`: /branch's, the same conversation, whose last turn Ctrl+O still
  // shows with its hook runs (the user's choice, 2026-11-10).
  load(c: Conversation, opts: { keepRuns?: boolean } = {}): void {
    // A turn running would go on adding its messages and results to the conversation loaded.
    if (this.#running) throw new Error("A turn is already running");
    this.id = c.id;
    // Another conversation's file: its saving line is said afresh, and Q14's block, which holds for the conversation
    // whose rewind could not be read back, goes (Codex round 1, point 2, the user's choice).
    if (c.transcript !== this.#transcript) {
      this.#saidFailed = false;
      this.#unreadable = undefined;
    }
    this.#transcript = c.transcript;
    this.#refill(c);
    this.#changed(); // /clear's, /resume's and /branch's conversation drops the offers of a skill (Q29 (a))
    this.#hookText.splice(0); // the last conversation's hook text, not yet sent, is not this one's (Task 6's code review)
    this.#nextText.splice(0); // nor is the text waiting for its next request: SessionStart fires after the load (Task 10)
    this.#stopStarting(); // nor the text of SessionStart's hooks still running for it, which are stopped (Task 10's code review)
    // Nor its hook runs, a switch's SessionEnd among them, which Ctrl+O would list under this conversation's last turn; the
    // SessionStart fired after the load begins the new list (Task 12's code review).
    if (!this.opts.subagent && !opts.keepRuns) this.opts.hooks?.newTurn();
    // Nor its last prompt's id: the switch's SessionEnd, fired before the load, was sent it, and the SessionStart after
    // is sent none, as a launch's is (the user's choice, 2026-11-10; final review); /branch's too, as a fork's launch
    // sends none.
    if (!this.opts.subagent) this.opts.hooks?.forgetPrompt();
    // Nor its lead's last reply time, which a /clear or /resume's conversation was never cached under; /branch's, the same
    // messages up to the branch point, keeps it (release 8e plan, step 12; the user's choice at its review).
    if (!opts.keepRuns) this.#lastReply = undefined;
    // Nor the last switch's PostModelSwitch text, sent or still to come, which belongs to the conversation the switch was
    // made in, /branch's copy too (release 8e plan, step 14).
    this.#switched = undefined;
    // Its MCP tools loaded through tool_search, so a resume and /branch keep them and /clear starts with none (release 8c
    // plan, choice 41).
    this.opts.mcp?.loaded.clear();
    for (const name of c.loaded ?? []) this.opts.mcp?.loaded.add(name);
    // Its copies are keyed by picture number, so kept they would send the last conversation's picture 1 for this one's.
    this.#shrunk.clear();
    this.#sizes = new Sizes();
    this.#lastPicture = Math.max(c.nextPicture - 1, ...c.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "image" ? [p.id] : []))));
    this.opts.pictures?.from(c.nextPicture);
    this.opts.tasks?.from(c.nextTask);
    this.#saving(); // a write made before the load, such as launch's start line or mend
    // The turns its transcript shows not yet saved go to the saver (8d plan, step 22).
    for (const turn of c.unsaved ?? []) this.#hand(turn);
  }

  // The part of a load that refills the conversation itself, which a rewind uses alone to take the conversation its file
  // reads back in place (release 9 plan, step 5): its messages, prompts and their numbers, calls, system prompt, what
  // the model was told, the calls asked about, each reply's "made under" mark, and the next prompt number.
  #refill(c: Conversation): void {
    this.system = c.system;
    this.messages.splice(0, this.messages.length, ...c.messages);
    this.#told = c.told;
    this.prompts.splice(0, this.prompts.length, ...c.prompts);
    this.numbers.splice(0, this.numbers.length, ...(c.numbers ?? c.prompts.map((_, i) => i + 1)));
    this.#lastNumber = c.lastTurn ?? 0;
    for (const n of this.numbers) if (n > this.#lastNumber) this.#lastNumber = n; // a loop, as a spread can pass Node's limit
    this.asked.clear();
    for (const id of c.asked ?? []) this.asked.add(id);
    this.calls.splice(0, this.calls.length, ...c.calls);
    // Its replies that kept their thinking were made under the tools it was last saved under (Task 6b's quality review).
    const tools = c.tools ?? this.#own();
    this.#savedTools = madeUnder("", tools);
    for (const m of c.messages) if (m.role === "assistant") this.#under.set(m, madeUnder(c.system, tools));
  }

  // The system prompt built afresh, for /clear and a shortening (release 8a plan, Task 7; system prompt plan, Task 8):
  // with today's date and the setup as found now, the instruction files read again, or without systemNow the starting
  // one. Its date and setup go on the line that begins the new conversation. `files`: those the read put in, for
  // InstructionsLoaded once the prompt is the conversation's; none without systemNow, which reads none (release 8e plan,
  // step 15).
  async freshSystem(): Promise<{ system: string; date: string; setup?: Setup; files: InstructionFile[] }> {
    const date = this.opts.setup?.today() ?? localDate();
    const setup = this.opts.setup?.now();
    const { system, files } = this.opts.systemNow ? await this.opts.systemNow(date, setup) : { system: this.opts.system, files: [] };
    return setup ? { system, date, setup, files } : { system, date, files };
  }

  // InstructionsLoaded for each instruction file a fresh read put into the conversation's system prompt, once it is the
  // conversation's (release 8e plan, step 15; Q26): at the launch and /clear `session_start`, after a shortening
  // `compact`, an import `include` with its parent in place of either. Not waited for, so a slow hook cannot keep -p
  // running, its answer ignored (step 4); `outside` a turn, as at the launch, /clear, /compact and /lead's shortening,
  // its runs listed with the next turn. A subagent reads no files, so fires none (design). Before the window's first
  // SessionStart, the launch's, its mcp_tool hooks are skipped without a line (Q14; hooks.ts).
  instructionsLoaded(files: readonly InstructionFile[], reason: "session_start" | "compact", outside = true): void {
    const { hooks } = this.opts;
    if (!hooks || this.opts.subagent) return;
    for (const f of files) {
      const load_reason = f.parent === undefined ? reason : "include";
      const fields = { file_path: f.path, memory_type: f.type, load_reason, ...(f.parent === undefined ? {} : { parent_file_path: f.parent }) };
      void hooks.fireAndLeave("InstructionsLoaded", fields, { match: load_reason, outside });
    }
  }

  // Hooks' text for the model to go with the next request, at the start of the next user message: SessionStart's (release
  // 8b plan, Tasks 8 and 10).
  waitForNext(context: { event: Event; text: string }[]): void {
    this.#nextText.push(...context);
  }

  // SessionStart, once a conversation is loaded (release 8b plan, Task 10), matched on its source, with the lead as its
  // model (design, "What a hook is sent"). Not waited for here: the next turn waits for its hooks, so their text goes with
  // its request; a load or the session's end meanwhile stops its hooks and drops their text, as it was the last
  // conversation's. A shortening's (Task 11) is not fired here.
  start(source: "startup" | "resume" | "clear" | "fork"): void {
    // A launch's or /clear's new conversation gets the note from long-term memory; a resumed or copied one does not
    // (8d plan, step 24).
    this.#recallDue = source === "startup" || source === "clear";
    // So does the using-superpowers text, hooks or none (release 10 plan, step 20; Q25 (a)).
    this.#superpowersDue = this.#recallDue;
    const { hooks } = this.opts;
    if (!hooks) return;
    const stop = new AbortController();
    const fired: Promise<void> = hooks.fire("SessionStart", { source, model: this.#lead.id }, { match: source, signal: stop.signal }).then(
      (c) => {
        if (this.#starting !== fired) return;
        this.#starting = undefined;
        this.waitForNext(c.context);
      },
      // The Cancelled of a load's or an end's stop, or a listener of its lines that throws, which unheard would end
      // Tachikoma (hooks.ts).
      () => {
        if (this.#starting === fired) this.#starting = undefined;
      },
    );
    this.#starting = fired;
    this.#stopStart = stop;
  }

  // SessionEnd, as the session ends (Task 10), matched on its reason; its hooks share 1.5 s (hooks.ts). SessionStart's hooks
  // still running are stopped first (Task 10's code review). Refused while a turn runs, as a load is, so a switch that
  // cannot be made ends nothing: /resume's pick under a turn started under its list. The window's exit is let through
  // only as a guard: no exit happens during a turn, as /exit waits for it in the queue and the exit keys do nothing then
  // (keyRouting.ts), and were one to, the window would close all the same (queue.ts, leave). `signal`, a switch's Esc,
  // stops its hooks, saying nothing of them, as a stop during a turn says nothing, and the session ends all the same (the
  // user's choice, 2026-11-09: "Esc stops it"); the exit's SessionEnd has none.
  async end(reason: "prompt_input_exit" | "clear" | "resume" | "other", signal?: AbortSignal): Promise<void> {
    if (this.#running && reason !== "prompt_input_exit") throw new Error("A turn is already running");
    this.#stopStarting();
    this.#stopOffers(); // the offers' requests on their way (release 10 plan, step 22b)
    try {
      await this.opts.hooks?.fire("SessionEnd", { reason }, { match: reason, signal });
    } catch (err) {
      if (!signal?.aborted) throw err;
    }
  }

  // Whether end(reason) would run a hook now, for a switch's working line (queue.ts, switchTo): never while a turn runs, as
  // end is refused then.
  ends(reason: "clear" | "resume" | "other"): boolean {
    return !this.#running && (this.opts.hooks?.has("SessionEnd", reason) ?? false);
  }

  #stopStarting(): void {
    this.#stopStart?.abort();
    this.#stopStart = undefined;
    this.#starting = undefined;
  }

  // The first prompt's wait for the MCP servers (choice 25), made once: false when the turn's own signal stopped it, so
  // nothing is sent; true once none is starting, or when Esc stopped this wait alone (stopWaiting). Either stop leaves
  // those still starting to say when they are ready (Servers, ready).
  async #serversReady(signal?: AbortSignal): Promise<boolean> {
    this.#serversFirst = false;
    const wait = new AbortController();
    const stop = () => wait.abort();
    if (signal?.aborted) stop();
    signal?.addEventListener("abort", stop, { once: true });
    this.#serverWait = wait;
    try {
      await this.opts.servers!.ready(wait.signal);
    } finally {
      signal?.removeEventListener("abort", stop);
      this.#serverWait = undefined;
    }
    return !signal?.aborted;
  }

  // The MCP servers the first prompt waits for now, escaped, for the waiting line (choice 25); none outside that wait.
  waitingFor(): string[] {
    return this.#serverWait ? this.opts.servers!.waitingFor() : [];
  }

  // Esc while the first prompt waits for the MCP servers: it is sent without those still starting, whose tools join a
  // later request once they are ready (design, "Starting and stopping servers").
  stopWaiting(): void {
    this.#serverWait?.abort();
  }

  // Before /lead makes `next` the lead (release 8a design, "When to shorten"): a conversation that will not fit its smaller
  // window is shortened between turns by the lead leading now, estimated with that lead's ratio, as `next` has none yet
  // (plan, Task 12). The reason it could not be, for /lead's refusal; undefined when it fits, when that cannot be told, and
  // when it was shortened.
  // A stop gives CANCELLED, so the switch is not made. A summary request the budget refuses gives the refusal, said
  // nothing about here, for the window to report (release 12a plan, step 14).
  async makeRoom(next: Provider, signal?: AbortSignal): Promise<string | BudgetRefusal | undefined> {
    // A turn running would go on with the history shortened under it, and one sent meanwhile likewise.
    if (this.#running) throw new Error("A turn is already running");
    this.#running = true;
    this.#keptSize = undefined;
    try {
      if (!this.messages.length) return;
      const lead = this.#lead;
      const now = await this.#window(lead, signal);
      const then = await this.#window(next, signal);
      if (now === undefined || then === undefined) return CANCELLED;
      this.#offer(now); // the skill tool's list for the lead's window (release 10 plan, step 12)
      if (then === null || (now !== null && then >= now)) return;
      const over = await this.#over(lead, then, signal);
      if (over === undefined) return CANCELLED;
      if (!over) return;
      // A shortening after a rewind's saved line that could not be read back, as /compact's (Q14 (a); release 9 plan, step
      // 5's review, the user's choice), so the switch is not made, as when a shortening cannot be made.
      if (this.#unreadable !== undefined) throw new Error(this.#unreadable);
      // SessionStart compact's model is `next`, the lead that reads its text once the switch is made (Task 11's code review).
      const r = await this.#shorten(lead, "between", then, signal, undefined, undefined, next.id).catch(refused);
      if (r instanceof BudgetRefusal) return r;
      // The kept request's size as its fit check worked it out (fit.ts, fits): the same request, the new prompt, the one
      // kept message and this offer's tools, by the same lead's tokens per character (release 8e plan, step 14's review).
      if (r === "done") this.#keptSize = this.#sizes.estimate(lead.id, characters(this.system, this.messages, this.#specs()));
      return r === "done" ? undefined : r === "unsaved" ? UNSAVED : r.problem;
    } finally {
      this.#running = false;
    }
  }

  // /compact [words] (release 8a plan, Task 13): the whole history shortened between turns by the lead, the words as the
  // summary's focus. The reason it could not be, for its red line, said here on the bus as a turn's is, except a stop,
  // which gives CANCELLED for the caller to say, as a user's stop is no failure to log or count; undefined when shortened.
  // A summary request the budget refuses gives the refusal, with no red line, for the window to report (release 12a
  // plan, step 14).
  async compact(focus: string, signal?: AbortSignal): Promise<string | BudgetRefusal | undefined> {
    // As makeRoom: a turn running would go on with the history shortened under it.
    if (this.#running) throw new Error("A turn is already running");
    // After a rewind's saved line that could not be read back, the history here is not the file's (Q14 (a); release 9
    // plan, step 5's review, the user's choice).
    if (this.#unreadable !== undefined) throw new Error(this.#unreadable);
    this.#running = true;
    try {
      const lead = this.#lead;
      const window = await this.#window(lead, signal);
      this.#offer(window ?? null); // the skill tool's list for the lead's window (release 10 plan, step 12)
      const r = window === undefined ? { problem: CANCELLED } : await this.#shorten(lead, "between", window, signal, undefined, focus).catch(refused);
      if (r instanceof BudgetRefusal) return r;
      const problem = r === "done" ? undefined : r === "unsaved" ? UNSAVED : r.problem;
      if (problem !== undefined && problem !== CANCELLED) this.#say(lead, cannot(problem));
      return problem;
    } finally {
      this.#running = false;
    }
  }

  // Restore conversation: the conversation rewound to before prompt `n` (release 9 design, "Restore conversation"; plan,
  // step 5), between turns, as /compact is, holding the session busy while it works. One rewound line is written, the
  // window's prompt inside it when the conversation rewound to would be under another (assumption 18), and the
  // conversation the file then reads back taken in place, the rest of the session kept; no SessionEnd or SessionStart
  // fires. "unsaved": saving had stopped, or the line could not be written, said in the saving line, and nothing changed
  // (Q21 (a)); "unreadable": the line was saved but the file could not be read back, said in Q14's line, which refuses
  // every later prompt and rewind, the conversation kept for the screen (Q14 (a)).
  rewind(n: number): "done" | "unsaved" | "unreadable" {
    if (this.#running) throw new Error("A turn is already running");
    if (this.#unreadable !== undefined) throw new Error(this.#unreadable);
    const reads = this.opts.rewinding;
    if (!reads) throw new Error("Session.rewind needs the rewinding option");
    this.#running = true;
    try {
      const t = this.#transcript;
      if (!t || t.failed !== null) return "unsaved";
      return this.#rewindTo(t, reads, n);
    } finally {
      this.#running = false;
    }
  }

  // The one rewound line to before prompt `n`, a combined restore's id and skipped files in it (release 9 plan, step
  // 15), and the conversation the file then reads back taken in place (step 5).
  #rewindTo(t: Transcript, reads: NonNullable<SessionOptions["rewinding"]>, n: number, restore: { id?: string; skipped?: string[] } = {}): "done" | "unsaved" | "unreadable" {
    t.write({ t: "rewound", n, ...reads.rewindPrompt(t, n), ...restore });
    // Saved only when the write returns with saving still going: whatever a failed write left in the file, a resume and
    // a branch read it as not rewound, as the window is told here (transcript.ts, the cut-short mark).
    if (t.failed !== null) {
      this.#saving();
      return "unsaved";
    }
    // The turns it took away, by their places among the prompts, which a launch after it never hands the saver again
    // (Q15 (a)); a turn already being saved goes on (saver.ts).
    const k = this.numbers.indexOf(n);
    if (k >= 0) this.opts.memory?.drop?.(this.id, this.numbers.slice(k));
    return this.#takeBack(t, reads);
  }

  // Restore code and conversation (release 9 design; plan, step 15; review point 8), between turns, holding the session
  // busy while it works and while its question is open. Restore code's check and question come first, a no or a refusal
  // changing nothing, and in live mode a box that stopped while the question was open doing nothing either (step 14's
  // review). Then the restore's id and folder, and its restoring line, saved before any file is touched; one not saved
  // restores nothing, its empty folder removed. Then the files, as Restore code puts them back; then the one rewound
  // line, holding the same id and every file not put back, and the conversation taken in place by a rewind's rules. The
  // conversation is rewound whatever happened to single files, a stop's included (step 13's review, the user's choice).
  // A restore whose folder could not be made touches no file, so it writes no restoring line. `hooks`: restore.ts's, for
  // the tests.
  async restoreBoth(
    n: number,
    ask: (names: [string, ...string[]]) => Promise<boolean>,
    signal?: AbortSignal,
    hooks?: RestoreHooks,
  ): Promise<Both> {
    if (this.#running) throw new Error("A turn is already running");
    if (this.#unreadable !== undefined) throw new Error(this.#unreadable);
    const { rewinding: reads, checkpoints: store } = this.opts;
    const t = this.#transcript;
    if (!reads || !store || !t) throw new Error("Session.restoreBoth needs the rewinding option, the store of file copies and a saved session");
    this.#running = true;
    try {
      if (!(await this.#cleaned(signal))) return { kind: "declined" };
      if (t.failed !== null) return { kind: "unsaved" };
      const read = readTranscript(t.file, t.pictures);
      if ("problem" in read) return { kind: "unread", problem: read.problem };
      const folder = path.dirname(pathsOf(t.file).pictures);
      const { workspace } = this.opts.ctx;
      const checked = await check(store, workspace, folder, read, n);
      if ("refused" in checked) return { kind: "refused", refusal: checked.refused };
      if ("boxStopped" in checked) return { kind: "boxStopped" };
      const [first, ...rest] = checked.changed;
      if (first !== undefined && !(await ask([first, ...rest]))) return { kind: "declined" };
      if (liveBoxStopped(store, workspace)) return { kind: "boxStopped" };
      const begun = begin(folder);
      if (begun.failed === undefined) {
        t.write({ t: "restoring", id: begun.id, n, files: checked.files.map((f) => f.path), folder: begun.folder });
        if (t.failed !== null) {
          try {
            rmdirSync(begun.folder);
          } catch {}
          this.#saving();
          return { kind: "unsaved" };
        }
      }
      // Inside the merge lock the tools are given, as Restore code's own (release 12b plan, step 14).
      const restored = await putBack(store, workspace, folder, checked, begun, hooks, signal, this.opts.ctx.locked);
      // Every file not known to be put back, those whose put-back lost its answer too (step 15's review, the user's
      // choice).
      const unknown = (restored.unknown ?? []).map((f) => f.path);
      const skipped = [...restored.notPut.map((f) => f.path), ...restored.cannot, ...(restored.stopped ?? []), ...unknown];
      const conversation = this.#rewindTo(t, reads, n, { id: begun.id, ...(skipped.length > 0 && { skipped }) });
      return { kind: "done", ...restored, conversation };
    } finally {
      this.#running = false;
    }
  }

  // Restore code: the files the lead changed from prompt `n` on put back as they were before it (release 9 design;
  // plan, step 13; restore.ts), between turns, as a rewind is, holding the session busy while it works and while its
  // question is open. `ask` is the window's yes/no question, given the files not as the lead last left them. It writes nothing
  // into the conversation file (assumption 5); whether code can be restored to `n` is judged on that file read afresh,
  // and "unread" says why it could not be read. `signal` is the user's stop (Esc; step 13's review, the user's choice).
  async restoreCode(
    n: number,
    ask: (names: [string, ...string[]]) => Promise<boolean>,
    signal?: AbortSignal,
  ): Promise<Outcome | { kind: "unread"; problem: string }> {
    if (this.#running) throw new Error("A turn is already running");
    if (this.#unreadable !== undefined) throw new Error(this.#unreadable);
    const store = this.opts.checkpoints;
    const t = this.#transcript;
    if (!store || !t) throw new Error("Session.restoreCode needs the store of file copies and a saved session");
    this.#running = true;
    try {
      if (!(await this.#cleaned(signal))) return { kind: "declined" };
      const read = readTranscript(t.file, t.pictures);
      if ("problem" in read) return { kind: "unread", problem: read.problem };
      const folder = path.dirname(pathsOf(t.file).pictures);
      // Its files put back inside the merge lock the tools are given (release 12b plan, step 14).
      const { workspace, locked } = this.opts.ctx;
      return await putCodeBack({ store, workspace, folder, read, n, ask, ...(signal && { signal }), ...(locked && { locked }) });
    } finally {
      this.#running = false;
    }
  }

  // What /rewind lists (release 9 plan, step 17; the user's choice Q-A (a)): the conversation file read once, as Restore
  // code reads it, and the store judged against it, writing nothing; or why the file could not be read.
  rewindList(): Rewindable | { problem: string } {
    const t = this.#transcript;
    if (!t) throw new Error("Session.rewindList needs a saved session");
    const read = readTranscript(t.file, t.pictures);
    if ("problem" in read) return { problem: read.problem };
    const store = this.opts.checkpoints;
    const kept = store?.open(path.dirname(pathsOf(t.file).pictures), read);
    return {
      prompts: read.listed.map((p) => ({ n: p.n, words: p.words, files: kept?.count(p.n) ?? 0 })),
      ...(store && kept && { kept, place: store.place }),
    };
  }

  // The launch's clean-up of an interrupted restore waited for before a restore's own (step 15's review), or the user's
  // stop, whichever comes first: false when the stop came first, which stops the clean-up too, so a box call in it that
  // hangs ends and the next restore need not wait on it again. Nothing has been done then, as after a no, so the
  // restore answers "declined" (step 15's re-check, the user's choice (a)). Every clean-up handed over is waited for,
  // and a stop stops every one (step 18's review, the user's choice).
  #cleaned(signal: AbortSignal | undefined): Promise<boolean> {
    const running = [...this.#leftovers];
    if (!running.length) return Promise.resolve(true);
    return new Promise((resolve) => {
      const stop = () => {
        for (const l of running) l.stop();
        resolve(false);
      };
      if (signal?.aborted) return stop();
      signal?.addEventListener("abort", stop, { once: true });
      void Promise.all(running.map((l) => l.ended)).then(() => {
        signal?.removeEventListener("abort", stop);
        resolve(true);
      });
    });
  }

  // Summarize from here, Summarize up to here (release 9 design; plan, step 7; Q8 (a)): one side of prompt `n` summarised
  // between turns, as /compact is, holding the session busy while it works, the conversation split by the reader's rule
  // (Read.splitAt; review point 10) on its file read afresh. Only the memory save, PreCompact and PostCompact go with it,
  // their trigger "manual", PreCompact's block changing nothing and its text joining the instructions, as at /compact: no
  // fresh system prompt, SessionStart, InstructionsLoaded or files section. The conversation it leaves is measured as the next request will send it (#req), and must fit the lead's
  // window, a size that cannot be told fitting (assumption 14); then its one summarized line is written and the
  // conversation the file reads back taken in place, by a rewind's rules for a line not saved and one not read back
  // (Q14 (a), Q21 (a)). The summary goes back to the caller, with no "shortened" event: the window says its own line
  // (Q6 (b)). A stop changes nothing.
  async summarize(n: number, side: Side, signal?: AbortSignal): Promise<Summarized> {
    if (this.#running) throw new Error("A turn is already running");
    if (this.#unreadable !== undefined) throw new Error(this.#unreadable);
    const reads = this.opts.rewinding;
    if (!reads) throw new Error("Session.summarize needs the rewinding option");
    this.#running = true;
    try {
      const t = this.#transcript;
      if (!t || t.failed !== null) return "unsaved";
      const read = readTranscript(t.file, t.pictures);
      if ("problem" in read) return { problem: read.problem, through: false };
      // Each part as the reader gives it back after the line, under this prompt and the tools the file was last saved
      // under, which the read back marks every reply as made under (#refill); after "up to", the part kept is without its
      // replies' own content (Q16 (a); assumption 17).
      const split = read.splitAt(n, { tools: read.tools, system: this.system });
      if (!split) throw new Error(`Session.summarize: prompt ${n} is not in this conversation`);
      const { through } = split;
      const plain = split.from.map(({ native: _, ...m }) => m);
      const [part, kept] = side === "from" ? [split.from, split.before] : [split.before, plain];
      const made = madeUnder(this.system, read.tools);
      const under = (m: Message) => (m.role === "assistant" ? made : undefined);
      const lead = this.#lead;
      const window = await this.#window(lead, signal);
      if (window === undefined) return { problem: CANCELLED, through };
      this.#offer(window); // the skill tool's list for the lead's window (release 10 plan, step 12)
      const tools = this.#specs();
      for (const f of this.onShorten) f();
      const { bus, hooks } = this.opts;
      // Its plain text joins the summary's instructions, as at /compact (the step's review, the user's choice).
      let instructions: string[] = [];
      if (hooks) {
        const c = await this.#aroundShortening(hooks, "PreCompact", { trigger: "manual", custom_instructions: null }, "manual", signal);
        if (!c) return { problem: CANCELLED, through };
        const reason = c.block?.trim();
        if (reason !== undefined) return { problem: `a PreCompact hook blocked it${reason ? `: ${visible(reason, { tabs: true })}` : ""}`, through };
        instructions = c.instructions;
      }
      const focus = instructions.filter(Boolean).join("\n\n");
      // Its requests replay the part summarised, its replies' own content as the next request would send it.
      const asking = {
        lead,
        system: this.system,
        tools,
        ...(signal ? { signal } : {}),
        shrunk: this.#shrunk,
        ...(this.#refusedPictures.has(lead.id) ? { refusedBy: lead.id } : {}),
        ...(focus ? { focus } : {}),
        onUsage: (u: { provider: string; usage: Usage; priceKnown?: boolean; cost?: number }) => bus.emit("usage", { ...u, summary: true }),
      };
      const r = await summarizePart(asking, this.#kept(tools, { messages: part, under }), kept, side, n);
      if ("problem" in r) return { ...r, through };
      let room: boolean | null = null;
      try {
        if (window !== null) room = await fits(lead, this.#req(lead, signal, { messages: r.messages, under }), this.#sizes, window);
      } catch (err) {
        if (signal?.aborted) return { problem: CANCELLED, through }; // fits() lets a stop through
        throw err;
      }
      if (room === false) return { problem: REWIND_WORDS.tooBig, through };
      if (hooks && !(await this.#aroundShortening(hooks, "PostCompact", { trigger: "manual", compact_summary: r.summary }, "manual", signal))) {
        return { problem: CANCELLED, through };
      }
      // A hard stop that came while it ran saves nothing, as a shortening's (#shorten; answers.md items 33, 57 and 59).
      const stopped = this.opts.budget?.signal.aborted ? this.opts.budget.stopRefusal() : undefined;
      if (stopped) throw stopped;
      t.write({ t: "summarized", side, n, message: r.message });
      // Saved only when the write returns with saving still going, as a rewound line (Q21 (a)).
      if (t.failed !== null) {
        this.#saving();
        return "unsaved";
      }
      return this.#takeBack(t, reads) === "done" ? { summary: r.summary } : "unreadable";
    } finally {
      this.#running = false;
    }
  }

  // After a rewound or summarized line was saved, the conversation the file reads back taken in place (release 9 plan,
  // steps 5 and 7); "unreadable" when it cannot be read back, Q14's line said, which refuses every later prompt, rewind and
  // summary (Q14 (a)).
  #takeBack(t: Transcript, reads: NonNullable<SessionOptions["rewinding"]>): "done" | "unreadable" {
    this.#changed(); // the line is saved: the rewind or the summary drops the offers of a skill (Q29 (a))
    const c = reads.reread(t);
    if ("reason" in c) {
      this.#unreadable = REWIND_WORDS.unreadable(c.reason);
      this.opts.bus.emit("error", {
        kind: "saving", attempted: t.file, message: this.#unreadable, lead: this.#leading.id,
      });
      return "unreadable";
    }
    this.#refill(c);
    return "done";
  }

  get fallback(): Provider | undefined {
    return this.#fallback;
  }

  // From the next refusal; a rescue already under way finishes on the one it started with (release 6 design, "When a
  // live change applies").
  setFallback(provider: Provider | undefined): void {
    this.#fallback = provider;
  }

  // An empty `text` starts a turn with only the waiting text, when there is any. The prompt sends its parts, pictures
  // among its text (release 6 plan, Task 14). How the turn ended: `blocked`, a UserPromptSubmit hook's block, with its
  // reason, nothing sent or saved; `stopped`, a hook's continue: false, with its stopReason ("" when none), and `unsent`
  // when it came at UserPromptSubmit, nothing sent or saved either; nothing otherwise (release 8b plan, choice 17).
  // `supply`: the MCP servers' parts for the prompt (release 8c plan, Task 13), the window's only. `sent`: when the window
  // started sending the prompt, from which its first request waits up to 5 s for PostModelSwitch's text (release 8e plan,
  // step 14; Q23); without it, as for a turn of background answers alone, the turn takes only the text already there (Q24).
  // `skill`: the skill the prompt types, as `/name args`, run once UserPromptSubmit and UserPromptExpansion have let it
  // through (release 10 plan, step 15); `unexpanded` when it did not run.
  async send(
    text: string | Part[],
    signal?: AbortSignal,
    supply?: Supply,
    sent?: number,
    skill?: TypedSkill,
  ): Promise<Ended | void> {
    // Two turns at once would interleave their messages and tool results in the history.
    if (this.#running) throw new Error("A turn is already running");
    // A rewind's saved line that could not be read back (Q14 (a)).
    if (this.#unreadable !== undefined) throw new Error(this.#unreadable);
    const typed: Part[] = typeof text === "string" ? (text ? [{ type: "text", text }] : []) : text;
    // The budget controller is asked before anything else (release 12a plan, step 15): a turn it would refuse ends with
    // the limit's ending, unsent, and a prompt of the user's is reported as a refusal of something the user asked for, so
    // the limit's line is said each time (A9). A turn of background answers alone reports nothing: its caller checks
    // first (steps 19 and 20). A subagent's is work of the run's own, so its refusal is said once, as its request's is.
    const budget = this.opts.budget;
    const refused = budget?.turnRefusal();
    if (refused !== undefined) {
      if (this.opts.subagent) {
        try {
          budget!.admit("subagent");
        } catch (err) {
          if (!(err instanceof BudgetRefusal)) throw err;
        }
      } else if (typed.length) budget!.userRefused(refused);
      return { limit: refused, unsent: true };
    }
    this.#running = true;
    this.#called = (this.opts.lessonAsk || this.opts.offers) && !this.opts.subagent ? [] : undefined;
    this.#mayHaveChanged = false;
    const prompts = this.numbers.length; // a prompt typed in this turn is numbered after them (step 22b)
    this.#dropTakenAway();
    this.#limited = undefined;
    this.#joined = false;
    const stoppable = budget && this.#stoppable(budget, signal);
    let endTurn: (() => void) | undefined;
    try {
      // The lead's turn is working time (A14); a subagent's is counted as its subagent (step 16).
      if (budget && !this.opts.subagent) endTurn = budget.turn();
      const ended = await this.#turn(typed, stoppable ? stoppable.signal : signal, supply, sent, skill);
      // A turn the budget's stop ended gives the limit's ending, whichever path returned (release 12a plan, step 15).
      return this.#limited !== undefined ? this.#limitEnding(this.#limited) : ended;
    } catch (err) {
      // A request of the turn's the budget refused ends it with the limit's ending, said nothing about here (release 12a
      // plan, step 14): the controller reported the hit when it refused, so no userRefused for a turn's own request. So
      // does a typed skill's refusal (step 15).
      if (err instanceof BudgetRefusal) return this.#limitEnding(err.reason);
      throw err;
    } finally {
      stoppable?.done();
      endTurn?.();
      // Read and cleared first, the turn over and its end written, and then acted on, before the steps below, so no
      // throw there or from the option can leave it set, lose the turn's call, its line or its hand-off, or leave the
      // session running (the step 15 review's fixes).
      const changed = this.#mayHaveChanged;
      this.#mayHaveChanged = undefined;
      this.#turnModel = undefined; // the next turn is the lead's again
      this.#turnFollows = false;
      this.#running = false;
      this.#ended();
      if (changed) this.opts.filesChanged?.(); // never waited for (release 11 plan, step 15)
      this.#dropTakenAway();
      const calls = this.#turnCalls();
      this.#askLesson(calls);
      this.#askOffer(calls, this.numbers.length > prompts ? this.numbers.at(-1) : undefined);
    }
  }

  // The turn's signal (release 12a plan, step 15): it aborts when the caller's does, or when the budget's stop signal,
  // read at the turn's start, does, so everything a turn stops on its signal stops for the budget too. A stop of the
  // budget's that comes first is kept as the limit that stopped the work (#limited). `done` lets go of both.
  #stoppable(budget: Budget, caller?: AbortSignal): { signal: AbortSignal; done: () => void } {
    const turn = new AbortController();
    const stop = budget.signal;
    const byCaller = () => turn.abort(caller!.reason);
    const byBudget = () => {
      if (turn.signal.aborted) return;
      this.#limited = budget.snapshot().blocked;
      turn.abort();
    };
    if (caller?.aborted) byCaller();
    else caller?.addEventListener("abort", byCaller, { once: true });
    if (stop.aborted) byBudget();
    else stop.addEventListener("abort", byBudget, { once: true });
    return {
      signal: turn.signal,
      done: () => {
        caller?.removeEventListener("abort", byCaller);
        stop.removeEventListener("abort", byBudget);
      },
    };
  }

  // The limit's ending, unsent while the turn's prompt had not joined the conversation (release 12a plan, step 15).
  #limitEnding(reason: Reason): Ended {
    return this.#joined ? { limit: reason } : { limit: reason, unsent: true };
  }

  // One of the lead's calls in flight, or a typed skill's run (release 12a plan, step 15; A14): `waiting` says it only
  // waits for a subagent until the call it returns is made, and `end` that it is over. While every one in flight only
  // waits, the controller is told the lead is only waiting; as soon as one does more, that it works again.
  #flying(): { waiting: () => () => void; end: () => void } {
    const item = { waits: 0 };
    this.#flight.add(item);
    this.#onlyWaits();
    return {
      waiting: () => {
        item.waits++;
        this.#onlyWaits();
        let open = true;
        return () => {
          if (!open) return;
          open = false;
          item.waits--;
          this.#onlyWaits();
        };
      },
      end: () => {
        this.#flight.delete(item);
        this.#onlyWaits();
      },
    };
  }

  #onlyWaits(): void {
    const all = this.#flight.size > 0 && [...this.#flight].every((i) => i.waits > 0);
    if (all && !this.#onlyWaiting) this.#onlyWaiting = this.opts.subagent ? this.opts.ownWaiting?.() : this.opts.budget?.waiting();
    else if (!all && this.#onlyWaiting) {
      const end = this.#onlyWaiting;
      this.#onlyWaiting = undefined;
      end();
    }
  }

  // Files may have changed (release 11 plan, step 15; Q10): a command a skill or a hook started, `event` naming the
  // hook's, or a rewind that put files back, told by the caller cli.tsx gives it to; the lead's own file and shell
  // tools tell it through their context. During a turn the turn counts, its end calling filesChanged once; outside one,
  // and for SessionEnd's hooks, filesChanged is called now, as no turn may follow. A subagent's session calls nothing.
  filesMayHaveChanged(event?: Event): void {
    if (this.opts.subagent) return;
    if (this.#mayHaveChanged !== undefined && event !== "SessionEnd") this.#mayHaveChanged = true;
    else this.opts.filesChanged?.();
  }

  // The turn's calls as the lesson ask and the offer of a skill see them, the record of calls cleared (8d plan, step
  // 26; release 10 plan, step 22b): those that ended, but a failure of one of the three memory tools' own.
  #turnCalls(): Tried[] | undefined {
    const called = this.#called;
    this.#called = undefined;
    return called
      ?.flatMap((c) => (c.outcome === undefined ? [] : [{ ...c.entry, outcome: c.outcome, error: c.error,
        running: c.running?.(), lessons: c.lessons }]))
      .filter((c) => !(c.outcome === "failed" && MEMORY_TOOLS.has(c.name)));
  }

  // The lesson ask, at the end of a turn, typed or not, however it ended (8d plan, step 26): only while memory is on
  // (Q16), and only when a failed call, not one of the three memory tools' own, was followed by a call doing the same
  // job that worked. One request, owned by memory and never waited on, with the calls and the error cut as the error
  // log cuts them; its lesson stored in the lessons as record_lesson stores one, its text alone, the project and the
  // day in its label.
  #askLesson(calls: Tried[] | undefined): void {
    const a = this.opts.lessonAsk;
    if (!a || !calls || !a.memory.on()) return;
    const pair = pairOf(calls, this.opts.ctx.root);
    if (!pair) return;
    const shown = (c: { name: string; input: unknown }) => truncate(`${c.name} ${JSON.stringify(c.input)}`);
    const text = lessonRequest(shown(pair.failed), pair.failed.error ?? "", shown(pair.worked));
    const lead = this.#lead;
    const { bus } = this.opts;
    a.memory.lesson(
      (signal) => askLesson(lead, text, signal, bus),
      (palace, lesson: string) => palace.add(LESSONS, lessonLabel(a.room), lesson, a.timeout),
    );
  }

  // The offer of a skill, at the end of a turn, typed or not, however it ended (release 10 plan, step 22b): the
  // window's, memory on or off (Q11 (a)), when a failed call was followed by a call doing the same job that worked, or
  // had a lesson attached. One request, the session's, sent as the lesson ask's is, the calls and the error cut as it
  // cuts them, never waited on, with a stop of its own and no time limit: stopped at a change of conversation (Q29 (a))
  // and at the session's end. Its reason is said on the bus only under the count it was sent under.
  #askOffer(calls: Tried[] | undefined, turn: number | undefined): void {
    if (!this.opts.offers || !calls) return;
    const kept = keptOf(calls, this.opts.ctx.root, turn);
    if (!kept) return;
    const shown = (c: { name: string; input: unknown }) => truncate(`${c.name} ${JSON.stringify(c.input)}`);
    const text = offerRequest(shown(kept.failed), kept.error, kept.worked && shown(kept.worked), kept.lessons);
    const { bus } = this.opts;
    const stop = new AbortController();
    this.#offering.add(stop);
    const under = this.#conversation;
    const live = () => under === this.#conversation;
    void askOffer(this.#lead, text, stop.signal, bus).then((reason) => {
      this.#offering.delete(stop);
      if (reason !== undefined && !stop.signal.aborted && live()) bus.emit("offer", { reason, kept, live });
    });
  }

  // A change of conversation that drops the offers of a skill (Q29 (a)): the count goes up, so an offer said before it
  // is no longer live, and the requests on their way are stopped.
  #changed(): void {
    this.#conversation++;
    this.#stopOffers();
  }

  #stopOffers(): void {
    for (const stop of this.#offering) stop.abort();
    this.#offering.clear();
  }

  // Whether the conversation is still the one it is now: false once a change of conversation that drops an offer of a
  // skill has come (Q29 (a)), for a draft's answer (release 10 plan, step 23).
  live(): () => boolean {
    const under = this.#conversation;
    return () => under === this.#conversation;
  }

  // The lessons a draft of a skill draws on (release 10 plan, step 23): with memory on, one search of the lessons by
  // `words`, as a failed call's, its values borrowed (Q12 (a)), each lesson found in memory_search's form. Those in
  // `attached` (already in the request) are left out first, then the closest LESSONS_KEPT of the rest kept (the user's
  // answer at step 23).
  async skillLessons(words: string, signal: AbortSignal, attached: readonly string[] = []): Promise<string[]> {
    const found = (await this.#lessonsBy(words, signal)).map(matchText);
    return found.filter((l) => !attached.includes(l)).slice(0, LESSONS_KEPT);
  }

  // `/new-skill`'s request (release 10 plan, step 23), made as a summary request is (shorten.ts, ask): to the lead,
  // with the conversation's own system prompt, tools and messages, as the next request would send them (#req), then
  // `text` as the user's, joined to the last message when that is the user's (sentAll). Its usage counted as a
  // summary's, apart from the conversation's context. "too long" when it would not fit the lead's window, by the turn's
  // own check (fits), or the lead says so; it is never split. Undefined when stopped. Not a turn: the conversation is
  // unchanged. A request the budget refuses gives the refusal, for the window to report (release 12a plan, step 14).
  async newSkill(text: string, signal: AbortSignal): Promise<Turn | "too long" | BudgetRefusal | undefined> {
    const lead = this.#lead;
    const window = await this.#window(lead, signal);
    if (window === undefined) return undefined;
    this.#offer(window); // the skill tool's list for the lead's window, as a summary's (summarize)
    const ask: Message = { role: "user", parts: [{ type: "text", text }] };
    const req = this.#req(lead, signal, { messages: [...this.messages, ask], under: (m) => this.#under.get(m) });
    let turn: Turn;
    try {
      if (window !== null && (await fits(lead, req, this.#sizes, window)) === false) return "too long";
      turn = await lead.complete(req);
    } catch (err) {
      if (err instanceof BudgetRefusal) return err; // first (release 12a plan, step 14)
      if (signal.aborted) return undefined; // fits() lets a stop through
      if (lead.tooLong?.(err)) return "too long";
      throw err;
    }
    const { bus } = this.opts;
    for (const d of turn.declined ?? []) bus.emit("usage", { ...d, summary: true });
    bus.emit("usage", { provider: turn.servedBy ?? lead.id, usage: turn.usage, cost: turn.cost, summary: true });
    return signal.aborted ? undefined : turn;
  }

  // A typed turn's end, however it ended (8d plan, step 22; Q4, Q22): its boundary line, then the turn to the saver
  // when the model wrote any text, never waited on. Only once its boundary line is written: a resume could give a turn
  // without one its number again (PR #26 review, finding 2; the user's choice "Don't save it", 2026-11-22).
  #ended(): void {
    const turn = this.#turnNow;
    if (!turn) return;
    this.#turnNow = undefined;
    const t = this.#transcript;
    t?.write({ t: "turn", n: turn.n });
    this.#saving();
    if (turn.texts.length && t && t.failed === null) this.#hand(turn);
  }

  // A turn to the saver, with its saved record, written only while this session is still the window's (Q6): after a
  // switch, another window may hold its transcript, and the saver's look-up finds the turn when it is next resumed.
  #hand(turn: Unsaved): void {
    const t = this.#transcript;
    const record = () => {
      if (this.#transcript !== t || !t) return;
      t.write({ t: "saved", n: turn.n });
      this.#saving();
    };
    if (!this.opts.subagent) this.opts.memory?.hand({ session: this.id, ...turn, record });
  }

  async #turn(
    typed: Part[],
    signal?: AbortSignal,
    supply?: Supply,
    sent?: number,
    skill?: TypedSkill,
  ): Promise<Ended | void> {
    const { bus, hooks } = this.opts;
    // SessionStart's hooks answer first, so their text goes with this request; a stop meanwhile sends and saves nothing and
    // says nothing, as a stop during UserPromptSubmit's does, and their text waits for the next one (Task 10).
    // The launch's first prompt waits for the MCP servers too, through the same wait, so one stop ends both, those still
    // starting saying when they are ready (choice 25); an Esc during the servers' wait alone sends the prompt without them.
    if (this.#starting && !(await settled(this.#starting, signal))) {
      // The wait made with the stop's signal ends at once (Servers, ready).
      if (this.#serversFirst) {
        this.#serversFirst = false;
        void this.opts.servers!.ready(signal);
      }
      return;
    }
    if (this.#serversFirst && !(await this.#serversReady(signal))) return;
    // A picture is its marker in its place, so the prompt is the words as typed, and none of the picture's data is kept. A
    // part a server supplied, a picture or a resource's or prompt's text, is not the user's (release 8c plan, choice 34).
    const words = typed
      .flatMap((p) => (p.type === "image" && p.from === undefined ? [marker(p.id)] : p.type === "text" && p.from === undefined ? [p.text] : []))
      .join("");
    // Ctrl+O's list of this turn's hook runs starts here, before UserPromptSubmit, for a turn of background answers alone
    // too (release 8b plan, Task 12's code review). A subagent's runs are its own Hooks' (hooks.ts, for). A fresh
    // conversation's first turn begins it with SessionStart's runs that have answered, which Ctrl+O listed before the
    // first prompt; an async one that answers later goes to the list before it, a known limit. A prompt that starts no
    // turn, one a UserPromptSubmit hook blocks or leaves unsent, or the user stops while its hooks run, puts back the
    // list Ctrl+O listed before, so it always shows one whole turn (the user's choices, 2026-11-10; final review). The runs
    // fired outside a turn since begin it, and go back apart with that list (release 8e plan, step 4).
    const before = this.opts.subagent ? undefined : hooks?.runs;
    if (before) hooks!.beginTurn(this.messages.length ? [] : before.filter((r) => r.event === "SessionStart"));
    // The user's own prompt only: a subagent's brief is the lead's (release 8b design, "The events"). Before anything is
    // kept, pushed or taken, so a block or a stop sends and saves nothing, and the waiting text stays for the next prompt.
    const prompted = words && !this.opts.subagent && hooks ? await this.#userPromptSubmit(hooks, words, signal) : [];
    if (!Array.isArray(prompted)) {
      if (before) hooks!.restoreRuns(before);
      return prompted ?? { cancelled: true }; // the user's stop gives the words back (step 15's review)
    }
    // UserPromptExpansion, for a typed command that becomes a prompt, after UserPromptSubmit and before anything the
    // command sets going: a typed skill's commands, or an MCP prompt's fetch, which `supply` makes only once this has
    // let it through (release 10 plan, step 15). Its text for the model goes beside the expanded prompt; a block or a
    // stop ends the turn as UserPromptSubmit's do, nothing sent or saved. In a subagent, only for the skill a loop's round
    // was handed (release 13a plan-stage2c, D16).
    const expansion: Part[] = [];
    let unexpanded: Ended | undefined;
    const expanding: Expanding = async (fields) => {
      if (!words || (this.opts.subagent && !skill) || !hooks) return true;
      const e = await this.#userPromptExpansion(hooks, { ...fields, prompt: words }, signal);
      if (Array.isArray(e)) expansion.push(...e);
      else unexpanded = e ?? { cancelled: true }; // the user's stop gives the words back (step 15's review)
      return Array.isArray(e);
    };
    // A typed skill's UserPromptExpansion fires here; its commands run only once the waits below are over (step 15's
    // review), so a stop before then runs none of them.
    if (skill && !(await expanding(skill.fields))) {
      if (before) hooks!.restoreRuns(before);
      return unexpanded;
    }
    // Got only now, once the servers the first prompt waits for have started and a hook has let the prompt through, so a
    // blocked prompt asks no server for anything (Task 13); one not got sends and saves nothing, as a block does.
    const supplied = supply ? await supply(signal, expanding) : [];
    if (unexpanded) {
      if (before) hooks!.restoreRuns(before);
      return unexpanded;
    }
    if (supply && (supplied === null || signal?.aborted)) {
      if (before) hooks!.restoreRuns(before);
      return { unsupplied: true };
    }
    // The note from long-term memory, searched with the typed words once a hook has let the prompt through (8d plan,
    // step 24); a stop meanwhile sends and saves nothing, as one while the hooks run does, and the note waits for the
    // next prompt.
    const due = this.#recallDue;
    const recalled = words ? await this.#recall(words, signal) : [];
    // A prompt's words come back at a stop here and at the switch's wait (step 15's review rounds 1 and 2, the user's
    // choices).
    if (!recalled) {
      if (before) hooks!.restoreRuns(before);
      return { cancelled: true };
    }
    // A prompt of the user's waits for the latest switch's PostModelSwitch hooks until 5 s after the window started sending
    // it, and no longer, before anything is kept or taken, so a stop meanwhile ends the turn as one during UserPromptSubmit
    // does, the text kept for the next request (release 8e plan, step 14). The time decides which text goes with this
    // request, too: none from a hook that finished after it.
    const by = words && sent !== undefined ? sent + SWITCH_WAIT : undefined;
    if (by !== undefined && !(await this.#switchAnswered(by, signal))) {
      if (before) hooks!.restoreRuns(before);
      // The note is still due for the message that does go, as at a stop during the search (Codex review 3 of 8e, point 2).
      this.#recallDue = due;
      return { cancelled: true };
    }
    // A typed skill's text follows the typed line, marked a skill's (Q32 (a)), and its `disallowed-tools` go from the
    // turn's first request (step 11). One that does not run, or the user's stop while it runs, sends and saves nothing,
    // the lines gathered before it stopped said, and the note from memory still due.
    const expanded: Part[] = [];
    if (skill) {
      let r: Invoked | undefined;
      // A failure of the run's own, as an executor's at a broken box, is a skill that did not run, its error the line,
      // so the window gives the words back and -p ends its session as at any other (Codex's final review).
      let failure: string | undefined;
      // The budget's refusal is taken first: the turn ends with the limit's ending, unsent, with no line that the skill
      // did not run. Its run is offered the way to say it only waits for a subagent (release 12a plan, step 15).
      let refusal: BudgetRefusal | undefined;
      const flying = this.#flying();
      try {
        r = await skill.run(signal, flying.waiting);
      } catch (err) {
        if (err instanceof BudgetRefusal) refusal = err;
        else if (!signal?.aborted) failure = visible(errorText(err));
      } finally {
        flying.end();
      }
      for (const line of r?.notes ?? []) bus.emit("note", line);
      if (!r || "refused" in r) {
        if (before) hooks!.restoreRuns(before);
        this.#recallDue = due;
        // Something the user asked for, so the limit's line is said again (A9); not twice when the refusal itself said
        // it (review fix 1, answers.md item 34).
        if (refusal) {
          if (!this.opts.subagent) this.opts.budget?.userRefused(refusal);
          throw refusal;
        }
        if (failure !== undefined) return { unexpanded: failure };
        return r ? { unexpanded: r.refused, ...(r.declined && { declined: true as const }) } : { cancelled: true };
      }
      this.takeAway(r.taken);
      this.#turnModel = r.model;
      this.#turnFollows = r.followsEffort === true;
      // A live change made since its model was made, while the user or a hook was asked, or before it under a lead
      // that is not Anthropic's (whose model was made at the launch's effort), is not lost (step 16's review round 2).
      if (this.#turnFollows && this.#effortNow) r.model?.setEffort?.(this.#effortNow.effort);
      expanded.push({ type: "text", text: r.text, from: "skill" });
    }
    // A typed prompt of the lead's, numbered after every number its conversation holds, memory on or off, the number and
    // the place file copies are taken in saved on its line (release 9 plan, step 3).
    const copies = this.opts.copies;
    const prompt = words && !this.opts.subagent ? { n: ++this.#lastNumber, ...(copies !== undefined && { copies }) } : undefined;
    if (prompt) {
      this.prompts.push(words);
      this.numbers.push(prompt.n);
    }
    // A typed turn, under its prompt's number (Q4), for the saver (8d plan, step 22).
    if (prompt && this.opts.memory) this.#turnNow = { n: prompt.n, typed: words, texts: [] };
    // A typed skill's text goes right after the typed line, its last part that is no note, so a loop's notes before and
    // after the line do not run into it (release 13a plan, parts 2a and 2b; the user's choice).
    const lineEnd = typed.findLastIndex((p) => !(p.type === "text" && p.from === "note")) + 1;
    const own: Part[] = [...typed.slice(0, lineEnd), ...expanded, ...typed.slice(lineEnd), ...(supplied ?? []), ...prompted, ...expansion, ...this.#waiting()];
    if (!own.length) return;
    // The text waiting for the next request goes first (Task 8), taken so it goes into exactly one message, a switch's
    // after it (release 8e plan, step 14); the note from long-term memory goes in front of the prompt (8d plan, step 24).
    // Before them all, the using-superpowers text when it is due (release 10 plan, step 20; the user's answer). After
    // them all, the model's limits (release 12a plan, step 25).
    const parts: Part[] = [
      ...this.#superpowersParts(),
      ...this.#hookParts(this.#nextText),
      ...this.#switchParts(by),
      ...recalled,
      ...own,
      ...this.#notes(),
      ...this.#limits("first"),
    ];
    // The turn's request, kept for a shortening during the turn: after a first one it is no longer in the history.
    const asked: Message = { role: "user", parts };
    this.#push(asked, true, prompt);
    this.#joined = true;

    // Where the turn is, for a shortening: at its start until its first round of calls, during it after (release 8a
    // design, "How shortening works", step 4). `shortened`: this request was shortened for once, so a "too long" answer to
    // it now ends the turn (plan, "Numbers in this plan": 1 request sent again). `autoFailed`: a shortening for the
    // /autocompact size failed in this turn, so the size waits for the next one (below).
    let when: When = "start";
    let shortened = false;
    let autoFailed = false;
    // `blocks`: the Stop or SubagentStop hooks that kept the turn going since its last reply with a call; `kept`: one did in
    // this turn, for their stop_hook_active (release 8b plan, Task 9).
    let blocks = 0;
    let kept = false;
    for (;;) {
      // A writer's place first, when it lent it (`placed`; answer 70). Not waited for by any other session, so the
      // test-timing constraint below holds.
      if (this.opts.placed) {
        await this.opts.placed();
        if (signal?.aborted) return;
      }
      // A typed skill's model for this turn, when it names one (step 16), its window, size check, requests and usage.
      const lead = this.#leading;
      // A local server is got ready right before the size lookup, so one stopped since the last turn is started and its
      // size known for the check (release 12c plan, step 23, QC answer 2); only here. Its failure is the request's: the
      // turn ends as a failed request's does, with nothing sent.
      if (lead.ready) {
        try {
          await lead.ready(signal);
        } catch (err) {
          if (signal?.aborted) return;
          const failed = this.#failed(lead, err);
          return this.opts.subagent ? undefined : this.#stopFailure(failureKind(failed.status), lineOf(failed), failed.message, signal);
        }
      }
      // Not waited for when the lead has no window to look up. A test-timing constraint: app.test.tsx's "hands the lead a
      // failure during its turn" has a subagent whose request fails at once reach the lead's next request, which an extra
      // wait before that subagent's request would make it miss.
      const window = lead.contextWindow ? await this.#window(lead, signal) : null;
      if (window === undefined) return; // stopped
      // This request's MCP tools, which its size check, any shortening for it, a fallback's answer and its calls share,
      // and the skill tool's list (release 10 plan, step 12).
      this.#offer(window);
      // The check before the request, against the window and the /autocompact size; with neither known there is none, and
      // the "too long" answer is the safety net (design, "When to shorten").
      const limit = Math.min(window ?? Infinity, (autoFailed ? null : this.autoCompact) ?? Infinity);
      // A stop meanwhile ends the turn as any stop does, saying nothing (#execute).
      if (!shortened && limit < Infinity) {
        const over = await this.#over(lead, limit, signal);
        if (over === undefined) return;
        if (over) {
          const r = await this.#shorten(lead, when, window, signal, asked);
          if (signal?.aborted) return;
          if (r === "done") shortened = true;
          else if (r !== "unsaved") {
            // Past the /autocompact size alone, a request that still fits the window, or whose fit cannot be told as the
            // window is not known, is sent as it is after the line, its event marked so (plan, Task 13; user, 2026-11-06:
            // "Show the line, send anyway"), and the /autocompact size is not tried again until the next turn, so a summary
            // that keeps failing costs one request and one line a prompt (user, 2026-11-06: "Retry next turn"); the
            // window's check goes on. Over the window, the turn ends with the line.
            const overWindow = limit === window || (window !== null && (await this.#over(lead, window, signal)));
            if (overWindow === undefined) return; // stopped
            this.#say(lead, cannot(r.problem), !overWindow);
            if (overWindow) return;
            autoFailed = true;
          } else if (limit === window) {
            // Not saved, it cannot be shortened: over the window it ends with the line. Past the /autocompact size alone,
            // or with its size not known now, it is sent as it is, the model's own answer deciding.
            const line = await this.#tooLong(lead, window, signal);
            if (signal?.aborted) return;
            if (line) return this.#say(lead, line);
          }
        }
      }
      let answeredBy = lead;
      let turn = await this.#request(lead, signal);
      if (!turn) return;
      // The lead's own model's reply only, so a skill's turn on another model leaves the lead's cache as it was (step
      // 16's review).
      const onLead = lead.id === this.#lead.id;
      if (onLead && !("failed" in turn) && !("tooLong" in turn)) this.#lastReply = { lead: lead.id, at: Date.now() };
      // The lead's request failed: StopFailure by its HTTP status (release 8e plan, step 10). A subagent fires none, and at
      // each of StopFailure's places here it does not call #stopFailure at all, so its ending keeps the timing it had
      // before StopFailure (see the test-timing note above; step 13's review, the user).
      const sub = this.opts.subagent;
      if ("failed" in turn) return sub ? undefined : this.#stopFailure(failureKind(turn.failed.status), lineOf(turn.failed), turn.failed.message, signal);
      // A "too long" answer, or a reply that filled the window, is never stored: the history is shortened and the request
      // sent once more (plan, choices 20 and 21). Too long again, or not saved so not shortened, the turn ends: a "too long"
      // answer with the line, or as it came when the request's size or the window is not known; a reply that filled the
      // window with its own words, as the line would give a size within the window.
      if ("tooLong" in turn || turn.cutOff?.kind === "window") {
        if (!shortened) {
          const r = await this.#shorten(lead, when, window, signal, asked);
          if (signal?.aborted) return;
          if (r === "done") {
            shortened = true;
            continue;
          }
          if (r !== "unsaved") return this.#say(lead, cannot(r.problem));
        }
        // StopFailure, once shortened or in a session not saved (Q22): the reply filled the window, max_output_tokens;
        // still too long, invalid_request, only once a shortening was made for this request (Q8).
        if (!("tooLong" in turn)) {
          const shown = { kind: "max_tokens", attempted: `response from ${lead.id}`, message: turn.cutOff!.detail, lead: lead.id } as const;
          bus.emit("error", shown);
          return sub ? undefined : this.#stopFailure("max_output_tokens", lineOf(shown), shown.message, signal);
        }
        const line = await this.#tooLong(lead, window, signal);
        if (signal?.aborted) return;
        if (line) this.#say(lead, line);
        const last = line || lineOf(this.#failed(lead, turn.tooLong));
        if (shortened && !sub) await this.#stopFailure("invalid_request", last, errorText(turn.tooLong), signal);
        return;
      }
      const rescue = this.#fallback;
      // The lead's refusal, which StopFailure is sent when the fallback refuses too (Q21).
      let first: ErrorEvent | undefined;
      if (turn.cutOff?.kind === "refusal" && rescue) {
        // The refused reply is discarded, never stored, so the history stays append-only.
        const refused = { kind: "refusal", attempted: `response from ${lead.id}`, message: turn.cutOff.detail, lead: lead.id } as const;
        answeredBy = rescue;
        // In a window, the history its own model would have, decided now (#forRescue).
        const rescued = await this.#request(rescue, signal, this.#forRescue(lead, rescue));
        // The rescue's "too long" answer is reported as it came: only the lead's request is shortened for.
        if (rescued && "tooLong" in rescued) this.#failed(rescue, rescued.tooLong);
        turn = rescued && !("tooLong" in rescued) && !("failed" in rescued) ? rescued : undefined;
        // A rescued refusal is reported only as the rescue, so the status line does not count it as an error.
        if (!turn || turn.cutOff?.kind === "refusal") bus.emit("error", refused);
        else bus.emit("error", { kind: "fallback", attempted: `response from ${lead.id}`, message: `${lead.id} declined; ${rescue.id} answered instead`, lead: lead.id });
        // The fallback's request failed or was too long: StopFailure with the lead's refusal (Q21); a stop fires nothing.
        if (!turn) return sub ? undefined : this.#stopFailure("unknown", lineOf(refused), refused.message, signal);
        first = refused;
      }
      if (turn.cutOff?.kind === "refusal") {
        // Never stored, on any path: the output may be empty or half-written, and an empty assistant
        // message makes every later Anthropic request fail, with no way to remove it.
        const shown = { kind: "refusal", attempted: `response from ${answeredBy.id}`, message: turn.cutOff.detail, lead: lead.id } as const;
        bus.emit("error", shown);
        const refusal = first ?? shown;
        return sub ? undefined : this.#stopFailure("unknown", lineOf(refusal), refusal.message, signal);
      }
      if (turn.cutOff?.kind === "window") {
        // Only the rescue's comes here, the lead's having been shortened for above: never stored either, it ends the turn.
        const shown = { kind: "max_tokens", attempted: `response from ${answeredBy.id}`, message: turn.cutOff.detail, lead: lead.id } as const;
        bus.emit("error", shown);
        return sub ? undefined : this.#stopFailure("max_output_tokens", lineOf(shown), shown.message, signal);
      }
      // Reported only now, so a model that still refused is never shown as having answered.
      for (const f of turn.fallbacks ?? []) {
        bus.emit("error", { kind: "fallback", attempted: `response from ${answeredBy.id}`, message: `${f.from} declined; ${f.to} answered instead (Anthropic's fallback)`, lead: lead.id });
      }
      // With the lead that answered: the fallback that rescued a refusal, or the model the provider says served it. Made
      // under this request's system prompt and tools, which this request's offer still gives (Task 6b's quality review).
      const answer: Message = { role: "assistant", parts: turn.parts, native: turn.native, lead: turn.servedBy ?? answeredBy.id };
      this.#under.set(answer, madeUnder(this.system, this.#specs()));
      // A call with an asked call's id is another call, as a provider may use an id again (release 8c plan, Task 15): let go
      // before the reply reaches the window, which folds it by this set.
      for (const p of turn.parts) if (p.type === "tool_call") this.asked.delete(p.id);
      this.#push(answer);
      // The model's text, as each reply is stored (8d plan, step 22; Q5): tool calls and their outputs left out.
      for (const p of turn.parts) if (p.type === "text" && p.text) this.#turnNow?.texts.push(p.text);

      const calls = turn.parts.filter((p) => p.type === "tool_call");
      if (turn.cutOff) {
        const shown = { kind: turn.cutOff.kind, attempted: `response from ${answeredBy.id}`, message: turn.cutOff.detail, lead: lead.id };
        bus.emit("error", shown);
        // Every tool call needs a result before the next request, even ones we refuse to run.
        if (calls.length) {
          this.#push({ role: "user", parts: calls.map((c) => result(c, `${CUT_OFF}${turn.cutOff!.detail}).`, true)) });
        }
        // StopFailure for a true output limit alone, by the provider's mark; another early stop is in none of the
        // design's rows and fires nothing (release 8e plan, step 10; Q8; "Early stop").
        if (turn.cutOff.limit && !sub) await this.#stopFailure("max_output_tokens", lineOf(shown), shown.message, signal);
        return;
      }
      if (calls.length === 0) {
        // The turn's normal end (release 8b design, "The events"): a block, or text for the model, keeps it going, the
        // model reading it next, as Claude Code's "Stop hook feedback" (choice 8), until the limit in a row. Before them, what
        // is still to come for the inbox (`late`), read the same way, so the hooks see the turn's real end once.
        if (this.opts.late && (await this.opts.late())) {
          if (signal?.aborted) return;
          this.#push({ role: "user", parts: [...this.#switchParts(), ...this.#waiting(), ...this.#notes(), ...this.#limits("going")] });
          when = "during";
          shortened = false;
          continue;
        }
        const c = hooks ? await this.#stop(hooks, turn.parts, kept, signal) : undefined;
        // A stop as they answered sends nothing more, as any stop does (Task 9's code review).
        if (!c || signal?.aborted) return;
        const id = this.opts.subagent ? this.id : undefined;
        if (c.stop !== undefined) {
          bus.emit("hook-note", stoppedTurn(id ? "SubagentStop" : "Stop", c.stop));
          return { stopped: c.stop };
        }
        // A block with no reason tells the model to carry on (the user's choice, 2026-11-09).
        const given = [...(c.block !== undefined ? [c.block || NO_REASON] : []), ...c.context.map((x) => x.text)];
        if (!given.length) return;
        // Both lines name the subagent already, so Tasks says them without its id in front (the user's choice, 2026-11-09).
        if (blocks === MAX_BLOCKS) return void bus.emit("hook-note", keptTooOften(id), true);
        blocks++;
        kept = true;
        bus.emit("hook-note", keptGoing(id, c.block ?? ""), true);
        const said: Part[] = given.map((text) => ({ type: "text", text: `${FEEDBACK}\n${text}`, from: "hooks" }));
        this.#push({ role: "user", parts: [...said, ...this.#switchParts(), ...this.#waiting(), ...this.#notes(), ...this.#limits("going")] });
        when = "during";
        shortened = false;
        continue;
      }
      blocks = 0;
      // Kept for the judge in the reply's order, before any runs, as delegate's calls start before the others. A hook's
      // rewrite replaces its call's entry before the call runs (#execute).
      const entries = calls.map((c) => ({ name: c.name, input: c.input }));
      this.calls.push(...entries);

      // The reply's calls run under a signal of its own, joined to the turn's, so a hook's continue: false stops them as a
      // user's stop does, a running delegate ending as a stopped one (release 8b plan, Task 7; design, review finding 1).
      const halt = new AbortController();
      const join = () => halt.abort();
      signal?.addEventListener("abort", join, { once: true });
      if (signal?.aborted) halt.abort();
      const round: Round = {
        signal: halt.signal,
        pictures: [],
        // The first stop wins, so a user's that came first keeps its words (Task 7's code review).
        stop: (event, reason) => {
          if (halt.signal.aborted) return;
          round.stopped = { event, reason };
          halt.abort();
        },
      };
      // Calls of a side-by-side tool (delegate) all start first, together; the rest run one after
      // another, MCP calls among them. The results go back in the reply's order, then the calls' pictures (release 8c plan,
      // choice 10), then the hooks' text for the model, so a stopped turn's text is never the next one's (Task 6's review),
      // then whatever is waiting for the lead, after the last tool result, as the providers want it.
      const results: ToolResult[] = new Array(calls.length);
      // The loaded set before the calls, so a search that grows it is saved (release 8c plan, choice 41).
      const loaded = this.opts.mcp?.loaded.size;
      // Each call's place in the turn's calls, in the reply's order, for the lesson ask (8d plan, step 26).
      const called: Called[] = entries.map((entry) => ({ entry }));
      this.#called?.push(...called);
      try {
        // tool_search runs alongside the others too (release 8c plan, choice 44).
        const parallel = (name: string) => (this.opts.tools.find((t) => t.spec.name === name) ?? (this.#search?.spec.name === name ? this.#search : undefined))?.parallel;
        const together = calls.map((c, i) =>
          (parallel(c.name) ? this.#runTool(c, called[i]!, round).then((r) => (results[i] = r)) : null));
        // Each is handled now, so one that fails while a call after it runs is no unhandled rejection; Promise.all below
        // still rejects with it (Task 7's code review).
        for (const p of together) p?.catch(() => {});
        for (const [i, call] of calls.entries()) {
          if (!together[i]) results[i] = await this.#runTool(call, called[i]!, round);
        }
        await Promise.all(together);
      } finally {
        signal?.removeEventListener("abort", join);
      }
      // PostToolBatch once every call has its result, before they are stored, unless the turn was already stopped (release
      // 8e plan, step 11): under the turn's stop, as the reply's own is let go of above, and a stop that ends its hooks keeps
      // nothing of them, the results stored all the same. Only when a hook would run, so the results are otherwise stored
      // at once, as before.
      // With one to wait for, the results are saved before it runs, so a crash meanwhile keeps them; what the message takes
      // after them is taken once it has answered, as without one, and saved in a joined line, which a resume adds back
      // (transcript.ts), the window told of the message once, whole, as before (Codex review 3 of 8e, point 1, the user's
      // choice).
      // The set whenever a search grew it, after the results' line (release 8c plan, Task 6b), so before the hook's wait
      // too, as the results are (Codex review 4 of 8e, point 1).
      const grown = () => {
        if (!this.opts.mcp || this.opts.mcp.loaded.size === loaded) return;
        this.#transcript?.write({ t: "loaded", names: [...this.opts.mcp.loaded] });
        this.#saving();
      };
      const hooked = hooks?.has("PostToolBatch", "") && !round.stopped && !signal?.aborted;
      const message: Message = { role: "user", parts: [...results, ...round.pictures] };
      if (hooked) {
        this.#push(message, false);
        grown();
      }
      const batch = hooks && hooked ? await this.#postToolBatch(hooks, calls, entries, results, signal) : undefined;
      if (batch) this.#hookText.push(...batch.context);
      // A batch that ends the turn leaves what waits for the lead waiting, so a background answer that came meanwhile
      // still starts a turn of its own (Codex review 5 of 8e, point 1).
      const ends = batch !== undefined && (batch.stop ?? batch.block) !== undefined;
      // The reason of the first call that ends the turn (endsTurn); what waits stays waiting then too (release 13a plan,
      // step 9). A stop returns below before it.
      const stuck = calls
        .flatMap((c, i) => (called[i]!.outcome === "ok" ? (this.#tool(c.name)?.endsTurn?.(entries[i]!.input) ?? []) : []))[0];
      // The model's limits last, only when the turn goes on to a request: not after a round the user or a hook stopped,
      // nor a batch that ends the turn (release 12a plan, step 25; A19).
      const goesOn = !round.stopped && !signal?.aborted && !ends && stuck === undefined;
      const rest = [...this.#hookParts(), ...this.#switchParts(), ...(ends || stuck !== undefined ? [] : this.#waiting()), ...this.#notes(), ...(goesOn ? this.#limits("results") : [])];
      if (!hooked) {
        this.#push({ ...message, parts: [...message.parts, ...rest] });
        grown();
      } else {
        if (rest.length) this.#join(message, rest);
        this.opts.bus.emit("message", message);
      }
      // Every call has its one result, saved, before the turn ends (design, review finding 1).
      if (round.stopped) {
        const { event, reason } = round.stopped;
        bus.emit("hook-note", stoppedTurn(event, reason));
        return { stopped: reason };
      }
      if (signal?.aborted) return;
      // A PostToolBatch block or continue: false ends the turn before the next request, with its line (W5), a subagent as
      // 8b's hook stops end it (tasks.ts). The lead's reason, or with none the line the user saw (step 11's review, the
      // user's choice), waits for the next request, its prompt's or a background answer's, as SessionStart's text does
      // (Q29); a subagent keeps nothing.
      const ended = batch && (batch.stop ?? batch.block);
      if (ended !== undefined) {
        const line = stoppedTurn("PostToolBatch", ended);
        bus.emit("hook-note", line);
        if (!this.opts.subagent) this.#nextText.push({ event: "PostToolBatch", text: ended || line });
        return { stopped: ended };
      }
      if (stuck !== undefined) return { stuck };
      when = "during";
      shortened = false;
    }
  }

  // One request. Its usage is reported even if the reply is then discarded, because it is billed. A "too long" answer is
  // handed back as it came, with nothing said, for the turn to shorten the history (release 8a plan, choice 20).
  // A failure is handed back as it was shown, for StopFailure, and undefined only for a stop, wherever it came (release
  // 8e plan, step 10). `history`: the one a rescue's fallback is sent in place of the conversation's (#forRescue).
  async #request(provider: Provider, signal?: AbortSignal, history?: History): Promise<Turn | { tooLong: unknown } | { failed: ErrorEvent } | undefined> {
    const { bus } = this.opts;
    const refused = this.#refusedPictures.has(provider.id);
    const req = this.#req(provider, signal, history);
    // Its tools, when they are not the ones last saved, before its reply's line, so a resume reads what each reply was made
    // under (Task 6b's quality review), in 8a's tools line.
    const tools = madeUnder("", req.tools);
    if (tools !== this.#savedTools) {
      this.#transcript?.write({ t: "tools", tools: req.tools });
      this.#savedTools = tools;
      this.#saving();
    }
    // Counted once, beside the request, from exactly what is sent, before the reply joins the history (plan, Task 12).
    const chars = characters(req.system, req.messages, req.tools);
    try {
      // The line for pictures left out (release 6 design, "The whole request"); the conversation keeps them all.
      const leftOut = (n: number, over: string) =>
        bus.emit("note", `${n} ${n === 1 ? "picture was" : "pictures were"} left out of this request to fit ${over}.`);
      // The turn's own request follows the lead's get-ready step (above, before the size lookup), so it is marked made
      // ready; a rescue's, sent with its own history, never had the step (Codex review, answers.md item 95 (1)).
      const madeReady = history === undefined && provider.ready ? { madeReady: true } : {};
      const turn = await provider.complete({ ...req, leftOut, ...madeReady });
      // By the model that answered, so a fallback's numbers never become the lead's ratio (choice 17).
      this.#sizes.learn(turn.servedBy ?? provider.id, chars, turn.usage);
      for (const d of turn.declined ?? []) bus.emit("usage", d);
      bus.emit("usage", { provider: turn.servedBy ?? provider.id, usage: turn.usage, cost: turn.cost }); // last: it sets the context size
      return turn;
    } catch (err) {
      // The budget's refusal first: it ends the turn (send), with no provider error, no StopFailure and no pictures
      // question (release 12a plan, step 14).
      if (err instanceof BudgetRefusal) throw err;
      if (signal?.aborted) return undefined;
      // Before the pictures question, so a too-long 400 never asks it (choice 20).
      if (provider.tooLong?.(err)) return { tooLong: err };
      const failed = this.#failed(provider, err);
      // A 400 does not say whether the pictures caused it, so the user is asked, after seeing the provider's words; y
      // leaves them out for this provider from now on, the conversation keeping them (release 6 design, "When the
      // provider refuses"). It is whichever provider was sent the request, the fallback included, as its id is the one
      // marked. A request already without pictures asks nothing, so a second refusal ends the turn.
      const pictures = !refused && this.messages.some((m) => m.parts.some((p) => p.type === "image"));
      const question = "Send again without the pictures";
      if (failed.status === 400 && pictures) {
        const again = await this.opts.ask?.(question, undefined, undefined, true);
        // Ctrl-C there answers no and stops the turn: a stop, not this failure (release 8e plan, step 10).
        if (signal?.aborted) return undefined;
        if (again) {
          this.#refusedPictures.add(provider.id);
          bus.emit("note", `Pictures are left out for ${provider.id} from now on.`);
          return this.#request(provider, signal, history);
        }
      }
      return { failed };
    }
  }

  // A request's failure as the provider gave it, as it was shown; its HTTP status is for the pictures question and
  // StopFailure.
  #failed(provider: Provider, err: unknown): ErrorEvent {
    // The SDKs' `APIError` and chatgpt.ts's ProviderError carry the HTTP status; anything else has none.
    const status: unknown = (err as { status?: unknown } | null | undefined)?.status;
    const error = {
      kind: "provider" as const,
      attempted: `request to ${provider.id}`,
      message: errorText(err),
      lead: this.#leading.id,
    };
    const shown: ErrorEvent = typeof status === "number" ? { ...error, status } : error;
    this.opts.bus.emit("error", shown);
    return shown;
  }

  // StopFailure in place of Stop when a provider's error ends the lead's turn (release 8e plan, step 10; design, "The
  // turn ending, and tool batches"), matched on `error`, sent the provider's message as it came and `last`, the window's
  // line for that end without its mark, escaped as it is shown, the same in -p (Q9). Waited for, as Stop is, its answer
  // ignored (answer.ts). Not for a subagent, and nothing once the user has stopped the turn, wherever the stop came.
  async #stopFailure(error: string, last: string, details: string, signal?: AbortSignal): Promise<void> {
    const { hooks } = this.opts;
    if (!hooks || this.opts.subagent || signal?.aborted) return;
    try {
      await hooks.fire("StopFailure", { error, error_details: details, last_assistant_message: asShown(last) }, { match: error, signal });
    } catch (err) {
      if (!signal?.aborted) throw err;
    }
  }

  // The request the conversation makes now to `provider`, as it is sent, measured and counted; with `history`, the one it
  // would make with that history in place of its own, each reply made under what `history.under` gives (release 9 plan,
  // step 7: a Summarize choice's fit check).
  #req(provider: Provider, signal?: AbortSignal, history?: History): CompletionRequest {
    const tools = this.#specs();
    return {
      system: this.system,
      messages: sentAll(this.#kept(tools, history)),
      tools,
      signal,
      shrunk: this.#shrunk,
      ...(this.#refusedPictures.has(provider.id) ? { refusedBy: provider.id } : {}),
    };
  }

  // Tachikoma's own tools' specs, then tool_search's, then the MCP tools' this request defines (release 8c plan, choices 9
  // and 37), leaving out those taken away (release 10 plan, step 11) and those this request withholds (release 11 plan,
  // step 15).
  #specs(): ToolSpec[] {
    const own = this.opts.tools.filter((t) => !this.#gone(t.spec.name) && !this.#withheld.has(t.spec.name));
    // The skill tool's with the list this request took (#offer).
    const listed = this.#listed;
    const specs = own.map((t) => (listed && t.spec.name === listed.name ? listed : t.spec));
    return [...specs, ...(this.#search ? [this.#search.spec] : []), ...this.#offered.map((o) => o.spec)];
  }

  // The history as a request under `tools` sends it: Anthropic's thinking only on the trailing run of replies made under
  // them and this system prompt (keepThinking).
  #kept(tools: ToolSpec[], history: History = { messages: this.messages, under: (m) => this.#under.get(m) }): Message[] {
    const now = madeUnder(this.system, tools);
    return keepThinking(history.messages, history.under, now);
  }

  // The MCP tools for the request about to be made, taken once for it (choice 9). The tools a skill took away since the
  // last request join those in force now, and none taken away is offered (release 10 plan, step 11). The `skill` tool's
  // list is taken once for it too, for `window`, the lead's, by the lead's tokens per character: none before the lead's
  // first reply in this conversation, so that request sends the list whole (release 10 plan, step 12; the user's
  // answer).
  #offer(window: number | null): void {
    // Whether each own tool is offered, asked once for this request (release 11 plan, step 15).
    this.#withheld = new Set(this.opts.tools.map((t) => t.spec.name).filter((name) => this.#withheldNow(name)));
    for (const name of this.#awayNext) this.#away.add(name);
    this.#awayNext.clear();
    // tool_search leaves them out too, read again at each search, as a skill's own reply runs untouched (Codex's third
    // final review, the user's choice).
    const offer = this.opts.mcp?.offer((name) => this.#gone(name) !== undefined);
    this.#offered = (offer?.defined ?? []).filter((o) => !this.#gone(o.spec.name));
    this.#search = offer?.search && !this.#gone(offer.search.spec.name) ? offer.search : undefined;
    const lead = this.#leading; // a typed skill's model's, during its turn (step 16)
    const listed = this.opts.skills?.listed(window, (chars) => this.#sizes.estimate(lead.id, chars));
    this.#listed = listed?.spec;
    if (listed?.over !== undefined && !this.#overSaid) {
      this.#overSaid = true;
      this.opts.bus.emit("note", listed.over);
    }
  }

  // A live effort change (the window's settings watch, liveEdits.ts): a skill's turn on an Anthropic model takes it
  // too, from its next request, when the skill named no effort of its own; a skill's own effort holds for its turn
  // (step 16's review, the user's rule). The lead's own effort is set by the caller, as before.
  effortChanged(effort: Effort | undefined): void {
    this.#effortNow = { effort };
    if (this.#turnFollows) this.#turnModel?.setEffort?.(effort);
  }

  // A skill's `disallowed-tools`, by their Tachikoma names,
  // taken away from the next request of this turn on (release 10
  // plan, step 11; skills/disallowed.ts turns the skill's names into these).
  takeAway(names: readonly string[]): void {
    for (const name of names) this.#awayNext.add(name);
  }

  // Whether a tool is taken away, and for how long: for the session's whole run, or for the turn by a skill (release 10
  // plan, step 11).
  #gone(name: string): "session" | "turn" | undefined {
    if (this.opts.takenAway && takes(this.opts.takenAway, name)) return "session";
    return takes(this.#away, name) ? "turn" : undefined;
  }

  // A turn's tools taken away end with it,
  // as Claude Code's restriction clears at the next message (release 10 plan, step
  // 11; the before-build checks, section B).
  #dropTakenAway(): void {
    this.#awayNext.clear();
    this.#away.clear();
  }

  // A call's tool: Tachikoma's own first, then the request's tool_search, then the MCP tool the request offered under that
  // name, so the call runs on the tool the model was shown (release 8c plan, choice 9; design, finding 4).
  // One taken away
  // is none (release 10 plan, step 11).
  #tool(name: string): Tool | undefined {
    if (this.#gone(name)) return undefined;
    const own = this.opts.tools.find((t) => t.spec.name === name);
    if (own) return own;
    if (this.#search?.spec.name === name) return this.#search;
    const offered = this.#offered.find((o) => o.spec.name === name);
    return offered && this.opts.mcp?.tool(offered);
  }

  // A tool's pictures (release 8c plan, choice 10), numbered on from the highest number the conversation has used, kept in
  // the round for after the results and marked as the server's (choice 34); the window's Pictures numbers on after them.
  // The text ends with a line naming them, cut so that the line still fits MAX_TOOL_OUTPUT.
  #pictured(ran: { text: string; pictures: Picture[] }, round: Round): string {
    if (!ran.pictures.length) return truncate(ran.text);
    const images = ran.pictures.map((p): Image => ({ type: "image", id: ++this.#lastPicture, mediaType: p.mediaType, data: p.data, from: "server" }));
    round.pictures.push(...images);
    this.opts.pictures?.from(this.#lastPicture + 1);
    const line = `[The tool's answer has pictures: ${images.map((p) => marker(p.id)).join(", ")}]`;
    return ran.text ? `${truncateLeaving(ran.text, line.length + 1)}\n${line}` : line;
  }

  // A model's window, null when it is not known; undefined when the turn was stopped meanwhile.
  async #window(provider: Provider, signal?: AbortSignal): Promise<number | null | undefined> {
    try {
      return (await provider.contextWindow?.(signal)) ?? null;
    } catch {
      return signal?.aborted ? undefined : null;
    }
  }

  // Whether the conversation's next request to the lead will not fit `limit` (fit.ts): null, no way to tell, counts as
  // fitting, as such a request has no advance check. Undefined when stopped, as only a stop gets through fits().
  async #over(lead: Provider, limit: number, signal?: AbortSignal): Promise<boolean | undefined> {
    try {
      return (await fits(lead, this.#req(lead, signal), this.#sizes, limit)) === false;
    } catch (err) {
      if (!signal?.aborted) throw err;
      return undefined;
    }
  }

  // One shortening (release 8a design, "How shortening works"; plan, Task 12), by `lead`, into what fits `window`.
  // "unsaved": the transcript is not on disk, so nothing is summarised (step 1), or its `shortened` line could not be
  // written, which `write` records without throwing; either way nothing changes. The problem when it failed, as
  // shorten.ts words it, nothing changed either. `focus` is /compact's words, "" when it gives none, and set for /compact
  // alone, so the hooks' trigger is "manual" for /compact only and "auto" for /lead's and the turn's (release 8b plan,
  // choice 20). `model` is SessionStart compact's, the lead's unless given.
  async #shorten(
    lead: Provider,
    when: When,
    window: number | null,
    signal?: AbortSignal,
    asked?: Message,
    focus?: string,
    model = this.#lead.id,
  ): Promise<"done" | "unsaved" | { problem: string }> {
    const { bus, hooks } = this.opts;
    const t = this.#transcript;
    if (!t || t.failed !== null) return "unsaved";
    for (const f of this.onShorten) f();
    const trigger = focus === undefined ? "auto" : "manual";
    // PreCompact beside onShorten, before the summary request (Task 11): a block changes nothing, 8a's line giving its
    // reason, and without one, or with one only blank, ending at "blocked it" (the user's choice, 2026-11-09: "Drop the
    // colon"); its plain text joins the focus, after /compact's words (design, "What a hook's answer does").
    let instructions: string[] = [];
    if (hooks) {
      const c = await this.#aroundShortening(hooks, "PreCompact", { trigger, custom_instructions: focus || null }, trigger, signal);
      if (!c) return { problem: CANCELLED };
      // Trimmed, so no white space of the reason lands inside 8a's parentheses (Task 11's code review), and escaped as
      // every hook line is, so a line break in it cannot pass for a line of Tachikoma's (the user's choice, 2026-11-10;
      // final review).
      const reason = c.block?.trim();
      if (reason !== undefined) return { problem: `a PreCompact hook blocked it${reason ? `: ${visible(reason, { tabs: true })}` : ""}` };
      instructions = c.instructions;
    }
    const focused = [focus, ...instructions].filter(Boolean).join("\n\n");
    // The new history's prompt, built now so every size check measures the request as it will go (system prompt plan,
    // Task 9, decision 9); a stop while the files are read changes nothing.
    const fresh = await this.freshSystem();
    if (signal?.aborted) return { problem: CANCELLED };
    // A setup note still due goes with the summary request and the new history; a date note does not, as the new prompt
    // has today's date (design, "What the model was told"). It is found from the reading of the setup and date that
    // the prompt was built from, so the two agree, and no second reading can fail and lose it (Task 9's code review).
    const st = this.opts.setup;
    const note =
      st && this.#told && fresh.setup
        ? dueNotes(this.#told, fresh.setup, fresh.date, { root: st.root, platform: st.platform }).find(isSetupNote)
        : undefined;
    const tools = this.#specs(); // the same offer as the request it is made for (release 8c plan, choice 9)
    const s: Shortening = {
      lead,
      system: this.system,
      next: fresh.system,
      ...(note ? { note } : {}),
      // Its summary requests replay the history, so their thinking goes as the request's would (Task 6b's quality review).
      messages: this.#kept(tools),
      ...(asked ? { asked } : {}),
      ...(focused ? { focus: focused } : {}),
      tools,
      calls: this.calls,
      workspace: this.opts.ctx.workspace,
      sizes: this.#sizes,
      window: window ?? Infinity, // not known: every fit passes, and the "too long" answer is the safety net
      ...(signal ? { signal } : {}),
      shrunk: this.#shrunk,
      ...(this.#refusedPictures.has(lead.id) ? { refusedBy: lead.id } : {}),
      // Counted as the judge's is, apart from the conversation's context (stats.ts).
      onUsage: (u) => bus.emit("usage", { ...u, summary: true }),
      // Inside a turn, the model's limits for the one new message, as the turn's first before its first round of calls
      // and as tool results after; between turns none, as the next prompt brings its own (release 12a plan, step 25).
      ...(when !== "between" && { limits: () => this.#limits(when === "start" ? "first" : "results") }),
    };
    const r = await shorten(s, when);
    if ("problem" in r) return r;
    let message = r.messages[0]!;
    // PostCompact, then SessionStart compact, once the summary is made and before it is saved (Task 11; plan review,
    // 2026-11-09, finding 2). SessionStart's text joins the new history's one message, first, as it goes first in the
    // next request's message (Task 8), so it is saved with the shortening and goes with the very next request, never
    // through the queue for the next request. shorten() checked the message against the window without it, and a turn
    // shortens once a request, so it is checked again with the text, under the fresh prompt as shorten()'s checks are
    // (fit; system prompt plan, Task 9); one that no longer fits is left out, with its line,
    // never cut, as no part of a hook's text is safe to drop (second round, finding 2). A subagent's shortening fires
    // PostCompact alone: SessionStart is about the user's session (the user's choice, 2026-11-09: "Pre/Post only").
    // `leftOut`: the line is said once the shortening is saved, so one that is then stopped or cannot be written says
    // nothing of it (Task 11's code review).
    let leftOut = false;
    if (hooks) {
      if (!(await this.#aroundShortening(hooks, "PostCompact", { trigger, compact_summary: r.summary }, trigger, signal))) return { problem: CANCELLED };
    }
    if (hooks && !this.opts.subagent) {
      const c = await this.#aroundShortening(hooks, "SessionStart", { source: "compact", model }, "compact", signal);
      if (!c) return { problem: CANCELLED };
      const text = this.#hookParts([...c.context]);
      if (text.length) {
        const joined: Message = { ...message, parts: [...text, ...message.parts] };
        let room: boolean;
        try {
          room = await fit(s, joined);
        } catch (err) {
          if (signal?.aborted) return { problem: CANCELLED }; // fits() lets a stop through
          throw err;
        }
        if (room) message = joined;
        else leftOut = true;
      }
    }
    // The using-superpowers text, hooks or none (release 10 plan, step 20): first in the message, checked for room
    // after SessionStart's text, which keeps its place (the user's answers at step 20); one that no longer fits is left
    // out with its own line, never cut. None for a subagent, and none added when the request kept whole holds it.
    let superpowersLeftOut = false;
    const sp = this.opts.subagent ? undefined : this.opts.superpowers?.();
    if (sp !== undefined && !message.parts.some((p) => p.type === "text" && p.from === "skill" && p.text === sp)) {
      const joined: Message = { ...message, parts: [{ type: "text", text: sp, from: "skill" }, ...message.parts] };
      let room: boolean;
      try {
        room = await fit(s, joined);
      } catch (err) {
        if (signal?.aborted) return { problem: CANCELLED }; // fits() lets a stop through
        throw err;
      }
      if (room) message = joined;
      else superpowersLeftOut = true;
    }
    // The new history goes with the system prompt built afresh above, both in one line with that prompt's date and
    // setup, so the shortening is saved whole or not at all (choices 3 and 4; system prompt plan, Task 9). A line that
    // cannot be written changes nothing, though the hooks above have run (a known limit, Task 13).
    const built = fresh.setup ? { date: fresh.date, setup: fresh.setup } : {};
    // A hard stop that came while it ran, by the summary's own charge too, which its meter settles after the reply (the
    // stop's refusal, Meter.run), replaces nothing and writes nothing: it is that refusal, for the caller to take as a
    // refused summary request's (release 12a, Codex's review, answers.md item 56). A stop whose limit no longer blocks
    // (the clock stepped back) has no refusal, and is no limit's, as the meter and #stoppable take it (answers.md item
    // 59).
    const stopped = this.opts.budget?.signal.aborted ? this.opts.budget.stopRefusal() : undefined;
    if (stopped) throw stopped;
    t.write({ t: "shortened", system: fresh.system, message, ...built });
    if (t.failed !== null) {
      this.#saving();
      return "unsaved";
    }
    this.system = fresh.system;
    this.messages.splice(0, this.messages.length, message);
    // What the model was told is now the new prompt's date and setup, then the setup note in the message (design, "What
    // the model was told"), as a resume reads it from the line (transcript.ts).
    if (this.#told && fresh.setup) this.#told = toldAfter({ date: fresh.date, setup: fresh.setup }, message.parts);
    if (leftOut) bus.emit("hook-note", LEFT_OUT);
    if (superpowersLeftOut) bus.emit("note", SUPERPOWERS_LEFT_OUT);
    // The files read for the new prompt, now it is in force, saved (release 8e plan, step 15): in the turn that shortened,
    // or outside one for /compact's and /lead's, made between turns.
    this.instructionsLoaded(fresh.files, "compact", when === "between");
    // The next typed message gets the note from long-term memory (8d plan, step 24).
    this.#recallDue = true;
    bus.emit("shortened", r.summary);
    return "done";
  }

  // One of the events around a shortening (release 8b plan, Task 11), matched on its trigger or SessionStart's source,
  // under the shortening's signal. Undefined when a stop ended its hooks (run.ts), which changes nothing, as any stop
  // during a shortening does.
  async #aroundShortening(hooks: Hooks, event: Event, fields: object, match: string, signal?: AbortSignal): Promise<Combined | undefined> {
    try {
      return await hooks.fire(event, fields, { match, signal });
    } catch (err) {
      if (signal?.aborted) return undefined;
      throw err;
    }
  }

  // The approved line for a request still too long for `lead`, with its size by the lead's ratio or its exact count; null
  // when that or the window is not known, so the line cannot be given.
  async #tooLong(lead: Provider, window: number | null, signal?: AbortSignal): Promise<string | null> {
    if (window === null) return null;
    const req = this.#req(lead, signal);
    let size = this.#sizes.estimate(lead.id, characters(req.system, req.messages, req.tools));
    if (size === null && lead.countTokens) size = await lead.countTokens(req).catch(() => null);
    if (size === null) return null;
    const n = (x: number) => Math.round(x).toLocaleString("en-US"); // as providers/pictures.ts writes a number
    return `The request is too long for ${lead.id}: about ${n(size)} tokens, against a window of ${n(window)}.`;
  }

  // A shortening's red line, which ends the turn, except past the /autocompact size alone (#turn) and for /compact.
  // `sent`: the request was sent as it is after it, so -p's run does not fail for it (cli.tsx).
  #say(lead: Provider, message: string, sent = false): void {
    const error = { kind: "shortening" as const, attempted: `request to ${lead.id}`, message, lead: this.#leading.id };
    this.opts.bus.emit("error", sent ? { ...error, sent: true } : error);
  }

  // `called.entry` is the call's place in the record of calls, which a hook's rewrite replaces; how the call ended is
  // kept beside it, for the lesson ask (8d plan, step 26).
  async #runTool(call: ToolCall, called: Called, round: Round): Promise<ToolResult> {
    const { bus } = this.opts;
    bus.emit("tool-start", { id: call.id, name: call.name, input: call.input });
    // A call of the lead's is in flight until it ends, for working time (release 12a plan, step 15; A14); a writer's too
    // (`ownWaiting`; release 12b plan, step 25).
    const flying = this.opts.subagent && !this.opts.ownWaiting ? undefined : this.#flying();
    let res: ToolResult;
    let outcome: ToolOutcome;
    try {
      [res, outcome] = await this.#execute(call, called.entry, round, called, false, flying?.waiting);
    } finally {
      flying?.end();
    }
    called.outcome = outcome;
    bus.emit("tool-end", { id: call.id, outcome });
    return res;
  }

  // `again`: the call starting again with a PermissionRequest hook's rewrite, whose gate has that event's record already
  // asked, with no decision, so it is not fired a second time (release 8e plan, step 9). `waiting`: the lead's call's way
  // to say it only waits for a subagent (#flying), handed to the tool (release 12a plan, step 15).
  async #execute(call: ToolCall, entry: { name: string; input: unknown }, round: Round, called: Called, again = false,
    waiting?: () => () => void): Promise<[ToolResult, ToolOutcome]> {
    const { signal } = round;
    // A call a stop came before or during: the user's, or a hook's continue: false, in its own words (release 8b plan,
    // Task 7); or the budget's, W28 before the call started and W29 part way (release 12a plan, step 15).
    const stopped = (byHook: string): [ToolResult, ToolOutcome] => {
      const limit = this.#limited;
      const text = round.stopped ? byHook
        : limit !== undefined ? (byHook === STOPPED ? stoppedPartWay(limit) : notRun(limit))
        : "Cancelled by the user.";
      return [result(call, text, true), "cancelled"];
    };
    if (signal.aborted) return stopped(NOT_RUN);
    const fail = (message: string): [ToolResult, ToolOutcome] => {
      // Capped like the message: a failed write_file's input is the whole file. The input that ran, a hook's rewrite among
      // them, as the record of calls holds it (Task 6's code review).
      this.opts.bus.emit("error", {
        kind: "tool", attempted: truncate(`${call.name} ${JSON.stringify(entry.input)}`),
        message, lead: this.#leading.id,
      });
      called.error = message; // the plain error, for the lesson ask (8d plan, step 26)
      return [result(call, message, true), "failed"];
    };
    // A tool taken away is refused in words of its own, as a refusal, not an error
    // (release 10 plan, step 11's review: the
    // user's wording for the turn's).
    const gone = this.#gone(call.name);
    if (gone) {
      const text = gone === "turn"
        ? `Tool ${call.name} is not available for the rest of this turn.`
        : `Tool ${call.name} is not available in this session.`;
      return [result(call, text, true), "declined"];
    }
    // One withheld at this moment, asked again, live, the same way, in search's words (release 11 plan, step 15).
    if (this.#withheldNow(call.name)) return [result(call, SEARCH_WORDS.withheld(call.name), true), "declined"];
    const tool = this.#tool(call.name);
    if (!tool) {
      const unknown = `Unknown tool: ${call.name}`;
      return withLessons(fail(unknown), await this.#lessons(call.name, entry.input, unknown, signal), called);
    }
    const { hooks } = this.opts;
    let parts: unknown; // the result's parts as the tool reported them, for the shape hooks are sent (choice 12)
    // The path a file tool acted on, as it resolved it, and whether it is outside the project, told for every call of
    // the lead's, hooks or none, never a subagent's: once the call has worked, it switches on the `paths` skills it
    // matches (release 10 plan, step 14; A7).
    const touched: { abs: string; outside: boolean }[] = [];
    const touching: Pick<ToolContext, "touched"> = this.opts.subagent || !this.opts.skills?.switchOn ? {}
      : { touched: (abs, outside) => void touched.push({ abs, outside }) };
    let started: number | undefined; // unset: the tool never started
    let text: string;
    let ms: number;
    let pictures: Image[] = []; // this call's in the round, which a hook's replaced output drops (release 8c plan, choice 20)
    const handed: { event: Event; text: string }[] = []; // this pass's PreToolUse text for the model, dropped on a restart
    const { budget } = this.opts;
    try {
      // The budget controller is asked before the call starts, and again as each permission for it is granted, since a
      // question can stay open while the limits change; a refusal is taken in the catch below (release 12a plan, step 15).
      budget?.admit("tool");
      // A stop while a PreToolUse hook runs kills it and rejects, so the call is cancelled below, as any stop (run.ts). The
      // call's own gate marks it asked when a question about it opens (Task 15); not once a stop came, as the window then
      // drops the question unshown (App.tsx, bindAsk). Its questions carry the tool's Claude Code name, for the window's
      // Notification (release 8e plan, step 17).
      const noting = this.opts.ctx.gate.noting(() => {
        if (!signal.aborted) this.#asked(call.id);
      }, toClaude(entry, this.#hookPaths()).tool_name);
      const noted = budget ? noting.admitting(() => budget.admit("tool")) : noting;
      const own = again ? noted.deciding(null) : noted;
      const pre = hooks ? await this.#preToolUse(call, entry, hooks, own, round, handed) : { input: call.input, gate: own };
      if ("stop" in pre) {
        round.stop("PreToolUse", pre.stop);
        return stopped(NOT_RUN);
      }
      if ("refused" in pre) return [result(call, pre.refused, true), "declined"];
      // Only when a hook after the call matches it, so a write with no such hook does not read the file first (files.ts).
      // A plain capture, which cannot throw into the tool (Task 5's code review).
      let report: Pick<ToolContext, "report"> = {};
      if (hooks) {
        const name = toClaude(entry, this.#hookPaths()).tool_name;
        if (hooks.has("PostToolUse", name) || hooks.has("PostToolUseFailure", name)) report = { report: (p: unknown) => void (parts = p) };
      }
      // A yes to a hook's own question, given after a hook stopped the turn, runs nothing either (Task 7's code review).
      if (signal.aborted) return stopped(NOT_RUN);
      started = Date.now();
      const running = (passed?: () => boolean) => void (called.running = () => !passed?.());
      const changing = this.#changing();
      const ran = await tool.run(pre.input, {
        ...this.opts.ctx, gate: pre.gate, signal, ...report, running, ...(changing && { changing }), ...touching,
        // A write inside the project or a command started (release 11 plan, step 15; Q10 (i)); a subagent's tells
        // nothing.
        mayHaveChanged: () => this.filesMayHaveChanged(),
        ...(waiting && { waiting }),
      });
      const before = round.pictures.length; // #pictured adds this call's at once, so those after `before` are its own
      text = typeof ran === "string" ? truncate(ran) : this.#pictured(ran, round);
      pictures = round.pictures.slice(before);
      ms = Date.now() - started;
    } catch (err) {
      // The budget's refusal first, before the generic failure: of the call's start, of a permission's grant, or thrown
      // from a start inside the tool (a subagent's, a command's). W30 when it was a subagent's start, W28 otherwise;
      // declined, and not logged (release 12a plan, step 15).
      if (err instanceof BudgetRefusal) {
        return [result(call, err.refused === "subagent" ? noSubagent(err.reason) : notRun(err.reason), true), "declined"];
      }
      // A PermissionRequest hook's rewrite, from a PreToolUse hook's ask or the tool's own question, before anything ran:
      // not a failure nor a refusal, and no result. The call starts again from the beginning with the new input, the
      // record taking it first, saved before anything runs, as a PreToolUse rewrite's is; nothing of this pass is kept
      // (release 8e plan, step 9), its PreToolUse text for the model included, the reply's other calls' text staying (the
      // user's choice at step 9's review). Its grey lines were already said.
      if (err instanceof StartAgain) {
        const kept = this.#hookText.filter((t) => !handed.includes(t));
        this.#hookText.splice(0, this.#hookText.length, ...kept);
        entry.input = err.input;
        this.#transcript?.write({ t: "rewritten", id: call.id, input: err.input });
        this.#saving();
        return this.#execute({ ...call, input: err.input }, entry, round, called, true, waiting);
      }
      // Ctrl-C at a question declines it and stops the turn: the call was cancelled, not declined.
      // Cut as a failure's is: a hook's question names the call with its whole input, a write's content included. The
      // judge's refusal first goes to the PermissionDenied hooks, and a retry's sentence is kept whole after the cut.
      if (err instanceof Declined) {
        // A hook's ask refused at a task's start is said grey too, as #preToolUse says a hook's refusal (release 12c
        // plan, step 11; answers.md, answer 33).
        if (err instanceof HookRefusal) this.opts.bus.emit("hook-note", err.message);
        const retry = hooks && err.judged ? await this.#permissionDenied(hooks, call, entry, err.judged, round) : false;
        const told = retry ? `${truncateLeaving(err.message, RETRY.length + 1)} ${RETRY}` : truncate(err.message);
        return [result(call, told, true), signal.aborted ? "cancelled" : "declined"];
      }
      // Not a failure, so not logged. A yes after the stop ran nothing, though the tool had started (Task 7's re-check).
      if (signal.aborted) return stopped(started === undefined || err instanceof StoppedFirst ? NOT_RUN : STOPPED);
      const error = errorText(err);
      const failed = fail(truncate(error));
      // Searched while the hook below runs, by the whole error, the input that ran and the tool's name; the error log
      // and the hook have the plain error (step 25).
      const lessons = this.#lessons(call.name, entry.input, error, signal);
      // Not for a call that never started, nor an input the tool's schema refused (Claude Code's hooks reference).
      if (hooks && started !== undefined && !(err instanceof InvalidInput)) {
        const fields = { error: errorOf(call.name, failed[0].output, parts), is_interrupt: false, duration_ms: Date.now() - started };
        await this.#postToolUse(hooks, "PostToolUseFailure", call, entry, fields, round);
      }
      return withLessons(failed, await lessons, called);
    }
    // The call worked: a file it acted on inside the project counts, by its path from the root it was resolved against.
    for (const t of touched) if (!t.outside) this.opts.skills?.switchOn?.(fromRoot(this.opts.ctx.root, t.abs));
    // A call a stop came during keeps its own result, such as a stopped delegate's, and no hook after it runs.
    if (!hooks || signal.aborted) return [result(call, text, false), "ok"];
    const fields = { tool_response: responseOf(call.name, text, parts, this.#hookPaths()), duration_ms: ms };
    const c = await this.#postToolUse(hooks, "PostToolUse", call, entry, fields, round);
    // updatedToolOutput replaces what the model reads where it can be turned back into it, and is ignored otherwise (choice
    // 13). The outcome stays the call's own. For an MCP call a string in either field replaces it, updatedMCPToolOutput's
    // first, and the text replaced takes the answer's pictures with it, as they were part of it (release 8c plan, choice
    // 20); their numbers stay used, so no later picture takes one the hooks were sent.
    const mcp = c && isMcp(call.name) ? outputFrom(call.name, c.mcpOutput) : null;
    const output = mcp ?? (c && "output" in c ? outputFrom(call.name, c.output) : null);
    if (output !== null) round.pictures = round.pictures.filter((p) => !pictures.includes(p));
    return [result(call, output === null ? text : truncate(output), false), "ok"];
  }

  // A writer's merge into the lead's folder, recorded for Restore code as the lead's own write is (release 12b plan, step
  // 22): asked as the merge is written, so its files go under the latest typed prompt then (the turn running, or between
  // turns the last one so far), never the one the writer started under, each announced before it is written and told
  // after how it ended, a merge's "after" holding the executable bit, or no file. None where the lead's writes take
  // no copies. The fast-merge plan, step 8: the whole list at once (Checkpoints.beforeMany), each file then as #change
  // does it, in the list's order; the answers end at a file refused, with nothing recorded for any file after it.
  // Step 10c: when the store batches, the answers also offer to end every record at once (Checkpoints.endedMany), each
  // failed row recorded through #recorded as it fails, as #recording's `ended` records it. The one close's error of the
  // list held for a batch, of the records stage or of that ending, is recorded once the same way (Q14 (a)); what
  // #recorded answers is not acted on, as after a failed ending, so the merge is never refused for it.
  recordMergeMany(): ((abs: string[]) => Promise<Recordings>) | undefined {
    const store = this.opts.checkpoints;
    const t = this.#transcript;
    const n = this.latestPrompt;
    if (!store || !t || this.opts.subagent || n === undefined) return undefined;
    return async (abs) => {
      const folder = path.dirname(pathsOf(t.file).pictures);
      const told: Recording[] = [];
      const closed = await store.beforeMany(folder, n, abs, (a, k) => {
        const r = this.#recording(store, t, folder, n, abs[k]!, a);
        told.push(r);
        return r.refused === undefined;
      });
      if (closed !== null) this.#recorded(store, t, folder, n, closed);
      if (!store.batches()) return told;
      const endAll = (hows: Ending[]) => {
        const ends = hows.flatMap((how, k) => {
          const change = told[k]?.change;
          return change ? [{ change, how }] : [];
        });
        const failed = store.endedMany(folder, ends, (row) => void this.#recorded(store, t, folder, n, row));
        if (failed !== null) this.#recorded(store, t, folder, n, failed);
      };
      return Object.assign(told, { endAll });
    };
  }

  // The lead's file copies around one write (release 9 plan, step 12): only with a store and a saved session, never a
  // subagent's, under the latest typed prompt (assumption 9), none before the first.
  #changing(): ((abs: string) => Promise<Recording>) | undefined {
    const store = this.opts.checkpoints;
    const t = this.#transcript;
    const n = this.latestPrompt;
    if (!store || !t || this.opts.subagent || n === undefined) return undefined;
    return (abs) => this.#change(store, t, n, abs);
  }

  // Before the write: the store's row and, for the file's first change under the prompt, its copy. A copy that could
  // not be kept is said once per file and prompt, and the edit goes ahead; a row that could not be written is recorded
  // elsewhere (#recorded), and only when no record could be kept anywhere is the write refused, with nothing kept (Q20
  // (a)). After it: the fingerprint written, or the announcement taken back when the write never began, a row that
  // fails then recorded as any is; a write that threw gets no row, leaving the fingerprint not known (assumption 16).
  async #change(store: Checkpoints, t: Transcript, n: number, abs: string): Promise<Recording> {
    const folder = path.dirname(pathsOf(t.file).pictures);
    return this.#recording(store, t, folder, n, abs, await store.before(folder, n, abs));
  }

  // #change's answer once `abs` is announced (`a`), also for each file of a merge's list (recordMergeMany).
  #recording(store: Checkpoints, t: Transcript, folder: string, n: number, abs: string, a: Announced): Recording {
    const lost = this.#recorded(store, t, folder, n, a.unwritten);
    if (lost !== undefined) {
      if (a.unwritten === undefined) store.never(folder, a.change);
      return { refused: REWIND_WORDS.noRecord(abs, lost), ended: () => {} };
    }
    const copy = JSON.stringify([folder, n, a.change.path]);
    if (a.failed && !this.#copySaid.has(copy)) {
      this.#copySaid.add(copy);
      const why = "error" in a.failed ? a.failed.error : skipped(a.failed);
      this.opts.bus.emit("error", {
        kind: "saving", attempted: abs, message: REWIND_WORDS.copyNotKept(abs, why), lead: this.#leading.id,
      });
    }
    return {
      change: { folder, place: store.place, ...a.change },
      ended: (how) => {
        if (how === "threw") return;
        const failed = how === "never" ? store.never(folder, a.change) : store.ended(folder, a.change, how.sha256, how.exec);
        if (failed !== null) this.#recorded(store, t, folder, n, failed);
      },
    };
  }

  // A gap in the file copies under prompt `n` recorded where it lasts (Q12 (a), Q20 (a)): a row that could not be
  // written (`row`, its error), or any edit while saving has stopped, as a later launch can hand that prompt's number
  // out again (assumption 7). Once per prompt: the marker line while the conversation file is saved, else the marker
  // file, written afresh with the prompt's number. Each records its cause, the list's when a row failed, else saving's
  // (step 12's review, the user's choice). A row's failure is said once per prompt, once recorded. Undefined when
  // recorded or nothing needs it; else the marker file's error.
  #recorded(store: Checkpoints, t: Transcript, folder: string, n: number, row: string | undefined): string | undefined {
    if (row === undefined && t.failed === null) return undefined;
    const key = JSON.stringify([folder, n]);
    if (!this.#gaps.has(key)) {
      if (t.failed === null) {
        t.write({ t: "copies-incomplete", ...(row !== undefined && { reason: row }), cause: "list" });
        this.#saving();
      }
      if (t.failed !== null) {
        const failed = row === undefined ? store.mark(folder, n, t.failed, "unsaved") : store.mark(folder, n, row, "list");
        if (failed !== null) return failed;
      }
      this.#gaps.add(key);
    }
    if (row !== undefined && !this.#listSaid.has(key)) {
      this.#listSaid.add(key);
      const list = path.join(folder, CHECKPOINTS, LIST);
      this.opts.bus.emit("error", {
        kind: "saving", attempted: list, message: REWIND_WORDS.listNotWritten(row), lead: this.#leading.id,
      });
    }
    return undefined;
  }

  // PostToolUse or PostToolUseFailure after a call that ran (release 8b plan, Task 7; design, "Tool hooks"), sent the input
  // that ran, matched on the tool's Claude Code name, under the reply's signal. Its text for the model waits for the reply's
  // results, and its continue: false stops the reply's calls. Undefined when a stop ended its hooks (run.ts), or anything
  // else threw, so the call keeps its own result and the history stays paired (Task 7's code review).
  async #postToolUse(
    hooks: Hooks,
    event: "PostToolUse" | "PostToolUseFailure",
    call: ToolCall,
    entry: { name: string; input: unknown },
    fields: object,
    round: Round,
  ): Promise<Combined | undefined> {
    let c: Combined;
    try {
      const { tool_name, tool_input } = toClaude(entry, this.#hookPaths());
      c = await hooks.fire(event, { tool_name, tool_input, tool_use_id: call.id, ...fields }, { match: tool_name, signal: round.signal });
    } catch (err) {
      if (round.signal.aborted) return undefined;
      // Such as a listener of the hooks' lines that throws: a hook failure's red line, in its words with the error's own.
      const message = `${event} hook failed: ${errorText(err)}`;
      this.opts.bus.emit("error", { kind: "hook", attempted: `${event} hook`, message, lead: this.#leading.id });
      return undefined;
    }
    this.#hookText.push(...c.context);
    if (c.stop !== undefined) round.stop(event, c.stop);
    return c;
  }

  // PermissionDenied after auto mode's judge refused a call (release 8e plan, step 6; design, "The permission events"),
  // sent the input that ran as PreToolUse's fields are built, the judge's reason as it gave it, and an MCP tool's server,
  // matched on the tool's Claude Code name, under the reply's signal. Whether the refusal gets the retry sentence: only for
  // the judge's own refusal, never when it could not be reached or its answer could not be read. False when a stop ended
  // its hooks (run.ts), or anything else threw, said as #postToolUse says it.
  async #permissionDenied(
    hooks: Hooks,
    call: ToolCall,
    entry: { name: string; input: unknown },
    judged: NonNullable<Declined["judged"]>,
    round: Round,
  ): Promise<boolean> {
    let c: Combined;
    try {
      const { tool_name, tool_input } = toClaude(entry, this.#hookPaths());
      const own = this.opts.tools.some((t) => t.spec.name === call.name);
      const server = own ? undefined : this.#offered.find((o) => o.spec.name === call.name)?.server;
      const fields = { tool_name, tool_input, tool_use_id: call.id, reason: judged.reason, ...(server !== undefined && { mcp_server: server }) };
      c = await hooks.fire("PermissionDenied", fields, { match: tool_name, signal: round.signal });
    } catch (err) {
      if (round.signal.aborted) return false;
      const message = `PermissionDenied hook failed: ${errorText(err)}`;
      this.opts.bus.emit("error", {
        kind: "hook", attempted: "PermissionDenied hook", message, lead: this.#leading.id,
      });
      return false;
    }
    return c.retry === true && judged.noVerdict === undefined;
  }

  // PostToolBatch once a reply's calls all have results (release 8e plan, step 11; design, "The turn ending, and tool
  // batches"), with no matcher, sent each call in Claude Code's names with the input that ran, its id, and the result
  // the model reads as Tachikoma made it, the same whatever model leads (Q30), under the turn's signal. Undefined when a
  // stop came, which keeps nothing of its hooks, or anything else threw, said as #postToolUse says it.
  async #postToolBatch(
    hooks: Hooks,
    calls: ToolCall[],
    entries: { name: string; input: unknown }[],
    results: ToolResult[],
    signal?: AbortSignal,
  ): Promise<Combined | undefined> {
    try {
      const paths = this.#hookPaths();
      const tool_calls = calls.map((call, i) => {
        const { tool_name, tool_input } = toClaude(entries[i]!, paths);
        return { tool_name, tool_input, tool_use_id: call.id, tool_response: results[i]!.output };
      });
      const c = await hooks.fire("PostToolBatch", { tool_calls }, { signal });
      return signal?.aborted ? undefined : c;
    } catch (err) {
      if (signal?.aborted) return undefined;
      const message = `PostToolBatch hook failed: ${errorText(err)}`;
      this.opts.bus.emit("error", { kind: "hook", attempted: "PostToolBatch hook", message, lead: this.#leading.id });
      return undefined;
    }
  }

  // The paths hooks are sent: the launch's, or without them ctx.root's on the host (SessionOptions.paths).
  #hookPaths(): Paths {
    return this.opts.paths ?? pathsFor(this.opts.ctx.root, null);
  }

  // The using-superpowers text, marked a skill's text, when it is due, taken so it goes with exactly one message
  // (release 10 plan, step 20); none for a subagent (A8) or while the setting is false.
  #superpowersParts(): Part[] {
    if (!this.#superpowersDue || this.opts.subagent) return [];
    this.#superpowersDue = false;
    const text = this.opts.superpowers?.();
    return text === undefined ? [] : [{ type: "text", text, from: "skill" }];
  }

  // The text the tool hooks handed the model during the reply, or the text in `held`, one part each, headed by its event
  // (release 8b plan, choice 6), taken so it goes into exactly one message.
  #hookParts(held = this.#hookText): Part[] {
    return held.splice(0).map(({ event, text }) => ({ type: "text", text: `${event} hook:\n${text}`, from: "hooks" }));
  }

  // The latest switch's PostModelSwitch text once its hooks have answered, by `by` when given, headed as hook text, taken
  // whole so it goes into exactly one message: the turn's first, a tool round's results or a Stop hook's feedback,
  // whichever the session builds next (release 8e plan, step 14). None from hooks that finished after `by`: it waits for
  // the message after.
  #switchParts(by = Infinity): Part[] {
    const done = this.#switched?.done;
    if (!done || done.at > by) return [];
    this.#switched = undefined;
    return this.#hookParts(done.text);
  }

  // The wait for the latest switch's PostModelSwitch hooks, until they answer or until `by`, whichever comes first; none
  // when there are none still running or `by` has passed, a turn already stopped then going on as before step 14. False
  // when the turn's stop came first.
  #switchAnswered(by: number, signal?: AbortSignal): Promise<boolean> {
    const s = this.#switched;
    const left = by - Date.now();
    if (!s || s.done || left <= 0) return Promise.resolve(true);
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const end = (went: boolean) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
        resolve(went);
      };
      const stop = () => end(false);
      const timer = setTimeout(() => end(true), left);
      signal?.addEventListener("abort", stop, { once: true });
      void s.answered.then(() => end(true));
    });
  }

  // UserPromptSubmit before the prompt goes (release 8b plan, Task 8; design, "What a hook's answer does"), each prompt with
  // a prompt id of its own, sent the prompt with each picture as its marker, under the turn's signal and the event's 30 s
  // limit (hooks.ts). Its text for the model, to join the prompt's message; how the turn ended, at a block or a continue:
  // false, with its grey line; or undefined when the user's stop ended its hooks (run.ts).
  async #userPromptSubmit(hooks: Hooks, prompt: string, signal?: AbortSignal): Promise<Part[] | Ended | undefined> {
    hooks.newPrompt();
    let c: Combined;
    try {
      c = await hooks.fire("UserPromptSubmit", { prompt }, { signal });
    } catch (err) {
      if (signal?.aborted) return undefined;
      throw err;
    }
    // A stop wins over a block (combine).
    // `unsent`: the prompt was not sent, so the window gives its words back, as for a block (approved by the user,
    // 2026-11-09).
    if (c.stop !== undefined) {
      this.opts.bus.emit("hook-note", stoppedTurn("UserPromptSubmit", c.stop));
      return { stopped: c.stop, unsent: true };
    }
    // No reason: its own words (approved by the user, 2026-11-09).
    if (c.block !== undefined) {
      this.opts.bus.emit("hook-note", c.block ? `A UserPromptSubmit hook blocked the prompt: ${c.block}` : "A UserPromptSubmit hook blocked the prompt.");
      return { blocked: c.block };
    }
    return this.#hookParts([...c.context]);
  }

  // UserPromptExpansion before a typed command is expanded (release 10 plan, step 15; A2), sent its fields and the
  // typed line as `prompt`, matched on its command_name, under the turn's signal, with UserPromptSubmit's prompt id. As
  // #userPromptSubmit: its text for the model; how the turn ended, at a block or a continue: false, with its grey line
  // naming the command; or undefined when the user's stop ended its hooks.
  async #userPromptExpansion(
    hooks: Hooks,
    fields: Expansion & { prompt: string },
    signal?: AbortSignal,
  ): Promise<Part[] | Ended | undefined> {
    let c: Combined;
    try {
      c = await hooks.fire("UserPromptExpansion", fields, { match: fields.command_name, signal });
    } catch (err) {
      if (signal?.aborted) return undefined;
      throw err;
    }
    if (c.stop !== undefined) {
      this.opts.bus.emit("hook-note", stoppedTurn("UserPromptExpansion", c.stop));
      return { stopped: c.stop, unsent: true };
    }
    if (c.block !== undefined) {
      const blocked = `A UserPromptExpansion hook blocked /${fields.command_name}`;
      this.opts.bus.emit("hook-note", c.block ? `${blocked}: ${c.block}` : `${blocked}.`);
      return { blocked: c.block };
    }
    return this.#hookParts([...c.context]);
  }

  // Stop at the lead's turn's normal end, SubagentStop at a subagent's (release 8b plan, Task 9; design, "What a hook is
  // sent"), sent the reply's words and whether a hook kept this turn going before, under the turn's signal. A subagent's is
  // matched on its Claude Code name, as SubagentStart's is, its agent_id and agent_type among the common fields (hooks.ts).
  // Undefined when the user's stop ended its hooks (run.ts).
  async #stop(hooks: Hooks, reply: Part[], active: boolean, signal?: AbortSignal): Promise<Combined | undefined> {
    const last_assistant_message = reply.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
    // Each background subagent running or waiting, as choice 21 gives it: one waiting for a place is reported "running" on
    // purpose, as that choice says. Crons Tachikoma has none of (design). A writer is named general-purpose, as its own
    // hooks name it (release 12b plan, step 23).
    // Each running command as Claude Code's shell task (background commands plan, choice 17): it has no description of its
    // own, so that is the command cut as the hooks reference says, with its marker, and `command` cut at the same length.
    const background_tasks = (this.opts.tasks?.all ?? []).flatMap((t): Record<string, string>[] => {
      if (t.kind === "command") {
        if (t.state !== "running") return [];
        return [{ id: t.id, type: "shell", status: "running", description: headCommand(t.command), command: t.command.slice(0, HEAD_COMMAND) }];
      }
      if (!t.background || (t.state !== "running" && t.state !== "waiting")) return [];
      return [{ id: t.id, type: "agent", status: "running", description: t.description, agent_type: agentType(t.writes) }];
    });
    try {
      if (this.opts.subagent) {
        const fields = { agent_transcript_path: this.#transcript?.file, last_assistant_message, stop_hook_active: active };
        return await hooks.fire("SubagentStop", fields, { match: hooks.agentType, signal });
      }
      return await hooks.fire("Stop", { stop_hook_active: active, last_assistant_message, background_tasks, session_crons: [] }, { signal });
    } catch (err) {
      if (signal?.aborted) return undefined;
      throw err;
    }
  }

  // PreToolUse before a call (release 8b plan, Task 6; design, "Tool hooks"), matched on the tool's Claude Code name, under
  // the turn's signal. The input to run and the gate to run it with, or what the model is told of a refusal. The lines
  // name the tool as the rest of the window does (choice 10). `handed` gets the text for the model it adds, which a
  // PermissionRequest restart takes back (release 8e plan, step 9).
  async #preToolUse(
    call: ToolCall,
    entry: { name: string; input: unknown },
    hooks: Hooks,
    given: PermissionGate,
    round: Round,
    handed: { event: Event; text: string }[],
  ): Promise<{ input: unknown; gate: PermissionGate } | { refused: string } | { stop: string }> {
    const { signal } = round;
    const paths = this.#hookPaths();
    const { tool_name, tool_input } = toClaude(call, paths);
    const c = await hooks.fire("PreToolUse", { tool_name, tool_input, tool_use_id: call.id }, { match: tool_name, signal });
    this.#hookText.push(...c.context);
    handed.push(...c.context);
    // A continue: false stops the turn before the call runs; combine has dropped the rest of the answer (Task 6's build).
    if (c.stop !== undefined) return { stop: c.stop };
    const say = (line: string) => this.opts.bus.emit("hook-note", line);
    // Each refusal is told to the gate, for -p's exit code (the user's choice, 2026-11-09).
    const refused = (line: string, told = line) => {
      say(line);
      this.opts.ctx.gate.hookRefused();
      return { refused: told };
    };
    if (c.deferred) say('A PreToolUse hook answered "defer", which Tachikoma takes as no opinion.');
    // A deny, or a block (exit 2, or a failure that onFailure "block" makes one), refuses the call in every mode; the model
    // gets its reason. A rewrite beside it is never used, as nothing runs (Task 3's carry-over).
    if (c.block !== undefined) {
      const line = c.block ? `A PreToolUse hook refused ${call.name}: ${c.block}` : `A PreToolUse hook refused ${call.name}.`;
      return refused(line, c.block || line);
    }
    // A rewrite is turned back into the tool's fields, and Tachikoma's checks look at it as if the model had sent it.
    let input = call.input;
    if (c.rewrite) {
      const back = fromClaude(call.name, c.rewrite.input, paths, workerOf(call.input));
      if ("problem" in back) return refused(`A PreToolUse hook's rewrite of ${call.name} could not be used (${back.problem}): ${commandOf(c.rewrite.from)}`);
      input = back.input;
    }
    const own = this.opts.tools.some((t) => t.spec.name === call.name);
    const offered = own ? undefined : this.#offered.find((o) => o.spec.name === call.name);
    // The call's PermissionRequest decider, bound to the input that will run, before any question or -p refusal and before
    // the copies below, so they share its one record (release 8e plan, step 8; Codex round 1, point 1). Only where one of
    // its hooks matches the call, so a gate with none behaves as before.
    let gate = given;
    const named = toClaude({ name: call.name, input }, paths);
    if (hooks.has("PermissionRequest", named.tool_name)) gate = given.deciding(() => this.#permissionRequest(hooks, call, named, offered, round));
    // The question names the call that would run, by its name and input, as Ctrl+O does (choice 15). Release 12c plan,
    // step 11 (QD answer 1): on a hand-off, a call its own tool says it hands to Claude Code (Tool.handsOff; answers.md,
    // answer 32), the hook's own question is not put; the hand-off's one question carries its reason (withHook({ asks
    // })), or, where it could not be put, the hook's existing refusal is given. The call as the hook's question names it
    // goes with it, for the question the task's start puts if no hand-off's question did (hookAskFirst).
    const summary = `${call.name} ${JSON.stringify(input)}`;
    const handsOff = this.opts.tools.find((t) => t.spec.name === call.name)?.handsOff?.(input) === true;
    if (c.decision === "ask" && handsOff) {
      const cannot = await gate.handOffHookAsk(c.reason ?? "", signal);
      if (cannot !== undefined) return refused(cannot);
      gate = gate.withHook({ asks: c.reason ?? "", summary });
    } else if (c.decision === "ask") {
      // Where nobody can be asked, in never and -p, the refusal is a grey line too, as a deny's is (the user's choice,
      // 2026-11-09); an MCP call's, the request's own MCP tool, is asked in never (release 8c plan, choice 47), except
      // a box server's while the box's network is off (8c-2a plan, choice 7). The decider comes first where the question
      // would be put, -p included (release 8e plan, step 7).
      // In a writer's copy, the path the file or search tool would act on, resolved as the tool resolves it, so one
      // outside the copy is refused before the question (putHookAsk; release 12b plan, step 18, answer 12). A path the
      // workspace refuses (the data folder) throws its own words here, as the tool would.
      const field = gate.inCopy && own && Object.hasOwn(COPY_PATHS, call.name) ? COPY_PATHS[call.name]! : undefined;
      const given = field && input && typeof input === "object" ? (input as Record<string, unknown>)[field] : undefined;
      const where = field === undefined ? undefined : await this.opts.ctx.workspace.resolve(typeof given === "string" ? given : ".");
      const cannot = await gate.putHookAsk(summary, c.reason ?? "", offered !== undefined, offered?.boxNetwork === "off", signal, where);
      if (cannot !== undefined) return refused(cannot);
      gate = gate.withHook({ asked: true });
    } else if (c.decision === "allow") gate = gate.withHook({ allow: true });
    // What runs is what the record keeps, saved before it runs (choice 16; design, review finding 4); the reply in the
    // history stays as the model sent it.
    if (c.rewrite) {
      entry.input = input;
      this.#transcript?.write({ t: "rewritten", id: call.id, input });
      this.#saving();
      for (const h of c.rewrite.ignored) {
        say(`Two PreToolUse hooks rewrote ${call.name}'s input; the first in the settings file was used, and ${commandOf(h)} was ignored.`);
      }
    }
    return { input, gate };
  }

  // PermissionRequest just before a question about a call, or in -p where it would be refused (release 8e plan, step 8;
  // design, "The permission events"), sent the input that would run in Claude Code's names and an MCP tool's server,
  // matched on the tool's Claude Code name, under the reply's signal, so a stop kills it and cancels the call (the gate).
  // An allow is silent; a deny is said with W1, told to the gate for -p's exit code, and its interrupt ends the turn as a
  // hook's continue: false does (W2, said as the round ends). An allow carrying a rewrite gives the new input, so the call
  // starts again (step 9). A throw that is not a stop decides nothing, said as #permissionDenied says it.
  async #permissionRequest(
    hooks: Hooks,
    call: ToolCall,
    named: { tool_name: string; tool_input: unknown },
    offered: Offered | undefined,
    round: Round,
  ): Promise<Decision> {
    const say = (line: string) => this.opts.bus.emit("hook-note", line);
    let c: Combined;
    try {
      const fields = { ...named, ...(offered !== undefined && { mcp_server: offered.server }) };
      c = await hooks.fire("PermissionRequest", fields, { match: named.tool_name, signal: round.signal });
    } catch (err) {
      if (round.signal.aborted) throw err;
      const message = `PermissionRequest hook failed: ${errorText(err)}`;
      this.opts.bus.emit("error", {
        kind: "hook", attempted: "PermissionRequest hook", message, lead: this.#leading.id,
      });
      return undefined;
    }
    if (c.updatedPermissions) say("A PermissionRequest hook's updatedPermissions was ignored: Tachikoma has no permission rules.");
    if (c.decision === "deny") {
      const line = c.reason ? `A PermissionRequest hook refused ${call.name}: ${c.reason}` : `A PermissionRequest hook refused ${call.name}.`;
      say(line);
      this.opts.ctx.gate.hookRefused();
      if (c.interrupt) round.stop("PermissionRequest", c.reason ?? "");
      return { deny: c.reason || line };
    }
    if (c.decision !== "allow") return undefined;
    if (!c.rewrite) return { allow: true };
    // A rewrite is turned back into the tool's fields by 8b's rules, and the call starts again with it (#execute); one that
    // cannot be used refuses the call, said and told as at PreToolUse (W3), and a later hook's is ignored (W4) (release 8e
    // plan, step 9).
    const back = fromClaude(call.name, c.rewrite.input, this.#hookPaths(), workerOf(call.input));
    if ("problem" in back) {
      const line = `A PermissionRequest hook's rewrite of ${call.name} could not be used (${back.problem}): ${commandOf(c.rewrite.from)}`;
      say(line);
      this.opts.ctx.gate.hookRefused();
      return { deny: line };
    }
    for (const h of c.rewrite.ignored) {
      say(`Two PermissionRequest hooks rewrote ${call.name}'s input; the first in the settings file was used, and ${commandOf(h)} was ignored.`);
    }
    return { input: back.input };
  }

  // A call the user is shown a question for, saved once (Task 15).
  #asked(id: string): void {
    if (this.asked.has(id)) return;
    this.asked.add(id);
    this.#transcript?.write({ t: "asked", id });
    this.#saving();
  }

  // The note from long-term memory for the first typed message of a conversation, or after a shortening (8d plan, step
  // 24): once memory is on, as a message sent before that goes without it and the next one is searched (Q9), the
  // typed words are searched in the project's room and the lessons at once, each within the one time limit (the client
  // cuts them to MemPalace's 250 characters), and the closest hits inside the cut-off make one part, memory's, under
  // the heading, each in memory_search's form. Nothing when none is close, or both searches failed or passed the
  // limit; the other room's hits when one did (Q27). Undefined when a stop came first.
  async #recall(words: string, signal?: AbortSignal): Promise<Part[] | undefined> {
    const r = this.opts.recall;
    if (!r || this.opts.subagent || !this.#recallDue || !r.memory.on()) return [];
    const palace = r.memory.palace;
    if (!palace) return [];
    const found = await unlessStopped(palace.searchTwo(words, [r.room, LESSONS], NOTE_HITS, r.timeout), signal);
    if (signal?.aborted) return undefined;
    this.#recallDue = false;
    if (found?.is !== "found") return [];
    const close = found.hits.filter((h) => h.distance <= NOTE_CUT_OFF).slice(0, NOTE_MATCHES);
    if (!close.length) return [];
    return [{ type: "text", text: `${NOTE_HEADING}\n${close.map(matchText).join("\n\n")}`, from: "memory" }];
  }

  // The lessons close to a lead's failed call (8d plan, step 25): once memory is on, one search of the lessons, within
  // the time limit, by the call's query (lessonQuery.ts); its hits closest first, those inside the cut-off, up to the
  // count. None for a subagent or a memory tool, when the search fails or passes the limit, or at a stop.
  async #lessons(tool: string, input: unknown, error: string, signal: AbortSignal): Promise<Hit[]> {
    if (MEMORY_TOOLS.has(tool)) return [];
    return (await this.#lessonsBy(lessonQuery(tool, input, error), signal)).slice(0, LESSONS_KEPT);
  }

  // One search of the lessons by `query`, as #lessons makes it, for LESSON_HITS hits: every hit inside the cut-off,
  // closest first, the caller keeping LESSONS_KEPT; also the draft of a skill's, by its subject (release 10 plan, step
  // 23; Q12 (a)).
  async #lessonsBy(query: string, signal: AbortSignal): Promise<Hit[]> {
    const l = this.opts.lessons;
    if (!l || this.opts.subagent || !l.memory.on()) return [];
    const palace = l.memory.palace;
    if (!palace) return [];
    const found = await unlessStopped(palace.search(query, { room: LESSONS }, LESSON_HITS, l.timeout), signal);
    if (found?.is !== "found") return [];
    return found.hits.filter((h) => h.distance <= LESSON_CUT_OFF).sort((a, b) => a.distance - b.distance);
  }

  #waiting(): Part[] {
    return (this.opts.inbox?.() ?? []).map((text) => ({ type: "text", text, from: "tasks" }));
  }

  // The notes due for the next user message, at its end (decision 6): none without a setup or a conversation that says
  // what was told (system prompt plan, Task 7).
  #notes(): Part[] {
    const s = this.opts.setup;
    if (!s || !this.#told) return [];
    // A setup that cannot be read (a `now` that throws; setupOf no longer does on a file-system error, PR #23's review)
    // sends no notes rather than breaking the message: the results message's parts are already taken by then. The notes
    // stay due for the next message, as only #push changes what was told (Task 7's code review).
    try {
      return dueNotes(this.#told, s.now(), s.today(), { root: s.root, platform: s.platform });
    } catch {
      return [];
    }
  }

  // The model's limits for a message the turn builds for its next request (release 12a plan, step 25; A19): the turn's
  // first, a message of tool results, or a keep-going one: #limitsNow's part, to go last in the message. In a window,
  // when the model the turn's next request goes to is Claude Sonnet 5.5, only the turn's first message gets it, as the
  // claude-api guide advises. A rescue's fallback is sent the history its own model would have (#forRescue).
  #limits(kind: "first" | "results" | "going"): Part[] {
    if (kind !== "first" && this.opts.interactive && SONNET_5_5.includes(this.#leading.id)) return [];
    return this.#limitsNow();
  }

  // One part, W55 and W56 with the controller's figures now; none with no controller or no limit set, and none when a
  // limit already blocks, as the next request is then refused and the turn ends with the message unread (A19;
  // answers.md item 46).
  #limitsNow(): Part[] {
    const budget = this.opts.budget;
    const now = budget?.snapshot();
    const text = budget && now && now.blocked === undefined && limitsText(now, budget.counts);
    return text ? [{ type: "text", text, from: "limits" }] : [];
  }

  // The history a refusal's rescue sends its fallback in a window, decided as it is sent, by the model it goes to, as
  // `lead`'s messages were built for `lead`; a copy, the conversation and its transcript keeping every part as it is.
  // To Claude Sonnet 5.5: tool results and keep-going messages hold none of the model's limits, as that model's own
  // would not; the messages that start a turn, and a shortening's, keep theirs (the review of ea0ee82; answers.md
  // items 66 and 67). From a Sonnet 5.5 lead to another model: the newest message, when it holds none, ends with
  // #limitsNow's part, as that model's would (item 68). None, the history as it is, otherwise or under -p.
  #forRescue(lead: Provider, rescue: Provider): History | undefined {
    if (!this.opts.interactive) return undefined;
    const limits = (p: Part) => p.type === "text" && p.from === "limits";
    const under = (m: Message) => this.#under.get(m);
    if (SONNET_5_5.includes(rescue.id)) {
      const going = (p: Part | undefined) => p?.type === "text" && p.from === "hooks" && p.text.startsWith(`${FEEDBACK}\n`);
      const after = (m: Message) => m.parts.some((p) => p.type === "tool_result") || going(m.parts[0]);
      const messages = this.messages.map((m) => (after(m) && m.parts.some(limits) ? { ...m, parts: m.parts.filter((p) => !limits(p)) } : m));
      return { messages, under };
    }
    const last = this.messages.at(-1);
    if (!SONNET_5_5.includes(lead.id) || !last || last.parts.some(limits)) return undefined;
    const part = this.#limitsNow();
    return part.length ? { messages: [...this.messages.slice(0, -1), { ...last, parts: [...last.parts, ...part] }], under } : undefined;
  }

  // The line is written before the event, so every message is on disk before anything else sees it (release 8a plan,
  // choice 4). A failed write stops saving and never the turn (transcript.ts).
  // `tell`: false when the caller tells of it once the parts joined to it are in (the PostToolBatch round). `prompt`: a
  // typed prompt's number and place mark, for its line, written before the message, so a line torn after its start still
  // shows its number to a resume (release 9 plan, step 3; the review's fix 3).
  #push(message: Message, tell = true, prompt?: { n: number; copies?: string }): void {
    for (const p of message.parts) if (p.type === "image") this.#lastPicture = Math.max(this.#lastPicture, p.id);
    this.messages.push(message);
    if (this.#told) this.#told = toldAfter(this.#told, message.parts);
    this.#transcript?.write({ t: "message", ...prompt, message });
    if (tell) this.opts.bus.emit("message", message);
    this.#saving();
  }

  // Parts the message last pushed takes after its line was written (the PostToolBatch round): added to it, and saved in a
  // joined line, which a resume adds back to that message (transcript.ts; Codex review 3 of 8e, point 1).
  #join(message: Message, parts: Part[]): void {
    for (const p of parts) if (p.type === "image") this.#lastPicture = Math.max(this.#lastPicture, p.id);
    message.parts.push(...parts);
    if (this.#told) this.#told = toldAfter(this.#told, parts);
    this.#transcript?.write({ t: "joined", message: { role: message.role, parts } });
    this.#saving();
  }

  // Says once that saving stopped, in the approved line, so the screen, `-p` and the error log have it. Checked after the
  // session's own writes and at a load, which also catches a failed write the session did not make: Tasks' subagent line,
  // launch's start line or mend (release 8a plan, Task 5). A subagent's own file failing leaves the lead saving, so it has
  // its own line (user, 2026-11-06: "Its own line").
  #saving(): void {
    const t = this.#transcript;
    if (!t?.failed || this.#saidFailed) return;
    this.#saidFailed = true;
    const message = this.opts.subagent
      ? `Saving subagent ${this.id} stopped: ${t.file} could not be written (${t.failed}). ` +
        "A resumed session will report its answer as lost, and its conversation will end with an error if it grows too long for the model."
      : `Saving this session stopped: ${t.file} could not be written (${t.failed}). ` +
        "It cannot be resumed, and a conversation too long for the model will end with an error.";
    this.opts.bus.emit("error", { kind: "saving", attempted: t.file, message, lead: this.#leading.id });
  }
}

// Why a copy out did nothing, for the "could not be kept" line (release 9 plan, step 12), in section 3's words for a
// file skipped: a link on the way or at the file, something not a plain file, or the file at the path no longer the
// one looked at, the three a copy out with nothing expected gives (exec/local.ts, copyOut).
const skipped = (s: Skipped): string =>
  s.why === "link" ? REWIND_WORDS.reasons.link : s.why === "other" ? REWIND_WORDS.reasons.notPlain : REWIND_WORDS.reasons.elsewhere;

// Claude Sonnet 5.5, directly and through OpenRouter: on it, in a window, the model is told its limits at a turn's start
// only, never after tool results (#limits, #forRescue; the release 12a checks file's section 4; answers.md items 22 and
// 23).
const SONNET_5_5 = ["anthropic:claude-sonnet-5-5", "openrouter:anthropic/claude-sonnet-5.5"];

// The approved line for a shortening that failed (release 8a plan, "Lines this plan adds"); /compact's stop says it too.
export const cannot = (reason: string) => `The conversation could not be shortened (${reason}); it is unchanged.`;

// A budget's refusal given back as the value, anything else thrown on (release 12a plan, step 14).
function refused(err: unknown): BudgetRefusal {
  if (err instanceof BudgetRefusal) return err;
  throw err;
}

function result(call: ToolCall, output: string, isError: boolean): ToolResult {
  return { type: "tool_result", callId: call.id, output, isError };
}

// A failed call's result with its lessons after the error, under the label, each in memory_search's form (8d plan,
// step 25; Q23): whole, closest first, each only if the whole, with it, stays within the cap. The error is as it was,
// a cut one included; with no lesson that fits, the result is as it was, byte for byte. Each lesson attached is kept
// on the call's place too, as its own text, for the offer of a skill (release 10 plan, step 22b).
function withLessons([res, outcome]: [ToolResult, ToolOutcome], lessons: Hit[], called: Called):
  [ToolResult, ToolOutcome] {
  const text = (hits: Hit[]) => `${res.output}\n\n${LESSON_LABEL}\n${hits.map(matchText).join("\n\n")}`;
  const kept: Hit[] = [];
  for (const h of lessons) if (text([...kept, h]).length <= MAX_TOOL_OUTPUT) kept.push(h);
  if (kept.length) called.lessons = kept.map(matchText);
  return kept.length ? [{ ...res, output: text(kept) }, outcome] : [res, outcome];
}
