import { AsyncLocalStorage } from "node:async_hooks";
import { type Budget, BudgetRefusal, usageUnits } from "../core/budget.js";
import type { Ledger } from "../core/loopLedger.js";
import type { CompletionRequest, Turn, Usage } from "../core/types.js";
import { ratesFor } from "./pricing.js";

// The request meter (release 12a plan, step 9; the plan's section 5): what sits between an adapter and the network.
// Each complete() call runs inside `run`; each HTTP attempt the SDK makes for that call passes through `fetch`, takes a
// request from the budget first, and is settled exactly once before the next attempt is checked. An attempt is tied to
// its call through AsyncLocalStorage, since one provider object runs several calls at once; one that belongs to no
// call (Anthropic's token count, a model lookup made outside complete()) passes straight through, uncounted.

// Errors a provider's documentation says are not billed, as HTTP statuses, by provider: none.
// docs/plans/2026-12-09-tachikoma-release-12a-checks.md, section 2 (read 2026-12-09), found no page from Anthropic or
// OpenRouter that says any error status, or any error type in a reply's body, is not billed, so both lists are empty and
// no error's body is read. Other providers were not checked and have no list.
const FREE_STATUSES: Readonly<Record<string, readonly number[]>> = { anthropic: [], openrouter: [] };

// What the meter asks of the budget; a test can hand in a controller that records what it is told.
export type Meterable = Pick<Budget, "signal" | "takeRequest" | "work" | "settle" | "snapshot" | "stopRefusal" | "ledger">;

type Charge = Parameters<Budget["settle"]>[0];

// One attempt, from its sending: the call that ends its working time, whether it is settled, and, in a loop, its row in
// the ledger that wrote it.
interface Attempt {
  settled: boolean;
  end: () => void;
  row?: { ledger: Ledger; id: string };
}

// One complete() call: its own abort, the first error the budget gave it (a refusal, or a clock's error), and the
// attempt that got a success status and is left for `run` to settle.
interface Call {
  abort: AbortController;
  failed?: { error: unknown };
  open?: Attempt;
  optional: boolean;
}

export class Meter {
  readonly fetch: typeof fetch;
  #budget: Meterable;
  #kind: string; // the provider part of the id: "anthropic", "openrouter", "ollama", "llamacpp", "chatgpt" ...
  #calls = new AsyncLocalStorage<Call>();

  // `provider` is the adapter's own "<provider>:<model>" id. `base` is the fetch that really sends, by default the
  // global one as it is when each attempt is sent.
  constructor(
    budget: Meterable,
    readonly provider: string,
    base?: typeof fetch,
  ) {
    this.#budget = budget;
    // The whole id when it has no colon: llamacpp alone (release 12c plan, step 23).
    const colon = provider.indexOf(":");
    this.#kind = colon < 0 ? provider : provider.slice(0, colon);
    this.fetch = (input, init) => this.#fetch(base ?? globalThis.fetch, input, init);
  }

