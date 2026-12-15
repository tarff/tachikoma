import { randomUUID } from "node:crypto";
import { type Budget, BudgetRefusal } from "../core/budget.js";
import type { Bus } from "../core/bus.js";
import type { Mode } from "../core/permissions.js";
import type { Servers } from "../mcp/servers.js";
import type { Effort } from "../providers/anthropic.js";
import { type Combined, canBlock, combine, commandOf, decides, type Outcome, outcomeOf } from "./answer.js";
import { type Event, type Hook, type HooksConfig, matches } from "./config.js";
import { callHook, type Ran, runHook } from "./run.js";
import { agentType } from "./tools.js";

// The object a session fires events through (release 8b plan, Task 4): it picks the event's hooks, runs them at once,
// sends each the common fields in Claude Code's names, combines their answers, and says their failures and messages.
// What else an answer does is said by the caller that acts on it.

// `lead` names the model leading, which every error on the bus carries for the error log.
export interface Where {
  sessionId: () => string;
  transcript: () => string | undefined;
  root: string;
  mode: () => Mode;
  effort: () => Effort | undefined;
  lead: () => string;
  agent?: Agent;
}
// A subagent's own fields; `writes`: a writer, named general-purpose to hooks (release 12b plan, step 23).
interface Agent { id: string; transcript?: string; writes?: boolean }
// For Ctrl+O (release 8b plan, choice 24); `match`, what the event's matchers were matched against, names a tool hook's
// tool, for the line saying its updatedToolOutput was not used.
export interface Run { event: Event; hook: Hook; ran: Ran; outcome: Outcome; match?: string }

// Each mode under its nearest Claude Code name (release 8b design, "What a hook is sent").
export const MODE_NAMES: Record<Mode, string> = { ask: "default", project: "acceptEdits", auto: "auto", never: "bypassPermissions" };

// Claude Code's hooks reference, "Common fields": a hook's time limit is its timeout, or 600 s, or 30 s at UserPromptSubmit,
// and at PreModelSwitch and PostModelSwitch (release 8e design, "Time limits").
const LIMIT = 600;
const PROMPT_LIMIT = 30;
const SHORT: readonly Event[] = ["UserPromptSubmit", "PreModelSwitch", "PostModelSwitch"];
// The same: SessionEnd's hooks share 1.5 s, which a hook's own longer timeout raises, to 60 s at most.
const END_LIMIT = 1.5;
const END_MOST = 60;

// A hook's own time limit in seconds, as fire gives it; at SessionEnd, as when it runs alone, since a longer timeout among
// the hooks run with it raises their shared 1.5 s (fire). /hooks lists it (release 8b plan, "Lines this plan adds").
export const limitOf = (hook: Hook): number =>
  hook.event === "SessionEnd" ? Math.min(END_MOST, hook.timeout ?? END_LIMIT) : (hook.timeout ?? (SHORT.includes(hook.event) ? PROMPT_LIMIT : LIMIT));

// The events whose hooks' block keeps something from going ahead (release 12a plan, step 18; A16): a fire there that the
// budget controller refuses throws its refusal, for the caller to take as the budget's and never as a hook's. At every
// other event a refusal is as if no hook matched. ConfigChange asks quietly, as the events that cannot refuse do, since
// its line carries the reason and the limit's line is not said for it (W54; answers.md item 39).
const REFUSING: readonly Event[] = [
  "UserPromptSubmit", "UserPromptExpansion", "PreToolUse", "PreCompact", "PreSkillShellCommand", "PreModelSwitch", "ConfigChange"];
const quiet = (event: Event) => event === "ConfigChange" || !REFUSING.includes(event);

// What a fire matches its hooks against, whether all of them run, and whether it is outside a turn (Hooks.fire).
interface FireOptions {
  match?: string;
  every?: boolean;
  outside?: boolean;
}

// Two entries are the same hook when every field of the entry is (release 8b design, "Running a hook"; review,
// 2026-11-09, finding 3); its event, matcher and place are not fields of the entry.
const entry = (h: Hook) => JSON.stringify([h.command, h.mcp, h.args, h.shell, h.timeout, h.async, h.onFailure, h.statusMessage]);

// Whether `hook` runs at `event` for `match`; without one, only a hook that matches everything does. `every`: each of the
// event's hooks runs, whatever its matcher (release 8e design, "Matchers": another provider's model at the switch events).
const runsFor = (hook: Hook, event: Event, match?: string, every = false) =>
  hook.event === event && (every || (match === undefined ? "all" in hook.matcher : matches(hook.matcher, match)));

