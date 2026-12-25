import { EventEmitter } from "node:events";
import type { MemoryState } from "../memory/memory.js";
import type { SearchState } from "../search/search.js";
import type { Offer } from "../skills/offer.js";
import type { TodoItem } from "../tools/todo.js";
import type { LimitKind } from "./budget.js";
import type { Message, Usage } from "./types.js";

export interface ErrorEvent {
  // "fallback": a refusal another model rescued; "judge": the judge's request failed (release 7 plan, Task 9); "saving":
  // the session's transcript could not be written, which stops nothing else (release 8a plan, Task 5); "shortening": a
  // conversation too long for the model could not be shortened, or was still too long once it was (Task 12); "hook": a
  // hook failed, which stops nothing (release 8b plan, choice 22); "mcp": an MCP server failed or stopped, or the project's
  // answers could not be read, which fails no -p run (release 8c plan, choice 26); "memory": long-term memory went off
  // or is failing, one row per change of state, which fails no -p run (8d plan, Q15); "search": search by meaning went
  // off, or a refresh of its index failed, one row each, handled in -p as memory's (release 11 plan, 2b item 19)
  kind: "tool" | "provider" | "refusal" | "max_tokens" | "fallback" | "judge" | "saving" | "shortening" | "hook" |
    "mcp" | "memory" | "search";
  attempted: string;
  message: string;
  lead: string;
  status?: number; // a provider's HTTP status, when its failure came with one (release 6 plan, choice 10)
  // A shortening's line after which the request was sent as it is (release 8a plan, Task 13: "Show the line, send anyway")
  sent?: true;
}

// Whether an error of this kind fails a -p run (cli.tsx).
// A judge that cannot be reached refuses one action, as a no does, and fails no run (release 7 plan, choice 65); nor
// does a transcript that cannot be saved (release 8a plan, Task 5), nor a shortening's line after which the request was
// sent as it is (Task 13): a later line that ends the turn has no mark, and still fails it. Nor does a hook that failed
// (release 8b design, "What the user sees"), nor an MCP server, nor the project's answers (release 8c plan, choice 26).
// Nor long-term memory: work never stops for memory (8d plan, Q15). Nor search, which is off rather than
// half-working (release 11 design).
const HARMLESS = ["tool", "fallback", "judge", "saving", "hook", "mcp", "memory", "search"];
export const failsRun = (e: ErrorEvent): boolean => !HARMLESS.includes(e.kind) && !(e.kind === "shortening" && e.sent);
// Whether it ends a loop that runs until a command passes, with -p (cli.tsx) and in the window (tui/app/loop.ts): the same,
// but for one that a subagent passed on, which names it (tasks.ts), as the lead is told of that and goes on.
export const failsTurn = (e: ErrorEvent): boolean => failsRun(e) && !/^t\d+: /.test(e.attempted);

// How a tool call ended. "declined": the user said no, the mode refused it, or a skill's disallowed-tools took the tool
// away (release 10 plan, step 11). "cancelled": the turn
// was stopped (Esc or Ctrl-C) while the call ran, waited at its question, or had not started.
export type ToolOutcome = "ok" | "failed" | "declined" | "cancelled";

export interface Events {
  message: [Message];
  // `task`: a subagent's, such as "t3"; `judge`: the judge's request (release 7 plan, choice 9); `summary`: a shortening's
  // summary request (release 8a plan, Task 12); `lesson`: the lesson ask's request (8d plan, step 26); `cost`: the cost in
  // dollars the reply reported (OpenRouter's), used in place of the list price (release 12a plan, step 11, A5)
  usage: [{ provider: string; usage: Usage; priceKnown?: boolean; task?: string; judge?: boolean; summary?: boolean;
    lesson?: boolean; cost?: number }];
  error: [ErrorEvent];
  lead: [string];
  // Each call the session takes up, as it runs; its result reaches the conversation with the others.
  "tool-start": [{ id: string; name: string; input: unknown }];
  "tool-end": [{ id: string; outcome: ToolOutcome }];
  todo: [TodoItem[]]; // the lead's new to-do list
  tasks: []; // a subagent started, changed or finished
  // A line for the user that is neither a failure nor the conversation, such as pictures left out. `failed`: it says why
  // the skill of a loop's round failed, which the window shows in red as a typed skill's, and nothing logs or counts as an
  // error (release 13a plan-stage2c, piece 15b).
  note: [line: string, failed?: boolean];
  shortened: [string]; // the history was shortened into one message; the summary (release 8a plan, Task 12)
  // A hook's grey line, such as its systemMessage (release 8b plan, choice 23). `named`: a subagent's line that names it
  // already, so Tasks passes it on without its id in front (the user's choice, 2026-11-09).
  "hook-note": [line: string, named?: true];
  // A hook with a statusMessage started (`running`) or ended, for the waiting line (release 8b plan, Task 12).
  "hook-status": [message: string, running: boolean];
  // An MCP grey line, such as a tool left out or a late server ready (release 8c plan, choice 26).
  "mcp-note": [line: string];
  // Long-term memory's state, at each change (8d plan, step 21).
  memory: [MemoryState];
  // Search by meaning's state, at each change (release 11 plan, step 13).
  search: [SearchState];
  // An offer of a skill, for the window to ask once it is free (release 10 plan, step 22b).
  offer: [Offer];
  // A spending limit stopped or refused work (release 12a plan, step 13; the form of the plan's section 3.10): `used` and
  // `max` are seconds, a count, or US dollars. The unknown path is reported as "cost", with the confirmed dollars.
  limit: [{ limit: LimitKind; used: number; max: number }];
}

// The session emits; the interface, status line, headless output and error log listen.
export class Bus extends EventEmitter<Events> {
  constructor() {
    super();
    // Node throws when an "error" event has no listener. Here an error event is a report, not a crash,
    // so a session that nobody is listening to must carry on.
    this.on("error", () => {});
  }
}
