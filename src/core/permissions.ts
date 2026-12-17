import os from "node:os";
import type { Verdict } from "../safety/judge.js";
import { type Context, type Danger, dangers, NO_RULES, shown as named, type UserRules } from "../safety/rules.js";
import { type Shell, shellOf } from "../safety/split.js";
import type { Manifest } from "../sandbox/snapshot.js";
import type { Bus } from "./bus.js";
import { outsideCopy } from "./writerText.js";

// ask:     ask before every write and shell command, and before anything outside the project
// project: ask before shell commands and anything outside the project
// auto:    reads and edits in the project run, the judge decides the rest, and dangerous commands ask the user (release 7
//          design, "Auto mode"; release 7 plan, Task 10)
// never:   never ask; only with --sandbox copy, so nothing reaches the folder before the user has reviewed it
//          (release 7 design, "Launching"); but an MCP call asks, as its server is outside the box or the box's network
//          is on (release 8c plan, choice 32), except a box server's while the box's network is off, which runs (8c-2a
//          plan, Task 7)
export type Mode = "ask" | "project" | "auto" | "never";
export const MODES: Mode[] = ["ask", "project", "auto", "never"];
// The modes a mistake's words offer: all four, now that copy mode, which `never` needs, is built (release 7 plan, Task 21).
export const OFFERED: Mode[] = ["ask", "project", "auto", "never"];

export interface Action {
  kind: "read" | "write" | "shell" | "mcp";
  outside: boolean;
  summary: string;
  detail?: string; // what a write puts in the file, shown above the question; not escaped here
  command?: string; // a shell command's text, which the gate gives the dangerous-command check (release 7 plan, Task 8)
  // The shell the command runs in, when it is not the one the gate reads commands in: a skill's bash line on Windows
  // (release 10 plan, step 10; Q2).
  shell?: Shell;
  // A write's protected part (safety/protected.ts), or "a file with another name" for a hard link (choice 61), and its
  // path as the question names it, for the refusal in `never` (Task 8).
  protectedPart?: string;
  path?: string;
  // An MCP tool's description, cut at 4,096 as the judge is shown it (release 8c plan, choice 15).
  description?: string;
  // An MCP tool's own description, as the server sent it; its first line is the question's grey note, on one screen row
  // (choices 14 and 47).
  note?: string;
  // An MCP call to a server in the box while the box's network is off, which runs unasked in never (8c-2a plan,
  // Task 7).
  boxed?: boolean;
  // One no hook may approve, a hand-off to Claude Code (release 12c plan, step 11; QA answer 1): the mode decides it
  // whatever a PreToolUse hook or a PermissionRequest decider allowed (#required).
  noHookApproval?: boolean;
}

// The git settings' paths the protected paths add, read once at launch (release 7 plan, Task 8; choices 57 and 59):
// `hooks` the hooks folders and git folders, `files` the settings files (safety/protected.ts, protectedPart). `ignoresCase`:
// the project's folder ignores letter case, read at launch too (cli.tsx), so protected paths ignore it on any system.
export interface Protection {
  hooks: string[];
  files: string[];
  ignoresCase?: boolean;
}

// In auto, true is what its fast path does not pass, a read or a write outside the project and a shell command, which the
// judge decides (release 7 plan, Task 10); a protected write and a danger the gate checks itself.
export function needsApproval(mode: Mode, action: Action): boolean {
  // An MCP call by its kind, never by `outside`: the user is asked in every mode, never included, as the server is outside
  // the box or the box's network is on, and in auto the judge decides (release 8c plan, choice 32; design, "Approval");
  // except in never a boxed one, a box server's with the box's network off, runs, as nothing it does leaves the box
  // (8c-2a plan, Task 7).
  if (action.kind === "mcp") return !(mode === "never" && action.boxed);
  if (mode === "never") return false;
  if (action.outside) return true;
  if (mode === "ask") return action.kind !== "read";
  return action.kind === "shell";
}

// Symbols, not \n-style escapes: a typed backslash-n must not look like a real line break, or two
// commands could pass for one.
const NAMED: Record<string, string> = { "\n": "⏎", "\r": "␍", "\t": "⇥" };

// Shows control characters as escapes, so the approval prompt shows what will run: escape codes can
// hide or recolour text, \r and many \n can push part of a command out of sight, and bidi overrides
// can reorder it, as can invisible direction marks. `tabs` keeps tabs as they are, for prose in the
// scrollback.
export function visible(text: string, opts: { tabs?: boolean } = {}): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, (c) =>
    opts.tabs && c === "\t" ? c : (NAMED[c] ?? `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`),
  );
}

// Thrown when the user says no. The model is told; it is not logged as an error. `judged`: set only on auto mode's judge's
// refusal, its no as the judge gave it, which says which of three it was and holds the reason unescaped, apart from the
// sentence the model reads (release 8e plan, step 5). Kept in a private field, so a refusal still compares as before by
// its words alone.
export class Declined extends Error {
  readonly #judged: Extract<Verdict, { allow: false }> | undefined;
  constructor(message?: string, judged?: Extract<Verdict, { allow: false }>) {
    super(message);
    this.#judged = judged;
  }
  get judged(): Extract<Verdict, { allow: false }> | undefined {
    return this.#judged;
  }
}

