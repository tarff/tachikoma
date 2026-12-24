import { describe, expect, it, vi } from "vitest";
import {
  Budget, BudgetRefusal, chargeUnits, keyEndUnits, rateUnits, UNITS_PER_DOLLAR, unpricedUnderCostAlone, usageUnits,
  type BudgetUsed, type Reason,
} from "../../src/core/budget.js";
import { PRICES, PRICES_BY_PROMPT, type Rates } from "../../src/providers/pricing.js";

// Release 12a plan, step 5: the controller's requests, dollars, unknown path, changes and hard stop; step 6: time,
// working or wall-clock, and its timer. Step 5's tests that use a time limit count wall-clock time with timers that never
// fire, so time is read only when something asks, as they were written (step 6 changed only how they set up time).
// Every limit, count, duration and charge below is a test fixture (the plan's A17), not a product setting.

// Timers that never fire.
const NO_TIMER = { setTimer: () => 0, clearTimer: () => {} };

// Node's longest timer: a delay above 2,147,483,647 ms is not honoured (Node's timers documentation).
const LONGEST = 2_147_483_647;

// A fake clock and timers. As Node does, a delay above LONGEST, below 1 or not a number is taken as 1 ms.
function fakeTime() {
  let now = 0;
  let next = 0;
  let fired = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const delays: number[] = [];
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => {
      delays.push(ms);
      timers.set(++next, { at: now + (ms >= 1 && ms <= LONGEST ? ms : 1), fn });
      return next;
    },
    clearTimer: (id: unknown) => void timers.delete(id as number),
    // Moves the clock on by ms, firing each timer that falls due on the way at its own moment.
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        let due: [number, { at: number; fn: () => void }] | undefined;
        for (const e of timers) if (e[1].at <= end && (!due || e[1].at < due[1].at)) due = e;
        if (!due) break;
        if (++fired > 1000) throw new Error("a timer keeps firing");
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    },
    pending: () => timers.size,
    delays,
  };
}

// The clock and timer options for a controller driven by `t`.
function clock(t: ReturnType<typeof fakeTime>) {
  return { now: t.now, setTimer: t.setTimer, clearTimer: t.clearTimer };
}

// How much of the next second the controller counts as time used.
function counted(t: ReturnType<typeof fakeTime>, b: Budget): number {
  const before = b.snapshot().time.used;
  t.advance(1000);
  return b.snapshot().time.used - before;
}

// What a refused call threw, or undefined when it went ahead.
function refusal(f: () => void): BudgetRefusal | undefined {
  try {
    f();
  } catch (e) {
    if (e instanceof BudgetRefusal) return e;
    throw e;
  }
  return undefined;
}

// A controller with its hit reports and faults recorded.
function watched(o: ConstructorParameters<typeof Budget>[0] = {}) {
  const b = new Budget(o);
  const hits: Reason[] = [];
  const faults: unknown[] = [];
  b.onHit((r) => hits.push(r));
  b.onFault((e) => faults.push(e));
  return { b, hits, faults };
}

const D = UNITS_PER_DOLLAR;

describe("Budget: requests", () => {
  it("grants exactly N of many requests asked for in the same tick", () => {
    const { b } = watched({ limits: { requests: 3 } });
    const outcomes = Array.from({ length: 10 }, () => refusal(() => b.takeRequest()));
    expect(outcomes.filter((o) => o === undefined)).toHaveLength(3);
    for (const o of outcomes.slice(3)) expect(o).toMatchObject({ reason: "requests", refused: "request", optional: false });
    expect(b.snapshot().requests).toEqual({ used: 3, max: 3 });
  });

  it("still admits tool calls, commands and hooks after the last request, and refuses a subagent", () => {
    const { b } = watched({ limits: { requests: 1 } });
    b.takeRequest();
    expect(refusal(() => b.admit("tool"))).toBeUndefined();
    expect(refusal(() => b.admit("command"))).toBeUndefined();
    expect(refusal(() => b.admit("hook"))).toBeUndefined();
    expect(refusal(() => b.admit("subagent"))).toMatchObject({ reason: "requests", refused: "subagent" });
    expect(b.signal.aborted).toBe(false);
  });

  it("does not report an optional request's refusal as a hit, and reports the next one that is not optional", () => {
    const { b, hits } = watched({ limits: { requests: 1 } });
    b.takeRequest();
    expect(refusal(() => b.takeRequest({ optional: true }))).toMatchObject({ reason: "requests", optional: true });
    expect(hits).toEqual([]);
    expect(refusal(() => b.takeRequest())).toMatchObject({ reason: "requests", optional: false });
    expect(hits).toEqual(["requests"]);
  });

  // Release 12a plan, step 18 (answers.md item 39): the quiet ask hooks use where the limit's line must not be said.
  it("refuses a quiet ask as admit does, reporting no hit, and still carries out a stop that is due", () => {
    let now = 0;
    const { b, hits } = watched({ limits: { requests: 1, cost: D }, counts: "wall", now: () => now, ...NO_TIMER });
    let stopped = 0;
    b.addStopper(() => stopped++);
    b.takeRequest();
    expect(refusal(() => b.admit("hook", { optional: true }))).toBeUndefined(); // only the requests are out
    b.set("requests", undefined);
    b.set("time", 1000);
    now = 1000; // the time has run out, and nothing has asked yet
    expect(refusal(() => b.admit("hook", { optional: true }))).toMatchObject({ reason: "time", refused: "hook", optional: true });
    expect([stopped, b.signal.aborted, hits]).toEqual([1, true, []]);
    expect(refusal(() => b.admit("hook"))).toMatchObject({ reason: "time", optional: false });
    expect(hits).toEqual(["time"]);
  });

  it("refuses a quiet ask on the unknown path without reporting it, and the next ordinary ask reports it", () => {
    const { b, hits } = watched({ limits: { cost: D } });
    b.settle("unknown");
    expect(refusal(() => b.admit("hook", { optional: true }))).toMatchObject({ reason: "unknown", optional: true });
    expect(hits).toEqual([]);
    expect(refusal(() => b.admit("hook"))).toMatchObject({ reason: "unknown", optional: false });
    expect(hits).toEqual(["unknown"]);
  });

  it("reports a limit's hit once until that limit is changed", () => {
    const { b, hits } = watched({ limits: { requests: 1 } });
    b.takeRequest();
    refusal(() => b.takeRequest());
    refusal(() => b.admit("subagent"));
    refusal(() => b.takeRequest());
    expect(hits).toEqual(["requests"]);
    b.set("requests", 2);
    b.takeRequest();
    refusal(() => b.takeRequest());
    expect(hits).toEqual(["requests", "requests"]);
  });

  it("reports a refusal of something the user asked for every time, and the first one only once", () => {
    const { b, hits } = watched({ limits: { requests: 1 } });
    b.takeRequest();
    const first = refusal(() => b.takeRequest())!;
    b.userRefused(first); // the same refusal already reported the hit
    expect(hits).toEqual(["requests"]);
    b.userRefused(refusal(() => b.takeRequest())!);
    b.userRefused(refusal(() => b.takeRequest())!);
    b.userRefused("requests");
    expect(hits).toEqual(["requests", "requests", "requests", "requests"]);
  });

  it("answers whether a new turn would be refused without reporting, naming or stopping anything", () => {
    let now = 0;
    const { b, hits } = watched({ limits: { requests: 1, time: 1000 }, counts: "wall", now: () => now, ...NO_TIMER });
    let stopped = 0;
    b.addStopper(() => stopped++);
    expect(b.turnRefusal()).toBeUndefined();
    b.takeRequest();
    expect(b.turnRefusal()).toBe("requests");
    now = 1000; // the time has run out too, but nothing has asked to start
    expect(b.turnRefusal()).toBe("time");
    expect(hits).toEqual([]);
    expect(stopped).toBe(0);
    expect(b.signal.aborted).toBe(false);
    expect(b.snapshot().requests.used).toBe(1);
  });
});

