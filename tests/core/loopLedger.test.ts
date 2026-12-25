import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Budget, type ClaudeEnd, UNITS_PER_DOLLAR } from "../../src/core/budget.js";
import { type BlockedFor, Ledger, LedgerBlocked } from "../../src/core/loopLedger.js";
import { recordFolder } from "../../src/core/loopLock.js";
import { addRow, createRecord, readLoop, recordFile, type StartRow } from "../../src/core/loopRecord.js";
import { conversationNotSaved, FREE_REQUEST, recordNotWritten } from "../../src/core/loopText.js";
import type { CompletionRequest, Turn } from "../../src/core/types.js";
import { Meter } from "../../src/providers/metered.js";
import { fileTempDir } from "../helpers.js";

// Release 13a plan, steps 5 to 7: the ledger, on real records and with the real budget and request meter; the network is a
// stand-in function. Every limit, count, time and charge below is a test fixture, not a product setting.
const START: Omit<StartRow, "id"> = {
  row: "start",
  name: null,
  prompt: "fix the tests",
  repeat: { until: "npm test" },
  limits: { rounds: 5, time: null, requests: null, cost: null },
  options: {
    lead: "openai:a", fallback: null, worker: null, judge: null, workers: [], effort: null, mode: "never", sandbox: "copy",
    network: "off", allowedSites: [], sandboxLimits: null, dangerousCommands: null, maxTasks: 1, memory: "off", search: false,
    timeCounts: "wall",
  },
};
const LOOPS = fileTempDir("tachi-ledger-");
let made = 0;

// A running loop's record with a ready ledger on it, given to a budget. `fail`: the kinds of row whose write fails, looked
// at for each write; `tried`: the kinds of row whose write was begun; `stops`: what the loop's stop was told; `rounds`: the
// loop's rounds limit, its others being the budget's.
function running(o: { budget?: Budget; ready?: boolean; rounds?: number } = {}) {
  const id = `loop-${++made}`;
  const folder = recordFolder(LOOPS, id);
  createRecord(LOOPS, id, { ...START, id });
  addRow(folder, { row: "running", time: 0 });
  const budget = o.budget ?? new Budget();
  const fail = new Set<string>();
  const tried: string[] = [];
  const stops: BlockedFor[] = [];
  const write = (_fd: number, bytes: Buffer): number => {
    throw new Error(`disk full at ${(JSON.parse(bytes.toString("utf8")) as { row: string }).row}`);
  };
  const ledger = new Ledger({
    add: (row) => {
      tried.push(row.row);
      addRow(folder, row, fail.has(row.row) ? { write } : {});
    },
    time: () => budget.snapshot().time.used,
    stop: (reason) => stops.push(reason),
    limits: () => {
      const { time, requests, cost } = budget.snapshot();
      return { rounds: o.rounds, time: time.max, requests: requests.max, cost: cost.max };
    },
  });
  if (o.ready ?? true) ledger.ready();
  budget.ledger = ledger;
  const rows = () => readFileSync(recordFile(folder), "utf8").split("\n").slice(2, -1).map((l) => JSON.parse(l) as Record<string, unknown>);
  const used = () => {
    const got = readLoop(folder);
    if (got === "missing") throw new Error("the record is missing");
    return got.used;
  };
  return { ledger, budget, fail, tried, stops, rows, used };
}

const req: CompletionRequest = { system: "s", messages: [], tools: [] };
const reply = (extra: Partial<Turn> = {}): Turn => ({ parts: [{ type: "text", text: "hi" }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, ...extra });

// A model's requests through the real meter: each call sends once and answers with `turn`.
function model(budget: Budget, id = "openrouter:some/model") {
  const sent: string[] = [];
  const meter = new Meter(budget, id, (async (url: string) => (sent.push(url), new Response("{}"))) as unknown as typeof fetch);
  const ask = (turn: Turn, hold?: Promise<void>) =>
    meter.run(req, async (r) => (await meter.fetch("https://api.test/v1", { signal: r.signal! }), await hold, turn));
  return { ask, sent };
}
const caught = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e);

