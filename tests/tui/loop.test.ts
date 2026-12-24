import { getEventListeners } from "node:events";
import { describe, expect, it } from "vitest";
import { Budget, type LimitKind } from "../../src/core/budget.js";
import { Bus, type ErrorEvent } from "../../src/core/bus.js";
import { inLoop, type LoopContext, loopNow, outsideLoop } from "../../src/core/loopContext.js";
import { LedgerBlocked } from "../../src/core/loopLedger.js";
import type { Ended } from "../../src/core/session.js";
import { Tasks } from "../../src/core/tasks.js";
import type { Part } from "../../src/core/types.js";
import type { ExecResult } from "../../src/exec/executor.js";
import { CommandLog } from "../../src/exec/log.js";
import { type GoesNext, type LoopParts, type TurnSent, windowLoops } from "../../src/tui/app/loop.js";
import { loopArgs } from "../../src/tui/loopArgs.js";

// Release 13a plan, part 2c, pieces 4a and 4b: the window's until-done loop over fakes, with the real rounds (untilLoop.ts),
// budget, ledger, bus and task manager. The turns are scripted, as is what waits between them. Every limit, count and time
// below is a test fixture, not a product setting.
const LOCAL = "ollama:qwen";
const PAID = "openai:a";
const KILLED: Partial<ExecResult> = { code: null, signal: "SIGKILL" }; // what `done` gives once a stop has worked

type Step = (stop: AbortSignal) => TurnSent | Ended | void | Promise<TurnSent | Ended | void>;
interface Check {
  command: string;
  cwd: string;
  log: CommandLog;
  stopped: number;
  end: (r: Partial<ExecResult>) => void;
  fail: (e: Error) => void;
}
interface Script {
  limits?: Partial<Record<LimitKind, number>>;
  models?: string[];
  turns?: Step[]; // each of the loops' turns in order; one left out ends at once, as an ordinary one
  checks?: (number | ((c: Check) => void))[]; // each check: its exit code, or what is done as it starts
}
interface Command {
  id: string;
  end: (code?: number) => void; // by itself
}

function window(script: Script = {}) {
  const { turns = [], checks = [] } = script;
  const clock = { now: 0 };
  let timer: { fn: () => void; at: number } | undefined;
  const budget = new Budget({
    limits: script.limits ?? {},
    now: () => clock.now,
    setTimer: (fn, ms) => (timer = { fn, at: clock.now + ms }),
    clearTimer: () => (timer = undefined),
  });
  // Each line said, `red: ` before one in the error colour and nothing before a grey one, and the budget's own as `limit: <which>`.
  const said: string[] = [];
  budget.onHit((reason) => said.push(`limit: ${reason}`));
  const bus = new Bus();
  const models = script.models ?? [PAID];
  const prompts: (string | Part[])[] = [];
  const commands: Check[] = [];
  // What was started, in order: each turn of a loop's as "turn", each check as "check", each background answer read as
  // "answers", and what the user typed by its text.
  const did: string[] = [];
  const queue: { text: string; step?: Step }[] = [];
  // `answers`: how the next turn that reads background answers goes.
  const front: { state?: "held" | "closing"; looks: number; onLook?: () => void; answers?: Step } = { looks: 0 };
  const wakes = new Set<() => void>();
  const wake = () => [...wakes].forEach((w) => w());
  const labels: (string | undefined)[] = []; // the working line's, as the loop gave them
  const never = () => {
    throw new Error("no subagent is started here");
  };
  const tasks = new Tasks({ bus, max: 1, worker: never, system: "", tools: [], ctx: undefined as never, budget });
  const sent = async (step: Step | undefined, stop: AbortSignal): Promise<TurnSent> => {
    const got = await step?.(stop);
    if (got === "list" || (got && ("threw" in got || "ended" in got))) return got;
    return { ended: got, stopped: false };
  };
  const parts: LoopParts = {
    send(prompt, stop) {
      prompts.push(prompt);
      did.push("turn");
      return sent(turns.shift(), stop);
    },
    next(): GoesNext {
      front.looks++;
      const { state } = front;
      front.onLook?.();
      if (state) return state;
      if (tasks.wakes()) return { users: false, send: (stop) => (tasks.take(), did.push("answers"), sent(front.answers, stop)) };
      if (!queue.length) return "nothing";
      return {
        users: true,
        send(stop) {
          const { text, step } = queue.shift()!;
          did.push(text);
          return sent(step, stop);
        },
      };
    },
    listen(fn) {
      wakes.add(fn);
      bus.on("tasks", fn);
      return () => (wakes.delete(fn), void bus.off("tasks", fn));
    },
    doing: (label) => void labels.push(label),
    tasks,
    executor: {
      start(command, cwd) {
        const log = new CommandLog();
        let check!: Check;
        const done = new Promise<ExecResult>((end, fail) => {
          check = { command, cwd, log, stopped: 0, end: (r) => end({ code: 0, signal: null, stdout: "", stderr: "", ...r }), fail };
        });
        commands.push(check);
        did.push("check");
        const next = checks.shift();
        if (next === undefined) throw new Error("no check was expected");
        if (typeof next === "number") check.end({ code: next });
        else next(check);
        return { log, done, stop: () => void check.stopped++ };
      },
    },
    cwd: "/project",
    budget,
    models: () => models,
    skill: (first) => ["/my-skill", "/clear"].includes(first), // a command wins over a skill of its name
    bus,
    say: (l) => said.push(l.color === "muted" ? l.text : `${l.color === "error" ? "red" : l.color}: ${l.text}`),
  };
  const loops = windowLoops(parts);
  // Types a line, as the prompt would hand it on, and gives what start() gives.
  const type = (line: string) => {
    const got = loopArgs(line);
    if (typeof got === "string" || "refused" in got) throw new Error(`not a start: ${line}`);
    return loops.start(got.start);
  };
  // One request by whoever calls it, as the request meter takes, sends and settles it; `late` settles it when called.
  const send = () => {
    budget.takeRequest();
    const { ledger } = budget;
    const id = ledger?.sent(false);
    return (units: number | "unknown") => {
      const charge = units === "unknown" ? units : { units };
      if (ledger) ledger.settled(id!, [charge]);
      budget.settle(charge);
    };
  };
  const request = (units: number | "unknown" = 1) => send()(units);
  const error = (e: Partial<ErrorEvent>) =>
    bus.emit("error", { kind: "provider", attempted: `request to ${PAID}`, message: "it is down", lead: PAID, ...e });
  const tick = (ms: number) => {
    clock.now += ms;
    if (timer && clock.now >= timer.at) {
      const { fn } = timer;
      timer = undefined;
      fn();
    }
  };
  // The user types a message, which waits, and whoever listens is told.
  const typed = (text: string, step?: Step) => (queue.push({ text, step }), wake());
  // A background command starts: the lead's, or with `parent` a writer's.
  const command = (o: { parent?: string; moved?: boolean } = {}): Command => {
    let end!: (r: ExecResult) => void;
    const done = new Promise<ExecResult>((r) => (end = r));
    const { id } = tasks.adopt({ log: new CommandLog(), done, stop: () => {} }, { command: "npm run dev", ...o });
    return { id, end: (code = 0) => end({ code, signal: null, stdout: "", stderr: "" }) };
  };
  return {
    ...loops, get running() { return loops.running; }, budget, bus, models, said, prompts, commands, turns, checks, type, send, request, error, tick,
    did, queue, front, wakes, wake, labels, tasks, typed, command,
  };
}

