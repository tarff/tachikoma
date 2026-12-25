import { type ChildProcess, spawn } from "node:child_process";
import path from "node:path";
import type { ExecResult, Running } from "../exec/executor.js";
import { killTree, LocalWorkspace, running } from "../exec/local.js";
import { deliver, headCommand } from "../exec/log.js";
import type { Hooks } from "../hooks/hooks.js";
import { type Paths, pathsFor } from "../hooks/tools.js";
import type { Servers } from "../mcp/servers.js";
import { approveOf, mcpTools } from "../mcp/tools.js";
import { charged } from "../providers/pricing.js";
import type { ClaudeBox } from "../sandbox/claudeBox.js";
import { inMergeLock } from "../sandbox/mergeLock.js";
import { toolsTaken } from "../skills/disallowed.js";
import type { Skill } from "../skills/load.js";
import { shellTools } from "../tools/commands.js";
import { delegateTool } from "../tools/delegate.js";
import type { Place } from "../tools/files.js";
import { reportStuckTool } from "../tools/loop.js";
import type { RoundSkill, SkillFileMaker } from "../tools/skill.js";
import type { Tool, ToolContext } from "../tools/tool.js";
import { type AuthStatusRun, checkSignIn } from "../workers/claudeAuth.js";
import { workerEnv } from "../workers/claudeEnv.js";
import { claudeProgram, type Program } from "../workers/claudeProgram.js";
import { type Allowance, type ClaudeRunEnd, claudeRun } from "../workers/claudeRun.js";
import type { ClaudeEvent } from "../workers/claudeStream.js";
import { afterAnswer, asideCounted, keyCost, NOT_HANDED, nothingLeft, planList, RUN_COST, type WorkerForm, workerName } from "../workers/claudeText.js";
import { readWorker } from "../workers/names.js";
import { type Budget, BudgetRefusal, type ClaudeEnd, type ClaudeStart, type Reason, UNITS_PER_DOLLAR } from "./budget.js";
import { backgroundKillFailed, backgroundStopped, subagentNotStarted, subagentStopped } from "./budgetText.js";
import { Bus, type ErrorEvent, type Events } from "./bus.js";
import { LedgerBlocked } from "./loopLedger.js";
import type { Own, Owner, PermissionGate } from "./permissions.js";
import { readerTold, subagentPrompt, writerSubagentPrompt } from "./prompt.js";
import { type Ended, Session, takes, truncate, truncateLeaving } from "./session.js";
import { pathsOf, Transcript } from "./transcript.js";
import { errorText, type Message, type Part, type Provider, type Usage } from "./types.js";
import { copyFor, dropCopy, finish, keptPlaces, type Kit, mergeCopy, type MergeInto, type WriterBox, type WriterCopy } from "./writer.js";
import { finishingMerge, NOT_MERGED, nothingMerged, parentCopy, parentCopyGone, type WRITER_STATES, writerNotStarted } from "./writerText.js";

export type TaskState = "waiting" | "running" | "done" | "failed" | "stopped";

// How a subagent ended: its answer, the reason it failed, or that it was stopped.
export interface Result {
  state: "done" | "failed" | "stopped";
  text: string;
  // A hook's stop after the answer: `text` is the answer, then the stop's line, apart here so a cut of the answer leaves
  // the line whole (release 8b plan, Task 9's re-check).
  stop?: { answer: string; line: string };
  // A Claude Code task's that was not started, its text the "was not started" frame, or the loop's ledger's reason
  // (release 13a plan, step 6), so the hand-off can tell it from a failure (release 12c plan, step 9).
  notStarted?: true;
  // The reason a subagent's model gave when it reported it was stuck, which ended it as failed (release 13a plan, step 9).
  stuck?: string;
}

// What a loop in the window starts one of its timer rounds with (release 13a plan-stage2c, D8; Tasks.start's `round`).
export interface LoopRound {
  // Its next_wait (tools/loop.ts, nextWaitTool), when the loop's wait is a range; report_stuck it always has.
  nextWait?: Tool;
  // Sent after its prompt, in the same message: the note of the round before, marked as Tachikoma's (W45).
  after?: Part[];
  // Its prompt is a typed skill, read just before by the loop, the task then the line as typed (D16): the round runs it in
  // its own copy (TasksOptions.roundSkill), or as a subagent of its own, and one that did not run is told in
  // RoundEnd.skillNotRun.
  skill?: { skill: Skill; args: string };
}

// How a loop's round ended (release 13a plan-stage2c, D10), each kept apart from the others and from the task's state and
// text, so a loop can end for the first that holds whatever its merge gave. None of them: it ended by itself, its state
// saying whether it finished or failed.
export interface RoundEnd {
  // The user (/tasks stop, /loop stop, the window's close, Ctrl-C at a question of its own), the lead's stop_task, or a hook's
  // continue: false. The first of the user's and the tool's stands; a hook's is told only without one.
  stoppedBy?: "user" | "tool" | "hook";
  // The limit that refused it, before or after its first request, or whose spending stop came while it ran, its merge
  // included, though its model had answered by then.
  limit?: Reason;
  stuck?: string; // the reason its model gave, a stop after it included
  skillNotRun?: true; // its prompt was a skill that did not run, the reason said to the user already (D16)
  noAnswer?: true; // its model ended without an answer, though no request of its failed
  merged?: true; // its changes were merged, all of them, a stop as they were written included
}

// One subagent, as the panel and /tasks show it.
export interface SubagentTask {
  kind: "subagent";
  id: string; // t1, t2 and so on through the session
  description: string; // a few words naming the task, for the screen
  task: string; // what it was asked to find out, as the model wrote it
  model: string;
  background: boolean;
  state: TaskState;
  started: number;
  ended?: number;
  output: number; // tokens written
  cost: number; // USD, for requests whose price is known; a writer's holds its own subagents' too (release 12b, step 25)
  costUnknown: boolean;
  lastTool: { name: string; input: unknown } | null;
  answer?: string; // once it ended: its answer, why it failed, or that it was stopped
  shown: boolean; // on the panel: finished ones leave it at the next turn the user starts
  messages: Message[]; // its conversation, for /tasks t3
  done: Promise<Result>;
  // A subagent that writes, in its own copy (release 12b plan, step 18), and while it does more than run its session,
  // which of W76's states it is in, for its second line; its state stays `running` throughout.
  writes?: true;
  stage?: keyof typeof WRITER_STATES;
  // Who started it, when a writer did: that writer's id (release 12b plan, step 24; A16). None: the lead.
  parent?: string;
  // A loop's round, marked so from its start (release 13a plan-stage2c, D8, D10): how it ended, whole once `done` has
  // settled. None: any other subagent, a round's own among them.
  round?: RoundEnd;
  // A Claude Code task's form, on the user's Claude plan or on the API key (release 12c plan, step 9), its `model` the
  // worker's name as listed; and the plan's allowance figures it last reported, for the status line.
  claude?: WorkerForm;
  allowance?: Allowance;
  // A plan task whose list price Claude Code reported, `cost` holding it, $0 included (release 12c plan, step 19's
  // review, answers.md item 48): its row shows the figure.
  listReported?: true;
}

// One background command, a task of its own kind (background commands plan, choice 5): `running`, then `done` for exit
// code 0, `failed` for any other end, `stopped` when stopped. Its ids come from the subagents' counter. `done` settles
// once the list has taken its end, never rejecting.
export interface CommandTask {
  kind: "command";
  id: string;
  command: string; // as the model gave it
  background: true;
  state: TaskState;
  started: number;
  ended?: number;
  shown: boolean;
  code?: number | null; // as it ended by itself
  signal?: NodeJS.Signals | null;
  // These two give shell_output's first line (background commands plan, Task 6).
  // Who stopped it, said in that line (choice 28, the user's), the -p limit (choice 8), or the budget's stop (release 12a
  // plan, step 17), whose limit is `ranOut`.
  stoppedBy?: "user" | "tool" | "limit" | "budget";
  ranOut?: Reason;
  error?: string; // a rejected run's error, cut as a command is (choices 23, 24)
  // A stop in the box waiting for its kill there, by whom: until then it is still running (user choice 36, PR #18 review).
  stopping?: "user" | "tool" | "limit" | "budget";
  run: Running;
  done: Promise<void>;
  // The writer that started it, in its own box (release 12b plan, step 26; A16): its ending goes to that writer, and the
  // writer's finish stops it. None: the lead's.
  parent?: string;
}

export type Task = SubagentTask | CommandTask;

export interface TasksOptions {
  bus: Bus; // the lead's: subagents' spend and errors are reported there, marked with the subagent
  max: number; // --max-tasks
  // The model for a new subagent: the same one on every call until setWorker, so a setting made on it (App's effort)
  // holds; throws when none can be made, which cli.tsx's never does.
  worker: () => Provider;
  fallback?: Provider;
  system: string; // the subagents' system prompt, instructions included
  tools: Tool[];
  ctx: Omit<ToolContext, "signal" | "gate"> & { gate: PermissionGate }; // the lead's; each subagent asks through gate.for(itself)
  // The lead session's transcript, read at each start, as loading a conversation swaps it; each subagent saves beside it
  // (release 8a plan, Task 5).
  transcript?: () => Transcript | undefined;
  // The window's hooks, and the paths they are sent, as the lead's session has them; each subagent's session fires them
  // through hooks.for(itself), so its input carries its agent_id (release 8b plan, Task 6). A writer's are sent its
  // copy's paths in place of these (#session; release 12b plan, step 23).
  hooks?: Hooks;
  paths?: Paths;
  // The servers each subagent's own MCP tools are made from here: its trusted read-only ones only, so no caller can give a
  // subagent more (release 8c plan, Task 7 and choice 17), with a tool_search and a loaded set of its own, starting with
  // none, never the lead's (choice 43). A writer in its own box gets its own servers made from these (Servers.writer;
  // release 12b plan, step 29).
  mcp?: Servers;
  // Under -p only, a background command's time limit in milliseconds: `started` for one started without a timeout,
  // `moved` for one moved from the foreground, `most` the most a timeout can ask for (background commands plan, choice 8;
  // the numbers are Task 11's).
  limits?: { started: number; moved: number; most: number };
  // Told at each background command's ending, however it ends, which can come after its turn is over: files may have
  // changed (release 11 plan, step 15; Q10 (i)(a)). Never waited for. A subagent's ending tells nothing: subagents
  // only read.
  commandEnded?: () => void;
  // The run's budget controller (release 12a plan, step 16): asked before a subagent is made and again once it has its
  // place, told each one's working time, and given to each subagent's session.
  budget?: Budget;
  // Whether the launch is a window, given to each subagent's session for how it tells the model its limits (release 12a
  // plan, step 25).
  interactive?: boolean;
  // What a subagent that writes needs (release 12b plan, step 18; writer.ts); without it, no writer can be started.
  kit?: Kit;
  // What a Claude Code task needs from the launch (release 12c plan, step 9): the program finder, and the environment
  // its own is made from (workerEnv), read at each task's start; claudeProgram and Tachikoma's own unless given.
  claudeProgram?: (env: NodeJS.ProcessEnv) => Program | undefined;
  env?: NodeJS.ProcessEnv;
  // How a loop's round runs a skill its prompt is (release 13a plan-stage2c, D16; tools/skill.ts, roundSkills); a launch
  // whose loops start rounds gives it.
  roundSkill?: RoundSkill;
  // How such a round's skill_file is made, which reads that one skill's other files (piece 15a-1; tools/skill.ts,
  // skillFileTool); given with it.
  skillFile?: SkillFileMaker;
}