describe("a loop's ledger: its rows", () => {
  it("writes a request's two rows, under one id of its own, with its charges as the budget counts them", async () => {
    const l = running();
    const m = model(l.budget);
    await m.ask(reply({ cost: 0.5 }));
    await m.ask(reply({ cost: -1 }));
    const [a, b] = [l.rows()[0]!.id, l.rows()[2]!.id];
    expect(a).not.toBe(b);
    expect(l.rows()).toEqual([
      { row: "sent", id: a, free: false, time: expect.any(Number) },
      { row: "settled", id: a, charges: [UNITS_PER_DOLLAR / 2], time: expect.any(Number) },
      { row: "sent", id: b, free: false, time: expect.any(Number) },
      { row: "settled", id: b, charges: ["unknown"], time: expect.any(Number) },
    ]);
    const { requests, cost, unknown } = l.budget.snapshot();
    expect(l.used()).toMatchObject({ requests: requests.used, units: cost.used, unknown });
  });

  it("tells a reply with no charge, on the ChatGPT plan, from one with a known charge of zero", async () => {
    const l = running();
    await model(l.budget, "chatgpt:gpt-5").ask(reply());
    await model(l.budget).ask(reply({ cost: 0 }));
    expect(l.rows().filter((r) => r.row === "settled").map((r) => r.charges)).toEqual([[], [0]]);
    expect(l.used()).toMatchObject({ requests: 2, units: 0, unknown: 0 });
  });

  it.each([
    ["ollama:llama3", true], ["llamacpp", true], ["llamacpp:qwen3.gguf", true], ["chatgpt:gpt-5", true],
    ["anthropic:claude-opus-5-5", false], ["openai:gpt-5", false], ["openrouter:some/model", false],
  ])("says whether a request of %s that never settles counts an unknown charge", async (id, free) => {
    const l = running();
    let answer!: () => void;
    const call = model(l.budget, id).ask(reply({ cost: 0 }), new Promise<void>((r) => (answer = r)));
    expect(l.rows()).toMatchObject([{ row: "sent", free }]);
    expect(l.used()).toMatchObject({ requests: 1, unknown: free ? 0 : 1 });
    answer();
    await call;
  });

  it("gives each row the time used at that moment, and 0 when the computer's clock was set back", async () => {
    let now = 1000;
    const l = running({ budget: new Budget({ counts: "wall", now: () => now }) });
    now = 1700;
    l.ledger.sent(false);
    now = 400;
    l.ledger.sent(false);
    expect(l.rows().map((r) => r.time)).toEqual([700, 0]);
    expect([l.ledger.time(), l.ledger.blocked, l.stops]).toEqual([0, undefined, []]);
  });
});

describe("a loop's ledger: a row that cannot be written", () => {
  it("sends nothing when the request's first row fails, stops the loop once, and tries no further row", async () => {
    const l = running();
    const m = model(l.budget);
    l.fail.add("sent");
    const err = await caught(m.ask(reply()));
    expect(err).toBeInstanceOf(LedgerBlocked);
    expect(err).toMatchObject({ reason: "notWritten", message: recordNotWritten("disk full at sent") });
    l.fail.clear(); // it stays blocked though the disk has room again
    expect(await caught(m.ask(reply()))).toMatchObject({ reason: "notWritten", message: recordNotWritten("disk full at sent") });
    expect([m.sent, l.tried, l.stops, l.ledger.blocked]).toEqual([[], ["sent"], ["notWritten"], "notWritten"]);
    expect(l.used()).toMatchObject({ requests: 0, unknown: 0 });
  });

  it("leaves no working time running after a request that was not sent", async () => {
    let now = 0;
    const l = running({ budget: new Budget({ now: () => now }) });
    l.fail.add("sent");
    await caught(model(l.budget).ask(reply()));
    now = 5000;
    expect([l.budget.clockRunning, l.budget.snapshot().time.used]).toEqual([false, 0]);
  });

  it("counts the charge in the budget when the request's last row fails, stops the loop, and refuses the next request", async () => {
    const l = running();
    const m = model(l.budget);
    l.fail.add("settled");
    const turn = reply({ cost: 0.5 });
    expect(await m.ask(turn)).toBe(turn); // the reply came and is paid for
    expect(l.budget.snapshot()).toMatchObject({ requests: { used: 1 }, cost: { used: UNITS_PER_DOLLAR / 2 }, unknown: 0 });
    expect(l.stops).toEqual(["notWritten"]);
    expect(await caught(m.ask(reply()))).toMatchObject({ reason: "notWritten" });
    expect(m.sent).toHaveLength(1);
    expect(l.used()).toMatchObject({ requests: 1, units: 0, unknown: 1 });
  });

  it("still writes the last row of a request that was under way when another's row failed", async () => {
    const l = running();
    const m = model(l.budget);
    let answer!: () => void;
    const first = m.ask(reply({ cost: 0.5 }), new Promise<void>((r) => (answer = r)));
    l.fail.add("sent");
    await caught(m.ask(reply()));
    answer();
    await first;
    expect(l.used()).toMatchObject({ requests: 1, units: UNITS_PER_DOLLAR / 2, unknown: 0 });
    expect(l.stops).toEqual(["notWritten"]);
  });
});

