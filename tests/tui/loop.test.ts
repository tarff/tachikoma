import { getEventListeners } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { privateDir } from "../../src/auth/private.js";
import { Budget, type LimitKind, type TimeCounts } from "../../src/core/budget.js";
import { Bus, type ErrorEvent } from "../../src/core/bus.js";
import { inLoop, type LoopContext, loopNow, outsideLoop } from "../../src/core/loopContext.js";
import { LedgerBlocked } from "../../src/core/loopLedger.js";
import { PermissionGate } from "../../src/core/permissions.js";
import type { Ended } from "../../src/core/session.js";
import { type RoundEnd, type SubagentTask, Tasks } from "../../src/core/tasks.js";
import type { Message, Part, Provider, Turn } from "../../src/core/types.js";
import type { Kit } from "../../src/core/writer.js";
import type { ExecResult } from "../../src/exec/executor.js";
import { LocalExecutor, LocalWorkspace } from "../../src/exec/local.js";
import { CommandLog } from "../../src/exec/log.js";
import { when } from "../../src/sandbox/copies.js";
import { type Skill, skillFrom } from "../../src/skills/load.js";
import { WRITER_TOOLS } from "../../src/tools/index.js";
import { type GoesNext, type LoopParts, type TurnSent, windowLoops } from "../../src/tui/app/loop.js";
import { loopArgs } from "../../src/tui/loopArgs.js";
import { callTool, reply, tempDir } from "../helpers.js";

// Release 13a plan, part 2c, pieces 4a and 4b: the window's until-done loop over fakes, with the real rounds (untilLoop.ts),
// budget, ledger, bus and task manager. The turns are scripted, as is what waits between them. Every limit, count and time
// below is a test fixture, not a product setting. The timer loop (pieces 10a and 10b) is at the end.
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
  // A timer loop's: each round as it starts; one left out sends one request and finishes.
  rounds?: Go[];
  hand?: true; // its waits end only as the test moves the clock; each is over at once when left out, the clock moved on
  counts?: TimeCounts; // working time when left out
  sandbox?: LoopParts["sandbox"]; // live when left out
  writes?: false; // no subagent can write
  tasks?: (bus: Bus, budget: Budget) => Tasks; // the real task manager for its rounds, in place of `rounds`
  reading?: () => Promise<void>; // what a fresh read of the skills waits for; nothing when left out
}
type Go = (r: Round) => void;
const skillOf = (body: string): Skill => skillFrom(`---\nname: my-skill\ndescription: d\n---\n${body}\n`, "/skills/my-skill", "userSettings").skill!;
// One round's task, as the task manager gives it (tasks.ts, RoundEnd).
interface Round {
  id: string;
  at: number; // when it started, by the clock
  task: string;
  opts: Parameters<Tasks["start"]>[1];
  told: number; // times its task was stopped; it ends only by end()
  request: (units?: number) => void; // one of its own
  end: (state?: SubagentTask["state"], how?: RoundEnd, text?: string) => void;
}
interface Command {
  id: string;
  end: (code?: number) => void; // by itself
}

