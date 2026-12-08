import { describe, expect, it } from "vitest";
import { Budget, BudgetRefusal, rateUnits, UNITS_PER_DOLLAR, usageUnits, type Reason } from "../../src/core/budget.js";
import { PRICES, PRICES_BY_PROMPT, type Rates } from "../../src/providers/pricing.js";

// Release 12a plan, step 5: the controller's requests, dollars, unknown path, changes and hard stop. Time comes in
// step 6; here it is only what the plan's step 5 tests need (a time limit against an injected clock, read when asked).
// Every limit, count and charge below is a test fixture (the plan's A17), not a product setting.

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
    const { b, hits } = watched({ limits: { requests: 1, time: 1000 }, now: () => now });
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
    const { b } = watched({ limits: { cost: D, time: 1000 }, now: () => now });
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
      now: () => {
        if (broken) throw boom;
        return 0;
      },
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
      now: () => {
        if (broken) throw boom;
        return 0;
      },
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
      now: () => {
        if (broken) throw boom;
        return now;
      },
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
    const { b, hits } = watched({ limits: { time: 1000, cost: D }, now: () => now });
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
    const { b, hits } = watched({ limits: { time: 1000, cost: D }, now: () => now });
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
        now: () => {
          if (broken) throw new Error("clock broke");
          return now;
        },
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
    const { b, hits } = watched({ limits: { time: 10_000 }, now: () => now });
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
});