describe("Budget: the dollar unit", () => {
  // The plan's working: d is the most decimal places any listed rate is written with, and the unit is one dollar
  // over a million (the list is per million tokens) over ten to the power d. Haiku 5.5's 0.125 and 0.625 have three
  // places, so today the unit is a billionth of a dollar. A rate added with more places changes this figure, so it
  // is noticed here.
  it("is a billionth of a dollar for today's list", () => {
    expect(UNITS_PER_DOLLAR).toBe(1_000_000_000);
  });

  it("divides every rate in the price list into a whole number of units per token", () => {
    const cards: Rates[] = [...Object.values(PRICES), ...Object.values(PRICES_BY_PROMPT).flatMap((p) => [p.low, p.high])];
    expect(cards.length).toBeGreaterThanOrEqual(6);
    for (const r of cards) {
      for (const rate of [r.input, r.output, r.cacheRead, r.cacheWrite]) {
        const u = rateUnits(rate);
        expect(u, `rate ${rate}`).toBeDefined();
        expect(Number.isSafeInteger(u), `rate ${rate}`).toBe(true);
        expect(u! / (D / 1_000_000)).toBeCloseTo(rate, 12);
      }
    }
  });

  it("prices a usage at list rates exactly, in units", () => {
    // Haiku 5.5's lower card: 0.10, 0.50, 0.01 and 0.125 dollars a million tokens are 100, 500, 10 and 125 units a token.
    const low = PRICES_BY_PROMPT["anthropic:claude-haiku-5-5"]!.low;
    expect(usageUnits(low, { input: 3, output: 7, cacheRead: 11, cacheWrite: 13 })).toBe(3 * 100 + 7 * 500 + 11 * 10 + 13 * 125);
  });
});

describe("Budget: dollars", () => {
  it("runs out exactly when charges add up to the limit, though their sum as fractions drifts above it", () => {
    // 0.1 + 0.2 is 0.30000000000000004 as ordinary fractions.
    const { b } = watched({ limits: { cost: 0.3 * D } });
    b.settle({ usd: 0.1 });
    expect(b.signal.aborted).toBe(false);
    b.settle({ usd: 0.2 });
    expect(b.snapshot().cost).toEqual({ used: 0.3 * D, max: 0.3 * D });
    expect(b.signal.aborted).toBe(true);
    expect(refusal(() => b.admit("tool"))).toMatchObject({ reason: "cost" });
  });

  it("runs out exactly when charges add up to the limit, though their sum as fractions drifts below it", () => {
    // 0.7 + 0.1 + 0.1 + 0.1 is 0.9999999999999999 as ordinary fractions.
    const { b } = watched({ limits: { cost: D } });
    for (const usd of [0.7, 0.1, 0.1]) b.settle({ usd });
    expect(b.signal.aborted).toBe(false);
    b.settle({ usd: 0.1 });
    expect(b.signal.aborted).toBe(true);
  });

  it("has not run out at a limit one unit above the same sum", () => {
    const { b } = watched({ limits: { cost: D + 1 } });
    for (const usd of [0.7, 0.1, 0.1, 0.1]) b.settle({ usd });
    expect(b.signal.aborted).toBe(false);
    expect(refusal(() => b.takeRequest())).toBeUndefined();
    b.settle({ units: 1 });
    expect(b.signal.aborted).toBe(true);
  });

  it("rounds a reported cost finer than the unit up to it", () => {
    const { b } = watched();
    b.settle({ usd: 1e-9 });
    expect(b.snapshot().cost.used).toBe(1);
    b.settle({ usd: 1.5e-9 });
    expect(b.snapshot().cost.used).toBe(3);
    b.settle({ usd: 1e-12 });
    expect(b.snapshot().cost.used).toBe(4);
    b.settle({ usd: 0 });
    expect(b.snapshot().cost.used).toBe(4);
    expect(b.snapshot().unknown).toBe(0);
  });

  it("counts a charge that is not a finite number of zero or more as one unknown, adding no dollars", () => {
    const { b } = watched();
    for (const usd of [Number.NaN, -0.01, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "0.01", null, undefined]) b.settle({ usd });
    for (const units of [-1, 0.5, Number.NaN]) b.settle({ units });
    b.settle("unknown");
    expect(b.snapshot().cost.used).toBe(0);
    expect(b.snapshot().unknown).toBe(11);
  });
});

describe("Budget: the hard stop", () => {
  it("records the state, runs every stopper though one throws, aborts the signal, then reports", () => {
    const { b, hits, faults } = watched({ limits: { cost: D } });
    const order: string[] = [];
    const boom = new Error("stopper broke");
    b.addStopper(() => {
      order.push(`first: tool refused ${refusal(() => b.admit("tool")) !== undefined}, aborted ${b.signal.aborted}`);
      throw boom;
    });
    b.addStopper(() => order.push(`second: aborted ${b.signal.aborted}`));
    b.onHit(() => order.push(`reporter: aborted ${b.signal.aborted}`));
    b.settle({ usd: 1 });
    expect(order).toEqual(["first: tool refused true, aborted false", "second: aborted false", "reporter: aborted true"]);
    expect(faults).toEqual([boom]);
    expect(hits).toEqual(["cost"]);
    expect(b.signal.aborted).toBe(true);
    for (const what of ["tool", "subagent", "command", "hook"] as const) expect(refusal(() => b.admit(what))).toMatchObject({ reason: "cost", refused: what });
    expect(refusal(() => b.takeRequest())).toMatchObject({ reason: "cost" });
  });

  it("hands a stopper's rejected promise to the fault reporter", async () => {
    const { b, faults } = watched({ limits: { cost: D } });
    const boom = new Error("later");
    b.addStopper(() => Promise.reject(boom));
    b.settle({ usd: 1 });
    await Promise.resolve();
    expect(faults).toEqual([boom]);
  });

  it("is not undone by a reporter or a change listener that throws", () => {
    const { b, faults } = watched({ limits: { cost: D } });
    let stopped = 0;
    b.addStopper(() => stopped++);
    const boom = new Error("reporter broke");
    b.onHit(() => {
      throw boom;
    });
    const later = new Error("listener broke");
    b.onChange(() => {
      throw later;
    });
    b.settle({ usd: 1 });
    expect(stopped).toBe(1);
    expect(b.signal.aborted).toBe(true);
    expect(faults).toContain(boom);
    expect(faults).toContain(later);
    expect(refusal(() => b.admit("hook"))).toMatchObject({ reason: "cost" });
  });

  it("runs the stoppers once, though work they stop settles more charges", () => {
    const { b, hits } = watched({ limits: { cost: D } });
    let stopped = 0;
    b.addStopper(() => {
      stopped++;
      b.settle({ usd: 0.5 }); // a request cut off by the stop that still reported its usage
    });
    b.settle({ usd: 1 });
    expect(stopped).toBe(1);
    expect(hits).toEqual(["cost"]);
    expect(b.snapshot().cost.used).toBe(1.5 * D);
  });

  it("stays in force when one of two hard limits run out is raised, naming the other, with no fresh signal", () => {
    let now = 0;
    const { b } = watched({ limits: { cost: D, time: 1000 }, counts: "wall", now: () => now, ...NO_TIMER });
    b.settle({ usd: 1 });
    const stopped = b.signal;
    expect(stopped.aborted).toBe(true);
    now = 1000;
    expect(refusal(() => b.admit("tool"))).toMatchObject({ reason: "cost" });
    b.set("cost", 2 * D);
    expect(b.signal).toBe(stopped);
    expect(refusal(() => b.admit("tool"))).toMatchObject({ reason: "time" });
    expect(b.snapshot().blocked).toBe("time");
    b.set("time", 2000);
    expect(b.signal).not.toBe(stopped);
    expect(b.signal.aborted).toBe(false);
    expect(refusal(() => b.admit("tool"))).toBeUndefined();
    expect(refusal(() => b.takeRequest())).toBeUndefined();
    expect(b.snapshot().blocked).toBeUndefined();
  });

  it("keeps naming money when the stop's aborted requests settle unknown, then names the unknown path once money is raised", () => {
    const { b } = watched({ limits: { cost: D } });
    b.addStopper(() => {
      b.settle("unknown"); // two requests the stop cut off, their charges not reported
      b.settle("unknown");
    });
    b.settle({ usd: 1 });
    expect(b.snapshot()).toMatchObject({ unknown: 2, blocked: "cost" });
    expect(refusal(() => b.takeRequest())).toMatchObject({ reason: "cost" });
    const stopped = b.signal;
    b.set("cost", 2 * D);
    expect(b.signal).not.toBe(stopped); // no hard stop in force any more
    expect(b.signal.aborted).toBe(false);
    expect(b.snapshot().blocked).toBe("unknown");
    expect(refusal(() => b.takeRequest())).toMatchObject({ reason: "unknown" });
  });

  it("lets the clock's error out of an ask, granting nothing", () => {
    let broken = false;
    const boom = new Error("clock broke");
    const { b } = watched({
      limits: { requests: 5, time: 1000 },
      counts: "wall",
      now: () => {
        if (broken) throw boom;
        return 0;
      },
      ...NO_TIMER,
    });
    broken = true;
    expect(() => b.takeRequest()).toThrow(boom);
    expect(() => b.admit("tool")).toThrow(boom);
    broken = false;
    expect(b.snapshot().requests.used).toBe(0);
  });

  // Step 5 review, finding 1: a money stop must not depend on the clock.
  it("stops everything when money runs out though the clock throws, then lets the clock's error out", () => {
    let broken = false;
    const boom = new Error("clock broke");
    const { b, hits } = watched({
      limits: { time: 60_000, cost: D },
      counts: "wall",
      now: () => {
        if (broken) throw boom;
        return 0;
      },
      ...NO_TIMER,
    });
    let stopped = 0;
    b.addStopper(() => stopped++);
    broken = true;
    expect(() => b.settle({ usd: 1.5 })).toThrow(boom);
    expect([stopped, b.signal.aborted, hits]).toEqual([1, true, ["cost"]]);
    broken = false;
    expect(b.snapshot().cost.used).toBe(1.5 * D);
  });

  it("does not lift a time stop while the clock throws", () => {
    let now = 0;
    let broken = false;
    const boom = new Error("clock broke");
    const { b } = watched({
      limits: { time: 1000 },
      counts: "wall",
      now: () => {
        if (broken) throw boom;
        return now;
      },
      ...NO_TIMER,
    });
    now = 1000;
    expect(refusal(() => b.admit("tool"))).toMatchObject({ reason: "time" });
    const stopped = b.signal;
    broken = true;
    expect(() => b.set("requests", 5)).toThrow(boom);
    expect(b.signal).toBe(stopped);
    expect(b.signal.aborted).toBe(true);
  });

  // Step 5 review, finding 3: each hard limit that runs out is reported once, and the stop runs once.
  it("reports money running out after time already stopped everything, without stopping again", () => {
    let now = 0;
    const { b, hits } = watched({ limits: { time: 1000, cost: D }, counts: "wall", now: () => now, ...NO_TIMER });
    let stopped = 0;
    b.addStopper(() => stopped++);
    now = 1000;
    refusal(() => b.admit("tool"));
    expect(hits).toEqual(["time"]);
    b.settle({ usd: 1 });
    b.settle({ usd: 1 });
    expect(hits).toEqual(["time", "cost"]);
    expect(stopped).toBe(1);
  });

  it("reports both hard limits when they run out at once, stopping once", () => {
    let now = 0;
    const { b, hits } = watched({ limits: { time: 1000, cost: D }, counts: "wall", now: () => now, ...NO_TIMER });
    let stopped = 0;
    b.addStopper(() => stopped++);
    now = 1000;
    b.settle({ usd: 1 });
    expect(hits).toEqual(["time", "cost"]);
    expect(stopped).toBe(1);
  });

  // Step 5 review, finding 5: any thenable a stopper returns, not only a native promise.
  it("hands a stopper's rejected thenable to the fault reporter", async () => {
    const { b, faults } = watched({ limits: { cost: D } });
    const boom = new Error("thenable broke");
    b.addStopper(() => ({ then: (_ok: unknown, fail: (e: unknown) => void) => fail(boom) }));
    b.settle({ usd: 1 });
    await new Promise((r) => setImmediate(r));
    expect(faults).toEqual([boom]);
  });

  // Step 5 review, finding 4: a clock fault does not break the display.
  it("gives a snapshot though the clock throws, with the last time it read", () => {
    for (const limits of [{}, { time: 60_000 }]) {
      let now = 0;
      let broken = false;
      const b = new Budget({
        limits,
        counts: "wall",
        now: () => {
          if (broken) throw new Error("clock broke");
          return now;
        },
        ...NO_TIMER,
      });
      now = 5000;
      expect(b.snapshot().time.used).toBe(5000);
      broken = true;
      expect(b.snapshot().time, JSON.stringify(limits)).toMatchObject({ used: 5000 });
    }
  });
});

