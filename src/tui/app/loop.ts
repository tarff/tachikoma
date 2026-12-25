import { type Budget, type BudgetOptions, BudgetRefusal, type LimitKind } from "../../core/budget.js";
import { timeText } from "../../core/budgetText.js";
import { type Bus, type ErrorEvent, failsRun } from "../../core/bus.js";
import { inLoop, type LoopContext, loopNow, outsideLoop } from "../../core/loopContext.js";
import { Ledger } from "../../core/loopLedger.js";
import type { LoopHow } from "../../core/loopRecord.js";
import { hasLimit, type LimitsSet, localUnderCostAlone } from "../../core/loopRules.js";
import {
  ALREADY_RUNNING, costAlone, type Every, everyState, FREE_REQUEST, loopFinished, NO_COMMANDS, noRequest, noteBefore, untilState,
  waitingForLimit, waitingLine, WINDOW_ENDED, WINDOW_NEEDS_LIMIT, windowRound,
} from "../../core/loopText.js";
import { visible } from "../../core/permissions.js";
import type { Ended } from "../../core/session.js";
import type { CommandTask, LoopRound, SubagentTask, Tasks } from "../../core/tasks.js";
import { timerSchedule } from "../../core/timerLoop.js";
import type { Part } from "../../core/types.js";
import { runUntil } from "../../core/untilLoop.js";
import type { Executor } from "../../exec/executor.js";
import { headCommand } from "../../exec/log.js";
import { when } from "../../sandbox/copies.js";
import type { Skill } from "../../skills/load.js";
import { nextWaitTool } from "../../tools/loop.js";
import type { Line } from "../describe.js";
import type { LoopStart } from "../loopArgs.js";
import { gray, NAMES } from "./constants.js";

// /loop in the window (release 13a plan, part 2c; its D1 to D3, D6, D7 and D19), over the few functions it is handed, so
// that it needs no screen. An until-done loop's rounds, check, stuck rule and order of endings are runUntil's, as -p's are.
// A timer loop's rounds are background subagents that write, one at a time (D8, D10), which start as -p's do, by timerSchedule
// (D9, D11); a skill as its prompt is read afresh for each round, which runs it (D16). Nothing of a loop is saved.

// The lines that only the window says (approved 2026-12-25, answers.md items 347 and 360).
const WORDS = {
  command: (first: string) => `A loop's prompt cannot be a command (${first}).`,
  request: "The loop ended: a request failed.",
  turn: "The loop ended: a hook stopped its turn, or its prompt could not be sent.",
  limit: "The loop ended: a limit ran out.",
  check: "The loop ended: the check did not complete.",
  skill: (n: number) => `The loop ended: round ${n}'s skill did not run.`,
  round: (n: number) => `loop round ${n}`, // a timer round's task
  // The working line's labels, of the same item.
  checking: "Running the check",
  waiting: "Waiting for the loop's background commands",
};

// How a turn the loop sent, or let go first, went: it opened a list; it was sent and is over, `stopped` when its own stop
// was used, by a key or by the loop's; or it could not complete, as something threw, which has been said.
export type TurnSent = "list" | { ended: Ended | void; stopped: boolean } | { threw: unknown };

// What goes next in the window (D18), asked by the loop between its turn and its check: what waits first, in the queue or as
// background answers, ready to be sent; nothing waiting; something held for now, as by an open question or list; or nothing
// any more, as the window is closing. The loop's own wait does not count as something running. `send` takes it from where
// it waits, only then, and sends it as the window does; `stop` stops it, and it is back only once that has really ended.
// `users`: it is what the user typed, not a turn that reads background answers.
export type GoesNext = { users: boolean; send: (stop: AbortSignal) => Promise<TurnSent> } | "nothing" | "held" | "closing";

