import { AsyncLocalStorage } from "node:async_hooks";
import type { Budget } from "./budget.js";
import type { Ledger } from "./loopLedger.js";

// Whose work is running (release 13a plan, part 2c, its D4 and D17): in the window a loop's requests and the chat's share
// one budget, and only those made inside the loop's own work are its. Work run inside a loop's context has it across
// every wait, as does all it starts, also what goes on after it returned; the budget then gives that loop's ledger to the
// request meters (Budget.ledger). -p sets its ledger outright and uses none of this.
export interface LoopContext {
  kind: "until" | "every"; // an until-done loop's turn, or a timer loop's round
  ledger: Ledger;
  budget: Budget; // the one its ledger is for: another's requests are never the loop's
}

const current = new AsyncLocalStorage<LoopContext | undefined>();

// Runs a loop's own work inside its context, and gives back what the work gives.
export const inLoop = <T>(context: LoopContext, work: () => T): T => current.run(context, work);

// The context the caller is in, or undefined outside every loop's.
export const loopNow = (): LoopContext | undefined => current.getStore();

// Whether the window's lead is offered this tool of Tachikoma's now, as far as loops go (its D5): report_stuck only inside
// an until-done loop's own turn, any other always. A -p loop's lead has it at any time (cli.tsx), a timer loop's round
// from its task (tasks.ts).
export const offeredInWindow = (name: string): boolean => name !== "report_stuck" || loopNow()?.kind === "until";

// Runs work that is no loop's, whatever the caller is in: a listener is called on the stack of what it hears about, which
// may be a loop's.
export const outsideLoop = <T>(work: () => T): T => current.run(undefined, work);