describe("Budget: changes", () => {
  // Step 5 review, finding 2: a limit must be a safe whole number above 0 (the plan's A12), as the parsers require.
  it("refuses a limit that is not a safe whole number above 0, changing nothing", () => {
    const { b } = watched({ limits: { cost: 2 * D } });
    b.settle("unknown");
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 1.5, 2 ** 53]) {
      expect(() => b.set("requests", bad), String(bad)).toThrow(RangeError);
      expect(() => b.set("cost", bad), String(bad)).toThrow(RangeError);
      expect(() => b.set("time", bad), String(bad)).toThrow(RangeError);
    }
    expect(b.snapshot()).toMatchObject({ requests: { max: undefined }, cost: { max: 2 * D }, time: { max: undefined }, blocked: "unknown" });
    expect(() => new Budget({ limits: { requests: Number.NaN } })).toThrow(RangeError);
    expect(() => new Budget({ limits: { cost: 0 } })).toThrow(RangeError);
  });

  it("sets, changes and removes each limit at any time", () => {
    const { b } = watched();
    expect(b.snapshot()).toMatchObject({ time: { max: undefined }, requests: { max: undefined }, cost: { max: undefined } });
    b.set("requests", 10);
    b.set("cost", 2 * D);
    b.set("time", 60_000);
    expect(b.snapshot()).toMatchObject({ time: { max: 60_000 }, requests: { max: 10 }, cost: { max: 2 * D } });
    b.set("requests", 20);
    b.set("cost", 3 * D);
    b.set("time", 90_000);
    expect(b.snapshot()).toMatchObject({ time: { max: 90_000 }, requests: { max: 20 }, cost: { max: 3 * D } });
    b.set("requests", undefined);
    b.set("cost", undefined);
    b.set("time", undefined);
    expect(b.snapshot()).toMatchObject({ time: { max: undefined }, requests: { max: undefined }, cost: { max: undefined } });
  });

  it("reaches a request limit lowered below what is used at once, and reports it", () => {
    const { b, hits } = watched({ limits: { requests: 10 } });
    b.takeRequest();
    b.takeRequest();
    b.set("requests", 1);
    expect(hits).toEqual(["requests"]);
    expect(b.signal.aborted).toBe(false);
    expect(refusal(() => b.takeRequest())).toMatchObject({ reason: "requests" });
    expect(hits).toEqual(["requests"]);
  });

  it("stops everything at once when a cost limit is lowered below what is used", () => {
    const { b, hits } = watched({ limits: { cost: 2 * D } });
    let stopped = 0;
    b.addStopper(() => stopped++);
    b.settle({ usd: 1 });
    b.set("cost", D / 2);
    expect([stopped, b.signal.aborted, hits]).toEqual([1, true, ["cost"]]);
  });

  it("stops everything at once when a time limit is lowered below what is used", () => {
    let now = 0;
    const { b, hits } = watched({ limits: { time: 10_000 }, counts: "wall", now: () => now, ...NO_TIMER });
    let stopped = 0;
    b.addStopper(() => stopped++);
    now = 5000;
    b.set("time", 4000);
    expect([stopped, b.signal.aborted, hits]).toEqual([1, true, ["time"]]);
  });

  it("tells the change listener of each take, settle and change", () => {
    const { b } = watched({ limits: { requests: 5 } });
    let told = 0;
    b.onChange(() => told++);
    b.takeRequest();
    expect(told).toBe(1);
    b.settle({ usd: 0.01 });
    expect(told).toBe(2);
    b.set("requests", 6);
    expect(told).toBe(3);
    const off = b.onChange(() => told++);
    off();
    b.admit("tool"); // admitting changes nothing to show
    expect(told).toBe(3);
  });
});

describe("Budget: the unknown path", () => {
  it("in a dollar-only run refuses new requests and work without aborting, and admits again once a request limit is added", () => {
    const { b, hits } = watched({ limits: { cost: 2 * D } });
    let stopped = 0;
    b.addStopper(() => stopped++);
    b.settle({ usd: 0.42 });
    b.settle("unknown");
    expect(b.signal.aborted).toBe(false);
    expect(stopped).toBe(0);
    expect(hits).toEqual([]); // an unknown charge with nothing refused is not a hit
    for (const what of ["tool", "subagent", "command", "hook"] as const) expect(refusal(() => b.admit(what))).toMatchObject({ reason: "unknown" });
    expect(refusal(() => b.takeRequest())).toMatchObject({ reason: "unknown" });
    expect(b.turnRefusal()).toBe("unknown");
    expect(hits).toEqual(["unknown"]);
    expect(b.signal.aborted).toBe(false);
    b.set("requests", 50);
    expect(refusal(() => b.takeRequest())).toBeUndefined();
    expect(refusal(() => b.admit("tool"))).toBeUndefined();
    expect(b.snapshot()).toMatchObject({ unknown: 1, blocked: undefined });
  });

  it("in a dollar-only run admits again once a time limit is added", () => {
    const { b } = watched({ limits: { cost: 2 * D }, now: () => 0 });
    b.settle("unknown");
    expect(refusal(() => b.admit("command"))).toMatchObject({ reason: "unknown" });
    b.set("time", 60_000);
    expect(refusal(() => b.admit("command"))).toBeUndefined();
  });

  it("goes on in a run with another limit already set", () => {
    for (const other of [{ requests: 50 }, { time: 60_000 }]) {
      const { b } = watched({ limits: { cost: 2 * D, ...other }, now: () => 0 });
      b.settle("unknown");
      expect(refusal(() => b.takeRequest())).toBeUndefined();
      expect(refusal(() => b.admit("subagent"))).toBeUndefined();
      expect(b.snapshot().blocked).toBeUndefined();
    }
  });

  it("does not block a run with no dollar limit", () => {
    const { b } = watched();
    b.settle("unknown");
    expect(refusal(() => b.takeRequest())).toBeUndefined();
  });
});

