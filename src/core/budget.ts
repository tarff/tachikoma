import { hasPrice, PRICES, PRICES_BY_PROMPT, type Rates } from "../providers/pricing.js";
import { loopNow } from "./loopContext.js";
import type { Ledger } from "./loopLedger.js";
import type { LimitsSet } from "./loopRules.js";
import type { Usage } from "./types.js";

// The budget controller (release 12a plan, step 5; the plan's section 5): one per launch. It holds the limits on time,
// model requests and dollars, and the counts against them, and answers synchronously whether a request may be sent or
// new work may start, so two askers can never both get the last request. It knows no words and no bus: callers turn
// its reasons into lines, and its reports into events. Time (step 6) counts working time or wall-clock time, chosen when
// the controller is made, and a timer runs the hard stop when the time limit runs out.

export type LimitKind = "time" | "requests" | "cost";
// How the time limit counts: only while Tachikoma works (the plan's A14), or all the time since the controller was made.
export type TimeCounts = "working" | "wall";
// What blocks work: a limit run out, the unknown path (a charge not reported, in a run whose only limit is dollars), or
// what is left of the dollar limit set aside for Claude Code tasks on the API key (release 12c plan, step 8), a soft
// block as the requests' is.
export type Reason = LimitKind | "unknown" | "aside";
export type Refused = "request" | "tool" | "subagent" | "command" | "hook";

// The budget's refusal: its own class, so every catch on a path that asks the budget can tell it from other errors
// (the plan's section 4). An optional request's refusal (the lesson question, the skill offer) is marked so.
export class BudgetRefusal extends Error {
  constructor(readonly reason: Reason, readonly refused: Refused, readonly optional = false) {
    super(`budget: ${refused} refused (${reason})`);
  }
}

// The first of `ids`, a model empty or left out passed over, that has no price where a dollar limit stands with neither a
// time nor a request limit; undefined otherwise. A loop's rounds limit does not lift it (release 13a plan, part 2a; its C7).
export function unpricedUnderCostAlone(limits: LimitsSet, ids: readonly (string | null | undefined)[]): string | undefined {
  const set = (kind: LimitKind) => (limits[kind] ?? null) !== null;
  if (!set("cost") || set("time") || set("requests")) return undefined;
  return ids.find((id) => id && !hasPrice(id)) ?? undefined;
}

// x (finite, zero or more) as JavaScript writes it, the shortest decimal that reads back as x: digits * 10 ** exp.
function decimal(x: number): { digits: bigint; exp: number } {
  const m = /^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(x))!;
  return { digits: BigInt(m[1]! + (m[2] ?? "")), exp: Number(m[3] ?? 0) - (m[2]?.length ?? 0) };
}

// x's decimal times 10 ** places, rounded up to a whole number, and whether nothing was rounded.
function scaled(x: number, places: number): { whole: bigint; exact: boolean } {
  const { digits, exp } = decimal(x);
  const shift = exp + places;
  if (shift >= 0) return { whole: digits * 10n ** BigInt(shift), exact: true };
  const d = 10n ** BigInt(-shift);
  return digits % d === 0n ? { whole: digits / d, exact: true } : { whole: digits / d + 1n, exact: false };
}

// Dollars are kept as whole numbers of one small unit, never as a running sum of fractions that can drift (the plan's
// step 5). The price list gives each rate in dollars per million tokens as a decimal. Let d be the most decimal places
// any rate in either list is written with (3 today: Haiku 5.5's 0.125 and 0.625). The unit is one dollar over a
// million over 10 ** d, so every rate, as the price of one token, is a whole number of units: the rate times 10 ** d.
const RATES = [...Object.values(PRICES), ...Object.values(PRICES_BY_PROMPT).flatMap((p) => [p.low, p.high])];
const RATE_PLACES = Math.max(0, ...RATES.flatMap((r) => [r.input, r.output, r.cacheRead, r.cacheWrite]).map((x) => -decimal(x).exp));
export const UNITS_PER_DOLLAR = 10 ** (6 + RATE_PLACES);

// A rate in dollars per million tokens as units per token; undefined when it is not a whole number of units.
export function rateUnits(rate: number): number | undefined {
  if (!Number.isFinite(rate) || rate < 0) return undefined;
  const s = scaled(rate, RATE_PLACES);
  return s.exact && s.whole <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(s.whole) : undefined;
}