// A Claude Code worker's name as listed, from names.ts's reading of it (release 12c plan, step 9).
const listedName = (w: { form: WorkerForm; model?: string }) =>
  `${w.form === "plan" ? "claude-code" : "claude-code-api"}${w.model === undefined ? "" : `:${w.model}`}`;

// Dollars as the budget's units, for W101's figures.
const units = (usd: number) => Math.round(usd * UNITS_PER_DOLLAR);

// The sign-in check's run on the host (release 12c plan, step 9; claudeAuth.ts): the program in `cwd` with the run's
// own environment and no input, in the running set as claudeRun's run is, its ordinary output read whole and its error
// output not read. A start the system refuses gives its error's code in the exit code's place (W99d). The task's stop
// kills its tree, and it ends once the program is gone, its answer then not used (#claude).
function hostAuth(program: Program, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal): AuthStatusRun {
  const codeOf = (err: unknown) => (err as NodeJS.ErrnoException).code ?? errorText(err);
  return (args) =>
    new Promise((resolve) => {
      if (signal.aborted) return resolve({ code: "", stdout: "" });
      let child: ChildProcess;
      try {
        child = spawn(program.file, [...program.args, ...args], {
          cwd,
          env,
          windowsHide: true,
          detached: process.platform !== "win32",
          stdio: ["ignore", "pipe", "ignore"],
        });
      } catch (err) {
        return resolve({ code: codeOf(err), stdout: "" });
      }
      running.add(child);
      let stdout = "";
      let settled = false;
      const settle = (code: number | string) => {
        if (settled) return;
        settled = true;
        running.delete(child);
        signal.removeEventListener("abort", stop);
        resolve({ code, stdout });
      };
      const stop = () => {
        killTree(child);
        child.once("exit", (code, sig) => settle(code ?? String(sig)));
      };
      signal.addEventListener("abort", stop, { once: true });
      child.stdout!.setEncoding("utf8");
      child.stdout!.on("data", (d: string) => (stdout += d));
      child.on("error", (err) => {
        if (child.pid === undefined) settle(codeOf(err));
      });
      child.on("close", (code, sig) => settle(code ?? String(sig)));
    });
}

// The task manager (release 4 design, "How it is built"): starts subagents, each its own Session,
// keeps their state and spend, stops one or all, and keeps finished background answers until the
// lead's next request takes them.
export class Tasks {
  readonly all: Task[] = [];
  // A command's ending is made into its text when take() runs, so output the model read meanwhile is not given again
  // (background commands plan, choice 7). `to`: the writer a subagent of its own reports to, never the lead (release 12b
  // plan, step 24; A16); none, the lead.
  #inbox: { id: string; kind: Task["kind"]; text: string | (() => string); wake: boolean; to?: string }[] = [];
  #timers = new Map<string, NodeJS.Timeout>(); // each -p command's time limit, by its id (choice 8)
  #one: "waiting" | "taken" | undefined; // in a turn -p's wait started, whether its ending has been taken (oneEnding)
  // The foreground command Ctrl+B can move, set by the shell tool while one runs (choice 9).
  holding?: { move(): void };
  #max: number;
  #free: number; // below 0 while more run than a lowered max allows
  #worker: () => Provider;
  #fallback: Provider | undefined;
  // Subagents waiting for a free place, in order; `writer`, one whose container needs room too (release 12b plan, step
  // 27; A7), which a subagent behind it may pass while it waits for room alone.
  #line: { go: () => void; writer?: SubagentTask }[] = [];
  // The writers whose containers' room is taken (step 27): from when each was let through until its container is gone or
  // could not start.
  #roomed = new Set<string>();
  // `by` is who stopped it through stop(), for its words (choice 27); none when the lead's turn stopped it. `limit`: the
  // limit the budget's stop named, when that stopped it (release 12a plan, step 16). `merge`: a writer's stop of its merge
  // (release 12b plan, step 21; A22), apart from `stop`, its model work's: stop(), close(), cancelMerges() and the lead's
  // turn stop both, the budget's stop only the model work's.
  #stops = new Map<string, { stop: AbortController; merge: AbortController; by?: "user" | "tool"; limit?: Reason }>();
  // A writer's W71, when it ended without its changes merging, stopped or failed (step 21), said after its own words.
  #unmerged = new Map<string, string>();
  #fallbacks = new Map<string, string>(); // each subagent's fallback, by its id, as it started with it (A18)
  #skillModels = new Map<string, string>(); // the model a round's skill chose, by the round's id (release 13a plan-stage2c, D16)
  #working = new Map<string, () => void>(); // each background command's working-time report, ended at its end (A14)
  #next = 1; // the next id's number: from(n) raises it past a loaded conversation's subagents (release 8a plan, choice 4)
  // Each writer still running (release 12b plan, step 24): whether it holds a place now, how many of its waits for its own
  // subagents are on (A8), and, for those subagents, its copy and its session's gate; and its file tools' places in the
  // data folder, which gain its kept children's folders (answer 66).
  // Step 26: its own box, with the sandbox live or copy, which its own subagents' copies are taken through and merged by.
  // Step 29: its own MCP servers, started in that box.
  #writers = new Map<string, { holds: boolean; waits: number; copy?: WriterCopy; gate?: PermissionGate; places?: Place[]; box?: WriterBox; servers?: Servers }>();

  constructor(private readonly opts: TasksOptions) {
    this.#max = opts.max;
    this.#free = opts.max;
    this.#worker = opts.worker;
    this.#fallback = opts.fallback;
  }

  // The model a subagent started now would get (TasksOptions.worker: the same one on every call).
  get worker(): Provider {
    return this.#worker();
  }

  // For subagents started after the change; running ones keep theirs (release 6 design, "When a live change applies").
  setWorker(worker: () => Provider): void {
    this.#worker = worker;
  }

  // For subagents started after the change, as the lead's fallback (Session.setFallback).
  setFallback(fallback: Provider | undefined): void {
    this.#fallback = fallback;
  }

  // Lowering it stops none: it only holds back new starts until enough have ended. Raising it starts those waiting.
  setMax(max: number): void {
    this.#free += max - this.#max;
    this.#max = max;
    this.#wake();
  }

  // Whether a subagent that writes can be started: the launch gave a writer's kit (release 12b plan, step 20; delegate's
  // `write`).
  get writes(): boolean {
    return this.opts.kit !== undefined;
  }

  get running(): number {
    return this.all.filter((t) => t.state === "running" || t.state === "waiting").length;
  }

  // The --max-tasks places free now, below 0 while more run than a lowered max allows (release 12b plan, step 24: a
  // writer lends its place and takes one back, so the count can be read).
  get free(): number {
    return this.#free;
  }