describe("Budget: the dollar-limit check", () => {
  const priced = "anthropic:claude-opus-5-5";
  const unpriced = "openai:gpt-5";
  const local = "ollama:llama3";

  it("names the first model with no price only when a dollar limit would stand alone", () => {
    const combos: { limits: Partial<Record<"time" | "requests" | "cost", number>>; named: boolean }[] = [
      { limits: {}, named: false },
      { limits: { time: 60_000 }, named: false },
      { limits: { requests: 5 }, named: false },
      { limits: { time: 60_000, requests: 5 }, named: false },
      { limits: { cost: D }, named: true },
      { limits: { cost: D, time: 60_000 }, named: false },
      { limits: { cost: D, requests: 5 }, named: false },
      { limits: { cost: D, time: 60_000, requests: 5 }, named: false },
    ];
    for (const { limits, named } of combos) {
      const b = new Budget({ limits, now: () => 0 });
      expect(b.unpriced([priced, unpriced, "chatgpt:gpt-5"]), JSON.stringify(limits)).toBe(named ? unpriced : undefined);
      expect(b.unpriced([priced, local]), JSON.stringify(limits)).toBeUndefined();
    }
  });

  it("is asked with the change about to be made", () => {
    const b = new Budget({ limits: { time: 60_000 }, now: () => 0 });
    expect(b.unpriced([unpriced], { kind: "cost", value: D })).toBeUndefined();
    b.set("cost", D);
    expect(b.unpriced([unpriced], { kind: "time", value: undefined })).toBe(unpriced);
    expect(b.unpriced([unpriced], { kind: "requests", value: 5 })).toBeUndefined();
    expect(b.unpriced([unpriced], { kind: "cost", value: undefined })).toBeUndefined();

    const alone = new Budget();
    expect(alone.unpriced([priced, unpriced], { kind: "cost", value: D })).toBe(unpriced);
  });

  // Asked without a controller, for a timer loop (release 13a plan, part 2a, piece 13; its C7).
  it("names a model with no price under a cost limit with neither time nor requests beside it, a rounds limit or not", () => {
    expect(unpricedUnderCostAlone({ cost: D }, [priced, unpriced])).toBe(unpriced);
    expect(unpricedUnderCostAlone({ cost: D, rounds: 3 }, [priced, unpriced])).toBe(unpriced);
    expect(unpricedUnderCostAlone({ cost: D, time: null, requests: null, rounds: null }, [unpriced])).toBe(unpriced);
    expect(unpricedUnderCostAlone({ cost: D, time: 60_000 }, [unpriced])).toBeUndefined();
    expect(unpricedUnderCostAlone({ cost: D, requests: 5 }, [unpriced])).toBeUndefined();
    expect(unpricedUnderCostAlone({ cost: null, rounds: 3 }, [unpriced])).toBeUndefined();
    expect(unpricedUnderCostAlone({}, [unpriced])).toBeUndefined();
  });

  it("names the first of several, and does not look at a model that is empty or not chosen", () => {
    expect(unpricedUnderCostAlone({ cost: D }, [priced, "", undefined, null, "openai:x", unpriced])).toBe("openai:x");
    expect(unpricedUnderCostAlone({ cost: D }, [priced, undefined, "", local])).toBeUndefined();
  });
});