// A usage at a model's list rates, in units, exactly; undefined when a rate is not a whole number of units.
export function usageUnits(rates: Rates, u: Usage): number | undefined {
  const [i, o, r, w] = [rates.input, rates.output, rates.cacheRead, rates.cacheWrite].map(rateUnits);
  if (i === undefined || o === undefined || r === undefined || w === undefined) return undefined;
  const units = u.input * i + u.output * o + u.cacheRead * r + u.cacheWrite * w;
  return Number.isSafeInteger(units) && units >= 0 ? units : undefined;
}

// A charge in dollars as units, rounded up to the unit (never under-counting); undefined unless it is a finite number of
// zero or more that the program can hold exactly.
function dollarUnits(usd: unknown): number | undefined {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) return undefined;
  const whole = scaled(usd, 6 + RATE_PLACES).whole;
  return whole <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(whole) : undefined;
}

// One charge: dollars a reply reported, units priced from the list, or "unknown".
export type Charge = { usd: unknown } | { units: number } | "unknown";

// What the budget counts for a charge, in units: "unknown" for one that is not a finite number of zero or more. Shared
// with a loop's record, so the record holds exactly what the budget counted (release 13a plan, step 2).
export function chargeUnits(charge: Charge): number | "unknown" {
  const units =
    charge === "unknown" ? undefined
    : "units" in charge ? (Number.isSafeInteger(charge.units) && charge.units >= 0 ? charge.units : undefined)
    : dollarUnits(charge.usd);
  return units ?? "unknown";
}

// What the budget counts for a key task's end, shared as chargeUnits is: a reported cost's units; nothing (undefined)
// when it never started; for a lost cost, or one that is not a finite number of zero or more, the whole sum set aside
// (`cap`), `counted` saying it is remembered as not reported, or "unknown" with no cap.
export function keyEndUnits(how: ClaudeEnd, cap: number | undefined): { units: number; counted: boolean } | "unknown" | undefined {
  const units = typeof how === "object" ? dollarUnits(how.usd) : undefined;
  if (units !== undefined) return { units, counted: false };
  if (how === "never started") return undefined; // nothing can have been spent
  return cap === undefined ? "unknown" : { units: cap, counted: true };
}

// A limit must be a safe whole number of its unit above 0 (the plan's A12, as step 7's parsers require); anything else
// would lift a block or never run out (step 5 review, finding 2).
function checkLimit(kind: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`budget: the ${kind} limit must be a whole number above 0 (got ${value})`);
}

// An amount already used must be a safe whole number of its unit, zero or more.
function checkUsed(kind: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`budget: the ${kind} already used must be a whole number of 0 or more (got ${value})`);
}

// Node's longest timer: a delay above 2,147,483,647 ms is not honoured (Node's timers documentation), so a deadline
// further off is reached by re-arming (the plan's step 6).
export const LONGEST_TIMER = 2_147_483_647;

// Amounts already used when a controller is made, for a loop carried on (release 13a plan, step 2), as a snapshot gives
// them: `units` has the sums in `counted` in it already.
export interface BudgetUsed {
  requests: number;
  units: number;
  unknown: number; // charges not reported
  time: number; // milliseconds
  counted: { id: string; units: number }[]; // whole sums counted for key tasks whose cost was not reported
}