// Lets everything that can go on by itself go on.
const settle = () => new Promise<void>((r) => setImmediate(r));
// A turn that goes on until it is stopped, or `end` is called.
function held() {
  let end!: (t: TurnSent) => void;
  const done = new Promise<TurnSent>((r) => (end = r));
  let told = 0; // times it was told to stop; it ends only by end()
  const step: Step = (stop) => (stop.addEventListener("abort", () => told++), done);
  return { step, end, get told() { return told; } };
}

const UNTIL = '/loop --until "npm test" fix it';
const FIVE = '/loop --until "npm test" --max-rounds 5 fix it';
const STATE = 'Loop: until "npm test" passes, round 1.';
const STATE5 = 'Loop: until "npm test" passes, round 1 of 5.';
const passed = (n: number) => `Round ${n} of 5: the check passed.`;
const failed = (n: number, max = 5) => `Round ${n} of ${max}: the check failed (exit code 1).`;
const DONE = "The loop is done: the check passed.";
const RUNNING = "red: A loop is already running; /loop stop ends it.";
const FREE = "The loop ended: a request cost $0.00, so the cost limit alone would never run out. Add a time, request or rounds limit.";
const N1 = "The loop ended: a request failed.";
const N2 = "The loop ended: a hook stopped its turn, or its prompt could not be sent.";
const N3 = "The loop ended: a limit ran out.";
const N4 = "The loop ended: the check did not complete.";
const N5 = "Running the check";
const N6 = "Waiting for the loop's background commands";

describe("starting an until-done loop in the window", () => {
  const refused = (w: ReturnType<typeof window>, line: string, why: string) => {
    expect(w.type(line)).toBeUndefined();
    expect(w.said).toEqual([`red: ${why}`]);
    expect([w.prompts, w.commands, w.running]).toEqual([[], [], undefined]);
  };

  it("is refused with no limit at all, and sends nothing", () => {
    refused(window(), UNTIL, "A loop needs a limit: add --max-rounds, or set one first with /budget time, /budget requests or /budget cost.");
  });

  it("goes ahead with only a limit of the session's, whichever it is", async () => {
    for (const limits of [{ time: 1000 }, { requests: 9 }, { cost: 1000 }]) {
      const w = window({ limits, checks: [0] });
      await w.type(UNTIL);
      expect(w.said).toEqual([STATE, "Round 1: the check passed.", DONE]);
    }
  });

  it("reads the limits as they are now, not as the window began", async () => {
    const w = window({ limits: { requests: 9 }, checks: [0] });
    w.budget.set("requests", undefined);
    expect(w.type(UNTIL)).toBeUndefined();
    w.budget.set("time", 1000);
    await w.type(UNTIL);
    expect(w.said.slice(1)).toEqual([STATE, "Round 1: the check passed.", DONE]);
  });

  it("is refused with the cost limit alone when a model taking part costs nothing, and not with another limit beside it", async () => {
    const free = `The cost limit alone is no limit for a loop: ${LOCAL} runs on this computer and costs nothing, so the cost limit never runs out. Add a time, request or rounds limit.`;
    refused(window({ limits: { cost: 1000 }, models: [PAID, LOCAL] }), UNTIL, free);
    const w = window({ limits: { cost: 1000 }, models: [PAID, LOCAL], checks: [0] });
    await w.type(FIVE);
    expect(w.said.at(-1)).toBe(DONE);
  });

  it("shows that model's control characters written out", () => {
    const w = window({ limits: { cost: 1000 }, models: ["ollama:a\u001bb"] });
    expect(w.type(UNTIL)).toBeUndefined();
    expect(w.said).toEqual([expect.stringContaining(": ollama:a\\u001bb runs on this computer")]);
  });

  it("is refused when its prompt is a command of the window's, or a /word that is no skill", () => {
    for (const first of ["/clear", "/Clear", "/new-skill", "/tmp", "/no-such-skill"])
      refused(window(), `/loop --until "npm test" --max-rounds 5 ${first} now`, `A loop's prompt cannot be a command (${first}).`);
  });

  it("shows such a word's control characters written out", () => {
    refused(window(), `${FIVE.replace("fix it", "")}/a\u001bb now`, "A loop's prompt cannot be a command (/a\\u001bb).");
  });

  it("takes a skill, a server's prompt, a path and any other words", async () => {
    for (const prompt of ["/my-skill a b", "/server:prompt a", "/tmp/log is full", "fix /clear"]) {
      const w = window({ checks: [0] });
      await w.type(`/loop --until "npm test" --max-rounds 5 ${prompt}`);
      expect([w.prompts, w.said.at(-1)]).toEqual([[prompt], DONE]);
    }
  });

  it("is refused while another loop runs, and while a stopped one is still ending", async () => {
    const turn = held();
    const w = window({ turns: [turn.step] });
    const first = w.type(FIVE);
    expect(w.type(FIVE)).toBeUndefined();
    w.stop("stopped");
    await settle();
    expect(w.type(FIVE)).toBeUndefined();
    expect(w.type("/loop --every 30m look")).toBeUndefined();
    turn.end({ ended: undefined, stopped: true });
    await first;
    expect(w.said).toEqual([STATE5, RUNNING, RUNNING, RUNNING, "The loop was stopped."]);
    expect(w.prompts).toHaveLength(1);
  });

  it("does not start a timer loop, but gives the usage line", () => {
    refused(window(), "/loop --every 30m --max-rounds 5 look",
      'Usage: /loop --until "<command>" [--max-rounds <n>] <prompt>, /loop --every <time> [--max-rounds <n>] <prompt>, /loop, /loop stop');
  });

  it("shows the command's control characters written out, and runs it as typed", async () => {
    const w = window({ checks: [0] });
    await w.type('/loop --until "npm\u001btest" --max-rounds 5 fix it');
    expect([w.said[0], w.commands[0]!.command]).toEqual(['Loop: until "npm\\u001btest" passes, round 1 of 5.', "npm\u001btest"]);
  });
});

