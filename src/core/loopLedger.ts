import { randomUUID } from "node:crypto";
import { type Charge, chargeUnits, type ClaudeEnd, keyEndUnits } from "./budget.js";
import type { Row } from "./loopRecord.js";
import { type LimitsSet, onlyCost } from "./loopRules.js";
import { conversationNotSaved, FREE_REQUEST, recordNotWritten } from "./loopText.js";
import { errorText } from "./types.js";

// A loop's ledger (release 13a plan, step 5; its R2 and R7): what every request of a loop, or of a timer round, passes on
// its way to the network. The budget carries it to the request meters (src/providers/metered.ts). A request's first row
// is on disk before it is sent, and its last row, with all its charges, before the budget is given them. A Claude Code
// task asks it too before it starts, and one on the API key has two rows the same way (step 6; tasks.ts). Once blocked,
// it lets nothing more be spent, and stays so.

// Why nothing may be spent: not ready (the loop's "running" row is not written yet), or, by the names a loop's ending has
// (loopText.ts, HOW), a row that could not be written, the lead's conversation no longer being saved, a request that cost
// nothing under a cost limit alone; or, in a round, its loop's process having gone.
export type BlockedFor = "notReady" | "notWritten" | "notSaved" | "free" | "loopGone";

const WORDS: Record<BlockedFor, (error: string) => string> = {
  notReady: () => "The loop has not started yet, so nothing was sent.",
  notWritten: recordNotWritten,
  notSaved: conversationNotSaved,
  free: () => FREE_REQUEST,
  loopGone: () => "The round stopped: the process running its loop has ended. Nothing more is spent.",
};

// The ledger's refusal, its own class as the budget's is (BudgetRefusal).
export class LedgerBlocked extends Error {
  constructor(readonly reason: BlockedFor, error: string) {
    super(WORDS[reason](error));
  }
}

export interface LedgerOptions {
  // Writes one row to the record and flushes it, or throws.
  add: (row: Extract<Row, { row: "sent" | "settled" | "aside" | "outcome" }>) => void;
  time: () => number; // the time used so far, in milliseconds
  // Stops the loop; called once, as the ledger is blocked, and it must not throw.
  stop: (reason: BlockedFor) => void;
  // The loop's limits in force now, asked as each request settles, so a changed one is seen; it must not throw. Without
  // it, a request that cost nothing never ends the loop.
  limits?: () => LimitsSet;
}

export class Ledger {
  // Why the lead's saved session has stopped being saved, or null while it goes on (Transcript.failed): given once there
  // is a session, and never in a round or the window (R7).
  saveFailed?: () => string | null;
  #o: LedgerOptions;
  #ready = false;
  #refusal: LedgerBlocked | undefined; // the first reason stands

  constructor(o: LedgerOptions) {
    this.#o = o;
  }

  // The loop's "running" row, or the round's "began", is on disk. It lifts nothing else that blocks.
  ready(): void {
    this.#ready = true;
  }

  get blocked(): BlockedFor | undefined {
    return this.#refusal?.reason ?? (this.#ready ? undefined : "notReady");
  }

  // Lets nothing more be spent, and stops the loop, the first time only. `error`: why the write failed, where one did.
  block(reason: Exclude<BlockedFor, "notReady">, error = ""): void {
    if (this.#refusal) return;
    this.#refusal = new LedgerBlocked(reason, error);
    this.#o.stop(reason);
  }

  // Lets a task, or a request, start spending, or throws the refusal. The saved session is asked each time, whoever's
  // write to it failed.
  mayStart(): void {
    if (this.#ready && !this.#refusal) {
      const error = this.saveFailed?.() ?? null;
      if (error !== null) this.block("notSaved", error);
    }
    if (this.#refusal) throw this.#refusal;
    if (!this.#ready) throw new LedgerBlocked("notReady", "");
  }

  // The time used so far, for a row. A clock set back can put it below 0, which no row may hold.
  time(): number {
    return Math.max(0, this.#o.time());
  }

  // A request is about to be sent: its first row is written, under the id given back, or the refusal is thrown. `free`:
  // it counts no unknown charge if it never settles (a local model, or the ChatGPT plan).
  sent(free: boolean): string {
    this.mayStart();
    const id = randomUUID();
    if (!this.#add({ row: "sent", id, free, time: this.time() })) throw this.#refusal!;
    return id;
  }

  // It settled with these charges, none on the ChatGPT plan. It is tried when the ledger is blocked too, as the money is
  // spent, and never throws, so the budget is always given the charges. A request that is known to have cost nothing, each
  // of its charges zero, ends a loop with the cost limit alone, which it would never use up (R7, rule 2).
  settled(id: string, charges: Charge[]): void {
    const units = charges.map(chargeUnits);
    this.#add({ row: "settled", id, charges: units, time: this.time() });
    const limits = this.#o.limits?.();
    if (limits && onlyCost(limits) && units.length > 0 && units.every((u) => u === 0)) this.block("free");
  }

  // A key task is about to start with this sum set aside, none with no cap: the row is written, under an id of this start's
  // own, as `task`, its id, can repeat, or the refusal is thrown. The call given back writes its outcome, the first time
  // only, whether or not that write succeeds; it is tried when the ledger is blocked too and never throws, as `settled`.
  aside(task: string, cap: number | undefined): (how: ClaudeEnd) => void {
    this.mayStart();
    const id = randomUUID();
    if (!this.#add({ row: "aside", id, task, cap: cap ?? null, time: this.time() })) throw this.#refusal!;
    let open = true;
    return (how) => {
      if (!open) return;
      open = false;
      this.#add({ row: "outcome", id, end: keyEndUnits(how, cap) ?? "never started", time: this.time() });
    };
  }

  #add(row: Parameters<LedgerOptions["add"]>[0]): boolean {
    try {
      this.#o.add(row);
      return true;
    } catch (err) {
      this.block("notWritten", errorText(err));
      return false;
    }
  }
}
