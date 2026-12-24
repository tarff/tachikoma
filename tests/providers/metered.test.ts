import { describe, expect, it } from "vitest";
import { Budget, BudgetRefusal, UNITS_PER_DOLLAR, usageUnits } from "../../src/core/budget.js";
import { inLoop, type LoopContext } from "../../src/core/loopContext.js";
import { Ledger, LedgerBlocked } from "../../src/core/loopLedger.js";
import type { CompletionRequest, Turn } from "../../src/core/types.js";
import { Meter, type Meterable } from "../../src/providers/metered.js";
import { PRICES } from "../../src/providers/pricing.js";

// Release 12a plan, step 9: the request meter. A hand-written `fetch` stand-in and a stand-in for an adapter's work over
// an SDK; no SDK and no network. The checks file's section 2 lists no error as not billed for Anthropic or OpenRouter,
// so no test here can put an error on a free list. Every limit, count, status and charge below is a test fixture (the
// plan's A17), not a product setting.

const req: CompletionRequest = { system: "s", messages: [], tools: [] };
const usage = (input: number, output: number, cacheRead = 0, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite });
const reply = (extra: Partial<Turn> = {}): Turn => ({ parts: [{ type: "text", text: "hi" }], usage: usage(1000, 200, 300, 40), ...extra });
const OPUS = "anthropic:claude-opus-5-5";
const SONNET = "anthropic:claude-sonnet-5-5";
const priced = (model: string, u: Turn["usage"]) => usageUnits(PRICES[model]!, u)!;

// What the stand-in fetch answers for one attempt: a status with an empty body, a reply as a success's JSON body, or
// an error thrown as a dropped connection would be.
type Answer = number | Turn | Error;

// A fetch stand-in that answers each URL's attempts in order from its own list, and counts what was sent.
function fakeFetch(answers: Record<string, Answer[]>) {
  const sent: string[] = [];
  const fetch = async (input: string | URL | Request): Promise<Response> => {
    const url = String(input);
    sent.push(url);
    const a = answers[url]!.shift()!;
    if (a instanceof Error) throw a;
    if (typeof a === "number") return new Response(`{"error":"status ${a}"}`, { status: a });
    return new Response(JSON.stringify(a), { status: 200 });
  };
  return { fetch: fetch as typeof globalThis.fetch, sent };
}

// A stand-in for an adapter's work over an SDK: up to `tries` attempts, each through `fetch` with the call's signal. An
// error status or a thrown fetch is tried again after `pause()`, as the SDKs' own retries are; the last one is thrown.
// A success status's body is read by `read`, by default as the reply's JSON.
function sdk(
  fetch: typeof globalThis.fetch,
  o: { url?: string; tries?: number; pause?: () => Promise<void>; read?: (res: Response, signal: AbortSignal) => Promise<Turn> } = {},
) {
  const { url = "https://api.test/v1", tries = 3, pause = async () => {}, read = async (res: Response) => JSON.parse(await res.text()) as Turn } = o;
  return async (r: CompletionRequest): Promise<Turn> => {
    const signal = r.signal!;
    for (let i = 1; ; i++) {
      if (signal.aborted) throw new Error("the SDK saw its signal aborted");
      let res: Response;
      try {
        res = await fetch(url, { method: "POST", signal });
      } catch (e) {
        if (signal.aborted || i >= tries) throw e;
        await pause();
        continue;
      }
      if (!res.ok) {
        const body = await res.text(); // the SDK still reads the error's body in full
        if (i >= tries) throw new Error(`status ${res.status}: ${body}`);
        await pause();
        continue;
      }
      return read(res, signal);
    }
  };
}

// A read that never finishes on its own: it says when it has begun, then fails with `error` once its signal aborts.
function stalled(error: Error) {
  let begun!: () => void;
  const started = new Promise<void>((r) => (begun = r));
  const read = (_res: Response, signal: AbortSignal) =>
    new Promise<Turn>((_, reject) => {
      signal.addEventListener("abort", () => reject(error));
      begun();
    });
  return { started, read };
}