// Step 6: a Claude Code task on the API key. The tasks themselves are in claudeTasks.test.ts.
describe("a loop's ledger: a key task's rows", () => {
  const U = UNITS_PER_DOLLAR;

  it.each<[string, number | undefined, ClaudeEnd, unknown, object]>([
    ["with its cost", 6 * U, { usd: 0.5 }, { units: U / 2, counted: false }, { units: U / 2, unknown: 0, counted: [] }],
    ["whose cost was lost", 6 * U, "lost", { units: 6 * U, counted: true }, { units: 6 * U, unknown: 0, counted: [{ id: "t1", units: 6 * U }] }],
    ["whose cost was lost, with no cap", undefined, "lost", "unknown", { units: 0, unknown: 1, counted: [] }],
    ["that never started", 6 * U, "never started", "never started", { units: 0, unknown: 0, counted: [] }],
  ])("writes the sum set aside, then the outcome, of one %s", (_name, cap, how, end, used) => {
    const l = running();
    const outcome = l.ledger.aside("t1", cap);
    const id = l.rows()[0]!.id;
    expect(l.rows()).toEqual([{ row: "aside", id, task: "t1", cap: cap ?? null, time: expect.any(Number) }]);
    expect(l.used()).toMatchObject(cap === undefined ? { units: 0, unknown: 1 } : { units: cap, unknown: 0, counted: [{ id: "t1", units: cap }] });
    outcome(how);
    expect(l.rows().slice(1)).toEqual([{ row: "outcome", id, end, time: expect.any(Number) }]);
    expect(l.used()).toMatchObject({ requests: 0, ...used });
  });

  it("gives two starts of the same task id an id each, and each its own outcome", () => {
    const l = running();
    const [first, second] = [l.ledger.aside("t1", 5), l.ledger.aside("t1", 7)];
    first({ usd: 0 });
    expect(l.used()).toMatchObject({ units: 7, counted: [{ id: "t1", units: 7 }] });
    second("lost");
    expect(new Set(l.rows().map((r) => r.id)).size).toBe(2);
    expect(l.used()).toMatchObject({ units: 7, counted: [{ id: "t1", units: 7 }] });
  });

  it("writes an outcome once, whatever it is told again", () => {
    const l = running();
    const outcome = l.ledger.aside("t1", 5);
    outcome({ usd: 0 });
    outcome("lost");
    expect(l.tried).toEqual(["aside", "outcome"]);
    expect(l.used()).toMatchObject({ units: 0, counted: [] });
  });

  it("throws, and stops the loop, when the sum set aside cannot be written", () => {
    const l = running();
    l.fail.add("aside");
    expect(() => l.ledger.aside("t1", 5)).toThrow(recordNotWritten("disk full at aside"));
    expect([l.tried, l.stops, l.ledger.blocked]).toEqual([["aside"], ["notWritten"], "notWritten"]);
    expect(l.used()).toMatchObject({ units: 0, counted: [] });
  });

  it("never throws for an outcome that cannot be written: it stops the loop, tries no second one, and the whole sum counts", () => {
    const l = running();
    const outcome = l.ledger.aside("t1", 5);
    l.fail.add("outcome");
    outcome({ usd: 0 });
    l.fail.clear(); // the disk has room again
    outcome({ usd: 0 });
    expect([l.tried, l.stops, l.ledger.blocked]).toEqual([["aside", "outcome"], ["notWritten"], "notWritten"]);
    expect(l.used()).toMatchObject({ units: 5, counted: [{ id: "t1", units: 5 }] });
  });

  it("still writes the outcome of a task under way when the ledger was blocked", () => {
    const l = running();
    const outcome = l.ledger.aside("t1", 5);
    l.ledger.block("loopGone");
    outcome({ usd: 0 });
    expect(l.used()).toMatchObject({ units: 0, counted: [] });
  });

  it("sets nothing aside once the lead's conversation is no longer saved", () => {
    const l = running();
    l.ledger.saveFailed = () => "no space left";
    expect(() => l.ledger.aside("t1", 5)).toThrow(conversationNotSaved("no space left"));
    expect([l.tried, l.stops]).toEqual([[], ["notSaved"]]);
  });
});