// A PreToolUse hook's ask refused at a task's start where nobody could answer it (hookAskFirst; release 12c plan, step
// 11; answers.md, answer 33): a refusal as any, which the session also says as a grey line, as its other hook refusals.
export class HookRefusal extends Declined {}

// Thrown for a yes given after the turn was stopped, or a stop while the judge decides, so the session tells the model
// the call was not run, not stopped while it ran (release 8b plan, Task 7's re-check).
export class StoppedFirst extends Error {
  constructor() {
    super("The turn was stopped before the call ran.");
  }
}

// Raised when the call's PermissionRequest decider gives it a new input (release 8e plan, step 7; Codex round 3, point 1):
// the call starts again from the beginning with it (step 9). Neither a no nor a yes after a stop, and not a failure: the
// gate asks nothing and runs nothing after it, from its own question inside the tool and from a PreToolUse hook's ask
// before it alike. It carries the new input and nothing else.
export class StartAgain extends Error {
  constructor(readonly input: unknown) {
    super();
  }
}

// A hand-off's PreToolUse hook's ask, its question not yet put (PermissionGate's #hook; release 12c plan, step 11).
interface HookAsk {
  asks: string;
  summary: string;
  put: boolean;
}

// The PermissionRequest decider of one call (release 8e plan, step 7; design, "The permission events"), which its maker
// (the session, step 8) binds to the call and the input that would run, so the gate hands it nothing: no decision, an
// allow, a deny with the words the model is told, or a new input.
export type Decision = { allow: true } | { deny: string } | { input: unknown } | undefined;
export type Decider = () => Promise<Decision>;
// The call's one record of it, shared by every copy of the call's gate: its decider, and its answer once asked (Q5).
interface Request {
  decide?: Decider;
  answer?: Promise<Decision>;
}

// Who asks a question, when it is not the lead's turn: a subagent's name, its stop signal, and how to
// stop it (release 4 design, "One line of questions, each with its owner").
export interface Owner {
  name: string;
  signal: AbortSignal;
  stop: () => void;
  id?: string; // the subagent's, t1 and so on, so a question can be tied to it (release 12a plan, step 16)
}

// `plain`: the summary is a question of its own, not an action to allow, such as the session's "Send again without the
// pictures" (release 6 plan, Task 18), so it is asked without "Allow" before it. `warnings`: the red lines above it, one
// per danger the dangerous-command check found, escaped (release 7 plan, Task 8). `note`: a grey line said with it, auto
// mode's pause (Task 10). `oneRow`: the note is cut to one screen row in every view, as an MCP call's description is
// (release 8c plan, choice 47); another wraps outside full screen, as before. `tool`: a question about a tool call, its
// tool's name as hooks see it, Claude Code's (Bash), for the window's Notification (release 8e plan, step 17; Q17).
// `uncalled`: a question that belongs to no tool call, a skill's command line's (fresh), which the window ties to no
// call's row (Codex's fourth final review, the user's choice). `changes`: a merge question's copy, which the window's
// changes key shows read-only (release 12b plan, step 20; MergeChanges).
export type Ask = (
  summary: string, detail?: string, owner?: Owner, plain?: boolean, warnings?: string[], note?: string,
  oneRow?: boolean, tool?: string, uncalled?: boolean, changes?: MergeChanges,
) => Promise<boolean>;

// What a merge question carries for its changes key (release 12b plan, step 20; answers.md, answers 49 to 51): the
// writer's copy as the review screen reads one (its session, its folder, its manifest) and the lead's protection, which
// marks a protected file there. The screen shows it and applies nothing.
export interface MergeChanges {
  session: string;
  folder: string;
  manifest: Manifest;
  protection: Protection;
}

// Auto mode's judge, which cli.tsx gives the gate (release 7 plan, Task 10; safety/judge.ts, judgeOf). `own` is what a
// subagent's gate adds: its own session's calls, which follow the lead's, and its bus, so the judge's spend and errors
// are the subagent's.
export interface Own {
  calls: () => { name: string; input: unknown }[];
  bus: Bus;
}
export type Judge = (action: Action, signal: AbortSignal, own?: Own) => Promise<Verdict>;

// After this many of the judge's refusals in a row, or in the session, auto mode pauses: the next action that would go
// to the judge asks the user (release 7 plan, Task 10 and choice 8). Both are Claude Code's, from its docs (release 7
// design, Sources); they have not been measured for Tachikoma.
const IN_A_ROW = 3;
const IN_A_SESSION = 20;

// The refusals in `never`, and headless for a danger (release 7 plan, Task 8). Each holds the model's text, escaped.
const dangerRefusal = (found: Danger[]) => `Not allowed: this command matches the dangerous-command check (${found.map((d) => visible(named(d))).join("; ")}).`;
const protectedRefusal = (where: string, part: string) =>
  `Not allowed: ${visible(where)} is a protected path (${visible(part)}), which other programs run or read as settings.`;