// Held by the lead's Hooks and every subagent's, so a live edit reaches them all, and a subagent, which has no prompt of
// its own, sends the lead's prompt id. `left` stops the async hooks still running as Tachikoma exits, a subagent's
// among them (stopAsync). `servers`: the MCP servers mcp_tool hooks call (useServers). `launched`: the window's first
// SessionStart, the launch's, has fired. `started`: told of each hook's command started (onCommand). `budget`: the
// launch's controller, asked before any hook runs (release 12a plan, step 18); `async`: the async hooks running now, each
// until it has ended and been heard (asyncEnded).
interface Shared {
  config: HooksConfig;
  promptId?: string;
  left: AbortController;
  servers?: Servers;
  launched?: boolean;
  started?: (event: Event) => void;
  budget?: Budget;
  async: Set<Promise<void>>;
}

// The runs of fires outside a turn, for the next lead turn to begin its list with (release 8e plan, step 4): `runs` those
// answered so far; `list` the list of the turn that began with them, which those answering later join too; `into` the
// runs they went back among when that turn's prompt started none (restoreRuns), or, after a load dropped that list, the
// next turn's (newTurn).
interface Next {
  runs: Run[];
  list?: Run[];
  into?: Next;
}

export class Hooks {
  #shared: Shared;
  #where: Where;
  #bus: Bus;
  #runs: Run[] = [];
  #next: Next = { runs: [] };
  #began?: Next; // the outside runs the list now shown began with, at beginTurn
  // A writer's own servers, which its mcp_tool hooks call in place of the lead's (for; release 12b plan, step 29).
  #servers?: Servers;

  constructor(config: HooksConfig, where: Where, bus: Bus, budget?: Budget) {
    this.#shared = { config, left: new AbortController(), async: new Set(), ...(budget && { budget }) };
    this.#where = where;
    this.#bus = bus;
  }

  // A live edit (Task 12), from the next fire on; a fire under way finishes with the hooks it began with.
  set(config: HooksConfig): void {
    this.#shared.config = config;
  }

  get config(): HooksConfig {
    return this.#shared.config;
  }

  // The window's MCP servers, which every mcp_tool hook calls, a subagent's too (release 8c plan, Task 8). Without them,
  // no server is running for one.
  useServers(servers: Servers): void {
    this.#shared.servers = servers;
  }

  // Told each time the lead's hook's command is started, with its event, as a command may write files (release 11 plan,
  // step 15; Q10 (iii)(a)): the lead session's word that files may have changed, given by cli.tsx. An mcp_tool hook
  // starts no command, and a subagent never counts, so neither tells anything.
  onCommand(started: (event: Event) => void): void {
    this.#shared.started = started;
  }

  // This turn's runs, each added once it has answered, an async hook's to the turn it started in, one fired outside a turn
  // to the next turn's (release 8e plan, step 4). A subagent's are its own, as Ctrl+O lists the lead's turn.
  get runs(): Run[] {
    return this.#runs;
  }

  // A new list of runs, at a load, so Ctrl+O lists exactly the runs of the turn it shows (Task 12's code review). A fire
  // under way adds its runs to the list it began with. The runs fired outside a turn stay apart for the next turn
  // (release 8e plan, step 4), those still to answer for a list this drops among them.
  newTurn(): void {
    this.#runs = [];
    if (this.#began) {
      delete this.#began.list;
      this.#began.into = this.#next;
      this.#began = undefined;
    }
  }

  // The new list of runs at each lead turn before its UserPromptSubmit, a turn of background answers alone too: the runs
  // fired outside a turn since the last began one, then `carried`, SessionStart's at a fresh conversation's first turn
  // (session.ts); one of those fires still to answer joins this list (release 8e plan, step 4).
  beginTurn(carried: readonly Run[] = []): void {
    const outside = this.#next;
    this.#next = { runs: [] };
    // The last turn's list is no longer shown: those of its outside runs still to answer join this one (step 4's review).
    if (this.#began) {
      delete this.#began.list;
      this.#began.into = outside;
    }
    this.#runs = [...outside.runs, ...carried];
    outside.list = this.#runs;
    this.#began = outside;
  }

