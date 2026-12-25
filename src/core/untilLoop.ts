import type { ExecResult, Executor, Running } from "../exec/executor.js";
import { type CommandLog, droppedNote } from "../exec/log.js";
import { type Budget, BudgetRefusal, type LimitKind, type Reason } from "./budget.js";
import { type BlockedFor, type Ledger, LedgerBlocked } from "./loopLedger.js";
import type { LoopHow, Row } from "./loopRecord.js";
import {
  checkEvent, checkFailedPrompt, checkLine, checkMayRun, checkNotCompleted, type CheckResult, roundsRanOut, STILL_FAILS, stuckLine,
} from "./loopText.js";
import { visible } from "./permissions.js";
import type { Ended } from "./session.js";
import { errorText, type Part } from "./types.js";

// The until-done loop (release 13a plan). Step 10: its check, the user's own command, run where the model's commands run
// but never through the shell tool: the permission gate is not asked, and it has no time limit of its own. A hard limit
// or the caller's stop ends it, and however it ends its time is in the record. Step 12: its rounds (runUntil, below).

type RoundRow = Extract<Row, { row: "round" }>;
type CheckRow = Extract<Row, { row: "check begun" | "check interrupted" | "check ended" }>;
type Interrupted = Extract<Row, { row: "check interrupted" }>["how"];

export interface CheckOptions {
  executor: Pick<Executor, "start">; // with `cwd`, the lead's own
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
  const write = (row: CheckRow) => written(ledger, () => o.add(row));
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
  // The command is started, not run by the executor's exec, which keeps only the start of a long output; so its stop is
  // passed on here. The limit is read as the stop comes: by the time a box's kill has run, another limit may have run
  // out, or this one been raised.
  const stopping = AbortSignal.any([signal, budget.signal]);
  let run: Running | undefined;
  let limit: LimitKind | undefined;
  const onStop = () => {
    limit = ranOut(budget);
    run?.stop();
  };
  // What cut the command short, if anything did. The caller's stop goes before a limit, as it does in how the loop ends.
  const cutBy = () => (signal.aborted ? "stopped" : limit);
  stopping.addEventListener("abort", onStop, { once: true });
  try {
    let ran: ExecResult;
    try {
      run = o.executor.start(o.command, o.cwd);
      if (stopping.aborted) run.stop(); // stopped during start, before there was anything to stop (sandbox/executor.ts, exec)
      ran = await run.done; // once a box's kill has run there, or its error when that failed
    } catch (err) {
      const how = cutBy();
      if (how !== undefined) return { ...interrupted(how), error: err };
      interrupted("failed");
      throw err;
    }
    // A stopped command's `done` gives a kill (Running, exec/executor.ts). Any other result is the command's own end, so
    // it counts though a stop came at the same moment: a pass stays passed.
    const how = cutBy();
    if (how !== undefined && ran.code === null && ran.signal === "SIGKILL") return interrupted(how);
    const result = ran.signal !== null ? { signal: ran.signal } : ran.code !== null ? { code: ran.code } : undefined;
    if (!result) return interrupted("failed");
    write({ row: "check ended", result, time: ledger.time() });
    return { check: "code" in result && result.code === 0 ? "passed" : result, output: outputOf(run.log) };
  } finally {
    worked();
    stopping.removeEventListener("abort", onStop);
  }
}

