import type { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, renameSync, statSync } from "node:fs";
import { constants } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { withLock } from "./auth/lock.js";
import { privateDir } from "./auth/private.js";
import type { Budget, BudgetSnapshot, BudgetUsed, LimitKind, Reason } from "./core/budget.js";
import { FLAG_NAMES, parseCost, parseRequests, parseTime, parseTimeCounts, timeText } from "./core/budgetText.js";
import type { Bus } from "./core/bus.js";
import { Checkpoints } from "./core/checkpoints.js";
import { dataDir } from "./core/datadir.js";
import { type InstructionFile, type Instructions, type Reached, readInstructions, type Where } from "./core/instructions.js";
import { readById } from "./core/loopCommand.js";
import type { BlockedFor, Ledger } from "./core/loopLedger.js";
import { lockFolder, loopsDir, makeAndTake, readHolder, writeHolder } from "./core/loopLock.js";
import type { LoopEnd, LoopOwner, Round } from "./core/loopOwner.js";
import type {
  HandedRow, LoopHow, LoopLimits, LoopOptions, ReadAfresh, RoundHow, Row as LoopRow, SafetyOptions, StartRow,
} from "./core/loopRecord.js";
import { hasLimit, type LimitsSet, localUnderCostAlone } from "./core/loopRules.js";
import {
  containerStays, copyDiscarded, costAlone, endEvent, keptCopyNotUsed, keptCopyOf, type LoopEnded, NEEDS_COMMAND, NEEDS_LIMIT, noteBefore,
  notFinished, ONLY_WITH_PRINT, parseEvery, parseRounds, recordNotWritten, ROUNDS_WITHOUT_LOOP, sessionInUse, sessionOpen, STARTS_NEW,
  UNTIL_AND_EVERY,
} from "./core/loopText.js";
import { MODES, type Mode, OFFERED, type Protection, visible } from "./core/permissions.js";
import { MEMORY_LINE, subagentPrompt, UNATTENDED_LINE } from "./core/prompt.js";
import { REWIND_WORDS } from "./core/rewindWords.js";
import { type Conversation, type Ended, Session, type SessionOptions } from "./core/session.js";
import {
  copySession, entryOf, findSession, hasLoop, listSessions, loopsBeside, openSession, removeSession, type Row, sessionPaths, Unreadable,
} from "./core/sessions.js";
import { type Known, sameSetup } from "./core/setup.js";
import type { CommandTask, Tasks } from "./core/tasks.js";
import { clearLeftovers } from "./core/restore.js";
import { type Line, pathsOf, type Read, readTranscript, Transcript } from "./core/transcript.js";
import { errorText, madeUnder, type Message, type Part, type Setup, type ToolSpec } from "./core/types.js";
import { gitBash } from "./exec/env.js";
import type { Executor } from "./exec/executor.js";
import { headCommand } from "./exec/log.js";
import type { Workspace } from "./exec/workspace.js";
import { hideLogin } from "./jsonWords.js";
import type { Answers } from "./mcp/answers.js";
import { type ServerConfig, variables } from "./mcp/config.js";
import { answerSetup, HOST_OFF, helperRuns, type McpSandbox, starts } from "./mcp/place.js";
import { SEARCH } from "./mcp/search.js";
import { KILL_MS } from "./mcp/server.js";
import type { Servers } from "./mcp/servers.js";
import { EFFORTS, type Effort } from "./providers/anthropic.js";
import { gitFolderOutside, type GitSettings, gitSettings, hasSubmodules, within } from "./safety/gitconfig.js";
import { NO_RULES, type UserRules } from "./safety/rules.js";
import { type Shell, shellOf } from "./safety/split.js";
import { BoxWorkspace } from "./sandbox/boxWorkspace.js";
import type { ClaudeBoxInfo } from "./sandbox/claudeBox.js";
import { boxCheck, copyOfLoop, dropIfNothing } from "./sandbox/copies.js";
import { docker, type DockerRun } from "./sandbox/docker.js";
import {
  BOX_HOME, boxLimits, boxUser, CHECK_LIMIT_MS, DockerExecutor, dockerRoom, memoryText, NO_DOCKER, type Room,
  SETUP_LIMIT_MS, type SitesNet, sweepBoxes, unlimitedLine,
} from "./sandbox/executor.js";
import { heldLine, type ImageIo, prepareImage, sayLine } from "./sandbox/image.js";
import { inMergeLock } from "./sandbox/mergeLock.js";
import { CASE_REFUSED, ignoresCase, liveMounts, type Mount, sessionSettings } from "./sandbox/mounts.js";
import type { Site } from "./sandbox/sites.js";
import { checkSites, holdLine, leftLine, removeSitesNet, startSitesNet } from "./sandbox/sitesNet.js";
import { copyLock, MANIFEST, type Manifest, PENDING, removeCopySync, snapshot } from "./sandbox/snapshot.js";
import type { SandboxLimits, Settings } from "./settings.js";
import type { Skill } from "./skills/load.js";
import type { ToolContext } from "./tools/tool.js";
import { NOT_GONE } from "./tui/app/constants.js";
import { screen } from "./tui/describe.js";
import { gitBranch } from "./tui/git.js";
import { Pictures } from "./tui/pictures.js";
import type { ReviewCopy } from "./tui/Review.js";
import { leftOut, notRemoved, removing } from "./tui/reviewWords.js";
import { SEGMENTS } from "./tui/segments.js";
import type { Segment } from "./tui/StatusLine.js";
import { writeBestEffort } from "./tui/terminal.js";
import { workerList } from "./workers/names.js";

// Headless output reaches the terminal too, so model and provider text gets the scrollback's escaping.
export const prose = (text: string) => screen({ text }).text;

// The -p answer may be saved and read later, so it is escaped wherever it goes (gh and Gemini CLI do the
// same; see "Changed while building"). Unlike the scrollback, it keeps what is harmless and wanted in a
// saved file: \r\n (a \r just before \n cannot overwrite anything), tabs, and the plain direction marks
// U+200E, U+200F and U+061C of ordinary right-to-left text. Overrides and isolates, which can reorder
// text, are still escaped. Escaping is never silent off the terminal: the note says it happened.
const UNSAFE = /\r(?!\n)|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g;

export function headlessAnswer(text: string, opts: { raw: boolean; tty: boolean }): { out: string; note?: string } {
  if (opts.raw) return { out: text };
  let n = 0;
  const out = text.replace(UNSAFE, (c) => (n++, visible(c)));
  if (!n || opts.tty) return { out };
  return { out, note: `note: ${n} control character${n === 1 ? " in the answer was" : "s in the answer were"} printed as escapes; --raw prints the answer exactly` };
}

// JSON.stringify has already escaped \n, \r, \t and the other C0 characters; visible() writes the rest
// (C1, DEL, bidi overrides) as the \uXXXX escapes JSON itself uses, so the line parses to the same value.
export const jsonLine = (event: string, data: unknown) => visible(JSON.stringify({ event, data }));

// The line for an action a -p run declines, as nobody can approve it: why, then the subagent that asked, if one did, and
// the action, already escaped by the gate (permissions.ts, require). A dangerous command's red lines, escaped by the gate
// as the action is, come first, a line each (release 7 plan, Task 8).
export function headlessDeclined(summary: string, owner?: string, warnings: string[] = []): string {
  const why =
    "declined, nobody to ask in -p mode (--mode project allows ordinary writes inside the project, " +
    "but protected files, shell commands and anything outside it are still refused)";
  return [...warnings, `${why}: ${owner ? `${prose(owner)}: ` : ""}${summary}`].join("\n");
}

// Stopped wins: an aborted request reports no error, and the shell reads 128 + n as "stopped by signal n".
// Then a spending limit that stopped the run before it finished, 3 (release 12a plan, step 19; A7).
// A declined action fails the run, or a script would take a run that did nothing for success.
// `loop`: how a loop ended (loopResult); only its failed request goes by the rules above. A timer loop that finished fails
// the run if a round of its own did, `failed`.
export function headlessExit(run: { aborted: boolean; limited?: boolean; failed: boolean; declined: boolean; loop?: LoopResult }): number {
  const { loop } = run;
  if (run.aborted || loop === "stopped") return 128 + constants.signals.SIGINT;
  if (loop === "finished") return run.failed ? 1 : 0;
  if (loop !== undefined && loop !== "failed") return LOOP_EXIT[loop];
  if (run.limited) return 3;
  return run.failed || run.declined || loop === "failed" ? 1 : 0;
}

// How a loop's rounds ended (runUntil, core/untilLoop.ts), and its exit code (release 13a design, section 1): a passed
// check whatever was declined, any limit, stuck, and what could not be written, saved or read. "finished" is a timer loop's
// alone: its rounds are used up, or another limit ran out between two of them.
export type LoopResult = "passed" | "finished" | LoopHow;
const LOOP_EXIT: Record<Exclude<LoopResult, "stopped" | "failed" | "finished">, number> = {
  passed: 0,
  rounds: 3, time: 3, requests: 3, cost: 3, unknown: 3, free: 3, local: 3,
  stuck: 4,
  notWritten: 1, notSaved: 1, notRead: 1, noResult: 1, noRequest: 1,
};

// What the loop's record says is over already, so nothing that fails later undoes it.
const over = (how: LoopResult) => how === "passed" || how === "finished";
// The limits W20 names a flag for.
const RAISABLE = ["rounds", "time", "requests", "cost"] as const;

// How a loop ended, once the shutdown has spent its last (release 13a plan, step 13; its R6), and whether it is left to be
// carried on (W20). `candidate`: the rounds' own result; `stopped`: Ctrl-C, not the ledger's stop; `blocked`: the
// ledger's reason; `end`: what the owner's finish() gave, left out before it. A passed check has finished the record, so
// no later failure undoes it, and a Ctrl-C changes the exit code alone; so has a timer loop that is "finished" already. A
// `timer` loop's limit makes it finished too when finish() finds that it ran out between rounds (part 2a, C6).
export function loopResult(o: {
  candidate: LoopResult;
  stopped: boolean;
  blocked: BlockedFor | undefined;
  end?: LoopEnd;
  timer?: boolean;
}): { how: LoopResult; unfinished: boolean } {
  const { candidate, blocked, end } = o;
  const how = (): LoopResult => {
    if (o.stopped || candidate === "stopped") return "stopped";
    if (over(candidate)) return candidate;
    if (blocked === "notWritten" || end === "notWritten") return "notWritten";
    if (blocked === "notSaved" || blocked === "free") return blocked;
    return o.timer && end === "finished" && RAISABLE.some((kind) => kind === candidate) ? "finished" : candidate;
  };
  return { how: how(), unfinished: !over(candidate) && end !== "finished" && end !== "neverRan" };
}

// What stops a -p loop (release 13a plan, step 17b): one signal for the whole run, which the ledger's own stop aborts too,
// and beside it whether the user pressed Ctrl-C, which the signal's state cannot say. `stopped` tells the loop's owner so;
// `quit` ends the process at once.
export interface LoopStop {
  signal: AbortSignal;
  // Whether the user stopped the run: a Ctrl-C that came while `counting`.
  readonly pressed: boolean;
  // Whether a Ctrl-C still stops the run: until its result is read, and again in the wait for hooks after it.
  counting: boolean;
  stop: () => void; // the ledger's
  press: () => void; // Ctrl-C's
}
export function loopStop(o: { stopped: () => void; quit: () => void }): LoopStop {
  const controller = new AbortController();
  let presses = 0;
  let pressed = false;
  const run: LoopStop = {
    signal: controller.signal,
    get pressed() {
      return pressed;
    },
    counting: true,
    stop: () => controller.abort(),
    // The owner is told now, whether or not anything listens to the signal, and again at a second press, as the rounds may
    // have told it the ledger's reason since: the process then ends with the record reading "stopped" (answers.md item 41).
    press() {
      presses++;
      if (run.counting) pressed = true;
      controller.abort();
      if (pressed) {
        try {
          o.stopped();
        } catch {
          // no owner to tell: the run stops all the same
        }
      }
      if (presses > 1) o.quit();
    },
  };
  return run;
}

// A loop's own lines on stderr, each printed once (release 13a plan, step 17b): not again when it was said before, nor when
// it was in the message of an error printed already, as a request or a task the ledger refused has its line (answers.md
// items 30 and 33). A line is escaped here; one escaped already stays as it is.
export interface LoopLines {
  say: (line: string) => void;
  heard: (message: string) => void; // an error's message, unescaped, that was printed on stderr
  hushed: boolean; // while true, nothing is said
}
export function loopLines(print: (line: string) => void): LoopLines {
  const said = new Set<string>();
  const errors: string[] = [];
  const lines: LoopLines = {
    hushed: false,
    heard: (message) => void errors.push(visible(message)),
    say(line) {
      const shown = visible(line);
      if (lines.hushed || said.has(shown) || errors.some((e) => e.includes(shown))) return;
      try {
        print(shown);
        said.add(shown);
      } catch {
        // stderr is gone
      }
    },
  };
  return lines;
}

// W26's word for each ending.
const ENDED: Record<LoopResult, LoopEnded> = {
  passed: "passed", finished: "finished",
  rounds: "rounds",
  time: "limit", requests: "limit", cost: "limit", unknown: "limit", free: "limit", local: "limit",
  stuck: "stuck", failed: "failed", stopped: "stopped",
  notSaved: "not saved", notWritten: "record", notRead: "record", noResult: "no result",
  noRequest: "no request",
};