  // The model and the fallback of every subagent running or waiting, by their `provider:model` ids, those each started
  // with, and a loop's round's skill's own model, for the dollar limit's check (release 12a plan, step 16; A18).
  takingPart(): string[] {
    return this.all.flatMap((t) => {
      if (t.kind !== "subagent" || (t.state !== "running" && t.state !== "waiting")) return [];
      return [t.model, this.#fallbacks.get(t.id), this.#skillModels.get(t.id)].filter((m) => m !== undefined);
    });
  }

  // The next id's number becomes at least `n`, never less, so a resumed session's next subagent never adds to a saved
  // one's file (release 8a plan, choice 4).
  from(n: number): void {
    this.#next = Math.max(this.#next, n);
  }

  // `signal` is the lead's turn, for a subagent it waits for: stopping the turn stops it too. A fork skill's subagent
  // (release 10 plan, step 17; Q10) may have `model` in place of the worker, and `takenAway`, tools taken away for its
  // whole run, its MCP tools and tool_search included (step 11's set for the session); delegate gives neither. `writes`:
  // a subagent that writes, in its own copy, with the kit's tools (release 12b plan, step 18); only with a kit. `parent`:
  // the writer that started it with its own delegate (release 12b plan, step 24): it works in that writer's copy, a
  // writer copying from it and merging into it, its answer going to that writer, and it stops when that writer stops.
  // While that writer waits for it in the foreground, the writer's place is lent (A8), before this one asks for one.
  // `worker`: a Claude Code task in place of a subagent (release 12c plan, step 9), as names.ts reads a worker's name:
  // a reader, or with `writes` a writer, on the host; no fallback is recorded for it, as Claude Code cannot use one.
  // `round`: one round of a timer loop in the window, with `background` and `writes` (release 13a plan-stage2c, D8): it is
  // marked (SubagentTask.round), nothing of it goes to the lead, and its session has the loop's tools beside its own.
  // `skillFile`: for the subagent such a round's fork skill starts, writing or reading, the round's own skill_file, which it
  // has as its last tool (piece 15a-3; tools/skill.ts, roundSkills).
  start(
    task: string,
    opts: {
      description?: string;
      background: boolean;
      signal?: AbortSignal;
      model?: Provider;
      takenAway?: readonly string[];
      writes?: boolean;
      parent?: string;
      worker?: { form: WorkerForm; model?: string };
      round?: LoopRound;
      skillFile?: Tool;
    },
  ): SubagentTask {
    // The controller is asked before anything is made: refused, the refusal is thrown (release 12a plan, step 16). A
    // key task is asked through the key admission (release 12c plan, step 8, A21).
    const { worker } = opts;
    this.#admit(worker?.form);
    const provider = worker ? undefined : (opts.model ?? this.#worker());
    const id = `t${this.#next++}`;
    const stop = new AbortController();
    const merge = new AbortController();
    // The lead's turn stopped by Esc stops a writer's merge too; stopped by a spending limit's stop, which a turn's
    // signal follows (session.ts, #stoppable), it does not (step 21; A22).
    const stops = () => {
      stop.abort();
      if (!this.opts.budget?.signal.aborted) merge.abort();
    };
    opts.signal?.addEventListener("abort", stops, { once: true });
    // A writer stopped, however, stops the subagents it started, as the lead's turn does (step 24; design, "Stopping").
    const above = opts.parent === undefined ? undefined : this.#stops.get(opts.parent)?.stop.signal;
    if (above?.aborted) stops();
    else above?.addEventListener("abort", stops, { once: true });
    this.#stops.set(id, { stop, merge });
    if (this.#fallback && provider) this.#fallbacks.set(id, this.#fallback.id);
    // `done` is set just below, before anything reads it.
    const model = worker ? listedName(worker) : provider!.id;
    const made = {
      kind: "subagent", id, description: opts.description ?? task, task, model, background: opts.background, state: "waiting",
      started: Date.now(), output: 0, cost: 0, costUnknown: false, lastTool: null, shown: true, messages: [],
    };
    const t = made as Omit<SubagentTask, "done"> as SubagentTask;
    if (opts.writes) t.writes = true;
    if (opts.parent !== undefined) t.parent = opts.parent;
    if (opts.round) t.round = {};
    if (worker) t.claude = worker.form;
    this.all.push(t);
    // Lent before #run asks for a place, so the child can take it at once; taken back once it has ended (step 24).
    const lent = opts.parent !== undefined && !opts.background ? opts.parent : undefined;
    if (lent !== undefined) this.#lend(lent);
    t.done = this.#run(t, provider, this.#fallback, stop.signal, opts.takenAway, opts.skillFile, opts.round);
    if (lent !== undefined) {
      const back = () => this.#back(lent);
      void t.done.then(back, back);
    }
    this.#changed();
    return t;
  }

  // A command may start now: the controller is asked just before it starts, after its permission; refused, the refusal
  // is thrown (release 12a plan, step 17).
  admitCommand(): void {
    this.opts.budget?.admit("command");
  }

  // A background command joins the list, started there or moved there from the foreground (background commands plan,
  // choice 6). Its line in the lead's transcript is written before this returns, as a subagent's is (#run), so the id the
  // shell tool hands the model is never handed out again. `limit` is the time limit the tool's timeout asks for under -p.
  // `started` is when a moved command started in the foreground, so its time shown is how long it has run (design,
  // "What the model gets"); its -p limit still counts from the move. `parent`: the writer whose shell tool started it
  // (release 12b plan, step 26; A16).
  adopt(run: Running, opts: { command: string; moved?: boolean; limit?: number; started?: number; parent?: string }): CommandTask {
    const id = `t${this.#next++}`;
    // `done` is set just below, before anything reads it.
    const made = {
      kind: "command", id, command: opts.command, background: true, state: "running", started: opts.started ?? Date.now(), shown: true, run,
      ...(opts.parent === undefined ? {} : { parent: opts.parent }),
    };
    const t = made as Omit<CommandTask, "done"> as CommandTask;
    this.all.push(t);
    this.opts.transcript?.()?.write({ t: "command", id, command: opts.command });
    const { limits } = this.opts;
    if (limits) {
      const ms = opts.moved ? limits.moved : Math.min(opts.limit ?? limits.started, limits.most);
      this.#timers.set(id, setTimeout(() => this.#limit(t), ms));
    }
    // A rejection (Docker unreachable, a spawn error) is taken here, so none goes unhandled (choice 23).
    t.done = run.done.then(
      (r) => this.#exited(t, r),
      (err: unknown) => this.#failed(t, err),
    );
    // Its working time, from its adoption to its end (release 12a plan, step 17; A14).
    const { budget } = this.opts;
    if (budget) this.#working.set(id, budget.work());
    // Handed over while a hard stop is in force (a move at the moment the stop fired): stopped at once, as the budget's
    // stop stops one, so it never goes on untracked.
    const ranOut = budget?.signal.aborted ? budget.snapshot().blocked : undefined;
    if (ranOut !== undefined) this.#budgetStop(t, ranOut);
    this.#changed();
    return t;
  }

  get(id: string): Task | undefined {
    return this.all.find((t) => t.id === id);
  }

  // One subagent or command, or with no id all of them: by the user (/tasks stop) or by the model (stop_task). False when
  // none was running. A writer's own subagents stop with it, and before it, as every one does when all stop (release 12b
  // plan, step 24; design: "Closing the window stops everything, children first"), and so do its own background
  // commands (step 26; A16).
  stop(id?: string, by: "user" | "tool" = "user"): boolean {
    let any = false;
    const child = (t: Task) => t.parent !== undefined;
    const chosen = this.all.filter((t) => id === undefined || t.id === id || t.parent === id);
    for (const t of [...chosen.filter(child), ...chosen.filter((t) => !child(t))]) {
      if (t.state === "running" || t.state === "waiting") {
        if (t.kind === "command") {
          // A box stop still waiting for its kill: its words stand, as a subagent's do (user choice 36, PR #18 review).
          if (t.stopping) continue;
          this.#stop(t, by);
        } else {
          const s = this.#stops.get(t.id)!;
          if (t.round) t.round.stoppedBy ??= by; // after a spending stop too (release 13a plan-stage2c, D10)
          // Still ending after an earlier stop: that stop's words stand, and this one stops nothing (Task 6's code review),
          // but a writer's merge a spending stop left going (A22), which this stop cancels (release 12b plan, step 21).
          if (s.stop.signal.aborted) {
            if (!t.writes || s.merge.signal.aborted) continue;
            s.merge.abort();
            any = true;
            continue;
          }
          s.by = by;
          s.stop.abort();
          s.merge.abort();
        }
        any = true;
      }
    }
    return any;
  }

  // The window or the session is closing: everything stops, as stop() stops it, but a command's ending is not recorded
  // and no note is left, as no turn follows to say it, so a resume tells the model once that it had not ended, which is
  // true (background commands plan, choice 29, the user's). Subagents stop as stop() stops them (release 8a).
  close(): void {
    for (const t of this.all) {
      // The budget's stop still waiting for its box kill: its record, W32, comes when the kill settles (answers.md item
      // 38). A user's or stop_task's ends here, unrecorded, as choice 29 has it.
      if (t.kind !== "command" || t.state !== "running" || t.stopping === "budget") continue;
      t.run.stop();
      this.#ended(t, "stopped");
    }
    this.stop();
  }

  // The budget's stop (release 12a plan, steps 16 and 17), with the limit it names: every subagent running or waiting
  // stops as stop() stops it, and ends as failed with W31 (W31b while it waited for a place); every command running
  // stops as stop() stops it, and is recorded with W32, in the box once its kill has run there. No entry of theirs starts
  // a turn. Resolves once each one it stopped has really ended. One still ending after an earlier stop keeps that stop's
  // words, as in stop(); a command among them is waited for too (answers.md item 38).
  budgetStop(reason: Reason): Promise<void> {
    const ending: Promise<unknown>[] = [];
    for (const t of this.all) {
      if (t.state !== "running" && t.state !== "waiting") continue;
      if (t.kind === "command") {
        if (!t.stopping) this.#budgetStop(t, reason);
        ending.push(t.done);
        continue;
      }
      const s = this.#stops.get(t.id)!;
      if (s.stop.signal.aborted) continue;
      s.limit = reason;
      if (t.round) t.round.limit ??= reason; // told even when its model had answered (release 13a plan-stage2c, D10)
      s.stop.abort();
      ending.push(t.done);
    }
    return Promise.all(ending).then(() => {});
  }

  // Release 12b plan, step 21: every writer's merge still deciding, waiting for its lock or checking is cancelled, nothing
  // else stopped, so the budget's stop's records stand: the window's close and -p's end, while that stop is under way,
  // do this first, so an open merge question or a judge still out cannot hold them open. A merge being written goes on
  // (writer.ts, mergeCopy).
  cancelMerges(): void {
    for (const t of this.all) if (t.kind === "subagent" && t.writes) this.#stops.get(t.id)!.merge.abort();
  }

  // Release 12b plan, step 21: after close(), the window's close and -p's end wait for every writer still ending, so its
  // copy is kept or removed before the exit; each writing its merge, which no stop cancels, is said first, all of them
  // before any is waited for (step 21's review), with W77 on the bus's grey line. The rest end at once, stopped.
  // Release 12c plan, step 9: every Claude Code task running or waiting too, readers included, until its process is
  // gone and its money settled.
  async finishing(): Promise<void> {
    const ending = this.all.filter((t) => t.kind === "subagent" && (t.writes || t.claude) && (t.state === "running" || t.state === "waiting"));
    for (const t of ending) if (t.kind === "subagent" && t.stage === "writing") this.opts.bus.emit("note", finishingMerge(t.id));
    await Promise.all(ending.map((t) => t.done));
  }

  // Ctrl+B: the foreground command moves to the background (choice 9). False when none runs.
  moveForeground(): boolean {
    if (!this.holding) return false;
    this.holding.move();
    return true;
  }

  // shell_output gave the model an ended command's end and output, so its entry goes, and the model is not told twice
  // (choice 7).
  told(id: string): void {
    this.#inbox = this.#inbox.filter((i) => i.id !== id);
  }

  // Whether a waiting answer should start a turn: a stopped subagent's note waits for the next one. The lead's only: a
  // writer's own subagents' answers wait for that writer (release 12b plan, step 24).
  wakes(): boolean {
    return this.#inbox.some((i) => i.wake && i.to === undefined);
  }

  // The subagents and commands whose entries are waiting to start a turn, for its working line, each with its kind, as
  // the line names a subagent's answer and a command's output apart (background commands plan, choice 19). The lead's.
  answering(): { id: string; kind: Task["kind"] }[] {
    return this.#inbox.filter((i) => i.wake && i.to === undefined).map(({ id, kind }) => ({ id, kind }));
  }

  // -p's wait runs each turn it starts through here: in that turn the takes give one waking entry in all, the first, and
  // every note waiting, holding back the other endings, those that arrive during the turn too, so each gets a turn of
  // its own (user choice 37, PR #18 review). A window's takes, and -p's first turn's, take everything.
  async oneEnding<T>(turn: () => Promise<T>): Promise<T> {
    this.#one = "waiting";
    try {
      return await turn();
    } finally {
      this.#one = undefined;
    }
  }

  // Everything waiting for the lead, removed, so each goes into exactly one request. `to`: a writer's own, everything
  // its subagents left for it, which its session's requests take (release 12b plan, step 24); -p's one ending at a time
  // is the lead's alone.
  take(to?: string): string[] {
    const own = this.#inbox.filter((i) => i.to === to);
    const one = to === undefined ? this.#one : undefined;
    const first = one === "waiting" ? own.find((i) => i.wake) : undefined;
    if (first) this.#one = "taken";
    const taken = one ? own.filter((i) => !i.wake || i === first) : own;
    this.#inbox = this.#inbox.filter((i) => !taken.includes(i));
    return taken.map((i) => (typeof i.text === "string" ? i.text : i.text()));
  }

  clearFinished(): void {
    for (const t of this.all) if (t.state !== "running" && t.state !== "waiting") t.shown = false;
    this.#changed();
  }

  // The finished ones leave the list, as the window takes another conversation; running ones stay until they end.
  forgetFinished(): void {
    this.all.splice(0, this.all.length, ...this.all.filter((t) => t.state === "running" || t.state === "waiting"));
    this.#changed();
  }

  // `provider`: none for a Claude Code task (release 12c plan, step 9).
  async #run(
    t: SubagentTask,
    provider: Provider | undefined,
    fallback: Provider | undefined,
    signal: AbortSignal,
    takenAway?: readonly string[],
    skillFile?: Tool,
    round?: LoopRound,
  ): Promise<Result> {
    // Its own file, <id>/subagents/<tN>.jsonl beside the lead's pictures folder, named by a line in the lead's (release 8a
    // design, "Saving sessions"). The lead's line is written before the first wait; the subagent's own file only with its
    // first message or its ended line, and a missing file reads as unfinished. So from start, before delegate says it
    // started and while it waits for a place, a closed window's subagent is found lost, never its id handed out again. None once
    // the lead's saving has stopped, so no file is saved that no line names. A subagent numbers the pictures its tools
    // answer with from its own 1, so they are saved in a folder of its own, <id>/subagents/<tN>/pictures, never over the
    // lead's (release 8c plan, Task 6's code review). The lead's write made the sessions folder private, so the subagents
    // folder inside it inherits that permission, as transcript.ts's pictures folder does.
    const lead = this.opts.transcript?.();
    lead?.write({ t: "subagent", id: t.id, description: t.description, file: `${t.id}.jsonl` });
    const file = (l: Transcript) => path.join(pathsOf(l.file).subagents, `${t.id}.jsonl`);
    const own = lead && !lead.failed ? new Transcript(file(lead), pathsOf(file(lead)).pictures, { inherits: true }) : undefined;
    // A Claude Code task's file says so first, as only its end line shows it finished (transcript.ts, finished; release
    // 12c plan, step 9).
    if (t.claude) own?.write({ t: "worker", worker: t.model });
    // A writer with its own container takes its room with its place (release 12b plan, step 27), and so does a Claude
    // Code task in its own box (release 12c plan, step 16).
    const placed = await this.#place(signal, this.#needsRoom(t) ? t : undefined);
    // Anything #work throws, its place and time report already ended (a controller that fails at the second ask, a
    // SubagentStart hook's error), ends it as failed with the error's message, as any failure does (answers.md item 36).
    // Awaited directly, not through .catch: its extra step put a failure's note to the lead before the tool result of the
    // call that started it (step 18's review).
    let result: (Result & { hook?: string }) | null = null;
    if (placed) {
      try {
        result = await this.#work(t, provider, fallback, signal, own, takenAway, skillFile, round);
      } catch (err) {
        result = { state: "failed", text: errorText(err) };
      }
    }
    const stopped = this.#stops.get(t.id)!;
    // A hook's stop comes with its own result and its stopReason (#work).
    // The words, said after "was stopped": a stop by stop_task says so (choice 27, the user's, 2026-11-13).
    const byWhom = stopped.by ? ` by ${stopped.by === "user" ? "the user" : "stop_task"} before it finished` : "";
    // The budget's stop ends it as failed, its entry starting no turn (release 12a plan, step 16): with W31 once it had its
    // place, with W31b while it still waited for one (answers.md item 35).
    const limit = result ? undefined : stopped.limit;
    const limited = limit && (placed ? subagentStopped(t.id, limit) : subagentNotStarted(t.id, limit));
    // A Claude Code task's W31b is marked as not started (release 12c plan, step 9).
    const mark = t.claude && !placed ? { notStarted: true as const } : {};
    const ended: Result & { hook?: string } =
      result ?? (limited ? { state: "failed", text: limited, ...mark } : { state: "stopped", text: `${t.id} was stopped${byWhom}.` });
    // A writer that ended without merging: its words, then W71 (release 12b plan, step 21).
    const unmerged = this.#unmerged.get(t.id);
    this.#unmerged.delete(t.id);
    const noted = (text: string) => (unmerged === undefined ? text : `${text}\n\n${unmerged}`);
    const { hook, ...r }: Result & { hook?: string } =
      unmerged === undefined ? ended : { ...ended, text: noted(ended.text), ...(ended.stop ? { stop: { ...ended.stop, line: noted(ended.stop.line) } } : {}) };
    if (t.round) {
      if (hook !== undefined) t.round.stoppedBy ??= "hook";
      // One the user or stop_task stopped just after it reported it was stuck reads as stopped, its reason still its text
      // (release 13a, answers.md item 108 c 2).
      if (t.round.stuck !== undefined && t.round.stoppedBy) r.state = "stopped";
    }
    // How it ended, when the lead was told it failed or was stopped, waiting or running, so a resumed session never
    // reports it lost (release 8a plan, choice 4). A finished one's answer, its last reply, says so already; a Claude
    // Code task's every ending is written, a finished one's too (release 12c plan, step 9).
    if (r.state !== "done" || t.claude) own?.write({ t: "ended", state: r.state });
    t.state = r.state;
    t.answer = r.text;
    t.ended = Date.now();
    // A loop's round tells the lead nothing, however it ended; the window's loop says it (release 13a plan-stage2c, D8).
    const tells = t.background && !t.round;
    const name = `Background task ${t.id} (${t.description})`;
    // A writer's own subagent's entries are that writer's (release 12b plan, step 24; A16).
    const { id, kind } = t;
    const to = t.parent === undefined ? {} : { to: t.parent };
    // A Claude Code task's answer is cut before its last W101 line, so that line and a writer's merge text after it are
    // left whole, as the foreground hand-off cuts it (delegate.ts; Codex review, answers.md item 95 (2)).
    const worker = t.claude ? readWorker(t.model) : undefined;
    const at = worker ? r.text.lastIndexOf(`\n[${workerName(worker.form, worker.model)} · `) : -1;
    const answer = at >= 0 ? `${truncateLeaving(r.text.slice(0, at), r.text.length - at)}${r.text.slice(at)}` : truncate(r.text);
    if (tells && r.state === "done") this.#inbox.push({ id, kind, text: `${name} finished:\n${answer}`, wake: true, ...to });
    if (tells && r.state === "failed") this.#inbox.push({ id, kind, text: `${name} failed: ${r.text}`, wake: !limit, ...to });
    // Waking the lead, as a failure does; after an answer, the answer as a finished one's, then the stop's line (the user's
    // choices, 2026-11-09).
    // A writer's W71 after either: r.stop.line holds it already (above).
    if (tells && hook !== undefined) {
      const text = r.stop
        ? `${name} finished:\n${truncate(r.stop.answer)}\n${r.stop.line}`
        : noted(`${name} was stopped by a hook${hook ? `: ${hook}` : "."}`);
      this.#inbox.push({ id, kind, text, wake: true, ...to });
    }
    if (tells && r.state === "stopped" && stopped.by) {
      this.#inbox.push({ id, kind, text: noted(`${name} was stopped${byWhom}.`), wake: false, ...to });
    }
    this.#changed();
    return r;
  }

  // Null when it was stopped, by the user or the lead's turn; a hook's stop has its own result, with `hook` its stopReason.
  // Not async, so the caller awaits #session's (or #writer's) own promise: an async #work returning it would resolve its
  // own promise with another, which takes more steps, and put a failure's note to the lead past the tool result of the
  // call that started it (step 20's review, F3). A throw here reaches the caller's catch as a rejection would.
  #work(
    t: SubagentTask,
    provider: Provider | undefined,
    fallback: Provider | undefined,
    signal: AbortSignal,
    own: Transcript | undefined,
    takenAway: readonly string[] | undefined,
    skillFile: Tool | undefined,
    round: LoopRound | undefined,
  ): Promise<(Result & { hook?: string }) | null> {
    // With its place, the controller is asked again, as it may have waited: refused, it ends as failed with W31b, having
    // sent nothing (release 12a plan, step 16), a Claude Code task's marked as not started (release 12c plan, step 9). In
    // a loop, a Claude Code task's ledger is asked too, before anything of it runs; blocked, it ends with the ledger's
    // reason (release 13a plan, step 6). A subagent's own requests ask it (metered.ts).
    try {
      this.#admit(t.claude);
      if (t.claude) this.opts.budget?.ledger?.mayStart();
    } catch (err) {
      this.#unroom(t.id);
      this.#release();
      const mark = t.claude ? { notStarted: true as const } : {};
      if (err instanceof BudgetRefusal) {
        if (t.round) t.round.limit ??= err.reason;
        return Promise.resolve({ state: "failed", text: subagentNotStarted(t.id, err.reason), ...mark });
      }
      if (err instanceof LedgerBlocked) return Promise.resolve({ state: "failed", text: err.message, ...mark });
      throw err;
    }
    if (t.writes) return this.#writer(t, provider, fallback, signal, own, takenAway, skillFile, round);
    return provider ? this.#session(t, provider, fallback, signal, own, takenAway, skillFile) : this.#claude(t, signal, own);
  }

  // Whether a task runs in a container of its own, whose room it takes with its place: a writer with the sandbox live
  // or copy (release 12b plan, step 27); a Claude Code task, reader or writer, too (release 12c plan, step 16), which
  // with a box kit never runs on the host (#claude).
  #needsRoom(t: SubagentTask): boolean {
    return this.opts.kit?.box !== undefined && (t.claude !== undefined || t.writes === true);
  }