// Release 12a plan, step 6, and its A14: what counts as working.
describe("Budget: time", () => {
  it("counts wall-clock time from when it is made, and working time only while something works, over the same events", () => {
    const script = (counts: "working" | "wall") => {
      const t = fakeTime();
      const b = new Budget({ counts, ...clock(t) });
      const seen: number[] = [];
      t.advance(1000); // nothing working yet
      seen.push(b.snapshot().time.used);
      const endTurn = b.turn();
      t.advance(2000);
      seen.push(b.snapshot().time.used);
      endTurn();
      t.advance(3000); // between turns
      seen.push(b.snapshot().time.used);
      const endCommand = b.work();
      t.advance(500);
      endCommand();
      seen.push(b.snapshot().time.used);
      return seen;
    };
    expect(script("wall")).toEqual([1000, 3000, 6000, 6500]);
    expect(script("working")).toEqual([0, 2000, 2000, 2500]);
    expect(new Budget().counts).toBe("working");
  });

  it("runs while a background command runs, though the lead has a question open", () => {
    const t = fakeTime();
    const b = new Budget(clock(t));
    b.turn();
    b.question();
    b.work();
    expect(counted(t, b)).toBe(1000);
  });

  it("stops while the lead's turn has only a question open for the user, and runs again once it is answered", () => {
    const t = fakeTime();
    const b = new Budget(clock(t));
    b.turn();
    expect(counted(t, b)).toBe(1000);
    const answered = b.question();
    expect(counted(t, b)).toBe(0);
    answered();
    expect(counted(t, b)).toBe(1000);
  });

  it("stops while the lead only waits for a subagent whose question is open, with nothing else working", () => {
    const t = fakeTime();
    const b = new Budget(clock(t));
    b.turn();
    b.subagent("t1");
    b.waiting();
    expect(counted(t, b)).toBe(1000); // the subagent works
    const answered = b.question("t1");
    expect(counted(t, b)).toBe(0);
    answered();
    expect(counted(t, b)).toBe(1000);
  });

  it("runs while one of two subagents the lead waits for works, the other with a question open", () => {
    const t = fakeTime();
    const b = new Budget(clock(t));
    b.turn();
    b.waiting();
    b.waiting();
    b.subagent("t1");
    b.subagent("t2");
    b.question("t1");
    expect(counted(t, b)).toBe(1000);
    b.question("t2");
    expect(counted(t, b)).toBe(0);
  });

  it("runs while a subagent has a question open and the lead runs another tool call", () => {
    // The subagent was started in the background, so nothing of the lead's is only waiting for it.
    const t = fakeTime();
    const b = new Budget(clock(t));
    b.turn();
    b.subagent("t1");
    b.question("t1");
    expect(counted(t, b)).toBe(1000);
  });

  it("does not run for a subagent waiting for a place, and runs from when it has one until it ends", () => {
    const t = fakeTime();
    const b = new Budget(clock(t));
    b.turn();
    b.waiting(); // the lead waits for a subagent that has no place yet
    expect(counted(t, b)).toBe(0);
    const ended = b.subagent("t1");
    expect(counted(t, b)).toBe(1000);
    ended();
    expect(counted(t, b)).toBe(0);
  });

  // Release 12b plan, step 25: a subagent's own form of `waiting`, a writer's wait for its own subagents. It does not
  // count itself meanwhile, so its wait counts while one of them works, and stops once every one has a question open.
  it("stops while a subagent only waits for its own subagents and every one of them has a question open, and runs " +
    "again once one is answered", () => {
    const t = fakeTime();
    const b = new Budget(clock(t));
    b.subagent("t1");
    expect(counted(t, b)).toBe(1000);
    const waited = b.waiting("t1");
    b.subagent("t2");
    b.subagent("t3");
    expect(counted(t, b)).toBe(1000); // its subagents work
    const second = b.question("t2");
    b.question("t3");
    expect(counted(t, b)).toBe(0);
    second();
    expect(counted(t, b)).toBe(1000);
    b.question("t2");
    expect(counted(t, b)).toBe(0);
    waited();
    expect(counted(t, b)).toBe(1000); // its wait over, it works again
  });

  // Answer 78: a guard, as nothing asks with a merge lock held today. A subagent waiting for a folder's merge lock does
  // not count while the subagent holding it has a question open; it counts again once that is answered, or the holder
  // lets go.
  it("stops for a subagent waiting for a merge lock while its holder has a question open, until it is answered or let go", () => {
    const t = fakeTime();
    const b = new Budget(clock(t));
    b.subagent("t1");
    b.waitsForLock("t1", "/project");
    const letGo = b.holdsLock("/project", "t2");
    expect(counted(t, b)).toBe(1000);
    const answered = b.question("t2");
    expect(counted(t, b)).toBe(0);
    answered();
    expect(counted(t, b)).toBe(1000);
    b.question("t2");
    expect(counted(t, b)).toBe(0);
    letGo();
    expect(counted(t, b)).toBe(1000);
    b.holdsLock("/elsewhere", "t2"); // another folder's lock holds nothing up
    expect(counted(t, b)).toBe(1000);
  });

  it("keeps the lead's turn counting while a subagent waits for its own subagents", () => {
    const t = fakeTime();
    const b = new Budget(clock(t));
    b.turn();
    b.subagent("t1");
    b.question("t1"); // nothing of the subagent's counts
    b.waiting("t1");
    expect(counted(t, b)).toBe(1000); // the lead's turn does
  });

  it("runs while a request's attempt is out, not between its settling and the retry's sending, and again while the retry is out", () => {
    const t = fakeTime();
    const b = new Budget(clock(t)); // a request outside a turn
    const first = b.work();
    expect(counted(t, b)).toBe(1000);
    first();
    expect(counted(t, b)).toBe(0);
    const retry = b.work();
    expect(counted(t, b)).toBe(1000);
    retry();
    expect(counted(t, b)).toBe(0);
  });

  it("counts overlapping work once, and ends each piece once however often it is told", () => {
    const t = fakeTime();
    const b = new Budget(clock(t));
    const turn = b.turn();
    const command = b.work();
    const subagent = b.subagent("t1");
    const hook = b.work();
    t.advance(1000);
    expect(b.snapshot().time.used).toBe(1000);
    turn();
    command();
    command();
    subagent();
    expect(counted(t, b)).toBe(1000); // the hook's command still runs
    hook();
    expect(counted(t, b)).toBe(0);
    expect(b.snapshot().time.used).toBe(2000);
  });

  it("arms its timer only while the working-time clock runs", () => {
    const t = fakeTime();
    const b = new Budget({ limits: { time: 1000 }, ...clock(t) });
    expect(t.pending()).toBe(0);
    const endTurn = b.turn();
    expect(t.pending()).toBe(1);
    t.advance(400);
    endTurn();
    expect(t.pending()).toBe(0);
    t.advance(5000);
    expect(b.signal.aborted).toBe(false);
    b.turn();
    t.advance(599);
    expect(b.signal.aborted).toBe(false);
    t.advance(1);
    expect(b.signal.aborted).toBe(true);
  });

  // The name stays the first limit that stopped or refused work (A9; answers.md item 27): the requests here, though
  // time's stop still runs and its hit is still reported.
  it("aborts the signal when time runs out while the last allowed request runs, still naming the requests", () => {
    const t = fakeTime();
    const { b, hits } = watched({ limits: { time: 5000, requests: 1 }, ...clock(t) });
    let stopped = 0;
    b.addStopper(() => stopped++);
    b.takeRequest();
    b.work(); // its attempt is out
    expect(refusal(() => b.takeRequest())).toMatchObject({ reason: "requests" });
    t.advance(4999);
    expect(b.signal.aborted).toBe(false);
    t.advance(1);
    expect([stopped, b.signal.aborted, hits]).toEqual([1, true, ["requests", "time"]]);
    expect(refusal(() => b.admit("tool"))).toMatchObject({ reason: "time" }); // the requests do not block a tool call
    expect(refusal(() => b.takeRequest())).toMatchObject({ reason: "requests" });
    expect(b.snapshot().blocked).toBe("requests");
    expect(b.turnRefusal()).toBe("requests");
  });

  it("runs again once a run-out limit is raised, and stops again when the new one runs out", () => {
    const t = fakeTime();
    const { b, hits } = watched({ limits: { time: 1000 }, ...clock(t) });
    b.turn();
    t.advance(1000);
    const stopped = b.signal;
    expect(stopped.aborted).toBe(true);
    b.set("time", 3000);
    expect(b.signal).not.toBe(stopped);
    expect(b.signal.aborted).toBe(false);
    expect(refusal(() => b.admit("tool"))).toBeUndefined();
    t.advance(1999);
    expect(b.signal.aborted).toBe(false);
    t.advance(1);
    expect(b.signal.aborted).toBe(true);
    expect(hits).toEqual(["time", "time"]);
  });

  it("reaches a limit longer than Node's longest timer at its moment, not at the first re-arm", () => {
    const t = fakeTime();
    const b = new Budget({ counts: "wall", limits: { time: LONGEST + 5000 }, ...clock(t) });
    t.advance(LONGEST);
    expect(b.signal.aborted).toBe(false);
    expect(t.pending()).toBe(1);
    t.advance(4999);
    expect(b.signal.aborted).toBe(false);
    t.advance(1);
    expect(b.signal.aborted).toBe(true);
    expect(t.delays.length).toBeGreaterThan(1);
    for (const d of t.delays) expect(d).toBeLessThanOrEqual(LONGEST);
  });

  it("hands out a timer that does not hold the process open", () => {
    const set = vi.spyOn(globalThis, "setTimeout");
    const clear = vi.spyOn(globalThis, "clearTimeout");
    try {
      const b = new Budget({ counts: "wall", limits: { time: 3_600_000 } });
      const i = set.mock.calls.findIndex((c) => typeof c[1] === "number" && c[1] > 3_500_000);
      expect(i).toBeGreaterThanOrEqual(0);
      const timer = set.mock.results[i]!.value as NodeJS.Timeout;
      expect(timer.hasRef()).toBe(false);
      b.set("time", undefined);
      expect(clear).toHaveBeenCalledWith(timer);
    } finally {
      set.mockRestore();
      clear.mockRestore();
    }
  });

  it("tells the change listener when a wall-clock limit runs out with nothing running, and reports it only once something is refused", () => {
    // The plan's A9: such a limit says nothing until something is refused; the status line turns at once.
    const t = fakeTime();
    const { b, hits } = watched({ counts: "wall", limits: { time: 1000 }, ...clock(t) });
    let told = 0;
    b.onChange(() => told++);
    let stopped = 0;
    b.addStopper(() => stopped++);
    t.advance(1000);
    expect(told).toBeGreaterThan(0);
    expect([stopped, b.signal.aborted, b.snapshot().blocked]).toEqual([1, true, "time"]);
    expect(hits).toEqual([]);
    expect(refusal(() => b.takeRequest({ optional: true }))).toMatchObject({ reason: "time" });
    expect(hits).toEqual([]);
    const r = refusal(() => b.admit("tool"))!;
    expect(r).toMatchObject({ reason: "time" });
    b.userRefused(r); // the same refusal already reported it
    expect(hits).toEqual(["time"]);
  });

  // Step 22 (answers.md item 50): the window ticks once a second only while the clock runs, so the controller says
  // when the working-time clock starts or stops, and whether it runs; wall-clock time always runs.
  it("tells the change listener when the working-time clock starts or stops, and says whether it runs", () => {
    const t = fakeTime();
    const b = new Budget(clock(t));
    let told = 0;
    b.onChange(() => told++);
    expect(b.clockRunning).toBe(false);
    const endTurn = b.turn();
    expect([told, b.clockRunning]).toEqual([1, true]);
    const endCommand = b.work(); // already running: nothing to tell
    expect([told, b.clockRunning]).toEqual([1, true]);
    endTurn();
    expect([told, b.clockRunning]).toEqual([1, true]);
    endCommand();
    expect([told, b.clockRunning]).toEqual([2, false]);
    const endQuestion = b.question(); // no turn: the clock stays stopped
    endQuestion();
    expect([told, b.clockRunning]).toEqual([2, false]);
    const wall = new Budget({ counts: "wall", ...clock(t) });
    wall.onChange(() => told++);
    expect(wall.clockRunning).toBe(true);
    wall.work()();
    expect([told, wall.clockRunning]).toEqual([2, true]);
  });

  // Step 13's review (answers.md item 32): wall-clock time runs from launch (the design), so the launch hands the
  // controller its start; working time does not use it.
  it("counts wall-clock time from the launch's start when given one, and arms for what is left", () => {
    const t = fakeTime();
    t.advance(3000);
    const b = new Budget({ counts: "wall", start: 1000, limits: { time: 5000 }, ...clock(t) });
    expect(b.snapshot().time.used).toBe(2000);
    expect(t.delays).toEqual([3000]);
    t.advance(2999);
    expect(b.signal.aborted).toBe(false);
    t.advance(1);
    expect([b.signal.aborted, b.snapshot().blocked]).toEqual([true, "time"]);
    expect(new Budget({ counts: "working", start: 1000, ...clock(t) }).snapshot().time.used).toBe(0);
  });

  it("stops at once when a wall-clock limit has already run out since the launch's start", () => {
    const t = fakeTime();
    t.advance(5000);
    const { b, hits } = watched({ counts: "wall", start: 0, limits: { time: 1000 }, ...clock(t) });
    let stopped = 0;
    b.addStopper(() => stopped++);
    expect(b.snapshot().time.used).toBe(5000);
    t.advance(1); // the timer armed for no wait (taken as 1 ms, as Node does)
    expect([stopped, b.signal.aborted, b.snapshot().blocked]).toEqual([1, true, "time"]);
    expect(hits).toEqual([]); // nothing was running (A9)
    expect(refusal(() => b.admit("tool"))).toMatchObject({ reason: "time" });
  });

  // A timer loop's round (release 13a plan, part 2a, C2): its start is the deadline less the time it was handed.
  it("ends a round's time at the deadline whatever the clock read when it was made, and goes by a clock set forward or back", () => {
    const [deadline, left] = [10_000, 4000];
    const made = (at: number) => {
      const t = fakeTime();
      t.advance(at);
      const b = new Budget({ counts: "wall", start: deadline - left, limits: { time: left }, ...clock(t) });
      return { t, b, blocked: () => b.snapshot().blocked };
    };
    for (const at of [6000, 9000, 9999]) {
      const { t, b, blocked } = made(at);
      t.advance(deadline - 1 - at);
      expect([at, b.signal.aborted, blocked()]).toEqual([at, false, undefined]);
      t.advance(1);
      expect([at, b.signal.aborted, blocked()]).toEqual([at, true, "time"]);
    }
    const late = made(deadline + 5000);
    expect(refusal(() => late.b.takeRequest())).toMatchObject({ reason: "time" });
    let now = 7000;
    const b = new Budget({ counts: "wall", start: deadline - left, limits: { time: left }, now: () => now, ...NO_TIMER });
    now = deadline; // set forward
    expect(b.snapshot().blocked).toBe("time");
    now = 6500; // set back: it has time again (answers.md item 27)
    expect([b.snapshot().blocked, b.snapshot().time.used]).toEqual([undefined, 500]);
  });

  // Step 5's fixes-only re-check, point (a), handed to step 6 (answers.md item 26).
  it("keeps time in what blocks while a time stop is in force and the clock throws", () => {
    let now = 0;
    let broken = false;
    const b = new Budget({
      counts: "wall",
      limits: { time: 1000 },
      now: () => {
        if (broken) throw new Error("clock broke");
        return now;
      },
      ...NO_TIMER,
    });
    now = 1000;
    expect(refusal(() => b.admit("tool"))).toMatchObject({ reason: "time" });
    broken = true;
    expect(b.snapshot().blocked).toBe("time");
  });
});