describe("the window's until-done loop: its rounds", () => {
  it("sends the prompt as typed, checks, tells the model of a failed check in a note, and ends when one passes", async () => {
    const w = window({ checks: [(c) => (c.log.add("2 failed"), c.end({ code: 1 })), 0] });
    await w.type(FIVE);
    expect(w.said).toEqual([STATE5, failed(1), passed(2), DONE]);
    expect(w.commands.map((c) => [c.command, c.cwd])).toEqual([["npm test", "/project"], ["npm test", "/project"]]);
    const note =
      "Tachikoma's note, not the user's words. The check command (npm test) failed with exit code 1. Its output:\n" +
      "2 failed\n\nGo on with the task until the check passes.";
    expect(w.prompts).toEqual(["fix it", [{ type: "text", text: note, from: "note" }]]);
  });

  it("is given as running, with its round, from its start to its end", async () => {
    const seen: unknown[] = [];
    const look = () => void seen.push({ ...w.running });
    const w = window({ turns: [look, look], checks: [1, 0] });
    expect(w.running).toBeUndefined();
    const ended = w.type(FIVE);
    await ended;
    const loop = { repeat: { until: "npm test" }, max: 5 };
    expect(seen).toEqual([expect.objectContaining({ ...loop, round: 1 }), expect.objectContaining({ ...loop, round: 2 })]);
    expect(w.running).toBeUndefined();
  });

  it("counts the requests its own turns make, and no other", async () => {
    let sent: number | undefined;
    const w = window({
      turns: [() => {
        w.request();
        outsideLoop(() => w.request());
        w.request();
      }],
      checks: [(c) => {
        w.request();
        sent = w.running!.sent;
        c.end({});
      }],
    });
    await w.type(FIVE);
    expect([sent, w.budget.snapshot().requests.used]).toEqual([2, 4]);
  });

  it("runs its turns as an until-done loop's work", async () => {
    let kind: string | undefined;
    const w = window({ turns: [() => void (kind = loopNow()?.kind)], checks: [0] });
    await w.type(FIVE);
    expect(kind).toBe("until");
  });

  it("ends when the rounds run out", async () => {
    const w = window({ checks: [1, 1] });
    await w.type('/loop --until "npm test" --max-rounds 2 fix it');
    expect(w.said.slice(1)).toEqual([failed(1, 2), failed(2, 2), "The rounds limit ran out: 2 of 2 rounds."]);
    expect(w.prompts).toHaveLength(2);
  });

  const stuck: Step = () => ({ stuck: "no network" });
  it("checks once more when the model is stuck, and ends when that fails", async () => {
    const w = window({ turns: [stuck], checks: [1] });
    await w.type(FIVE);
    expect(w.said.slice(1)).toEqual([
      "The model reported it was stuck: no network", failed(1), "The check still fails, so the loop stopped.",
    ]);
  });

  it("is done when the model is stuck but the check passes", async () => {
    const w = window({ turns: [stuck], checks: [0] });
    await w.type(FIVE);
    expect(w.said.slice(1)).toEqual(["The model reported it was stuck: no network", passed(1), DONE]);
  });

  it("ends when a model that costs nothing has joined under the cost limit alone, before the next round", async () => {
    const w = window({ limits: { cost: 1000 }, turns: [() => void w.models.push(LOCAL)], checks: [1] });
    await w.type(UNTIL);
    expect(w.said.at(-1)).toBe(
      `The cost limit alone is no limit for a loop: ${LOCAL} runs on this computer and costs nothing, so the cost limit never runs out. Add a time, request or rounds limit.`,
    );
    expect(w.prompts).toHaveLength(1);
  });
});

describe("the window's until-done loop: a limit", () => {
  it("ends it between rounds, after the limit's own line", async () => {
    const w = window({ limits: { requests: 1 }, turns: [() => w.request()], checks: [1] });
    await w.type(UNTIL);
    expect(w.said).toEqual([STATE, "Round 1: the check failed (exit code 1).", "limit: requests", N3]);
    expect(w.prompts).toHaveLength(1);
  });

  it("ends it alone, when the limit's line was said before", async () => {
    const w = window({ limits: { requests: 1 } });
    w.request();
    expect(() => w.request()).toThrow();
    await w.type(UNTIL);
    expect(w.said).toEqual(["limit: requests", STATE, N3]);
    expect(w.prompts).toEqual([]);
  });

  it("ends it when a charge was not reported under a cost limit", async () => {
    const w = window({ limits: { cost: 1000 }, turns: [() => w.request("unknown")] });
    await w.type(UNTIL);
    expect(w.said).toEqual([STATE, "limit: unknown", N3]);
  });

  it("is never told as the user's stop: not in a turn, nor in a check", async () => {
    const turn = held();
    const w = window({ limits: { time: 1000 }, turns: [turn.step] });
    w.budget.turn();
    const ended = w.type(UNTIL);
    w.tick(1000);
    await settle();
    expect(turn.told).toBe(0); // the budget's own stop reaches the turn, not the loop's
    turn.end({ ended: { limit: "time" }, stopped: false });
    await ended;
    expect(w.said).toEqual([STATE, "limit: time", N3]);

    const c = window({ limits: { time: 1000 }, checks: [() => {}] });
    const cut = c.type(UNTIL);
    await settle();
    c.tick(1000);
    expect(c.commands[0]!.stopped).toBe(1);
    c.commands[0]!.end(KILLED);
    await cut;
    expect(c.said).toEqual([STATE, "limit: time", N3]);
  });
});