// A controller that records what it is told, in order, and passes each to a real one.
function recorded(b: Budget) {
  const log: string[] = [];
  const m: Meterable = {
    get signal() {
      return b.signal;
    },
    takeRequest: (o) => {
      log.push("take");
      b.takeRequest(o);
    },
    work: () => {
      log.push("work");
      const end = b.work();
      return () => {
        log.push("end");
        end();
      };
    },
    settle: (c) => {
      log.push(`settle ${JSON.stringify(c)}`);
      b.settle(c);
    },
    snapshot: () => b.snapshot(),
    stopRefusal: (optional) => b.stopRefusal(optional),
    ledger: undefined,
  };
  return { m, log };
}

const URL1 = "https://api.test/v1";

describe("Meter: requests", () => {
  it("takes one request for one attempt", async () => {
    const b = new Budget();
    const f = fakeFetch({ [URL1]: [reply()] });
    const meter = new Meter(b, OPUS, f.fetch);
    await meter.run(req, sdk(meter.fetch));
    expect(b.snapshot().requests.used).toBe(1);
    expect(f.sent).toHaveLength(1);
  });

  it("takes three requests for three attempts", async () => {
    const b = new Budget();
    const f = fakeFetch({ [URL1]: [529, new Error("dropped"), reply()] });
    const meter = new Meter(b, OPUS, f.fetch);
    await meter.run(req, sdk(meter.fetch));
    expect(b.snapshot().requests.used).toBe(3);
    expect(f.sent).toHaveLength(3);
  });

  it("refuses the second attempt with one request left, sends nothing, and throws the refusal", async () => {
    const b = new Budget({ limits: { requests: 1 } });
    const f = fakeFetch({ [URL1]: [500, reply()] });
    const meter = new Meter(b, OPUS, f.fetch);
    const err = await meter.run(req, sdk(meter.fetch)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BudgetRefusal);
    expect(err).toMatchObject({ reason: "requests", refused: "request", optional: false });
    expect(f.sent).toHaveLength(1);
    expect(b.snapshot().requests.used).toBe(1);
  });

  it("marks the refusal of an optional request as optional", async () => {
    const b = new Budget({ limits: { requests: 1 } });
    b.takeRequest();
    const f = fakeFetch({ [URL1]: [reply()] });
    const meter = new Meter(b, OPUS, f.fetch);
    const err = await meter.run({ ...req, optional: true }, sdk(meter.fetch)).catch((e: unknown) => e);
    expect(err).toMatchObject({ reason: "requests", refused: "request", optional: true });
    expect(f.sent).toHaveLength(0);
  });

  it("counts nothing for an attempt outside a wrapped call", async () => {
    const b = new Budget({ limits: { requests: 1 } });
    const f = fakeFetch({ [URL1]: [reply(), reply()] });
    const meter = new Meter(b, OPUS, f.fetch);
    await meter.fetch(URL1);
    await meter.fetch(URL1);
    expect(f.sent).toHaveLength(2);
    expect(b.snapshot().requests.used).toBe(0);
  });

  it("counts two calls at once on one fetch each on its own", async () => {
    const b = new Budget();
    const [a, c] = [reply({ usage: usage(1000, 10) }), reply({ usage: usage(50, 2000) })];
    const f = fakeFetch({ "https://api.test/a": [a], "https://api.test/b": [c] });
    const meter = new Meter(b, OPUS, f.fetch);
    let sendFirst!: () => void;
    const firstMaySend = new Promise<void>((r) => (sendFirst = r));
    let readSecond!: () => void;
    const secondMayRead = new Promise<void>((r) => (readSecond = r));
    let secondSent!: () => void;
    const secondReading = new Promise<void>((r) => (secondSent = r));
    // The first call sends only once the second has been sent and is reading its reply; the second's reply is read
    // only after the first has been sent.
    const first = meter.run(req, async (r) => (await firstMaySend, sdk(meter.fetch, { url: "https://api.test/a" })(r)));
    const second = meter.run(req, sdk(meter.fetch, { url: "https://api.test/b", read: async (res) => (secondSent(), await secondMayRead, JSON.parse(await res.text()) as Turn) }));
    await secondReading;
    sendFirst();
    await first;
    readSecond();
    await second;
    expect(b.snapshot()).toMatchObject({ requests: { used: 2 }, cost: { used: priced(OPUS, a.usage) + priced(OPUS, c.usage) }, unknown: 0 });
  });
});

