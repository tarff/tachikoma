import { describe, expect, it } from "vitest";
import { Budget, type LimitKind } from "../../src/core/budget.js";
import { Bus, type ErrorEvent } from "../../src/core/bus.js";
import { loopNow, outsideLoop } from "../../src/core/loopContext.js";
import { LedgerBlocked } from "../../src/core/loopLedger.js";
import type { Ended } from "../../src/core/session.js";
import type { Part } from "../../src/core/types.js";
import type { ExecResult } from "../../src/exec/executor.js";
import { CommandLog } from "../../src/exec/log.js";
import { type LoopParts, type TurnSent, windowLoops } from "../../src/tui/app/loop.js";
import { loopArgs } from "../../src/tui/loopArgs.js";

// Release 13a plan, part 2c, piece 4a: the window's until-done loop over fakes, with the real rounds (untilLoop.ts), budget,
// ledger and bus. The turns are scripted, and nothing waits between them. Every limit, count and time below is a test
// fixture, not a product setting.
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
  const parts: LoopParts = {
    async send(prompt, stop) {
      prompts.push(prompt);
      const got = await turns.shift()?.(stop);
      if (got === "list" || (got && ("threw" in got || "ended" in got))) return got;
      return { ended: got, stopped: false };
    },
    executor: {
      start(command, cwd) {
        const log = new CommandLog();
        let check!: Check;
        const done = new Promise<ExecResult>((end, fail) => {
          check = { command, cwd, log, stopped: 0, end: (r) => end({ code: 0, signal: null, stdout: "", stderr: "", ...r }), fail };
        });
        commands.push(check);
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
  return { ...loops, get running() { return loops.running; }, budget, bus, models, said, prompts, commands, turns, checks, type, send, request, error, tick };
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