// Release 12c plan, step 8: money set aside for a Claude Code task on the API key (a key task), and a task on the Claude
// plan (a plan task), which sets nothing aside. The limits and charges are the plan's own figures ($4 spent of $10),
// test fixtures (the plan's A17).
describe("Budget: Claude Code tasks", () => {
  const USD = UNITS_PER_DOLLAR;
  const HOUR = 3_600_000;
  // A controller with a time and a dollar limit (W98e needs the time limit), $4 spent, with its hits recorded.
  function spent4(more: { requests?: number; time?: number; t?: ReturnType<typeof fakeTime> } = {}) {
    const limits = { cost: 10 * USD, time: more.time ?? HOUR, ...(more.requests !== undefined && { requests: more.requests }) };
    const w = watched({ limits, counts: "wall", ...(more.t ? clock(more.t) : { now: () => 0, ...NO_TIMER }) });
    w.b.settle({ usd: 4 });
    return w;
  }
  // A start that went ahead.
  function started(b: Budget, id: string, form: "plan" | "key") {
    const s = b.startClaude(id, form);
    if ("refused" in s) throw new Error(`refused: ${s.refused}`);
    return s;
  }

  it("gives a key task's start all that is left, and refuses a second one, by the look and at its start, with the figures", () => {
    const { b } = spent4();
    expect(b.keyMoney()).toBeUndefined();
    expect(started(b, "t1", "key").cap).toBe(6 * USD);
    expect(b.snapshot()).toMatchObject({ aside: [{ id: "t1", units: 6 * USD }], keyRunning: true, uncappedRunning: false });
    const figures = { spent: 4 * USD, aside: 6 * USD, tasks: ["t1"] };
    expect(b.keyMoney()).toEqual(figures);
    // Two tasks that both passed the look: the second start is refused all the same.
    expect(b.startClaude("t2", "key")).toEqual({ refused: "money", ...figures });
    expect(b.snapshot().aside).toEqual([{ id: "t1", units: 6 * USD }]);
  });

  // Carry-forward from step 3: a cap of 0 never reaches a run, as the start refuses when nothing is left: with the
  // limit spent, by the cost limit's own refusal (the step 8 review, answers.md item 28 (a)).
  it("never gives a cap of 0: with nothing left the start is refused, and with one unit left it gives that unit", () => {
    const { b } = spent4();
    b.settle({ usd: 6 });
    expect(refusal(() => b.startClaude("t1", "key"))).toMatchObject({ reason: "cost", refused: "subagent" });
    expect(b.snapshot().aside).toEqual([]);
    const one = spent4().b;
    one.settle({ units: 6 * USD - 1 });
    expect(started(one, "t1", "key").cap).toBe(1);
    expect(one.startClaude("t2", "key")).toMatchObject({ refused: "money" });
  });

  it("admits a key task while money is set aside, and refuses it with the existing refusal once a limit is reached", () => {
    const { b } = spent4();
    started(b, "t1", "key");
    expect(refusal(() => b.admitKey())).toBeUndefined();
    b.settle({ usd: 6 });
    expect(refusal(() => b.admitKey())).toMatchObject({ reason: "cost", refused: "subagent" });

    const t = fakeTime();
    const timed = spent4({ t, time: 60_000 }).b;
    started(timed, "t1", "key");
    t.advance(60_000);
    expect(refusal(() => timed.admitKey())).toMatchObject({ reason: "time", refused: "subagent" });

    // The request limit reached after the start, as a start is refused once it is (answers.md item 28 (a)).
    const counted = spent4().b;
    counted.takeRequest();
    started(counted, "t1", "key");
    counted.set("requests", 1);
    expect(refusal(() => counted.admitKey())).toMatchObject({ reason: "requests", refused: "subagent" });
  });

  it("refuses the lead's request and a new subagent with the set-aside reason, stopping nothing; tool calls still start", () => {
    const { b, hits } = spent4();
    let stopped = 0;
    b.addStopper(() => stopped++);
    started(b, "t1", "key");
    expect(refusal(() => b.takeRequest())).toMatchObject({ reason: "aside", refused: "request" });
    expect(refusal(() => b.admit("subagent"))).toMatchObject({ reason: "aside", refused: "subagent" });
    for (const what of ["tool", "command", "hook"] as const) expect(refusal(() => b.admit(what))).toBeUndefined();
    expect([stopped, b.signal.aborted, hits, b.turnRefusal(), b.snapshot().blocked]).toEqual([0, false, ["aside"], "aside", "aside"]);
    expect(b.snapshot().requests.used).toBe(0);
  });

  it("reports the set-aside reason again for a later task's set-aside", () => {
    const { b, hits } = spent4();
    const t1 = started(b, "t1", "key");
    refusal(() => b.takeRequest());
    refusal(() => b.takeRequest());
    expect(hits).toEqual(["aside"]);
    t1.end({ usd: 0 });
    expect(refusal(() => b.takeRequest())).toBeUndefined();
    started(b, "t2", "key");
    expect(refusal(() => b.takeRequest())).toMatchObject({ reason: "aside" });
    expect(hits).toEqual(["aside", "aside"]);
  });

  it("sets nothing aside for a plan task", () => {
    const { b } = spent4();
    expect(started(b, "p1", "plan").cap).toBeUndefined();
    expect(b.snapshot()).toMatchObject({ aside: [], keyRunning: false, uncappedRunning: false });
    expect(b.keyMoney()).toBeUndefined();
    expect(refusal(() => b.takeRequest())).toBeUndefined();
  });

  it("refuses either form's start when a limit is set and the time limit is off (W98e), and allows it with no limits", () => {
    for (const limits of [{ requests: 5 }, { cost: 10 * USD }]) {
      for (const form of ["plan", "key"] as const) {
        const b = new Budget({ limits, ...NO_TIMER });
        expect(b.startClaude("t1", form)).toEqual({ refused: "time" });
        expect(b.snapshot()).toMatchObject({ aside: [], keyRunning: false });
      }
    }
    const free = new Budget({ ...NO_TIMER });
    expect(started(free, "p1", "plan").cap).toBeUndefined();
    expect(started(free, "t1", "key").cap).toBeUndefined();
    expect(free.snapshot()).toMatchObject({ aside: [], keyRunning: true, uncappedRunning: true });
  });

  it("ends with a reported cost, taking it and returning the rest, once", () => {
    const { b } = spent4();
    const s = started(b, "t1", "key");
    s.end({ usd: 1 });
    expect(b.snapshot()).toMatchObject({ cost: { used: 5 * USD }, aside: [], counted: [], keyRunning: false });
    expect(refusal(() => b.takeRequest())).toBeUndefined();
    s.end("lost");
    expect(b.snapshot()).toMatchObject({ cost: { used: 5 * USD }, counted: [] });
  });

  it("ends never started, counting nothing", () => {
    const { b } = spent4();
    started(b, "t1", "key").end("never started");
    expect(b.snapshot()).toMatchObject({ cost: { used: 4 * USD }, aside: [], counted: [], unknown: 0, keyRunning: false });
  });

  it("ends lost, counting the whole sum as not reported, which reaches the limit and runs the hard stop", () => {
    const { b, hits } = spent4();
    let stopped = 0;
    b.addStopper(() => stopped++);
    started(b, "t1", "key").end("lost");
    expect(b.snapshot()).toMatchObject({ cost: { used: 10 * USD }, aside: [], counted: [{ id: "t1", units: 6 * USD }], unknown: 0 });
    expect([stopped, b.signal.aborted, hits]).toEqual([1, true, ["cost"]]);
  });

  it("ends a negative, a non-number and a non-finite cost as lost", () => {
    for (const usd of [-1, "1", Number.NaN, Number.POSITIVE_INFINITY, undefined]) {
      const { b } = spent4();
      started(b, "t1", "key").end({ usd });
      expect(b.snapshot()).toMatchObject({ cost: { used: 10 * USD }, counted: [{ id: "t1", units: 6 * USD }] });
    }
  });

  it("counts an uncapped task's lost cost as one unknown charge", () => {
    for (const end of ["lost", { usd: -1 }] as const) {
      const b = new Budget({ limits: { time: HOUR }, now: () => 0, ...NO_TIMER });
      const s = started(b, "t1", "key");
      expect(s.cap).toBeUndefined();
      s.end(end);
      expect(b.snapshot()).toMatchObject({ unknown: 1, cost: { used: 0 }, counted: [], keyRunning: false });
    }
  });

  it("keeps a set-aside when the dollar limit is removed", () => {
    const { b } = spent4();
    const s = started(b, "t1", "key");
    b.set("cost", undefined);
    expect(b.snapshot().aside).toEqual([{ id: "t1", units: 6 * USD }]);
    expect(refusal(() => b.takeRequest())).toBeUndefined();
    s.end("lost");
    expect(b.snapshot()).toMatchObject({ cost: { used: 10 * USD }, counted: [{ id: "t1", units: 6 * USD }] });
  });

  describe("whether a /budget change breaks a running key task", () => {
    it("refuses a dollar limit below spending plus every set-aside, naming the task, and allows one at it", () => {
      const { b } = spent4();
      started(b, "t1", "key");
      expect(b.keyTaskBreaks("cost", 7 * USD)).toEqual({
        rule: "lower", id: "t1", aside: 6 * USD, least: 10 * USD, spent: 4 * USD, allAside: 6 * USD,
      });
      expect(b.keyTaskBreaks("cost", 10 * USD)).toBeUndefined();
      // After a raise, a second task: the least is spending plus both sums.
      b.set("cost", 20 * USD);
      expect(started(b, "t2", "key").cap).toBe(10 * USD);
      expect(b.keyTaskBreaks("cost", 20 * USD - 1)).toEqual({
        rule: "lower", id: "t1", aside: 6 * USD, least: 20 * USD, spent: 4 * USD, allAside: 16 * USD,
      });
      expect(b.keyTaskBreaks("cost", 20 * USD)).toBeUndefined();
      expect(b.keyTaskBreaks("cost", undefined)).toBeUndefined();
    });

    it("refuses adding a dollar limit while an uncapped key task runs", () => {
      const b = new Budget({ limits: { time: HOUR }, now: () => 0, ...NO_TIMER });
      started(b, "u1", "key");
      expect(b.keyTaskBreaks("cost", 5 * USD)).toEqual({ rule: "uncapped", id: "u1" });
    });

    it("refuses removing the time limit while a key task runs and another limit stays, and allows it under a plan task", () => {
      const { b } = spent4();
      started(b, "t1", "key");
      expect(b.keyTaskBreaks("time", undefined)).toEqual({ rule: "time", id: "t1" });
      const plan = spent4().b;
      started(plan, "p1", "plan");
      expect(plan.keyTaskBreaks("time", undefined)).toBeUndefined();
      const alone = new Budget({ limits: { time: HOUR }, now: () => 0, ...NO_TIMER });
      started(alone, "u1", "key");
      expect(alone.keyTaskBreaks("time", undefined)).toBeUndefined();
      alone.set("requests", 10);
      expect(alone.keyTaskBreaks("time", undefined)).toEqual({ rule: "time", id: "u1" });
    });

    // QE's answer 1 (answers.md item 8).
    it("refuses a request limit while an uncapped key task runs with no time limit, allows it once one is set, and " +
      "allows a time limit at any moment", () => {
      const b = new Budget({ now: () => 0, ...NO_TIMER });
      started(b, "u1", "key");
      expect(b.keyTaskBreaks("requests", 10)).toEqual({ rule: "requests", id: "u1" });
      expect(b.keyTaskBreaks("time", HOUR)).toBeUndefined();
      b.set("time", HOUR);
      expect(b.keyTaskBreaks("requests", 10)).toBeUndefined();
      const plan = new Budget({ now: () => 0, ...NO_TIMER });
      started(plan, "p1", "plan");
      expect(plan.keyTaskBreaks("requests", 10)).toBeUndefined();
    });

    // Codex review fix (answers.md items 98 (1) and 99): a dollar limit set again while a capped key task runs with no
    // time limit is refused too (W110e), after the uncapped rule; a time limit set allows it, and a plan task never blocks.
    it("refuses a dollar limit set again while a capped key task runs with no time limit, after the uncapped rule", () => {
      const b = new Budget({ limits: { cost: 10 * USD, time: HOUR }, now: () => 0, ...NO_TIMER });
      expect(started(b, "t1", "key").cap).toBe(10 * USD);
      expect(b.keyTaskBreaks("cost", undefined)).toBeUndefined();
      b.set("cost", undefined);
      expect(b.keyTaskBreaks("time", undefined)).toBeUndefined();
      b.set("time", undefined);
      expect(b.keyTaskBreaks("cost", 10 * USD)).toEqual({ rule: "costTime", id: "t1" });
      expect(b.keyTaskBreaks("time", HOUR)).toBeUndefined();
      b.set("time", HOUR);
      expect(b.keyTaskBreaks("cost", 10 * USD)).toBeUndefined();
      const uncapped = new Budget({ now: () => 0, ...NO_TIMER });
      started(uncapped, "u1", "key");
      expect(uncapped.keyTaskBreaks("cost", 5 * USD)).toEqual({ rule: "uncapped", id: "u1" });
      const plan = new Budget({ now: () => 0, ...NO_TIMER });
      started(plan, "p1", "plan");
      expect(plan.keyTaskBreaks("cost", 5 * USD)).toBeUndefined();
    });

    // Step 8 review (answers.md item 28 (c)): the rule holds for a key task with a cap too.
    it("refuses a request limit while a capped key task runs with no time limit", () => {
      const { b } = spent4();
      expect(started(b, "t1", "key").cap).toBe(6 * USD);
      b.set("cost", undefined);
      b.set("time", undefined);
      expect(b.keyTaskBreaks("requests", 10)).toEqual({ rule: "requests", id: "t1" });
    });
  });

  // Step 8 review (answers.md item 28 (a)): a stop already in force refuses either form's start with the existing
  // refusal, as the admission gives it, and nothing is held.
  it("refuses either form's start with the existing refusal when time, requests or the cost limit has run out", () => {
    for (const form of ["plan", "key"] as const) {
      const t = fakeTime();
      const timed = spent4({ t, time: 60_000 }).b;
      t.advance(60_000);
      const counted = spent4({ requests: 1 }).b;
      counted.takeRequest();
      const spent = spent4().b;
      spent.settle({ usd: 6 });
      for (const [b, reason] of [[timed, "time"], [counted, "requests"], [spent, "cost"]] as const) {
        expect([form, refusal(() => b.startClaude("t1", form))]).toMatchObject([form, { reason, refused: "subagent" }]);
        expect(b.snapshot()).toMatchObject({ aside: [], keyRunning: false });
      }
    }
  });

  // Step 8 review (answers.md item 28 (b)): each start's handle lets go only of what that start holds.
  it("lets go only of its own hold when a task id repeats", () => {
    const { b } = spent4();
    const first = started(b, "t1", "key");
    b.set("cost", 20 * USD);
    expect(started(b, "t1", "key").cap).toBe(10 * USD);
    first.end({ usd: 0 });
    expect(b.snapshot()).toMatchObject({ aside: [{ id: "t1", units: 10 * USD }], keyRunning: true });
  });
});