// The end of a -p loop, the last thing its launch does (release 13a plan, step 17b; its R6): finishes the owner, says what
// is left to say with W20 after it, gives the last W26 event, and gives back the exit code, for the caller to set, as
// finish() sets one of its own. Nothing is waited for, and nothing here throws.
export function loopEnd(o: {
  candidate: LoopResult; // the rounds' own (runUntil, or a timer loop's)
  pressed: boolean; // the stop's: Ctrl-C or a signal that ends the process, never the ledger's stop
  ledger: Pick<Ledger, "blocked" | "mayStart">;
  limit: Reason | undefined; // the limit announced, if one was
  owner: Pick<LoopOwner, "ended" | "finish">;
  id: string; // the loop's
  lines: LoopLines; // the owner's `say` goes through it too
  timer?: { failed: boolean }; // for a timer loop: whether any round counted failed or was stuck, earlier launches' too
  emit: (data: ReturnType<typeof endEvent>) => void;
}): number {
  const { limit, ledger, owner, lines, timer } = o;
  const { blocked } = ledger;
  // An announced limit goes before a failed request, as in headlessExit; money set aside is the cost limit's (item 28).
  const candidate = o.candidate === "failed" && limit !== undefined ? (limit === "aside" ? "cost" : limit) : o.candidate;
  const known = { candidate, stopped: o.pressed, blocked, timer: timer !== undefined };
  const before = loopResult(known).how;
  // finish() says W21 itself. It is not true after a passed check, or of a finished loop (item 40), and once the ledger is
  // blocked for the record its own W21, said below, has the first error.
  lines.hushed = over(candidate) || blocked === "notWritten";
  let end: LoopEnd;
  try {
    if (before !== "passed" && before !== "finished") owner.ended(before);
  } catch {
    // the ending is still written, as far as the owner knows it
  }
  try {
    end = owner.finish();
  } catch (err) {
    end = "notWritten";
    lines.say(recordNotWritten(errorText(err)));
  }
  lines.hushed = over(candidate);
  const { how, unfinished } = loopResult({ ...known, end });
  // A record that failed is said whatever decided the result, Ctrl-C too, as a row is missing from it.
  if (how === blocked || blocked === "notWritten") {
    try {
      ledger.mayStart(); // refuses with the line of what blocked it
    } catch (err) {
      lines.say(errorText(err));
    }
  }
  // The line of a round that sent no request (W24) has W20's advice already, which is given once (item 108).
  if (unfinished && candidate !== "noRequest") lines.say(notFinished(o.id, RAISABLE.find((kind) => kind === how)));
  try {
    o.emit(endEvent(ENDED[how], unfinished ? o.id : undefined));
  } catch {
    // stdout is gone; the exit code still says it
  }
  const failed = how === "failed" || (timer?.failed ?? false);
  return headlessExit({ aborted: o.pressed, failed, declined: false, loop: how });
}

// How a timer loop's round ended, the first that applies (release 13a plan, part 2a; its C4), once everything that can
// spend has closed. `limit`: one that stopped or refused something, never one that only stands at nothing; money set
// aside is the cost limit's (answers.md item 28). A round's own refusal of a local model is not known here.
export function roundEnding(o: {
  blocked: BlockedFor | undefined; // the round's ledger's reason
  pressed: boolean; // the stop's, as loopEnd's
  limit: Reason | undefined;
  failed: boolean; // whether a request failed
  stuck: string | undefined; // the model's reason
}): { how: RoundHow; reason?: string } {
  const { blocked, limit } = o;
  if (blocked === "notWritten" || blocked === "loopGone") return { how: blocked };
  if (o.pressed) return { how: "stopped" };
  if (limit !== undefined) return { how: limit === "aside" ? "cost" : limit };
  if (blocked === "free") return { how: "free" };
  if (o.failed) return { how: "failed" };
  return o.stuck === undefined ? { how: "finished" } : { how: "stuck", reason: o.stuck };
}

// The end of a timer loop's round, the last thing its launch does (part 2a, C4 and C5): gives the owner the ending, says
// the ledger's line where that is the ending, and finishes the owner. A record that failed is said once, with the first
// error.
export async function roundEnd(o: Omit<Parameters<typeof roundEnding>[0], "blocked"> & {
  ledger: Pick<Ledger, "blocked" | "mayStart">;
  owner: Pick<Round, "ended" | "finish">;
  lines: LoopLines;
  leaving: () => void; // from here the channel closing is the round's own letting go, not its loop's process ending
}): Promise<void> {
  const { ledger, owner, lines } = o;
  const { blocked } = ledger;
  const { how, reason } = roundEnding({ ...o, blocked });
  owner.ended(how, reason);
  if (how === blocked) {
    try {
      ledger.mayStart(); // refuses with the line of what blocked it
    } catch (err) {
      lines.say(errorText(err));
    }
  }
  o.leaving();
  const end = await owner.finish();
  if (end !== "written" && blocked !== "notWritten") lines.say(recordNotWritten(end.notWritten));
}

// Stores the wait a round's model chose, for nextWaitTool (part 2a, C5). `add` writes one row to the round's record and
// flushes it, or throws; the ledger is then blocked, as for a row of its own, and the tool is told nothing.
export const storeWait =
  (ledger: Pick<Ledger, "block" | "time">, add: (row: Extract<LoopRow, { row: "wait" }>) => void) =>
  ({ wait, note }: { wait: number; note: string | null }): void => {
    try {
      add({ row: "wait", wait, note, time: ledger.time() });
    } catch (err) {
      ledger.block("notWritten", errorText(err));
    }
  };

// Eight Claude Haiku 5.5 subagents ran at once on the user's account with none refused; eight was the
// most tried (release 4 design, "Before the build", 2026-10-26).
export const MAX_TASKS = 8;

// The flags' own checks take the name to put before their words: `--mode`, or the settings file's `settings.json: "mode"`
// (release 6 plan, choice 8), so a flag and the file get the same rule and the same words. `shown` is the list the words
// name, where a value is read but not offered.
export function oneOf<T extends string>(name: string, value: string | undefined, allowed: readonly T[], shown: readonly T[] = allowed): T | undefined {
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) throw new Error(`${name} must be one of: ${shown.join(", ")} (got "${hideLogin(value)}")`);
  return value as T;
}