export interface LoopParts {
  // Sends one turn: the prompt as it was typed, or a later round's parts. `stop` stops it, and it is back only once it has
  // really ended.
  send: (prompt: string | Part[], stop: AbortSignal) => Promise<TurnSent>;
  next: () => GoesNext; // a look: it changes nothing and wakes nobody
  // Has `wake` called whenever what goes next, a task or `changing` may have changed, until the function it gives is called.
  listen: (wake: () => void) => () => void;
  // Whether the conversation is being changed, as by /clear, so that no timer round may start: a look, as `next` is.
  changing: () => boolean;
  // The working line's label while the loop itself is at work, its check or its wait for commands, when a key's stop is
  // stop("turn"); undefined when it no longer is, or while something is held. It must not throw.
  doing: (label: string | undefined) => void;
  tasks: Pick<Tasks, "all" | "start" | "stop" | "writes">;
  clock?: Pick<BudgetOptions, "now" | "setTimer" | "clearTimer">; // for tests, a timer loop's, which must be the budget's
  sandbox: "off" | "live" | "copy";
  executor: Pick<Executor, "start">; // the check's, with `cwd`
  cwd: string;
  budget: Budget;
  models: () => string[]; // everyone taking part now, as `provider:model`
  skill: (first: string) => Skill | undefined; // the skill a first word names, as read last, when the user may type it
  // Reads the skills again. One that cannot be read then, as while its folder is copied, throws nothing: it is not found.
  readSkills: () => Promise<void>;
  bus: Bus; // the window's, for its errors
  say: (line: Line) => void; // escaped already
}

// Who stopped a loop: /loop stop, a key, or the window's closing. The names of its ending's lines.
export type StoppedBy = Exclude<keyof typeof WINDOW_ENDED, "passed">;

// The loop that runs, or has been stopped and is not over yet.
export interface RunningLoop {
  readonly repeat: LoopStart["repeat"];
  readonly max: number | undefined; // the rounds limit
  round: number; // a timer loop's: the last that was started, also between rounds
  next?: number; // a timer loop's between rounds: when the next starts, by the clock; gone by while that round is held back
  sent: number; // the requests its own work has made
}