// Writes a row, or blocks the ledger, which stops the loop, and throws its refusal.
function written(ledger: Ledger, add: () => void): void {
  try {
    add();
  } catch (err) {
    const error = errorText(err);
    ledger.block("notWritten", error);
    throw new LedgerBlocked("notWritten", error);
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

// The end of what it printed, both streams in the order they arrived, as failures often come last (the user's choice,
// answers.md item 49); a line before it says how much was dropped, if any was.
function outputOf(log: CommandLog): string {
  const text = log.kept();
  const dropped = log.total - text.length;
  return dropped > 0 ? `${droppedNote(dropped)}\n${text}` : text;
}

export interface UntilOptions extends CheckOptions {
  add: (row: RoundRow | CheckRow | Extract<Row, { row: "check output" }>) => void;
  // `signal`, from CheckOptions, is also the one `send` and `wait` stop at, and the one the ledger's own stop aborts.
  prompt: string; // the first round's
  round: number; // the first round's number: those before it are used
  max?: number; // the rounds limit
  // One turn (Session.send): the user's prompt as given, and each later round's as Tachikoma's note, which never counts
  // as the user's words.
  send: (prompt: string | Part[]) => Promise<Ended | void>;
  // The wait for background commands, `first` the turn's ending; `drainOnly`: no turn starts (waitForBackground, with
  // keepOpen, clilib.ts).
  wait: (first: Ended | void, drainOnly: boolean) => Promise<Ended | void>;
  failed: () => boolean; // whether a request failed
  // Whether the loop's own limit rules (loopRules.ts, the first two) stop the next round: the line to say, and the ending.
  rules: () => { line: string; how: LoopHow } | undefined;
  say: (line: string) => void; // a line as it is shown, escaped already
  emit: (data: ReturnType<typeof checkEvent>) => void; // --json's "loop" event
  // Told how the loop ends as soon as it is known, a stop at the moment it comes, as a second Ctrl-C can end the process
  // before this function is back; the last one told counts. Told nothing when the check passed, which the record's rows
  // say, or when something threw, so that the loop reads as cut off (answers.md item 41).
  ended: (how: LoopHow) => void;
  // Stops what is left in the background (closeBackground), once, however the loop ends. Its error comes out, unless one
  // came before it.
  close: () => Promise<void>;
}

// Runs the rounds: the prompt, the wait for background commands, the check, and again with the check's output, until one
// passes. A round is used once its "check ended" row is written; one cut short before that runs again on a resume. Gives
// how the loop ended, before what the caller's shutdown still spends. It says each round's line, W17 and W19; the budget
// says a limit's own line, once, as it refuses; and the ledger's line is the caller's to say, as a refused request may
// have said it already. What the last check printed is kept in the record when it failed and no round follows, for the first
// prompt of a resume (answers.md item 301): not each check's, as every row's write takes the longer the larger the record is.
export async function runUntil(o: UntilOptions): Promise<"passed" | LoopHow> {
  const { ledger, signal } = o;
  // The caller's stop came; the ledger's, by the same signal, is known by its having been blocked just before.
  let stopped = false;
  const onStop = () => {
    const how = endingOf(ledger.blocked);
    stopped = how === undefined;
    o.ended(how ?? "stopped");
  };
  if (signal.aborted) onStop();
  else signal.addEventListener("abort", onStop, { once: true });
  let threw = false;
  let untold: string | undefined; // what the last check printed when it failed, until the next round is begun
  const keepUntold = () => {
    if (untold === undefined) return;
    try {
      o.add({ row: "check output", output: untold, time: ledger.time() });
    } catch {
      // a resume then tells only how the check failed
    }
  };
  try {
    const how = await rounds(o, () => stopped, (output) => (untold = output)).finally(keepUntold).catch((err: unknown) => {
      const blocked = err instanceof LedgerBlocked ? endingOf(err.reason) : undefined;
      if (blocked === undefined) throw err;
      return stopped ? "stopped" : blocked;
    });
    if (how !== "passed") o.ended(how);
    return how;
  } catch (err) {
    threw = true;
    throw err;
  } finally {
    try {
      await o.close();
    } catch (err) {
      if (!threw) throw err;
    } finally {
      signal.removeEventListener("abort", onStop);
    }
  }
}

// Its rounds. A blocked ledger comes out as its refusal. `printed`: given what each failed check printed, and undefined once
// a round is begun.
async function rounds(o: UntilOptions, stopped: () => boolean, printed: (output?: string) => void): Promise<"passed" | LoopHow> {
  const { budget, ledger, max } = o;
  // What has ended the loop, if anything, asked after everything that was waited for and before a round, in the order the
  // final result has them: the caller's stop; the ledger, which looks whether the conversation is still saved; the limit
  // that cut the work short; a failed request.
  const over = (limit?: Reason): LoopHow | undefined => {
    if (stopped()) return "stopped";
    ledger.mayStart();
    return limit !== undefined ? limitEnding(limit) : o.failed() ? "failed" : undefined;
  };
  // Whether another round may start. A limit of the budget's is named before the rounds, so one line alone is said.
  const noMore = (n: number): LoopHow | undefined => {
    const how = over() ?? refusedBy(budget, "subagent"); // refused by every limit, as a request is
    if (how !== undefined) return how;
    if (max !== undefined && n > max) {
      o.say(roundsRanOut(max));
      return "rounds";
    }
    const rule = o.rules();
    if (rule) o.say(rule.line);
    return rule?.how;
  };
  let prompt: string | Part[] = o.prompt;
  for (let n = o.round; ; n++) {
    const before = noMore(n);
    if (before !== undefined) return before;
    written(ledger, () => o.add({ row: "round", n, id: null, time: ledger.time() }));
    printed();
    const turn = await o.wait(await o.send(prompt), false);
    const stuck = turn && "stuck" in turn;
    if (stuck) {
      o.say(stuckLine(visible(turn.stuck)));
      await o.wait(turn, true);
    }
    const cut = over(turn && "limit" in turn ? turn.limit : undefined);
    if (cut !== undefined) return cut;
    if (turn && !stuck) return "failed"; // a hook ended it, or its prompt was not sent
    const got = await runCheck(o).catch((error: unknown): CheckOutcome => {
      if (error instanceof LedgerBlocked) throw error;
      return { interrupted: "failed", error };
    });
    if ("interrupted" in got) {
      const { interrupted: how, error } = got;
      if (error !== undefined) o.say((how === "failed" ? checkNotCompleted : checkMayRun)(visible(errorText(error))));
      return over(how === "stopped" || how === "failed" ? undefined : how) ?? "failed";
    }
    o.say(checkLine(n, max, got.check));
    o.emit(checkEvent(n, max, got.check));
    if (got.check === "passed") return "passed";
    printed(got.output);
    if (stuck) {
      const how = over() ?? refusedBy(budget, "command"); // a limit that stopped the work meanwhile, not a request limit
      if (how !== undefined) return how;
      o.say(STILL_FAILS);
      return "stuck";
    }
    prompt = [{ type: "text", text: checkFailedPrompt(visible(o.command), got.check, got.output), from: "note" }];
  }
}

// The ledger's reason as a loop's ending. A runner starts once the ledger is ready, and only a round's loop can be gone.
const endingOf = (reason: BlockedFor | undefined) => (reason === "notReady" || reason === "loopGone" ? undefined : reason);

// Money set aside for a running task ends a loop as the cost limit does (answers.md item 28).
const limitEnding = (reason: Reason): LoopHow => (reason === "aside" ? "cost" : reason);

// Asks the budget, which says a limit's line unless it has been said; the ending when it refuses.
function refusedBy(budget: Budget, what: "subagent" | "command"): LoopHow | undefined {
  try {
    budget.admit(what);
    return undefined;
  } catch (err) {
    if (!(err instanceof BudgetRefusal)) throw err;
    return limitEnding(err.reason);
  }
}
