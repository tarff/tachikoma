import { local } from "../providers/pricing.js";
import type { BudgetUsed, LimitKind } from "./budget.js";
import type { LoopLimit } from "./loopText.js";

// The loops' limit rules (release 13a plan, step 7; its R7), each on its own: three about which limits a loop has, and
// one about what is left of them. They say no words; the callers do (src/core/loopText.ts).

// The limits in force: none where one is null or left out. A timer round is told only that its loop has a rounds limit,
// which is `true`.
export type LimitsSet = { [K in LimitKind]?: number | null } & { rounds?: number | true | null };
const set = (limits: LimitsSet, kind: LoopLimit) => (limits[kind] ?? null) !== null;

// Rule 1: whether a loop has a limit at all.
export const hasLimit = (limits: LimitsSet) =>
  set(limits, "rounds") || set(limits, "time") || set(limits, "requests") || set(limits, "cost");

// Rule 2, for loops only: whether the cost limit is the only one, so that a request that costs nothing would never use it
// up (the ledger ends a loop on one that did); and the first of the models taking part (the lead, worker, fallback and
// judge, none where null or left out) that is known beforehand to cost nothing, as it runs on this computer.
export const onlyCost = (limits: LimitsSet) =>
  set(limits, "cost") && !set(limits, "rounds") && !set(limits, "time") && !set(limits, "requests");
export const localUnderCostAlone = (limits: LimitsSet, models: readonly (string | null | undefined)[]): string | undefined =>
  onlyCost(limits) ? models.find((id) => id && local(id)) ?? undefined : undefined;

// Rule 3: whether a charge that was not reported blocks, as the cost limit cannot be counted on alone. The budget's own
// test (its "unknown" reason), so a rounds limit does not lift it.
export const chargeUncounted = (limits: LimitsSet, unknown: number) =>
  unknown > 0 && set(limits, "cost") && !set(limits, "time") && !set(limits, "requests");

// Which limit has nothing left, undefined when each has some: the budget's hard limits first, as it names them, the rounds
// last. Money is in the budget's units. A loop's record (LoopState) gives `used` as { ...used, rounds: roundsUsed }.
export function usedUp(
  limits: { [K in LoopLimit]?: number | null },
  used: Pick<BudgetUsed, "time" | "units" | "requests"> & { rounds: number },
): LoopLimit | undefined {
  const amounts = { time: used.time, cost: used.units, requests: used.requests, rounds: used.rounds };
  return (["time", "cost", "requests", "rounds"] as const).find((kind) => amounts[kind] >= (limits[kind] ?? Infinity));
}