describe("Meter: settling", () => {
  it("settles a thrown fetch as unknown before the next attempt is checked, which a dollar-only run then refuses", async () => {
    const b = new Budget({ limits: { cost: UNITS_PER_DOLLAR } });
    const f = fakeFetch({ [URL1]: [new Error("dropped"), reply()] });
    const meter = new Meter(b, OPUS, f.fetch);
    const err = await meter.run(req, sdk(meter.fetch)).catch((e: unknown) => e);
    expect(err).toMatchObject({ reason: "unknown", refused: "request" });
    expect(err).toBeInstanceOf(BudgetRefusal);
    expect(f.sent).toHaveLength(1);
    expect(b.snapshot()).toMatchObject({ requests: { used: 1 }, unknown: 1 });
  });

  it("settles each error status from Anthropic and OpenRouter as unknown (section 2 lists none as not billed)", async () => {
    for (const id of [OPUS, "openrouter:anthropic/claude-haiku-5.5"]) {
      for (const status of [400, 429, 500, 529]) {
        const b = new Budget();
        const f = fakeFetch({ [URL1]: [status] });
        const meter = new Meter(b, id, f.fetch);
        const err = await meter.run(req, sdk(meter.fetch, { tries: 1 })).catch((e: unknown) => e);
        // The error's body came through whole for the SDK to read.
        expect(err).toMatchObject({ message: `status ${status}: {"error":"status ${status}"}` });
        expect(b.snapshot(), `${id} ${status}`).toMatchObject({ requests: { used: 1 }, cost: { used: 0 }, unknown: 1 });
      }
    }
  });

  it("settles a success status followed by a failure once, as unknown", async () => {
    const b = new Budget();
    const { m, log } = recorded(b);
    const f = fakeFetch({ [URL1]: [reply()] });
    const meter = new Meter(m, OPUS, f.fetch);
    const cut = new Error("body cut short");
    const err = await meter.run(req, sdk(meter.fetch, { read: async () => Promise.reject(cut) })).catch((e: unknown) => e);
    expect(err).toBe(cut);
    expect(log).toEqual(["take", "work", 'settle "unknown"', "end"]);
    expect(b.snapshot()).toMatchObject({ requests: { used: 1 }, unknown: 1 });
  });

  it("settles a second success-status attempt's predecessor as having no reply before the second is checked", async () => {
    const b = new Budget();
    const { m, log } = recorded(b);
    const f = fakeFetch({ [URL1]: [reply(), reply()] });
    const meter = new Meter(m, OPUS, f.fetch);
    await meter.run(req, async (r) => {
      await meter.fetch(URL1, { signal: r.signal! });
      const res = await meter.fetch(URL1, { signal: r.signal! });
      return JSON.parse(await res.text()) as Turn;
    });
    expect(log).toEqual(["take", "work", 'settle "unknown"', "end", "take", "work", `settle {"units":${priced(OPUS, reply().usage)}}`, "end"]);
  });

  // Each outcome a call can have: a reply, a dropped connection, an error status, a success status then a failure,
  // and the caller's own abort while the reply is read.
  async function outcomes(id: string, m: Meterable) {
    const runs: [Answer[], Parameters<typeof sdk>[1]][] = [
      [[reply({ cost: 0.5 })], {}],
      [[new Error("dropped")], { tries: 1 }],
      [[503], { tries: 1 }],
      [[reply()], { read: async () => Promise.reject(new Error("cut")) }],
    ];
    for (const [answers, o] of runs) {
      const f = fakeFetch({ [URL1]: answers });
      const meter = new Meter(m, id, f.fetch);
      await meter.run(req, sdk(meter.fetch, o)).catch(() => {});
    }
    const f = fakeFetch({ [URL1]: [reply()] });
    const meter = new Meter(m, id, f.fetch);
    const caller = new AbortController();
    const s = stalled(new Error("cancelled"));
    const call = meter.run({ ...req, signal: caller.signal }, sdk(meter.fetch, { read: s.read })).catch(() => {});
    await s.started;
    caller.abort();
    await call;
  }

  it("settles every outcome of an ollama: call at $0, never unknown", async () => {
    const b = new Budget();
    const { m, log } = recorded(b);
    await outcomes("ollama:llama3", m);
    expect(log.filter((l) => l.startsWith("settle"))).toEqual(Array(5).fill('settle {"units":0}'));
    expect(b.snapshot()).toMatchObject({ requests: { used: 5 }, cost: { used: 0 }, unknown: 0 });
  });

  // Release 12c plan, step 23: llamacpp as ollama, under the bare name too, whose kind is the whole name.
  it.each(["llamacpp", "llamacpp:qwen3.gguf"])("settles every outcome of a %s call at no cost, never unknown", async (id) => {
    const b = new Budget();
    const { m, log } = recorded(b);
    await outcomes(id, m);
    expect(log.filter((l) => l.startsWith("settle"))).toEqual(Array(5).fill('settle {"units":0}'));
    expect(b.snapshot()).toMatchObject({ requests: { used: 5 }, cost: { used: 0 }, unknown: 0 });
  });

  it("settles no outcome of a chatgpt: call at all", async () => {
    const b = new Budget();
    const { m, log } = recorded(b);
    await outcomes("chatgpt:gpt-5", m);
    expect(log.filter((l) => l.startsWith("settle"))).toEqual([]);
    expect(log.filter((l) => l === "work")).toHaveLength(5);
    expect(log.filter((l) => l === "end")).toHaveLength(5);
    expect(b.snapshot()).toMatchObject({ requests: { used: 5 }, cost: { used: 0 }, unknown: 0 });
  });

  it("takes a reply's reported cost as its charge, zero included", async () => {
    for (const usd of [0.0000054, 0]) {
      const b = new Budget();
      const f = fakeFetch({ [URL1]: [reply({ cost: usd })] });
      const meter = new Meter(b, "openrouter:anthropic/claude-haiku-5.5", f.fetch);
      await meter.run(req, sdk(meter.fetch));
      const ref = new Budget();
      ref.settle({ usd });
      expect(b.snapshot()).toMatchObject({ cost: { used: ref.snapshot().cost.used }, unknown: 0 });
    }
  });

  // On a listed model, so a fall-back to pricing the usage would show as dollars (step 9 review, answers.md item 30).
  it("counts a reply's invalid reported cost as unknown, not priced from its usage", async () => {
    for (const usd of [Number.NaN, -1, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, "0.5"]) {
      const b = new Budget();
      const f = fakeFetch({ [URL1]: [reply()] });
      const meter = new Meter(b, OPUS, f.fetch);
      // JSON has no NaN or infinity, so the stand-in hands the reply over itself.
      await meter.run(req, sdk(meter.fetch, { read: async () => reply({ cost: usd as number }) }));
      expect(b.snapshot(), String(usd)).toMatchObject({ cost: { used: 0 }, unknown: 1 });
    }
  });

  it("prices a reply by its usage at the asked model's rates when it reports no cost", async () => {
    const b = new Budget();
    const f = fakeFetch({ [URL1]: [reply()] });
    const meter = new Meter(b, OPUS, f.fetch);
    await meter.run(req, sdk(meter.fetch));
    expect(b.snapshot()).toMatchObject({ cost: { used: priced(OPUS, reply().usage) }, unknown: 0 });
  });

  it("prices a reply another model served at that model's rates, and one served by an unlisted model as unknown", async () => {
    const b = new Budget();
    const f = fakeFetch({ [URL1]: [reply({ servedBy: SONNET })] });
    const meter = new Meter(b, OPUS, f.fetch);
    await meter.run(req, sdk(meter.fetch));
    expect(priced(SONNET, reply().usage)).not.toBe(priced(OPUS, reply().usage));
    expect(b.snapshot()).toMatchObject({ cost: { used: priced(SONNET, reply().usage) }, unknown: 0 });

    const b2 = new Budget();
    const f2 = fakeFetch({ [URL1]: [reply({ servedBy: "anthropic:claude-not-listed" })] });
    const meter2 = new Meter(b2, OPUS, f2.fetch);
    await meter2.run(req, sdk(meter2.fetch));
    expect(b2.snapshot()).toMatchObject({ cost: { used: 0 }, unknown: 1 });
  });

  it("prices each declined attempt by its own model, and counts one of unknown price, or an unlisted model, as unknown", async () => {
    const d = usage(500, 30, 0, 100);
    const turn = reply({
      servedBy: SONNET,
      declined: [
        { provider: OPUS, usage: d, priceKnown: true },
        { provider: OPUS, usage: usage(500, 0), priceKnown: false },
        { provider: "anthropic:unknown", usage: d, priceKnown: true },
      ],
    });
    const b = new Budget();
    const f = fakeFetch({ [URL1]: [turn] });
    const meter = new Meter(b, OPUS, f.fetch);
    await meter.run(req, sdk(meter.fetch));
    expect(b.snapshot()).toMatchObject({ requests: { used: 1 }, cost: { used: priced(OPUS, d) + priced(SONNET, turn.usage) }, unknown: 2 });
  });

  it("throws the refusal and settles once when the controller's stop signal aborts mid-call", async () => {
    const b = new Budget({ limits: { cost: UNITS_PER_DOLLAR } });
    const { m, log } = recorded(b);
    const f = fakeFetch({ [URL1]: [reply()] });
    const meter = new Meter(m, OPUS, f.fetch);
    const s = stalled(new Error("aborted by the SDK"));
    const call = meter.run(req, sdk(meter.fetch, { read: s.read })).catch((e: unknown) => e);
    await s.started;
    b.settle({ usd: 2 }); // money runs out elsewhere: a hard stop
    const err = await call;
    expect(err).toBeInstanceOf(BudgetRefusal);
    expect(err).toMatchObject({ reason: "cost", refused: "request" });
    expect(log).toEqual(["take", "work", 'settle "unknown"', "end"]);
    expect(b.snapshot().unknown).toBe(1);
  });

  // Step 9 review, answers.md item 30: the stop reported its limit, so the refusal of a call it cut off does not say it
  // again; a later call the user asks for, refused by the stop still in force, is said again (A9).
  it("says the limit once for a call the stop cut off, and again for a later call refused by the stop", async () => {
    const b = new Budget({ limits: { cost: UNITS_PER_DOLLAR } });
    const hits: string[] = [];
    b.onHit((r) => hits.push(r));
    const f = fakeFetch({ [URL1]: [reply()] });
    const meter = new Meter(b, OPUS, f.fetch);
    const s = stalled(new Error("aborted by the SDK"));
    const call = meter.run(req, sdk(meter.fetch, { read: s.read })).catch((e: unknown) => e);
    await s.started;
    b.settle({ usd: 2 }); // another reply settles the last dollars: a hard stop, reported once
    const cut = await call;
    expect(cut).toBeInstanceOf(BudgetRefusal);
    expect(hits).toEqual(["cost"]);
    b.userRefused(cut as BudgetRefusal);
    expect(hits).toEqual(["cost"]);

    const later = await meter.run(req, sdk(meter.fetch)).catch((e: unknown) => e);
    expect(later).toMatchObject({ reason: "cost", refused: "request" });
    b.userRefused(later as BudgetRefusal);
    expect(hits).toEqual(["cost", "cost"]);
  });

  it("throws what the adapter threw and settles once when the caller aborts", async () => {
    const b = new Budget();
    const { m, log } = recorded(b);
    const f = fakeFetch({ [URL1]: [reply()] });
    const meter = new Meter(m, OPUS, f.fetch);
    const caller = new AbortController();
    const thrown = new Error("cancelled by the user");
    const s = stalled(thrown);
    const call = meter.run({ ...req, signal: caller.signal }, sdk(meter.fetch, { read: s.read })).catch((e: unknown) => e);
    await s.started;
    caller.abort();
    expect(await call).toBe(thrown);
    expect(log).toEqual(["take", "work", 'settle "unknown"', "end"]);
  });

  it("does not settle again when the controller's settle throws after recording the charge (answers.md item 26 (b))", async () => {
    const b = new Budget();
    const { m, log } = recorded(b);
    const broken = new Error("clock broke");
    const settle = m.settle;
    m.settle = (c) => {
      settle(c);
      throw broken;
    };
    const f = fakeFetch({ [URL1]: [reply()] });
    const meter = new Meter(m, OPUS, f.fetch);
    expect(await meter.run(req, sdk(meter.fetch)).catch((e: unknown) => e)).toBe(broken);
    expect(log).toEqual(["take", "work", `settle {"units":${priced(OPUS, reply().usage)}}`, "end"]);
  });

  it("lets a controller's error out of the call when it cannot take a request, sending nothing", async () => {
    const b = new Budget();
    const broken = new Error("clock broke");
    const m: Meterable = { ...recorded(b).m, takeRequest: () => { throw broken; } };
    const f = fakeFetch({ [URL1]: [reply()] });
    const meter = new Meter(m, OPUS, f.fetch);
    expect(await meter.run(req, sdk(meter.fetch)).catch((e: unknown) => e)).toBe(broken);
    expect(f.sent).toHaveLength(0);
  });
});