describe("a loop's ledger: what blocks it", () => {
  it("refuses every request, and a task, until it is ready, without stopping the loop", async () => {
    const l = running({ ready: false });
    const m = model(l.budget);
    expect(await caught(m.ask(reply()))).toMatchObject({ reason: "notReady", message: "The loop has not started yet, so nothing was sent." });
    expect(() => l.ledger.mayStart()).toThrow(LedgerBlocked);
    expect([m.sent, l.tried, l.stops, l.ledger.blocked]).toEqual([[], [], [], "notReady"]);
    l.ledger.ready();
    await m.ask(reply());
    expect([m.sent.length, l.ledger.blocked]).toEqual([1, undefined]);
  });

  it.each<[Exclude<BlockedFor, "notReady">, string]>([
    ["notWritten", recordNotWritten("why")], ["notSaved", conversationNotSaved("why")], ["free", FREE_REQUEST],
    ["loopGone", "The round stopped: the process running its loop has ended. Nothing more is spent."],
  ])("refuses the first request, and a task, once blocked for %s, and stops the loop once", async (reason, message) => {
    const l = running();
    const m = model(l.budget);
    l.ledger.block(reason, "why");
    l.ledger.block(reason === "free" ? "loopGone" : "free"); // the first reason stands
    const err = await caught(m.ask(reply()));
    expect(err).toMatchObject({ reason, message });
    expect(() => l.ledger.mayStart()).toThrow(LedgerBlocked);
    expect([m.sent, l.tried, l.stops]).toEqual([[], [], [reason]]);
  });

  it("stays blocked when it is made ready after its loop's process went away", () => {
    const l = running({ ready: false });
    l.ledger.block("loopGone");
    l.ledger.ready();
    expect(() => l.ledger.sent(false)).toThrow(LedgerBlocked);
    expect([l.tried, l.ledger.blocked]).toEqual([[], "loopGone"]);
  });

  it("looks at the lead's saved session before each request and task, and refuses once saving has failed", async () => {
    const l = running();
    let failed: string | null = null;
    l.ledger.saveFailed = () => failed;
    const m = model(l.budget);
    await m.ask(reply());
    l.ledger.mayStart();
    failed = "no space left";
    expect(await caught(m.ask(reply()))).toMatchObject({ reason: "notSaved", message: conversationNotSaved("no space left") });
    expect([m.sent.length, l.tried, l.stops]).toEqual([1, ["sent", "settled"], ["notSaved"]]);
    expect(() => l.ledger.mayStart()).toThrow(LedgerBlocked);
  });

  it("looks at the saved session before a task too", () => {
    const l = running();
    l.ledger.saveFailed = () => "no space left";
    expect(() => l.ledger.mayStart()).toThrow(conversationNotSaved("no space left"));
    expect(l.stops).toEqual(["notSaved"]);
  });
});

