import { describe, expect, it } from "vitest";
import { jsonLine } from "../../src/clilib.js";
import { UNITS_PER_DOLLAR } from "../../src/core/budget.js";
import { FLAG_NAMES, parseCost, parseRequests, parseTime } from "../../src/core/budgetText.js";
import { usedUp } from "../../src/core/loopRules.js";
import * as T from "../../src/core/loopText.js";

// Release 13a plan, step 1: every line of the plan's section 4 that is not a README sentence (W1 to W59, W68 to W73,
// W78, W79 and W81), compared word for word with the plan for sample values, and the parsers of --max-rounds and
// --every. W74 is step 30's, in src/core/writerText.ts. Every figure below is a test fixture.

const MIN = 60_000;
const HOUR = 60 * MIN;
const LOCAL = "ollama:qwen3";

describe("loopText: --help (W1 to W8)", () => {
  it("writes the usage lines", () => {
    expect(T.HELP_UNTIL_USAGE).toBe('  tachi -p "<prompt>" --until "<command>"           run the prompt again until the command passes');
    expect(T.HELP_EVERY_USAGE).toBe('  tachi -p "<prompt>" --every <time>                 run the prompt again on a timer');
    expect(T.HELP_LOOP_USAGE).toBe("  tachi loop [resume <name> [limits]]                list the loops that did not finish, or carry one on");
  });

  it("writes the options", () => {
    expect(T.HELP_UNTIL.split("\n")).toEqual([
      "  --until <command>     with -p: run the prompt, then this command, and the prompt again with the command's",
      "                        output until it exits with 0; the command runs without asking, where the model's",
      "                        commands run. A loop needs a limit: --max-rounds, --max-time, --max-requests or --max-cost",
    ]);
    expect(T.HELP_EVERY.split("\n")).toEqual([
      "  --every <time>        with -p: run the prompt again each time this long has passed, such as 30m, each round",
      "                        a run of its own; 10m-2h lets the model pick each wait between the two. Needs a limit",
    ]);
    expect(T.HELP_MAX_ROUNDS).toBe("  --max-rounds <n>      stop a loop after this many rounds (no limit unless set)");
    expect(T.HELP_LOOP_DEFAULTS.split("\n")).toEqual([
      "                        A -p loop that names no mode runs in never when its sandbox is copy, and one that names",
      "                        no sandbox runs in copy; a timer loop's --max-time counts all the time since it started",
      '                        unless --time-counts or "timeLimitCounts" says otherwise',
    ]);
  });

  it("writes the session paragraph's sentence", () => {
    expect(T.HELP_LOOP.split("\n")).toEqual([
      '/loop repeats a prompt until a command passes or on a timer (/loop --until "npm test" --max-rounds 5 fix the',
      "failing tests, /loop --every 30m --max-rounds 10 check for new issues; /loop shows the running loop, /loop stop",
      "ends it),",
    ]);
  });
});

describe("loopText: refusals at the start (W9 to W16, W71)", () => {
  it("says each refusal", () => {
    expect(T.NEEDS_LIMIT).toBe("A loop needs a limit: add --max-rounds, --max-time, --max-requests or --max-cost.");
    expect(T.UNTIL_AND_EVERY).toBe("--until and --every cannot be used together.");
    expect(T.ONLY_WITH_PRINT).toBe("--until, --every and --max-rounds work only with -p; in a session, use /loop.");
    expect(T.STARTS_NEW).toBe(
      "--until and --every start a new loop, so they do not work with -c, -r or --fork-session; tachi loop resume <name> carries a loop on.",
    );
    expect(T.ROUNDS_WITHOUT_LOOP).toBe("--max-rounds works only with --until or --every.");
    expect(T.NEEDS_COMMAND).toBe("--until needs a command");
    expect(T.LOOP_IN_PRINT).toBe("/loop works only in a session. With -p, use --until or --every.");
    expect(T.loopNotStarted("EACCES")).toBe(
      "The loop did not start: its conversation could not be saved (EACCES), so it could not be carried on later.",
    );
  });

  it("says why the cost limit alone is no limit, naming the option", () => {
    expect(T.costAlone("--max-cost", LOCAL)).toBe(
      "--max-cost alone is no limit for a loop: ollama:qwen3 runs on this computer and costs nothing, so the cost limit never runs out. Add a time, request or rounds limit.",
    );
    expect(T.costAlone("The cost limit", LOCAL)).toBe(
      "The cost limit alone is no limit for a loop: ollama:qwen3 runs on this computer and costs nothing, so the cost limit never runs out. Add a time, request or rounds limit.",
    );
  });
});