describe("Meter: working time", () => {
  it("reports each attempt as work from its sending to its settling, and nothing while the SDK waits to retry", async () => {
    const b = new Budget();
    const { m, log } = recorded(b);
    const f = fakeFetch({ [URL1]: [500, reply()] });
    const meter = new Meter(m, OPUS, f.fetch);
    let waiting!: () => void;
    const paused = new Promise<void>((r) => (waiting = r));
    let resume!: () => void;
    const resumed = new Promise<void>((r) => (resume = r));
    const call = meter.run(req, sdk(meter.fetch, { pause: () => (waiting(), resumed) }));
    await paused;
    // While the SDK waits, the first attempt is settled and its work ended; the retry is not yet sent.
    expect(log).toEqual(["take", "work", 'settle "unknown"', "end"]);
    resume();
    await call;
    expect(log).toEqual(["take", "work", 'settle "unknown"', "end", "take", "work", `settle {"units":${priced(OPUS, reply().usage)}}`, "end"]);
  });
});

// Release 13a plan, step 5: a budget that carries a loop's ledger. The ledger's rows go into the controller's own log.
describe("Meter: a loop's ledger", () => {
  function ledgered() {
    const { m, log } = recorded(new Budget());
    const ledger = new Ledger({
      add: (row) => log.push(row.row === "settled" ? `settled ${JSON.stringify(row.charges)}` : row.row),
      time: () => 0,
      stop: () => {},
      limits: () => ({}),
    });
    ledger.ready();
    m.ledger = ledger;
    const meter = (answers: Answer[], id = OPUS) => {
      const f = fakeFetch({ [URL1]: answers });
      return new Meter(m, id, (input, init) => (log.push("fetch"), f.fetch(input, init)));
    };
    return { m, log, ledger, meter };
  }

  it("has the first row written before the request is sent, and the last one before the budget is given the charge", async () => {
    const { log, meter } = ledgered();
    const mt = meter([reply()]);
    await mt.run(req, sdk(mt.fetch));
    const units = priced(OPUS, reply().usage);
    expect(log).toEqual(["take", "work", "sent", "fetch", `settled [${units}]`, `settle {"units":${units}}`, "end"]);
  });

  it("gives a reply with a declined attempt and its own cost one last row with two charges", async () => {
    const { log, meter } = ledgered();
    const d = usage(500, 30);
    const mt = meter([reply({ cost: 0.5, declined: [{ provider: SONNET, usage: d, priceKnown: true }] })]);
    await mt.run(req, sdk(mt.fetch));
    expect(log.filter((l) => l.startsWith("settled"))).toEqual([`settled [${priced(SONNET, d)},${UNITS_PER_DOLLAR / 2}]`]);
  });

  it("gives a failed attempt and its retry two rows each", async () => {
    const { log, meter } = ledgered();
    const mt = meter([new Error("dropped"), 529, reply()]);
    await mt.run(req, sdk(mt.fetch));
    const units = priced(OPUS, reply().usage);
    expect(log.filter((l) => l.startsWith("se") && !l.startsWith("settle "))).toEqual([
      "sent", 'settled ["unknown"]', "sent", 'settled ["unknown"]', "sent", `settled [${units}]`,
    ]);
  });

  it("writes no row for a request the budget refuses, nor for one that belongs to no call", async () => {
    const { m, log, meter } = ledgered();
    const mt = meter([reply()]);
    await mt.fetch(URL1);
    m.takeRequest = () => {
      throw new BudgetRefusal("requests", "request");
    };
    expect(await mt.run(req, sdk(mt.fetch)).catch((e: unknown) => e)).toBeInstanceOf(BudgetRefusal);
    expect(log).toEqual(["fetch"]);
  });

  it("does not send or retry a request its ledger refuses, and gives the working time back", async () => {
    const { log, ledger, meter } = ledgered();
    ledger.block("loopGone");
    const mt = meter([reply()]);
    expect(await mt.run(req, sdk(mt.fetch)).catch((e: unknown) => e)).toBeInstanceOf(LedgerBlocked);
    expect(log).toEqual(["take", "work", "end"]);
  });

  it("writes a request's last row with the ledger its first was written with, whatever the budget carries by then", async () => {
    const { m, log, meter } = ledgered();
    const mt = meter([reply()]);
    await mt.run(req, sdk(mt.fetch, { read: async (res) => ((m.ledger = undefined), JSON.parse(await res.text()) as Turn) }));
    expect(log.filter((l) => l.startsWith("settled"))).toHaveLength(1);
  });
});