describe("the window's until-done loop: a request that cost nothing under the cost limit alone", () => {
  const cost = { limits: { cost: 1000 } };
  it("ends it, said once, though its turn was stopped by that", async () => {
    const w = window({ ...cost, turns: [(stop) => (w.request(0), { ended: undefined, stopped: stop.aborted })] });
    await w.type(UNTIL);
    expect(w.said).toEqual([STATE, FREE]);
  });

  it("is not said again when the refusal of its next request was an error that has the line", async () => {
    const w = window({
      ...cost,
      turns: [(stop) => {
        w.request(0);
        try {
          w.request();
        } catch (err) {
          expect(err).toBeInstanceOf(LedgerBlocked);
          w.error({ message: `it failed: ${(err as Error).message}` });
        }
        return { ended: undefined, stopped: stop.aborted };
      }],
    });
    await w.type(UNTIL);
    expect(w.said).toEqual([STATE]);
  });

  it("is said when that error was a tool's, which the window does not show, or another loop's", async () => {
    const w = window({
      ...cost,
      turns: [(stop) => {
        w.error({ kind: "tool", message: FREE });
        outsideLoop(() => w.error({ attempted: "t1: request", message: FREE }));
        w.request(0);
        return { ended: undefined, stopped: stop.aborted };
      }],
    });
    await w.type(UNTIL);
    expect(w.said).toEqual([STATE, FREE]);
  });

  it("does not end it when it is the chat's, or when another limit stands", async () => {
    const chat = window({ ...cost, turns: [() => outsideLoop(() => chat.request(0))], checks: [0] });
    await chat.type(UNTIL);
    expect(chat.said.at(-1)).toBe(DONE);
    const rounds = window({ ...cost, turns: [() => rounds.request(0)], checks: [0] });
    await rounds.type(FIVE);
    expect(rounds.said.at(-1)).toBe(DONE);
  });

  it("ends it once a /budget change has left the cost limit alone", async () => {
    const w = window({
      limits: { cost: 1000, requests: 9 },
      turns: [(stop) => {
        w.budget.set("requests", undefined);
        w.request(0);
        return { ended: undefined, stopped: stop.aborted };
      }],
    });
    await w.type(UNTIL);
    expect(w.said).toEqual([STATE, FREE]);
  });

  it("does not end it once a /budget change has put another limit beside it", async () => {
    const w = window({ ...cost, turns: [() => (w.budget.set("requests", 9), w.request(0))], checks: [0] });
    await w.type(UNTIL);
    expect(w.said.at(-1)).toBe(DONE);
  });

  it("ends nothing when it settles after its loop has ended: not the loop running then, nor its own later requests", async () => {
    let settled!: (units: number) => void;
    let late!: () => void;
    const go = new Promise<void>((r) => (late = r));
    let more: Promise<void> | undefined;
    const w = window({
      ...cost,
      turns: [() => {
        settled = w.send();
        more = go.then(() => w.request(0)); // a subagent it leaves running
      }],
      checks: [0],
    });
    await w.type(UNTIL);
    const turn = held();
    w.turns.push(turn.step);
    w.checks.push(0);
    const second = w.type(UNTIL);
    settled(0);
    late();
    await more;
    await settle();
    expect([turn.told, w.running?.sent]).toEqual([0, 0]);
    turn.end({ ended: undefined, stopped: false });
    await second;
    const one = [STATE, "Round 1: the check passed.", DONE];
    expect(w.said).toEqual([...one, ...one]);
  });
});

describe("the window's until-done loop: a turn or a check that failed", () => {
  it("ends when a request of its turn failed, by an error that fails a -p run", async () => {
    for (const kind of ["provider", "refusal", "max_tokens", "shortening"] as const) {
      const w = window({ turns: [() => void w.error({ kind })] });
      await w.type(FIVE);
      expect([kind, ...w.said]).toEqual([kind, STATE5, N1]);
      expect(w.commands).toEqual([]);
    }
  });

  it("goes on after any other error, one of another task, and one that came outside its turn", async () => {
    const w = window({
      turns: [() => {
        for (const kind of ["tool", "fallback", "judge", "saving", "hook", "mcp", "memory", "search"] as const) w.error({ kind });
        w.error({ kind: "shortening", sent: true });
        w.error({ attempted: `t12: request to ${PAID}` });
      }],
      checks: [(c) => (w.error({}), c.end({ code: 1 })), 0],
    });
    await w.type(FIVE);
    expect(w.said.slice(1)).toEqual([failed(1), passed(2), DONE]);
  });

  it("ends when a hook ended its turn, or its prompt was not sent", async () => {
    const ways: Step[] = [
      () => ({ blocked: "no" }), () => ({ stopped: "enough" }), () => ({ unsupplied: true }), () => ({ unexpanded: "it failed" }),
      () => "list", () => ({ threw: new Error("a turn is already running") }),
    ];
    for (const way of ways) {
      const w = window({ turns: [way] });
      await w.type(FIVE);
      expect([w.said, w.commands]).toEqual([[STATE5, N2], []]);
    }
  });

  it("ends when the check could not be run, by itself, after its error", async () => {
    const w = window({ checks: [(c) => c.fail(new Error("the box is\u001bgone"))] });
    await w.type(FIVE);
    expect(w.said.slice(1)).toEqual(["The check could not be completed: the box is\\u001bgone", N4]);
  });

  it("names the check when it failed by itself after a turn that was stuck", async () => {
    const w = window({ turns: [() => ({ stuck: "why" })], checks: [(c) => c.end({ code: null })] });
    await w.type(FIVE);
    expect(w.said.at(-1)).toBe(N4);
  });
});