const outsideRefusal = (summary: string) => `Not allowed in never mode: ${visible(summary)}, which is outside the project.`;
// A PreToolUse hook's ask where nobody can answer it (release 8b plan, "Lines this plan adds"), and its question's note.
const hookReason = (reason: string) => (reason ? ` (${visible(reason)})` : "");
const hookNeverRefusal = (reason: string) => `Not allowed in never mode: a PreToolUse hook asked for this call to be approved${hookReason(reason)}.`;
const hookHeadlessRefusal = (reason: string) => `Not allowed: a PreToolUse hook asked for this call to be approved${hookReason(reason)}, and -p cannot ask.`;
const hookNote = (reason: string) => (reason ? `A hook asks: ${visible(reason)}` : "A hook asks.");
// Auto mode's pause, the grey row of a question asked under it (Task 10), the gate's own and a merge's (release 12b plan,
// step 19).
const pauseNote = (count: number) => `Auto mode paused after ${count} refusals; approving this resumes it.`;
// An MCP call's grey note: its tool's description cut to its first line, escaped; none for a tool with none (release 8c
// plan, choice 14).
const descriptionNote = (description = "") => {
  const first = description.trim().split(/\r\n|\r|\n/, 1)[0]!.trim();
  return first ? visible(first) : undefined;
};

// `root`: the project's, for the dangerous-command check; `headless`: -p mode, where a danger is refused (Task 8);
// `judge`: auto mode's (Task 10), which cli.tsx always gives. `home` and `shell` are the box's in the sandbox, its
// HOME=/tmp and bash (choices 3 and 77; Task 16), and the host's otherwise. `hookRefused`: told of each call a PreToolUse
// hook refused, so -p's exit code counts it as it counts a refusal its ask reports (release 8b plan, Task 6; the user's
// choice, 2026-11-09).
export interface GateOptions {
  root?: string;
  home?: string;
  shell?: Shell;
  headless?: boolean;
  judge?: Judge;
  hookRefused?: () => void;
}

export class PermissionGate {
  #mode: Mode;
  #rules: UserRules = NO_RULES;
  #protection: Protection = { hooks: [], files: [] };
  #parent?: PermissionGate;
  #own?: Own;
  // Auto mode's counts (release 7 plan, Task 10): the lead's gate's, for the session and its subagents' gates. The judge's
  // refusals in a row and in all; while auto mode is paused, the pause, holding the number its line names, made by the
  // refusal that starts it and kept, its count raised, by any that comes during it, so only a question asked under the
  // pause in force can lift it; and the version of the mode and the rules, which every set of either raises, for the
  // recheck.
  #inRow = 0;
  #refused = 0;
  #pause: { count: number } | null = null;
  #version = 0;
  // Set on a gate made for one call a PreToolUse hook allowed, or whose question the user said yes to (withHook); or
  // whose PreToolUse hook asked, its question not put, on a hand-off (`asks`, the hook's reason; release 12c plan, step
  // 11; QD answer 1), with the call as the hook's question names it (`summary`) and whether a question for it has been
  // put (`put`), shared by the call's copies (answers.md, answer 32; hookAskFirst).
  #hook: { allow: true } | { asked: true } | HookAsk | undefined;
  // Set on a gate for one call given its PermissionRequest decider (deciding), and passed on to the call's copies
  // (noting, withHook), so the decider is asked once for the call (release 8e plan, step 7; Q5).
  #request: Request | undefined;
  // A subagent's gate's owner (for), which an MCP call passes on, so a form its server asks for meanwhile is headed with
  // the subagent's id (release 8c plan, choice 29).
  #owner: Owner | undefined;
  // A skill's command line's gate (fresh): its questions belong to no tool call (Ask, `uncalled`).
  #uncalled = false;
  // A gate in a writer's copy (for; release 12b plan, step 4): "writes" on a writer's own, where a write in the copy
  // passes unasked and unjudged, "reads" on a reader's a writer started; on both a read or write outside the copy is
  // refused with W64. Passed on to the gate's copies (withHook, fresh, noting, admitting, deciding).
  #copy: "writes" | "reads" | undefined;
  // Set on a gate for one call (admitting), and passed on to the call's copies (noting, withHook, deciding): the budget
  // controller's admission of the call, asked again at the moment a permission is granted, since a question can stay open
  // while the limits change; it throws the budget's refusal (release 12a plan, step 15).
  #admit: (() => void) | undefined;
  // The ask before any one call's wrapper (noting): the session's own, or a subagent's (for), which a skill's command
  // lines are asked with (fresh; step 10's review).
  #base: Ask;
  // Where the check reads a command (release 7 plan, Task 8): the project's root (cli.tsx gives its own, the folder it
  // started in), the home folder, and the shell the executor really runs, PowerShell on Windows and /bin/sh elsewhere
  // (exec/local.ts, shellFor; split.ts, shellOf); in live link the box's /work, /tmp and bash (GateOptions, Task 16).
  // Whether a file exists is the check's own default, on the host.
  readonly #context: Context;