export interface BudgetOptions {
  // Each limit unset unless given: time in milliseconds, requests as a count, cost in units (UNITS_PER_DOLLAR a dollar).
  limits?: Partial<Record<LimitKind, number>>;
  counts?: TimeCounts; // working time unless given (the design's default)
  now?: () => number; // milliseconds; for tests
  // When the launch started, on `now`'s clock: wall-clock time runs from it (the design: "Wall-clock time runs from
  // launch"; step 13's review, answers.md item 32). When the controller is made unless given.
  start?: number;
  used?: BudgetUsed; // every count starts at zero unless given
  // For tests; by default Node's own, the timer unref'd so it never keeps a finished `-p` run alive.
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

// For display: each limit's used figure and its maximum (undefined when unset), in the units of BudgetOptions; how
// many charges were not reported; and what blocks new work now, if anything.
export interface BudgetSnapshot {
  time: { used: number; max: number | undefined };
  requests: { used: number; max: number | undefined };
  cost: { used: number; max: number | undefined };
  unknown: number;
  blocked: Reason | undefined;
  // Release 12c plan, step 8: the sums set aside for running key tasks, by task id; the whole sums counted for key tasks
  // whose cost was not reported; whether a key task, and one with no cap, is running. The controller always gives them;
  // a snapshot written by hand may leave them out.
  aside?: { id: string; units: number }[];
  counted?: { id: string; units: number }[];
  keyRunning?: boolean;
  uncappedRunning?: boolean;
}

// A Claude Code task (release 12c plan, step 8): its form, on the user's Claude plan or on the API key.
export type ClaudeForm = "plan" | "key";
// W98j's figures: what is spent, all that is set aside, and for which tasks, in units.
export interface KeyShort {
  spent: number;
  aside: number;
  tasks: string[];
}
// How a Claude Code task ended: with the cost it reported, never started (so nothing can have been spent), or lost (its
// cost never came).
export type ClaudeEnd = { usd: unknown } | "never started" | "lost";
// A Claude Code task's start: refused for W98e (a limit set and no time limit) or for W98j (nothing left of the dollar
// limit), or gone ahead, with a key task's money cap (none for a plan task, or with no dollar limit) and the call that
// ends it, once.
export type ClaudeStart =
  | { refused: "time" }
  | ({ refused: "money" } & KeyShort)
  | { cap: number | undefined; end: (how: ClaudeEnd) => void };
// A /budget change that would break a running key task's rules (W110), and the task to name.
export type KeyBreak =
  | { rule: "lower"; id: string; aside: number; least: number; spent: number; allAside: number }
  | { rule: "uncapped" | "costTime" | "time" | "requests"; id: string };

const HARD: readonly Reason[] = ["time", "cost"];
const sum = (a: { units: number }[]) => a.reduce((n, x) => n + x.units, 0);

export class Budget {
  readonly counts: TimeCounts;
  #ledger: Ledger | undefined; // set outright, as -p does
  #limits: Partial<Record<LimitKind, number>>;
  #now: () => number;
  #setTimer: (fn: () => void, ms: number) => unknown;
  #clearTimer: (timer: unknown) => void;
  #timer: unknown; // armed while the clock runs and the time limit has not run out
  #start: number;
  #lastTime = 0; // time used at the clock's last good reading
  // Working time (A14): what is working now, the time worked before the clock last started, and when it started.
  #turns = 0; // the lead's turns
  #waits = 0; // things of the lead's doing nothing but wait for a subagent
  #works = 0; // background commands, hooks' commands and requests' attempts
  #subagents = new Set<string>(); // subagents with a place, by id
  #questions = new Map<string | undefined, number>(); // questions open for the user, by subagent id (the lead's: undefined)
  #ownWaits = new Map<string, number>(); // a subagent's own waits for its own subagents, by its id (release 12b)
  #lockHolders = new Map<string, string>(); // the subagent holding each folder's merge lock, by folder (answer 78)
  #lockWaits = new Map<string, string>(); // the folder whose merge lock each subagent waits for, by its id
  #worked = 0;
  #since: number | undefined; // when the working-time clock last started, while it runs
  #stopping = false; // a hard stop's stoppers and abort are running
  #requests = 0;
  #units = 0;
  #unknown = 0;
  // Running key tasks, one hold per start (an id may repeat): its id and the sum set aside, none with no cap.
  #keys = new Set<{ id: string; cap: number | undefined }>();
  #counted: { id: string; units: number }[] = []; // whole sums counted for key tasks whose cost was not reported
  #stop = new AbortController();
  #stopped = false; // a hard stop has been carried out and is still in force
  #named: Reason | undefined; // the first limit that stopped or refused work, while it still blocks
  #reported = new Set<Reason>(); // limits whose hit was reported since they were last changed
  #reportedBy = new WeakSet<BudgetRefusal>(); // refusals that reported their limit's hit
  #stoppers = new Set<() => unknown>();
  #hits = new Set<(reason: Reason) => void>();
  #changes = new Set<() => void>();
  #faults = new Set<(e: unknown) => void>();

  constructor(o: BudgetOptions = {}) {
    for (const [kind, value] of Object.entries(o.limits ?? {})) if (value !== undefined) checkLimit(kind, value);
    const used = o.used ?? { requests: 0, units: 0, unknown: 0, time: 0, counted: [] };
    for (const kind of ["requests", "units", "unknown", "time"] as const) checkUsed(kind, used[kind]);
    for (const c of used.counted) checkUsed("counted units", c.units);
    this.#limits = { ...o.limits };
    this.#requests = used.requests;
    this.#units = used.units;
    this.#unknown = used.unknown;
    this.#counted = [...used.counted];
    this.#worked = this.#lastTime = used.time;
    this.counts = o.counts ?? "working";
    this.#now = o.now ?? (() => Date.now());
    this.#setTimer = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms).unref());
    this.#clearTimer = o.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
    this.#start = (o.start ?? this.#now()) - used.time; // wall-clock time then has the time already used in it
    this.#arm();
  }