describe("the window's until-done loop: a stop", () => {
  it("ends it once its turn has ended, with who stopped it", async () => {
    for (const [by, line] of [
      ["stopped", "The loop was stopped."], ["closing", "The loop ended: the window is closing."], ["turn", "The loop ended: the turn was stopped."],
    ] as const) {
      const turn = held();
      const w = window({ turns: [turn.step] });
      const ended = w.type(FIVE);
      w.stop(by);
      w.stop("closing"); // the first stands
      expect(turn.told).toBe(1);
      await settle();
      expect([w.said, w.running?.round]).toEqual([[STATE5], 1]);
      turn.end({ ended: { cancelled: true }, stopped: true });
      await ended;
      expect([w.said, w.commands]).toEqual([[STATE5, line], []]);
    }
  });

  it("ends it when its turn's own stop was used, as by Esc", async () => {
    const w = window({ turns: [() => ({ ended: undefined, stopped: true })] });
    await w.type(FIVE);
    expect([w.said, w.commands]).toEqual([[STATE5, "The loop ended: the turn was stopped."], []]);
  });

  it("stops a check, and leaves one passed that ended by itself at that moment", async () => {
    for (const [end, line] of [[KILLED, "The loop was stopped."], [{ code: 0 }, DONE]] as const) {
      const w = window({ checks: [() => {}] });
      const ended = w.type(FIVE);
      await settle();
      w.stop("stopped");
      expect(w.commands[0]!.stopped).toBe(1);
      w.commands[0]!.end(end);
      await ended;
      expect(w.said.at(-1)).toBe(line);
    }
  });

  it("does nothing with no loop running", async () => {
    const w = window({ checks: [0] });
    w.stop("stopped");
    await w.type(FIVE);
    w.stop("stopped");
    expect(w.said).toEqual([STATE5, passed(1), DONE]);
  });
});

describe("the window's until-done loop: what waits as its turn ends", () => {
  it("goes before the check, one after the other, and is not the loop's work", async () => {
    const seen: unknown[] = [];
    const users: Step = () => {
      seen.push(loopNow());
      w.request();
    };
    const w = window({
      turns: [() => (w.typed("one", users), w.typed("two", users))],
      checks: [(c) => (seen.push(w.running!.sent, w.running!.round), c.end({}))],
    });
    // Also where the loop itself was started in another's context.
    await inLoop({ kind: "every" } as LoopContext, () => w.type(FIVE));
    expect(w.did).toEqual(["turn", "one", "two", "check"]);
    expect(seen).toEqual([undefined, undefined, 0, 1]);
    expect(w.said).toEqual([STATE5, passed(1), DONE]);
  });

  it("is sent one at a time, each once the one before has ended", async () => {
    const one = held();
    const w = window({ turns: [() => (w.typed("one", one.step), w.typed("two"))], checks: [0] });
    const ended = w.type(FIVE);
    await settle();
    w.wake();
    await settle();
    expect(w.did).toEqual(["turn", "one"]);
    one.end({ ended: undefined, stopped: false });
    await ended;
    expect(w.did).toEqual(["turn", "one", "two", "check"]);
  });

  it("holds the check while it is held, until told that it no longer is", async () => {
    const w = window({ checks: [0] });
    w.front.state = "held";
    const ended = w.type(FIVE);
    await settle();
    w.wake(); // still held
    await settle();
    expect([w.did, w.front.looks, w.running?.round]).toEqual([["turn"], 2, 1]);
    w.front.state = undefined;
    w.typed("one");
    await ended;
    expect(w.did).toEqual(["turn", "one", "check"]);
  });

  it("is not missed when it comes as the loop has looked and does not sleep yet", async () => {
    const w = window({ checks: [0] });
    w.front.state = "held";
    w.front.onLook = () => {
      w.front.onLook = w.front.state = undefined;
      w.typed("one");
    };
    await w.type(FIVE);
    expect(w.did).toEqual(["turn", "one", "check"]);
  });

  it("does not end the loop by how it went", async () => {
    const ways: Step[] = [
      () => ({ blocked: "no" }), () => ({ stopped: "enough" }), () => ({ unsupplied: true }), () => ({ stuck: "why" }), () => ({ limit: "requests" }),
      () => "list", () => ({ threw: new Error("broken") }), () => void w.error({}),
    ];
    const w = window({ turns: [() => ways.forEach((way, i) => w.typed(`${i}`, way))], checks: [1, 0] });
    await w.type(FIVE);
    expect(w.did).toEqual(["turn", ...ways.keys()].map(String).concat("check", "turn", "check"));
    expect(w.said).toEqual([STATE5, failed(1), passed(2), DONE]);
  });

  it("stays waiting when the turn did not end plainly, and the loop does not wait for its commands", async () => {
    let w!: ReturnType<typeof window>;
    const stuck = ["The model reported it was stuck: why", failed(1), "The check still fails, so the loop stopped."];
    for (const [way, did, said] of [
      [() => ({ stuck: "why" }), ["turn", "check"], stuck],
      [() => ({ blocked: "no" }), ["turn"], [N2]],
      [() => ({ limit: "requests" }), ["turn"], [N3]],
      [() => void w.error({}), ["turn"], [N1]],
    ] as [Step, string[], string[]][]) {
      w = window({ turns: [(stop) => (w.typed("one"), w.command(), way(stop))], checks: [1] });
      await w.type(FIVE);
      expect([w.did, w.said, w.queue.length]).toEqual([did, [STATE5, ...said], 1]);
    }
  });

  it("ends the loop when the window is closing", async () => {
    const w = window({ turns: [() => void (w.front.state = "closing")] });
    await w.type(FIVE);
    expect([w.did, w.said]).toEqual([["turn"], [STATE5, "The loop ended: the window is closing."]]);
  });
});