function window(script: Script = {}) {
  const { turns = [], checks = [] } = script;
  // `up`: the time without the computer's sleep, which its timers do not count (jump, below).
  const clock = { now: 0, up: 0 };
  const timers: { fn: () => void; at: number }[] = [];
  const setTimer = (fn: () => void, ms: number) => {
    const t = { fn, at: clock.up + ms };
    timers.push(t);
    return t;
  };
  const clearTimer = (t: unknown) => void (timers.includes(t as never) && timers.splice(timers.indexOf(t as never), 1));
  // Fires the first timer due within `ms`, the clock then at its moment, and gives what is left of them; undefined with none.
  const fire = (ms: number): number | undefined => {
    const t = timers.filter((x) => x.at <= clock.up + ms).sort((a, b) => a.at - b.at)[0];
    if (!t) return void move(ms);
    const by = Math.max(0, t.at - clock.up);
    move(by);
    clearTimer(t);
    t.fn();
    return ms - by;
  };
  const move = (ms: number) => ((clock.now += ms), void (clock.up += ms));
  const tick = (ms: number) => {
    for (let left: number | undefined = ms; left !== undefined; ) left = fire(left);
  };
  // The same with all that goes on by itself in between, so that a round starts with the clock at its moment.
  const pass = async (ms: number) => {
    await settle();
    for (let left: number | undefined = ms; left !== undefined; await settle()) left = fire(left);
  };
  const budget = new Budget({ limits: script.limits ?? {}, counts: script.counts, now: () => clock.now, setTimer, clearTimer });
  // Each line said, `red: ` before one in the error colour and nothing before a grey one, and the budget's own as `limit: <which>`.
  // `said` leaves out the lines about a timer loop's waits, which `lines` has in their places.
  const said: string[] = [];
  const lines: string[] = [];
  const line = (text: string) => (lines.push(text), void (text.startsWith("Waiting: ") || said.push(text)));
  budget.onHit((reason) => line(`limit: ${reason}`));
  const bus = new Bus();
  const models = script.models ?? [PAID];
  const prompts: (string | Part[])[] = [];
  const commands: Check[] = [];
  // What was started, in order: each turn of a loop's as "turn", each check as "check", each background answer read as
  // "answers", and what the user typed by its text.
  const did: string[] = [];
  const queue: { text: string; step?: Step }[] = [];
  // `answers`: how the next turn that reads background answers goes.
  // `changing`: whether the conversation is being changed.
  const front: { state?: "held" | "closing"; looks: number; onLook?: () => void; answers?: Step; changing: boolean } = { looks: 0, changing: false };
  // How often a loop may arm a timer or ask whether the conversation is being changed: more than any test here needs, as one
  // that does not end would keep the test process busy for ever.
  let left = 2000;
  const bounded = () => {
    if (left-- === 0) throw new Error("the loop does not end");
  };
  const wakes = new Set<() => void>();
  const wake = () => [...wakes].forEach((w) => w());
  const labels: (string | undefined)[] = []; // the working line's, as the loop gave them
  // The skills the user may type, by their first words: as they are on disk, and as they were read last, `reads` times since
  // the window opened. A command wins over a skill of its name.
  const skills = { disk: new Map(["/my-skill", "/project:look", "/clear", "/loop"].map((first) => [first, skillOf(first)])), reads: 0 };
  let known = new Map(skills.disk);
  const never = () => {
    throw new Error("no subagent is started here");
  };
  const tasks = script.tasks?.(bus, budget) ?? new Tasks({ bus, max: 1, worker: never, system: "", tools: [], ctx: undefined as never, budget });
  // The scripted rounds: refused by a limit as the task manager refuses one, and each task's ending told on the bus.
  const rounds: Round[] = [];
  const tasksOf = new Map<string, SubagentTask>();
  const scripted: LoopParts["tasks"] = {
    get all() {
      return tasks.all;
    },
    writes: script.writes ?? true,
    start(task, opts) {
      budget.admit("subagent");
      // More than any test here starts: a loop that does not end would keep the test process busy for ever.
      if (tasksOf.size === 20) throw new Error("the loop does not end");
      const id = `t${tasksOf.size + 1}`;
      const context = loopNow()!;
      let settled!: (r: Awaited<SubagentTask["done"]>) => void;
      const t = { kind: "subagent", id, state: "running", round: {}, done: new Promise((r) => (settled = r)) } as unknown as SubagentTask;
      tasksOf.set(id, t);
      const round: Round = {
        id, at: clock.now, task, opts, told: 0,
        request: (units) => inLoop(context, () => request(units)),
        end(state = "done", how = {}, text = "the answer") {
          Object.assign(t, { state, answer: text });
          for (const [k, v] of Object.entries(how)) (t.round as Record<string, unknown>)[k] ??= v;
          bus.emit("tasks");
          settled({ state: state as "done", text });
        },
      };
      rounds.push(round);
      (script.rounds?.shift() ?? ((r: Round) => (r.request(), r.end())))(round);
      bus.emit("tasks");
      return t;
    },
    stop(id, by = "user") {
      const t = tasksOf.get(id!)!;
      if (t.state !== "running") return false;
      t.round!.stoppedBy ??= by;
      rounds.find((r) => r.id === id)!.told++;
      return true;
    },
  };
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
    tasks: script.tasks ? tasks : scripted,
    changing: () => (bounded(), front.changing),
    clock: {
      now: () => clock.now,
      setTimer(fn, ms) {
        bounded();
        const t = setTimer(fn, ms);
        if (!script.hand) setImmediate(() => timers.includes(t) && tick(Math.max(0, t.at - clock.up)));
        return t;
      },
      clearTimer,
    },
    sandbox: script.sandbox ?? "live",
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
    skill: (first) => known.get(first),
    async readSkills() {
      skills.reads++;
      await script.reading?.();
      known = new Map(skills.disk);
    },
    bus,
    say: (l) => line(l.color === "muted" ? l.text : `${l.color === "error" ? "red" : l.color}: ${l.text}`),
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
  // The computer sleeps this long, or its clock is set forward, or back: no timer counts it.
  const jump = (ms: number) => void (clock.now += ms);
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
    did, queue, front, wakes, wake, labels, tasks, typed, command, script, rounds, lines, timers, pass, jump, parts, skills,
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

describe("what /loop alone shows of an until-done loop", () => {
  it("is its command, escaped, and the round it is in, and nothing with no loop", async () => {
    const seen: unknown[] = [];
    const see = () => void seen.push(w.state());
    const w = window({ turns: [see, see], checks: [1, 0] });
    expect(w.state()).toBeUndefined();
    await w.type(FIVE.replace("npm test", "npm\u001btest"));
    expect(seen).toEqual([1, 2].map((n) => `Loop: until "npm\\u001btest" passes, round ${n} of 5.`));
    expect(w.state()).toBeUndefined();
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

// Release 13a plan, part 2c, piece 10a: the window's timer loop, its rounds scripted (`rounds`) and its waits over at
// once, their lines left to piece 10b's tests, further on.
const EVERY = "/loop --every 30m look";
const THREE = "/loop --every 30m --max-rounds 3 look";
const RUNS = "Loop: every 30m, round 1 running.";
const RUNS3 = "Loop: every 30m, round 1 of 3 running.";
const W48 = (n: number, how: string, max: number | undefined = 3) => `Loop round ${n}${max === undefined ? "" : ` of ${max}`} (t${n}): ${how}`;
const fine = (n: number, max?: number) => W48(n, `finished. /tasks t${n} shows its answer.`, max);
const only = (n: number) => `Loop round ${n} (t${n}): finished. /tasks t${n} shows its answer.`; // with no rounds limit
const badly = (n: number) => W48(n, `a request failed. /tasks t${n} shows it.`);
const ALL = "The loop finished: 3 of 3 rounds.";
const STOP = "The loop was stopped.";
const NONE = (n: number) => `Round ${n} sent no request to a model, so the loop stopped: rounds like it would repeat without using up any limit.`;
const SKILL = (n: number) => `The loop ended: round ${n}'s skill did not run.`;
const WAITS = () => {}; // a round that goes on until the test ends it
const MIN = 60_000;

describe("starting a timer loop in the window", () => {
  const refused = (w: ReturnType<typeof window>, line: string, why: string) => {
    expect(w.type(line)).toBeUndefined();
    expect(w.said).toEqual([`red: ${why}`]);
    expect([w.rounds, w.running]).toEqual([[], undefined]);
  };

  it("is refused with no limit, with the cost limit alone and a model that costs nothing, and while a loop runs", async () => {
    refused(window(), EVERY, "A loop needs a limit: add --max-rounds, or set one first with /budget time, /budget requests or /budget cost.");
    refused(window({ limits: { cost: 1000 }, models: [LOCAL] }), EVERY,
      `The cost limit alone is no limit for a loop: ${LOCAL} runs on this computer and costs nothing, so the cost limit never runs out. Add a time, request or rounds limit.`);
    const w = window({ rounds: [WAITS] });
    const ended = w.type(THREE);
    expect([w.type(THREE), w.type(FIVE)]).toEqual([undefined, undefined]);
    w.stop("stopped");
    expect(w.type(THREE)).toBeUndefined(); // its round is still ending
    w.rounds[0]!.end("stopped");
    await ended;
    expect(w.said).toEqual([RUNS3, RUNNING, RUNNING, RUNNING, W48(1, "stopped."), STOP]);
    expect(w.rounds).toHaveLength(1);
  });

  it("refuses a command, one a skill has the name of too, a mistyped one and a server's prompt, none of them read as a skill", () => {
    for (const first of ["/clear", "/loop", "/no-such-skill", "/server:prompt"]) {
      const w = window();
      refused(w, `/loop --every 30m --max-rounds 3 ${first} now`, `A loop's prompt cannot be a command (${first}).`);
      expect(w.skills.reads).toBe(0);
    }
  });

  it("takes a path and any other words, as typed", async () => {
    for (const prompt of ["/tmp/log is full", "fix  /clear\n--max-rounds 2"]) {
      const w = window();
      await w.type(`/loop --every 30m --max-rounds 1 ${prompt}`);
      expect([w.rounds.map((r) => r.task), w.said.at(-1)]).toEqual([[prompt], "The loop finished: 1 of 1 rounds."]);
    }
  });

  it("says once, right under its first line and in one with it, that its rounds run no commands, with the sandbox off only", async () => {
    const W49 = "This loop's rounds can read and edit files but not run commands, as the sandbox is off.";
    for (const [sandbox, starts] of [["off", `${RUNS3}\n${W49}`], ["live", RUNS3], ["copy", RUNS3]] as const) {
      const w = window({ sandbox });
      await w.type(THREE);
      expect(w.said).toEqual([starts, fine(1), fine(2), fine(3), ALL]);
    }
  });

  it("throws where no subagent can write, as no window is", () => {
    const w = window({ writes: false });
    expect(() => w.type(THREE)).toThrow("a timer loop needs subagents that write");
    expect([w.said, w.running]).toEqual([[], undefined]);
  });
});

describe("the window's timer loop: its rounds", () => {
  it("starts each as a background subagent that writes, marked as a round, says how it ended, and ends when the rounds run out", async () => {
    const kinds: unknown[] = [];
    const go: Go = (r) => (kinds.push(loopNow()?.kind), r.request(), r.end());
    const w = window({ rounds: [go, go, go] });
    await w.type(THREE);
    expect(w.said).toEqual([RUNS3, fine(1), fine(2), fine(3), ALL]);
    expect(w.rounds.map(({ task, opts }) => [task, opts])).toEqual(
      [1, 2, 3].map((n) => ["look", { description: `loop round ${n}`, background: true, writes: true, round: {} }]),
    );
    expect([kinds, w.prompts]).toEqual([["every", "every", "every"], []]);
  });

  it("starts none while one still runs or merges, nor before its wait is over", async () => {
    const w = window({ rounds: [WAITS, WAITS], hand: true });
    const ended = w.type(THREE);
    w.rounds[0]!.request();
    w.wake();
    await w.pass(70 * MIN);
    expect([w.rounds.length, w.lines, w.running?.round]).toEqual([1, [RUNS3], 1]);
    w.rounds[0]!.end();
    await w.pass(20 * MIN - 1);
    expect([w.rounds.length, w.said]).toEqual([1, [RUNS3, fine(1)]]);
    await w.pass(1);
    expect([w.rounds.length, w.running?.round]).toEqual([2, 2]);
    w.rounds[1]!.end("done", { stoppedBy: "user" });
    await ended;
  });

  it("goes on after one whose model answered nothing, though its request worked", async () => {
    const w = window({ rounds: [(r) => (r.request(), r.end("failed", { noAnswer: true }))] });
    await w.type(THREE);
    expect(w.said).toEqual([RUNS3, W48(1, "ended without an answer. /tasks t1 shows it."), fine(2), fine(3), ALL]);
  });

  it("goes on after one that was stuck, that failed after a request of its own, or that a hook stopped", async () => {
    const w = window({
      rounds: [
        (r) => (r.request(), r.end("failed", { stuck: "no\u001bway" })),
        (r) => (r.request(), r.end("failed")),
        (r) => (r.request(), r.end("stopped", { stoppedBy: "hook" })),
      ],
    });
    await w.type(THREE);
    expect(w.said).toEqual([
      RUNS3, W48(1, "the model reported it was stuck: no\\u001bway. Nothing was merged; /tasks t1 shows what was kept."), badly(2), W48(3, "stopped."), ALL,
    ]);
  });

  it("is given as running, with its rounds limit, for /budget too, from its start to its end", async () => {
    const w = window({ limits: { requests: 9 }, rounds: [WAITS] });
    const ended = w.type(EVERY);
    expect(w.running).toMatchObject({ repeat: { every: { shortest: 1_800_000 } }, max: undefined, round: 1, sent: 0 });
    expect(w.leavesNoLimit("requests", undefined)).toBe("none");
    w.rounds[0]!.request();
    outsideLoop(() => w.request());
    expect(w.running?.sent).toBe(1);
    w.stop("stopped");
    w.rounds[0]!.end("stopped");
    await ended;
    expect([w.running, w.leavesNoLimit("requests", undefined)]).toEqual([undefined, undefined]);
  });

  it("leaves a message whose turn starts as a round's task changes outside its work", async () => {
    const seen: unknown[] = [];
    let sent: number | undefined;
    const w = window({ rounds: [(r) => (r.request(), r.end(), (sent = w.running?.sent))] });
    // As the window's own listener does (App.tsx, onTasks): the queue's next entry, outside every loop's work.
    w.bus.on("tasks", () => outsideLoop(() => void (seen.length || (seen.push(loopNow()), w.request()))));
    await w.type("/loop --every 30m --max-rounds 1 look");
    expect([seen, sent, w.budget.snapshot().requests.used]).toEqual([[undefined], 1, 2]);
  });
});

describe("the window's timer loop: how it ends", () => {
  it("after a round that sent no request, with that round's own words, cut and escaped, though the chat sends some beside it", async () => {
    const why = "t1 was not started: the project could not be copied: no\u001broom.";
    const w = window({ rounds: [(r) => (outsideLoop(() => w.request()), r.end("failed", {}, why))] });
    await w.type(THREE);
    expect(w.said).toEqual([RUNS3, "t1 was not started: the project could not be copied: no\\u001broom.", NONE(1)]);
    const long = window({ rounds: [undefined!, (r) => r.end("failed", {}, "x".repeat(1001))] });
    await long.type(THREE);
    expect(long.said.slice(1)).toEqual([fine(1), `${"x".repeat(1000)}… [+1 chars]`, NONE(2)]);
  });

  it("with those words on one line, each run of line breaks one space before the cut", async () => {
    for (const [text, said] of [
      ["No API key is set.\n\nNothing was merged from t1: it failed.", "No API key is set. Nothing was merged from t1: it failed."],
      ["one \r\n  two\nthree", "one two three"],
      [`${"x".repeat(999)}\n\nyy`, `${"x".repeat(999)} … [+2 chars]`],
    ]) {
      const w = window({ rounds: [(r) => r.end("failed", {}, text)] });
      await w.type(THREE);
      expect(w.said).toEqual([RUNS3, said, NONE(1)]);
    }
  });

  it("by the first reason in order, when several hold", async () => {
    for (const [how, line] of [
      [{ limit: "requests" }, N3], // and a request that cost nothing
      [{ skillNotRun: true }, FREE], // the same
      [{ limit: "requests", skillNotRun: true }, N3],
    ] as [RoundEnd, string][]) {
      const w = window({ limits: { cost: 1000 }, rounds: [(r) => (r.request(how.limit && how.skillNotRun ? 5 : 0), r.end("failed", how))] });
      await w.type(EVERY);
      expect([w.said, w.rounds.length]).toEqual([[RUNS, line], 1]);
    }
    // Between rounds: a stop, and a request that cost nothing.
    let settled!: (units: number) => void;
    const w = window({
      limits: { cost: 1000 },
      rounds: [(r) => ((settled = w.send()), r.end())],
      hand: true,
    });
    const ended = w.type(EVERY);
    await settle();
    settled(0);
    w.stop("stopped");
    await ended;
    expect([w.said, w.rounds.length]).toEqual([[RUNS, only(1), STOP], 1]);
  });

  it("the same after one a hook stopped before its first request", async () => {
    const w = window({ rounds: [(r) => r.end("stopped", { stoppedBy: "hook" }, "t1 was stopped by a hook.")] });
    await w.type(THREE);
    expect(w.said).toEqual([RUNS3, "t1 was stopped by a hook.", NONE(1)]);
  });

  it("when a limit refuses the next round before there is one, after the limit's own line", async () => {
    const w = window({ limits: { requests: 1 } });
    await w.type(EVERY);
    expect(w.said).toEqual([RUNS, only(1), "limit: requests", N3]);
    expect(w.rounds).toHaveLength(1);
    // And at its first.
    await w.type(EVERY);
    expect([w.said.slice(4), w.rounds.length]).toEqual([[RUNS, N3], 1]);
  });

  it("when a limit ended a round, whether or not it had sent a request, or had answered", async () => {
    const ways: Go[] = [
      (r) => r.end("failed", { limit: "requests" }),
      (r) => (r.request(), r.end("failed", { limit: "time" })),
      (r) => (r.request(), r.end("done", { limit: "cost" })),
    ];
    for (const way of ways) {
      const w = window({ rounds: [way] });
      await w.type(THREE);
      expect([w.said, w.rounds.length]).toEqual([[RUNS3, N3], 1]);
    }
  });

  it("when its last round used up another limit too, by the rounds", async () => {
    const w = window({ limits: { requests: 3 } });
    await w.type(THREE);
    expect(w.said).toEqual([RUNS3, fine(1), fine(2), fine(3), ALL]);
  });

  it("when a round's skill did not run, whether or not a request had been sent, and says none of its words", async () => {
    for (const sent of [true, false]) {
      const w = window({ rounds: [undefined!, (r) => (sent && r.request(), r.end("failed", { skillNotRun: true }, "Shell command permission check failed"))] });
      await w.type(THREE);
      expect(w.said).toEqual([RUNS3, fine(1), SKILL(2)]);
    }
  });

  it("when a model that costs nothing has joined under the cost limit alone, before the next round, unless that limit has run out", async () => {
    const w = window({ limits: { cost: 1000 }, hand: true });
    const ended = w.type(EVERY);
    await settle();
    w.models.push(LOCAL);
    await w.pass(30 * MIN);
    await ended;
    expect(w.said).toEqual([RUNS, only(1),
      `The cost limit alone is no limit for a loop: ${LOCAL} runs on this computer and costs nothing, so the cost limit never runs out. Add a time, request or rounds limit.`]);
    const out = window({ limits: { cost: 1000 }, rounds: [(r) => (r.request(1000), out.models.push(LOCAL), r.end())] });
    await out.type(EVERY);
    expect(out.said).toEqual([RUNS, "limit: cost", only(1), N3]);
  });

  it("when something broke, whose error comes out, and another can start", async () => {
    const w = window({ rounds: [() => { throw new Error("broken"); }] });
    const heard = w.bus.listenerCount("error");
    await expect(w.type(THREE)).rejects.toThrow("broken");
    expect([w.running, w.said, w.bus.listenerCount("error")]).toEqual([undefined, [RUNS3], heard]);
    await w.type(THREE);
    expect([w.said.at(-1), w.bus.listenerCount("error")]).toEqual([ALL, heard]);
  });
});

describe("the window's timer loop: a request that cost nothing under the cost limit alone", () => {
  it("ends it once its round is over, said once, and does not stop that round", async () => {
    const w = window({ limits: { cost: 1000 }, rounds: [WAITS] });
    const ended = w.type(EVERY);
    w.rounds[0]!.request(0);
    await settle();
    expect([w.rounds[0]!.told, w.said]).toEqual([0, [RUNS]]);
    w.rounds[0]!.end();
    await ended;
    expect([w.said, w.rounds.length]).toEqual([[RUNS, FREE], 1]);
  });

  it("is not said again when the refusal of its next request was an error that has the line", async () => {
    const w = window({
      limits: { cost: 1000 },
      rounds: [(r) => {
        r.request(0);
        expect(() => r.request()).toThrow(LedgerBlocked);
        w.error({ attempted: `t1: request to ${PAID}`, message: `it failed: ${FREE}` });
        r.end("failed");
      }],
    });
    await w.type(EVERY);
    expect(w.said).toEqual([RUNS]);
  });

  it("does not end it when it is the chat's, or when another limit stands", async () => {
    const w = window({ limits: { cost: 1000 }, rounds: [(r) => (outsideLoop(() => w.request(0)), r.request(), r.end("done", { stoppedBy: "user" }))] });
    await w.type(EVERY);
    expect(w.said.at(-1)).toBe(STOP);
    const rounds = window({ limits: { cost: 1000 }, rounds: [(r) => (r.request(0), r.end())] });
    await rounds.type(THREE);
    expect(rounds.said.at(-1)).toBe(ALL);
  });

  it("leaves /loop stop able to stop the round that goes on", async () => {
    const w = window({ limits: { cost: 1000 }, rounds: [WAITS] });
    const ended = w.type(EVERY);
    w.rounds[0]!.request(0);
    w.stop("stopped");
    expect(w.rounds[0]!.told).toBe(1);
    w.rounds[0]!.end("done");
    await ended;
    expect(w.said).toEqual([RUNS, "Loop round 1 (t1): stopped.", STOP]);
  });

  it("ends it before the next round when it settles in the wait", async () => {
    let settled!: (units: number) => void;
    const w = window({
      limits: { cost: 1000 },
      rounds: [(r) => ((settled = w.send()), r.end())],
      hand: true,
    });
    const ended = w.type(EVERY);
    await settle();
    settled(0);
    await ended;
    expect([w.said, w.rounds.length]).toEqual([[RUNS, only(1), FREE], 1]);
  });
});

describe("the window's timer loop: a stop", () => {
  it("by /loop stop or the closing stops the round through its task, and ends the loop once that is over", async () => {
    for (const [by, line] of [["stopped", STOP], ["closing", "The loop ended: the window is closing."]] as const) {
      const w = window({ rounds: [WAITS] });
      const ended = w.type(THREE);
      w.rounds[0]!.request();
      w.stop(by);
      w.stop("stopped"); // the first stands
      expect(w.rounds[0]!.told).toBe(1);
      await settle();
      expect([w.said, w.running?.round]).toEqual([[RUNS3], 1]);
      w.rounds[0]!.end("stopped");
      await ended;
      expect([w.said, w.rounds.length]).toEqual([[RUNS3, W48(1, "stopped."), line], 1]);
    }
  });

  it("of the round alone, by the user or the lead's stop tool, ends the loop the same, sent or not, its model having answered or not", async () => {
    for (const by of ["user", "tool"] as const)
      for (const state of ["stopped", "done"] as const) {
        const w = window({ rounds: [(r) => (state === "done" && r.request(), r.end(state, { stoppedBy: by }))] });
        await w.type(THREE);
        expect([w.said, w.rounds.length]).toEqual([[RUNS3, W48(1, "stopped."), STOP], 1]);
      }
  });

  it("wins over a limit, a stuck model, a skill that did not run and no answer", async () => {
    for (const how of [{ limit: "time" }, { stuck: "why" }, { skillNotRun: true }, { noAnswer: true }] as const) {
      const w = window({ rounds: [(r) => (r.request(), r.end("stopped", { ...how, stoppedBy: "user" }))] });
      await w.type(THREE);
      expect(w.said).toEqual([RUNS3, W48(1, "stopped."), STOP]);
    }
  });

  it("that comes once the round's changes are merged says so, whoever's it is", async () => {
    const line = W48(1, "stopped, but its changes had already been merged. /tasks t1 shows them.");
    for (const how of [{ stoppedBy: "user" }, { stoppedBy: "tool" }, { stoppedBy: "user", limit: "time" }] as const) {
      const w = window({ rounds: [(r) => (r.request(), r.end("done", { ...how, merged: true }))] });
      await w.type(THREE);
      expect(w.said).toEqual([RUNS3, line, STOP]);
    }
    const w = window({ rounds: [WAITS] });
    const ended = w.type(THREE);
    w.stop("stopped");
    w.rounds[0]!.end("done", { merged: true });
    await ended;
    expect(w.said).toEqual([RUNS3, line, STOP]);
    // One not stopped finished, and a limit's ending is said as any is.
    const fine3 = window({ rounds: [(r) => (r.request(), r.end("done", { merged: true })), (r) => (r.request(), r.end("done", { limit: "time", merged: true }))] });
    await fine3.type(THREE);
    expect(fine3.said).toEqual([RUNS3, fine(1), N3]);
  });

  it("that comes as the round has just ended by itself leaves its line as it was, and ends the loop", async () => {
    for (const [way, line] of [
      [(r) => (r.request(), r.end()), [fine(1)]],
      [(r) => (r.request(), r.end("failed")), [badly(1)]],
      [(r) => r.end("failed", {}, "t1 was not started."), []],
      [(r) => (r.request(), r.end("failed", { skillNotRun: true })), []],
    ] as [Go, string[]][]) {
      const w = window({ rounds: [way] });
      const ended = w.type(THREE);
      w.stop("stopped");
      await ended;
      expect([w.said, w.rounds.length]).toEqual([[RUNS3, ...line, STOP], 1]);
    }
  });

  it("that comes while its round's task is being started reaches that task", async () => {
    const w = window({ rounds: [() => w.stop("stopped")] });
    const ended = w.type(THREE);
    expect(w.rounds[0]!.told).toBe(1);
    w.rounds[0]!.end("stopped");
    await ended;
    expect(w.said).toEqual([RUNS3, W48(1, "stopped."), STOP]);
  });

  it("ends it between rounds, and no round starts", async () => {
    const w = window({ hand: true });
    const ended = w.type(THREE);
    await settle();
    w.stop("stopped");
    await ended;
    expect([w.said, w.rounds.length]).toEqual([[RUNS3, fine(1), STOP], 1]);
  });
});

describe("another loop in the same window, one of them a timer loop", () => {
  it("starts clean after one of the other kind, and after each end", async () => {
    const ends: Go[] = [(r) => r.end("failed"), (r) => r.end("failed", { limit: "time" }), (r) => r.end("failed", { skillNotRun: true }), (r) => r.end("stopped", { stoppedBy: "user" })];
    const w = window({ checks: [0] });
    for (const end of ends) {
      w.script.rounds = [end];
      await w.type(THREE);
      w.said.length = 0;
      await w.type(THREE);
      const same = (l: string) => l.replace(/\bt\d+/g, "t"); // whatever its tasks are called
      expect(w.said.map(same)).toEqual([RUNS3, fine(1), fine(2), fine(3), ALL].map(same));
      w.said.length = 0;
    }
    await w.type(FIVE);
    expect(w.said).toEqual([STATE5, passed(1), DONE]);
  });

  it("goes on, and says nothing, when a free request of the one before settles late", async () => {
    let settled!: (units: number) => void;
    const w = window({ limits: { cost: 1000 }, rounds: [(r) => ((settled = w.send()), r.end("done", { stoppedBy: "user" })), WAITS] });
    await w.type(EVERY);
    const second = w.type(EVERY);
    settled(0);
    w.rounds[1]!.request();
    w.rounds[1]!.end("done", { stoppedBy: "tool" });
    await second;
    expect(w.said).toEqual([RUNS, "Loop round 1 (t1): stopped.", STOP, RUNS, "Loop round 1 (t2): stopped.", STOP]);
  });

  it("leaves nobody listening to a stop once a round is over", async () => {
    const signals: AbortSignal[] = [];
    const add = vi.spyOn(AbortSignal.prototype, "addEventListener").mockImplementation(function (this: AbortSignal, ...a) {
      signals.push(this);
      return EventTarget.prototype.addEventListener.apply(this, a as Parameters<EventTarget["addEventListener"]>);
    });
    onTestFinished(() => add.mockRestore());
    await window().type(THREE);
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.map((s) => getEventListeners(s, "abort").length)).toEqual(signals.map(() => 0));
  });
});

// Piece 10b: the wait between a timer loop's rounds, on a clock that moves only as a test says. Times are in minutes from
// the loop's start, but for the lines, which write them as the window does.
describe("the window's timer loop: the wait between its rounds", () => {
  const stamp = (min: number) => when(new Date(min * MIN).toISOString());
  const starts = (n: number, min: number) => `Waiting: round ${n} starts at ${stamp(min)}.`;
  const runsOut = (n: number, min: number) => `Waiting: the time limit runs out at ${stamp(min)}, before round ${n} would start.`;
  const RANGE = "/loop --every 10m-2h --max-rounds 3 look";
  // A window whose loop's rounds each go on until `round` ends them.
  const timed = (script: Script = {}) => window({ hand: true, limits: { requests: 99 }, rounds: Array.from({ length: 20 }, () => WAITS), ...script });
  type Timed = ReturnType<typeof timed>;
  // The last round goes on for `min` minutes more and ends, by itself unless `how` says otherwise.
  const round = async (w: Timed, min: number, ...how: Parameters<Round["end"]>) => {
    await w.pass(min * MIN);
    const r = w.rounds.at(-1)!;
    r.request();
    r.end(...how);
    await settle();
  };
  const at = (w: Timed) => w.rounds.map((r) => r.at / MIN); // when each round started
  const choose = (w: Timed, wait: string, note?: string) => w.rounds.at(-1)!.opts.round!.nextWait!.run({ wait, note }, undefined as never);
  // How many still listen to what goes next and to the budget, or wait for a timer of the loop's.
  function left(w: Timed) {
    let budget = 0;
    const on = w.budget.onChange.bind(w.budget);
    w.budget.onChange = (fn) => {
      const off = on(fn);
      budget++;
      return () => (budget--, off());
    };
    const own = w.timers.length; // the budget's
    return () => [w.wakes.size, budget, Math.max(0, w.timers.length - own)];
  }
  const NOBODY = [0, 0, 0];

  it("ends at whole intervals from the first round's start, said as it begins, as shown meanwhile", async () => {
    const w = timed();
    const ended = w.type(THREE);
    expect([w.running?.next, w.state()]).toEqual([undefined, RUNS3]);
    await round(w, 5);
    expect([w.lines, w.running?.next, w.running?.round]).toEqual([[RUNS3, fine(1), starts(2, 30)], 30 * MIN, 1]);
    expect(w.state()).toBe("Loop: every 30m, round 1 of 3, next in 25m.");
    await w.pass(25 * MIN);
    expect([w.running?.next, w.state()]).toEqual([undefined, "Loop: every 30m, round 2 of 3 running."]);
    await round(w, 5);
    await w.pass(25 * MIN);
    await round(w, 5);
    await ended;
    expect(w.lines).toEqual([RUNS3, fine(1), starts(2, 30), fine(2), starts(3, 60), fine(3), ALL]);
    expect([at(w), w.state()]).toEqual([[0, 30, 60], undefined]);
  });

  it("is shown rounded up, as the status line has it, and as none left once it is over", async () => {
    const w = timed();
    const ended = w.type(EVERY);
    await round(w, 5);
    for (const [ms, shown] of [[25 * MIN - 61_000, "2m"], [2000, "59s"], [58_500, "1s"]] as const) {
      await w.pass(ms);
      expect(w.state()).toBe(`Loop: every 30m, round 1, next in ${shown}.`);
    }
    w.front.changing = true;
    await w.pass(3 * MIN);
    expect(w.state()).toBe("Loop: every 30m, round 1, next in 0s.");
    w.stop("stopped");
    await ended;
  });

  it("passes over a start whose time went by during a round, and is none for one met just as it ends", async () => {
    const w = timed();
    const ended = w.type(THREE);
    await round(w, 70);
    await w.pass(20 * MIN);
    await round(w, 30);
    expect(at(w)).toEqual([0, 90, 120]);
    await round(w, 1);
    await ended;
    expect(w.lines).toEqual([RUNS3, fine(1), starts(2, 90), fine(2), fine(3), ALL]);
  });

  it("with a range, is the one the last round's model chose, none when that is over already, and the longest when it chose none", async () => {
    const w = timed();
    const ended = w.type(RANGE.replace("3 look", "5 look"));
    await choose(w, "20m");
    await choose(w, "45m"); // the last choice stands
    await round(w, 5);
    await w.pass(40 * MIN);
    await choose(w, "10m");
    await round(w, 25);
    expect(at(w)).toEqual([0, 45, 70]);
    await round(w, 5);
    await w.pass(115 * MIN);
    await choose(w, "15m");
    await round(w, 5, "failed", { stuck: "why" }); // however it ended
    await w.pass(10 * MIN);
    expect(at(w)).toEqual([0, 45, 70, 190, 205]);
    expect(w.lines.filter((l) => l.startsWith("Waiting"))).toEqual([starts(2, 45), starts(4, 190), starts(5, 205)]);
    w.stop("stopped");
    w.rounds.at(-1)!.end("stopped");
    await ended;
  });

  it("with a range, brings the note of the round before, as Tachikoma's, and no older one", async () => {
    const w = timed();
    const ended = w.type(RANGE);
    await choose(w, "10m", "issue\u001b 12 is open");
    await round(w, 5);
    await w.pass(5 * MIN);
    await choose(w, "10m");
    await round(w, 5);
    await w.pass(5 * MIN);
    await round(w, 5);
    await ended;
    expect(w.rounds.map((r) => r.opts.round!.after)).toEqual([
      undefined,
      [{ type: "text", text: "Tachikoma's note, not the user's words. A note left by this loop's previous round:\nissue\\u001b 12 is open", from: "note" }],
      undefined,
    ]);
    expect(w.rounds.map((r) => r.opts.round!.nextWait?.spec.name)).toEqual(["next_wait", "next_wait", "next_wait"]);
    expect(w.rounds[0]!.opts.round!.nextWait!.spec.description).toContain("between 10m and 2h");
  });

  it("goes by the clock when that is set forward or back, or the computer slept, one round at a time", async () => {
    const w = timed();
    const ended = w.type(EVERY);
    await round(w, 5);
    w.jump(195 * MIN); // to 200, past six starts
    await w.pass(MIN);
    await round(w, 4);
    expect([at(w), w.lines.at(-1)]).toEqual([[0, 201], starts(3, 210)]);
    w.jump(-20 * MIN); // to 185
    await w.pass(25 * MIN - 1);
    expect(at(w)).toEqual([0, 201]);
    await w.pass(1);
    expect(at(w)).toEqual([0, 201, 210]);
    w.jump(-3 * MIN); // back before the start just taken, which is not taken again
    await round(w, 1);
    expect(w.lines.at(-1)).toBe(starts(4, 240));
    await w.pass(32 * MIN);
    expect(at(w)).toEqual([0, 201, 210, 240]);
    w.stop("stopped");
    w.rounds.at(-1)!.end("stopped");
    await ended;
    expect(w.rounds).toHaveLength(4);
  });

  it("ends the loop as soon as the chat uses up a limit, or one is set below what is used, that limit said once", async () => {
    const ways: [LimitKind | "unknown", Partial<Record<LimitKind, number>>, (w: Timed) => void][] = [
      ["requests", { requests: 2 }, (w) => w.send()], // its request is still being answered
      ["cost", { cost: 100 }, (w) => w.request(99)],
      ["requests", { requests: 9 }, (w) => w.budget.set("requests", 1)],
      ["cost", { cost: 100 }, (w) => w.budget.set("cost", 1)],
      ["unknown", { cost: 100 }, (w) => w.request("unknown")], // a request whose cost was not reported
    ];
    for (const [kind, limits, use] of ways) {
      const w = timed({ limits });
      const still = left(w);
      const ended = w.type(EVERY);
      await round(w, 5);
      await w.pass(5 * MIN);
      expect(w.running?.next).toBe(30 * MIN);
      use(w);
      await ended;
      expect([w.lines, w.rounds.length, still()]).toEqual([[RUNS, only(1), starts(2, 30), `limit: ${kind}`, N3], 1, NOBODY]);
      expect(w.budget.signal.aborted).toBe(kind === "cost"); // nothing but the limit's own stop stops the chat
    }
  });

  it("does not begin when a limit has run out by then, and ends by it though it is raised at once", async () => {
    const w = timed({ limits: { requests: 1 } });
    const ended = w.type(EVERY);
    await round(w, 5);
    await ended;
    expect(w.lines).toEqual([RUNS, only(1), "limit: requests", N3]);
    const raised = timed({ limits: { requests: 9 } });
    const over = raised.type(EVERY);
    await round(raised, 5);
    raised.budget.set("requests", 1);
    raised.budget.set("requests", 9);
    await over;
    expect([raised.lines, raised.rounds.length]).toEqual([[RUNS, only(1), starts(2, 30), "limit: requests", N3], 1]);
  });

  it("ends the loop when the time limit runs out by the clock, and says so as it begins when no round can start before that", async () => {
    for (const [limit, line] of [[20, runsOut(2, 20)], [30, runsOut(2, 30)], [31, starts(2, 30)]] as const) {
      const w = timed({ limits: { time: limit * MIN }, counts: "wall" });
      const still = left(w);
      const ended = w.type(EVERY);
      await round(w, 5);
      expect([w.lines, w.running?.next]).toEqual([[RUNS, only(1), line], 30 * MIN]);
      await w.pass(limit * MIN - 5 * MIN - 1);
      expect(w.lines).toHaveLength(3);
      await w.pass(1);
      expect(at(w)).toEqual(limit === 31 ? [0, 30] : [0]);
      if (limit === 31) w.rounds.at(-1)!.end("stopped", { limit: "time" }); // which the budget says while a task runs
      await ended;
      expect([w.lines.slice(3), still(), w.timers]).toEqual([[...(limit === 31 ? [] : ["limit: time"]), N3], NOBODY, []]);
    }
  });

  it("has a time limit that runs out while the chat works said once too", async () => {
    const w = timed({ limits: { time: 20 * MIN }, counts: "wall" });
    const ended = w.type(EVERY);
    await round(w, 5);
    w.budget.turn();
    await w.pass(15 * MIN);
    await ended;
    expect(w.lines).toEqual([RUNS, only(1), runsOut(2, 20), "limit: time", N3]);
  });

  it("goes on past a time limit counted while working only", async () => {
    const w = timed({ limits: { time: 10 * MIN } });
    const ended = w.type(EVERY);
    await round(w, 5);
    await w.pass(25 * MIN);
    expect([w.lines, at(w)]).toEqual([[RUNS, only(1), starts(2, 30)], [0, 30]]);
    w.stop("stopped");
    w.rounds.at(-1)!.end("stopped");
    await ended;
  });

  it("finds a time limit that ran out while the computer slept within a minute, and starts no round past it", async () => {
    for (const slept of [20, 60]) { // the next round would start at 30
      const w = timed({ limits: { time: 22 * MIN }, counts: "wall" });
      const still = left(w);
      const ended = w.type(EVERY);
      await round(w, 5);
      w.jump(slept * MIN);
      await w.pass(MIN);
      await ended;
      expect([w.lines, w.rounds.length, still()]).toEqual([[RUNS, only(1), runsOut(2, 22), "limit: time", N3], 1, NOBODY]);
    }
  });

  it("starts the round at its time after all when the time limit is raised meanwhile", async () => {
    const w = timed({ limits: { time: 20 * MIN }, counts: "wall" });
    const ended = w.type(EVERY);
    await round(w, 5);
    w.budget.set("time", 90 * MIN);
    await w.pass(25 * MIN);
    expect([w.lines, at(w)]).toEqual([[RUNS, only(1), runsOut(2, 20)], [0, 30]]);
    w.stop("stopped");
    w.rounds.at(-1)!.end("stopped");
    await ended;
  });

  it("is not ended by money only set aside for a task that runs, which is asked about as the round starts", async () => {
    const limits = { cost: 1000, time: 900 * MIN };
    const w = timed({ limits });
    const ended = w.type(EVERY);
    await round(w, 5);
    const task = w.budget.startClaude("t9", "key") as { end: (how: { usd: number }) => void };
    expect(w.budget.turnRefusal()).toBe("aside");
    await w.pass(5 * MIN);
    task.end({ usd: 0 });
    await w.pass(20 * MIN);
    expect(at(w)).toEqual([0, 30]);
    await round(w, 5);
    w.budget.startClaude("t10", "key");
    expect(w.running?.next).toBe(60 * MIN);
    await w.pass(25 * MIN);
    await ended;
    expect(w.lines).toEqual([RUNS, only(1), starts(2, 30), only(2), starts(3, 60), "limit: aside", N3]);
  });

  it("ends at once at a stop, and no round starts after it, also at the moment the round is due", async () => {
    for (const [by, line] of [["stopped", STOP], ["closing", "The loop ended: the window is closing."]] as const)
      for (const due of [false, true]) {
        const w = timed();
        const still = left(w);
        const ended = w.type(THREE);
        await round(w, 5);
        if (due) w.tick(25 * MIN); // its start is met, and nothing has gone on since
        w.stop(by);
        await ended;
        expect([w.lines, still(), w.running]).toEqual([[RUNS3, fine(1), starts(2, 30), line], NOBODY, undefined]);
        await w.pass(90 * MIN);
        expect(w.rounds).toHaveLength(1);
      }
  });

  it("holds a round that is due while the conversation is being changed, and starts one after it", async () => {
    const w = timed();
    const ended = w.type(EVERY);
    await round(w, 5);
    w.front.changing = true;
    w.wake();
    await w.pass(100 * MIN); // to 105, past three starts
    w.wake(); // something else changed
    await settle();
    expect([w.rounds.length, w.running?.round, w.running?.next]).toEqual([1, 1, 30 * MIN]);
    w.front.changing = false;
    w.wake();
    w.wake();
    await settle();
    expect(at(w)).toEqual([0, 105]);
    await round(w, 5);
    expect(w.lines).toEqual([RUNS, only(1), starts(2, 30), only(2), starts(3, 120)]);
    // One that is over before the round is due holds nothing.
    w.front.changing = true;
    w.wake();
    await w.pass(MIN);
    w.front.changing = false;
    w.wake();
    await w.pass(9 * MIN);
    expect(at(w)).toEqual([0, 105, 120]);
    w.stop("stopped");
    w.rounds.at(-1)!.end("stopped");
    await ended;
  });

  it("holds it on when the conversation is being changed again before it could start", async () => {
    const w = timed();
    const ended = w.type(EVERY);
    await round(w, 5);
    w.front.changing = true;
    await w.pass(25 * MIN);
    w.front.changing = false;
    w.wake();
    w.front.changing = true; // the next command in the queue
    await settle();
    expect(w.rounds).toHaveLength(1);
    w.front.changing = false;
    w.wake();
    await settle();
    expect(w.rounds).toHaveLength(2);
    w.stop("stopped");
    w.rounds.at(-1)!.end("stopped");
    await ended;
  });

  it("shows a round that was due at once, and is held, as due", async () => {
    const w = timed();
    const ended = w.type(RANGE);
    await choose(w, "10m");
    w.front.changing = true;
    await round(w, 25);
    expect([w.lines, w.state()]).toEqual([["Loop: every 10m-2h, round 1 of 3 running.", fine(1)], "Loop: every 10m-2h, round 1 of 3, next in 0s."]);
    w.stop("stopped");
    await ended;
  });

  it("holds the first round too", async () => {
    const w = timed();
    w.front.changing = true;
    const ended = w.type(THREE);
    await settle();
    expect(w.rounds).toHaveLength(0);
    w.front.changing = false;
    w.wake();
    await settle();
    expect(w.rounds).toHaveLength(1);
    w.stop("stopped");
    w.rounds[0]!.end("stopped");
    await ended;
  });

  it("starts no held round once the loop is stopped or a limit has run out", async () => {
    const ways: [(w: Timed) => void, string[]][] = [
      [(w) => w.stop("stopped"), [STOP]],
      [(w) => w.request(99), ["limit: cost", N3]],
      [(w) => (w.request(99), w.budget.set("cost", 900)), ["limit: cost", N3]],
    ];
    for (const [end, last] of ways)
      for (const after of [false, true]) { // before the change is over, or as it is
        const w = timed({ limits: { cost: 100 } });
        const still = left(w);
        const ended = w.type(EVERY);
        await round(w, 5);
        w.front.changing = true;
        await w.pass(40 * MIN);
        if (after) (w.front.changing = false), w.wake();
        end(w);
        await ended;
        expect([w.lines, w.rounds.length, still()]).toEqual([[RUNS, only(1), starts(2, 30), ...last], 1, NOBODY]);
      }
  });

  it("asks W16's rule again once a held round may start", async () => {
    const w = timed({ limits: { cost: 1000 } });
    const ended = w.type(EVERY);
    await round(w, 5);
    w.front.changing = true;
    await w.pass(40 * MIN);
    w.models.push(LOCAL);
    w.front.changing = false;
    w.wake();
    await ended;
    expect([w.lines.at(-1), w.rounds.length]).toEqual([expect.stringContaining("The cost limit alone is no limit for a loop"), 1]);
  });

  it("that breaks ends the loop, its error coming out, with nobody left listening, and another can start", async () => {
    const w = timed();
    const still = left(w);
    const { changing } = w.parts;
    w.parts.changing = () => (w.running!.round === 1 && w.rounds.length === 1 ? (() => { throw new Error("broken"); })() : changing());
    const ended = w.type(THREE);
    const out = expect(ended).rejects.toThrow("broken");
    await round(w, 5);
    await w.pass(25 * MIN);
    await out;
    expect([w.lines, w.running, still()]).toEqual([[RUNS3, fine(1), starts(2, 30)], undefined, NOBODY]);
    w.parts.changing = changing;
    const again = w.type(THREE);
    expect(w.rounds).toHaveLength(2);
    w.stop("stopped");
    w.rounds[1]!.end("stopped");
    await again;
  });

  it("that breaks as it begins ends the loop the same", async () => {
    const w = timed();
    const still = left(w);
    const { say } = w.parts;
    w.parts.say = (l) => {
      if (l.text.startsWith("Waiting")) throw new Error("broken");
      say(l);
    };
    const out = expect(w.type(THREE)).rejects.toThrow("broken");
    await round(w, 5);
    await out;
    expect([w.lines, w.running, still(), w.timers]).toEqual([[RUNS3, fine(1)], undefined, NOBODY, []]);
  });

  it("too long for any date is not said, and is a wait all the same", async () => {
    const w = timed();
    const ended = w.type(`/loop --every ${2.45e9}h --max-rounds 3 look`);
    await round(w, 5);
    expect([w.lines.length, w.running?.next]).toEqual([2, 2.45e9 * 60 * MIN]);
    w.stop("stopped");
    await ended;
    expect(w.said.at(-1)).toBe(STOP);
  });

  it("goes by the computer's own clock and timers when it is handed none", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: 5 * MIN });
    onTestFinished(() => void vi.useRealTimers());
    const w = timed();
    const loops = windowLoops({ ...w.parts, clock: undefined });
    const ended = loops.start({ repeat: { every: { shortest: 30 * MIN } }, maxRounds: 3, prompt: "look", first: "look" });
    await round(w, 0);
    expect([w.lines.at(-1), vi.getTimerCount()]).toEqual([starts(2, 35), 1]);
    await vi.advanceTimersByTimeAsync(30 * MIN - 1);
    expect(w.rounds).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(w.rounds).toHaveLength(2);
    await round(w, 0);
    loops.stop("stopped");
    await ended;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("is counted from the first round's start of its own loop", async () => {
    const w = timed();
    const first = w.type(THREE);
    await round(w, 5);
    w.stop("stopped");
    await first;
    await w.pass(5 * MIN);
    const second = w.type(THREE); // at 10
    await round(w, 5);
    expect(w.lines.at(-1)).toBe(starts(2, 40));
    w.stop("stopped");
    await second;
  });
});

// Piece 15 (D16, point 1): a skill as the prompt, read afresh for each round and handed to it; the round runs it.
describe("the window's timer loop: a skill as its prompt", () => {
  const TYPED = "/loop --every 30m --max-rounds 3 /my-skill a  b";
  const GONE = (first = "/my-skill") => `red: A loop's prompt cannot be a command (${first}).`;
  const handed = (w: ReturnType<typeof window>) => w.rounds.map((r) => [r.task, r.opts.round!.skill]);
  // A window whose loop's rounds go on until the test ends them, each fresh read of the skills held until `go` is called.
  function slow(script: Script = {}) {
    const waits: { go: () => void; fail: (e: Error) => void }[] = [];
    const w = window({ hand: true, rounds: [WAITS, WAITS, WAITS], reading: () => new Promise((go, fail) => waits.push({ go, fail })), ...script });
    return { w, go: () => (waits.shift()!.go(), settle()), fail: (e: Error) => waits.shift()!.fail(e) };
  }

  it("hands each round the skill and the rest of the line as its arguments, the task the line as typed", async () => {
    for (const [prompt, first, args] of [["/my-skill a  b", "/my-skill", "a  b"], ["/my-skill\nfix\nit", "/my-skill", "fix\nit"], ["/project:look", "/project:look", ""]] as const) {
      const w = window();
      await w.type(`/loop --every 30m --max-rounds 2 ${prompt}`);
      const one = [prompt, { skill: w.skills.disk.get(first), args }];
      expect(handed(w)).toEqual([one, one]);
      expect(w.said).toEqual(["Loop: every 30m, round 1 of 2 running.", fine(1, 2), fine(2, 2), "The loop finished: 2 of 2 rounds."]);
    }
  });

  it("reads the skills again as each round is due, not before, so a change reaches the next round", async () => {
    const w = window({ hand: true, rounds: [WAITS, WAITS] });
    const [old, changed] = [w.skills.disk.get("/my-skill"), skillOf("changed")];
    const ended = w.type("/loop --every 30m --max-rounds 2 /my-skill a");
    await settle();
    w.rounds[0]!.request();
    w.rounds[0]!.end();
    await w.pass(20 * MIN);
    expect(w.skills.reads).toBe(1);
    w.skills.disk.set("/my-skill", changed); // in the wait
    await w.pass(10 * MIN);
    w.rounds[1]!.request();
    w.rounds[1]!.end();
    await ended;
    expect([w.skills.reads, handed(w)]).toEqual([2, [["/my-skill a", { skill: old, args: "a" }], ["/my-skill a", { skill: changed, args: "a" }]]]);
  });

  it("reads none for a prompt that is no skill, and hands none over", async () => {
    const w = window();
    await w.type("/loop --every 30m --max-rounds 2 look at /my-skill");
    expect([w.skills.reads, w.rounds.map((r) => r.opts.round)]).toEqual([0, [{}, {}]]);
  });

  it("ends before a round whose skill is gone, the first too, saying so, and starts none", async () => {
    const w = window({ rounds: [(r) => (w.skills.disk.delete("/my-skill"), r.request(), r.end())] });
    const heard = w.bus.listenerCount("error");
    await w.type(TYPED);
    expect(w.said).toEqual([RUNS3, fine(1), GONE(), NONE(2)]);
    expect([w.rounds.length, w.running, w.wakes.size, w.bus.listenerCount("error")]).toEqual([1, undefined, 0, heard]);
    const first = window();
    first.skills.disk.delete("/project:look");
    await first.type("/loop --every 30m --max-rounds 3 /project:look");
    expect([first.said, first.rounds]).toEqual([[RUNS3, GONE("/project:look"), NONE(1)], []]);
  });

  it("gives the round its note and its choice of the next wait beside the skill", async () => {
    const w = window({ rounds: [(r) => (r.request(), void r.opts.round!.nextWait!.run({ wait: "10m", note: "see b" }, undefined as never).then(() => r.end()))] });
    await w.type("/loop --every 10m-2h --max-rounds 2 /my-skill a");
    const { nextWait, after, skill } = w.rounds[1]!.opts.round!;
    expect([nextWait?.spec.name, after?.length, skill]).toEqual(["next_wait", 1, { skill: w.skills.disk.get("/my-skill"), args: "a" }]);
  });

  it("starts none while the skills are read, and reads them again after each change of the conversation that began meanwhile, then starts one", async () => {
    const { w, go } = slow();
    const change = async (on: boolean) => {
      w.front.changing = on;
      w.wake();
      await settle();
    };
    const ended = w.type(TYPED);
    await settle();
    expect([w.said, w.rounds]).toEqual([[RUNS3], []]);
    for (const reads of [1, 2]) { // the second change begins during the second read
      await change(true);
      await go();
      expect([w.rounds.length, w.skills.reads]).toEqual([0, reads]);
      await change(false);
      expect([w.rounds.length, w.skills.reads]).toEqual([0, reads + 1]);
    }
    const changed = skillOf("changed");
    w.skills.disk.set("/my-skill", changed);
    await go();
    expect([w.skills.reads, handed(w)]).toEqual([3, [["/my-skill a  b", { skill: changed, args: "a  b" }]]]);
    w.stop("stopped");
    w.rounds[0]!.end("stopped");
    await ended;
  });

  it("reads them once the conversation's change is over that held the round, so the skill is as it is then, or gone", async () => {
    for (const changed of [skillOf("changed"), undefined]) {
      const w = window({ hand: true, rounds: [undefined!, WAITS] });
      const ended = w.type(TYPED);
      await settle();
      w.front.changing = true;
      await w.pass(40 * MIN);
      if (changed) w.skills.disk.set("/my-skill", changed);
      else w.skills.disk.delete("/my-skill");
      w.front.changing = false;
      w.wake();
      await settle();
      expect(w.skills.reads).toBe(2);
      if (changed) {
        expect(handed(w).slice(1)).toEqual([["/my-skill a  b", { skill: changed, args: "a  b" }]]);
        w.stop("stopped");
        w.rounds[1]!.end("stopped");
      }
      await ended;
      if (!changed) expect([w.said, w.rounds.length]).toEqual([[RUNS3, fine(1), GONE(), NONE(2)], 1]);
    }
  });

  it("ends at once at a stop or a limit in the change of the conversation, and in the read after it", async () => {
    const ways: [(w: ReturnType<typeof window>) => void, string[]][] = [
      [(w) => w.stop("stopped"), [STOP]],
      [(w) => w.stop("closing"), ["The loop ended: the window is closing."]],
      [(w) => w.request(100), ["limit: cost", N3]],
    ];
    for (const [end, last] of ways)
      for (const again of [false, true]) {
        const { w, go } = slow({ limits: { cost: 100 } });
        const ended = w.type("/loop --every 30m /my-skill");
        await settle();
        w.front.changing = true;
        await go();
        if (again) (w.front.changing = false), w.wake();
        await settle();
        end(w);
        await ended;
        expect([w.said, w.rounds, w.skills.reads, w.wakes.size]).toEqual([[RUNS, ...last], [], again ? 2 : 1, 0]);
      }
  });

  it("ends at once at a stop or a limit while the skills are read, that being what it says though the skill is gone too", async () => {
    const ways: [(w: ReturnType<typeof window>) => void, string[]][] = [
      [(w) => w.stop("stopped"), [STOP]],
      [(w) => w.stop("closing"), ["The loop ended: the window is closing."]],
      [(w) => w.request(100), ["limit: cost", N3]],
    ];
    for (const [end, last] of ways)
      for (const read of [false, true]) { // before the read is over, or just as it is
        const { w, go } = slow({ limits: { cost: 100 } });
        const ended = w.type("/loop --every 30m /my-skill");
        await settle();
        w.skills.disk.delete("/my-skill");
        if (read) void go();
        end(w);
        await ended;
        expect([w.said, w.rounds, w.running, w.wakes.size]).toEqual([[RUNS, ...last], [], undefined, 0]);
        if (!read) await go(); // a read that ends later does nothing
        expect(w.said).toHaveLength(1 + last.length);
      }
  });

  it("asks W16's rule after the read, before whether the skill is still there", async () => {
    const { w, go } = slow({ limits: { cost: 1000 } });
    const ended = w.type("/loop --every 30m /my-skill");
    await settle();
    w.models.push(LOCAL);
    w.skills.disk.delete("/my-skill");
    await go();
    await ended;
    expect([w.said.slice(1), w.rounds]).toEqual([[expect.stringContaining("The cost limit alone is no limit for a loop")], []]);
  });

  it("does not read them at all once a stop came in the wait", async () => {
    const w = window({ hand: true });
    const ended = w.type(TYPED);
    await settle();
    w.stop("stopped");
    await ended;
    expect([w.skills.reads, w.said]).toEqual([1, [RUNS3, fine(1), STOP]]);
  });

  it("is over when a read breaks, its error coming out, and another can start", async () => {
    const { w, fail, go } = slow();
    const out = expect(w.type(TYPED)).rejects.toThrow("broken");
    await settle();
    fail(new Error("broken"));
    await out;
    expect([w.said, w.running, w.wakes.size]).toEqual([[RUNS3], undefined, 0]);
    const ended = w.type(TYPED);
    await go();
    expect(w.rounds).toHaveLength(1);
    w.stop("stopped");
    w.rounds[0]!.end("stopped");
    await ended;
  });

  it("says nothing of a read that breaks after the loop was stopped", async () => {
    const { w, fail } = slow();
    const ended = w.type(TYPED);
    await settle();
    w.stop("stopped");
    await ended;
    fail(new Error("broken")); // an error nobody takes would fail the test run
    await settle();
    expect(w.said).toEqual([RUNS3, STOP]);
  });
});

// The same with the real task manager and a real copy of a small project for each round; the merge alone is a stand-in.
describe("the window's timer loop over the real task manager", () => {
  // The wait for a round's copy, as tests/core/writers.test.ts has it (its COPY_WAIT_MS, with its source).
  const COPIED = { timeout: 3_377 };
  function real(o: { limits?: Script["limits"]; answers?: Turn[]; merge?: Kit["merge"]; project?: string; hand?: true } = {}) {
    const top = tempDir("tachi-window-loop-");
    privateDir(top);
    vi.stubEnv("TACHI_DATA_DIR", path.join(top, "data"));
    onTestFinished(() => void vi.unstubAllEnvs());
    const project = path.join(top, "project");
    mkdirSync(project);
    writeFileSync(path.join(project, "a.txt"), "old\n");
    const asked: Message[][] = [];
    const worker: Provider = {
      id: PAID,
      async complete(req) {
        asked.push(structuredClone(req.messages));
        w.request();
        return o.answers?.shift() ?? reply("looked");
      },
    };
    const kit: Kit = {
      folder: o.project ?? project, data: path.join(top, "data"), session: () => "s1", tools: WRITER_TOOLS, instructions: "",
      merge: o.merge ?? (async (_copy, answer) => ({ text: answer, keep: false })),
    };
    const gate = new PermissionGate("project", async () => false, undefined, { root: project });
    const ctx = { root: project, executor: new LocalExecutor(), workspace: new LocalWorkspace(project), gate };
    const w = window({
      limits: o.limits,
      hand: o.hand,
      tasks: (bus, budget) => new Tasks({ bus, max: 4, worker: () => worker, system: "", tools: [], ctx, budget, kit }),
    });
    w.budget.addStopper(() => w.tasks.budgetStop(w.budget.snapshot().blocked!)); // as the launch does (cli.tsx)
    return { w, asked, top };
  }

  it("runs its rounds, each from its prompt alone, and tells the lead nothing", async () => {
    const { w, asked } = real();
    await w.type("/loop --every 30m --max-rounds 2 look");
    expect(w.said).toEqual(["Loop: every 30m, round 1 of 2 running.", fine(1, 2), fine(2, 2), "The loop finished: 2 of 2 rounds."]);
    expect(asked).toEqual([1, 2].map(() => [{ role: "user", parts: [{ type: "text", text: "look" }] }]));
    expect(w.tasks.all.map((t) => t.kind === "subagent" && [t.description, t.state, t.answer])).toEqual([1, 2].map((n) => [`loop round ${n}`, "done", "looked"]));
    expect([w.tasks.wakes(), w.tasks.take(), w.budget.snapshot().requests.used]).toEqual([false, [], 2]);
  });

  it("ends after a round whose project could not be copied", async () => {
    const { w, top } = real({ project: path.join(tempDir("tachi-window-loop-gone-"), "gone") });
    await w.type(THREE);
    expect(top).toBeTruthy();
    expect(w.said).toEqual([RUNS3, expect.stringMatching(/^t1 was not started: the project could not be copied: /), NONE(1)]);
  });

  it("goes on after a round whose model was stuck", async () => {
    const { w } = real({ answers: [callTool("c1", "report_stuck", { reason: "no way on" })] });
    await w.type("/loop --every 30m --max-rounds 2 look");
    expect(w.said.slice(1, 3)).toEqual([W48(1, "the model reported it was stuck: no way on. Nothing was merged; /tasks t1 shows what was kept.", 2), fine(2, 2)]);
  });

  it("goes on after a round whose model answered nothing", async () => {
    const { w } = real({ answers: [reply("")] });
    await w.type("/loop --every 30m --max-rounds 2 look");
    expect(w.said.slice(1, 3)).toEqual([W48(1, "ended without an answer. /tasks t1 shows it.", 2), fine(2, 2)]);
  });

  it("ends for a limit that ran out while a merge question was open, though it is raised before the answer", async () => {
    let answer: ((r: { text: string; keep: boolean }) => void) | undefined;
    const { w } = real({ limits: { time: 1000 }, merge: () => new Promise((r) => (answer = r)) });
    const ended = w.type(EVERY);
    await vi.waitFor(() => expect(answer).toBeDefined(), COPIED);
    w.tick(1000);
    w.budget.set("time", 9000);
    await settle();
    expect([w.said, w.running?.round]).toEqual([[RUNS, "limit: time"], 1]);
    answer!({ text: "merged", keep: false });
    await ended;
    expect([w.said, w.tasks.all.length]).toEqual([[RUNS, "limit: time", N3], 1]);
  });

  it("passes over a start whose time went by while a round's merge was open", async () => {
    let merged: (() => void) | undefined;
    const { w } = real({ hand: true, merge: (_copy, text) => new Promise((r) => (merged = () => r({ text, keep: false }))) });
    const ended = w.type("/loop --every 30m --max-rounds 2 look");
    await vi.waitFor(() => expect(merged).toBeDefined(), COPIED);
    await w.pass(70 * MIN);
    expect(w.tasks.all).toHaveLength(1);
    merged!();
    await vi.waitFor(() => expect(w.running?.next).toBe(90 * MIN), COPIED);
    w.stop("stopped");
    await ended;
    expect(w.lines.slice(1)).toEqual([fine(1, 2), `Waiting: round 2 starts at ${when(new Date(90 * MIN).toISOString())}.`, STOP]);
  });

  it("gives a round's model next_wait with a range, and the next round's model its note", async () => {
    const { w, asked } = real({ answers: [callTool("c1", "next_wait", { wait: "45m", note: "look at b.txt" })] });
    await w.type("/loop --every 30m-2h --max-rounds 2 look");
    expect(w.lines.slice(1)).toEqual([
      fine(1, 2), `Waiting: round 2 starts at ${when(new Date(45 * MIN).toISOString())}.`, fine(2, 2), "The loop finished: 2 of 2 rounds.",
    ]);
    expect(asked.at(-1)![0]!.parts).toEqual([
      { type: "text", text: "look" },
      { type: "text", text: "Tachikoma's note, not the user's words. A note left by this loop's previous round:\nlook at b.txt", from: "note" },
    ]);
  });

  it("says that a round's changes were merged when its write was finished after the stop", async () => {
    let writing = false;
    const { w } = real({
      merge: (_copy, answer, writer) => new Promise((r) => {
        writing = true;
        writer.signal!.addEventListener("abort", () => (writer.merged!(), r({ text: answer, keep: false })));
      }),
    });
    const ended = w.type(THREE);
    await vi.waitFor(() => expect(writing).toBe(true), COPIED);
    w.stop("stopped");
    await ended;
    expect(w.said).toEqual([RUNS3, W48(1, "stopped, but its changes had already been merged. /tasks t1 shows them."), STOP]);
  });

  it("stops the round at /loop stop, and at a stop of its task, and ends", async () => {
    for (const how of ["loop", "tool"]) {
      let merging = false;
      const { w } = real({
        merge: (_copy, answer, writer) => new Promise((r) => {
          merging = true;
          writer.signal!.addEventListener("abort", () => r({ text: answer, keep: false }));
        }),
      });
      const ended = w.type(THREE);
      await vi.waitFor(() => expect(merging).toBe(true), COPIED);
      if (how === "loop") w.stop("stopped");
      else w.tasks.stop("t1", "tool");
      await ended;
      expect([w.said, w.tasks.all.length]).toEqual([[RUNS3, W48(1, "stopped."), STOP], 1]);
    }
  });
});