// Release 13a plan, step 2: a loop's record holds what the budget counted, so the conversions are shared, and a loop
// carried on starts from what its record holds. The amounts are test fixtures (the plan's A17).
describe("Budget: the shared conversions", () => {
  it("gives a charge's units, or unknown, as settle then counts it", () => {
    for (const [charge, want] of [
      [{ usd: 2 }, 2 * D],
      [{ usd: 1.5e-9 }, 2], // finer than the unit, rounded up
      [{ usd: 0 }, 0],
      [{ usd: -1 }, "unknown"],
      [{ usd: "1" }, "unknown"],
      [{ usd: Number.NaN }, "unknown"],
      [{ units: 7 }, 7],
      [{ units: 0.5 }, "unknown"],
      ["unknown", "unknown"],
    ] as const) {
      expect([charge, chargeUnits(charge)]).toEqual([charge, want]);
      const b = new Budget();
      b.settle(charge);
      const { cost, unknown } = b.snapshot();
      expect([charge, cost.used, unknown]).toEqual([charge, want === "unknown" ? 0 : want, want === "unknown" ? 1 : 0]);
    }
  });

  it("gives what a key task's end counts, with and without a cap, as the end then counts it", () => {
    const CAP = 6 * D;
    const lost = { units: CAP, counted: true };
    for (const [how, capped, uncapped] of [
      [{ usd: 2 }, { units: 2 * D, counted: false }, { units: 2 * D, counted: false }],
      [{ usd: 1.5e-9 }, { units: 2, counted: false }, { units: 2, counted: false }],
      [{ usd: -1 }, lost, "unknown"],
      [{ usd: "1" }, lost, "unknown"],
      ["lost", lost, "unknown"],
      ["never started", undefined, undefined],
    ] as const) {
      for (const [cap, want] of [[CAP, capped], [undefined, uncapped]] as const) {
        expect([how, cap, keyEndUnits(how, cap)]).toEqual([how, cap, want]);
        const b = new Budget({ limits: { time: 1000, ...(cap !== undefined && { cost: cap }) }, now: () => 0, ...NO_TIMER });
        const s = b.startClaude("t1", "key");
        if ("refused" in s) throw new Error(`refused: ${s.refused}`);
        expect(s.cap).toBe(cap);
        s.end(how);
        const units = typeof want === "object" ? want.units : 0;
        expect([how, cap, b.snapshot()]).toMatchObject([how, cap, {
          cost: { used: units },
          unknown: want === "unknown" ? 1 : 0,
          counted: want === lost ? [{ id: "t1", units }] : [],
        }]);
      }
    }
  });
});