describe("loopText: --max-rounds (W14)", () => {
  it("takes a whole number from 1", () => {
    expect(T.parseRounds("1")).toBe(1);
    expect(T.parseRounds("5")).toBe(5);
    expect(T.parseRounds(String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
  });

  it.each(["0", "1e1", " 5 ", "", "-1", "1.5", String(BigInt(Number.MAX_SAFE_INTEGER) + 1n)])("refuses %j", (value) => {
    expect(() => T.parseRounds(value)).toThrow(new Error(`--max-rounds must be a whole number from 1 (got "${value}")`));
  });
});

describe("loopText: --every (W15)", () => {
  it("takes one time", () => {
    expect(T.parseEvery("30m")).toEqual({ shortest: 30 * MIN });
    expect(T.parseEvery("1h30m")).toEqual({ shortest: 90 * MIN });
  });

  it("takes a shortest and a longest wait", () => {
    expect(T.parseEvery("10m-2h")).toEqual({ shortest: 10 * MIN, longest: 2 * HOUR });
    expect(T.parseEvery("10m-10m")).toEqual({ shortest: 10 * MIN, longest: 10 * MIN });
  });

  it.each(["2h-10m", "10m-", "-10m", "-", "", "0m", "0m-10m", "10m-2h-3h", "10m - 2h", "10"])("refuses %j", (value) => {
    expect(() => T.parseEvery(value)).toThrow(
      new Error(`--every must be a time such as 30m or 1h, or a shortest and a longest wait such as 10m-2h (got "${value}")`),
    );
  });
});

describe("loopText: a loop's lines with -p (W17 to W25, W72, W78, W79)", () => {
  it("says the rounds limit ran out", () => {
    expect(T.roundsRanOut(5)).toBe("The rounds limit ran out: 5 of 5 rounds.");
  });

  it("says each check's result, with and without a rounds limit", () => {
    expect(T.checkLine(2, 5, "passed")).toBe("Round 2 of 5: the check passed.");
    expect(T.checkLine(2, 5, { code: 1 })).toBe("Round 2 of 5: the check failed (exit code 1).");
    expect(T.checkLine(2, 5, { signal: "SIGKILL" })).toBe("Round 2 of 5: the check failed (ended by SIGKILL).");
    expect(T.checkLine(2, undefined, "passed")).toBe("Round 2: the check passed.");
    expect(T.checkLine(2, undefined, { code: 1 })).toBe("Round 2: the check failed (exit code 1).");
    expect(T.checkLine(2, undefined, { signal: "SIGKILL" })).toBe("Round 2: the check failed (ended by SIGKILL).");
  });

  it("says the model was stuck, and that the check still fails", () => {
    expect(T.stuckLine("no network")).toBe("The model reported it was stuck: no network");
    expect(T.STILL_FAILS).toBe("The check still fails, so the loop stopped.");
  });

  it("says that the check could not be completed, or may still be running", () => {
    expect(T.checkNotCompleted("spawn powershell.exe ENOENT")).toBe("The check could not be completed: spawn powershell.exe ENOENT");
    expect(T.checkMayRun("the box is gone")).toBe("The check may still be running: the box is gone");
  });

  it("says how to carry an unfinished loop on, by the limit that ran out", () => {
    expect(T.notFinished("ab12")).toBe("This loop did not finish. Carry it on with: tachi loop resume ab12");
    // Approved 2026-12-25 (answers.md item 317).
    const line = (flag: string) =>
      `This loop did not finish. To carry it on, raise the limit that ran out by adding ${flag}: tachi loop resume ab12`;
    expect(T.notFinished("ab12", "rounds")).toBe(line("--max-rounds <n>"));
    expect(T.notFinished("ab12", "time")).toBe(line("--max-time <time>"));
    expect(T.notFinished("ab12", "requests")).toBe(line("--max-requests <n>"));
    expect(T.notFinished("ab12", "cost")).toBe(line("--max-cost <dollars>"));
  });

  it("says why a loop stopped or ended", () => {
    expect(T.recordNotWritten("ENOSPC")).toBe("The loop stopped: its record could not be written (ENOSPC). Nothing more is spent.");
    expect(T.FREE_REQUEST).toBe(
      "The loop ended: a request cost $0.00, so the cost limit alone would never run out. Add a time, request or rounds limit.",
    );
    expect(T.conversationNotSaved("ENOSPC")).toBe(
      "The loop stopped: its conversation could not be saved (ENOSPC). Nothing more is spent.",
    );
    expect(T.recordNotRead("ab12", "line 3 is damaged")).toBe(
      "Loop ab12 cannot go on: its record could not be read (line 3 is damaged). Its record was kept.",
    );
  });

  it("says how each timer round ended, with and without a rounds limit", () => {
    expect(T.roundLine(2, 5, "finished")).toBe("Round 2 of 5: finished.");
    expect(T.roundLine(2, 5, "failed")).toBe("Round 2 of 5: a request failed.");
    expect(T.roundLine(2, 5, { stuck: "no network" })).toBe("Round 2 of 5: the model reported it was stuck: no network");
    expect(T.roundLine(2, 5, "limit")).toBe("Round 2 of 5: stopped by a limit.");
    expect(T.roundLine(2, 5, "stopped")).toBe("Round 2 of 5: stopped.");
    expect(T.roundLine(2, undefined, "finished")).toBe("Round 2: finished.");
    expect(T.roundLine(2, undefined, "failed")).toBe("Round 2: a request failed.");
    expect(T.roundLine(2, undefined, { stuck: "no network" })).toBe("Round 2: the model reported it was stuck: no network");
    expect(T.roundLine(2, undefined, "limit")).toBe("Round 2: stopped by a limit.");
    expect(T.roundLine(2, undefined, "stopped")).toBe("Round 2: stopped.");
  });

  it("says when a timer loop's next round starts", () => {
    expect(T.waitingLine(2, "2026-12-25 09:05")).toBe("Waiting: round 2 starts at 2026-12-25 09:05.");
  });

  it("says when a timer loop's time limit comes before its next round", () => {
    expect(T.waitingForLimit(5, "2026-12-25 11:05")).toBe("Waiting: the time limit runs out at 2026-12-25 11:05, before round 5 would start.");
  });

  it("says a round sent no request, the last sentence only when the loop has a name to carry on", () => {
    const line = "Round 2 sent no request to a model, so the loop stopped: rounds like it would repeat without using up any limit.";
    expect(T.noRequest(2, "ab12")).toBe(`${line} Once the cause is mended: tachi loop resume ab12`);
    expect(T.noRequest(2)).toBe(line);
  });

  it("says a round ended without a result, and that a timer loop finished", () => {
    expect(T.noResult(2)).toBe(
      "Round 2 ended without a result, so the loop stopped: it may have been killed, or its record could not be written. What it spent is counted.",
    );
    expect(T.loopFinished(5, 5)).toBe("The loop finished: 5 of 5 rounds.");
  });
});

describe("loopText: the JSON events (W26)", () => {
  it("writes an until-done round", () => {
    expect(jsonLine("loop", T.checkEvent(2, 5, "passed"))).toBe('{"event":"loop","data":{"round":2,"of":5,"check":"passed"}}');
    expect(jsonLine("loop", T.checkEvent(2, 5, { code: 1 }))).toBe('{"event":"loop","data":{"round":2,"of":5,"check":"failed","code":1}}');
    expect(jsonLine("loop", T.checkEvent(2, 5, { signal: "SIGKILL" }))).toBe(
      '{"event":"loop","data":{"round":2,"of":5,"check":"failed","signal":"SIGKILL"}}',
    );
    expect(jsonLine("loop", T.checkEvent(2, undefined, "passed"))).toBe('{"event":"loop","data":{"round":2,"check":"passed"}}');
  });

  it.each(["finished", "failed", "stuck", "limit", "stopped", "no request", "no result"] as const)("writes a timer round that ended %s", (ended) => {
    expect(jsonLine("loop", T.roundEvent(2, 5, ended))).toBe(`{"event":"loop","data":{"round":2,"of":5,"ended":"${ended}"}}`);
    expect(jsonLine("loop", T.roundEvent(2, undefined, ended))).toBe(`{"event":"loop","data":{"round":2,"ended":"${ended}"}}`);
  });

  it.each(["passed", "finished", "rounds", "limit", "stuck", "failed", "stopped", "not saved", "no request", "no result", "record"] as const)(
    "writes a loop that ended %s",
    (ended) => {
      expect(jsonLine("loop", T.endEvent(ended, "ab12"))).toBe(`{"event":"loop","data":{"ended":"${ended}","resume":"ab12"}}`);
      expect(jsonLine("loop", T.endEvent(ended))).toBe(`{"event":"loop","data":{"ended":"${ended}"}}`);
    },
  );
});

describe("loopText: who has a loop in use (Q6)", () => {
  it("names the holder when it is known", () => {
    expect(T.inUse({ pid: 123, what: "a running loop" })).toBe("in use by process 123 (a running loop)");
    expect(T.inUse({ pid: 123, what: "an open session" })).toBe("in use by process 123 (an open session)");
    expect(T.inUse({ pid: 123, what: "a review" })).toBe("in use by process 123 (a review)");
    expect(T.inUse()).toBe("in use by another Tachikoma process");
  });
});

describe("loopText: tachi loop (W27 to W29)", () => {
  const until = { id: "ab12", until: "npm test", round: 2, max: 5, when: "2026-12-22 09:30" };

  it("says there are none, the heading and the usage", () => {
    expect(T.NO_LOOPS).toBe("No unfinished loops in this folder.");
    expect(T.LOOPS_HEADING).toBe("Unfinished loops:");
    expect(T.LOOP_USAGE).toBe(
      "Usage: tachi loop, tachi loop resume <name> [--max-rounds <n>] [--max-time <time>] [--max-requests <n>] [--max-cost <dollars>]",
    );
  });

  it("writes a row for each kind, with and without a rounds limit and a -n name", () => {
    expect(T.loopRow({ ...until, how: T.HOW.stopped })).toBe('  ab12  until "npm test"  round 2 of 5  stopped  2026-12-22 09:30');
    expect(T.loopRow({ ...until, max: undefined, how: T.HOW.stopped })).toBe('  ab12  until "npm test"  round 2  stopped  2026-12-22 09:30');
    expect(T.loopRow({ ...until, name: "tests", how: T.HOW.stopped })).toBe(
      '  ab12 (tests)  until "npm test"  round 2 of 5  stopped  2026-12-22 09:30',
    );
    const every = { id: "ab12", round: 2, when: "2026-12-22 09:30", how: T.HOW.stopped };
    expect(T.loopRow({ ...every, every: { shortest: 30 * MIN }, max: 5 })).toBe("  ab12  every 30m  round 2 of 5  stopped  2026-12-22 09:30");
    expect(T.loopRow({ ...every, every: { shortest: 10 * MIN, longest: 2 * HOUR } })).toBe(
      "  ab12  every 10m-2h  round 2  stopped  2026-12-22 09:30",
    );
  });

  it("writes who has it in use in the row", () => {
    expect(T.loopRow({ ...until, how: T.inUse({ pid: 123, what: "a running loop" }) })).toBe(
      '  ab12  until "npm test"  round 2 of 5  in use by process 123 (a running loop)  2026-12-22 09:30',
    );
  });

  it("writes a row for a loop whose record cannot be read, also with no time to show", () => {
    expect(T.unreadRow("ab12", "2026-12-22 09:30")).toBe("  ab12  its record could not be read  2026-12-22 09:30");
    expect(T.unreadRow("ab12")).toBe("  ab12  its record could not be read");
  });

  it("has every way a loop last ended", () => {
    expect(T.HOW).toEqual({
      stopped: "stopped",
      cutOff: "cut off",
      rounds: "out of rounds",
      time: "out of time",
      requests: "out of requests",
      cost: "out of money",
      unknown: "a charge was not reported",
      stuck: "stuck",
      failed: "a request failed",
      noRequest: "a round sent no request",
      noResult: "a round gave no result",
      free: "a request cost nothing",
      local: "a model on this computer costs nothing",
      notWritten: "its record could not be written",
      notRead: "its record could not be read",
      notSaved: "its conversation could not be saved",
    });
  });
});

describe("loopText: tachi loop resume (W30 to W37, W68, W70, W73, W81)", () => {
  it("says a loop is not there, or that a name is shared", () => {
    expect(T.noSuchLoop("ab12")).toBe("No unfinished loop named ab12 in this folder; tachi loop lists them.");
    expect(T.sharedName("tests", ["ab12", "cd34"])).toBe("2 unfinished loops are named tests; give one's id instead: ab12, cd34.");
  });

  it("says who has the loop in use", () => {
    expect(T.loopInUse("ab12", { pid: 123, what: "a running loop" })).toBe("Loop ab12 is in use by process 123 (a running loop).");
    expect(T.loopInUse("ab12", { pid: 123, what: "an open session" })).toBe("Loop ab12 is in use by process 123 (an open session).");
    expect(T.loopInUse("ab12", { pid: 123, what: "a review" })).toBe("Loop ab12 is in use by process 123 (a review).");
    expect(T.loopInUse("ab12")).toBe("Loop ab12 is in use by another Tachikoma process.");
  });

  it("says why a loop cannot be carried on", () => {
    expect(T.copyDiscarded("ab12")).toBe("Loop ab12 cannot be carried on: its copy was discarded.");
    expect(T.copyApplied("ab12")).toBe(
      "Loop ab12 cannot be carried on: a review began to apply its copy, so later edits to those files might never be shown. The copy stays for tachi review ab12.",
    );
    expect(T.onHold("ab12")).toBe(
      "Loop ab12 has a request whose charge was not reported, so the cost limit cannot be counted on alone: add --max-time or --max-requests to carry it on.",
    );
    expect(T.sessionGone("ab12")).toBe("Loop ab12 cannot be carried on: its saved session is gone.");
    expect(T.sessionOpen("ab12")).toBe("Loop ab12 cannot be carried on now: its saved session is open in another Tachikoma process.");
    expect(T.containerStays("ab12", "permission denied")).toBe(
      "Loop ab12 cannot be carried on yet: Docker could not remove the container an earlier run may have left over its copy (permission denied). The copy is untouched; try again once Docker answers.",
    );
  });

  // Approved 2026-12-25 (answers.md item 299): the reason is an error's text, of which some end with a full stop.
  it("says which of a loop's saved models cannot be used, with one full stop at its end", () => {
    expect(T.savedModelGone("ab12", "fallback", "gone:x", "no such provider")).toBe(
      "Loop ab12 cannot be carried on: its saved fallback, gone:x, cannot be used (no such provider).",
    );
    expect(T.savedModelGone("ab12", "judge", "gone:x", "It is gone. Add it.")).toBe(
      "Loop ab12 cannot be carried on: its saved judge, gone:x, cannot be used (It is gone. Add it).",
    );
  });

  // Approved 2026-12-25 (answers.md item 299), with the settings file's place as Windows writes it.
  it("says that a timer loop has no lead now", () => {
    expect(T.noLeadNow(String.raw`~\.tachikoma\settings.json`)).toBe(
      String.raw`This loop was started without --lead, and no lead model is set now. Set TACHI_LEAD, or put "lead": "<provider:model>" in ~\.tachikoma\settings.json.`,
    );
  });

  // Approved 2026-12-25 (answers.md items 299 and 305).
  it("says that a loop keeps its sandbox and network, and its copy only when told so", () => {
    const line = "A loop goes on with the sandbox and network it was started with, so --sandbox and --network cannot be changed here.";
    expect(T.sandboxStays(false)).toBe(line);
    expect(T.sandboxStays(true)).toBe(`${line} Its copy is kept.`);
  });

  // Its command's form approved 2026-12-25 (answers.md item 317).
  it("says which limit has nothing left, with its flag", () => {
    expect(T.nothingLeft("ab12", "rounds", "5", "5", "10")).toBe(
      "Loop ab12 has no rounds left (5 of 5); raise the limit to carry it on, such as: tachi loop resume ab12 --max-rounds 10",
    );
    expect(T.nothingLeft("ab12", "time", "1h", "1h", "2h")).toBe(
      "Loop ab12 has no time left (1h of 1h); raise the limit to carry it on, such as: tachi loop resume ab12 --max-time 2h",
    );
    expect(T.nothingLeft("ab12", "requests", "50", "50", "100")).toBe(
      "Loop ab12 has no requests left (50 of 50); raise the limit to carry it on, such as: tachi loop resume ab12 --max-requests 100",
    );
    expect(T.nothingLeft("ab12", "cost", "$2.03", "$2.00", "4")).toBe(
      "Loop ab12 has no money left ($2.03 of $2.00); raise the limit to carry it on, such as: tachi loop resume ab12 --max-cost 4",
    );
  });

  it("says that a loop's record names another loop", () => {
    expect(T.recordNotRead("ab12", T.OTHER_LOOP)).toBe(
      "Loop ab12 cannot go on: its record could not be read (its first row names another loop). Its record was kept.",
    );
  });

  it("says a loop is carried on, with and without a rounds limit", () => {
    expect(T.carryingOn("ab12", 3, 5)).toBe("Carrying on loop ab12: round 3 of 5.");
    expect(T.carryingOn("ab12", 3)).toBe("Carrying on loop ab12: round 3.");
  });

  it("says a subagent's merge is outstanding, or could not be checked", () => {
    expect(T.mergeOutstanding("ab12")).toBe(
      "Loop ab12 cannot be carried on yet: a subagent's merge into its copy was cut short and has not been undone. Try again.",
    );
    expect(T.mergeUnchecked("ab12", "EACCES")).toBe(
      "Loop ab12 cannot be carried on yet: it could not be checked whether a subagent's merge into its copy was cut short (EACCES). Try again.",
    );
  });
});

// The amounts of each limit as its flag's parser gives them: rounds and requests as counts, time in milliseconds, cost in
// units of a dollar.
describe("loopText: the figures of a limit with nothing left (W35)", () => {
  const MAX = Number.MAX_SAFE_INTEGER;
  const CENT = UNITS_PER_DOLLAR / 100;
  const parse = {
    rounds: T.parseRounds,
    time: (value: string) => parseTime(value, FLAG_NAMES.time),
    requests: (value: string) => parseRequests(value, FLAG_NAMES.requests),
    cost: (value: string) => parseCost(value, FLAG_NAMES.cost),
  };
  // Each example is also given to its flag's own parser, which gives back `amount`.
  type Case = [limit: T.LoopLimit, used: number, max: number, figures: { used: string; max: string; example: string }, amount: number];
  const check = (...[limit, used, max, figures, amount]: Case) => {
    expect(T.limitFigures(limit, used, max)).toEqual(figures);
    expect(parse[limit](figures.example)).toBe(amount);
  };

  it("adds the loop's own limit to what was used", () => {
    check("rounds", 5, 5, { used: "5", max: "5", example: "10" }, 10);
    check("time", 30 * MIN, 30 * MIN, { used: "30m", max: "30m", example: "1h" }, HOUR);
    check("requests", 52, 50, { used: "52", max: "50", example: "102" }, 102);
    check("cost", 200 * CENT, 200 * CENT, { used: "$2.00", max: "$2.00", example: "4" }, 400 * CENT);
  });

  it("counts the used time as it is shown, to the minute or the second", () => {
    check("time", 30 * MIN + 200, 30 * MIN, { used: "30m", max: "30m", example: "1h" }, HOUR);
    check("time", 31 * MIN - 1, 30 * MIN, { used: "30m", max: "30m", example: "1h" }, HOUR);
    check("time", 31 * MIN, 30 * MIN, { used: "31m", max: "30m", example: "1h1m" }, 61 * MIN);
    check("time", 90_000, 90_000, { used: "1m30s", max: "1m30s", example: "3m" }, 3 * MIN);
    check("time", 90_999, 90_000, { used: "1m30s", max: "1m30s", example: "3m" }, 3 * MIN);
    check("time", 91_000, 90_000, { used: "1m31s", max: "1m30s", example: "3m1s" }, 181_000);
  });

  it("counts the used money as it is shown, to the cent", () => {
    check("cost", 500.3 * CENT, 500 * CENT, { used: "$5.00", max: "$5.00", example: "10" }, 1000 * CENT);
    check("cost", 500.5 * CENT - 1, 500 * CENT, { used: "$5.00", max: "$5.00", example: "10" }, 1000 * CENT);
    check("cost", 500.5 * CENT, 500 * CENT, { used: "$5.01", max: "$5.00", example: "10.01" }, 1001 * CENT);
    check("cost", 50 * CENT, 40 * CENT, { used: "$0.50", max: "$0.40", example: "0.90" }, 90 * CENT);
  });

  it("rounds a limit finer than a cent up", () => {
    check("cost", 500.3 * CENT, 500.3 * CENT, { used: "$5.00", max: "$5.00", example: "10.01" }, 1001 * CENT);
    check("cost", 0.2 * CENT, 0.2 * CENT, { used: "$0.00", max: "$0.00", example: "0.01" }, CENT);
  });

  it("gives an example above what was really used and above the limit", () => {
    const cases: [limit: T.LoopLimit, used: number, max: number][] = [];
    for (const over of [0, 1, 999, 1000, 1001, MIN - 1, MIN, MIN + 1]) {
      for (const max of [MIN, 30 * MIN, 1000, 90_000]) cases.push(["time", max + over, max]);
      // Shown as `<1s` at first; the flag takes whole seconds, so only a record changed by hand holds such a limit.
      cases.push(["time", 500 + over, 500]);
    }
    for (const over of [0, 1, CENT / 2 - 1, CENT / 2, CENT / 2 + 1, CENT - 1, CENT, CENT + 1]) {
      for (const max of [1, CENT / 2 - 1, CENT / 2, CENT - 1, CENT, CENT + 1, 500 * CENT]) cases.push(["cost", max + over, max]);
    }
    for (const over of [0, 1]) cases.push(["rounds", 1 + over, 1], ["requests", 1 + over, 1]);
    for (const [limit, used, max] of cases) {
      const amount = parse[limit](T.limitFigures(limit, used, max).example);
      expect(amount, `${limit}: ${used} of ${max}`).toBeGreaterThan(Math.max(used, max));
    }
  });

  it("is never asked about a time shown as `<1m`, as a limit in whole minutes is not used up then", () => {
    const used = { units: 0, requests: 0, rounds: 0 };
    expect(usedUp({ time: MIN }, { ...used, time: MIN - 1 })).toBeUndefined();
    expect(usedUp({ time: MIN }, { ...used, time: MIN })).toBe("time");
    check("time", MIN, MIN, { used: "1m", max: "1m", example: "2m" }, 2 * MIN);
  });

  it("gives the largest value the flag takes when the sum is above it", () => {
    for (const limit of ["rounds", "requests"] as const) {
      check(limit, MAX, MAX, { used: `${MAX}`, max: `${MAX}`, example: `${MAX}` }, MAX);
      check(limit, MAX - 1, 1, { used: `${MAX - 1}`, max: "1", example: `${MAX}` }, MAX);
      check(limit, MAX - 1, 2, { used: `${MAX - 1}`, max: "2", example: `${MAX}` }, MAX);
    }
    // The largest whole minute and the largest whole second are the same time.
    const longest = 2_501_999_792 * HOUR + 59 * MIN;
    expect(longest + 1000).toBeGreaterThan(MAX);
    check("time", longest, 30 * MIN, { used: "2501999792h59m", max: "30m", example: "2501999792h59m" }, longest);
    check("time", longest, 90_000, { used: "2501999792h59m", max: "1m30s", example: "2501999792h59m" }, longest);
    const most = Math.floor(MAX / CENT);
    const text = `${Math.floor(most / 100)}.${String(most % 100).padStart(2, "0")}`;
    check("cost", most * CENT, CENT, { used: `$${text}`, max: "$0.01", example: text }, most * CENT);
  });
});

describe("loopText: other commands meeting a loop (W38 to W40, W69)", () => {
  const holder = { pid: 123, what: "a running loop" } as const;

  it("says each line, with the holder known and not", () => {
    expect(T.copyInUse("ab12", holder)).toBe("ab12 is the copy of a loop that is in use by process 123 (a running loop); try again when it has ended.");
    expect(T.copyInUse("ab12")).toBe("ab12 is the copy of a loop that is in use by another Tachikoma process; try again when it has ended.");
    expect(T.COPY_IN_USE).toBe("in use: a loop's copy");
    expect(T.sessionInUse(holder)).toBe("That session belongs to a loop that is in use by process 123 (a running loop).");
    expect(T.sessionInUse()).toBe("That session belongs to a loop that is in use by another Tachikoma process.");
    expect(T.mergesIntoLoop("ab12/t1", holder)).toBe(
      "ab12/t1 merges into the copy of a loop that is in use by process 123 (a running loop); try again when it has ended.",
    );
    expect(T.mergesIntoLoop("ab12/t1")).toBe(
      "ab12/t1 merges into the copy of a loop that is in use by another Tachikoma process; try again when it has ended.",
    );
  });
});

describe("loopText: a loop's kept copy, and a held lock (part 2b)", () => {
  it("says that a conversation opened by itself does not use the loop's kept copy", () => {
    expect(T.keptCopyNotUsed("ab12")).toBe(
      "This conversation belongs to an unfinished loop with a kept copy, which this session does not use. To carry the loop on in its copy: tachi loop resume ab12",
    );
  });

  it("begins the start line of a sandbox over a kept copy", () => {
    expect(T.keptCopyOf("C:/work/app")).toBe("Sandbox: the loop's kept copy of C:/work/app");
  });

  it("says that a lock is held, as why a merge could not be checked", () => {
    const why =
      "its lock C:/data/ab12.lock is in use, by another Tachikoma or by a program that was given the same process number; it is free once that program ends";
    expect(T.lockInUse("C:/data/ab12.lock")).toBe(why);
    expect(T.mergeUnchecked("ab12", T.lockInUse("C:/data/ab12.lock"))).toBe(
      `Loop ab12 cannot be carried on yet: it could not be checked whether a subagent's merge into its copy was cut short (${why}). Try again.`,
    );
  });
});

describe("loopText: lines the model reads (W41 to W45)", () => {
  it("gives a failed check's output", () => {
    expect(T.checkFailedPrompt("npm test", { code: 1 }, "2 failed\n1 passed")).toBe(
      "Tachikoma's note, not the user's words. The check command (npm test) failed with exit code 1. Its output:\n" +
        "2 failed\n1 passed\n\nGo on with the task until the check passes.",
    );
    expect(T.checkFailedPrompt("npm test", { signal: "SIGKILL" }, "2 failed")).toBe(
      "Tachikoma's note, not the user's words. The check command (npm test) was ended by SIGKILL. Its output:\n" +
        "2 failed\n\nGo on with the task until the check passes.",
    );
  });

  it("gives the task again after a resume, and says the files may have changed only outside a copy", () => {
    const text = "Tachikoma's note, not the user's words. This loop was interrupted and is now carried on. The task:\nfix the tests";
    const joined = (sandbox: "off" | "live" | "copy") =>
      T.carriedOnPrompt("fix the tests", sandbox).map((p) => (p.type === "text" ? p.text : `[${p.type}]`)).join("");
    expect(joined("copy")).toBe(text);
    expect(joined("live")).toBe(`${text}\nFiles in the project may have changed since.`);
    expect(joined("off")).toBe(`${text}\nFiles in the project may have changed since.`);
  });

  it("marks its own sentences around that task as a note, and leaves the user's words as typed and unmarked", () => {
    const line = " /triage new\r\nones  ";
    const opening = {
      type: "text",
      text: "Tachikoma's note, not the user's words. This loop was interrupted and is now carried on. The task:\n",
      from: "note",
    };
    const changed = { type: "text", text: "\nFiles in the project may have changed since.", from: "note" };
    expect(T.carriedOnPrompt(line, "copy")).toStrictEqual([opening, { type: "text", text: line }]);
    expect(T.carriedOnPrompt(line, "live")).toStrictEqual([opening, { type: "text", text: line }, changed]);
    expect(T.carriedOnPrompt(line, "off")).toStrictEqual([opening, { type: "text", text: line }, changed]);
  });

  it("tells after a resume how the last check failed and what it printed, on a line of its own after the rest", () => {
    const task = "fix the tests";
    const parts = (sandbox: "copy" | "off", ...last: [T.LastCheck?]) => T.carriedOnPrompt(task, sandbox, ...last);
    const told = (sandbox: "copy" | "off", last: T.LastCheck) => parts(sandbox, last).at(-1);
    const note = (text: string) => ({ type: "text", text, from: "note" });
    const last = { command: "npm test", check: { code: 1 }, output: "2 failed\n1 passed\n" };
    for (const sandbox of ["copy", "off"] as const) {
      expect(told(sandbox, last)).toStrictEqual(note("\nThe last check (npm test) failed with exit code 1. Its output:\n2 failed\n1 passed\n"));
      expect(parts(sandbox, last).slice(0, -1)).toStrictEqual(parts(sandbox));
      expect(told(sandbox, { ...last, check: { signal: "SIGKILL" } })).toStrictEqual(
        note("\nThe last check (npm test) was ended by SIGKILL. Its output:\n2 failed\n1 passed\n"),
      );
      // Nothing printed is said as a later round says it; an output the record does not have is not spoken of.
      expect(told(sandbox, { ...last, output: "" })).toStrictEqual(note("\nThe last check (npm test) failed with exit code 1. Its output:\n"));
      expect(told(sandbox, { command: "npm test", check: { code: 1 } })).toStrictEqual(note("\nThe last check (npm test) failed with exit code 1."));
    }
  });

  it("describes report_stuck", () => {
    expect(T.STUCK_DESCRIPTION).toBe(
      "Report that you cannot make further progress on this task, with the reason. It ends your turn. Use it only when trying again would not help.",
    );
    expect(T.STUCK_REASON).toBe("Why you are stuck.");
    expect(T.STUCK_RESULT).toBe("Reported.");
  });

  it("describes next_wait", () => {
    expect(T.waitDescription(10 * MIN, 2 * HOUR)).toBe(
      "Choose how long Tachikoma waits before this loop's next round starts: between 10m and 2h, counted from this round's start. You may also leave a short note for the next round, which starts with no memory of this one. If you do not call this, the wait is 2h.",
    );
    expect(T.WAIT_TIME).toBe("A time such as 45m or 1h30m.");
    expect(T.WAIT_NOTE).toBe("A short note for the next round (optional).");
    expect(T.waitSet(45 * MIN)).toBe("The next round starts 45m after this one started.");
    expect(T.waitRefused(10 * MIN, 2 * HOUR, "3h")).toBe("The wait must be between 10m and 2h (got 3h).");
  });

  it("gives the round before's note", () => {
    expect(T.noteBefore("issue 12 is open")).toBe(
      "Tachikoma's note, not the user's words. A note left by this loop's previous round:\nissue 12 is open",
    );
  });
});

describe("loopText: the window (W46 to W59)", () => {
  it("says /loop's usage and refusals", () => {
    expect(T.WINDOW_USAGE).toBe(
      'Usage: /loop --until "<command>" [--max-rounds <n>] <prompt>, /loop --every <time> [--max-rounds <n>] <prompt>, /loop, /loop stop',
    );
    expect(T.WINDOW_NEEDS_LIMIT).toBe(
      "A loop needs a limit: add --max-rounds, or set one first with /budget time, /budget requests or /budget cost.",
    );
    expect(T.NO_COMMANDS).toBe("This loop's rounds can read and edit files but not run commands, as the sandbox is off.");
    expect(T.ALREADY_RUNNING).toBe("A loop is already running; /loop stop ends it.");
    expect(T.NOT_RUNNING).toBe("No loop is running.");
  });

  it("says how each timer round ended, with and without a rounds limit", () => {
    for (const [max, head] of [[5, "Loop round 2 of 5 (t3): "], [undefined, "Loop round 2 (t3): "]] as const) {
      expect(T.windowRound(2, max, "t3", "finished")).toBe(`${head}finished. /tasks t3 shows its answer.`);
      expect(T.windowRound(2, max, "t3", "failed")).toBe(`${head}a request failed. /tasks t3 shows it.`);
      expect(T.windowRound(2, max, "t3", { stuck: "no network." })).toBe(
        `${head}the model reported it was stuck: no network. Nothing was merged; /tasks t3 shows what was kept.`,
      );
      expect(T.windowRound(2, max, "t3", "stopped")).toBe(`${head}stopped.`);
      expect(T.windowRound(2, max, "t3", "merged")).toBe(`${head}stopped, but its changes had already been merged. /tasks t3 shows them.`);
      expect(T.windowRound(2, max, "t3", "noAnswer")).toBe(`${head}ended without an answer. /tasks t3 shows it.`);
    }
  });

  it("ends the reason a timer round's model gave with a full stop, unless it ends a sentence already", () => {
    for (const [reason, said] of [["no way on", "no way on."], ["no way on.", "no way on."], ["why?", "why?"], ["no!", "no!"]])
      expect(T.windowRound(2, 5, "t3", { stuck: reason! })).toBe(
        `Loop round 2 of 5 (t3): the model reported it was stuck: ${said} Nothing was merged; /tasks t3 shows what was kept.`,
      );
  });

  it("shows the running loop, with and without a rounds limit", () => {
    const every = { shortest: 30 * MIN };
    expect(T.untilState("npm test", 2, 5)).toBe('Loop: until "npm test" passes, round 2 of 5.');
    expect(T.untilState("npm test", 2)).toBe('Loop: until "npm test" passes, round 2.');
    expect(T.everyState(every, 2, 5, "12m")).toBe("Loop: every 30m, round 2 of 5, next in 12m.");
    expect(T.everyState(every, 2, undefined, "12m")).toBe("Loop: every 30m, round 2, next in 12m.");
    expect(T.everyState(every, 2, 5)).toBe("Loop: every 30m, round 2 of 5 running.");
    expect(T.everyState({ shortest: 10 * MIN, longest: 2 * HOUR }, 2)).toBe("Loop: every 10m-2h, round 2 running.");
  });

  it("says how a loop ended", () => {
    expect(T.WINDOW_ENDED).toEqual({
      stopped: "The loop was stopped.",
      turn: "The loop ended: the turn was stopped.",
      passed: "The loop is done: the check passed.",
      closing: "The loop ended: the window is closing.",
    });
  });

  it("says a limit was not removed", () => {
    const end = "limit was not removed: the running loop would have no limit left. Set another limit first, or /loop stop.";
    expect(T.lastLimit("time")).toBe(`The time ${end}`);
    expect(T.lastLimit("requests")).toBe(`The request ${end}`);
    expect(T.lastLimit("cost")).toBe(`The cost ${end}`);
    const alone =
      "limit was not removed: the running loop would be left with the cost limit alone, which never runs out on ollama:qwen3, a model on this computer. Set another limit first, or /loop stop.";
    expect(T.costLeftAlone("time", LOCAL)).toBe(`The time ${alone}`);
    expect(T.costLeftAlone("requests", LOCAL)).toBe(`The request ${alone}`);
  });

  it("says a model on this computer was not taken", () => {
    expect(T.localNotLead(LOCAL)).toBe(
      "ollama:qwen3 was not made the lead: it runs on this computer and costs nothing, and the running loop's only limit is the cost limit. Set another limit first, or /loop stop.",
    );
    for (const entry of ["lead", "worker", "fallback"] as const) {
      expect(T.localSettingStays(entry, LOCAL, "openai:gpt-6")).toBe(
        `settings.json: "${entry}": ollama:qwen3 runs on this computer and costs nothing, and the running loop's only limit is the cost limit; it stays openai:gpt-6.`,
      );
    }
  });

  it("writes the status line's part", () => {
    expect(T.loopPart(2, 5)).toBe("loop 2 of 5");
    expect(T.loopPart(2)).toBe("loop 2");
    expect(T.nextPart("12m")).toBe("loop: next in 12m");
  });

  it("writes the commands list's entry and the menu's", () => {
    expect(T.LOOP_COMMAND).toBe("/loop [--until <command>|--every <time> [--max-rounds <n>] <prompt>|stop]");
    expect(T.LOOP_MENU).toEqual({ label: "/loop", note: "Repeat a prompt until a command passes, or on a timer; /loop stop ends it" });
  });
});