  // A subagent's admission, or a key task's through the key admission (release 12c plan, step 8, A21).
  #admit(form: WorkerForm | undefined): void {
    if (form === "key") this.opts.budget?.admitKey();
    else this.opts.budget?.admit("subagent");
  }

  // A writer, once it has its place (release 12b plan, step 18): its copy is made, shown as W76's `copying the project`;
  // one that cannot be made ends it as failed with W72, nothing left behind (writerCopy), and a stop meanwhile as
  // stopped. Then its session runs in the copy, and at its end the copy is merged, kept or removed (writer.ts, finish);
  // a session that throws ends it as failed, its copy kept while it holds changes. Its place is held until then, the
  // merge included. Release 12b plan, step 24 (choices 16 and 19; A8): one started by a writer copies from that writer's
  // copy and merges into it (#nested). As its turn would end with an answer, it waits for its own subagents and reads
  // the answers they left after its last request in one more turn, once (answers 67 to 69). Once its session is over,
  // any of its own subagents still running end first, each merged into its copy
  // or kept, shown as W76's `waiting for its subagents`, whether it finished, failed or was stopped, as they use its copy
  // and its record; its place is lent meanwhile, as while its delegate calls wait (start), and taken back when no wait of
  // its is left, if one is free; one that could not take it back waits in line for one before its next request or its
  // merge (answer 70). Its end gives
  // a place back only when it holds one.
  // Release 12c plan, step 9: a Claude Code writer (no `provider`) goes the same way, its run (#claude) in its copy's
  // work/ in place of the session, with no subagents of its own and no MCP servers. Release 12c plan, step 16: with a
  // box kit, its run is in a Claude Code task's box over its copy's work/ (#claude), never in step 26's writer box;
  // its copy is read for its merge only once that box is known gone.
  async #writer(
    t: SubagentTask,
    provider: Provider | undefined,
    fallback: Provider | undefined,
    signal: AbortSignal,
    own: Transcript | undefined,
    takenAway: readonly string[] | undefined,
    skillFile: Tool | undefined,
    round: LoopRound | undefined,
  ): Promise<(Result & { hook?: string }) | null> {
    const kit = this.opts.kit!; // start is given `writes` only with a kit
    const mine: { holds: boolean; waits: number; copy?: WriterCopy; gate?: PermissionGate; box?: WriterBox; servers?: Servers } = { holds: true, waits: 0 };
    this.#writers.set(t.id, mine);
    // A writer waits for its own subagents, so its record, its copy among it, is there while they run.
    const from = t.parent === undefined ? undefined : this.#writers.get(t.parent)?.copy?.work;
    // With the sandbox live or copy, the box running over the folder it copies from, through which alone the copy is taken
    // (release 12b plan, step 26): the lead's, or its parent's own.
    const through = t.parent === undefined ? kit.box?.lead : this.#writers.get(t.parent)?.box?.workspace;
    // Its working time (release 12b plan, step 25; the design, section 6): from now, with its place, until its merge has
    // ended, but not while it waits in line for a place again; a question it has open, its merge's among them, and its
    // waits for its own subagents (children(), and its delegate calls through its session's `ownWaiting`; answer 75)
    // are the budget's to leave out.
    let working = this.opts.budget?.subagent(t.id);
    // Whether a box of its may still be there, its stop not confirmed: its room is then not given back (step 27).
    let left = false;
    // A Claude Code writer with no copy is not started either, its text the frame alone (release 12c, answers.md 44 C).
    const mark = t.claude ? { notStarted: true as const } : {};
    try {
      // Should that record or its copy be missing all the same, it fails with W72, never copied from the project in its
      // parent's place (answers 71 and 72).
      if (t.parent !== undefined && from === undefined) return { state: "failed", text: writerNotStarted(t.id, parentCopyGone(t.parent)), ...mark };
      t.state = "running";
      t.stage = "copying";
      this.#changed();
      let copy: WriterCopy | { refused: string };
      try {
        copy = await copyFor(kit, t, signal, from, through);
      } catch (err) {
        if (signal.aborted) return null;
        throw err;
      } finally {
        delete t.stage;
      }
      if ("refused" in copy) return { state: "failed", text: writerNotStarted(t.id, copy.refused), ...mark };
      mine.copy = copy;
      // Step 26: with the sandbox live or copy, its own box over its copy's work/, shown starting (W76); one that cannot
      // start ends it as failed with W72, its copy removed once no box of its is left, else kept under its holding name.
      // Step 29 (choices 6 and 21): then its own MCP servers in that box (Servers.writer), waited for before its first
      // request as the lead's are at the launch, still shown starting, until a stop. Their red lines reach the lead's bus
      // named with it, as `t1: <line>` (answers.md, answer 98), and fail nothing, so it goes on without one that failed;
      // their grey lines are not passed on (answer 96). Its box is kept from here, so a failure on the way still stops it.
      // Release 12c plan, step 16: a Claude Code writer never gets this box, nor any MCP server; its own box, if any,
      // is #claude's.
      if (kit.box && provider) {
        t.stage = "starting";
        this.#changed();
        let started: WriterBox | { refused: string; gone: boolean };
        try {
          started = await kit.box.start(copy, t.id);
          if (!("refused" in started) && started.mcp && this.opts.mcp && provider) {
            mine.box = started;
            const told = new Bus();
            told.on("error", (e) => this.opts.bus.emit("error", { ...e, attempted: `${t.id}: ${e.attempted}`, message: `${t.id}: ${e.message}` }));
            mine.servers = this.opts.mcp.writer(started.mcp, told);
            mine.servers.startAll();
            await mine.servers.ready(signal);
          }
        } finally {
          delete t.stage;
        }
        if ("refused" in started) {
          // A box that started and was not confirmed gone keeps its room (answer 92).
          if (!started.gone) left = true;
          if (started.gone) await dropCopy(copy, t.parent === undefined ? undefined : this.#writers.get(t.parent)?.copy?.folder).catch(() => {});
          return { state: "failed", text: writerNotStarted(t.id, started.refused) };
        }
        mine.box = started;
      }
      // Its merge sets its W76 state (step 20), hands the judge its session's calls after the lead's, and is cancelled by
      // its merge's own stop (step 21).
      // Its merge's lock, of the folder it merges into, for working time (answer 78): `waiting to merge` waits for it,
      // and checking and writing the merge hold it, until the next state.
      const into = from ?? kit.folder;
      let lock: (() => void) | undefined;
      const stage = (state?: keyof typeof WRITER_STATES) => {
        const holds = state === "checking" || state === "writing";
        if (!holds || state === "checking") {
          lock?.();
          lock = undefined;
        }
        if (state === "toMerge") lock = this.opts.budget?.waitsForLock(t.id, into);
        if (state === "checking") lock = this.opts.budget?.holdsLock(into, t.id);
        if (state) t.stage = state;
        else delete t.stage;
        this.#changed();
      };
      const children = async () => {
        const all = this.all.filter((c): c is SubagentTask => c.kind === "subagent" && c.parent === t.id);
        if (!all.some((c) => c.state === "running" || c.state === "waiting")) return;
        stage("subagents");
        this.#lend(t.id);
        // It only waits meanwhile: its subagents count as any subagent does (step 25; Budget.waiting).
        const waited = this.opts.budget?.waiting(t.id);
        try {
          await Promise.allSettled(all.map((c) => c.done));
        } finally {
          waited?.();
          this.#back(t.id);
          stage(undefined);
        }
      };
      // Its one more turn (answers 67 to 69): once, as its turn would end with an answer, it waits for its own subagents,
      // and any answer of theirs that wakes, left after its last request, keeps that turn going; what is left after that
      // turn is cleared unread (below).
      let once = false;
      const late = async () => {
        if (once) return false;
        once = true;
        await children();
        return this.#inbox.some((i) => i.to === t.id && i.wake);
      };
      // Before each request, one that lent its place and could not take it back waits in line for one, shown waiting, so
      // the limit always holds (answer 70): the lend and take-back count alone decides (answer 73).
      const placed = async () => {
        if (mine.holds) return;
        t.state = "waiting";
        this.#changed();
        working?.();
        mine.holds = await this.#place(signal);
        if (mine.holds) working = this.opts.budget?.subagent(t.id); // stopped first, it has none (answer 77)
        t.state = "running";
        this.#changed();
      };
      let r: (Result & { hook?: string }) | null;
      const seen: { own?: Own; limited?: boolean } = {};
      // A Claude Code writer's own box, stopped by #claude before it returns: whether it is known gone (release 12c
      // plan, step 16).
      const boxed = { gone: true };
      try {
        r = provider ? await this.#session(t, provider, fallback, signal, own, takenAway, skillFile, copy, seen, { late, placed }, round) : await this.#claude(t, signal, own, copy, boxed);
      } catch (err) {
        r = { state: "failed", text: errorText(err) };
      }
      await children();
      // Step 26: before its copy is read for the merge, its own background commands are stopped and waited for, then its
      // box, which must be known gone; if that cannot be confirmed its copy is not read, here or at the session's end:
      // nothing merges, the copy keeps its holding name, unlisted (A19), and the lead gets W71's last reason. A Claude
      // Code writer's box the same (release 12c plan, step 16).
      if (!(await this.#unbox(t.id, mine)) || !boxed.gone) {
        left = true;
        this.#unmerged.set(t.id, nothingMerged(t.id, NOT_MERGED.unconfirmed, false));
        return r;
      }
      const merge = this.#stops.get(t.id)!.merge.signal;
      // Ctrl-C at its merge's question stops the merge alone, by the merge's own owner (mergeCopy), so a round is told here.
      const { round: end } = t;
      const stopped = end ? { stopped: () => void (end.stoppedBy ??= "user"), merged: () => void (end.merged = true) } : {};
      const writer = { id: t.id, description: t.description, stage, signal: merge, ...(seen.own ? { own: seen.own } : {}), ...stopped };
      // Stopped, by any stop or a spending limit's ending (W31), or failed: never merged, W71 said after its words (#run).
      let answer = r?.state === "done" && !signal.aborted ? r.text : undefined;
      if (answer !== undefined && !mine.holds) {
        t.state = "waiting";
        this.#changed();
        working?.();
        mine.holds = await this.#place(signal);
        if (mine.holds) working = this.opts.budget?.subagent(t.id);
        t.state = "running";
        this.#changed();
        if (!mine.holds) answer = undefined; // stopped while it waited
      }
      // A loop's round whose model reported it was stuck says so (W74 of release 13a's plan).
      const failed = t.round?.stuck === undefined ? NOT_MERGED.failed : NOT_MERGED.stuck;
      const why = r?.state === "failed" && !signal.aborted && !seen.limited ? failed : NOT_MERGED.stopped;
      let text: string;
      try {
        text = await finish(kit, copy, answer, writer, why, t.parent === undefined ? undefined : this.#nested(t.parent, kit));
      } finally {
        if (t.stage) stage(undefined);
      }
      if (answer === undefined) {
        this.#unmerged.set(t.id, text);
        return r;
      }
      return { ...r!, text };
    } finally {
      // A box still up after a failure on the way is stopped all the same (step 26), its MCP servers first (step 29). Its
      // room is given back here when its box could not start or it ended before one, before its place, so a writer
      // waiting for both sees both (step 27), unless a box of its may still be there. A failure of its servers' stop does
      // not keep its box from being stopped (answer 99).
      await mine.servers?.stopAll().catch(() => {});
      if (mine.box && !(await mine.box.stop().catch(() => false))) left = true;
      if (!left) this.#unroom(t.id);
      working?.();
      if (mine.holds) this.#release();
      this.#writers.delete(t.id);
      // What its own subagents left for it after its one more turn is never read: it has none to come (answer 68).
      this.#inbox = this.#inbox.filter((i) => i.to !== t.id);
    }
  }

  // Release 12b plan, step 26 (choice 19; A16): a writer's own background commands are stopped, unrecorded as a close
  // stops them, as nothing of theirs will be read, and waited for to their real end, a kill in its box included; then its
  // MCP servers, just before its box, whose removal ends them (step 29); then its box. True once its box is known gone
  // (DockerExecutor.stop), or it has none; known gone, its room is given back at once, before its merge (step 27).
  async #unbox(id: string, mine: { box?: WriterBox; servers?: Servers }): Promise<boolean> {
    const own = this.all.filter((c): c is CommandTask => c.kind === "command" && c.parent === id && c.state === "running");
    for (const c of own) {
      if (c.stopping) continue;
      c.run.stop();
      this.#ended(c, "stopped");
    }
    await Promise.allSettled(own.map((c) => c.done));
    const servers = mine.servers;
    delete mine.servers;
    await servers?.stopAll().catch(() => {}); // its box is stopped all the same (answer 99)
    const box = mine.box;
    if (!box) return true;
    delete mine.box;
    const gone = await box.stop().catch(() => false);
    if (gone) this.#unroom(id);
    return gone;
  }

  // A nested writer's merge (release 12b plan, step 24): into its parent's copy, with the steps a merge into the project
  // takes (mergeCopy): decisions through the lead's gate, by way of its parent's, so the questions name it and the judge
  // is handed the lead's, the parent's and its own calls; that copy's own merge lock; W73's `<t1>'s copy`; the backups
  // beside that copy (A4). No record for Restore code (step 22), and no one to tell files changed: its parent's session
  // tells the lead nothing. Its keep or removal takes its parent's lock first (finish). Kept, its work/ and conflicts/
  // become places its parent's file tools read and never write, as the lead's do (answer 66; W69).
  #nested(id: string, kit: Kit): { merge: Kit["merge"]; parent: string; kept: (copy: WriterCopy) => void } {
    // A writer waits for its own subagents, so its record is there, with its copy and its session's gate.
    const parent = this.#writers.get(id)!;
    const into: MergeInto = {
      gate: parent.gate!,
      folder: parent.copy!.work,
      data: kit.data,
      where: parentCopy(id),
      filesChanged: () => {},
      say: (line) => this.opts.bus.emit("note", line),
      backups: { kind: "writer", data: kit.data, parent: id },
      // Through its parent's own box, while that runs (step 26).
      ...(parent.box ? { box: parent.box.workspace } : {}),
    };
    return {
      merge: (copy, answer, w) => mergeCopy(copy, answer, w, into),
      parent: parent.copy!.folder,
      kept: (copy) => void parent.places?.push(...keptPlaces(copy)),
    };
  }

  // The subagent's session, run to its end. `copy`: a writer's (#writer), whose session gets the kit's tools, W63 and the
  // instruction files as its prompt, a host workspace rooted at its copy's work/ with that folder as its one place in
  // the data folder it may write (step 6), the writer's gate (step 4), and that folder's merge lock for its writes
  // (step 14); its place is let go by #writer, after its copy's end.
  async #session(
    t: SubagentTask,
    provider: Provider,
    fallback: Provider | undefined,
    signal: AbortSignal,
    own: Transcript | undefined,
    takenAway: readonly string[] | undefined,
    skillFile: Tool | undefined,
    copy?: WriterCopy,
    seen?: { own?: Own; limited?: boolean },
    lent?: { late: () => Promise<boolean>; placed: () => Promise<void> },
    round?: LoopRound,
  ): Promise<(Result & { hook?: string }) | null> {
    const bus = new Bus();
    let failure: ErrorEvent | undefined;
    // A writer's figure holds its own subagents' too, as /tasks and the panel show it (release 12b plan, step 25).
    const figures = [t, ...this.all.filter((p): p is SubagentTask => p.kind === "subagent" && p.id === t.parent)];
    bus.on("usage", (u) => {
      t.output += u.usage.output;
      const c = charged(u); // the reply's reported cost when it has one (release 12a plan, step 11, A5)
      for (const f of figures) {
        if (c === null) f.costUnknown = true;
        else f.cost += c;
      }
      this.opts.bus.emit("usage", { ...u, task: t.id });
      this.#changed();
    });
    bus.on("error", (e) => {
      // A judge that cannot be reached refuses one action, as a no does, and fails no subagent (release 7 plan, choice 65);
      // nor does a file that cannot be saved (release 8a plan, Task 5), nor a hook's failure (release 8b plan review,
      // 2026-11-09, finding 1): a hook stops a subagent only through continue: false. A hook's red line is its message
      // alone, so it starts with the subagent too (release 8b plan, "Lines this plan adds"), and it names the subagent's
      // model, as the subagent's other errors do; its Hooks knows only the lead's (Task 4's spec review).
      if (e.kind !== "fallback" && e.kind !== "tool" && e.kind !== "judge" && e.kind !== "saving" && e.kind !== "hook") failure = e;
      const hook = e.kind === "hook" ? { message: `${t.id}: ${e.message}`, lead: provider.id } : {};
      this.opts.bus.emit("error", { ...e, attempted: `${t.id}: ${e.attempted}`, ...hook });
    });
    // A hook's grey lines reach the user through the lead's bus, as its errors do (second round, finding 3).
    bus.on("hook-note", (line, named) => this.opts.bus.emit("hook-note", named ? line : `${t.id}: ${line}`));
    // So do the grey lines of a loop's round's skill (release 13a plan-stage2c, D16).
    if (round?.skill) bus.on("note", (line) => this.opts.bus.emit("note", `${t.id}: ${line}`));
    bus.on("tool-start", ({ name, input }) => {
      t.lastTool = { name, input };
      this.#changed();
    });
    const owner: Owner = { name: `${t.id} (${t.description})`, signal, stop: () => this.stop(t.id), id: t.id };
    const { ctx } = this.opts;
    const kit = this.opts.kit;
    const work = copy?.work;
    // A writer's own subagent (release 12b plan, step 24; choice 5): a reader works in that writer's copy, as its root,
    // with the same refusal outside it, under today's prompt rooted there; a writer in its own copy, taken from that
    // writer's. Either's gate is made from that writer's, the lead's at its top (step 4).
    const parent = t.parent === undefined ? undefined : this.#writers.get(t.parent);
    const root = work ?? parent?.copy?.work;
    // Step 26: with the sandbox live or copy, a writer works in its own box, and a reader a writer started in that
    // writer's, at its /work.
    const boxed = work ? this.#writers.get(t.id)?.box : parent?.box;
    const at = boxed ? boxed.workspace.root : root;
    // Step 29: a writer's own MCP servers in its box, which hold the lead's host and remote ones too (Servers.writer).
    const servers = work ? this.#writers.get(t.id)?.servers : undefined;
    // A writer's hooks see its copy, never the project (release 12b plan, step 23, choice 17): with the sandbox off
    // they run in its work/ folder and are sent its paths, and it is named general-purpose; a reader's are the lead's,
    // and a reader a writer started has that writer's copy (step 24). In a box (step 26; answer 90) they are sent its
    // /work paths and start in the user's own folder, as copy mode's do, mapped against its copy's work/. Its mcp_tool
    // hooks call its own servers where it has them (step 29).
    const hooks = this.opts.hooks?.for({ id: t.id, ...(own ? { transcript: own.file } : {}), ...(work ? { writes: true } : {}) }, bus, boxed ? undefined : root, servers);
    const paths = root ? pathsFor(root, boxed ? { mode: "writer" } : null) : this.opts.paths;
    // A writer the lead started has delegate too, whose subagents are its own; one a writer started has none, so nothing
    // goes deeper (step 24).
    const ownDelegate = () => delegateTool(this, { headless: this.opts.interactive === false, parent: t.id });
    // A writer in its own box has the shell tool too, its background commands its own (step 26; A16, answer 89).
    const shell = work && boxed && kit?.box ? shellTools(this, { shell: kit.box.shell, headless: this.opts.interactive === false, parent: t.id }) : [];
    // A loop's round has the loop's tools after them (release 13a plan-stage2c, D8), then, when its prompt is a skill, the
    // tool that reads that very skill's files (piece 15a-1); the subagent its skill starts has that same tool (`skillFile`,
    // piece 15a-3).
    const s = round?.skill?.skill;
    const ofSkill = s ? this.opts.skillFile!(s) : skillFile;
    const looped = round ? [reportStuckTool, ...(round.nextWait ? [round.nextWait] : [])] : [];
    const given = work && kit ? (t.parent === undefined ? [...kit.tools, ...shell, ownDelegate(), ...looped] : [...kit.tools, ...shell]) : this.opts.tools;
    const tools = ofSkill ? [...given, ofSkill] : given;
    const memory = this.opts.tools.some((tool) => tool.spec.name === "memory_search");
    // What a round's skill takes away from the round is not among the tools its prompt names, as it is not offered (D16); a
    // fork skill takes it from its own subagent instead (`takenAway`), whose prompt does not name it either.
    const away = s && s.context !== "fork" ? toolsTaken(s.name, s.disallowedTools).names : (takenAway ?? []);
    const names = tools.map((tool) => tool.spec.name);
    const named = names.filter((name) => !takes(away, name));
    const system = work && kit
      ? [writerSubagentPrompt(at!, named), kit.instructions].filter(Boolean).join("\n\n")
      : readerTold(at && kit ? [subagentPrompt(at, memory), kit.instructions].filter(Boolean).join("\n\n") : this.opts.system, names, named);
    // A writer's merge lock is its own work/ folder's, waiting with W78 on the lead's bus, as the lead's does (cli.tsx),
    // held in its name for working time (answer 78). Its places gain its kept children's folders (#nested; answer 66).
    const places: Place[] = work ? [{ path: work, write: true }] : [];
    const mine = this.#writers.get(t.id);
    if (mine) mine.places = places;
    const inCopy = work && kit
      ? {
          root: at!,
          workspace: boxed ? boxed.workspace : new LocalWorkspace(work, places),
          ...(boxed ? { executor: boxed.executor } : {}),
          locked: <T>(fn: () => Promise<T>, s?: AbortSignal) =>
            inMergeLock(
              work,
              async () => {
                const held = this.opts.budget?.holdsLock(work, t.id);
                try {
                  return await fn();
                } finally {
                  held?.();
                }
              },
              { data: kit.data, say: (line) => this.opts.bus.emit("note", line), ...(s && { signal: s }) },
            ),
        }
      : boxed ? { root: boxed.workspace.root, workspace: boxed.workspace }
      : root ? { root, workspace: new LocalWorkspace(root, [{ path: root, write: false }]) }
      : {};
    // The judge sees the subagent's own calls after the lead's, and reports to its bus (release 7 plan, Task 10); a
    // writer's merge hands it the same (`seen`, step 20).
    const calls: Own = { calls: () => session.calls, bus };
    if (seen) seen.own = calls;
    const gate = (parent?.gate ?? ctx.gate).for(owner, calls, work !== undefined);
    if (mine) mine.gate = gate; // its own subagents' gates are made from it (step 24)
    const session: Session = new Session({
      lead: provider,
      ...(fallback ? { fallback } : {}),
      tools,
      system,
      ctx: { ...ctx, ...inCopy, gate },
      bus,
      subagent: true,
      id: t.id, // names it in its saving line
      ...(own ? { transcript: own } : {}),
      ...(hooks ? { hooks } : {}),
      ...(paths ? { paths } : {}),
      // A writer the lead started takes what its own subagents left for it with each request (step 24; A16), and, as its
      // turn would end with no failure, its words or none, what was still to come, once (#writer; answers 67 to 69 and
      // 71); before each request it has its place (answer 70). While every call it has in flight only waits for its own
      // subagents, it does not count itself (`ownWaiting`; step 25, answer 75).
      // Any writer takes what its own background commands left for it (step 26; A16).
      ...(work ? { inbox: () => this.take(t.id) } : {}),
      ...(work && t.parent === undefined
        ? {
            ...(this.opts.budget ? { ownWaiting: () => this.opts.budget!.waiting(t.id) } : {}),
            ...(lent ? { late: () => (failure ? Promise.resolve(false) : lent.late()), placed: lent.placed } : {}),
          }
        : {}),
      // A reconnect's grey line goes to the lead's bus, which shows it, as the servers' own lines do. A writer with its
      // own servers gets all of their tools, its calls through its gate as the lead's are, a lent server's trusted ones
      // only (step 29; choices 6 and 21).
      ...(servers
        ? { mcp: mcpTools(servers, this.opts.bus, approveOf(servers)) }
        : this.opts.mcp ? { mcp: mcpTools(this.opts.mcp, this.opts.bus, approveOf(this.opts.mcp), { trustedOnly: true }) } : {}),
      ...(takenAway ? { takenAway } : {}),
      ...(this.opts.budget ? { budget: this.opts.budget } : {}),
      ...(this.opts.interactive !== undefined ? { interactive: this.opts.interactive } : {}),
    });
    t.messages = session.messages;
    t.state = "running";
    this.#changed();
    // Its working time, from its place until it ends (release 12a plan, step 16; A14); a writer's is #writer's, until its
    // merge has ended (release 12b plan, step 25).
    const working = copy ? undefined : this.opts.budget?.subagent(t.id);
    let ended: Ended | void;
    try {
      // SubagentStart before its first request, matched on Claude Code's name for it (release 8b plan, Task 9; a
      // writer's, general-purpose, release 12b plan, step 23), its text for the model at the start of its first message
      // (choice 6). A stop while its hooks run ends them (run.ts), and the subagent as any stop does.
      if (hooks) {
        try {
          session.waitForNext((await hooks.fire("SubagentStart", {}, { match: hooks.agentType, signal })).context);
        } catch (err) {
          if (!signal.aborted) throw err;
        }
      }
      if (signal.aborted) return null;
      // A round's skill runs in the round's own place, and is never handed the lead's command runner (D16): with the
      // sandbox off, `ctx` holds that one, and the round has none.
      const skill = round?.skill && this.opts.roundSkill!(round.skill.skill, round.skill.args, {
        root: at!, gate, model: provider, owner, tasks: this, skillFile: ofSkill!,
        picked: (model) => void (model ? this.#skillModels.set(t.id, model.id) : this.#skillModels.delete(t.id)),
        ...(hooks ? { hooks } : {}), ...(boxed ? { executor: boxed.executor } : {}),
      });
      const parts = round?.after?.length ? [{ type: "text" as const, text: t.task }, ...round.after] : t.task;
      ended = await session.send(parts, signal, undefined, undefined, skill);
    } finally {
      working?.();
      if (!copy) this.#release(); // a writer's, after its copy's end (#writer)
    }
    if (signal.aborted) return null;
    // Its own request refused, or its turn ended by the budget's stop before stop() reached it: failed with W31 (release
    // 12a plan, step 16).
    if (ended && "limit" in ended) {
      if (seen) seen.limited = true; // a writer's W71 says it was stopped (#writer; step 21's review)
      if (t.round) t.round.limit ??= ended.limit;
      return { state: "failed", text: subagentStopped(t.id, ended.limit) };
    }
    // A round's skill that did not run, nothing sent: a UserPromptExpansion hook's block or stop has said so itself, and any
    // other reason is said here, once, in the round's name (D16), and whether it is a failure or a refusal.
    if (t.round && ended && ("unexpanded" in ended || "blocked" in ended || ("stopped" in ended && ended.unsent))) t.round.skillNotRun = true;
    if (ended && "unexpanded" in ended) {
      this.opts.bus.emit("note", `${t.id}: ${ended.unexpanded}`, !ended.declined);
      return { state: "failed", text: ended.unexpanded };
    }
    // Its model reported it was stuck: never done, so a writer's edits are not merged (release 13a plan, step 9).
    if (ended && "stuck" in ended) {
      if (t.round) t.round.stuck = ended.stuck;
      return { state: "failed", text: ended.stuck, stuck: ended.stuck };
    }
    const last = session.messages.at(-1);
    const text = last?.role === "assistant" ? last.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n") : "";
    // A hook's continue: false in its session, at any of its events, ends it as stopped, never the lead's turn (release 8b
    // design, "What a hook's answer does"). At SubagentStop it came after the answer, which is kept, the stop's line after
    // it (the user's choice, 2026-11-09); a stop during a round of calls leaves no answer.
    if (ended && "stopped" in ended) {
      const line = `${t.id} was stopped by a hook${ended.stopped ? `: ${ended.stopped}` : "."}`;
      if (!text.trim()) return { state: "stopped", text: line, hook: ended.stopped };
      return { state: "stopped", text: `${text}\n${line}`, stop: { answer: text, line }, hook: ended.stopped };
    }
    if (text.trim() && !failure) return { state: "done", text };
    if (t.round && !failure && !t.round.skillNotRun) t.round.noAnswer = true;
    return { state: "failed", text: failure?.message ?? "it ended without an answer" };
  }

  // Release 12c plan, step 9: a Claude Code task, once it has its place and was admitted, on the host: a reader in the
  // folder the lead works in, a writer in its copy's work/ (`copy`: #writer goes 12b's way around it, and holds its
  // place and working time). In order: the sign-in check with the run's own environment, a refusal ending it as not
  // started with W99; then, nothing awaited in between, the budget's start (the limits checked again, and a key task's
  // sum set aside as its money cap), a refusal ending it as not started with W98e's or W98j's text, or as the
  // admission's is when a limit has run out; then the run, which the task's stop ends. Null once stopped. Its answer is
  // cut so W101 after it always survives, W101's time counted from the task's making; a failure is W100's line alone.
  // The program not found and the key not set, which the hand-off refuses before the task is made (step 17), end it as
  // not started with W98c's or W98d's text too (step 9's review fixes).
  // Release 12c plan, step 16: with a box kit (the sandbox live or copy), never on the host: once the key is
  // found, its own box is started (W76's `starting its container`), a reader's read-only over the folder the lead's box
  // runs over, a writer's over its copy's work/, its room taken with its place (#needsRoom); a refusal ends it as not
  // started with the box's words. The sign-in check and the run are that box's (claudeBox.ts), with no MCP server, and
  // no program looked for on the host. However it ends, the box is stopped after its run, whose stop kills the run's
  // group in the box first; its room is given back once the box is known gone, before its place. A writer's `boxed`
  // says whether it is, for #writer, which reads the copy only then.
  // Release 13a plan, step 6: in a loop, the ledger is asked again right before the budget's start, as the check was
  // waited for, and a key task's sum set aside is on disk before its run starts, its outcome before the budget's end; a
  // refusal ends it as not started with the ledger's reason, nothing left set aside.
  async #claude(t: SubagentTask, signal: AbortSignal, own: Transcript | undefined, copy?: WriterCopy, boxed?: { gone: boolean }): Promise<Result | null> {
    const { form, model } = readWorker(t.model)!;
    const notStarted = (text: string): Result => ({ state: "failed", text, notStarted: true });
    t.state = "running";
    this.#changed();
    const working = copy ? undefined : this.opts.budget?.subagent(t.id);
    // From the budget's start until its money is settled; a plan task's, or one with no controller, holds nothing.
    let held: { cap: number | undefined; end: (how: ClaudeEnd) => void } | undefined;
    let end: ClaudeRunEnd | undefined;
    let tokens: Usage | undefined;
    const kit = this.opts.kit;
    const inBox = kit?.box !== undefined;
    let box: ClaudeBox | undefined;
    let left = false; // a box of its may still be there, its stop not confirmed
    try {
      // A box kit with no Claude Code box is a caller's mistake (BoxKit requires it): the task fails before anything is
      // looked for or run, never falling back to the host (step 16's review, answer 41).
      if (inBox && typeof kit!.box!.claude !== "function") throw new Error("a box kit was given with no Claude Code box");
      const from = this.opts.env ?? process.env;
      const made = workerEnv(form, from);
      if (!("env" in made)) return notStarted(writerNotStarted(t.id, NOT_HANDED.noKey));
      let auth: AuthStatusRun;
      let program: Program | undefined;
      const cwd = copy?.work ?? this.opts.ctx.root;
      if (inBox) {
        const worker = form === "key" ? { form, key: made.env.ANTHROPIC_API_KEY! } : { form };
        t.stage = "starting";
        this.#changed();
        let started: ClaudeBox | { refused: string; gone: boolean };
        try {
          started = await kit!.box!.claude({ worker, folder: copy?.work ?? kit!.folder, writes: copy !== undefined }, t.id);
        } finally {
          delete t.stage;
          this.#changed();
        }
        if ("refused" in started) {
          if (!started.gone) left = true;
          return notStarted(writerNotStarted(t.id, started.refused));
        }
        box = started;
        if (signal.aborted) return null;
        auth = box.signIn(signal);
      } else {
        program = (this.opts.claudeProgram ?? claudeProgram)(from);
        if (!program) return notStarted(writerNotStarted(t.id, NOT_HANDED.noProgram));
        auth = hostAuth(program, cwd, made.env, signal);
      }
      let refused: string | undefined;
      try {
        refused = await checkSignIn(auth, form);
      } catch (err) {
        if (signal.aborted) return null;
        throw err;
      }
      if (signal.aborted) return null;
      if (refused !== undefined) return notStarted(writerNotStarted(t.id, refused));
      let start: ClaudeStart = { cap: undefined, end: () => {} };
      const ledger = this.opts.budget?.ledger;
      try {
        ledger?.mayStart();
        if (this.opts.budget) start = this.opts.budget.startClaude(t.id, form);
      } catch (err) {
        if (err instanceof BudgetRefusal) return notStarted(subagentNotStarted(t.id, err.reason));
        if (err instanceof LedgerBlocked) return notStarted(err.message);
        throw err;
      }
      if ("refused" in start) {
        return notStarted(writerNotStarted(t.id, start.refused === "time" ? NOT_HANDED.timeNeeded : nothingLeft(start.spent, start.aside, start.tasks)));
      }
      if (ledger && form === "key") {
        const { cap, end: letGo } = start;
        try {
          const outcome = ledger.aside(t.id, cap);
          start = { cap, end: (how) => (outcome(how), letGo(how)) };
        } catch (err) {
          letGo("never started");
          if (err instanceof LedgerBlocked) return notStarted(err.message);
          throw err;
        }
      }
      held = start;
      const run = { task: t.task, ...(model === undefined ? {} : { model }), ...(start.cap === undefined ? {} : { cap: start.cap }) };
      const onEvent = (e: ClaudeEvent) => {
        if (e.kind === "result") tokens = e.tokens;
        this.#step(t, e, own);
      };
      end = box
        ? await box.run({ run, signal, onEvent })
        : await claudeRun({ program: program!, cwd, env: made.env, run: { kind: copy ? "hostWriter" : "reader", ...run }, signal, onEvent });
      // The hold is ended first and only then let go of, and its usage event sent last: an end that throws is tried
      // again on the way out, and a usage listener that throws never has the hold ended, or the event sent, twice.
      const { line: cost, usage } = this.#settle(t, form, start, end, tokens);
      held = undefined;
      if (usage) this.opts.bus.emit("usage", usage);
      if (end.kind === "stopped") return null;
      if (end.kind === "failed") return { state: "failed", text: end.why };
      const line = afterAnswer(workerName(form, model), Date.now() - t.started, cost);
      return { state: "done", text: `${truncateLeaving(end.answer, line.length + 1)}\n${line}` };
    } finally {
      // Ended on every way out: a hold never ended would keep its money set aside, and the lead refused, for good. A
      // hold still here was never ended, or its end threw: it is ended now, and its usage event sent.
      // Its box is stopped even if that end throws again (step 16).
      try {
        if (held) {
          const { usage } = this.#settle(t, form, held, end, tokens);
          if (usage) this.opts.bus.emit("usage", usage);
        }
      } finally {
        if (box && !(await box.stop().catch(() => false))) left = true;
        if (boxed && left) boxed.gone = false;
        if (inBox && !left) this.#unroom(t.id);
      }
      working?.();
      if (!copy) this.#release(); // a writer's, after its copy's end (#writer)
    }
  }

  // One event of a Claude Code task's run (release 12c plan, step 9): its text and calls, and its tools' results,
  // become its messages and its file's lines, as a subagent's are, each call its latest; its result's output tokens
  // and the plan's allowance figures are kept on it.
  #step(t: SubagentTask, e: ClaudeEvent, own: Transcript | undefined): void {
    let message: Message | undefined;
    if (e.kind === "message") {
      const parts: Part[] = [...e.text.map((text) => ({ type: "text" as const, text })), ...e.toolCalls.map((c) => ({ type: "tool_call" as const, ...c }))];
      const last = e.toolCalls.at(-1);
      if (last) t.lastTool = { name: last.name, input: last.input };
      if (parts.length) message = { role: "assistant", parts };
    } else if (e.kind === "toolResult") {
      message = { role: "user", parts: [{ type: "tool_result", callId: e.id, output: e.text, isError: e.isError }] };
    } else if (e.kind === "rateLimit") {
      t.allowance = { ...t.allowance, ...(e.fiveHour === undefined ? {} : { fiveHour: e.fiveHour }), ...(e.sevenDay === undefined ? {} : { sevenDay: e.sevenDay }) };
    } else if (e.kind === "result" && e.tokens) t.output = e.tokens.output;
    if (message) {
      t.messages.push(message);
      own?.write({ t: "message", message });
    }
    this.#changed();
  }

  // A Claude Code task's money at its run's end (release 12c plan, step 9), with W101's cost part. A plan task's figure
  // is kept on it, never settled and never sent as a usage event. A key task's hold is ended with its reported cost,
  // "never started" or "lost" (no run's end: an error on the way), and one usage event, given back for #claude to send
  // once the hold is let go of, tells the session's totals what the budget counted: the reported cost; a capped lost
  // one's whole sum; an uncapped lost one's charge of unknown size (stats.ts), which the status line marks. Usage
  // events never reach the budget, which metered.ts alone settles.
  #settle(t: SubagentTask, form: WorkerForm, held: { cap: number | undefined; end: (how: ClaudeEnd) => void }, end: ClaudeRunEnd | undefined, tokens: Usage | undefined): { line: string; usage?: Events["usage"][0] } {
    const usd = end === undefined || end.cost === "not reported" ? undefined : end.cost;
    if (form === "plan") {
      if (usd === undefined) return { line: RUN_COST.plan };
      t.cost = usd;
      t.listReported = true;
      return { line: planList(units(usd)) };
    }
    if (end && !end.started) {
      held.end("never started");
      return { line: RUN_COST.lost };
    }
    held.end(usd === undefined ? "lost" : { usd });
    const event = { provider: t.model, usage: tokens ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, task: t.id };
    if (usd !== undefined) {
      t.cost = usd;
      return { line: keyCost(units(usd)), usage: { ...event, cost: usd } };
    }
    if (held.cap !== undefined) {
      t.cost = held.cap / UNITS_PER_DOLLAR;
      return { line: asideCounted(held.cap), usage: { ...event, cost: t.cost } };
    }
    t.costUnknown = true;
    return { line: RUN_COST.lost, usage: { ...event, priceKnown: false } };
  }

  // A command that came to its end by itself (choice 5). A command the list already stopped or timed out has had its
  // ending recorded, so the end its kill settles `done` with is ignored. With nothing unread the line is the plan's own,
  // in place of deliver's "No new output." ("Lines this plan adds").
  #exited(t: CommandTask, r: ExecResult): void {
    if (t.state !== "running") return;
    // The box's kill has run: the stop counts now (user choice 36). A command that ended by itself while the kill was on
    // its way is said stopped by whoever stopped it too: it was asked to stop, and the end it raced the kill with is not
    // said (kept so in the PR #18 fixes' review).
    if (t.stopping) return this.#stopped(t, t.stopping);
    t.code = r.code;
    t.signal = r.signal;
    const head = `Background command ${t.id} (${headCommand(t.command)}) ${r.code !== null ? `ended with exit code ${r.code}` : `was killed by ${r.signal}`}`;
    const text = () => (t.run.log.unread() ? deliver(`${head}:`, t.run.log, t.id) : `${head}, with no new output.`);
    this.#ended(t, r.code === 0 ? "done" : "failed", { text, wake: true });
  }

  // Choice 23. The error is cut as a command is, so the head stays short and the output has room (As built, Task 1). A
  // box stop whose kill failed ends so too, and the model is told once (choice 7): a user's or stop_task's entry starts no
  // turn, as its stop's would not, and stop_task's reply, when it came, takes it (told); the -p limit's wakes the lead,
  // saying it failed at the limit (user choices 36 and 39, PR #18 review and its second review). The budget's names its
  // limit in W32b, starting no turn (answers.md item 38).
  #failed(t: CommandTask, err: unknown): void {
    if (t.state !== "running") return;
    t.error = headCommand(errorText(err));
    if (t.stopping === "budget") {
      return this.#ended(t, "failed", { text: backgroundKillFailed(t.id, headCommand(t.command), t.ranOut!, t.error), wake: false });
    }
    const head = `Background command ${t.id} (${headCommand(t.command)}) failed${t.stopping === "limit" ? " at its background time limit" : ""}: ${t.error}`;
    this.#ended(t, "failed", { text: () => deliver(head, t.run.log, t.id), wake: !t.stopping || t.stopping === "limit" });
  }

  // The budget's stop of one command, with the limit that ran out (release 12a plan, step 17).
  #budgetStop(t: CommandTask, reason: Reason): void {
    t.ranOut = reason;
    this.#stop(t, "budget");
  }

  // The -p limit (choice 8). A stop already waiting for the box's kill stands (user choice 36, PR #18 review).
  #limit(t: CommandTask): void {
    if (!t.stopping) this.#stop(t, "limit");
  }

  // On the host `done` has settled already, so the stop counts at once. In the box it counts once the kill has run there,
  // the command still running meanwhile: #exited or #failed ends it (user choice 36, PR #18 review).
  #stop(t: CommandTask, by: "user" | "tool" | "limit" | "budget"): void {
    t.run.stop();
    if (t.run.stopsLater) t.stopping = by;
    else this.#stopped(t, by);
  }

  // The -p limit's entry is in the design's words ("With -p"), the output read from the log, as the box's `done` has none
  // for a stopped command (As built, Task 3). A stop by the user or stop_task is said at the next turn without starting
  // one, as a stopped subagent's note is (choice 7). The budget's stop is said in W32 the same way, starting no turn
  // (release 12a plan, step 17).
  #stopped(t: CommandTask, by: "user" | "tool" | "limit" | "budget"): void {
    t.stoppedBy = by;
    if (by === "limit") {
      const head = `Background command "${headCommand(t.command)}" was stopped after reaching its background time limit`;
      return this.#ended(t, "stopped", { text: () => deliver(head, t.run.log, t.id), wake: true });
    }
    const text =
      by === "budget" ? backgroundStopped(t.id, headCommand(t.command), t.ranOut!)
      : `Background command ${t.id} (${headCommand(t.command)}) was stopped by ${by === "user" ? "the user" : "stop_task"}.`;
    this.#ended(t, "stopped", { text, wake: false });
  }

  // `said`: the ending's entry for the lead, with its line written; none for a close (choice 29, the user's).
  #ended(t: CommandTask, state: "done" | "failed" | "stopped", said?: { text: string | (() => string); wake: boolean }): void {
    clearTimeout(this.#timers.get(t.id));
    this.#timers.delete(t.id);
    this.#working.get(t.id)?.();
    this.#working.delete(t.id);
    t.state = state;
    t.ended = Date.now();
    if (said) {
      this.opts.transcript?.()?.write({ t: "command-ended", id: t.id, state });
      this.#inbox.push({ id: t.id, kind: "command", ...said, ...(t.parent === undefined ? {} : { to: t.parent }) });
    }
    this.#changed();
    this.opts.commandEnded?.();
  }

  // Resolves true once a place is free, taking it; false if the subagent is stopped first. `writer`: one whose container
  // needs room too (release 12b plan, step 27; choice 15, A7), which takes both in this same synchronous step, before its
  // copy or its container is started, so writers started together never both take the last room; it waits in line
  // holding neither, shown as W76's `waiting for a container` while a place is free and room is not.
  #place(signal: AbortSignal, writer?: SubagentTask): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (this.#free > 0 && this.#fits(writer)) {
      this.#take(writer);
      this.#shown();
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const entry: { go: () => void; writer?: SubagentTask } = {
        go: () => {
          signal.removeEventListener("abort", leave);
          resolve(true);
        },
        ...(writer ? { writer } : {}),
      };
      const leave = () => {
        this.#line = this.#line.filter((e) => e !== entry);
        if (writer?.stage === "container") delete writer.stage;
        resolve(false);
      };
      this.#line.push(entry);
      signal.addEventListener("abort", leave, { once: true });
      this.#shown();
    });
  }

  #release(): void {
    this.#free++;
    this.#wake();
  }

  // Step 27: whether a writer's container has room now: none needed, or the kit's rule for one more beside those whose
  // room is taken (writerFits), or past it, a writer's own subagent whose parent waits for it (choice 16): in the
  // foreground, where its parent's delegate call waits, or at its parent's finish, `waiting for its subagents`.
  #fits(writer: SubagentTask | undefined): boolean {
    if (!writer) return true;
    const parent = writer.parent === undefined ? undefined : this.get(writer.parent);
    if (parent?.kind === "subagent" && (!writer.background || parent.stage === "subagents")) return true;
    return this.opts.kit!.box!.fits(this.#roomed.size);
  }

  #take(writer: SubagentTask | undefined): void {
    this.#free--;
    if (!writer) return;
    this.#roomed.add(writer.id);
    if (writer.stage === "container") delete writer.stage;
  }

  // A writer's room given back, its container gone or never started; a writer in line may then start (step 27).
  #unroom(id: string): void {
    if (this.#roomed.delete(id)) this.#wake();
  }

  // Each writer in line waits for a container while a place is free (it was passed for room alone), and for a place
  // otherwise, as W76 has it: `waiting` stays for a --max-tasks place (step 27). Its state is `running` while it shows a
  // W76 state, as each of a writer's states is shown (TaskPanel).
  #shown(): void {
    const container = this.#free > 0;
    let changed = false;
    for (const { writer } of this.#line) {
      if (!writer || (writer.stage === "container") === container) continue;
      writer.state = container ? "running" : "waiting";
      if (container) writer.stage = "container";
      else delete writer.stage;
      changed = true;
    }
    if (changed) this.#changed();
  }

  // A writer's waits for its own subagents (release 12b plan, step 24; choice 16, A8, read literally): the first of them
  // gives its place back, however many run at once; the last to end takes one again if one is free, and otherwise it
  // waits in line for one before its next request or its merge (#writer; answer 70, in place of A8's going on without).
  // Its first wait also lets its own subagents waiting for a container past the rule (#fits; step 27), so the line is
  // looked at again then, a place given back or not.
  #lend(id: string): void {
    const w = this.#writers.get(id);
    if (!w || w.waits++ > 0) return;
    if (w.holds) {
      w.holds = false;
      this.#free++;
    }
    this.#wake();
  }

  #back(id: string): void {
    const w = this.#writers.get(id);
    if (!w || --w.waits > 0 || w.holds || this.#free <= 0) return;
    this.#free--;
    w.holds = true;
    this.#shown();
  }

  // In order; a writer whose container has no room is passed, keeping its turn, by any after it that may start (A7).
  #wake(): void {
    for (const entry of [...this.#line]) {
      if (this.#free <= 0) break;
      if (!this.#fits(entry.writer)) continue;
      this.#line = this.#line.filter((e) => e !== entry);
      this.#take(entry.writer);
      entry.go();
    }
    this.#shown();
  }

  #changed(): void {
    this.opts.bus.emit("tasks");
  }
}