// Step 7: R7's rule 2. A request that cost nothing, in a loop with the cost limit alone.
describe("a loop's ledger: a request that cost nothing", () => {
  const cost = 5 * UNITS_PER_DOLLAR;
  const alone = () => new Budget({ limits: { cost } });

  it("ends a loop with the cost limit alone: its row is written, its reply comes, and the next request is refused", async () => {
    const l = running({ budget: alone() });
    const m = model(l.budget);
    const turn = reply({ cost: 0 });
    expect(await m.ask(turn)).toBe(turn);
    expect(l.rows()).toMatchObject([{ row: "sent" }, { row: "settled", charges: [0] }]);
    expect([l.ledger.blocked, l.stops]).toEqual(["free", ["free"]]);
    expect(await caught(m.ask(reply()))).toMatchObject({ reason: "free", message: FREE_REQUEST });
    expect(m.sent).toHaveLength(1);
  });

  it("tells the loop once when a second such request was under way", () => {
    const l = running({ budget: alone() });
    const [a, b] = [l.ledger.sent(false), l.ledger.sent(false)];
    l.ledger.settled(a, [{ usd: 0 }, { units: 0 }]); // a declined fallback's charge, and the reply's
    l.ledger.settled(b, [{ usd: 0 }]);
    expect([l.tried, l.stops]).toEqual([["sent", "sent", "settled", "settled"], ["free"]]);
  });

  it.each<[string, Parameters<Ledger["settled"]>[1]]>([
    ["an unknown charge", ["unknown"]],
    ["a charge of zero beside an unknown one", [{ usd: 0 }, "unknown"]],
    ["a cost that is no valid figure", [{ usd: -1 }]],
    ["no charge, on the ChatGPT plan", []],
    ["the smallest charge there is", [{ usd: 0 }, { units: 1 }]],
  ])("does nothing for a request with %s", (_name, charges) => {
    const l = running({ budget: alone() });
    l.ledger.settled(l.ledger.sent(false), charges);
    expect([l.ledger.blocked, l.stops]).toEqual([undefined, []]);
  });

  it.each<[string, Parameters<typeof running>[0]]>([
    ["a time limit too", { budget: new Budget({ limits: { cost, time: 3_600_000 } }) }],
    ["a request limit too", { budget: new Budget({ limits: { cost, requests: 9 } }) }],
    ["a rounds limit too", { budget: alone(), rounds: 3 }],
    ["no cost limit", {}],
  ])("does nothing in a loop with %s", async (_name, o) => {
    const l = running(o);
    await model(l.budget).ask(reply({ cost: 0 }));
    expect([l.ledger.blocked, l.stops]).toEqual([undefined, []]);
  });

  it("does nothing for a key task that cost nothing, which is no request", () => {
    const l = running({ budget: alone() });
    l.ledger.aside("t1", 5)({ usd: 0 });
    expect([l.ledger.blocked, l.stops]).toEqual([undefined, []]);
  });

  it("goes by the limits in force as the request settles, not by those it was sent under", () => {
    const l = running({ budget: new Budget({ limits: { cost, requests: 9 } }) });
    const [a, b] = [l.ledger.sent(false), l.ledger.sent(false)];
    l.ledger.settled(a, [{ usd: 0 }]);
    expect(l.stops).toEqual([]);
    l.budget.set("requests", undefined);
    l.ledger.settled(b, [{ usd: 0 }]);
    expect(l.stops).toEqual(["free"]);
  });

  it("keeps the failed write as the reason when that request's last row cannot be written", () => {
    const l = running({ budget: alone() });
    const id = l.ledger.sent(false);
    l.fail.add("settled");
    l.ledger.settled(id, [{ usd: 0 }]);
    expect(l.stops).toEqual(["notWritten"]);
  });
});