export function windowLoops(o: LoopParts) {
  const clock: Required<NonNullable<LoopParts["clock"]>> = {
    now: () => Date.now(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
    ...o.clock,
  };
  // `stop`: its own, which its ledger uses too. `cut`: for what it lets go first, which its ledger never stops, nor does
  // /loop stop while that is the user's own (`users`; answers.md item 382); and for a timer loop's round, which goes on to
  // its end after a request that cost nothing.
  let now: (RunningLoop & { stop: AbortController; cut: AbortController; users: boolean; by?: StoppedBy }) | undefined;

  // The limits in force now for a loop with this rounds limit.
  const limits = (rounds: number | undefined): LimitsSet => {
    const { time, requests, cost } = o.budget.snapshot();
    return { rounds, time: time.max, requests: requests.max, cost: cost.max };
  };
  // W16, while the cost limit would be the only one and someone taking part costs nothing.
  const costRule = (rounds: number | undefined): string | undefined => {
    const model = localUnderCostAlone(limits(rounds), o.models());
    return model && costAlone("The cost limit", visible(model));
  };

  const refuse = (text: string): undefined => void o.say({ text, color: "error" });
  // Starts a loop, or says in one red line why not and gives undefined. Settled once the loop is over, its ending said; it
  // rejects only for what nothing here expects, the loop over then too.
  const start = ({ repeat, maxRounds: max, prompt, first }: LoopStart): Promise<void> | undefined => {
    if (now) return refuse(ALREADY_RUNNING);
    const timer = "every" in repeat;
    if (timer && !o.tasks.writes) throw new Error("a timer loop needs subagents that write"); // every window has them
    if (!hasLimit(limits(max))) return refuse(WINDOW_NEEDS_LIMIT);
    const costs = costRule(max);
    if (costs !== undefined) return refuse(costs);
    // A command of the window's, which wins over a skill of its name, or a mistyped one, which would be a paid turn.
    if (NAMES.includes(first.toLowerCase()) || (/^\/[^\s/:]+$/.test(first) && !o.skill(first)))
      return refuse(WORDS.command(visible(first)));
    // A timer round takes no server's prompt, but a skill, which may be spelled as one.
    const named = timer && o.skill(first) ? first : undefined;
    if (timer && !named && /^\/[^\s/:]+:\S/.test(first)) return refuse(WORDS.command(visible(first)));
    now = { repeat, max, round: 1, sent: 0, stop: new AbortController(), cut: new AbortController(), users: false };
    if ("until" in repeat) {
      o.say(gray(untilState(visible(repeat.until), 1, max)));
      return untilDone(now, repeat.until, prompt);
    }
    const starts = everyState(repeat.every, 1, max);
    o.say(gray(o.sandbox === "off" ? `${starts}\n${NO_COMMANDS}` : starts)); // one line said, so no empty row comes between
    return timed(now, repeat.every, prompt, named);
  };

  // What the work of either kind needs, until `over`, when the loop is: its ledger, the context its requests are made in,
  // and its last line after a request that cost nothing, none when an error the window showed had it.
  const opened = (loop: NonNullable<typeof now>, kind: LoopContext["kind"]) => {
    const ledger = new Ledger({
      add: (row) => void (row.row === "sent" && loop.sent++),
      time: () => o.budget.snapshot().time.used,
      stop: () => loop.stop.abort(),
      // None once the loop is over: what it left running is the chat's then, and one that costs nothing stops nothing.
      limits: () => (now === loop ? limits(loop.max) : {}),
    });
    ledger.ready();
    const context: LoopContext = { kind, ledger, budget: o.budget };
    let freeSaid = false;
    const onError = (e: ErrorEvent) => {
      if (e.kind !== "tool" && loopNow() === context && e.message.includes(FREE_REQUEST)) freeSaid = true;
    };
    o.bus.on("error", onError);
    const over = () => {
      now = undefined;
      o.bus.off("error", onError);
    };
    return { ledger, context, free: () => (freeSaid ? undefined : FREE_REQUEST), over };
  };

  const untilDone = async (loop: NonNullable<typeof now>, command: string, prompt: string): Promise<void> => {
    const { max, stop: { signal }, cut } = loop;
    const { ledger, context, free, over } = opened(loop, "until");
    let turn: Ended | void; // how its last turn ended
    let sending = false;
    let own: CommandTask[] = []; // the background commands that turn started, a writer's not among them
    let failed = false; // a request of its own turn's
    const onError = (e: ErrorEvent) => {
      if (sending && failsTurn(e)) failed = true;
    };
    const send = async (what: string | Part[]): Promise<Ended | void> => {
      sending = true;
      const before = new Set(o.tasks.all);
      const got = await inLoop(context, () => o.send(what, signal)).finally(() => (sending = false));
      own = o.tasks.all.filter((t): t is CommandTask => t.kind === "command" && t.parent === undefined && !before.has(t));
      if (got === "list" || "threw" in got) return (turn = { unsupplied: true }); // a prompt that could not be sent
      if (got.stopped) stop("turn");
      return (turn = got.ended);
    };
    let label: string | undefined;
    const doing = (to: string | undefined) => {
      if (to !== label) o.doing((label = to));
    };
    // Before the check (D6): what waits goes first, none of it the loop's work, nor its ending the loop's; then the loop's own
    // commands are waited for, with no time limit of its own. A stop or a hard limit ends the wait. A turn that did not end
    // plainly is handed back at once, what waits left for the window to send after the loop.
    const wait = async (first: Ended | void): Promise<Ended | void> => {
      if (first || failed) return first;
      let woken = false; // since the last look
      let up = () => {};
      const wake = () => {
        woken = true;
        up();
      };
      const deaf = [o.listen(wake), o.budget.onChange(wake)]; // the budget tells of a limit that ran out
      signal.addEventListener("abort", wake);
      try {
        while (!signal.aborted && !o.budget.signal.aborted) {
          woken = false;
          const next = o.next();
          if (next === "closing") stop("closing");
          else if (typeof next === "object") {
            doing(undefined);
            loop.users = next.users;
            const got = await outsideLoop(() => next.send(cut.signal)).finally(() => (loop.users = false));
            if (got !== "list" && "ended" in got && got.stopped) stop("turn");
          } else {
            const running = own.some((t) => t.state === "running");
            if (next === "nothing" && !running) break;
            doing(running && next !== "held" ? WORDS.waiting : undefined); // what holds it may have a label of its own
            if (!woken) await new Promise<void>((r) => (up = r));
          }
        }
      } finally {
        doing(undefined);
        for (const off of deaf) off();
        signal.removeEventListener("abort", wake);
      }
      return first;
    };
    // The ending's line, unless runUntil has said it (the rounds, a stuck model, W16).
    const ending = (how: "passed" | LoopHow): string | undefined => {
      switch (how) {
        case "passed": return WINDOW_ENDED.passed;
        case "stopped": return WINDOW_ENDED[loop.by!];
        case "time": case "requests": case "cost": case "unknown": return WORDS.limit;
        case "failed": return failed ? WORDS.request : turn && !("stuck" in turn) ? WORDS.turn : WORDS.check;
        case "free": return free();
      }
    };
    o.bus.on("error", onError);
    let how: "passed" | LoopHow;
    try {
      how = await runUntil({
        executor: o.executor, cwd: o.cwd, command, budget: o.budget, ledger, signal, prompt, round: 1, max, send,
        add: (row) => {
          if (row.row === "round") loop.round = row.n;
          else doing(row.row === "check begun" ? WORDS.checking : undefined);
        },
        wait,
        failed: () => failed,
        rules: () => {
          const line = costRule(max);
          return line === undefined ? undefined : { line, how: "local" };
        },
        say: (line) => o.say(gray(line)),
        emit: () => {},
        ended: () => {},
        close: async () => {},
      });
    } finally {
      over();
      o.bus.off("error", onError);
    }
    const line = ending(how);
    if (line !== undefined) o.say(gray(line));
  };

  // The line as a wait begins for round `n`, which starts then; none for a time too far off for any date.
  const waitsFor = (n: number, start: number): string | undefined => {
    const { counts } = o.budget;
    const { used, max } = o.budget.snapshot().time;
    const out = counts === "wall" && max !== undefined ? clock.now() + max - used : Infinity;
    const at = new Date(Math.min(start, out));
    if (Number.isNaN(at.getTime())) return undefined;
    return (out <= start ? waitingForLimit : waitingLine)(n, when(at.toISOString()));
  };

  // `named`: the prompt's first word, when that is a skill.
  const timed = async (loop: NonNullable<typeof now>, { shortest, longest }: Every, prompt: string, named?: string): Promise<void> => {
    const { max, stop: { signal }, cut } = loop;
    const { ledger, context, free, over } = opened(loop, "every");
    let look = () => {}; // the wait's, while one goes on
    // Each of its looks at the clock is one at the budget too, whose own timer does not count the time the computer sleeps.
    const schedule = timerSchedule({ shortest, longest: longest ?? null }, {
      ...clock, setTimer: (fn, ms) => clock.setTimer(() => (fn(), look()), ms),
    });
    let chosen: { wait: number; note: string | null } | undefined; // by the last round's model
    type Over = { line?: string }; // how the loop ends, with its last line if that is still to be said
    // Runs round `n`, once it may start, to its end, its merge included. Gives how the loop ends, by the first of D10's
    // reasons that holds; undefined when another round follows.
    const round = async (n: number): Promise<Over | undefined> => {
      const end = new AbortController(); // the wait's: a stop came, or a limit that would refuse the round
      let limited = false; // so: the first such limit stands, though it is raised since
      let up = () => {};
      let cutRead = () => {}; // ends the wait for the skills' read, which goes on by itself
      const wake = () => {
        const out = o.budget.turnRefusal();
        // Money set aside for a task may be free again by then: the start itself asks about that.
        if (!limited && out !== undefined && out !== "aside") {
          limited = true;
          try {
            o.budget.admit("subagent");
          } catch {
            // the limit's own line has been said, now or before
          }
        }
        if (limited || signal.aborted) {
          end.abort();
          cutRead();
        }
        up();
      };
      const deaf = [o.listen(wake), o.budget.onChange(wake)]; // the budget tells of a limit that ran out
      signal.addEventListener("abort", wake);
      look = wake;
      try {
        wake();
        loop.next = clock.now();
        const waiting = (_: unknown, start: number) => {
          loop.next = start;
          const line = waitsFor(n, start);
          if (line !== undefined) o.say(gray(line));
        };
        if (n > 1) await schedule.wait(chosen?.wait ?? null, null, end.signal, waiting);
        // The skills are read once nothing is being changed, and again after a change that began meanwhile (D18).
        do {
          while (!end.signal.aborted && o.changing()) await new Promise<void>((r) => (up = r));
          if (named && !end.signal.aborted) await Promise.race([o.readSkills(), new Promise<void>((r) => (cutRead = r))]);
        } while (!end.signal.aborted && o.changing());
      } finally {
        look = () => {};
        loop.next = undefined;
        for (const off of deaf) off();
        signal.removeEventListener("abort", wake);
      }
      // From that last look on nothing is waited for, so nothing can have changed as the round starts.
      if (loop.by) return { line: WINDOW_ENDED[loop.by] };
      if (ledger.blocked) return { line: free() };
      if (limited) return { line: WORDS.limit };
      const costs = costRule(max);
      if (costs !== undefined) return { line: costs };
      const handed: LoopRound = {};
      if (named) {
        const skill = o.skill(named);
        if (!skill) {
          refuse(WORDS.command(visible(named))); // gone, renamed or no longer the user's to type (the user's choice, QC)
          return { line: noRequest(n) };
        }
        handed.skill = { skill, args: prompt.slice(named.length).trim() };
      }
      loop.round = n;
      const before = loop.sent;
      if (longest !== undefined) handed.nextWait = nextWaitTool(shortest, longest, (choice) => (chosen = choice));
      if (chosen?.note) handed.after = [{ type: "text", text: noteBefore(visible(chosen.note)), from: "note" }];
      chosen = undefined;
      schedule.begin();
      let t: SubagentTask;
      try {
        t = inLoop(context, () => o.tasks.start(prompt, { description: WORDS.round(n), background: true, writes: true, round: handed }));
      } catch (err) {
        if (err instanceof BudgetRefusal) return { line: WORDS.limit };
        throw err;
      }
      // Through its task, so that it is told who stopped it; it may have been while the task started.
      const stopRound = () => void o.tasks.stop(t.id);
      if (cut.signal.aborted) stopRound();
      else cut.signal.addEventListener("abort", stopRound);
      await t.done.finally(() => cut.signal.removeEventListener("abort", stopRound));

      const { stoppedBy, limit, stuck, skillNotRun, noAnswer, merged } = t.round!;
      const sent = loop.sent > before;
      const how = stoppedBy || limit ? (merged ? "merged" : "stopped") : stuck !== undefined ? { stuck: visible(stuck) }
        : t.state === "done" ? "finished" : noAnswer ? "noAnswer" : "failed";
      const ended = () => o.say(gray(windowRound(n, max, t.id, how)));
      const by = loop.by ?? (stoppedBy === "user" || stoppedBy === "tool" ? "stopped" : undefined);
      if (by) {
        // Stopped just after it had ended by itself, it may be one whose line would not be true: no request of its failed.
        if (stoppedBy || limit || (sent && !skillNotRun)) ended();
        return { line: WINDOW_ENDED[by] };
      }
      if (limit) return { line: WORDS.limit };
      if (ledger.blocked) return { line: free() };
      if (skillNotRun) return { line: WORDS.skill(n) };
      if (!sent) {
        o.say(gray(visible(headCommand((t.answer ?? "").replace(/\s*[\r\n]+\s*/g, " ")))));
        return { line: noRequest(n) };
      }
      ended();
      return n === max ? { line: loopFinished(n, max) } : undefined;
    };
    let end: Over | undefined;
    try {
      for (let n = 1; !(end = await round(n)); ) n++;
    } finally {
      over();
    }
    if (end.line !== undefined) o.say(gray(end.line));
  };

  // Tells the running loop, if any, to stop; the first to do so is the one its ending names. It is over once what it stopped
  // has ended, or, at /loop stop, the answer to the user's own message, which goes on; a key or the closing stops that too.
  const stop = (by: StoppedBy): void => {
    if (!now) return;
    now.by ??= by;
    if (by !== "stopped" || !now.users) now.cut.abort();
    now.stop.abort();
  };

  // What a /budget change, `kind` set to `value` (undefined removes it), would leave the running loop with, when that is no
  // limit at all, or the cost limit alone with a model on this computer; undefined otherwise. Nothing holds it back once the
  // loop has been stopped.
  const leavesNoLimit = (kind: LimitKind, value: number | undefined): "none" | { local: string } | undefined => {
    if (!now || now.stop.signal.aborted || value !== undefined) return undefined;
    const after = { ...limits(now.max), [kind]: undefined };
    if (!hasLimit(after)) return "none";
    const local = localUnderCostAlone(after, o.models());
    return local === undefined ? undefined : { local };
  };

  // What /loop alone shows of the running loop (W52); undefined with none.
  const state = (): string | undefined => {
    if (!now) return undefined;
    const { repeat, round, max, next } = now;
    if ("until" in repeat) return untilState(visible(repeat.until), round, max);
    return everyState(repeat.every, round, max, next === undefined ? undefined : untilNext(next - clock.now()));
  };

  return {
    get running(): Readonly<RunningLoop> | undefined {
      return now;
    },
    start,
    stop,
    state,
    leavesNoLimit,
  };
}

// The time to the next round as the status line writes it (StatusLine.tsx, untilNext; D14).
const untilNext = (ms: number) => {
  const unit = ms >= 60_000 ? 60_000 : 1000;
  return timeText(Math.max(0, Math.ceil(ms / unit) * unit)) || "0s";
};

// Whether an error reported during the loop's own turn is a failed request of that turn's: of a kind that fails a -p run
// (bus.ts), and not one that another task passed on, which names the task (tasks.ts).
const failsTurn = (e: ErrorEvent) => failsRun(e) && !/^t\d+: /.test(e.attempted);