describe("the window's until-done loop: commands its turn left running", () => {
  it("are waited for, whether started in the background or moved there, and what they answer goes before the check", async () => {
    for (const moved of [false, true]) {
      let one!: Command;
      let two!: Command;
      const w = window({ turns: [() => void ((one = w.command({ moved })), (two = w.command({ moved })))], checks: [0] });
      const ended = w.type(FIVE);
      await settle();
      expect([w.did, w.said, w.running?.round]).toEqual([["turn"], [STATE5], 1]);
      one.end();
      await settle();
      expect(w.did).toEqual(["turn", "answers"]);
      two.end(1);
      await ended;
      expect(w.did).toEqual(["turn", "answers", "answers", "check"]);
    }
  });

  it("are waited for in each round, its own only", async () => {
    let own!: Command;
    const w = window({ turns: [undefined!, () => void (own = w.command())], checks: [1, 0] });
    const ended = w.type(FIVE);
    await settle();
    expect(w.did).toEqual(["turn", "check", "turn"]);
    own.end();
    await ended;
    expect(w.did).toEqual(["turn", "check", "turn", "answers", "check"]);
  });

  it("do not hold the check when they have ended, nor do the user's or a writer's", async () => {
    const w = window({
      turns: [async () => {
        w.command().end();
        w.command({ parent: "t99" });
        w.typed("one", () => void w.command());
        await settle();
      }],
      checks: [0],
    });
    w.command(); // before the loop
    await w.type(FIVE);
    expect(w.did).toEqual(["turn", "answers", "one", "check"]);
    expect(w.tasks.all.map((t) => t.state)).toEqual(["running", "done", "running", "running"]);
  });

  it("do not hold a message that comes meanwhile", async () => {
    let own!: Command;
    const w = window({ turns: [() => void (own = w.command())], checks: [0] });
    const ended = w.type(FIVE);
    await settle();
    w.typed("one");
    await settle();
    expect(w.did).toEqual(["turn", "one"]);
    own.end();
    await ended;
    expect(w.did).toEqual(["turn", "one", "answers", "check"]);
  });
});

describe("the window's until-done loop: a stop between its turn and its next", () => {
  const STOPPED = "The loop was stopped.";
  it("ends it at once while it waits, for a command or for what is held, and nothing more is sent", async () => {
    for (const held of [false, true]) {
      const w = window({ turns: [() => void (held ? (w.front.state = "held") : w.command())] });
      const ended = w.type(FIVE);
      await settle();
      w.queue.push({ text: "one" });
      w.stop("stopped");
      await ended;
      expect([w.did, w.said, w.queue.length]).toEqual([["turn"], [STATE5, STOPPED], 1]);
      expect(w.tasks.all.every((t) => t.state === "running")).toBe(true); // the chat's now
    }
  });

  it("by a key or the closing reaches the user's turn at once, and ends the loop once that has ended", async () => {
    for (const [by, line] of [["turn", "The loop ended: the turn was stopped."], ["closing", "The loop ended: the window is closing."]] as const) {
      const one = held();
      const w = window({ turns: [() => (w.typed("one", one.step), w.typed("two"))] });
      const ended = w.type(FIVE);
      await settle();
      w.stop(by);
      expect(one.told).toBe(1);
      await settle();
      expect(w.type(FIVE)).toBeUndefined();
      expect(w.said).toEqual([STATE5, RUNNING]);
      one.end({ ended: undefined, stopped: true });
      await ended;
      expect([w.did, w.said, w.queue.length]).toEqual([["turn", "one"], [STATE5, RUNNING, line], 1]);
    }
  });

  it("ends it when it was the user's turn that a key stopped", async () => {
    const w = window({ turns: [() => w.typed("one", () => ({ ended: { cancelled: true }, stopped: true }))] });
    await w.type(FIVE);
    expect([w.did, w.said]).toEqual([["turn", "one"], [STATE5, "The loop ended: the turn was stopped."]]);
  });

  it("by /loop stop reaches a turn that reads background answers at once", async () => {
    const answers = held();
    const w = window({ turns: [() => (w.command().end(), settle())] });
    w.front.answers = answers.step;
    const ended = w.type(FIVE);
    await settle();
    await settle();
    expect(w.did).toEqual(["turn", "answers"]);
    w.stop("stopped");
    expect(answers.told).toBe(1);
    answers.end({ ended: undefined, stopped: true });
    await ended;
    expect([w.did, w.said]).toEqual([["turn", "answers"], [STATE5, STOPPED]]);
  });

  it("by /loop stop reaches a later turn of its own at once, though the user's was let go first before", async () => {
    const own = held();
    const w = window({ turns: [() => w.typed("one"), own.step], checks: [1] });
    const ended = w.type(FIVE);
    await settle();
    expect(w.did).toEqual(["turn", "one", "check", "turn"]);
    w.stop("stopped");
    expect(own.told).toBe(1);
    own.end({ ended: undefined, stopped: true });
    await ended;
    expect(w.said).toEqual([STATE5, failed(1), STOPPED]);
  });

  it("is told to a check at once, and ends the loop, and lets another start, only once the check has ended", async () => {
    const w = window({ checks: [() => {}] });
    const ended = w.type(FIVE);
    await settle();
    w.stop("turn");
    expect(w.commands[0]!.stopped).toBe(1);
    await settle();
    expect(w.type(FIVE)).toBeUndefined();
    expect(w.said).toEqual([STATE5, RUNNING]);
    w.commands[0]!.end(KILLED);
    await ended;
    expect(w.said).toEqual([STATE5, RUNNING, "The loop ended: the turn was stopped."]);
    expect(w.did).toEqual(["turn", "check"]);
  });

  it("is the ending also when the check could not be killed, after the check's own line", async () => {
    const w = window({ checks: [() => {}] });
    const ended = w.type(FIVE);
    await settle();
    w.stop("stopped");
    w.commands[0]!.fail(new Error("Docker does not answer"));
    await ended;
    expect(w.said).toEqual([STATE5, "The check may still be running: Docker does not answer", STOPPED]);
  });
});