  // `runs` the list again, as a prompt a UserPromptSubmit hook blocked starts no turn (session.ts); the runs fired outside a
  // turn that the list it replaces began with go back apart, before those fired since, and those of them still to answer
  // with them (release 8e plan, step 4).
  restoreRuns(runs: Run[]): void {
    const outside = this.#began;
    if (outside) {
      delete outside.list;
      outside.runs.push(...this.#next.runs);
      this.#next.into = outside;
      this.#next = outside;
      this.#began = undefined;
    }
    this.#runs = runs;
  }

  // Where a fire outside a turn puts its runs once they answer: among the next turn's, as #next is now (beginTurn).
  #outside(): (...runs: Run[]) => void {
    const at = this.#next;
    return (...runs) => {
      let next = at;
      while (next.into) next = next.into;
      next.runs.push(...runs);
      next.list?.push(...runs);
    };
  }

  // A subagent's: the same hooks, its own fields and bus. `root`: the folder its hooks run in and are sent as cwd, a
  // writer's copy's work/ with the sandbox off, or else the lead's (release 12b plan, step 23, choice 17). `servers`: a
  // writer's own, with the sandbox on, which its mcp_tool hooks call: its own copy of each box server, and the lead's host
  // and remote servers through them (Servers.writer; release 12b plan, step 29); without them, the lead's.
  for(agent: Agent, bus: Bus, root = this.#where.root, servers?: Servers): Hooks {
    const hooks = new Hooks(this.#shared.config, { ...this.#where, root, agent }, bus);
    hooks.#shared = this.#shared;
    hooks.#servers = servers;
    return hooks;
  }

  // Claude Code's name for the subagent these hooks are a subagent's, which its SubagentStart and SubagentStop are
  // matched on; none for the lead's.
  get agentType(): string | undefined {
    return this.#where.agent && agentType(this.#where.agent.writes);
  }

  // A new prompt_id for each prompt the user sends (release 8b design, "What a hook is sent").
  newPrompt(): void {
    this.#shared.promptId = randomUUID();
  }

  // No prompt_id, as before a launch's first prompt, once another conversation is loaded, so the SessionStart after it
  // is not sent the last one's (session.ts, load; the user's choice, 2026-11-10; final review).
  forgetPrompt(): void {
    delete this.#shared.promptId;
  }

  // As Tachikoma exits, once the -p run's work is done or the window's exit (cli.tsx): every async hook still running
  // is killed with all it started, as a stop kills a hook (run.ts), saying nothing, as the user has left; one fired
  // after is never started. Unstopped, its pipes and its time limit would keep Node running up to that limit (the
  // user's choice, 2026-11-10; final review). SessionEnd's own are waited for, so none of them is left by then.
  stopAsync(): void {
    this.#shared.left.abort();
  }

  // Answers once every async hook running now, a subagent's too, has ended by itself (or been stopped) and been heard; at
  // once when none runs (release 12a plan, step 18, for -p's soft block in step 19). Those started later are not waited for.
  asyncEnded(): Promise<void> {
    return Promise.all([...this.#shared.async]).then(() => {});
  }

  // Whether a fire of `event` with `match` would run any hook, without running one: the session gives a tool ctx.report
  // only when a hook after the call matches it (release 8b plan, Task 7).
  has(event: Event, match: string): boolean {
    const { hooks, off } = this.#shared.config;
    return !off && hooks.some((h) => runsFor(h, event, match));
  }

  // `match` is what the event's matchers are matched against: a tool's Claude Code name, SessionStart's source, and so
  // on. Without one only a hook that matches everything runs; UserPromptSubmit's and Stop's always do (config.ts). With
  // `every`, all of the event's hooks run (runsFor). `outside`: fired outside a turn, so its runs are listed with the next
  // lead turn, not the last (release 8e design, "What the user sees"; #outside).
  async fire(event: Event, fields: object, opts: FireOptions & { signal?: AbortSignal } = {}): Promise<Combined> {
    const { hooks, off } = this.#shared.config;
    // Claude Code skips mcp_tool hooks at the launch's SessionStart, without a line, as its servers are still connecting
    // (release 8c plan, choice 21): the window's first SessionStart, whatever its source, as -c, -r and --fork-session
    // launch with another (cli.tsx). The launch's InstructionsLoaded, fired before that SessionStart (cli.tsx), skips them
    // so too (release 8e plan, step 15; Q14).
    const launch = (event === "SessionStart" || event === "InstructionsLoaded") && !this.#shared.launched;
    if (event === "SessionStart") this.#shared.launched = true;
    const seen = new Set<string>();
    const picked = off ? [] : hooks.filter((h) => {
      if (!runsFor(h, event, opts.match, opts.every) || (launch && h.mcp)) return false;
      const key = entry(h);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (!picked.length) return combine(event, []);
    // The budget controller first, before any hook runs (release 12a plan, step 18): refused, the refusal at an event whose
    // hooks refuse an action, else as if none matched. Anything else it throws stops the hooks too.
    const { budget } = this.#shared;
    try {
      budget?.admit("hook", { optional: quiet(event) });
    } catch (err) {
      if (err instanceof BudgetRefusal && !REFUSING.includes(event)) return combine(event, []);
      throw err;
    }
    if (opts.signal?.aborted) throw new Error("Cancelled");
    // The controller's stop in force now, which every run below carries, as a stop of the turn: at a hard stop each
    // hook's command is killed with all it started, async hooks and those outside a turn too.
    const stop = budget?.signal;
    const input = this.#input(event, fields);
    const runs = this.#runs;
    const add = opts.outside ? this.#outside() : (...rs: Run[]) => void runs.push(...rs);
    // Read once, so a late async hook's failure names the model that led when it started, not one a /lead switch
    // put in since (Task 4's code review).
    const lead = this.#where.lead();
    // One limit for all of SessionEnd's hooks, which run at once, so it is the time they share (release 8b plan, Task 10); a
    // hook's own shorter timeout still ends it sooner (Task 10's code review).
    const shared = event === "SessionEnd" ? Math.min(END_MOST, Math.max(END_LIMIT, ...picked.map((h) => h.timeout ?? 0))) : undefined;
    const run = async (hook: Hook, given?: AbortSignal): Promise<Run> => {
      const signal = stop && given ? AbortSignal.any([given, stop]) : (stop ?? given);
      const limit = shared !== undefined ? Math.min(hook.timeout ?? shared, shared) : limitOf(hook);
      // The waiting line shows a statusMessage while its hook runs (release 8b design, "What the user sees"); an async hook
      // is not waited for, so it has none there.
      const status = hook.async ? undefined : hook.statusMessage;
      if (status !== undefined) this.#bus.emit("hook-status", status, true);
      if (!hook.mcp && !this.#where.agent) this.#shared.started?.(event);
      let ran: Ran;
      const working = budget?.work(); // working time while it runs (A14)
      try {
        // runHook adds commandEnv and CLAUDE_PROJECT_DIR; the folder is the project's root (release 8b plan, choice
        // 3), a writer's copy's with the sandbox off, which CLAUDE_PROJECT_DIR names then (release 12b plan, step 23).
        // An mcp_tool hook calls its server under the same limit (release 8c plan, Task 8), waiting for one still
        // starting only where its hooks can block (choice 21).
        ran = hook.mcp
          ? await callHook(hook.mcp, input, { servers: this.#servers ?? this.#shared.servers, limit, signal, wait: canBlock(event) })
          : await runHook(hook, input, { cwd: this.#where.root, env: process.env, limit, signal });
      } finally {
        working?.();
        if (status !== undefined) this.#bus.emit("hook-status", status, false);
      }
      // An async hook blocks nothing, so its failure stays a failure, to be said: onFailure "continue" turns off both ways
      // outcomeOf makes one a block, onFailure "block" and a shell on Windows without Git Bash (Task 4's spec review).
      const outcome = outcomeOf(event, hook.async ? { ...hook, onFailure: "continue" } : hook, ran);
      return { event, hook, ran, outcome, ...(opts.match !== undefined ? { match: opts.match } : {}) };
    };
    // An async hook is started and left, and a stop of the turn does not end it; its answer is read only to say a failure
    // (release 8b plan, choice 5), or that it asked to stop or to block, which it cannot: whatever combine would take as a
    // sync hook's stop or block, the stop winning as there (the user's choices, 2026-11-09). SessionEnd alone waits for its
    // async hooks too, within its shared limit, as Tachikoma is ending: none is left running then, and no failure line is
    // lost (Task 10's code review, following the user's choices for the window's exit); being waited for, they are stopped
    // with the rest, as a switch's Esc stops them (the user's choice, 2026-11-09: "Esc stops it"). The others are
    // stopped as Tachikoma exits (stopAsync), their Cancelled heard here, never an unhandled rejection.
    // At the new events whose hooks decide, an allow, deny, ask, rewrite or retry is said in the block's line too
    // (release 8e design).
    const end = event === "SessionEnd";
    const exiting = this.#shared.left.signal;
    const left: Promise<void>[] = [];
    for (const hook of picked.filter((h) => h.async)) {
      // Held until it has ended and been heard, for asyncEnded. `done` itself is left without a handler, so a rejection
      // rethrown below still surfaces as an unhandled one.
      let ended!: () => void;
      const heard = new Promise<void>((r) => (ended = r));
      this.#shared.async.add(heard);
      void heard.then(() => this.#shared.async.delete(heard));
      const done = run(hook, end ? opts.signal : exiting).then((r) => {
        try {
          add(r);
          const c = combine(event, [r]);
          const command = commandOf(hook);
          const asked = c.stop !== undefined ? [`${command} asked to stop, but an "async" hook cannot stop`]
            : decides(event, c) ? [`${command} asked to block, but an "async" hook cannot block`] : [];
          // Its lines may be said after the turn, and a listener that throws then must not become an unhandled rejection,
          // which would end Tachikoma. A bug before them still surfaces as one (Task 4's re-check).
          try {
            this.#say(event, lead, [...c.failures, ...asked], []);
          } catch {}
        } finally {
          ended(); // after its lines, and even when a bug throws before them (step 18's review)
        }
      }, (err) => {
        ended();
        // The budget's stop is heard so too (release 12a plan, step 18).
        if (end || !(exiting.aborted || stop?.aborted)) throw err;
      });
      left.push(done);
    }
    // A stop ends every hook given the signal and rejects with Cancelled, as a command does (run.ts). At SessionEnd one wait
    // takes both kinds, so a stop's Cancelled from either is heard, never an unhandled rejection.
    const sync = Promise.all(picked.filter((h) => !h.async).map((h) => run(h, opts.signal)));
    let results: Run[];
    try {
      [results] = await Promise.all([sync, end ? Promise.all(left) : undefined]);
    } catch (err) {
      // Ended by the budget's stop and not the caller's: as a refusal of this fire, which names the limit that stopped the
      // work (release 12a plan, step 18).
      const reason = stop?.aborted && !opts.signal?.aborted ? budget!.snapshot().blocked : undefined;
      if (reason === undefined) throw err;
      if (!REFUSING.includes(event)) return combine(event, []);
      throw new BudgetRefusal(reason, "hook", quiet(event));
    }
    add(...results);
    const combined = combine(event, results);
    this.#say(event, lead, combined.failures, combined.messages);
    return combined;
  }

  // Fires `event` without the caller waiting (release 8e plan, step 4; Codex round 1, point 7): its hooks run under the
  // stop that ends async hooks as Tachikoma exits (stopAsync), so none keeps a -p run or the window's exit waiting. That
  // stop is heard and says nothing, and any other rejection is caught, never an unhandled one, the failure lines said
  // inside it, as an async hook's are. The handle answers with the combined answer, or with none once it was stopped or
  // went wrong; a caller may wait on it (PostModelSwitch).
  fireAndLeave(event: Event, fields: object, opts: FireOptions = {}): Promise<Combined> {
    return this.fire(event, fields, { ...opts, signal: this.#shared.left.signal }).catch(() => combine(event, []));
  }

  // The common fields, then the event's own (release 8b design, "What a hook is sent").
  #input(event: Event, fields: object): object {
    const w = this.#where;
    const effort = w.effort();
    const { promptId } = this.#shared;
    return {
      session_id: w.sessionId(),
      transcript_path: w.transcript(),
      cwd: w.root,
      hook_event_name: event,
      permission_mode: MODE_NAMES[w.mode()],
      ...(promptId ? { prompt_id: promptId } : {}),
      ...(effort ? { effort: { level: effort } } : {}),
      // Claude Code's name for its read-only subagent for a reader (design), its writing one's for a writer (release
      // 12b plan, step 23).
      ...(w.agent ? { agent_id: w.agent.id, agent_type: agentType(w.agent.writes) } : {}),
      ...fields,
    };
  }

  // The approved lines (release 8b plan, "Lines this plan adds"; choices 22 and 23).
  #say(event: Event, lead: string, failures: string[], messages: string[]): void {
    for (const line of failures) this.#bus.emit("error", { kind: "hook", attempted: `${event} hook`, message: `${event} hook failed: ${line}`, lead });
    for (const message of messages) this.#bus.emit("hook-note", `${event} hook: ${message}`);
  }
}
