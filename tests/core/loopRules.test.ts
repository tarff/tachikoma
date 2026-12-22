import { describe, expect, it } from "vitest";
import { Budget, type LimitKind, UNITS_PER_DOLLAR } from "../../src/core/budget.js";
import { recordFolder } from "../../src/core/loopLock.js";
import { addRow, createRecord, type LoopLimits, readLoop } from "../../src/core/loopRecord.js";
import { chargeUncounted, hasLimit, type LimitsSet, localUnderCostAlone, usedUp } from "../../src/core/loopRules.js";
import { fileTempDir } from "../helpers.js";

// Release 13a plan, step 7: the loops' limit rules (R7). Every limit and amount below is a test fixture.
const NONE: LoopLimits = { rounds: null, time: null, requests: null, cost: null };
const COST: LoopLimits = { ...NONE, cost: 5 * UNITS_PER_DOLLAR };
const PRICED = "anthropic:claude-opus-5-5";

describe("rule 1: a loop needs a limit", () => {
  it("refuses a loop with none of the four", () => {
    expect([hasLimit(NONE), hasLimit({})]).toEqual([false, false]);
  });

  it.each(["rounds", "time", "requests", "cost"] as const)("accepts %s alone", (kind) => {
    expect(hasLimit({ ...NONE, [kind]: 1 })).toBe(true);
  });
});

describe("rule 2: the cost limit alone never runs out on a model that costs nothing", () => {
  it.each([
    ["lead", ["ollama:llama3", null, null, null], "ollama:llama3"],
    ["worker", [PRICED, "llamacpp", null, null], "llamacpp"],
    ["fallback", [PRICED, null, "ollama:qwen3", null], "ollama:qwen3"],
    ["judge", [PRICED, undefined, undefined, "llamacpp:qwen3.gguf"], "llamacpp:qwen3.gguf"],
  ])("names a local %s", (_who, models, named) => {
    expect(localUnderCostAlone(COST, models)).toBe(named);
  });

  it("accepts the cost limit alone when every model is paid for", () => {
    expect(localUnderCostAlone(COST, [PRICED, "openrouter:some/model", null, undefined])).toBeUndefined();
  });

  it.each(["rounds", "time", "requests"] as const)("accepts a local model once %s is limited too", (kind) => {
    expect(localUnderCostAlone({ ...COST, [kind]: 1 }, ["ollama:llama3"])).toBeUndefined();
  });

  it("accepts a local model in a round that is told only that its loop has a rounds limit", () => {
    expect(localUnderCostAlone({ ...COST, rounds: true }, ["ollama:llama3"])).toBeUndefined();
  });

  it("says nothing of a local model with no cost limit", () => {
    expect(localUnderCostAlone(NONE, ["ollama:llama3"])).toBeUndefined();
  });
});

describe("rule 3: a cost limit cannot be counted on alone once a charge was not reported", () => {
  it("puts a loop with cost and rounds limits on hold for one unknown charge, and not once requests are limited", () => {
    const limits: LoopLimits = { ...COST, rounds: 3 };
    expect(chargeUncounted(limits, 1)).toBe(true);
    expect(chargeUncounted(limits, 0)).toBe(false);
    expect(chargeUncounted({ ...limits, requests: 9 }, 1)).toBe(false);
  });

  it("answers as the budget does, whichever limits are set", () => {
    const kinds: LimitKind[] = ["time", "requests", "cost"];
    for (let set = 0; set < 8; set++) {
      const limits: LimitsSet & Partial<Record<LimitKind, number>> = {};
      for (const [i, kind] of kinds.entries()) if (set & (1 << i)) limits[kind] = 1_000_000;
      for (const unknown of [0, 1]) {
        const budget = new Budget({ limits, used: { requests: 0, units: 0, unknown, time: 0, counted: [] } });
        const said = chargeUncounted({ ...limits, rounds: 3 }, unknown);
        expect(said, JSON.stringify({ limits, unknown })).toBe(budget.snapshot().blocked === "unknown");
      }
    }
  });
});

describe("which limit has nothing left", () => {
  const limits: LoopLimits = { rounds: 4, time: 60_000, requests: 5, cost: 100 };
  const some = { rounds: 3, time: 59_999, requests: 4, units: 99 };

  it("names none while each has some left, or where none is set", () => {
    expect(usedUp(limits, some)).toBeUndefined();
    expect(usedUp(NONE, some)).toBeUndefined();
  });

  it.each([
    ["requests", { requests: 5 }], ["cost", { units: 100 }], ["cost", { units: 101 }],
    ["time", { time: 60_000 }], ["rounds", { rounds: 4 }],
  ])("names %s at %o", (kind, used) => {
    expect(usedUp(limits, { ...some, ...used })).toBe(kind);
  });

  it("names the budget's hard limits first and the rounds last when more than one has run out", () => {
    const all = { rounds: 4, time: 60_000, requests: 5, units: 100 };
    expect(usedUp(limits, all)).toBe("time");
    expect(usedUp({ ...limits, time: null }, all)).toBe("cost");
    expect(usedUp({ ...limits, time: null, cost: null }, all)).toBe("requests");
  });

  it("works from what a loop's record says was used", () => {
    const loops = fileTempDir("tachi-rules-");
    createRecord(loops, "loop-1", {
      row: "start", id: "loop-1", name: null, prompt: "fix the tests", repeat: { until: "npm test" },
      limits: { ...NONE, rounds: 5, requests: 1 },
      options: {
        lead: "openai:a", fallback: null, worker: null, judge: null, workers: [], effort: null, mode: "never", sandbox: "copy",
        network: "off", allowedSites: [], sandboxLimits: null, dangerousCommands: null, maxTasks: 1, memory: "off", search: false,
        timeCounts: "wall",
      },
    });
    const folder = recordFolder(loops, "loop-1");
    const named = () => {
      const got = readLoop(folder);
      if (got === "missing") throw new Error("the record is missing");
      return usedUp(got.limits, { ...got.used, rounds: got.roundsUsed });
    };
    addRow(folder, { row: "running", time: 0 });
    expect(named()).toBeUndefined();
    addRow(folder, { row: "sent", id: "r1", free: false, time: 1 });
    expect(named()).toBe("requests");
  });
});
