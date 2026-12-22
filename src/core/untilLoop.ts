import type { ExecResult, Executor } from "../exec/executor.js";
import { type Budget, BudgetRefusal, type LimitKind } from "./budget.js";
import { type Ledger, LedgerBlocked } from "./loopLedger.js";
import type { Row } from "./loopRecord.js";
import type { CheckResult } from "./loopText.js";
import { truncate } from "./session.js";
import { errorText } from "./types.js";

// The until-done loop (release 13a plan). Step 10: its check, the user's own command, run where the model's commands run
// but never through the shell tool: the permission gate is not asked, and it has no time limit of its own. A hard limit
// or the caller's stop ends it, and however it ends its time is in the record.

type CheckRow = Extract<Row, { row: "check begun" | "check interrupted" | "check ended" }>;
type Interrupted = Extract<Row, { row: "check interrupted" }>["how"];

export interface CheckOptions {
  executor: Pick<Executor, "exec">; // with `cwd`, the lead's own
  cwd: string;
  command: string; // as the user gave it
  budget: Budget;
  ledger: Ledger; // for the time used so far, and blocked when a row cannot be written
  add: (row: CheckRow) => void; // writes one row to the loop's record and flushes it, or throws
  signal: AbortSignal; // the caller's stop
}

// How a check went: it ended by itself, with what it printed; or it was not started or was cut short, by the caller's stop
// or the limit named, and the round is not used. `error`: the executor's, when a stopped command may still be running.
export type CheckOutcome = { check: CheckResult; output: string } | { interrupted: Interrupted; error?: unknown };

// Runs the check once. Its "check begun" row is on disk before the command starts, and exactly one closing row follows it;
// a check that may not start has only its "check interrupted" row. An error of the executor's own comes out after that
// row; a row that cannot be written blocks the ledger, which stops the loop, and its refusal comes out.
export async function runCheck(o: CheckOptions): Promise<CheckOutcome> {
  const { budget, ledger, signal } = o;
  const write = (row: CheckRow) => {
    try {
      o.add(row);
    } catch (err) {
      const error = errorText(err);
      ledger.block("notWritten", error);
      throw new LedgerBlocked("notWritten", error);
    }
  };
  const interrupted = (how: Interrupted) => {
    write({ row: "check interrupted", how, time: ledger.time() });
    return { interrupted: how };
  };
  if (signal.aborted) return interrupted("stopped");
  try {
    budget.admit("command"); // a request limit that has run out does not refuse it
  } catch (err) {
    if (!(err instanceof BudgetRefusal)) throw err;
    return interrupted(err.reason === "aside" ? "cost" : err.reason); // money set aside never refuses a command
  }
  write({ row: "check begun", time: ledger.time() });
  const worked = budget.work();
  // Read as the stop comes: by the time a box's kill has run, another limit may have run out, or this one been raised.
  const hardStop = budget.signal;
  let limit: LimitKind | undefined;
  const onHardStop = () => (limit = ranOut(budget));
  hardStop.addEventListener("abort", onHardStop, { once: true });
  try {
    let ran: ExecResult;
    try {
      ran = await o.executor.exec(o.command, o.cwd, AbortSignal.any([signal, hardStop]));
    } catch (err) {
      // The caller's stop goes before a limit, as it does in how the loop ends.
      const how = signal.aborted ? "stopped" : limit;
      if (how === undefined) {
        interrupted("failed");
        throw err;
      }
      const cut = interrupted(how);
      return errorText(err) === "Cancelled" ? cut : { ...cut, error: err };
    }
    // A result is the command's own end, so it counts though a stop came at the same moment: a pass stays passed.
    const result = ran.signal !== null ? { signal: ran.signal } : ran.code !== null ? { code: ran.code } : undefined;
    if (!result) return interrupted("failed");
    write({ row: "check ended", result, time: ledger.time() });
    return { check: "code" in result && result.code === 0 ? "passed" : result, output: outputOf(ran) };
  } finally {
    worked();
    hardStop.removeEventListener("abort", onHardStop);
  }
}

// The hard limit behind a stop, time first as the budget names them, unless it named the cost first. The budget's own
// name can also be the request limit, which stops no command.
function ranOut(budget: Budget): LimitKind {
  const { blocked, time, cost } = budget.snapshot();
  if (blocked === "time" || blocked === "cost") return blocked;
  const out = (l: { used: number; max: number | undefined }) => l.max !== undefined && l.used >= l.max;
  return out(cost) && !out(time) ? "cost" : "time";
}

// What it printed, cut as a shell command's output is. The error output goes first, as in the shell tool's result
// (tools/shell.ts), since a cut keeps the start.
function outputOf({ stdout, stderr }: ExecResult): string {
  return truncate(stderr && stdout && !stderr.endsWith("\n") ? `${stderr}\n${stdout}` : stderr + stdout);
}