describe("the window's until-done loop: /loop stop while the user's own message is answered", () => {
  // Such an answer going on, /loop stop typed, another message waiting and a command of the loop's still running.
  async function answering(limits?: Script["limits"]) {
    const one = held();
    const w = window({ limits, turns: [() => (w.command(), w.typed("one", one.step), w.typed("two"))] });
    if (limits) w.budget.turn();
    const line = limits ? UNTIL : FIVE;
    const ended = w.type(line)!;
    await settle();
    w.stop("stopped");
    await settle();
    expect([one.told, w.said, w.running?.round]).toEqual([0, [limits ? STATE : STATE5], 1]);
    // It ends so, `more` said in between: no check, and nothing else sent.
    const ends = async (how: TurnSent, ...more: string[]) => {
      one.end(how);
      await ended;
      expect([w.did, w.said.slice(1), w.queue.length, w.running]).toEqual([["turn", "one"], [...more, "The loop was stopped."], 1, undefined]);
    };
    return { w, one, ends };
  }
  const plain: TurnSent = { ended: undefined, stopped: false };

  it("lets the answer finish, then ends", async () => {
    await (await answering()).ends(plain);
  });

  it("ends the same however the answer ended: a list, a failed request, an error", async () => {
    const list = await answering();
    list.w.front.state = "held";
    await list.ends("list");
    const failed = await answering();
    failed.w.error({});
    await failed.ends(plain);
    await (await answering()).ends({ threw: new Error("broken") });
  });

  it("lets Esc stop the answer, told by the sender or here, and the closing", async () => {
    await (await answering()).ends({ ended: undefined, stopped: true });
    for (const by of ["turn", "closing"] as const) {
      const { w, one, ends } = await answering();
      w.stop(by);
      expect(one.told).toBe(1);
      await ends({ ended: undefined, stopped: true });
    }
  });

  it("changes nothing when typed twice, and holds another loop back until the answer has ended", async () => {
    const { w, one, ends } = await answering();
    w.stop("stopped");
    expect(one.told).toBe(0);
    expect(w.type(FIVE)).toBeUndefined();
    await ends(plain, RUNNING);
    w.queue.length = 0;
    w.checks.push(0);
    await w.type(FIVE);
    expect(w.said.at(-1)).toBe(DONE);
  });

  it("leaves a time limit to stop the answer itself, and ends as stopped", async () => {
    const { w, one, ends } = await answering({ time: 1000 });
    w.tick(1000);
    expect(one.told).toBe(0);
    await ends({ ended: { limit: "time" }, stopped: false }, "limit: time");
  });
});

describe("the window's until-done loop: a limit between its turn and its next", () => {
  it("that runs out in the user's turn ends it, said once, and sends nothing more", async () => {
    const one = held();
    const w = window({ limits: { time: 1000 }, turns: [() => (w.typed("one", one.step), w.typed("two"))] });
    w.budget.turn();
    const ended = w.type(UNTIL);
    await settle();
    w.tick(1000);
    expect(one.told).toBe(0); // the budget's own stop reaches it
    one.end({ ended: { limit: "time" }, stopped: false });
    await ended;
    expect([w.did, w.said, w.queue.length]).toEqual([["turn", "one"], [STATE, "limit: time", N3], 1]);
  });

  it("on requests, that the user's turn used up, ends it after a check that fails", async () => {
    const w = window({ limits: { requests: 1 }, turns: [() => w.typed("one", () => w.request())], checks: [1] });
    await w.type(UNTIL);
    expect(w.did).toEqual(["turn", "one", "check"]);
    expect(w.said).toEqual([STATE, "Round 1: the check failed (exit code 1).", "limit: requests", N3]);
  });

  it("that runs out while it waits ends it at once", async () => {
    for (const held of [false, true]) {
      const w = window({ limits: { time: 1000 }, turns: [() => void (held ? (w.front.state = "held") : w.command())] });
      w.budget.turn();
      const ended = w.type(UNTIL);
      await settle();
      w.tick(1000);
      await ended;
      expect([w.did, w.said]).toEqual([["turn"], [STATE, "limit: time", N3]]);
    }
  });

  it("on requests, used up, does not end the wait for its commands: the check follows", async () => {
    let own!: Command;
    const w = window({ limits: { requests: 1 }, turns: [() => (w.request(), void (own = w.command()))], checks: [0] });
    const ended = w.type(UNTIL);
    await settle();
    w.wake();
    await settle();
    expect([w.did, w.budget.turnRefusal()]).toEqual([["turn"], "requests"]);
    own.end();
    await ended;
    expect([w.did, w.said.at(-1)]).toEqual([["turn", "answers", "check"], DONE]);
  });

  it("a request of its own that cost nothing under the cost limit alone ends it, but does not stop the user's turn", async () => {
    const one = held();
    let settled!: (units: number) => void;
    const w = window({ limits: { cost: 1000 }, turns: [() => (w.typed("one", one.step), void (settled = w.send()))] });
    const ended = w.type(UNTIL);
    await settle();
    settled(0); // of a subagent its turn left running
    await settle();
    expect([one.told, w.said]).toEqual([0, [STATE]]);
    one.end({ ended: undefined, stopped: false });
    await ended;
    expect([w.did, w.said]).toEqual([["turn", "one"], [STATE, FREE]]);
  });
});

describe("the working line during an until-done loop", () => {
  it("says that it waits for its commands, and that the check runs, and is left to each turn", async () => {
    const at: unknown[] = [];
    const look = () => void at.push(w.labels.at(-1));
    let own!: Command;
    const w = window({ turns: [() => void (own = w.command()), look], checks: [(c) => (look(), c.end({ code: 1 })), (c) => (look(), c.end({}))] });
    const ended = w.type(FIVE);
    await settle();
    look();
    w.typed("one", look);
    await settle();
    look();
    own.end();
    await ended;
    expect(at).toEqual([N6, undefined, N6, N5, undefined, N5]);
    expect(w.labels.at(-1)).toBeUndefined();
  });

  it("is given each label once, however often the loop looks", async () => {
    let own!: Command;
    const w = window({ turns: [() => void (own = w.command())], checks: [0] });
    const ended = w.type(FIVE);
    for (let i = 0; i < 3; i++) {
      await settle();
      w.wake();
    }
    expect(w.labels).toEqual([N6]);
    own.end();
    await ended;
    expect(w.labels).toEqual([N6, undefined, N5, undefined]);
  });

  it("says nothing of commands while only something held is waited for", async () => {
    const w = window({});
    w.front.state = "held";
    const ended = w.type(FIVE);
    await settle();
    w.stop("stopped");
    await ended;
    expect(w.labels).toEqual([]);
  });

  it("is left to what is held while that is, and says again that it waits for its commands after it", async () => {
    let own!: Command;
    const w = window({ turns: [() => void (own = w.command())], checks: [0] });
    const ended = w.type(FIVE);
    await settle();
    w.typed("/model", () => ((w.front.state = "held"), "list"));
    await settle();
    w.wake(); // still held
    await settle();
    expect(w.labels).toEqual([N6, undefined]);
    w.front.state = undefined;
    w.wake();
    await settle();
    expect(w.labels).toEqual([N6, undefined, N6]);
    own.end();
    await ended;
  });

  it("is given back when the loop is stopped in its wait or its check, or its check fails by itself, and nobody listens then", async () => {
    const ways: [Script, (w: ReturnType<typeof window>) => void, string][] = [
      [{ turns: [() => void w.command()] }, (w) => w.stop("stopped"), N6],
      [{ checks: [() => {}] }, (w) => (w.stop("stopped"), w.commands[0]!.end(KILLED)), N5],
      [{ checks: [() => {}] }, (w) => w.commands[0]!.fail(new Error("gone")), N5],
    ];
    let w!: ReturnType<typeof window>;
    for (const [script, end, label] of ways) {
      w = window(script);
      const heard = w.bus.listenerCount("tasks");
      const ended = w.type(FIVE);
      await settle();
      expect(w.labels).toEqual([label]);
      end(w);
      await ended;
      expect([w.labels, w.wakes.size, w.bus.listenerCount("tasks")]).toEqual([[label, undefined], 0, heard]);
    }
  });
});