describe("Budget: starting from amounts already used", () => {
  const used = (u: Partial<BudgetUsed>): BudgetUsed => ({ requests: 0, units: 0, unknown: 0, time: 0, counted: [], ...u });

  it("starts every count at zero when none are given", () => {
    const t = fakeTime();
    for (const counts of ["working", "wall"] as const) {
      expect(new Budget({ counts, ...clock(t) }).snapshot()).toMatchObject({
        time: { used: 0 }, requests: { used: 0 }, cost: { used: 0 }, unknown: 0, counted: [], blocked: undefined,
      });
    }
  });

  it("shows the amounts given, and adds to them", () => {
    const counted = [{ id: "t1", units: 3 * D }];
    const b = new Budget({ used: used({ requests: 2, units: 4 * D, unknown: 1, counted }), now: () => 0, ...NO_TIMER });
    expect(b.snapshot()).toMatchObject({ requests: { used: 2 }, cost: { used: 4 * D }, unknown: 1, counted });
    b.takeRequest();
    b.settle({ usd: 1 });
    b.settle("unknown");
    expect(b.snapshot()).toMatchObject({ requests: { used: 3 }, cost: { used: 5 * D }, unknown: 2, counted });
  });

  it("refuses the third further request when started at 3 of 5", () => {
    const b = new Budget({ limits: { requests: 5 }, used: used({ requests: 3 }) });
    expect(refusal(() => b.takeRequest())).toBeUndefined();
    expect(refusal(() => b.takeRequest())).toBeUndefined();
    expect(refusal(() => b.takeRequest())).toMatchObject({ reason: "requests" });
  });

  it("blocks at once when started at or above a dollar or time limit", () => {
    for (const over of [0, 1]) {
      for (const [reason, o] of [
        ["cost", { limits: { cost: D }, used: used({ units: D + over }) }],
        ["time", { limits: { time: 1000 }, used: used({ time: 1000 + over }) }],
        ["time", { counts: "wall", limits: { time: 1000 }, used: used({ time: 1000 + over }) }],
      ] as const) {
        const b = new Budget({ ...o, ...clock(fakeTime()) });
        expect([b.snapshot().blocked, b.turnRefusal()]).toEqual([reason, reason]);
        expect(refusal(() => b.takeRequest())).toMatchObject({ reason });
        expect(b.signal.aborted).toBe(true);
      }
    }
  });

  it("stops by its timer when started at its time limit, with no ask made and nothing reported", () => {
    for (const counts of ["working", "wall"] as const) {
      const t = fakeTime();
      const { b, hits } = watched({ counts, limits: { time: 1000 }, used: used({ time: 1000 }), ...clock(t) });
      let stopped = 0;
      b.addStopper(() => stopped++);
      expect([counts, stopped, b.signal.aborted]).toEqual([counts, 0, false]);
      t.advance(1); // the timer armed for no wait (taken as 1 ms, as Node does)
      expect([counts, stopped, b.signal.aborted, hits]).toEqual([counts, 1, true, []]);
    }
  });

  it("is on the unknown path when started with one unknown charge and a dollar limit alone", () => {
    const b = new Budget({ limits: { cost: D }, used: used({ unknown: 1 }) });
    expect(b.snapshot().blocked).toBe("unknown");
    expect(refusal(() => b.takeRequest())).toMatchObject({ reason: "unknown" });
  });

  it("goes on counting working time from the time given, its timer firing at the limit less it", () => {
    const t = fakeTime();
    const b = new Budget({ limits: { time: 5000 }, used: used({ time: 3000 }), ...clock(t) });
    t.advance(1000); // nothing works
    expect(b.snapshot().time.used).toBe(3000);
    b.turn();
    expect(t.delays).toEqual([2000]);
    t.advance(1999);
    expect([b.snapshot().time.used, b.signal.aborted]).toEqual([4999, false]);
    t.advance(1);
    expect([b.snapshot().time.used, b.signal.aborted, b.snapshot().blocked]).toEqual([5000, true, "time"]);
  });

  it("goes on counting wall-clock time from the time given, its timer firing at the limit less it", () => {
    const t = fakeTime();
    t.advance(1500);
    const b = new Budget({ counts: "wall", start: 1000, limits: { time: 5000 }, used: used({ time: 3000 }), ...clock(t) });
    expect(b.snapshot().time.used).toBe(3500);
    expect(t.delays).toEqual([1500]);
    t.advance(1499);
    expect([b.snapshot().time.used, b.signal.aborted]).toEqual([4999, false]);
    t.advance(1);
    expect([b.snapshot().time.used, b.signal.aborted, b.snapshot().blocked]).toEqual([5000, true, "time"]);
  });

  it("shows the time given while the clock has never been read", () => {
    const now = () => {
      throw new Error("clock broke");
    };
    const b = new Budget({ counts: "wall", start: 0, now, used: used({ time: 3000 }), ...NO_TIMER });
    expect(b.snapshot().time.used).toBe(3000);
  });

  it("refuses an amount that is not a safe whole number of zero or more", () => {
    for (const n of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      for (const u of [{ requests: n }, { units: n }, { unknown: n }, { time: n }, { counted: [{ id: "t1", units: n }] }]) {
        expect(() => new Budget({ used: used(u) }), JSON.stringify([u, n])).toThrow(RangeError);
      }
    }
  });
});
