import type { Budget, LimitKind } from "../../core/budget.js";
import type { Bus, ErrorEvent } from "../../core/bus.js";
import { inLoop, type LoopContext, loopNow, outsideLoop } from "../../core/loopContext.js";
import { Ledger } from "../../core/loopLedger.js";
import type { LoopHow } from "../../core/loopRecord.js";
import { hasLimit, type LimitsSet, localUnderCostAlone } from "../../core/loopRules.js";
import {
  ALREADY_RUNNING, costAlone, FREE_REQUEST, untilState, WINDOW_ENDED, WINDOW_NEEDS_LIMIT, WINDOW_USAGE,
} from "../../core/loopText.js";
import { visible } from "../../core/permissions.js";
import type { Ended } from "../../core/session.js";
import type { CommandTask, Tasks } from "../../core/tasks.js";
import type { Part } from "../../core/types.js";
import { runUntil } from "../../core/untilLoop.js";
import type { Executor } from "../../exec/executor.js";
import type { Line } from "../describe.js";
import type { LoopStart } from "../loopArgs.js";
import { gray, NAMES } from "./constants.js";

// /loop in the window (release 13a plan, part 2c; its D1 to D3, D6, D7 and D19), over the few functions it is handed, so
// that it needs no screen. An until-done loop's rounds, check, stuck rule and order of endings are runUntil's, as -p's are.
// Nothing of a loop is saved.

// The lines that only the window says (approved 2026-12-25, answers.md item 347).
const WORDS = {
  command: (first: string) => `A loop's prompt cannot be a command (${first}).`,
  request: "The loop ended: a request failed.",
  turn: "The loop ended: a hook stopped its turn, or its prompt could not be sent.",
  limit: "The loop ended: a limit ran out.",
  check: "The loop ended: the check did not complete.",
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
  // Has `wake` called whenever what goes next, or a task, may have changed, until the function it gives is called.
  listen: (wake: () => void) => () => void;
  // The working line's label while the loop itself is at work, its check or its wait for commands, when a key's stop is
  // stop("turn"); undefined when it no longer is, or while something is held. It must not throw.
  doing: (label: string | undefined) => void;
  tasks: Pick<Tasks, "all">;
  executor: Pick<Executor, "start">; // the check's, with `cwd`
  cwd: string;
  budget: Budget;
  models: () => string[]; // everyone taking part now, as `provider:model`
  skill: (first: string) => boolean; // whether a first word is a skill the user may type
  bus: Bus; // the window's, for its errors
  say: (line: Line) => void; // escaped already
}

// Who stopped a loop: /loop stop, a key, or the window's closing. The names of its ending's lines.
export type StoppedBy = Exclude<keyof typeof WINDOW_ENDED, "passed">;

// The loop that runs, or has been stopped and is not over yet.
export interface RunningLoop {
  readonly repeat: LoopStart["repeat"];
  readonly max: number | undefined; // the rounds limit
  round: number;
  sent: number; // the requests its own work has made
}

export function windowLoops(o: LoopParts) {
  // `stop`: its own, which its ledger uses too. `cut`: for what it lets go first, which its ledger never stops, nor does
  // /loop stop while that is the user's own (`users`; answers.md item 382).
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
    if (!("until" in repeat)) return refuse(WINDOW_USAGE); // no timer loops yet
    if (!hasLimit(limits(max))) return refuse(WINDOW_NEEDS_LIMIT);
    const costs = costRule(max);
    if (costs !== undefined) return refuse(costs);
    // A command of the window's, which wins over a skill of its name, or a mistyped one, which would be a paid turn.
    if (NAMES.includes(first.toLowerCase()) || (/^\/[^\s/:]+$/.test(first) && !o.skill(first)))
      return refuse(WORDS.command(visible(first)));
    now = { repeat, max, round: 1, sent: 0, stop: new AbortController(), cut: new AbortController(), users: false };
    o.say(gray(untilState(visible(repeat.until), 1, max)));
    return untilDone(now, repeat.until, prompt);
  };

  const untilDone = async (loop: NonNullable<typeof now>, command: string, prompt: string): Promise<void> => {
    const { max, stop: { signal }, cut } = loop;
    const ledger = new Ledger({
      add: (row) => void (row.row === "sent" && loop.sent++),
      time: () => o.budget.snapshot().time.used,
      stop: () => loop.stop.abort(),
      // None once the loop is over: what it left running is the chat's then, and one that costs nothing stops nothing.
      limits: () => (now === loop ? limits(max) : {}),
    });
    ledger.ready();
    const context: LoopContext = { kind: "until", ledger, budget: o.budget };
    let turn: Ended | void; // how its last turn ended
    let sending = false;
    let own: CommandTask[] = []; // the background commands that turn started, a writer's not among them
    let failed = false; // a request of its own turn's
    let freeSaid = false; // FREE_REQUEST, in the message of an error the window showed
    const onError = (e: ErrorEvent) => {
      if (sending && failsTurn(e)) failed = true;
      if (e.kind !== "tool" && loopNow() === context && e.message.includes(FREE_REQUEST)) freeSaid = true;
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
        case "free": return freeSaid ? undefined : FREE_REQUEST;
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
      now = undefined;
      o.bus.off("error", onError);
    }
    const line = ending(how);
    if (line !== undefined) o.say(gray(line));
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

  return {
    get running(): Readonly<RunningLoop> | undefined {
      return now;
    },
    start,
    stop,
    leavesNoLimit,
  };
}

// Whether an error reported during the loop's own turn is a failed request of that turn's: of a kind that fails a -p run
// (cli.tsx), and not one that another task passed on, which names the task (tasks.ts).
const HARMLESS = ["tool", "fallback", "judge", "saving", "hook", "mcp", "memory", "search"];
const failsTurn = (e: ErrorEvent) =>
  !HARMLESS.includes(e.kind) && !(e.kind === "shortening" && e.sent) && !/^t\d+: /.test(e.attempted);