  // Runs one complete() call's work with a signal that aborts when the caller's does, when the budget's stop signal
  // does, or when an attempt is refused. A call the budget refused or stopped throws the refusal, not the SDK's abort;
  // one the caller stopped throws what the work threw.
  async run(req: CompletionRequest, work: (req: CompletionRequest) => Promise<Turn>): Promise<Turn> {
    const call: Call = { abort: new AbortController(), optional: req.optional ?? false };
    // The stop signal is read afresh for each call; why it stopped is taken as it aborts, before anything can lift it.
    const stop = this.#budget.signal;
    let stopped: BudgetRefusal | undefined;
    const onStop = () => (stopped = this.#budget.stopRefusal(call.optional));
    if (stop.aborted) {
      // A stop already in force as the call starts did not cut it off: its refusal is said again, as any later one's is
      // (A9; step 9 review, answers.md item 30).
      const reason = this.#budget.snapshot().blocked;
      stopped = reason === undefined ? undefined : new BudgetRefusal(reason, "request", call.optional);
    } else stop.addEventListener("abort", onStop);
    const signal = AbortSignal.any([call.abort.signal, stop, ...(req.signal ? [req.signal] : [])]);
    try {
      let turn: Turn;
      try {
        turn = await this.#calls.run(call, () => work({ ...req, signal }));
      } catch (err) {
        // An attempt that got a success status and then failed (a body cut short, an error after a stream began, a
        // reply that cannot be read) has no reply.
        if (call.open) this.#settleIn(call, call.open, this.#failed(false));
        this.#throwFailed(call);
        if (stopped !== undefined) throw stopped;
        throw err;
      }
      if (call.open) this.#settleIn(call, call.open, this.#replied(turn));
      this.#throwFailed(call);
      return turn;
    } finally {
      stop.removeEventListener("abort", onStop);
    }
  }

  // An attempt of a call takes a request first (refused: the call is aborted and nothing is sent), is working time
  // from its sending, and is settled here unless it got a success status, which `run` settles with the reply. So a
  // retry is checked against the limits only after the attempt before it is settled.
  async #fetch(base: typeof fetch, input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
    const call = this.#calls.getStore();
    if (!call) return base(input, init);
    // An attempt with a success status that the call went past without a reply is settled as having none.
    if (call.open) this.#settleIn(call, call.open, this.#failed(false));
    this.#throwFailed(call);
    let attempt: Attempt;
    try {
      this.#budget.takeRequest({ optional: call.optional });
      attempt = { settled: false, end: this.#budget.work() };
    } catch (e) {
      this.#fail(call, e);
      throw e;
    }
    // In a loop, its first row is on disk before it is sent (release 13a plan, step 5). Refused, it is not sent, and only
    // its working time is ended: it has no row and no charge.
    const ledger = this.#budget.ledger;
    if (ledger) {
      try {
        attempt.row = { ledger, id: ledger.sent(this.#kind === "chatgpt" || this.#local()) };
      } catch (e) {
        this.#fail(call, e);
        this.#settleIn(call, attempt, []);
        throw e;
      }
    }
    let res: Response;
    try {
      res = await base(input, init);
    } catch (e) {
      this.#settleIn(call, attempt, this.#failed(false));
      this.#throwFailed(call);
      throw e;
    }
    if (res.ok) {
      call.open = attempt;
      return res;
    }
    this.#settleIn(call, attempt, this.#failed(FREE_STATUSES[this.#kind]?.includes(res.status) ?? false));
    this.#throwFailed(call);
    return res;
  }

  // What an attempt with no reply settles as: an Ollama or llama.cpp attempt $0 (it runs locally; release 12c plan,
  // step 23), a ChatGPT-plan attempt nothing (A1, A4); for the others $0 only for an error on the provider's free list,
  // else one unknown charge.
  #failed(free: boolean): Charge[] {
    if (this.#kind === "chatgpt") return [];
    return this.#local() || free ? [{ units: 0 }] : ["unknown"];
  }

  #local(): boolean {
    return this.#kind === "ollama" || this.#kind === "llamacpp";
  }

  // What a reply settles as: each declined Anthropic fallback attempt in it is its own charge, priced by its own model
  // and usage, or unknown where its price is unknown; the reply itself is the cost it reported (unknown if that is not
  // valid), else, with none reported, its usage priced by the model that served it, else unknown. Ollama, llama.cpp and
  // the ChatGPT plan as for no reply.
  #replied(turn: Turn): Charge[] {
    if (this.#kind === "chatgpt") return [];
    if (this.#local()) return [{ units: 0 }];
    const charges = (turn.declined ?? []).map((d) => (d.priceKnown ? priced(d.provider, d.usage) : ("unknown" as const)));
    // A reported cost that is not a finite number of zero or more is one unknown charge, which settle({ usd }) counts it
    // as; it is not priced from the usage instead (step 9 review, answers.md item 30; the plan's section 7, point 10).
    charges.push(turn.cost !== undefined ? { usd: turn.cost } : priced(turn.servedBy ?? this.provider, turn.usage));
    return charges;
  }

  // Settles an attempt once and ends its working time; a second settle of it does nothing. Every charge is recorded
  // before an error the budget threw (a clock's, after it recorded the charge; answers.md item 26 (b)) ends the call,
  // and the attempt is never settled again for it. In a loop its last row is written before the budget is given them.
  #settleIn(call: Call, attempt: Attempt, charges: Charge[]): void {
    if (attempt.settled) return;
    attempt.settled = true;
    if (call.open === attempt) call.open = undefined;
    attempt.row?.ledger.settled(attempt.row.id, charges);
    for (const c of charges) {
      try {
        this.#budget.settle(c);
      } catch (e) {
        this.#fail(call, e);
      }
    }
    try {
      attempt.end();
    } catch (e) {
      this.#fail(call, e);
    }
  }

  // The budget refused the call or threw: the first such error is the call's, and the call is aborted.
  #fail(call: Call, e: unknown): void {
    call.failed ??= { error: e };
    call.abort.abort();
  }

  // Throws the call's error from the budget, if it has one.
  #throwFailed(call: Call): void {
    if (call.failed) throw call.failed.error;
  }
}

// A usage at `model`'s list rates, in the budget's units, by the prompt's size as cost() counts it; unknown when the
// model is not in the list.
function priced(model: string, u: Usage): Charge {
  const rates = ratesFor(model, u.input + u.cacheRead + u.cacheWrite);
  const units = rates && usageUnits(rates, u);
  return units === undefined ? "unknown" : { units };
}