  constructor(
    mode: Mode,
    private readonly ask: Ask,
    private readonly refusal = "The user declined", // what the model is told; in -p mode nobody was asked
    private readonly options: GateOptions = {},
  ) {
    this.#mode = mode;
    this.#base = ask;
    this.#context = { root: options.root ?? process.cwd(), home: options.home ?? os.homedir(), shell: options.shell ?? shellOf("host") };
  }

  // Read at each check: Shift+Tab changes it during a session. A subagent's gate reads the lead's.
  get mode(): Mode {
    return this.#parent?.mode ?? this.#mode;
  }
  set mode(mode: Mode) {
    this.#mode = mode;
    this.#version++; // a mode that leaves auto and comes back still throws away an answer that was out (Task 10)
  }
  // The user's own dangerous-command rules in force (release 7 plan, Task 4), as the launch read them and as a live edit
  // that tightens them changes them. A subagent's gate reads the lead's.
  get rules(): UserRules {
    return this.#parent?.rules ?? this.#rules;
  }
  set rules(rules: UserRules) {
    this.#rules = rules;
    this.#version++;
  }
  // The git settings' paths, read at launch and kept for the session; the file tools read them here (Task 8). A
  // subagent's gate reads the lead's.
  get protection(): Protection {
    return this.#parent?.protection ?? this.#protection;
  }
  set protection(protection: Protection) {
    this.#protection = protection;
  }
  // The version of the top gate's mode and rules, which every set of either raises, read from outside for a merge's
  // check under its lock (release 12b plan, step 4). A subagent's gate, nested or not, reads the lead's.
  get version(): number {
    return (this.#parent ?? this).#version;
  }

  // A subagent's gate: the lead's mode, rules, protection and auto mode's counts, questions that name the subagent, and
  // what it adds for the judge (Own). Release 12b plan, step 4: one made from a subagent's gate, a writer's own
  // subagent's, has the lead's gate as its top too, so the counts, the pause and the version are the lead's at every
  // level; its questions name it, not the subagent it was made from, as an owner a question already carries is kept on
  // the way up to the window's asker; and the judge is handed the calls of the gate it was made from, then its own.
  // `writes`: a writer's gate (#copy); a gate made from a writer's without it is a reader's in the writer's copy.
  for(owner: Owner, own?: Own, writes?: boolean): PermissionGate {
    const ask: Ask = (summary, detail, given, plain, warnings, note, oneRow, tool, uncalled, changes) =>
      this.ask(summary, detail, given ?? owner, plain, warnings, note, oneRow, tool, uncalled, changes);
    const gate = new PermissionGate(this.#mode, ask, this.refusal, this.options);
    gate.#parent = this.#parent ?? this;
    gate.#owner = owner;
    const above = this.#own;
    // Without calls of its own, the parent's still reach the judge, with the parent's bus (step 4's review).
    if (own) gate.#own = above ? { calls: () => [...above.calls(), ...own.calls()], bus: own.bus } : own;
    else if (above) gate.#own = above;
    gate.#copy = writes ? "writes" : this.#copy && "reads";
    return gate;
  }

  get owner(): Owner | undefined {
    return this.#owner;
  }

  // Whether this is a gate in a writer's copy (#copy), a writer's or a reader's it started, for a PreToolUse hook's ask
  // (putHookAsk's `where`; release 12b plan, step 18).
  get inCopy(): boolean {
    return this.#copy !== undefined;
  }

  // A gate for one call a PreToolUse hook allowed, or whose question the user said yes to (release 8b plan, Task 6 and
  // choice 15): the mode's question and the judge are skipped, except for a write outside the project (require); the rest
  // is this gate's, its questions, mode, rules, protection and auto mode's counts. The two are alike here: a yes to the
  // hook's question was about the call, so it stands in for the mode's question, as an allow does, and for nothing else.
  // Neither skips anything for an action no hook may approve. `asks`: a hand-off's PreToolUse hook asked
  // (handOffHookAsk), and its action's one question goes to the user with the hook's reason (#required), or, if none
  // was put by the task's start, the hook's own question about `summary` (hookAskFirst).
  withHook(h: { allow: true } | { asked: true } | { asks: string; summary: string }): PermissionGate {
    const gate = new PermissionGate(this.#mode, this.ask, this.refusal, this.options);
    gate.#parent = this.#parent ?? this;
    if (this.#own) gate.#own = this.#own;
    gate.#owner = this.#owner;
    gate.#copy = this.#copy;
    gate.#hook = "asks" in h ? { ...h, put: false } : h;
    gate.#request = this.#request;
    gate.#base = this.#base;
    gate.#admit = this.#admit;
    return gate;
  }

  // A gate for one of a skill's command lines (release 10 plan, step 10):
  // this gate's mode, rules, protection, owner and
  // auto mode's counts, and the session's or subagent's own questions, without a PreToolUse hook's allow, a call's
  // PermissionRequest decider or a call's wrapper of its questions (noting),
  // so the line is asked about as a command the
  // model runs is, whatever the skill's own call was allowed by,
  // and its question neither marks that call asked nor names
  // its tool (step 10's review).
  fresh(): PermissionGate {
    const gate = new PermissionGate(this.#mode, this.#base, this.refusal, this.options);
    gate.#parent = this.#parent ?? this;
    if (this.#own) gate.#own = this.#own;
    gate.#owner = this.#owner;
    gate.#copy = this.#copy;
    gate.#uncalled = true;
    return gate;
  }

  // A gate for one call, which tells `asked` as it puts the user a question for it, its own or a PreToolUse hook's, and
  // otherwise this gate (release 8c plan, Task 15). Not in -p, where the ask only reports a refusal and nobody is asked.
  // Each of its questions carries `tool`, the call's tool's name as hooks see it (Ask; release 8e plan, step 17).
  noting(asked: () => void, tool?: string): PermissionGate {
    const ask: Ask = (summary, detail, owner, plain, warnings, note, oneRow, _tool, uncalled, changes) => {
      if (!this.options.headless) asked();
      return this.ask(summary, detail, owner, plain, warnings, note, oneRow, tool, uncalled, changes);
    };
    const gate = new PermissionGate(this.#mode, ask, this.refusal, this.options);
    gate.#parent = this.#parent ?? this;
    if (this.#own) gate.#own = this.#own;
    gate.#owner = this.#owner;
    gate.#copy = this.#copy;
    gate.#hook = this.#hook;
    gate.#request = this.#request;
    gate.#base = this.#base;
    gate.#admit = this.#admit;
    return gate;
  }

  // A gate for one call that asks `admit`, the budget controller's admission of it, again each time a permission for it
  // is granted (release 12a plan, step 15); otherwise this gate.
  admitting(admit: () => void): PermissionGate {
    const gate = new PermissionGate(this.#mode, this.ask, this.refusal, this.options);
    gate.#parent = this.#parent ?? this;
    if (this.#own) gate.#own = this.#own;
    gate.#owner = this.#owner;
    gate.#copy = this.#copy;
    gate.#hook = this.#hook;
    gate.#request = this.#request;
    gate.#base = this.#base;
    gate.#admit = admit;
    return gate;
  }

  // A gate for one call with its PermissionRequest decider (release 8e plan, step 7), asked just before the first
  // question about the call, or in -p before the refusal its ask reports (Q4); on a gate that already has the call's
  // record, that record pointed to `decide`, so one already asked is not asked again. Null: a call that starts again
  // (step 9), with a record of its own, asked, with no decision, so no decider given it later is asked, and neither the
  // old call's answer nor its copies carry over.
  deciding(decide: Decider | null): PermissionGate {
    const gate = new PermissionGate(this.#mode, this.ask, this.refusal, this.options);
    gate.#parent = this.#parent ?? this;
    if (this.#own) gate.#own = this.#own;
    gate.#owner = this.#owner;
    gate.#copy = this.#copy;
    gate.#hook = this.#hook;
    gate.#base = this.#base;
    gate.#admit = this.#admit;
    if (decide === null) gate.#request = { answer: Promise.resolve(undefined) };
    else {
      gate.#request = this.#request ?? {};
      gate.#request.decide = decide;
    }
    return gate;
  }

  // The call's PermissionRequest decider, asked once for the call (Q5): every copy of the call's gate shares its answer,
  // so an allow covers each later question, and no decision leaves them to the user, or in -p to its refusal. True: an
  // allow, and the question is skipped. A deny refuses with its words; a new input starts the call again (StartAgain). A
  // stop while it runs cancels the call, whatever it answered, a deny aside, and puts no question: Esc kills the hook
  // and cancels the call (design), as a yes after a stop runs nothing.
  async #decided(signal?: AbortSignal): Promise<boolean> {
    const request = this.#request;
    if (!request) return false;
    request.answer ??= request.decide ? request.decide() : Promise.resolve(undefined);
    const decision = await request.answer.catch((err: unknown) => {
      throw signal?.aborted ? new StoppedFirst() : err;
    });
    if (decision === undefined) {
      if (signal?.aborted) throw new StoppedFirst();
      return false;
    }
    if ("deny" in decision) throw new Declined(decision.deny);
    if (signal?.aborted) throw new StoppedFirst();
    if ("input" in decision) throw new StartAgain(decision.input);
    return true;
  }

  // Where a PreToolUse hook's ask cannot be put, in never and headless, where nobody can answer it, the words of the
  // call's refusal (release 8b plan, choice 15; design, "Tool hooks"), which the session says and tells the model; else
  // undefined, and the question is put (hookAsks). `mcp`: the call is an MCP tool's, whose hook's ask is put in never too,
  // as the gate asks about such a call there (release 8c plan, choice 47); `boxed`, it is a box server's with the box's
  // network off, which the gate does not ask about in never, so its hook's ask is refused there (8c-2a plan, choice 7).
  hookCannotAsk(reason: string, mcp = false, boxed = false): string | undefined {
    if (this.#hookNever(mcp, boxed)) return hookNeverRefusal(reason);
    if (this.options.headless) return hookHeadlessRefusal(reason);
    return undefined;
  }

  // Never mode's refusal of a PreToolUse hook's ask (hookCannotAsk), which comes before the PermissionRequest decider.
  #hookNever(mcp: boolean, boxed: boolean): boolean {
    return this.mode === "never" && (!mcp || boxed);
  }

  // A PreToolUse hook's ask with the call's PermissionRequest decider (release 8e plan, step 7; Codex round 1, point 1;
  // round 2, point 2): never mode's refusal first, its decider unasked; then the decider, wherever the question would be
  // put, -p included, before its refusal (Q4); then as hookCannotAsk and hookAsks. The refusal's words where the call
  // cannot be put to the user, which the session says; undefined when it may run, by the decider's allow or the user's
  // yes, and runs with withHook({ asked: true }). A no or the decider's deny throws Declined, its new input StartAgain.
  // Release 12b plan, step 18 (answers.md items 12 and 13, "Refuse first"): on a gate in a writer's copy, `where`, a file
  // or search tool's path as the session resolved it, outside the copy is refused first, with W64 in every mode, as the
  // tool's own check would refuse it (#required), before never mode's refusal, the decider and the question.
  async putHookAsk(
    summary: string,
    reason: string,
    mcp = false,
    boxed = false,
    signal?: AbortSignal,
    where?: { outside: boolean; shown: string },
  ): Promise<string | undefined> {
    if (this.#copy && where?.outside) throw new Declined(outsideCopy(visible(where.shown)));
    if (this.#hookNever(mcp, boxed)) return hookNeverRefusal(reason);
    // A change of the mode or the rules while the decider ran has the ask put again under what is in force now, its
    // answer kept for the call, as require() does (Codex review 2 of 8e, point 1).
    const top = this.#parent ?? this;
    const version = top.#version;
    const allowed = await this.#decided(signal);
    if (top.#version !== version) return this.putHookAsk(summary, reason, mcp, boxed, signal, where);
    if (!allowed) {
      const cannot = this.hookCannotAsk(reason, mcp, boxed);
      if (cannot !== undefined) return cannot;
      await this.hookAsks(summary, reason);
    }
    this.#admit?.(); // granted: the budget is asked again (release 12a plan, step 15)
    return undefined;
  }

  // A PreToolUse hook's ask on a hand-off (release 12c plan, step 11; QD answer 1), whose own question is not put. Where
  // it could not be put, the hook's existing refusal, in the order putHookAsk gives it: never mode's first, the decider
  // unasked; in -p after the decider, whose allow counts for nothing here, its deny and new input thrown as ever.
  // Elsewhere undefined, and the call runs with withHook({ asks }), so its action's one question carries the reason.
  async handOffHookAsk(reason: string, signal?: AbortSignal): Promise<string | undefined> {
    if (this.#hookNever(false, false)) return hookNeverRefusal(reason);
    if (!this.options.headless) return undefined;
    await this.#decided(signal);
    return hookHeadlessRefusal(reason);
  }

  // Fail closed (release 12c plan, step 11; answers.md, answer 32), called just before a task starts: a hand-off's
  // PreToolUse hook's ask that no question has put yet, as no action no hook may approve came, is put now as the hook's
  // own question about the call, by putHookAsk's path and words; its refusal, where nobody can answer, is thrown as a
  // HookRefusal, which the session says, and counted as a hook's refusal. Once only; nothing on a gate with no such ask.
  // With no such ask it gives nothing to wait for, so the caller starts its task in the same tick (answers.md, answer
  // 43: a background task's failure at once reaches the lead's next request); with one, the question's promise.
  hookAskFirst(signal?: AbortSignal): Promise<void> | undefined {
    const h = this.#hook;
    if (!h || !("asks" in h) || h.put) return undefined;
    return this.#hookAskNow(h, signal);
  }

  async #hookAskNow(h: HookAsk, signal?: AbortSignal): Promise<void> {
    h.put = true;
    const cannot = await this.putHookAsk(h.summary, h.asks, false, false, signal);
    if (cannot === undefined) return;
    this.hookRefused();
    throw new HookRefusal(cannot);
  }

  // A PreToolUse hook's ask, where it can be put (hookCannotAsk): one question, the call named by `summary`, with the
  // hook's reason as its grey note; a no declines as any no does. A yes returns, and the call runs with
  // withHook({ asked: true }).
  async hookAsks(summary: string, reason: string): Promise<void> {
    const shown = visible(summary);
    if (!(await this.ask(shown, undefined, undefined, undefined, [], hookNote(reason)))) throw new Declined(`${this.refusal}: ${shown}`);
  }

  // A call a PreToolUse hook refused (a deny, a block, a rewrite that cannot be used, or an ask nobody can answer), for
  // -p's exit code (GateOptions).
  hookRefused(): void {
    this.options.hookRefused?.();
  }

  // Release 7 plan, Task 8: a protected write asks in ask and project too (in release 6, project wrote one unasked), and
  // a dangerous command asks with its red lines; in `never` both are refused, as is a danger headless. Task 10: in auto, a
  // read and a write in the project that is not protected pass, a danger asks, and the judge decides the rest, under
  // `signal`, the turn's; while auto mode is paused, the user does, with the pause's line. Once granted, the budget is
  // asked again for a call's gate (admitting; release 12a plan, step 15).
  async require(action: Action, signal?: AbortSignal): Promise<void> {
    await this.#required(action, signal);
    this.#admit?.();
  }

  async #required(action: Action, signal?: AbortSignal): Promise<void> {
    // Release 12b plan, step 4: in a writer's copy, a read or write outside it is refused with W64 in every mode, asking
    // and judging nobody, and a writer's write in it passes in every mode, protected or not, unasked and unjudged; shell
    // and MCP actions go on below, as for any subagent. The path as shown is a protected write's own, or else the
    // summary's after its verb, as the file and search tools write every read and write's summary ("read <shown>").
    if (this.#copy && (action.kind === "read" || action.kind === "write")) {
      if (action.outside) throw new Declined(outsideCopy(visible(action.path ?? action.summary.slice(action.summary.indexOf(" ") + 1))));
      if (this.#copy === "writes" && action.kind === "write") return;
    }
    const mode = this.mode;
    const context = action.shell ? { ...this.#context, shell: action.shell } : this.#context;
    const found = action.command === undefined ? [] : dangers(action.command, context, this.rules);
    const part = action.protectedPart;
    // These refusals and passes are for the box's own actions; an MCP call goes on to needsApproval, which asks about
    // it unless it is boxed (release 8c plan, choice 32; the plan review, finding 1; 8c-2a plan, Task 7).
    if (mode === "never" && action.kind !== "mcp") {
      if (part !== undefined) throw new Declined(protectedRefusal(action.path ?? action.summary, part));
      // A write outside the project, one whose real place cannot be told among them (a link that leads nowhere has no
      // protected part to find), could reach the folder unreviewed (Task 21, from Task 8's spec review).
      if (action.kind === "write" && action.outside) throw new Declined(outsideRefusal(action.summary));
      if (found.length) throw new Declined(dangerRefusal(found));
      return;
    }
    // A hook's allow, or a yes to its question, skips only the mode's ordinary question and the judge, and never a write
    // outside the project: that is asked about in ask and project, and goes to the judge in auto, as without the hook, as a
    // protected part and a danger are (the user's choices, 2026-11-09). Release 12c plan, step 11 (QA answer 1): for an
    // action no hook may approve, neither skips anything, and a hand-off's hook that asked (`asks`) has its one question
    // put to the user in auto mode too, in place of the judge, with the hook's reason as its note (QD answer 1). `asks`
    // on another action counts for nothing.
    const marked = action.noHookApproval === true;
    const hookAsk = marked && this.#hook && "asks" in this.#hook ? this.#hook : undefined;
    const asks = hookAsk?.asks;
    const hooked = !marked && this.#hook !== undefined && !("asks" in this.#hook);
    const ordinary = hooked ? action.kind === "write" && action.outside : needsApproval(mode, action);
    if (part === undefined && !found.length && !ordinary) return;
    const top = this.#parent ?? this;
    // Headless never pauses: every refusal is final (Task 10). A hook's question is not one under the pause.
    const pause = mode === "auto" && !found.length && !this.options.headless && asks === undefined ? top.#pause : null;
    if (mode === "auto" && !found.length && pause === null && asks === undefined) return this.#judged(action, signal ?? new AbortController().signal);
    const shown = visible(action.summary);
    const warnings = found.map((d) => visible(`Danger: ${named(d)}`));
    // The question has one grey row: the hook's reason, when a hand-off's hook asked; under a pause, the pause's line, as
    // approving resumes auto mode; else an MCP call's tool's own words, cut to one screen row (choice 47).
    const note = asks !== undefined ? hookNote(asks) : pause === null ? descriptionNote(action.note) : pauseNote(pause.count);
    // The call's PermissionRequest decider first, here and headless before the ask's refusal (release 8e plan, step 7). Its
    // allow skips the question, its red lines and -p's refusal of a danger, and lifts no pause: only the user's yes does
    // (Q6). A change of the mode or the rules while it ran, as while the judge decides, has the call decided again under
    // what is in force now, its answer kept for the call, so it is not asked again (Codex review of 8e, point 1). For an
    // action no hook may approve, its plain allow is taken as no decision (step 11).
    const version = top.#version;
    const allowed = await this.#decided(signal);
    if (top.#version !== version) return this.#required(action, signal);
    if (allowed && !marked) return;
    const oneRow = pause === null && action.kind === "mcp";
    const uncalled = this.#uncalled || undefined;
    if (hookAsk) hookAsk.put = true; // the hook's ask is put with this question, so the task's start puts nothing more
    const yes = await this.ask(shown, action.detail, undefined, undefined, warnings, note, oneRow, undefined, uncalled);
    // Headless, the ask is the launch's report of a refusal (cli.tsx), so the run fails and says so; a danger is
    // refused whatever it answers.
    if (this.options.headless && found.length) throw new Declined(dangerRefusal(found));
    if (!yes) throw new Declined(`${this.refusal}: ${shown}`);
    // A yes given after the turn was stopped, by a hook's continue: false while the question was open, runs nothing (release
    // 8b plan, Task 7's code review). A user's stop closes the question as a no, so it is declined above, as before.
    if (signal?.aborted) throw new StoppedFirst();
    // Approving one action resumes auto mode and starts the row again; the session's total keeps counting (choice 8). A
    // question still waiting from a pause that has since been lifted and come again lifts nothing.
    if (pause !== null && top.#pause === pause) {
      top.#pause = null;
      top.#inRow = 0;
    }
  }

  // Whether auto mode is paused for this gate's questions, as require reads it: the mode is auto, not -p, and the top
  // gate's pause is on. A merge then puts its protected files to the user rather than the judge (release 12b plan,
  // step 19).
  get paused(): boolean {
    return this.mode === "auto" && !this.options.headless && (this.#parent ?? this).#pause !== null;
  }

  // Release 12b plan, step 19 (A12): a merge's one question about several files (W73, W74), put as require puts its own,
  // its summary escaped, with the owner this gate was made for (for), the merge's, so a stop of the writer's model work
  // does not withdraw it. While auto is paused, the pause's line is its grey row in place of `note`, and a yes lifts the
  // pause as a yes to require's question does. -p's ask is the launch's report of a refusal, so there the answer is
  // "nobody". A yes after `signal`, the merge's stop, throws StoppedFirst. `changes`: the copy its changes key shows
  // (step 20).
  async mergeAsks(q: { summary: string; detail: string; note?: string }, signal: AbortSignal, changes?: MergeChanges): Promise<"yes" | "no" | "nobody"> {
    const top = this.#parent ?? this;
    const pause = this.paused ? top.#pause : null;
    const note = pause === null ? q.note : pauseNote(pause.count);
    const yes = await this.ask(visible(q.summary), q.detail, undefined, undefined, [], note, undefined, undefined, undefined, changes);
    if (this.options.headless) return "nobody";
    if (!yes) return "no";
    if (signal.aborted) throw new StoppedFirst();
    if (pause !== null && top.#pause === pause) {
      top.#pause = null;
      top.#inRow = 0;
    }
    return "yes";
  }

  // Release 12b plan, step 19: auto mode's judge asked about one protected file of a merge (W75), as #judged asks it: with
  // the calls this gate hands it (Own), its refusal counted on the top gate, pausing auto mode as any refusal does, and
  // thrown as Declined with its verdict (`judged`); a stop throws StoppedFirst. False when the mode or the rules changed
  // while it was out: its answer is thrown away, and the merge decides again from the start, never this file alone.
  async mergeJudged(action: Action, signal: AbortSignal): Promise<boolean> {
    let again = false;
    await this.#judged(action, signal, async () => void (again = true));
    return !again;
  }

  // Task 10, steps 3 to 5. The judge's answer counts only if nothing changed while it was out: a stopped turn runs
  // nothing, and a change of the mode, even one back to auto, or a live edit of the rules throws the answer away, and the
  // action is decided again from the start under what is in force now (`again`; a merge's file, mergeJudged, decides
  // nothing here). Nothing is kept: the same action asked again goes to the judge again.
  async #judged(action: Action, signal: AbortSignal, again = () => this.#required(action, signal)): Promise<void> {
    const top = this.#parent ?? this;
    const version = top.#version;
    // A stop while the judge decides, its request cut off or its answer late, runs nothing (Task 7's re-check).
    const verdict = await this.options.judge!(action, signal, this.#own).catch((err: unknown) => {
      throw signal.aborted ? new StoppedFirst() : err;
    });
    if (signal.aborted) throw new StoppedFirst();
    if (top.#version !== version) return again();
    if (verdict.allow) {
      top.#inRow = 0; // a yes ends the row
      return;
    }
    top.#inRow++;
    top.#refused++;
    // Once the session has had 20, each later refusal pauses it again, its line naming the session's count (choice 8). One
    // that comes during a pause, from a request already out, continues it, so the questions waiting under it still lift it.
    if (!this.options.headless && (top.#inRow >= IN_A_ROW || top.#refused >= IN_A_SESSION)) {
      const count = top.#refused >= IN_A_SESSION ? top.#refused : top.#inRow;
      if (top.#pause) top.#pause.count = count;
      else top.#pause = { count };
    }
    throw new Declined(`The judge refused: ${visible(verdict.reason)}`, verdict);
  }
}