describe("the window's until-done loop, once it is over", () => {
  it("listens to nothing any more: not the window, the budget or its own stop", async () => {
    for (const end of ["passed", "stopped"]) {
      let own!: Command;
      let signal!: AbortSignal;
      const w = window({ turns: [(stop) => ((signal = stop), void (own = w.command()))], checks: [0] });
      let budgets = 0;
      const on = w.budget.onChange.bind(w.budget);
      w.budget.onChange = (fn) => {
        const off = on(fn);
        budgets++;
        return () => (budgets--, off());
      };
      const ended = w.type(FIVE);
      await settle();
      expect([w.wakes.size, budgets]).toEqual([1, 1]);
      if (end === "passed") own.end();
      else w.stop("stopped");
      await ended;
      expect([w.wakes.size, budgets, getEventListeners(signal, "abort").length]).toEqual([0, 0, 0]);
    }
  });
});

describe("another loop in the same window", () => {
  const cost = { limits: { cost: 1000 } };
  const ways: Record<string, Script> = {
    passed: { checks: [0] },
    "out of rounds": { checks: [1, 1, 1, 1, 1] },
    "at a limit": { turns: [() => ({ limit: "requests" })] },
    stuck: { turns: [() => ({ stuck: "why" })], checks: [1] },
    "a turn cut short": { turns: [() => ({ blocked: "no" })] },
    "a check that failed": { checks: [(c) => c.fail(new Error("gone"))] },
    stopped: { turns: [() => ({ ended: undefined, stopped: true })] },
  };
  for (const [how, script] of Object.entries(ways))
    it(`starts clean after one that ended: ${how}`, async () => {
      const w = window(script);
      await w.type(FIVE);
      w.said.length = w.prompts.length = 0;
      w.checks.push(1, 0);
      await w.type(FIVE);
      expect([w.said, w.prompts.length]).toEqual([[STATE5, failed(1), passed(2), DONE], 2]);
    });

  it("starts clean after a failed request and after a free one", async () => {
    const w = window({
      ...cost,
      turns: [() => void w.error({}), (stop) => (w.request(0), { ended: undefined, stopped: stop.aborted })],
    });
    await w.type(UNTIL);
    await w.type(UNTIL);
    w.checks.push(0);
    await w.type(UNTIL);
    expect(w.said).toEqual([STATE, N1, STATE, FREE, STATE, "Round 1: the check passed.", DONE]);
  });

  it("can start after one that something broke, whose error comes out, and is alone on the bus", async () => {
    const w = window({ turns: [() => Promise.reject(new Error("broken"))], checks: [0] });
    const heard = w.bus.listenerCount("error");
    await expect(w.type(FIVE)).rejects.toThrow("broken");
    expect([w.running, w.bus.listenerCount("error")]).toEqual([undefined, heard]);
    await w.type(FIVE);
    expect(w.said.at(-1)).toBe(DONE);
    expect(w.bus.listenerCount("error")).toBe(heard);
  });
});

describe("whether a /budget change would leave the running loop with no limit", () => {
  // The answer while a loop runs that was typed as `line`.
  async function during(line: string, script: Script, ask: (w: ReturnType<typeof window>) => unknown) {
    let got: unknown = "not asked";
    const w = window({ ...script, turns: [() => void (got = ask(w))], checks: [0] });
    await w.type(line);
    return got;
  }

  it("says none when its last one would go, whichever that is", async () => {
    for (const [kind, max] of [["time", 1000], ["requests", 9], ["cost", 1000]] as const)
      expect(await during(UNTIL, { limits: { [kind]: max } }, (w) => w.leavesNoLimit(kind, undefined))).toBe("none");
  });

  it("names the model on this computer when the cost limit would be left alone with it", async () => {
    const limits = { requests: 9, cost: 1000 };
    const off = (w: ReturnType<typeof window>) => w.leavesNoLimit("requests", undefined);
    expect(await during(UNTIL, { limits, models: [PAID, LOCAL] }, off)).toEqual({ local: LOCAL });
    expect(await during(UNTIL, { limits }, off)).toBeUndefined();
    expect(await during(UNTIL, { limits: { ...limits, time: 1000 }, models: [LOCAL] }, off)).toBeUndefined();
    expect(await during(UNTIL, { limits, models: [LOCAL] }, (w) => w.leavesNoLimit("cost", undefined))).toBeUndefined();
  });

  it("allows it with a rounds limit, and any limit set in place of one", async () => {
    expect(await during(FIVE, { limits: { cost: 1000, requests: 9 }, models: [LOCAL] }, (w) => w.leavesNoLimit("requests", undefined))).toBeUndefined();
    expect(await during(UNTIL, { limits: { requests: 9 } }, (w) => w.leavesNoLimit("requests", 5))).toBeUndefined();
  });

  it("allows it with no loop, once it is stopped, and after it", async () => {
    const turn = held();
    const w = window({ limits: { requests: 9 }, turns: [turn.step] });
    const off = () => w.leavesNoLimit("requests", undefined);
    expect(off()).toBeUndefined();
    const ended = w.type(UNTIL);
    expect(off()).toBe("none");
    w.stop("stopped");
    expect(off()).toBeUndefined();
    turn.end({ ended: undefined, stopped: true });
    await ended;
    expect(off()).toBeUndefined();
  });
});