  // A loop's ledger, for every request meter (release 13a plan, step 5); the budget itself never asks it. The one set
  // outright, or else that of the loop the caller is in, when its context is on this budget (part 2c, D4).
  get ledger(): Ledger | undefined {
    if (this.#ledger) return this.#ledger;
    const loop = loopNow();
    return loop?.budget === this ? loop.ledger : undefined;
  }

  set ledger(ledger: Ledger | undefined) {
    this.#ledger = ledger;
  }

  // Working time (A14): each says something has started working, or started to stop or pause the lead's or a
  // subagent's work, and returns the call that ends it (once; a second call does nothing). Wall-clock counting keeps
  // track all the same, to know whether anything is running when the time runs out.
  // A background command, a hook's command, or one attempt of a request, from its sending to its settling.
  work(): () => void {
    return this.#begin(() => this.#works++, () => this.#works--);
  }

  // The lead's turn. It does not count while the lead has a question open, or while something of the lead's only
  // waits for a subagent (`waiting`).
  turn(): () => void {
    return this.#begin(() => this.#turns++, () => this.#turns--);
  }

  // A subagent, by its id, from when it has a place until it ends; it does not count while it has a question open, or
  // while it only waits for subagents of its own (`waiting` with its id).
  subagent(id: string): () => void {
    return this.#begin(() => this.#subagents.add(id), () => this.#subagents.delete(id));
  }

  // A question open for the user: the lead's, or the subagent's whose id is given.
  question(subagent?: string): () => void {
    const add = (n: number) => {
      const left = (this.#questions.get(subagent) ?? 0) + n;
      if (left > 0) this.#questions.set(subagent, left);
      else this.#questions.delete(subagent);
    };
    return this.#begin(() => add(1), () => add(-1));
  }

  // Something of the lead's that does nothing but wait for a subagent: a `delegate` call's wait, or a fork skill's. With
  // an id, that subagent's own form (release 12b plan, step 25; the design, section 6): a writer that does nothing but
  // wait for subagents of its own. It does not count meanwhile, and they count as any subagent does, so its wait counts
  // unless each of them has a question open or still waits for a place.
  waiting(subagent?: string): () => void {
    if (subagent === undefined) return this.#begin(() => this.#waits++, () => this.#waits--);
    const add = (n: number) => {
      const left = (this.#ownWaits.get(subagent) ?? 0) + n;
      if (left > 0) this.#ownWaits.set(subagent, left);
      else this.#ownWaits.delete(subagent);
    };
    return this.#begin(() => add(1), () => add(-1));
  }

  // A folder's merge lock, held by the subagent given (release 12b plan, step 25; answer 78), and a subagent waiting for
  // one. The waiter does not count while the holder has a question open, a guard, as nothing asks with a merge lock held.
  holdsLock(folder: string, subagent: string): () => void {
    return this.#begin(() => this.#lockHolders.set(folder, subagent), () => {
      if (this.#lockHolders.get(folder) === subagent) this.#lockHolders.delete(folder);
    });
  }

  waitsForLock(subagent: string, folder: string): () => void {
    return this.#begin(() => this.#lockWaits.set(subagent, folder), () => this.#lockWaits.delete(subagent));
  }

  // Whether the time clock runs now: wall-clock time always does, working time while something works (A14). The
  // change listeners are told when it starts or stops (the window's once-a-second tick; step 22, answers.md item 50).
  get clockRunning(): boolean {
    return this.counts === "wall" || this.#since !== undefined;
  }

  // Aborts at a hard stop (time or money run out); a fresh one replaces it once no hard stop is in force.
  get signal(): AbortSignal {
    return this.#stop.signal;
  }

  // Takes one request, or throws the refusal: when the requests are used up, at a hard stop, on the unknown path, or
  // while what is left of the dollar limit is set aside (release 12c plan, step 8).
  takeRequest(o: { optional?: boolean } = {}): void {
    this.#ask("request", o.optional ?? false);
    this.#requests++;
    this.#changed();
  }

  // Lets new work start, or throws the refusal: at a hard stop or on the unknown path, and a subagent also when the
  // requests are used up or money is set aside. Tool calls, commands and hooks still start when only the requests have
  // run out (design, section 2), or money is set aside (release 12c plan, step 8). An optional ask refuses the same,
  // reporting nothing, as an optional request's does: the hooks' quiet ask, where the limit's line must not be said
  // (release 12a plan, step 18; answers.md item 39).
  admit(what: Exclude<Refused, "request">, o: { optional?: boolean } = {}): void {
    this.#ask(what, o.optional ?? false);
  }

  // A key task's admission, where a subagent's is asked (release 12c plan, step 8, A21): a subagent's rules, except that
  // money set aside does not refuse it here; its start refuses it then, with W98j.
  admitKey(): void {
    this.#ask("subagent", false, true);
  }

  // The hand-off's look (step 17): W98j's figures when a dollar limit is set and nothing is left of it after spending
  // and every sum set aside, so a key task would get no money; undefined otherwise. It changes nothing.
  keyMoney(): KeyShort | undefined {
    const max = this.#limits.cost;
    const aside = this.#asides();
    if (max === undefined || max - this.#units - sum(aside) > 0) return undefined;
    return { spent: this.#units, aside: sum(aside), tasks: aside.map((a) => a.id) };
  }

  // A Claude Code task's start, right before its run, with no wait inside: refused for W98e when a limit is set and no
  // time limit is, either form; then, when a time, request or cost limit has run out, the existing refusal is thrown, as
  // a key task's admission throws it (the step 8 review, answers.md item 28 (a)); then, a key task under a dollar limit
  // is given all that is left, set aside, or refused with W98j's figures when nothing is; with no dollar limit it runs
  // with no cap. From here a key task counts as running for /budget's rules until its end is called. A plan task sets
  // nothing aside, and its end does nothing. Each start's end lets go only of that start's own hold, though an id
  // repeats (item 28 (b)).
  startClaude(id: string, form: ClaudeForm): ClaudeStart {
    const l = this.#limits;
    if (l.time === undefined && (l.requests !== undefined || l.cost !== undefined)) return { refused: "time" };
    this.admitKey();
    if (form === "plan") return { cap: undefined, end: () => {} };
    const short = this.keyMoney();
    if (short) return { refused: "money", ...short };
    const cap = l.cost === undefined ? undefined : l.cost - this.#units - sum(this.#asides());
    const hold = { id, cap };
    this.#keys.add(hold);
    this.#reported.delete("aside"); // a new set-aside can block anew
    this.#changed();
    let open = true;
    return {
      cap,
      end: (how) => {
        if (!open) return;
        open = false;
        this.#endKey(hold, how);
      },
    };
  }

  // Whether a /budget change, `kind` set to `value` (undefined removes it), would break a running key task's rules, and
  // which task to name (release 12c plan, step 8; the design's section 4; QE's answer 1, answers.md item 8): a dollar
  // limit below spending plus every sum set aside; a dollar limit while a task with no cap runs; removing the time limit
  // while another limit stays; a request limit, or a dollar limit (W110e, after the uncapped rule; Codex review,
  // answers.md item 99), while no time limit is set. A plan task never breaks them.
  keyTaskBreaks(kind: LimitKind, value: number | undefined): KeyBreak | undefined {
    const first = [...this.#keys][0]?.id;
    if (first === undefined) return undefined;
    const l = this.#limits;
    if (kind === "cost" && value !== undefined) {
      const uncapped = [...this.#keys].find((k) => k.cap === undefined);
      if (uncapped) return { rule: "uncapped", id: uncapped.id };
      if (l.time === undefined) return { rule: "costTime", id: first };
      const aside = this.#asides();
      const least = this.#units + sum(aside);
      if (aside[0] && value < least) {
        return { rule: "lower", id: aside[0].id, aside: aside[0].units, least, spent: this.#units, allAside: sum(aside) };
      }
    }
    const other = l.requests !== undefined || l.cost !== undefined;
    if (kind === "time" && value === undefined && other) return { rule: "time", id: first };
    if (kind === "requests" && value !== undefined && l.time === undefined) return { rule: "requests", id: first };
    return undefined;
  }

  // Whether a new turn would be refused now, and why; it reports, names and stops nothing.
  turnRefusal(): Reason | undefined {
    return this.#blocking(this.#blockers());
  }

  // Settles one charge: dollars a reply reported, units priced from the list, or "unknown". A charge that is not a
  // finite number of zero or more counts as one unknown charge and adds no dollars.
  settle(charge: Charge): void {
    const units = chargeUnits(charge);
    if (units === "unknown") this.#unknown++;
    else this.#units += units;
    this.#sync();
    this.#changed();
  }

  // Sets, changes or (with undefined) removes a limit. One set at or below what is used is reached at once: a hard
  // one stops everything, and its hit is reported. A value that is not a safe whole number above 0 is refused with a
  // RangeError and changes nothing.
  set(kind: LimitKind, value: number | undefined): void {
    if (value !== undefined) checkLimit(kind, value);
    if (value === undefined) delete this.#limits[kind];
    else this.#limits[kind] = value;
    this.#reported.delete(kind);
    this.#reported.delete("unknown"); // any change can lift or bring back the unknown path
    this.#reported.delete("aside"); // and the set-aside block (release 12c plan, step 8)
    if (this.#sync().includes(kind)) {
      this.#named ??= kind;
      this.#hit(kind);
    }
    this.#changed();
    this.#arm();
  }

  // The dollar-limit check: the first of `ids` with no price when a dollar limit would stand with neither a time nor a
  // request limit, counting `after`, the change about to be made; undefined otherwise.
  unpriced(ids: readonly string[], after?: { kind: LimitKind; value: number | undefined }): string | undefined {
    return unpricedUnderCostAlone(after ? { ...this.#limits, [after.kind]: after.value } : this.#limits, ids);
  }

  // A refusal of something the user just asked for, reported every time (A9); a refusal that already reported its
  // limit's hit is not reported twice.
  userRefused(what: BudgetRefusal | Reason): void {
    if (what instanceof BudgetRefusal && this.#reportedBy.has(what)) return;
    const reason = what instanceof BudgetRefusal ? what.reason : what;
    this.#named ??= reason;
    this.#reported.add(reason);
    this.#report(reason);
  }

  // The refusal of a request the hard stop cut off while it ran, made as the stop aborts (the request meter, release 12a
  // plan, step 9). When the stop reported its limit, the refusal counts as reported by it, so userRefused does not say it
  // a second time (step 9 review, answers.md item 30). Undefined when nothing blocks.
  stopRefusal(optional = false): BudgetRefusal | undefined {
    const reason = this.snapshot().blocked;
    if (reason === undefined) return undefined;
    const refusal = new BudgetRefusal(reason, "request", optional);
    if (this.#reported.has(reason)) this.#reportedBy.add(refusal);
    return refusal;
  }

  // A clock that throws does not break the display: time used is then the last good reading, and a time limit is
  // left out of what blocks (step 5 review, finding 4), unless a stop is in force with a time limit set, which then
  // still blocks for time (step 5's re-check, answers.md item 26).
  snapshot(): BudgetSnapshot {
    let used = this.#lastTime;
    try {
      used = this.#time();
    } catch {
      // the last good reading stands
    }
    let clockFault = false;
    const b = this.#blockers(() => (clockFault = true));
    if (clockFault && this.#stopped && this.#limits.time !== undefined) b.unshift("time");
    return {
      time: { used, max: this.#limits.time },
      requests: { used: this.#requests, max: this.#limits.requests },
      cost: { used: this.#units, max: this.#limits.cost },
      unknown: this.#unknown,
      blocked: this.#blocking(b),
      aside: this.#asides(),
      counted: [...this.#counted],
      keyRunning: this.#keys.size > 0,
      uncappedRunning: [...this.#keys].some((k) => k.cap === undefined),
    };
  }

  // Run at a hard stop, each on its own; a throw, or a promise that rejects, goes to the fault reporters.
  addStopper(fn: () => unknown): () => void {
    this.#stoppers.add(fn);
    return () => this.#stoppers.delete(fn);
  }

  // Told the first time a limit stops or refuses something that was not optional, once until that limit is changed,
  // and each time userRefused is called.
  onHit(fn: (reason: Reason) => void): () => void {
    this.#hits.add(fn);
    return () => this.#hits.delete(fn);
  }

  // Told whenever the snapshot's state changes.
  onChange(fn: () => void): () => void {
    this.#changes.add(fn);
    return () => this.#changes.delete(fn);
  }

  // Told of anything a stopper, reporter or change listener threw; it never undoes a stop.
  onFault(fn: (e: unknown) => void): () => void {
    this.#faults.add(fn);
    return () => this.#faults.delete(fn);
  }

  // Time used: since the launch's start (or the controller's making), or the time worked (the clock is then read only
  // while it runs).
  #time(): number {
    this.#lastTime =
      this.counts === "wall" ? this.#now() - this.#start
      : this.#worked + (this.#since === undefined ? 0 : this.#now() - this.#since);
    return this.#lastTime;
  }

  #begin(start: () => unknown, end: () => unknown): () => void {
    start();
    this.#moved();
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      end();
      this.#moved();
    };
  }

  // Whether the working-time clock runs now (A14); overlaps count once.
  #working(): boolean {
    if (this.#works > 0) return true;
    for (const id of this.#subagents) if (!this.#questions.has(id) && !this.#ownWaits.has(id) && !this.#heldUp(id)) return true;
    return this.#turns > 0 && this.#waits === 0 && !this.#questions.has(undefined);
  }

  // Whether a subagent waits for a merge lock whose holder has a question open (answer 78).
  #heldUp(id: string): boolean {
    const folder = this.#lockWaits.get(id);
    const holder = folder === undefined ? undefined : this.#lockHolders.get(folder);
    return holder !== undefined && this.#questions.has(holder);
  }

  // Whether anything is running at all, working or not (a turn with a question open is still running).
  #busy(): boolean {
    return this.#turns > 0 || this.#works > 0 || this.#subagents.size > 0;
  }

  // After a change to what is working: starts or stops the working-time clock to match, and re-arms the timer and
  // tells the change listeners when it did. A clock that throws lets its error out of the call, after the change is
  // recorded.
  #moved(): void {
    if (this.counts === "wall") return;
    const run = this.#working();
    if (run === (this.#since !== undefined)) return;
    const now = this.#now();
    if (run) this.#since = now;
    else {
      this.#worked += now - this.#since!;
      this.#since = undefined;
    }
    this.#arm();
    this.#changed();
  }

  // Arms the timer for the moment the time limit would run out while the clock runs, and none while it does not. A
  // limit already run out with no stop in force gets one at once, so its stop is carried out. A deadline further off
  // than Node's longest timer is reached by re-arming for what is left each time it fires.
  #arm(): void {
    if (this.#timer !== undefined) this.#clearTimer(this.#timer);
    this.#timer = undefined;
    const max = this.#limits.time;
    if (max === undefined) return;
    const left = max - this.#time();
    if (left <= 0 ? this.#stopped : this.counts === "working" && this.#since === undefined) return;
    this.#timer = this.#setTimer(() => this.#fire(), Math.min(Math.max(left, 0), LONGEST_TIMER));
  }

  // The timer: at the limit, the hard stop runs with time as the reason, and the change listeners are told. Its hit
  // is reported only if something is running: a limit that runs out while nothing runs says nothing until something
  // is refused (A9). Short of the limit (a step towards a far deadline) it only re-arms. A throw here would have no
  // caller, so it goes to the fault reporters.
  #fire(): void {
    this.#timer = undefined;
    try {
      const max = this.#limits.time;
      if (max !== undefined && this.#time() >= max) {
        this.#sync(this.#busy());
        this.#changed();
      }
      this.#arm();
    } catch (e) {
      this.#fault(e);
    }
  }

  #out(kind: LimitKind): boolean {
    const max = this.#limits[kind];
    if (max === undefined) return false;
    const used = kind === "time" ? this.#time() : kind === "requests" ? this.#requests : this.#units;
    return used >= max;
  }

  // What blocks new work now, hard limits first. The clock is read only for a time limit; if it throws, the error
  // goes to `clockFault` when one is given (the time limit then left out), else out of the call.
  #blockers(clockFault?: (e: unknown) => void): Reason[] {
    const b: Reason[] = [];
    try {
      if (this.#out("time")) b.push("time");
    } catch (e) {
      if (!clockFault) throw e;
      clockFault(e);
    }
    if (this.#out("cost")) b.push("cost");
    if (this.#out("requests")) b.push("requests");
    const l = this.#limits;
    if (this.#unknown > 0 && l.cost !== undefined && l.time === undefined && l.requests === undefined) b.push("unknown");
    const aside = sum(this.#asides());
    if (aside > 0 && l.cost !== undefined && this.#units + aside >= l.cost) b.push("aside");
    return b;
  }

  // The sums set aside for running key tasks, by id, in the order they started.
  #asides(): { id: string; units: number }[] {
    return [...this.#keys].flatMap(({ id, cap }) => (cap === undefined ? [] : [{ id, units: cap }]));
  }

  // A key task's end (release 12c plan, step 8): a reported cost is counted; never started counts nothing; a lost cost,
  // or one that is not a finite number of zero or more, counts the whole sum set aside, remembered as not reported, or
  // with no cap one unknown charge, as settle("unknown") counts it. What is set aside is let go either way.
  #endKey(hold: { id: string; cap: number | undefined }, how: ClaudeEnd): void {
    const { id, cap } = hold;
    this.#keys.delete(hold);
    const end = keyEndUnits(how, cap);
    if (end === "unknown") this.#unknown++;
    else if (end !== undefined) {
      this.#units += end.units;
      if (end.counted) this.#counted.push({ id, units: end.units });
    }
    this.#reported.delete("aside");
    this.#sync();
    this.#changed();
  }

  // The reason to give among `b`: the one named while it still blocks, else the first.
  #blocking(b: Reason[]): Reason | undefined {
    return this.#named !== undefined && b.includes(this.#named) ? this.#named : b[0];
  }

  // Carries out a hard stop that is due, reports a hard limit that ran out while one is in force, or lifts a stop that
  // is no longer due; returns what blocks now. A clock that throws keeps neither a money stop from happening nor its
  // error from coming out of the call afterwards, and while the clock cannot be read no stop is lifted (step 5
  // review, finding 1). With `report` false (an optional ask, or the timer with nothing running) no hit is reported.
  #sync(report = true): Reason[] {
    const clockFaults: unknown[] = [];
    const b = this.#blockers((e) => clockFaults.push(e));
    const hard = b.filter((r) => HARD.includes(r));
    if (clockFaults.length === 0 && this.#named !== undefined && !b.includes(this.#named)) this.#named = hard[0];
    if (hard.length > 0 && !this.#stopped) {
      // The name stays the first limit that stopped or refused work, a soft block named before included (A9; answers.md
      // item 27); the stop still runs, and its own hit is still reported.
      const reason = this.#blocking(hard)!;
      this.#named ??= reason;
      this.#hardStop([reason, ...hard.filter((r) => r !== reason)], report);
    } else if (hard.length > 0) {
      // Each hard limit is reported once, though the stop runs once (step 5 review, finding 3); one that runs out
      // while the stop's stoppers run is reported after them, by #hardStop.
      if (!this.#stopping && report) for (const r of hard) this.#hit(r);
    } else if (clockFaults.length === 0 && this.#stopped) {
      this.#stopped = false;
      this.#stop = new AbortController();
      this.#changed();
    }
    if (clockFaults.length > 0) throw clockFaults[0];
    return b;
  }

  // The order of the plan's section 5: the state first, so every later ask is refused; then each stopper on its own;
  // then the signal's abort; and only then the reporters, for each hard limit run out. Nothing thrown on the way
  // undoes the stop. With `report` false the hits are left for the next ask to report.
  #hardStop(reasons: Reason[], report: boolean): void {
    this.#stopped = true;
    this.#stopping = true;
    const toReport = report ? reasons.filter((r) => !this.#reported.has(r)) : [];
    for (const r of toReport) this.#reported.add(r);
    const stop = this.#stop;
    for (const s of [...this.#stoppers]) {
      try {
        // Any thenable, not only a native promise, has its rejection reported (step 5 review, finding 5).
        Promise.resolve(s()).catch((e: unknown) => this.#fault(e));
      } catch (e) {
        this.#fault(e);
      }
    }
    try {
      stop.abort();
    } catch (e) {
      this.#fault(e);
    }
    this.#stopping = false;
    for (const r of toReport) this.#report(r);
    if (report) for (const r of this.#blockers(() => {})) if (HARD.includes(r)) this.#hit(r);
    this.#changed();
  }

  // `key`: a key task's admission, which money set aside does not refuse (release 12c plan, step 8). Tool calls, commands
  // and hooks are refused by neither soft block.
  #ask(what: Refused, optional: boolean, key = false): void {
    const before = new Set(this.#reported);
    const b = this.#sync(!optional);
    const applies =
      what === "tool" || what === "command" || what === "hook" ? b.filter((r) => r !== "requests" && r !== "aside")
      : key ? b.filter((r) => r !== "aside")
      : b;
    const reason = this.#blocking(applies);
    if (reason === undefined) return;
    const refusal = new BudgetRefusal(reason, what, optional);
    if (!optional) {
      this.#named ??= reason;
      // Reported by this ask, here or by the stop it carried out, so userRefused does not say it again.
      if (this.#hit(reason) || !before.has(reason)) this.#reportedBy.add(refusal);
    }
    throw refusal;
  }

  // Reports a limit's hit unless it was reported since it was last changed; whether it reported.
  #hit(reason: Reason): boolean {
    if (this.#reported.has(reason)) return false;
    this.#reported.add(reason);
    this.#report(reason);
    return true;
  }

  #report(reason: Reason): void {
    for (const fn of [...this.#hits]) {
      try {
        fn(reason);
      } catch (e) {
        this.#fault(e);
      }
    }
  }

  #changed(): void {
    for (const fn of [...this.#changes]) {
      try {
        fn();
      } catch (e) {
        this.#fault(e);
      }
    }
  }

  #fault(e: unknown): void {
    for (const fn of [...this.#faults]) {
      try {
        fn(e);
      } catch {
        // a fault reporter that throws has nowhere left to report to
      }
    }
  }
}