// Digits only: Number() would also take "1e1", " 8 " and "0x10".
export function taskCount(value: string, name: string): number {
  const n = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a whole number from 1 (got "${value}")`);
  return n;
}

// A segment named twice is shown once, where it first appears. --status gives them comma-separated, the settings file as a
// list (the plan's choice 7).
export function statusSegments(value: string | string[] | undefined, name = "--status"): Segment[] {
  if (value === undefined) return SEGMENTS;
  const names = (typeof value === "string" ? value.split(",") : value).map((s) => {
    const segment = s.trim();
    if (!(SEGMENTS as string[]).includes(segment)) throw new Error(`${name} must be one of: ${SEGMENTS.join(", ")} (got "${hideLogin(segment)}")`);
    return segment as Segment;
  });
  return [...new Set(names)];
}

// Full screen unless asked for classic (release 5 design, "The two modes"). An empty TACHI_CLASSIC or 0 reads as unset
// (the plan's choice 14), so `TACHI_CLASSIC=0` turns it off. Then the settings file's "screen" (release 6 design, "Which
// wins"). Classic too where full screen can't draw (fullPossible).
export function screenMode(classic: boolean | undefined, env: NodeJS.ProcessEnv, tty: boolean, file?: "full" | "classic"): "full" | "classic" {
  const value = env.TACHI_CLASSIC ?? "";
  return classic || (value !== "" && value !== "0") || file === "classic" || !fullPossible(env, tty) ? "classic" : "full";
}

// Where Ink would not use its own second screen (the user's choice, 2026-10-27, at Task 6's build), full screen can't
// draw: output that is not a terminal, or CI, which Ink counts as not interactive even on a terminal (ink.js,
// resolveInteractiveOption and resolveAlternateScreenOption, lines 706-713). CI as Ink's is-in-ci reads it: CI or
// CONTINUOUS_INTEGRATION set to anything but 0 or false (node_modules/is-in-ci/index.js). /screen asks it too (found at
// the final review).
export function fullPossible(env: NodeJS.ProcessEnv, tty: boolean): boolean {
  const ci = ["CI", "CONTINUOUS_INTEGRATION"].some((key) => key in env && env[key] !== "0" && env[key] !== "false");
  return tty && !ci;
}

// Rows a wheel notch scrolls (release 5 design, "Scrolling"): 3 unless given, the probe's Windows setting and Claude
// Code's note that 3 matches vim; up to 20, the range of Claude Code's CLAUDE_CODE_SCROLL_SPEED. Digits with an optional
// decimal point only (the plan's choice 15): Number() would also take "1e1", " 3" and "0x10". The option wins over the
// variable, and an empty variable is unset, as TACHI_LEAD and TACHI_WORKER are; then the settings file's, already checked.
export function scrollSpeed(option: string | undefined, env: NodeJS.ProcessEnv, file?: number): number {
  const [value, name] = option !== undefined ? [option, "--scroll-speed"] : [env.TACHI_SCROLL_SPEED || undefined, "TACHI_SCROLL_SPEED"];
  if (value === undefined) return file ?? 3;
  return speedValue(value, name);
}

export function speedValue(value: string, name: string): number {
  const speed = /^\d+(\.\d+)?$|^\.\d+$/.test(value) ? Number(value) : NaN;
  if (!(speed > 0 && speed <= 20)) throw new Error(`${name} must be a number above 0, up to 20 (got "${value}")`);
  return speed;
}

export interface Flags {
  lead?: string;
  mode?: string;
  effort?: string;
  fallback?: string;
  worker?: string;
  workers?: string; // comma-separated (release 12c plan, step 2)
  "max-tasks"?: string;
  status?: string;
  classic?: boolean;
  "scroll-speed"?: string;
  print?: string;
  sandbox?: string;
  network?: string;
  judge?: string;
  "no-memory"?: boolean;
  // The spending limits and how time counts (release 12a plan, step 8).
  "max-time"?: string;
  "max-requests"?: string;
  "max-cost"?: string;
  "time-counts"?: string;
  // A loop's (release 13a plan, step 13).
  until?: string;
  every?: string;
  "max-rounds"?: string;
}

// Where commands run, and whether the box reaches the internet (release 7 design, "Launching"): both off unless asked for.
export const SANDBOXES = ["off", "live", "copy"] as const;
export type Sandbox = (typeof SANDBOXES)[number];
// `sites` (the box held to the settings file's allowedSites) is offered once proven (8c-2b plan, Step 11; decision 15).
export const NETWORKS = ["off", "on", "sites"] as const;
export type Network = (typeof NETWORKS)[number];

// Each launch option from its flag, then its TACHI_ variable, then the settings file, then the default (release 6 design,
// "Which wins"). A bad flag throws in its own words; the file's values were checked when it was read. An empty variable is
// unset; an empty --fallback, --worker or --judge still wins, so it turns the file's off as it turned the variable's off
// before. The screen is screenMode's, which also asks the terminal; createProvider checks the lead, fallback, worker and
// judge at use. The sandbox, the network and the judge have no TACHI_ variable (release 7 plan, Task 7).
// The flags are checked in release 5's order. The lead is leadOf's.
// A -p loop has defaults of its own (release 13a plan, step 13): copy mode, `never` in it, and a timer loop's time by the
// clock.
export function resolve(flags: Flags, env: NodeJS.ProcessEnv, settings: Settings) {
  const timer = flags.print !== undefined && flags.every !== undefined;
  const loop = timer || (flags.print !== undefined && flags.until !== undefined);
  const loopCopy = loop && (flags.sandbox ?? settings.sandbox ?? "copy") === "copy";
  return {
    mode: oneOf<Mode>("--mode", flags.mode, MODES, OFFERED) ?? settings.mode ?? (loopCopy ? "never" : "ask"), // the safest mode is the default
    effort: oneOf<Effort>("--effort", flags.effort, EFFORTS) ?? settings.effort,
    fallback: flags.fallback ?? settings.fallback,
    worker: flags.worker ?? (env.TACHI_WORKER || undefined) ?? settings.worker,
    // Release 12c plan, step 2 (Q5 answer 1): the Claude Code workers from --workers, then the file, then none; there is
    // no TACHI_WORKERS variable. Kept for the hand-off, which nothing reads yet.
    workers: flags.workers === undefined ? (settings.workers ?? []) : workerList(flags.workers.split(","), "--workers"),
    sandbox: oneOf<Sandbox>("--sandbox", flags.sandbox, SANDBOXES) ?? settings.sandbox ?? (loop ? "copy" : "off"),
    network: oneOf<Network>("--network", flags.network, NETWORKS) ?? settings.network ?? "off",
    judge: flags.judge ?? settings.judge, // unset, the lead's model judges (release 7 design, "The modes")
    maxTasks: flags["max-tasks"] === undefined ? (settings.maxTasks ?? MAX_TASKS) : taskCount(flags["max-tasks"], "--max-tasks"),
    segments: flags.status === undefined ? (settings.status ?? SEGMENTS) : statusSegments(flags.status),
    // -p has no screen to scroll, so it ignores TACHI_SCROLL_SPEED as it does TACHI_CLASSIC, and the file's scrollSpeed too,
    // though the file is still checked whole, so a bad one there stops -p. A bad --scroll-speed, typed for this run, still
    // stops it (the user's choice, 2026-10-27, at release 5's Task 7 review).
    speed: flags.print === undefined ? scrollSpeed(flags["scroll-speed"], env, settings.scrollSpeed) : scrollSpeed(flags["scroll-speed"], {}),
    // Release 8d plan, step 15: off, Tachikoma's own palace, or the user's program; --no-memory wins, for this launch.
    memory: flags["no-memory"] || settings.memory === false
      ? ("off" as const)
      : typeof settings.memory === "object" ? settings.memory : ("own" as const),
    search: settings.search !== false, // release 11 plan, step 16: on unless the file says false
    // Release 12a plan, step 8: each limit unset unless its flag is given (flags and /budget only, the plan's A11), in the
    // controller's units; how time counts from the flag, then the file, then working time (answers.md item 3).
    limits: {
      ...(flags["max-time"] === undefined ? {} : { time: parseTime(flags["max-time"], FLAG_NAMES.time) }),
      ...(flags["max-requests"] === undefined ? {} : { requests: parseRequests(flags["max-requests"], FLAG_NAMES.requests) }),
      ...(flags["max-cost"] === undefined ? {} : { cost: parseCost(flags["max-cost"], FLAG_NAMES.cost) }),
    } as Partial<Record<LimitKind, number>>,
    timeCounts: parseTimeCounts(flags["time-counts"], "--time-counts") ?? settings.timeLimitCounts ?? (timer ? "wall" : "working"),
    maxRounds: flags["max-rounds"] === undefined ? undefined : parseRounds(flags["max-rounds"]),
    every: flags.every === undefined ? undefined : parseEvery(flags.every),
  };
}

// The entries a flag or TACHI_ variable gave at launch, each with that flag's or variable's name: a live edit of the
// settings file leaves them as given for the session, and its line names which (release 6 design, "Live edits"). As
// resolve and screenMode read them: an empty variable is unset, and TACHI_CLASSIC=0 too; an empty --fallback is given.
export type Given = Partial<Record<keyof Settings, string>>;
const GIVERS: [keyof Settings, keyof Flags, string?][] = [
  ["lead", "lead", "TACHI_LEAD"],
  ["mode", "mode"],
  ["effort", "effort"],
  ["fallback", "fallback"],
  ["worker", "worker", "TACHI_WORKER"],
  ["maxTasks", "max-tasks"],
  ["status", "status"],
  ["screen", "classic", "TACHI_CLASSIC"],
  ["scrollSpeed", "scroll-speed", "TACHI_SCROLL_SPEED"],
  ["sandbox", "sandbox"],
  ["network", "network"],
  ["judge", "judge"],
  ["workers", "workers"], // release 12c plan, step 2's review (answers.md item 16)
];
export function givenBy(flags: Flags, env: NodeJS.ProcessEnv): Given {
  const given: Given = {};
  for (const [entry, flag, variable] of GIVERS) {
    if (flags[flag] !== undefined) given[entry] = `--${flag}`;
    else if (variable && env[variable] && !(variable === "TACHI_CLASSIC" && env[variable] === "0")) given[entry] = variable;
  }
  return given;
}

// Apart from resolve, since a missing lead is told before any bad flag, as in release 5.
export function leadOf(flags: Flags, env: NodeJS.ProcessEnv, settings: Settings): string | undefined {
  return flags.lead ?? (env.TACHI_LEAD || undefined) ?? settings.lead;
}

// The options a loop's start row saves (release 13a plan, step 17; its R9), from resolve's, leadOf's lead and the three
// settings the launch reads beside them. Null where nothing was chosen, an empty --fallback, --worker or --judge included.
export function savedOptions(options: ReturnType<typeof resolve>, lead: string, settings: Settings): LoopOptions {
  const { workers, mode, sandbox, network, maxTasks, memory, search, timeCounts } = options;
  const limits = settings.sandboxLimits;
  return {
    lead,
    fallback: options.fallback || null,
    worker: options.worker || null,
    judge: options.judge || null,
    workers,
    effort: options.effort ?? null,
    mode,
    sandbox,
    network,
    allowedSites: settings.allowedSites ?? [],
    sandboxLimits: limits ? { memory: limits.memory ?? null, cpus: limits.cpus ?? null, pids: limits.pids ?? null } : null,
    dangerousCommands: settings.dangerousCommands ?? null,
    maxTasks,
    memory,
    search,
    timeCounts,
  };
}

// The way back, for a loop carried on (release 13a plan, part 2b, piece 10; its D5): from its start row and the limits now in
// force, the object resolve gives, the lead, and the few flags the launch still reads. A null stays none, whatever the settings
// file says now; only what is for the screen comes from the file. roundSettings lays the sites, the sandbox's limits and the
// dangerous-command rules over it. A timer loop's rounds read the models that were not typed afresh instead (roundModels).
export function savedLaunch(
  { prompt, repeat, options: saved }: StartRow,
  limits: LoopLimits,
  settings: Settings,
): { flags: Flags; lead: string; options: ReturnType<typeof resolve> } {
  const { segments, speed } = resolve({ print: prompt }, {}, settings);
  const { mode, sandbox, network, workers, maxTasks, memory, search, timeCounts } = saved;
  const flags: Flags = { print: prompt };
  let every: ReturnType<typeof resolve>["every"];
  if ("until" in repeat) flags.until = repeat.until;
  else {
    const { shortest, longest } = repeat.every;
    every = longest === null ? { shortest } : { shortest, longest };
    flags.every = longest === null ? timeText(shortest) : `${timeText(shortest)}-${timeText(longest)}`;
  }
  return {
    flags,
    lead: saved.lead,
    options: {
      mode,
      effort: saved.effort ?? undefined,
      fallback: saved.fallback ?? undefined,
      worker: saved.worker ?? undefined,
      workers,
      sandbox,
      network,
      judge: saved.judge ?? undefined,
      maxTasks,
      segments,
      speed,
      memory,
      search,
      limits: roundLimits({ limits, rounds: false }).limits,
      timeCounts,
      maxRounds: limits.rounds ?? undefined,
      every,
    },
  };
}

// The options a timer loop's rounds read afresh, each with the flag that gives it (release 13a plan, part 2a; its C1).
const AFRESH = {
  lead: "lead", fallback: "fallback", worker: "worker", judge: "judge", workers: "workers", effort: "effort", maxTasks: "max-tasks",
  memory: "no-memory",
} as const satisfies Record<ReadAfresh, keyof Flags>;
// Those of them that were typed, for the start row: a value from a variable or the settings file is not in the list.
export const typedOptions = (flags: Flags): ReadAfresh[] =>
  (Object.keys(AFRESH) as ReadAfresh[]).filter((name) => flags[AFRESH[name]] !== undefined);
type Typed = Extract<StartRow["repeat"], { typed: unknown }>; // a timer loop's part of its start row

// A round's command line, from its loop's start row and the --json and --raw of the launch that runs the loop. Each value is
// joined to its flag, so a prompt that begins with a dash is never read as an option; one typed empty stays so.
export function roundArgs({ prompt, repeat, options }: StartRow, launch: { json?: boolean; raw?: boolean }): string[] {
  const typed = (repeat as Typed).typed.map((name) =>
    name === "memory" ? "--no-memory" : `--${AFRESH[name]}=${options[name] ?? ""}`, // a list's names with a comma between
  );
  return [`--print=${prompt}`, ...typed, ...(launch.json ? ["--json"] : []), ...(launch.raw ? ["--raw"] : [])];
}

// The lead, fallback, worker and judge the next round will use, undefined for none, by the rules it reads its launch's with:
// a typed one is the start row's, any other the variable's or the file's as they are now (its C7).
export function roundModels({ prompt, repeat, options }: StartRow, env: NodeJS.ProcessEnv, settings: Settings): (string | undefined)[] {
  const { typed } = repeat as Typed;
  const given = (name: "lead" | "fallback" | "worker" | "judge") => (typed.includes(name) ? options[name] ?? "" : undefined);
  const flags = { print: prompt, lead: given("lead"), fallback: given("fallback"), worker: given("worker"), judge: given("judge") };
  const { fallback, worker, judge } = resolve(flags, env, settings);
  return [leadOf(flags, env, settings), fallback, worker, judge].map((model) => model || undefined);
}

// Why a launch with --until, --every or --max-rounds does not start, the first that applies, or nothing (release 13a plan,
// step 17, point 2, and part 2a, piece 13; the order is answers.md item 67's and that part's choice 5). -r alone is given an
// empty value (resumeArgs), so it counts. A loop's /new-skill is refused here, before the loop's record is made.
export function loopRefusal(
  flags: Flags & { continue?: boolean; resume?: string },
  options: Pick<ReturnType<typeof resolve>, "limits" | "maxRounds">,
): string | undefined {
  const { until, every } = flags;
  if (until === undefined && every === undefined && flags["max-rounds"] === undefined) return undefined;
  if (flags.print === undefined) return ONLY_WITH_PRINT;
  if (until === undefined && every === undefined) return ROUNDS_WITHOUT_LOOP;
  if (until !== undefined && every !== undefined) return UNTIL_AND_EVERY;
  if (flags.continue || flags.resume !== undefined) return STARTS_NEW;
  if (until !== undefined && !until.trim()) return NEEDS_COMMAND;
  if (!hasLimit({ ...options.limits, rounds: options.maxRounds })) return NEEDS_LIMIT;
  return typedInPrint(flags.print, () => undefined) === "new-skill" ? NEW_SKILL_IN_PRINT : undefined;
}

// W16 where the cost limit is a -p loop's only one and a model taking part runs on this computer, naming the first of
// `models`: the lead, fallback, worker and judge, in that order (release 13a plan, step 17, point 4; its R7, rule 2). A
// round knows only whether its loop has a rounds limit (roundLimits).
export function costAloneRefusal(
  limits: LimitsSet,
  maxRounds: LimitsSet["rounds"],
  models: readonly (string | undefined)[],
): string | undefined {
  const model = localUnderCostAlone({ ...limits, rounds: maxRounds }, models);
  return model === undefined ? undefined : costAlone("--max-cost", model);
}

// The settings a timer loop's round runs under (release 13a plan, part 2a; its C2 and R9): the file's as they are now, with
// the seven safety options handed over laid over them, so all that reads the settings gets the loop's. A null, also one of
// the sandbox's three limits, takes the file's entry away. savedOptions wrote them; savedLaunch reads the four that are options.
export function roundSettings(settings: Settings, options: SafetyOptions): Settings {
  const { mode, sandbox, network, allowedSites, sandboxLimits: limits, dangerousCommands, timeCounts } = options;
  const { sandboxLimits: _limits, dangerousCommands: _rules, ...rest } = settings;
  return {
    ...rest,
    mode, sandbox, network, allowedSites,
    ...(limits && {
      sandboxLimits: {
        ...(limits.memory !== null && { memory: limits.memory }),
        ...(limits.cpus !== null && { cpus: limits.cpus }),
        ...(limits.pids !== null && { pids: limits.pids }),
      },
    }),
    ...(dangerousCommands && { dangerousCommands }),
    timeLimitCounts: timeCounts,
  };
}

// The limits a round is handed, in the budget's units, a null left out; and `rounds`, for costAloneRefusal: there or not, as
// a "no" given as a value would count as a limit (C7).
export function roundLimits(
  { limits: { time, requests, cost }, rounds }: Pick<HandedRow, "limits" | "rounds">,
): { limits: Partial<Record<LimitKind, number>>; rounds: true | undefined } {
  return {
    limits: { ...(time !== null && { time }), ...(requests !== null && { requests }), ...(cost !== null && { cost }) },
    rounds: rounds || undefined,
  };
}

// A round's figures as its lines show them (answers.md item 178 (b)): the whole loop's, with what the loop had used before
// the round. The round's limits are what that left, so each of the loop's own is the two together. Its budget is unchanged.
export function loopFigures(s: BudgetSnapshot, before: BudgetUsed): BudgetSnapshot {
  const whole = ({ used, max }: BudgetSnapshot["time"], had: number) => ({ used: had + used, max: max === undefined ? max : had + max });
  return {
    ...s,
    time: whole(s.time, before.time),
    requests: whole(s.requests, before.requests),
    cost: whole(s.cost, before.units),
    unknown: before.unknown + s.unknown,
    counted: [...before.counted, ...(s.counted ?? [])],
  };
}

// A round's prompt: the user's as it is, and after it the note of the round before, when there is one, as a part marked as
// Tachikoma's, never as the user's words (answers.md item 57; W45).
export function roundPrompt(prompt: string, note: string | null): string | Part[] {
  if (note === null) return prompt;
  return [{ type: "text", text: prompt }, { type: "text", text: noteBefore(visible(note)), from: "note" }];
}

// The signals that end Tachikoma through process.exit, so `exit` handlers run: the executor's, which stops running
// commands, and the one that puts the terminal back (release 5 design, "When something goes wrong"). Ctrl+Break and
// SIGQUIT were added at Task 6's review (the user's choice, 2026-10-27): Windows sends SIGBREAK for Ctrl+Break even in
// raw mode ("CTRL+BREAK is always treated as a signal", Microsoft's "CTRL+C and CTRL+BREAK Signals", read 2026-10-27;
// raw mode turns off only Ctrl+C's). signal-exit (node_modules/signal-exit/signals.js) knows neither on Windows; elsewhere it catches SIGQUIT, but
// only to unmount Ink and send the signal again, so the process dies with no `exit` event, on the second screen.
export function exitSignals(platform: NodeJS.Platform): NodeJS.Signals[] {
  return ["SIGTERM", "SIGHUP", platform === "win32" ? "SIGBREAK" : "SIGQUIT"];
}

// The handler cli.tsx gives a signal that ends Tachikoma: exit with 128 and its number. While a program has the terminal
// (owner.ts, programRunning: the editor), raw mode is off, so Ctrl-C and Ctrl-\ come as SIGINT and SIGQUIT; they are
// the program's keys then and are ignored here, as Git's launch_specified_editor ignores both while the editor runs
// (editor.c, its sigchain_push(SIGINT, SIG_IGN), read 2026-10-29). The turn goes on (release 6 plan, choice 31).
// `before` runs first, the exit coming however it ends: the launch's stop of the MCP servers (release 8c plan, Task 9).
export function exitOn(sig: NodeJS.Signals, programRunning: () => boolean, before?: () => Promise<void>): () => void {
  return () => {
    if (programRunning() && (sig === "SIGINT" || sig === "SIGQUIT")) return;
    const exit = () => process.exit(128 + constants.signals[sig]);
    if (before) void before().then(exit, exit);
    else exit();
  };
}

// How a timer loop's process ends on a signal that ends it, or on a second Ctrl-C (release 13a, the user's choice, answers.md item
// 178): at once with no round running, else as soon as the round has exited, however long that takes, as Windows ends a round
// left without its loop's process before it has stopped its commands and its box. Asked once more while it waits, it ends at
// once. The code is the first one given. A round is told to stop by the loop's own stop, not here.
export function endAfterRound(exit: (code: number) => void) {
  let running = false;
  let code: number | undefined;
  return {
    began: () => void (running = true), // a round's process has started
    // It has exited. Where the end was waiting for it, nothing after this runs: the round is left for the next process to count.
    ended() {
      running = false;
      if (code !== undefined) exit(code);
    },
    get waiting() {
      return code !== undefined;
    },
    end(now: number) {
      if (code !== undefined || !running) return exit(code ?? now);
      code = now;
    },
  };
}

// The MCP servers stopped for a signal's exit, waiting at most choice 3's wait, so a hung one cannot hold the exit; the
// exit's kill then takes any local one left (exec/local.ts, running), as a remote one has nothing left to run (release 8c
// plan, Task 9's spec review).
export function stopSoon(servers: Pick<Servers, "stopAll">): Promise<void> {
  return Promise.race([servers.stopAll(), sleep(KILL_MS)]);
}

// The answer a -p run prints: the reply its turn added, the last message, when it is the model's, its text parts joined;
// none when the turn added none, as one blocked, left unsent, or stopped before it sent anything, so a resumed run never
// prints the saved session's last answer as its own (Task 9's review). `before` is the last message before the turn.
export function turnAnswer(before: Message | undefined, messages: Message[]): string | undefined {
  const last = messages.at(-1);
  if (!last || last === before || last.role !== "assistant") return undefined;
  return last.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
}

// -p's first word (release 10 plan, step 18; Q3 (a)), read from the text trimmed as the window trims a line
// (promptKeys.ts): `/new-skill`, in any letter case as the window's commands, which -p refuses with this line; a skill
// the user may type, found as the window finds it (`find`, the registry's), the rest of the text its arguments and the
// trimmed text its typed line; or nothing, and the text is sent as it is, a `/word` that names no skill included.
export const NEW_SKILL_IN_PRINT = "/new-skill does not run with -p: there is no one to ask before a skill is saved.";
const firstWord = (text: string) => text.trim().split(/\s+/)[0]!;
export function typedInPrint(
  text: string,
  find: (spelling: string) => Skill | undefined,
): "new-skill" | { skill: Skill; args: string; line: string } | undefined {
  const line = text.trim();
  const first = firstWord(line);
  if (first.toLowerCase() === "/new-skill") return "new-skill";
  const skill = first.startsWith("/") ? find(first.slice(1)) : undefined;
  return skill && { skill, args: line.slice(first.length).trim(), line };
}
// Whether -p's first word is /loop, in any letter case (release 13a plan, part 2a, piece 16): the launch refuses it unless
// typedInPrint finds a skill of that name.
export const typesLoop = (text: string) => firstWord(text).toLowerCase() === "/loop";

// Claude Code's headless page, "Background tasks at exit": -p's waiting line after 5 s (background commands plan, "Numbers
// in this plan").
const WAITING_LINE_MS = 5_000;

// -p's wait after its first answer (background commands design, "With -p", "How the wait ends"; plan, choices 21 and 25):
// while a background command runs or an ending waits, each ending gets a turn, its answer printed as the first's. It ends
// once everything has ended, at Ctrl-C (`signal`), at a failed call (`failed`), or at a turn whose result ended the run,
// which it returns; `first`, the first turn's result, returned at once when it ended the run. However it ends, what is
// left stops as the window's close stops it, unrecorded, so a resume says it was not running (choice 29, the user's); its
// time limit's timer goes with it, so nothing holds the process open. `waitingLine` is given only when stderr is a
// terminal: the line is said once, after 5 s of waiting.
// With a spending limit (release 12a plan, step 19), `budget` the launch's controller: at a hard stop (time or money
// run out, its signal aborted) the wait ends, and `budgetStopped`, the budget's stop of the tasks, is waited for before
// they are closed, so a kill in the box is not raced and its record stands. At a soft block, once something the run
// needed was refused (a turn's limit ending, the first's included, or a turn for an ending the budget would refuse,
// which is not started and is reported as a refusal of the run's own work, A9), no turn starts: the commands still
// running are waited for until they end by themselves, their endings starting none, and the limit's ending returned.
// A loop (release 13a plan, step 11) waits once per round, with one or both of two options. `keepOpen`: what is left is
// not stopped here, and the loop calls closeBackground once, at its end. `drainOnly`: no turn starts, whatever `first` is,
// a stuck turn's result too, which is returned; the running commands are waited for, until Ctrl-C, a failed call or a hard
// stop as ever, one that never ends until its time limit; the endings stay with the tasks, for the next turn if any.
export async function waitForBackground(
  first: Ended | void,
  session: Session,
  tasks: Tasks,
  signal: AbortSignal,
  opts: {
    bus: Bus;
    failed: () => boolean;
    answer: (before: Message | undefined) => void;
    waitingLine?: (line: string) => void;
    budget?: Budget;
    budgetStopped?: () => Promise<void> | undefined;
    keepOpen?: boolean;
    drainOnly?: boolean;
  },
): Promise<Ended | void> {
  const running = () => tasks.all.filter((t): t is CommandTask => t.kind === "command" && t.state === "running");
  const { waitingLine, budget, drainOnly } = opts;
  const hardStop = () => budget?.signal.aborted === true;
  let limit = first && "limit" in first ? first : undefined;
  let said = false;
  // Until the list changes or Ctrl-C, the waiting line's timer and both listeners gone either way.
  const change = () =>
    new Promise<void>((resolve) => {
      const say = (line: (text: string) => void) => {
        said = true;
        line(`Waiting for background work to finish: ${running().map((t) => `${t.id} (${visible(headCommand(t.command))})`).join(", ")}`);
      };
      const timer = waitingLine && !said ? setTimeout(() => say(waitingLine), WAITING_LINE_MS) : undefined;
      const done = () => {
        clearTimeout(timer);
        opts.bus.off("tasks", done);
        signal.removeEventListener("abort", done);
        resolve();
      };
      opts.bus.on("tasks", done);
      signal.addEventListener("abort", done);
    });
  try {
    if (first && !limit && !drainOnly) return first;
    while (!signal.aborted && !opts.failed() && !hardStop() && (running().length || (!limit && !drainOnly && tasks.wakes()))) {
      if (limit || drainOnly || !tasks.wakes()) {
        await change();
        continue;
      }
      const refused = budget?.turnRefusal();
      if (refused !== undefined) {
        budget!.userRefused(refused);
        limit = { limit: refused, unsent: true };
        continue;
      }
      const before = session.messages.at(-1);
      // Endings that came together, or during the turn, still get a turn each (user choice 37, PR #18 review).
      const ended = await tasks.oneEnding(() => session.send("", signal));
      opts.answer(before);
      if (ended && "limit" in ended) limit = ended;
      else if (ended) return ended;
    }
    return limit ?? first;
  } finally {
    if (!opts.keepOpen) await closeBackground(tasks, opts.budgetStopped);
  }
}

// The end of -p's wait, or of a loop's last one: what is left stops.
export async function closeBackground(tasks: Tasks, budgetStopped?: () => Promise<void> | undefined): Promise<void> {
  // A writer's merge (release 12b plan, step 21), as the window's close has it (queue.ts, leave): one still deciding,
  // waiting for its lock or checking is cancelled first, as a spending stop cancels none and the budget's stop waits for
  // each; once the tasks are closed, every writer still ending is waited for, one writing its merge said with W77.
  tasks.cancelMerges();
  // A failure of the budget's stop is the fault reporter's to say (W44); the close comes all the same.
  await budgetStopped?.()?.catch(() => {});
  tasks.close();
  await tasks.finishing();
}

// A reader such as `head` that stops early is a normal end, not a crash.
export function endOnEpipe(err: NodeJS.ErrnoException): void {
  if (err.code !== "EPIPE") throw err;
  process.exit();
}

// The launch's line while a kind of the dangerous-command check is off (release 7 plan, Task 4), so what is not checked
// stays in sight (release 7 design, "Configurable"); null while none is.
export function checkOffLine(rules: UserRules = NO_RULES): string | null {
  return rules.off.length ? `The dangerous-command check is off for: ${rules.off.join(", ")}; in auto and never, those commands run without it.` : null;
}

// What the gate holds of git's settings for the file tools (release 7 plan, Task 8; choices 57 and 59): the hooks folders
// and the git folders, protected whole, and the settings files. Without git, nothing, so only the fixed list protects
// (choice 11). The `problems` are for live link (Task 15), not the host.
export function protectionOf(git: GitSettings | undefined): Protection {
  return git ? { hooks: [...git.hooksPaths, ...git.gitDirs], files: git.files } : { hooks: [], files: [] };
}

// The line when git's settings cannot be read, so only the fixed list of protected paths applies (Task 8), escaped: with
// the sandbox off and in copy mode, which goes on without them, as nothing reaches the folder before the review.
export const gitUnread = (err: unknown) => visible(`git's settings could not be read (${errorText(err)}); only the fixed list of protected paths applies`);

// Headless copy mode's line on stderr after the answer (choice 29): the copy is kept, for `tachi review`.
export const keptForReview = (name: string) => `Changes kept for review: tachi review ${name}`;

// Nobody can review at a -p run's end, so the copy is kept (choice 29), unless it has nothing to review: then, as at the
// session's end in the interface (queue.ts, leave), once the box is gone and under the copy's lock, it is removed (choice
// 121). Gives the line to say last. Release 13a plan, step 16 (R4): `loop`, for a loop's copy, whose loop's lock the
// caller holds. An unfinished loop's is always kept, as the loop goes on in it. A finished loop's is counted and removed
// only once the box's own stop says it is known gone, as a list of Docker's that fails would read as gone (boxCheck), and
// inside the merge lock of its work/, waited for with W78, as a merge into it is written.
export async function copyEnd(
  box: { stop(): Promise<boolean> },
  copy: ReviewCopy,
  io: { err: (line: string) => void; run?: DockerRun; data?: string },
  loop?: "finished" | "unfinished",
): Promise<string> {
  let line: string | undefined;
  try {
    const gone = await box.stop();
    const drop = () => dropIfNothing(copy, io.err);
    const locked = () => inMergeLock(path.join(copy.folder, "work"), drop, { data: io.data, say: (l) => io.err(visible(l)) });
    if (loop !== "unfinished") {
      if (loop ? gone : (await boxCheck(copy.manifest, io.run)) === "free") {
        const read = await withLock(copyLock(copy.folder), loop ? locked : drop);
        if (typeof read === "string") line = read;
      } else io.err(NOT_GONE); // as leave() says it
    }
  } catch (err) {
    io.err(visible(errorText(err)));
  }
  return line ?? keptForReview(copy.session);
}

// The network setting acts only in the sandbox (release 7 design, "Launching"), so a --network typed for this launch
// without it is said, and the session starts (release 7 plan, choice 22): at launch, and again in full screen (App.tsx).
// null when there is nothing to say.
export function networkLine(flags: Flags, sandbox: Sandbox): string | null {
  return flags.network !== undefined && sandbox === "off" ? "--network acts only with the sandbox on; it was ignored" : null;
}

// Without Git Bash, a hook run by a shell runs in Windows PowerShell (release 8b plan, choices 1 and 2), which the launch
// says once, when such a hook is in force, and again in full screen (App.tsx); one that asks for PowerShell, or runs
// without a shell (`args`), needs no Git Bash. Undefined when there is nothing to say. `bash` is the lookup (exec/env.ts),
// which a test gives, as Git for Windows' install folder cannot be hidden from a child process (Windows sets ProgramFiles
// for each one, seen 2026-11-10). An mcp_tool hook calls a server, with no shell (release 8c plan, Task 8).
export function gitBashLine(settings: Settings, platform: NodeJS.Platform = process.platform, bash: () => string | null = gitBash): string | undefined {
  const shelled = !settings.disableAllHooks && (settings.hooks ?? []).some((h) => !h.mcp && !h.args && h.shell !== "powershell");
  return platform === "win32" && shelled && bash() === null
    ? "Git Bash was not found, so hooks run by a shell use Windows PowerShell; set CLAUDE_CODE_GIT_BASH_PATH to its bash.exe to change that."
    : undefined;
}

// Live link's launch (release 7 plan, Task 16), in the plan's order: choice 13's refusal; Docker's state and the image
// (image.ts, prepareImage); git's settings and the submodules (choice 123); the mounts (mounts.ts); then cli.tsx reads
// the instruction files on the host; then sandboxStart removes leftover boxes, starts the box and checks its node (choice
// 17). Each refusal is printed by `io.err` and ends the launch with the code given. Docker is reached through `io.run`
// (choice 69); `gitSettings`, `submodules` and `ignoresCase` are given by tests, which run git with their own settings
// and take the letter-case check as passed on this PC's folders (choice 104). No flag or variable turns that check off.
// The box's folder for the project, where the model works (choice 19), and its home (executor.ts, choice 77).
const BOX_ROOT = "/work";

// `note`: a line said while the launch works, grey on a terminal (cli.tsx); `err` when not given.
export interface SandboxIo extends ImageIo {
  note?: (line: string) => void;
  gitSettings?: (root: string) => Promise<GitSettings | undefined>;
  submodules?: (root: string) => Promise<boolean>;
  ignoresCase?: (folder: string) => boolean;
}
// `gitOutside`: the project's `.git` is a file naming a git folder outside it (choice 107). `copy`: copy mode's copy
// (Task 21), and `gitLine` the line said when git's settings could not be read for it.
export type Ready = {
  tag: string;
  git: GitSettings | undefined;
  mounts: Mount[];
  env: Record<string, string>;
  gitOutside: boolean;
  copy?: Copied;
  gitLine?: string;
};
// The copy's folder (`copies/<session>/` in the data folder), its manifest, how long the copy took, and the host's branch
// for the box's repository, if it has one the box can take (boxBranch). A loop's kept copy, `kept`, took no time now, and
// has its repository already (release 13a, the plan of its part 2b, D4).
export type Copied = { folder: string; manifest: Manifest } & ({ ms: number; branch?: string } | { kept: true });

// With `copy`, copy mode's launch (Task 21): Task 16's order, with the snapshot (Task 17) in the mounts' place. It is not
// refused on a folder that ignores letter case, which is live link's alone (choice 104), and it goes on when git's
// settings cannot be read, which only add to the gate's protected paths. A copy the launch stops after is removed at
// exit (dropOnExit), as nothing has run in it.
// With `loop`, a loop's id, in place of a session, the copy that loop left is used as it is, once the steps before the
// snapshot are done; `loops` is the folder its record is in (loopLock.ts, loopsDir). A copy that is gone or not the loop's
// refuses the launch as discarded; one that cannot be looked for refuses it with the system's own words.
export async function sandboxReady(
  root: string,
  io: SandboxIo,
  copy?: { session: string } | { loop: string; loops: string },
): Promise<Ready | { exit: number }> {
  const refuse = (line: string, advises = false) => (sayLine(io, visible(line), advises), { exit: 1 }); // live link's advise --sandbox copy
  const held = heldLine(root);
  if (held) return refuse(held);
  // The letter-case check right after, before Docker is asked anything, so Windows and macOS users are not asked to build
  // the image only to be refused (choice 108). The mounts below then take it as passed.
  if (!copy && (io.ignoresCase ?? ignoresCase)(root)) return refuse(CASE_REFUSED, true);
  const image = await prepareImage(root, io);
  if ("exit" in image) return image;
  let git: GitSettings | undefined;
  let submodules = false;
  let failed: unknown;
  try {
    git = await (io.gitSettings ?? gitSettings)(root);
    // Live link's alone (choice 123), and only once git's settings have nothing wrong, which is refused first: git reads
    // them as it lists the index. Its failure refuses live link as git's settings' does.
    if (!copy && git?.problems.length === 0) submodules = await (io.submodules ?? hasSubmodules)(root);
  } catch (err) {
    failed = err;
  }
  // A Ctrl-C meanwhile stops the launch as one during the image's steps does (image.ts), whether or not it ended git.
  if (io.signal.aborted) return { exit: 128 + constants.signals.SIGINT };
  if (copy) {
    const gitLine = failed === undefined ? undefined : gitUnread(failed);
    if (gitLine) io.err(gitLine);
    // safe.directory, as live link's mounts give it (mounts.ts): the copy's folder is not the box's user's either.
    const env = sessionSettings({ "safe.directory": BOX_ROOT });
    const readyWith = (copied: Copied): Ready => ({ tag: image.tag, git, mounts: [], env, gitOutside: false, copy: copied, ...(gitLine ? { gitLine } : {}) });
    if ("loop" in copy) {
      let its: ReturnType<typeof copyOfLoop>;
      try {
        its = copyOfLoop(dataDir(), copy.loops, copy.loop);
      } catch (err) {
        return refuse(errorText(err));
      }
      return typeof its === "string" ? refuse(copyDiscarded(copy.loop)) : readyWith({ ...its, kept: true });
    }
    (io.note ?? io.err)(visible(`Copying ${root} for the sandbox...`)); // the user's choice and words
    const from = performance.now();
    let got: Awaited<ReturnType<typeof snapshot>>;
    try {
      got = await snapshot(root, copy.session, undefined, { signal: io.signal });
    } catch (err) {
      // A Ctrl-C during the copy ends the launch as one during the image's steps does, saying nothing more.
      if (io.signal.aborted) return { exit: 128 + constants.signals.SIGINT };
      return refuse(errorText(err));
    }
    const branch = boxBranch(gitBranch(root));
    const copied = { folder: path.dirname(got.work), manifest: got.manifest, ms: performance.now() - from, ...(branch ? { branch } : {}) };
    // A Ctrl-C after the copy's last entry.
    if (io.signal.aborted) return { exit: 128 + constants.signals.SIGINT };
    return readyWith(copied);
  }
  // Without them the mounts cannot be worked out, so live link is refused, as for Task 5's problems.
  if (failed) return refuse(`Live link is refused: git's settings could not be read (${errorText(failed)}). Launch with --sandbox copy instead.`, true);
  const live = liveMounts(root, git, { ignoresCase: () => false, submodules });
  if ("refused" in live) return refuse(live.refused, true);
  return { tag: image.tag, git, ...live, gitOutside: gitFolderOutside(root) };
}


// What the session runs on once the box has started: the box's executor and workspace, sharing one stopped state
// (executor.ts, BoxState), and what the session tells the model and the gate, all in the box's terms.
export interface Started {
  box: DockerExecutor;
  root: string;
  executor: Executor;
  workspace: BoxWorkspace;
  subagentSystem: string;
  gate: { root: string; home: string; shell: Shell };
  protection: Protection;
  lines: string[];
  copy?: Copied;
  // What a writer's own box needs (release 12b plan, step 26; writerBox.ts): the image, the limits in force, Docker's
  // room, the user, copy mode's git settings, the network kind (the launch's sites network itself) and a test's labels.
  // Release 12c plan, step 15: and, for a Claude Code task's box (claudeBox.ts), whether the image is a project's own and
  // the lead's box's mounts, both as the launch had them.
  writer: ClaudeBoxInfo;
}

// Choice 24: the box makes /work a new git repository and commits the snapshot as one commit, by Tachikoma, each git run
// a docker exec of its own, given as words, never as shell text. Files git's ignore rules cover are left out of the
// commit, as `git add` leaves them, though they are in the copy. The repository takes the host's branch, if any (the
// user's choice; boxBranch). A writer's box makes its own the same way (release 12b plan, step 26; writerBox.ts).
export const commitArgs = (branch: string | undefined) => [
  ["init", "-q", ...(branch ? [`--initial-branch=${branch}`] : [])],
  ["add", "-A"],
  ["-c", "user.name=Tachikoma", "-c", "user.email=tachikoma@localhost", "commit", "-q", "--allow-empty", "-m", "The project as Tachikoma copied it"],
];

// The host's branch (tui/git.ts, gitBranch, as the status line reads it) when the box's git can take it as it is: only
// letters, digits, `.`, `_`, `-` and `/`, not starting with `-`, `.` or `/`, with no `..`, `//` or `/.`, not ending in
// `/` or `.`, and no part ending in `.lock` (git-check-ref-format's rules, within that narrower set), so it can never act
// as an option nor be refused by git. Any other name, a detached HEAD ("HEAD") or no repository gives undefined, and
// git's own default.
export function boxBranch(name: string | null): string | undefined {
  const plain = /^(?![-./])(?!.*(\.\.|\/\/|\/\.))[A-Za-z0-9._/-]+(?<![/.])$/;
  return name !== null && name !== "HEAD" && plain.test(name) && !/\.lock(\/|$)/.test(name) ? name : undefined;
}

// The setup as found now for the host's project folder `root` (system prompt plan, Task 1, decision 3): at the launch,
// and each time the lead's prompt is built or its notes are checked. Git is found from the files, as the status line's
// branch is (tui/git.ts), never by running git. With no sandbox, a repository the project is in, its own or one above
// it; in live link only a `.git` in the project folder itself, as only that folder is mounted at /work, and "outside"
// when that `.git` names a git folder outside the project (choice 107); copy mode's /work is always a repository of one
// commit (choice 24).
export function setupOf(root: string, sandbox: Sandbox, network: Network | "sites"): Setup {
  if (sandbox === "off") return { sandbox, git: gitBranch(root) === null ? "none" : "repo" };
  if (sandbox === "copy") return { sandbox, network, git: "copy" };
  // PR #23's review: a `.git` that cannot be read, or that git would refuse (such as a file not naming a git folder),
  // is no repository, as with no sandbox. It is found as gitBranch finds it, following a link, so a link leading
  // nowhere is none too, and gitBranch then reads only this `.git`, never one above. No file-system error throws here:
  // each read is guarded, and a `.git` the check for an outside git folder cannot read is taken as not outside.
  const safe = <T>(read: () => T, failed: T): T => {
    try {
      return read();
    } catch {
      return failed;
    }
  };
  const own = safe(() => statSync(path.join(root, ".git"), { throwIfNoEntry: false }), undefined);
  const outside = own && safe(() => gitFolderOutside(root), false);
  const git = !own ? "none" : outside ? "outside" : gitBranch(root) !== null ? "repo" : "none";
  return { sandbox, network, git };
}

// Until copy mode's session starts, its copy, with nothing run in it, is removed when the process ends, however it ends:
// a refusal, Ctrl-C at a question, during the copy or while the box starts, a crash (Task 21's review). "exit" handlers
// cannot wait, so removeCopySync, which can take a while (10-30 s for a copy holding node_modules on Windows), so a line
// on stderr says so first (the user's words): with the manifest's count of files, as the review counts them, or without
// one for a copy stopped before its manifest. Nothing is said for a folder that is not there. The function returned
// keeps the copy from then on, giving its manifest its final name (snapshot.ts, PENDING), so from then on `tachi review`
// lists it, and finds its box running for a live session. `proc`, `say` and `remove` are a test's.
export function dropOnExit(
  folder: string,
  proc: Pick<EventEmitter, "on" | "off"> = process,
  say: (line: string) => void = (line) => writeBestEffort(2, `${line}\n`),
  remove: (folder: string) => void = removeCopySync,
): () => void {
  const drop = () => {
    if (!existsSync(folder)) return;
    let files: number | undefined;
    try {
      const manifest = JSON.parse(readFileSync(path.join(folder, PENDING), "utf8")) as Pick<Manifest, "entries">;
      files = Object.values(manifest.entries).filter((e) => e.type === "file").length;
    } catch {
      // no manifest yet, or one that cannot be read: a copy stopped midway
    }
    say(files === undefined ? "Removing the copy..." : removing(files));
    // What cannot be removed stays, for deleting by hand, as the line says: its manifest keeps its holding name, so it is
    // never reviewed.
    try {
      remove(folder);
    } catch (err) {
      say(notRemoved(errorText(err), folder));
    }
  };
  proc.on("exit", drop);
  return () => {
    renameSync(path.join(folder, PENDING), path.join(folder, MANIFEST));
    proc.off("exit", drop);
  };
}

export async function sandboxStart(
  root: string,
  ready: Ready,
  // `sites` are the entries in force with the network "sites" (8c-2b plan, Step 6); `waits` are a test's own short
  // limits, never set otherwise.
  opts: {
    network: Network | "sites";
    sites?: Site[];
    limits: SandboxLimits | undefined;
    session: string;
    labels?: Record<string, string>;
    waits?: { setup: number; check: number };
    // Whether memory is on at the launch, which names memory_search in the subagents' line (8d plan, steps 23, 27).
    memory?: boolean;
    // The box's own name, for a loop's copy (executor.ts, BoxOptions). Over a kept one no box starts without it.
    name?: string;
    // The data folder the folder's merge lock is kept in (a test's own; release 12b plan, step 31).
    data?: string;
  },
  io: Pick<SandboxIo, "err" | "run" | "note" | "stays">,
): Promise<Started | { exit: number }> {
  const run = io.run ?? docker;
  const { copy } = ready;
  const refuse = (line: string, advises = false) => (sayLine(io, visible(line), advises), { exit: 1 });
  // Docker's words when a command does not succeed, undefined when it does.
  const failing = async (args: string[]) => {
    const got = await run(args).catch((err: Error) => err);
    if (got !== "missing" && !(got instanceof Error) && got.code === 0) return undefined;
    return got === "missing" ? NO_DOCKER : got instanceof Error ? errorText(got) : got.err.trim() || `exit code ${got.code}`;
  };
  const waits = opts.waits ?? { setup: SETUP_LIMIT_MS, check: CHECK_LIMIT_MS };
  await sweepBoxes(run, waits.setup);
  let box: DockerExecutor;
  let room: Room;
  // A sites launch's network and proxy (8c-2b plan, Step 6 and decision 10): made before the box; a failure after them
  // removes the box, the proxy, the network and the folder (decision 10a), then says what was left (W15).
  let net: SitesNet | undefined;
  const dropSites = async (line: string, made: SitesNet, boxId?: string, advises = false) => {
    const { proxy, network, folder } = made;
    const left = await removeSitesNet({ box: boxId, proxy, network, folder }, run, waits.setup);
    sayLine(io, visible(line), advises);
    if (left.length) io.err(visible(leftLine(left)));
    return { exit: 1 };
  };
  try {
    room = await dockerRoom(run);
    const got = boxLimits(opts.limits, room);
    if ("problem" in got) return refuse(got.problem, got.advises);
    const { mounts, env } = ready;
    const { session } = opts;
    const labels = opts.labels ? { labels: opts.labels } : {};
    const user = boxUser(room);
    const folder = copy ? path.join(copy.folder, "work") : root; // in copy mode only the copy's work/ is mounted
    const { unlimited } = room;
    if (opts.network === "sites") {
      const sites = opts.sites ?? [];
      const made = await startSitesNet(
        { image: ready.tag, session, user, limits: got.limits, unlimited, sites, ...labels },
        run,
        waits.setup,
      );
      if ("line" in made) {
        sayLine(io, visible(made.line), made.advises);
        if (made.left.length) io.err(visible(leftLine(made.left)));
        return { exit: 1 };
      }
      net = made.net;
    }
    const network = net ?? (opts.network as "off" | "on");
    // Inside the folder's merge lock (release 12b plan, step 31), so a recovery of a merge into it, or a review's apply,
    // under way there finishes first, and one that starts afterwards sees the box's label (boxOver). W78 is said, as a
    // note, while another process holds it.
    const lock = { ...(opts.data !== undefined && { data: opts.data }), ...(io.note && { say: io.note }) };
    const spec = { image: ready.tag, folder, network, limits: got.limits, unlimited, mounts, env, session, user, ...labels, ...(opts.name !== undefined && { name: opts.name }) };
    const start = () => DockerExecutor.start(spec, run);
    // Over a loop's kept copy, under the copy's own lock too, taken first (release 13a plan, R4): asked again whether it is
    // still the loop's, then any container an earlier run left over it is removed by the name both have. Only Docker's
    // success, which it also gives when there is none, lets the box start.
    const again = async (id: string) => {
      const data = opts.data ?? dataDir();
      if (typeof copyOfLoop(data, loopsDir(root, data), id) === "string") throw new Error(copyDiscarded(id));
      if (opts.name === undefined) throw new Error("A box over a loop's kept copy needs a name.");
      const words = await failing(["rm", "-f", opts.name]);
      if (words !== undefined) throw new Error(containerStays(id, words));
      return start();
    };
    box = copy && "kept" in copy
      ? await withLock(copyLock(copy.folder), () => inMergeLock(folder, () => again(copy.manifest.session), lock))
      : await inMergeLock(folder, start, lock);
  } catch (err) {
    return net ? dropSites(errorText(err), net) : refuse(errorText(err));
  }
  // Choices 17 and 97: the file tools' helper needs node in the box, with path.matchesGlob (Node 22.5 or newer, Node's own
  // docs). A failed check removes the box before the launch ends.
  const asked = `node -e 'process.stdout.write(process.version + " " + typeof require("node:path").matchesGlob)'`;
  const check = await box.exec(asked, BOX_ROOT).catch((err: Error) => err);
  // The check runs as every command does, through bash and util-linux's setsid (executor.ts, inGroup), so only bash's own
  // words say node is missing; an image without bash, or with busybox's setsid, fails before node is looked for.
  const problem = (() => {
    if (check instanceof Error) return errorText(check);
    if (check.code === 127 && /\bnode: (command )?not found/.test(check.stderr)) {
      return "The sandbox's image has no node, which Tachikoma's file tools need in the box.";
    }
    if (check.code !== 0) {
      const words = check.stderr.trim() || `exit code ${check.code}`;
      return `The sandbox's image could not run Tachikoma's check in the box (${words}). The box needs bash, util-linux's setsid and Node 22.5 or newer.`;
    }
    const [version, matchesGlob] = check.stdout.split(" ");
    if (matchesGlob !== "function") return `The sandbox's image has node ${version}, but Tachikoma's file tools need Node 22.5 or newer in the box.`;
    return undefined;
  })();
  if (problem) {
    if (net) return dropSites(problem, net, box.id);
    await box.stop();
    return refuse(problem);
  }
  // Choice 8: the launch check, after the node check, before anything runs in the box.
  if (net) {
    // One that throws stops the launch too, with what was made removed (the step's review).
    const ending = await checkSites(net, box.id, run, waits.check).catch(
      (e: unknown) => `the check could not run (${errorText(e)})`,
    );
    if (ending) return dropSites(holdLine(ending), net, box.id, true);
  }
  // A kept copy has its repository already.
  if (copy && !("kept" in copy)) {
    for (const args of commitArgs(copy.branch)) {
      const words = await failing(["exec", "-w", BOX_ROOT, box.id, "git", ...args]);
      if (words === undefined) continue;
      const line = `The sandbox could not make the copy a git repository in the box (${words}).`;
      if (net) return dropSites(line, net, box.id);
      await box.stop();
      return refuse(line);
    }
  }
  const { limits } = box;
  const count = opts.sites?.length ?? 0;
  const shownNetwork = net ? `sites (${count})` : opts.network; // W12
  const tail =
    `network ${shownNetwork}, limits ${memoryText(limits.memory)}, ${limits.cpus} CPUs, ${limits.pids} processes.`;
  const what = !copy
    ? `Sandbox: live link on ${root}`
    : "kept" in copy
      ? keptCopyOf(root)
      : `Sandbox: copy of ${root} (${files(Object.values(copy.manifest.entries).filter((e) => e.type === "file").length)}, ${(copy.ms / 1000).toFixed(1)} s)`;
  const line = `${what}, ${tail}${copy ? " Your folder is not touched until you review the changes." : ""}`;
  return {
    box,
    root: BOX_ROOT,
    executor: opts.network === "off" ? networkNoted(box) : net ? networkNoted(box, SITES_NOTE) : box,
    workspace: new BoxWorkspace(box.id, run, BOX_ROOT, box.state),
    subagentSystem: subagentPrompt(BOX_ROOT, opts.memory),
    gate: { root: BOX_ROOT, home: BOX_HOME, shell: shellOf("box") },
    protection: boxProtection(root, protectionOf(ready.git)),
    lines: [
      visible(line),
      ...(copy?.manifest.leftOut.map((l) => visible(leftOut(l.path, l.why))) ?? []),
      ...room.unlimited.map(unlimitedLine),
      // The design's line 2: a sites launch with no site in force starts, and works as with the network off.
      ...(net && count === 0
        ? ['The sandbox\'s network allows no sites; add them to "allowedSites" in ~/.tachikoma/settings.json.']
        : []),
      ...(ready.gitOutside ? ["Git does not work in the box here: .git points to a git folder outside the project. Commit on this computer."] : []),
    ],
    ...(copy ? { copy } : {}),
    writer: {
      image: ready.tag,
      limits,
      room,
      user: boxUser(room),
      env: sessionSettings({ "safe.directory": BOX_ROOT }),
      network: net ?? (opts.network as "off" | "on"),
      ...(opts.labels ? { labels: opts.labels } : {}),
      // From the launch's own image tag, which ends in -project for a project's Dockerfile (image.ts, imageFor), so a
      // Dockerfile added or removed later changes nothing; and the very list the lead's box was started with.
      project: ready.tag.endsWith("-project"),
      mounts: ready.mounts,
    },
  };
}

// Release 7 plan, choice 21: with the box's network off, a failed command's result gets one more line. Which failures
// were the network's cannot be told, so every failure gets it. A command run through start, as the shell tool runs
// every command from the background commands plan's Task 5 on, gets it in its result and in its log, so a background
// command's ending says it; one that was stopped did not fail, and gets nothing.
// A sites box's failed command gets the design's line 6 in the same way (8c-2b plan, Step 6).
export const SITES_NOTE =
  '(The sandbox\'s network reaches only its allowed sites; the user can add one to "allowedSites".)';
export function networkNoted(
  executor: Executor,
  line = "(The box's network is off, so nothing in it can reach the internet. To allow it, launch with --network on.)",
): Executor {
  const after = (text: string) => `${text && !text.endsWith("\n") ? "\n" : ""}${line}`;
  return {
    exec: async (command, cwd, signal) => {
      const r = await executor.exec(command, cwd, signal);
      return r.code === 0 ? r : { ...r, stderr: `${r.stderr}${after(r.stderr)}` };
    },
    start: (command, cwd, shell) => {
      const run = executor.start(command, cwd, shell);
      const done = run.done.then((r) => {
        if (r.code === 0 || r.code === null) return r;
        run.log.add(after(run.log.kept()));
        return { ...r, stderr: `${r.stderr}${after(r.stderr)}` };
      });
      return { ...run, done };
    },
  };
}

// The hooks folders and settings files the gate protects (Task 8), as the box sees them: the write tools look at /work
// paths there (files.ts, protectedOf; Task 14's review). Task 5 lists each as written and at its real place, so either
// may be in the project. Those outside it the box cannot reach.
export function boxProtection(root: string, protection: Protection): Protection {
  const real = realpathSync.native(root);
  const inBox = (paths: string[]) => [
    ...new Set(
      paths.flatMap((p) => {
        const base = within(real, p) ? real : within(root, p) ? root : undefined;
        return base === undefined ? [] : [path.posix.join(BOX_ROOT, ...path.relative(base, p).split(path.sep))];
      }),
    ),
  ];
  return { hooks: inBox(protection.hooks), files: inBox(protection.files) };
}

// A path with the user's folder written as ~, for the instruction files' line and the start-up box's folder (TUI design
// pass, Task 6).
export const tilde = (p: string, home: string): string => (p === home || p.startsWith(home + path.sep) ? `~${p.slice(home.length)}` : p);

// The grey line under the start-up box (release 4 design, "Instruction files"; TUI design pass, Task 6): the files left
// out and why, the user's folder written as ~; the box names the files read. Paths come from the disk, so they are
// escaped.
export function instructionsLine(r: Instructions, home: string): string | null {
  if (!r.left.length) return null;
  return `Instructions left out: ${r.left.map((l) => `${visible(tilde(l.path, home))} (${visible(l.why)})`).join(", ")}`;
}

const files = (n: number) => `${n} file${n === 1 ? "" : "s"}`;

// The one question at the start about files the instruction files lead to outside the project.
export function approvalQuestion(reached: Reached[]): string {
  return [`Read ${files(reached.length)} from outside the project, reached by the instruction files?`, ...reached.map((r) => `  ${visible(r.path)}, ${visible(r.how)}`), "[y/n]"].join("\n");
}

// The question for a project's MCP server at the launch (release 8c plan, choice 23; "Lines this plan adds"): its command
// and arguments, or its address, as .mcp.json writes them, ${VAR} unfilled, so a key filled in never reaches the screen,
// and the answer covers just what was shown (choice 48); a local one's then names the variables its entry sets, names
// only, as a value may hold a key (choice 49), and a remote one's the variables its address and headers read, each once
// (choice 64). A command, argument or name that is empty or holds a space or a quote is shown in quotes, a quote in it as
// \", so where each one ends can be seen; all of it escaped. It says where a local server runs, before its command, and
// whether a remote one's headersHelper runs, after its address (8c-2a plan, Task 8; design, "A project's servers";
// choice 8).
export function serverQuestion(c: ServerConfig, sandbox: McpSandbox): string {
  const name = visible(c.name);
  const w = c.asWritten;
  const shown = (word: string) => (word === "" || /[\s"]/.test(word) ? `"${word.replaceAll('"', '\\"')}"` : word);
  if (!("command" in w)) {
    const read = [...new Set([w.url, ...Object.values(w.headers)].flatMap(variables))];
    const sends = read.length ? ` (sends ${read.map(shown).join(", ")})` : "";
    const at = `Connect to the MCP server "${name}" from this project's .mcp.json at ${visible(w.url + sends)}`;
    if (w.headersHelper === undefined) return `${at}? [y/n]`;
    if (!helperRuns(c, sandbox)) return `${at}, without its headersHelper? [y/n]`;
    return `${at}, running its headersHelper on this computer: ${visible(w.headersHelper)}? [y/n]`;
  }
  const vars = c.entry.kind === "stdio" ? Object.keys(c.entry.env) : [];
  const sets = vars.length ? ` (sets ${vars.map(shown).join(", ")})` : "";
  const where = sandbox
    ? ` inside the sandbox (${sandbox.kind === "live" ? "live link" : "copy"}, network ${sandbox.network})`
    : " on this computer";
  const command = visible([w.command, ...w.args].map(shown).join(" ") + sets);
  return `Start the MCP server "${name}" from this project's .mcp.json${where}: ${command}? [y/n]`;
}

// Each project server not yet answered for its entry as written, asked about one at a time, in the order the file gives
// them, its answer kept, a no too (choices 23 and 24). `answers` is called only when a project's server needs one, as
// reading the project's answers throws on a file it cannot read (answersFor). An answer that cannot be saved still holds
// for this launch, as answersFor keeps it before writing; `failed` gets its red line, and the launch goes on (choice 50).
// Only the servers that start in this sandbox are asked about, each answer kept for its setup, as Servers reads it
// (8c-2a plan, Task 8; choice 2 (b)).
export async function askServers(
  configs: ServerConfig[],
  sandbox: McpSandbox,
  answers: () => Answers,
  ask: (question: string) => Promise<boolean>,
  failed: (line: string) => void,
): Promise<void> {
  const project = configs.filter((c) => c.where === "project" && starts(c, sandbox));
  if (!project.length) return;
  const given = answers();
  for (const c of project) {
    const setup = answerSetup(c, sandbox);
    if (given.get(c.name, c.written, setup) !== undefined) continue;
    const yes = await ask(serverQuestion(c, sandbox));
    try {
      given.set(c.name, c.written, yes, setup);
    } catch (err) {
      failed(`Your answer for ${visible(c.name)} could not be saved (${visible(errorText(err), { tabs: true })}); Tachikoma asks again at the next launch.`);
    }
  }
}

// The launch's MCP lines, said once the bus has its listeners (release 8c plan, Task 9; "Lines this plan adds"): with the
// box's network off, once, that the host and remote servers are off (8c-2a plan, Task 6, choice 3); then in -p, each
// project server without a yes in the window, one answered no included, which is skipped (design, "A project's
// servers"; Task 9's spec review). `stays`: a loop carried on's line, after the one that advises --network.
export function mcpLines(servers: Servers, opts: { print: boolean; stays?: string }): string[] {
  const list = servers.list();
  const line =
    'MCP servers marked "host" and remote servers are off: the sandbox\'s network is off, and outside the box ' +
    "nothing keeps them off the web. Start with --network on to use them.";
  // With the allowed sites, the design's line 3 for host servers only; a remote one off says why in /mcp (8c-2b plan,
  // Step 9). The network off's line is its off state with no reason.
  const sites = 'MCP servers marked "host" are off: the sandbox\'s network is limited to its allowed sites.';
  const off = list.some((s) => s.state.is === "off" && s.state.reason === undefined)
    ? [line, ...(opts.stays === undefined ? [] : [opts.stays])]
    : list.some((s) => s.state.is === "off" && s.state.reason === HOST_OFF)
      ? [sites]
      : [];
  if (!opts.print) return off;
  const skipped = list
    .filter((s) => s.where === "project" && (s.state.is === "waiting for your yes" || s.state.is === "you said no"))
    .map((s) => `MCP server ${visible(s.name)} from .mcp.json was skipped: -p starts only the project's servers you said yes to in the window.`);
  return [...off, ...skipped];
}

// With -p nobody can approve them, so they are left out, and stderr names them.
export function headlessLeftOut(reached: Reached[]): string {
  const n = reached.length;
  return `note: ${n} instruction file${n === 1 ? "" : "s"} from outside the project left out, since nobody can approve ${n === 1 ? "it" : "them"} in -p mode: ${reached.map((r) => `${visible(r.path)}, ${visible(r.how)}`).join("; ")}`;
}

// Release 8a plan, choice 11: parseArgs cannot take an optional value, so a -r or --resume that is last, or followed by
// another option, is given an empty value, which means "show the list".
export const resumeArgs = (args: string[]): string[] =>
  args.flatMap((a, i) => ((a === "-r" || a === "--resume") && (args[i + 1] ?? "-").startsWith("-") ? [a, ""] : [a]));

const NEEDS_TERMINAL = "tachi --resume needs a terminal to list sessions; give it a session's id or name.";
// Approved by the user, 2026-11-07 (release 8a final review): a resume's line when the saved system prompt was made under
// another sandbox setting (resumed), and -r's when more than one session has the name it was given.
const SANDBOX_CHANGED = "The sandbox setting has changed since this session was saved, so the model is told this launch's shell and project folder";
const SHARED_NAME = (n: number, name: string) => `${n} sessions are named ${name}; give one's id instead (tachi --resume lists them in a terminal).`;
// Approved by the user with the system prompt plan (choice 2 (c)): a resume's line when the box's mode or network
// changed, and when a session saved in the sandbox before they were recorded is opened in the sandbox (resumed).
const SETUP_CHANGED =
  "The sandbox's setup has changed since this session was saved, so the model is told this launch's setup";
const SETUP_UNKNOWN =
  "This session was saved before Tachikoma recorded the sandbox's mode and network, so the model is told this " +
  "launch's setup";

// Which saved session a launch opens (release 8a design, "Resuming"; plan, choices 9, 11 and 12): `-c` the newest, with
// -p the newest -p run; `-r <id or name>` that one, or the list of the sessions a name belongs to; `-r` alone the list,
// which leaves -p runs out. The list needs a terminal; without one, or with -p, an id or a name is needed.
export function chooseSession(
  dir: string,
  o: { continue?: boolean; resume?: string; print: boolean; terminal: boolean },
): { id: string } | { list: Row[]; name?: string } | { fail: string } {
  if (o.resume === "") {
    if (!o.terminal) return { fail: NEEDS_TERMINAL };
    const list = listSessions(dir, { print: false });
    return list.length ? { list } : { fail: "No saved sessions in this folder." };
  }
  if (o.resume !== undefined) {
    const found = findSession(dir, o.resume);
    // An id whose file the list leaves out, as it cannot be read, is opened, so the launch says why (release 8a design,
    // "When something goes wrong"). It is found among the folder's own names, as a file, so no path or link can lead
    // elsewhere.
    if (!found && entryOf(dir, `${o.resume}.jsonl`)?.isFile()) return { id: o.resume };
    if (!found) return { fail: `No session named or numbered ${o.resume} in this folder; tachi --resume lists them.` };
    if (!Array.isArray(found)) return { id: found.id };
    return o.terminal ? { list: found, name: o.resume } : { fail: SHARED_NAME(found.length, o.resume) };
  }
  // listSessions with `print` lists every session, so the -p runs are picked out (choice 9).
  const newest = listSessions(dir, { print: o.print }).find((r) => r.print === o.print);
  return newest ? { id: newest.id } : { fail: "No saved session to continue in this folder." };
}

// A session opened for this window: the conversation for Session.load; the grey lines to say, one that names the session
// cut to the screen's width; the lines for the model about subagents whose answers were lost and background commands
// that had not ended, which go into its next request as waiting text does, with `reported` to call once they have been
// handed out; and its lock's release. `built`: its system prompt is the one just built, a new session's always, a resumed
// one's when the setup, the memory line or the -p line changed, so the launch fires InstructionsLoaded only then
// (release 8e plan, step 15; Q26; release 12a plan, step 26). `interrupted`: the lines for the user about its
// interrupted restores, kept apart from `lines`, which /branch never shows, with `shown` to call as soon as they are
// shown, without waiting for a prompt, which marks each said, so it is said once (release 9 plan, step 15; Q17 (a)).
export interface Opened {
  conversation: Conversation;
  lines: { text: string; oneLine?: boolean }[];
  lost: string[];
  reported: () => void;
  interrupted: string[];
  shown: () => void;
  release: () => void;
  built: boolean;
}

// A new session's transcript, its start line first, then its name, then its lock (release 8a plan, choices 4 and 8).
// The start line makes the sessions folder private, so the folder is there before the lock's file is made in it. When it
// cannot be written, the session goes on unsaved and takes no lock; Session.load says so in the "Saving fails" line.
// It records the launch's date and setup, `box` too, so an older Tachikoma still reads the sandbox setting, and the
// conversation starts having told the model them (system prompt plan, Task 6; decision 4). `locked`: whether its lock was
// taken, which a loop does not start without (release 13a plan, step 14).
export function newSaved(
  dir: string,
  start: Omit<Extract<Line, { t: "start" }>, "t" | "at" | "v" | "box" | "date" | "setup"> & {
    date: string;
    setup: Setup;
  },
  name?: string,
): Opened & { locked: boolean } {
  const { file, pictures } = sessionPaths(dir, start.id);
  const transcript = new Transcript(file, pictures);
  transcript.write({ t: "start", v: 1, ...start, box: start.setup.sandbox !== "off" });
  if (name) transcript.write({ t: "name", name });
  const lock = transcript.failed ? null : openSession(dir, start.id);
  const conversation = {
    id: start.id,
    messages: [],
    system: start.system,
    transcript,
    prompts: [],
    numbers: [],
    calls: [],
    nextPicture: 1,
    nextTask: 1,
    tools: start.tools,
    told: { date: start.date, setup: start.setup },
  };
  return {
    conversation, lines: [], lost: [], reported: () => {}, interrupted: [], shown: () => {}, release: () => lock?.release(), built: true,
    locked: lock !== null,
  };
}

// The reason a copy is not made when its new id's lock is held. Approved by the user, 2026-11-06.
const LOCK_HELD = "its lock could not be taken";

// A saved session opened and read, before anything of the launch starts, so one that cannot be read starts nothing
// (release 8a design, "When something goes wrong"; plan, Task 6). `copied`: a copy was opened as another window holds it.
// `keptCopy`: the line about its loop's kept copy, when there is one to say (keptCopyLine).
export interface Saved {
  id: string;
  transcript: Transcript;
  read: Read;
  copied: boolean;
  keptCopy: string | undefined;
  release: () => void;
}

// The lock of the loop a session belongs to, tried once and before the session's own (release 13a plan, R4): undefined
// when it belongs to none, and then nothing of a loop's is made.
const takeLoop = (dir: string, id: string) => (hasLoop(dir, id) ? makeAndTake(lockFolder(loopsBeside(dir), id)) : undefined);

// The line for a loop's own conversation, no copy of it, the loop's lock held, when it is an unfinished until-done loop
// whose kept copy is still there: the session does not use it (release 13a, the plan of its part 2b, piece 16). The line is
// a help, never a reason to refuse, so a loop or a copy that cannot be read or reached gives none.
function keptCopyLine(dir: string, id: string): string | undefined {
  const loops = loopsBeside(dir);
  const loop = readById(loops, id);
  if (typeof loop !== "object" || !("state" in loop) || loop.state !== "unfinished") return undefined;
  if (!("until" in loop.start.repeat) || loop.start.options.sandbox !== "copy") return undefined;
  try {
    return typeof copyOfLoop(path.dirname(path.dirname(loops)), loops, id) === "object" ? keptCopyNotUsed(id) : undefined;
  } catch {
    return undefined;
  }
}

// A saved session opened under its lock, or a copy of it when another window holds it or `fork` asks for one, the copy's
// lock taken too (release 8a design, "Resuming" and "Names, branches and export"; plan, choice 8). A torn last line is
// mended under the lock before anything is added ("When something goes wrong"). A session that cannot be read is
// refused in the "could not be read" line, a copy that cannot be made in the "could not be copied" one (user,
// 2026-11-06), the lock let go and a copy made for it removed. The copy's lock is taken before anything of it is
// written. A cleanup that fails leaves the leftover to the sweep and the problem as it was. `copy` is the copy's id; it
// exists for the tests, as copySession's does.
// A loop's session is opened under its loop's lock too, let go with the session's own and wherever the opening fails;
// while another holds it, nothing is opened or copied (release 13a plan, step 14). A copy belongs to no loop, so the
// loop is let go before one is made. `loop`: the name of the loop whose own resume opens its session, holding the
// loop's lock itself: a session open elsewhere is then refused, never copied.
export function openSaved(
  dir: string,
  id: string,
  o: { fork: boolean; copy?: string; loop?: string },
): Saved | { problem: string } {
  const source = sessionPaths(dir, id).file;
  const unread = (why: string) => ({ problem: `${source} could not be read as a session (${why}).` });
  let lock: { release: () => void } | null = null;
  let letLoopGo = () => {};
  let ofLoop = false;
  try {
    privateDir(dir); // before the lock's file is made there
    if (!o.fork && o.loop === undefined) {
      const folder = lockFolder(loopsBeside(dir), id);
      const loop = takeLoop(dir, id);
      if (loop === "busy") return { problem: sessionInUse(readHolder(folder)) };
      if (loop) {
        ofLoop = true;
        writeHolder(folder, "an open session");
        // The note is emptied while the lock is still held, and once only: a later holder's note is not this one's to empty.
        letLoopGo = () => {
          letLoopGo = () => {};
          writeHolder(folder);
          loop.release();
        };
      }
    }
    if (!o.fork) lock = openSession(dir, id);
  } catch (err) {
    letLoopGo();
    return unread(errorText(err));
  }
  const release = () => {
    lock?.release();
    letLoopGo();
  };
  let open = id;
  if (!lock) {
    if (o.loop !== undefined) return { problem: sessionOpen(o.loop) };
    letLoopGo();
    open = o.copy ?? randomUUID();
    const copied = (why: string) => ({ problem: `${source} could not be copied (${why}).` });
    try {
      lock = openSession(dir, open);
      if (!lock) return copied(LOCK_HELD);
      copySession(dir, id, open);
    } catch (err) {
      lock?.release();
      return err instanceof Unreadable ? unread(err.message) : copied(errorText(err));
    }
  }
  const { file, pictures } = sessionPaths(dir, open);
  const transcript = new Transcript(file, pictures);
  let read: Read | { problem: string };
  try {
    transcript.mend();
    read = readTranscript(file, pictures);
  } catch (err) {
    release();
    throw err;
  }
  if ("problem" in read) {
    release();
    if (open === id) return read;
    try {
      removeSession(dir, open);
    } catch {}
    return { problem: read.problem.replace(file, () => source) }; // the session asked for, not the copy just removed
  }
  const keptCopy = ofLoop && open === id ? keptCopyLine(dir, id) : undefined;
  return { id: open, transcript, read, copied: open !== id && !o.fork, keptCopy, release };
}

// Whether a saved conversation's prompt gives way to this launch's (resumed): its setup differs from the launch's,
// `rebuilt`; or, the second cause, kept apart from the setup (8d plan, step 27; Q21), memory is on at this launch, its
// prompt holding the memory line, and the saved prompt does not hold it, or the other way round, `remembered`; or, the
// third, the -p line in one of the two prompts only, so a window never sends it and a -p run always does,
// `unattended` (release 12a plan, step 26; A20). The saved setup's format is unchanged, so a session saved before 8d
// counts as one without the memory line, and one saved before 12a as one without the -p line. A rewind's check of the
// conversation it leaves uses the same rule (release 9 plan, step 5).
function promptChange(
  saved: { setup: Known; system: string },
  prompt: { setup: Setup; full: string },
): { rebuilt: boolean; remembered: boolean; unattended: boolean } {
  const rebuilt = !sameSetup(saved.setup, prompt.setup);
  const remembered = saved.system.includes(MEMORY_LINE) !== prompt.full.includes(MEMORY_LINE);
  const unattended = saved.system.includes(UNATTENDED_LINE) !== prompt.full.includes(UNATTENDED_LINE);
  return { rebuilt, remembered, unattended };
}

// The conversation a saved session's lines give under `system`, as a resume and a rewind's read back take it (release 9
// plan, step 5), with whether a reply's own content was left out under the tools saved last (`dropped`).
function conversationOf(
  id: string,
  read: Read,
  transcript: Transcript,
  system: string,
): { conversation: Conversation; dropped: boolean } {
  const { messages, dropped } = read.withTools(read.tools, system);
  const conversation: Conversation = {
    id,
    messages,
    system,
    transcript,
    prompts: read.prompts,
    numbers: read.numbers, // each prompt's, so the next is numbered after them (release 9 plan, step 3)
    calls: read.calls,
    nextPicture: read.nextPicture,
    nextTask: read.nextTask,
    loaded: read.loaded, // a resume's and /branch's (release 8c plan, choice 41)
    asked: read.asked, // so its rows fold as they did live (Task 15)
    tools: read.tools, // the tools saved last, which its replies were made under (Task 6b's quality review; choice 46)
    told: read.told, // what the model was told, for the notes (system prompt plan, Task 6)
    unsaved: read.unsaved, // the turns not yet saved, which the session hands to the saver (8d plan, step 22)
    lastTurn: read.lastTurn, // so a typed turn is numbered after every turn it holds (PR #26 review, finding 2)
  };
  return { conversation, dropped };
}

// How readTranscript's problem names its reason: "<file> could not be read as a session (<reason>)."
const UNREAD = " could not be read as a session (";
// The reason in readTranscript's problem, for Q14's line (release 9 plan, step 5); a problem worded otherwise, whole.
export const unreadReason = (problem: string): string => {
  const at = problem.indexOf(UNREAD);
  return at < 0 || !problem.endsWith(").") ? problem : problem.slice(at + UNREAD.length, -").".length);
};

// A saved session made this window's, once the launch's lead and tools are known (release 8a design, "Resuming"; plan,
// choice 4). It writes `-n`'s name; a `lead` line when this launch leads with another model, so the next resume opens
// with it; no `tools` line, which the session's first request writes when its tools differ from those the history was
// last saved under, so a reply is sent with its thinking only under its own tools (release 8c plan, choice 46). Once
// the lost lines have been handed to the model (`reported`), each one told is marked, so it is reported once (user,
// 2026-11-06: "Report once"): a subagent by a `lost` line in its own file, a command that had not ended by a
// `command-ended` line in this session's transcript (background commands plan, choice 15). A session saved under
// another setup than this launch's, `prompt.setup`, has a system prompt naming another shell and project root, or
// another sandbox mode or network, so this launch's, `prompt.full`, takes its place and is written in a `system` line
// with the setup, the replies keeping their thinking only under it (release 8a final review, user, 2026-11-07:
// "Rebuild it", "Save the setting"). The setup is compared, the sandbox setting and its network (system prompt plan,
// Task 6), not the prompt, whose root is the folder as typed. A -p run opened in the window becomes a session as any
// other, in -c and the list (same: "Becomes normal").
export function resumed(
  s: Saved,
  o: { tools: ToolSpec[]; lead: string; name?: string; prompt: { setup: Setup; full: string }; interactive: boolean },
): Opened {
  const { read, transcript } = s;
  if (o.name) transcript.write({ t: "name", name: o.name });
  if (o.lead !== read.lead) transcript.write({ t: "lead", lead: o.lead });
  const { rebuilt, remembered, unattended } = promptChange(read, o.prompt);
  const built = rebuilt || remembered || unattended;
  if (built) {
    const box = o.prompt.setup.sandbox !== "off";
    transcript.write({ t: "system", system: o.prompt.full, box, setup: o.prompt.setup });
  }
  if (o.interactive && read.print) transcript.write({ t: "interactive" });
  const system = built ? o.prompt.full : read.system;
  // Each in the subagents folder, as tasks.ts names a subagent's file, made inside the private sessions folder; an id
  // from the file is used only when it is one Tasks gives, so no line can lead the write elsewhere.
  // A command's ending goes into the session's own transcript, a fork's or a branch's copy included, as its command line
  // is there; its id names no file, so any id is written (background commands plan, choice 15).
  const reported = () => {
    for (const u of read.unfinished) {
      if (u.kind === "command") {
        transcript.write({ t: "command-ended", id: u.id, state: "lost" });
        continue;
      }
      if (!/^t\d+$/.test(u.id)) continue;
      const file = path.join(pathsOf(transcript.file).subagents, `${u.id}.jsonl`);
      new Transcript(file, transcript.pictures, { inherits: true }).write({ t: "ended", state: "lost" });
    }
  };
  // The history under the tools it was last saved under, which hold tool_search and the MCP tools once a request has
  // offered them: an Anthropic reply made under others or another system prompt goes without its thinking here, and the
  // session's first request leaves out the rest's when its own tools differ, writing its tools line then (release 8c
  // plan, Task 9; choice 46). Its line is said only when Tachikoma's own tools changed, for a reply the session would send
  // without its thinking, Anthropic's (session.ts, #kept); a changed set of MCP tools says nothing, as servers come and go.
  const { conversation, dropped } = conversationOf(s.id, read, transcript, system);
  const { messages } = conversation;
  const own = (tools: ToolSpec[]) => madeUnder("", tools.filter((t) => t.name !== SEARCH && !t.name.startsWith("mcp__")));
  const ownChanged = own(read.tools) !== own(o.tools);
  const otherTools = ownChanged && messages.some((m) => m.native?.provider === "anthropic");
  // Which words say why the prompt was rebuilt (system prompt plan, choice 2): the sandbox went on or off; the box's
  // mode or network changed; or a session saved before the setup was recorded, whose earlier mode and network are not
  // known, opened in the sandbox.
  const why =
    (read.setup.sandbox === "off") !== (o.prompt.setup.sandbox === "off")
      ? SANDBOX_CHANGED
      : read.setup.sandbox === "on"
        ? SETUP_UNKNOWN
        : SETUP_CHANGED;
  const lines = [
    ...(s.copied ? [{ text: "Opened a copy: that session is open in another window." }] : []),
    { text: `Resumed: ${o.name || read.name || read.firstPrompt?.split(/\r?\n/)[0] || s.id}.`, oneLine: true },
    ...(s.keptCopy ? [{ text: s.keptCopy }] : []),
    ...(read.damaged ? [{ text: `${read.damaged} damaged lines of this session were skipped.` }] : []),
    // Said at the resume that changed the setting, its thinking part only when a reply had the provider's own content to
    // leave out; a later resume leaves out the same replies' thinking without a word (user, 2026-11-07: "Only at the
    // change").
    // Memory, alone or with the -p line: the tools line, when the rebuild left thinking out (`dropped`), as the history
    // has already lost the content the tools' check looks for (Q21). The -p line alone: the same line only when
    // thinking was left out and Tachikoma's own tools as saved differ from this launch's, which W59 makes true of a
    // move between -p and a window; nothing otherwise, rather than something untrue (release 12a plan, step 26; A20).
    ...(rebuilt
      ? [{ text: why + (dropped ? ", and its earlier replies are sent without their thinking." : ".") }]
      : (remembered ? dropped : unattended ? dropped && ownChanged : otherTools)
        ? [{ text: "The tools have changed since this session was saved, so its earlier replies are sent without their thinking." }]
        : []),
  ];
  return {
    conversation,
    lines,
    // A command cut as every first line naming one cuts it (background commands plan, choice 24).
    lost: read.unfinished.map((u) =>
      u.kind === "command"
        ? `Command ${u.id} (${headCommand(u.command)}) had not ended when the session ended; it is not running in this session.`
        : `Subagent ${u.id} (${u.description}) had not finished when the session ended; its answer was lost.`,
    ),
    reported,
    // Each interrupted restore said, one naming no file to put back having nothing to say, and each marked said into
    // this session's own file once shown, a fork's or a branch's copy included, whose restoring line names the original
    // session's folder (release 9 plan, step 15; Q17 (a)).
    interrupted: read.interrupted.flatMap(({ n, files: [first, ...rest], folder }) =>
      first === undefined ? [] : [REWIND_WORDS.interrupted(n, [first, ...rest], folder)],
    ),
    shown: () => {
      for (const { id } of read.interrupted) transcript.write({ t: "restore-reported", id });
    },
    release: s.release,
    built,
  };
}

// The line when a resumed session's saved lead cannot be made, so `instead` leads (release 8a plan, choice 13): at the
// launch and at /resume's pick.
export const leadGone = (saved: string, err: unknown, instead: string) =>
  `The session's lead, ${saved}, is not set up (${errorText(err)}); ${instead} leads instead.`;

// The saved sessions a window opens (release 8a plan, Task 7): its sessions folder, what a new session's start line holds
// besides its id, lead and system prompt, the launch's system prompt for a resumed one (resumed), and the session open
// now, with its lock and the lines about its lost subagents still to hand the model. /clear, /resume and /branch open
// the next session as the launch does, and once the window has switched to it, the last one's lock is let go and its
// lost lines dropped, so they never reach the new conversation.
export class WindowSessions {
  #open: Opened | undefined;
  #lost: string[];
  // The window's clean-ups of interrupted restores still running, by session folder, the launch's among them, so a
  // later one of the same folder reuses it (tidyOpened; release 9 plan, step 18's round 3 re-check).
  readonly tidying = new Map<string, Tidying>();

  // `place`: the launch's, as the store marks it (placeOf), where /resume and /branch clear the leftovers of a session
  // they open with an interrupted restore, as the launch clears its own (release 9 plan, step 18: the user's answer).
  // `start.tools`: the tools offered at the moment a session is opened, which search changes during the window
  // (release 11 plan, step 16; 2b item 39).
  constructor(
    readonly dir: string,
    readonly start: { project: string; version: string; tools: () => ToolSpec[] },
    readonly prompt: { setup: Setup; full: string },
    open?: Opened,
    readonly place?: string,
    // The merge lock those clean-ups, and the launch's, run inside (tidyOpened; release 12b plan, step 17's review).
    readonly locked?: ToolContext["locked"],
    // Told once the window has switched to a session (switched): the lead's places among kept writer copies follow it
    // (cli.tsx; writer.ts, leadKept; Codex's review of release 12b, answer 130).
    readonly told?: (next: Opened) => void,
  ) {
    this.#open = open;
    this.#lost = [...(open?.lost ?? [])];
  }

  // The lost lines, once, for the model's next request, as waiting text goes; their subagents and commands are then
  // marked reported.
  lost(): string[] {
    const now = this.#lost.splice(0);
    if (now.length) this.#open?.reported();
    return now;
  }

  // /clear's session: a new one under a fresh id, as the launch starts one, its start line recording the fresh prompt's
  // date and setup, or the window's setup when the session found none (system prompt plan, Task 8).
  fresh(lead: string, fresh: { system: string; date: string; setup?: Setup }): Opened {
    const { project, version } = this.start;
    const begin = { id: randomUUID(), project, version, tools: this.start.tools(), lead, print: false,
      system: fresh.system };
    return newSaved(this.dir, { ...begin, date: fresh.date, setup: fresh.setup ?? this.prompt.setup });
  }

  // /resume's pick, opened as the launch opens it, a copy when another window holds it. `lead` is given the session's
  // saved lead and says which leads it now: one that differs from the saved one is written into it, as the launch writes
  // it.
  resume(id: string, lead: (saved: string) => string): Opened | { problem: string } {
    const s = openSaved(this.dir, id, { fork: false });
    if ("problem" in s) return s;
    try {
      return resumed(s, { tools: this.start.tools(), lead: lead(s.read.lead), prompt: this.prompt, interactive: true });
    } catch (err) {
      s.release(); // the window lives on, so nothing it just opened may stay held (release 13a plan, step 14's review)
      throw err;
    }
  }

  // /branch's copy of the session open now, named, its lock taken before it is written, as --fork-session's is.
  branch(id: string, lead: string, name: string): Opened | { problem: string } {
    const s = openSaved(this.dir, id, { fork: true });
    if ("problem" in s) return s;
    try {
      return resumed(s, { tools: this.start.tools(), lead, name, prompt: this.prompt, interactive: true });
    } catch (err) {
      s.release(); // as /resume's
      throw err;
    }
  }

  // A rewind's two reads of the session's file, `t` the session's own transcript (release 9 plan, step 5), writing
  // nothing. Before its line is written: the window's system prompt and setup, to go inside the line (assumption 18),
  // when the conversation rewound to before prompt `n` would be under a prompt a resume gives way to the window's
  // (promptChange); none when it would not, for a number not listed, or when the file cannot be read, as the read back
  // after the line then gives the window's prompt by the same rule.
  rewindPrompt(t: Transcript, n: number): { system: string; setup: Setup } | undefined {
    const read = readTranscript(t.file, t.pictures);
    const was = "problem" in read ? undefined : read.inForce(n);
    if (!was) return undefined;
    const { rebuilt, remembered, unattended } = promptChange(was, this.prompt);
    return rebuilt || remembered || unattended ? { system: this.prompt.full, setup: this.prompt.setup } : undefined;
  }

  // After it: the file read again, its conversation as a resume builds one (resumed), under the transcript `t` itself, and
  // nothing written, no name, lead, system or interactive line, nor any "Resumed" line. `reason`: why it could not be
  // read, for Q14's line.
  reread(t: Transcript): Conversation | { reason: string } {
    const read = readTranscript(t.file, t.pictures);
    if ("problem" in read) return { reason: unreadReason(read.problem) };
    const { rebuilt, remembered, unattended } = promptChange(read, this.prompt);
    const system = rebuilt || remembered || unattended ? this.prompt.full : read.system;
    return conversationOf(path.basename(t.file, ".jsonl"), read, t, system).conversation;
  }

  // The window has switched to `next`: the last session's lock is let go (release 8a plan, choice 8).
  switched(next: Opened): void {
    this.#open?.release();
    this.#open = next;
    this.#lost = [...next.lost];
    this.told?.(next);
  }

  // The window has closed: its session's lock is let go then, as at /clear.
  release(): void {
    this.#open?.release();
  }
}

// A shortening's system prompt (release 8a plan, choice 3): the launch's own first part, and the instruction files read
// again. A file outside the project goes in only when the launch's question allowed it; one not asked about then is left
// out without asking (user, 2026-11-06: "Re-read, reuse launch's answer"). `asked` holds the launch's answer for each
// path it asked about, or is "all" in never mode, where the launch read them without asking. The lead's first lines are
// built again with that day's date and the setup as found then (system prompt plan, Task 8; design, "The date"). The files
// put in come back beside the prompt, for InstructionsLoaded once it is the conversation's (release 8e plan, step 15).
export function systemAgain(
  first: (date: string, setup?: Setup) => string,
  where: Where,
  asked: ReadonlyMap<string, boolean> | "all",
): (date: string, setup?: Setup) => Promise<{ system: string; files: InstructionFile[] }> {
  return async (date, setup) => {
    const again = await readInstructions(where, async (reached) => asked === "all" || reached.every((r) => asked.get(r.path) === true));
    return { system: [first(date, setup), again.text].filter(Boolean).join("\n\n"), files: again.read };
  };
}

// The lead's session and the window's pictures, made together, so the session's loads raise the one counter the screen
// numbers pictures by: with two, a picture made after a resume could take a saved one's number, and its line would then
// point at the old picture's file (release 8a plan, choice 5).
// The store of the lead's file copies (release 9 plan, step 12), over the launch's workspace: the window's alone (Q7
// (a)), and only while fileCheckpointingEnabled, read at the launch (Q3 (a)), is not false (step 2). Its place, which
// each prompt's line is marked with and step 11 compares exactly, is the launch's: "off" (the real folder), "live" (the
// box's live mode) or copy mode's copy, by the launch's id, as a copy is made afresh at each launch (release 9 design,
// "What is kept"). The marks are kept as these short names; the words the window shows for them are step 19's.
export function checkpointsOf(o: { interactive: boolean; enabled: boolean | undefined; sandbox: Sandbox; launch: string; workspace: Workspace }):
  Checkpoints | undefined {
  if (!o.interactive || o.enabled === false) return undefined;
  return new Checkpoints(o.workspace, placeOf(o.sandbox, o.launch));
}

// The launch's place, as the store marks it, also for an interrupted restore's clean-up where there is no store: -p, or
// the setting off (release 9 plan, step 15's review, the user's choice).
export const placeOf = (sandbox: Sandbox, launch: string) => (sandbox === "copy" ? `copy ${launch}` : sandbox);

// A clean-up of the leftovers in a session's folder, as tidyOpened gives one.
export type Tidying = { ended: Promise<void>; stop: () => void };

// The clean-up of an opened session's interrupted restore (release 9 plan, step 15's review; step 18): the leftovers of
// its swaps still in flight in `place` removed through the workspace (step 10's proposal (a); restore.ts), started at
// once, with a stop for Esc (step 15's re-check, the user's choice (a)); none without a notice. A copy made by
// --fork-session or /branch is given its `original`, whose leftovers are removed too, as its notice names the
// original's restore and the copy's own folder holds none (step 18's review, the user's choice). `lock`: the launch's
// --fork-session, whose copy holds no lock on the original, so the original's are removed only under its lock, taken
// for the clean-up and let go when it ends, and left to a window that holds it, as a plain -r leaves them (step 18's
// round 3 re-check, the user's choice); /branch's original is the window's own. `running`: the window's clean-ups by
// folder, one still running for a folder being reused, so one runs per record (the same re-check). `stop` stops all
// of it. `locked`: the project folder's merge lock Restore code takes, each clean-up run inside it, as a Restore under
// way in another window cannot be told from a crash's leftovers (release 12b plan, step 17's review, answers 36 and 38);
// a stop while it waits, or a lock that cannot be taken, ends it with nothing done, the leftovers left for a later run.
// The leftovers of an `original` that belongs to a loop are removed only under the loop's lock too, /branch's included,
// tried before the original's own (release 13a plan, R4).
export function tidyOpened(
  opened: Opened,
  o: {
    dir: string;
    place: string;
    workspace: Workspace;
    original?: string;
    lock?: boolean;
    running?: Map<string, Tidying>;
    locked?: ToolContext["locked"];
  },
): Tidying | undefined {
  if (!opened.interrupted.length) return undefined;
  const tidy = (id: string): Tidying => {
    const folder = path.dirname(sessionPaths(o.dir, id).pictures);
    const was = o.running?.get(folder);
    if (was) return was;
    const stop = new AbortController();
    const clear = () => clearLeftovers(folder, o.place, o.workspace, stop.signal);
    const ended = o.locked ? o.locked(clear, stop.signal).catch(() => {}) : clear();
    const now: Tidying = { ended, stop: () => stop.abort() };
    o.running?.set(folder, now);
    void now.ended.then(() => o.running?.get(folder) === now && o.running.delete(folder));
    return now;
  };
  const parts = [tidy(opened.conversation.id)];
  if (o.original !== undefined && o.original !== opened.conversation.id) {
    let loop: ReturnType<typeof takeLoop> = "busy";
    let lock: { release: () => void } | null = null;
    try {
      loop = takeLoop(o.dir, o.original);
      if (loop !== "busy") lock = o.lock ? openSession(o.dir, o.original) : { release: () => {} };
    } catch {} // a lock that cannot be taken counts as held
    const release = () => {
      lock?.release();
      if (loop !== "busy") loop?.release();
    };
    if (lock) {
      const part = tidy(o.original);
      void part.ended.then(release);
      parts.push(part);
    } else release();
  }
  return { ended: Promise.all(parts.map((p) => p.ended)).then(() => {}), stop: () => parts.forEach((p) => p.stop()) };
}

export function leadSession(opts: Omit<SessionOptions, "pictures">): { session: Session; pictures: Pictures } {
  const pictures = new Pictures();
  return { session: new Session({ ...opts, pictures }), pictures };
}