// Release 13a plan, part 2c, piece 1 (its D4): the real budget, which gives the ledger of the loop a request is made in.
describe("Meter: a request made inside a loop's work", () => {
  // `send`: one call of `id`'s through a meter on `b`. `loop`: a loop's context on `b`, the kinds of row its ledger wrote
  // and what its stop was told, its limits being the budget's own (the plan's D3).
  const send = async (b: Budget, id = OPUS) => {
    const meter = new Meter(b, id, fakeFetch({ [URL1]: [reply()] }).fetch);
    await meter.run(req, sdk(meter.fetch));
  };
  function loop(b: Budget) {
    const rows: string[] = [];
    const stops: string[] = [];
    const ledger = new Ledger({
      add: (row) => rows.push(row.row),
      time: () => 0,
      stop: (reason) => stops.push(reason),
      limits: () => {
        const { time, requests, cost } = b.snapshot();
        return { time: time.max, requests: requests.max, cost: cost.max };
      },
    });
    ledger.ready();
    const context: LoopContext = { kind: "until", ledger, budget: b };
    return { rows, stops, ledger, context };
  }

  it("writes its two rows to that loop's ledger, and one made outside writes none", async () => {
    const b = new Budget();
    const l = loop(b);
    await send(b);
    expect(l.rows).toEqual([]);
    await inLoop(l.context, () => send(b));
    expect(l.rows).toEqual(["sent", "settled"]);
    await send(b);
    expect([l.rows, b.snapshot().requests.used]).toEqual([["sent", "settled"], 3]);
  });

  it("writes its rows to a ledger set outright on the budget, as -p sets it, not to the loop's it is in", async () => {
    const b = new Budget();
    const [set, l] = [loop(b), loop(b)];
    b.ledger = set.ledger;
    await inLoop(l.context, () => send(b));
    expect([set.rows, l.rows]).toEqual([["sent", "settled"], []]);
    b.ledger = undefined;
    await inLoop(l.context, () => send(b));
    expect([set.rows, l.rows]).toEqual([["sent", "settled"], ["sent", "settled"]]);
  });

  it("writes no row when it is another budget's, made inside the loop's work", async () => {
    const l = loop(new Budget());
    const other = await inLoop(l.context, async () => {
      const made = new Budget();
      await send(made);
      return made;
    });
    expect([l.rows, other.snapshot().requests.used]).toEqual([[], 1]);
  });

  it("blocks the loop's ledger by costing nothing under a cost limit alone, and one made outside does not", async () => {
    const b = new Budget({ limits: { cost: UNITS_PER_DOLLAR } });
    const l = loop(b);
    await send(b, "ollama:llama3");
    expect([l.ledger.blocked, l.stops]).toEqual([undefined, []]);
    await inLoop(l.context, () => send(b, "ollama:llama3"));
    expect([l.ledger.blocked, l.stops]).toEqual(["free", ["free"]]);
    // The loop's next one is refused; one made outside still goes.
    expect(await inLoop(l.context, () => send(b)).catch((e: unknown) => e)).toBeInstanceOf(LedgerBlocked);
    await send(b);
    expect(l.rows).toEqual(["sent", "settled"]);
  });
});
