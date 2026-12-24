import { describe, expect, it } from "vitest";
import { Budget, type BudgetSnapshot, UNITS_PER_DOLLAR } from "../../src/core/budget.js";
import * as T from "../../src/core/budgetText.js";
import { oneOf, taskCount } from "../../src/clilib.js";

// Release 12a plan, step 7: every line of the plan's section 3 (W1 to W44 and W54), approved by the user 2026-12-09
// (answers.md items 14 and 16), compared word for word with the plan for sample values; the zero forms and the
// precision with no time limit (answers.md item 28); the parsers and the formatters. Every figure below is a test
// fixture (the plan's A17).

const U = UNITS_PER_DOLLAR;
const MIN = 60_000;
const HOUR = 60 * MIN;
const usd = (cents: number) => (cents * U) / 100;
// One unit written in dollars (a billionth of a dollar today), and one place finer.
const PLACES = String(U).length - 1;
const ONE_UNIT = `0.${"0".repeat(PLACES - 1)}1`;
const FINER = `0.${"0".repeat(PLACES)}1`;

function snap(o: {
  time?: [number, number | undefined];
  requests?: [number, number | undefined];
  cost?: [number, number | undefined];
  unknown?: number;
}): BudgetSnapshot {
  const [tu, tm] = o.time ?? [0, undefined];
  const [ru, rm] = o.requests ?? [0, undefined];
  const [cu, cm] = o.cost ?? [0, undefined];
  return { time: { used: tu, max: tm }, requests: { used: ru, max: rm }, cost: { used: cu, max: cm }, unknown: o.unknown ?? 0, blocked: undefined };
}

// The plan's sample values: 14m of 1h, 12 of 50 requests, $0.42 of $2.00.
const SAMPLE = snap({ time: [14 * MIN, HOUR], requests: [12, 50], cost: [usd(42), usd(200)] });

describe("budgetText: the limit lines (W1 to W8)", () => {
  it("says each limit's window line word for word", () => {
    const s = snap({ time: [HOUR, HOUR], requests: [50, 50], cost: [usd(203), usd(200)] });
    expect(T.limitLine("time", s, "working")).toBe("The time limit ran out: 1h of 1h (working time). Raise it with /budget to go on.");
    expect(T.limitLine("time", s, "wall")).toBe("The time limit ran out: 1h of 1h (wall-clock time). Raise it with /budget to go on.");
    expect(T.limitLine("requests", s, "working")).toBe("The request limit ran out: 50 of 50 requests. Raise it with /budget to go on.");
    expect(T.limitLine("cost", s, "working")).toBe("The cost limit ran out: $2.03 of $2.00. Raise it with /budget to go on.");
  });

  it("says the unknown charge's window line, singular and plural", () => {
    const one = snap({ cost: [usd(42), usd(200)], unknown: 1 });
    const two = snap({ cost: [usd(42), usd(200)], unknown: 2 });
    expect(T.limitLine("unknown", one, "working")).toBe(
      "A request's charge was not reported, so the cost limit cannot be counted on alone: $0.42 of $2.00 confirmed, 1 request unknown. Add a time or request limit with /budget to go on.",
    );
    expect(T.limitLine("unknown", two, "working")).toBe(
      "A request's charge was not reported, so the cost limit cannot be counted on alone: $0.42 of $2.00 confirmed, 2 requests unknown. Add a time or request limit with /budget to go on.",
    );
  });

  it("says the -p lines, with no /budget in them", () => {
    const s = snap({ time: [HOUR, HOUR], requests: [50, 50], cost: [usd(203), usd(200)] });
    expect(T.limitLine("time", s, "working", true)).toBe("The time limit ran out: 1h of 1h (working time).");
    expect(T.limitLine("time", s, "wall", true)).toBe("The time limit ran out: 1h of 1h (wall-clock time).");
    expect(T.limitLine("requests", s, "working", true)).toBe("The request limit ran out: 50 of 50 requests.");
    expect(T.limitLine("cost", s, "working", true)).toBe("The cost limit ran out: $2.03 of $2.00.");
    expect(T.limitLine("unknown", snap({ cost: [usd(42), usd(200)], unknown: 1 }), "working", true)).toBe(
      "A request's charge was not reported, so the cost limit cannot be counted on alone: $0.42 of $2.00 confirmed, 1 request unknown. Run again with --max-time or --max-requests as well.",
    );
  });
});

describe("budgetText: /budget's three lines (W9 to W13)", () => {
  it("writes each limit set, and how time counts", () => {
    expect(T.budgetLines(SAMPLE, "working")).toEqual([
      "Time: 14m of 1h, 46m left (working time)",
      "Requests: 12 of 50, 38 left",
      "Cost: $0.42 confirmed of $2.00, $1.58 left",
    ]);
    expect(T.budgetLines(SAMPLE, "wall")[0]).toBe("Time: 14m of 1h, 46m left (wall-clock time)");
  });

  it("writes each limit unset, time to the minute (answers.md item 28, Q2)", () => {
    const s = snap({ time: [14 * MIN + 5000, undefined], requests: [12, undefined], cost: [usd(42), undefined] });
    expect(T.budgetLines(s, "working")).toEqual([
      "Time: 14m, no limit (working time)",
      "Requests: 12, no limit",
      "Cost: $0.42 confirmed, no limit",
    ]);
    expect(T.budgetLines(snap({ time: [59_999, undefined] }), "working")[0]).toBe("Time: <1m, no limit (working time)");
    expect(T.budgetLines(snap({}), "wall")[0]).toBe("Time: <1m, no limit (wall-clock time)");
  });

  it("adds the charges not reported to the cost line, singular and plural", () => {
    expect(T.budgetLines(snap({ cost: [usd(42), usd(200)], unknown: 2 }), "working")[2]).toBe(
      "Cost: $0.42 confirmed of $2.00, $1.58 left, and 2 requests whose charge was not reported",
    );
    expect(T.budgetLines(snap({ cost: [usd(42), undefined], unknown: 1 }), "working")[2]).toBe(
      "Cost: $0.42 confirmed, no limit, and 1 request whose charge was not reported",
    );
  });

  it("writes zero left in the unit shown, and used under a second as <1s (answers.md item 28, Q1)", () => {
    expect(T.budgetLines(snap({ time: [HOUR, HOUR] }), "working")[0]).toBe("Time: 1h of 1h, 0m left (working time)");
    expect(T.budgetLines(snap({ time: [400, 90_000] }), "working")[0]).toBe("Time: <1s of 1m30s, 1m30s left (working time)");
    expect(T.budgetLines(snap({ time: [91_000, 90_000] }), "working")[0]).toBe("Time: 1m31s of 1m30s, 0s left (working time)");
  });

  // A timer loop's round can be handed a limit that is no whole number of seconds (release 13a; answers.md item 178 (c)).
  it("writes less than a second left as 0s", () => {
    expect(T.budgetLines(snap({ time: [5400, 5400] }), "wall")[0]).toBe("Time: 5s of 5s, 0s left (wall-clock time)");
    expect(T.budgetLines(snap({ time: [4400, 5400] }), "wall")[0]).toBe("Time: 4s of 5s, 1s left (wall-clock time)");
    expect(T.limitsText(snap({ time: [5400, 5400] }), "wall")).toContain("time 5s used of 5s, 0s left (");
    expect(T.limitsText(snap({ time: [0, 999] }), "wall")).toContain("time <1s used of 0s, 0s left (");
    expect(T.limitsText(snap({ time: [0, 1000] }), "wall")).toContain("time <1s used of 1s, 1s left (");
  });

  it("works left from zero used when used shows <1m", () => {
    expect(T.budgetLines(snap({ time: [30_000, 45 * MIN] }), "working")[0]).toBe("Time: <1m of 45m, 45m left (working time)");
  });

  it("never writes left below zero", () => {
    const s = snap({ time: [2 * HOUR, HOUR], requests: [60, 50], cost: [usd(250), usd(200)] });
    expect(T.budgetLines(s, "working")).toEqual([
      "Time: 2h of 1h, 0m left (working time)",
      "Requests: 60 of 50, 0 left",
      "Cost: $2.50 confirmed of $2.00, $0.00 left",
    ]);
  });

  it("writes used time to the minute or to the second by the limit, rounded down", () => {
    expect(T.budgetLines(snap({ time: [HOUR - 1, HOUR] }), "working")[0]).toBe("Time: 59m of 1h, 1m left (working time)");
    expect(T.budgetLines(snap({ time: [89_999, 90_000] }), "working")[0]).toBe("Time: 1m29s of 1m30s, 1s left (working time)");
    expect(T.budgetLines(snap({ time: [75 * MIN + 59_000, 2 * HOUR] }), "working")[0]).toBe("Time: 1h15m of 2h, 45m left (working time)");
    expect(T.budgetLines(snap({ time: [3_725_400, 3_725_000] }), "working")[0]).toBe("Time: 1h2m5s of 1h2m5s, 0s left (working time)");
  });

  it("writes a spend a hair under the limit from the real numbers, and the controller has not run out", () => {
    const b = new Budget({ limits: { cost: 2 * U } });
    b.settle({ units: 2 * U - 1 });
    expect(T.budgetLines(b.snapshot(), b.counts)[2]).toBe("Cost: $2.00 confirmed of $2.00, $0.00 left");
    expect(T.costPart("anthropic:claude-opus-5-5", b.snapshot())).toBe("$2.00 of $2.00");
    expect(b.turnRefusal()).toBeUndefined();
    expect(b.snapshot().blocked).toBeUndefined();
  });

  it("rounds dollars to the nearest cent, a half cent up, from exact counts", () => {
    expect(T.dollars(U / 200)).toBe("$0.01"); // half a cent
    expect(T.dollars(U / 200 - 1)).toBe("$0.00");
    expect(T.dollars(usd(199) + U / 200)).toBe("$2.00"); // $1.995
    expect(T.dollars(0)).toBe("$0.00");
    expect(T.dollars(1234 * U + usd(5))).toBe("$1234.05");
  });
});

describe("budgetText: /budget changes (W14 to W19)", () => {
  it("says each set and removal", () => {
    expect(T.limitSet("time", 45 * MIN, "working")).toBe("Time limit set to 45m (working time).");
    expect(T.limitSet("time", 45 * MIN, "wall")).toBe("Time limit set to 45m (wall-clock time).");
    expect(T.limitSet("requests", 100, "working")).toBe("Request limit set to 100.");
    expect(T.limitSet("cost", 3 * U, "working")).toBe("Cost limit set to $3.00.");
    expect(T.limitRemoved("time")).toBe("Time limit removed.");
    expect(T.limitRemoved("requests")).toBe("Request limit removed.");
    expect(T.limitRemoved("cost")).toBe("Cost limit removed.");
  });

  it("gives the usage line", () => {
    expect(T.BUDGET_USAGE).toBe("Usage: /budget, /budget time <time|off>, /budget requests <n|off>, /budget cost <dollars|off>");
  });

  it("refuses a bad value with the command's name", () => {
    expect(() => T.parseTime("x", T.BUDGET_NAMES.time)).toThrow('/budget time must be a time such as 90s, 30m, 1h or 1h30m (got "x")');
    expect(() => T.parseRequests("x", T.BUDGET_NAMES.requests)).toThrow('/budget requests must be a whole number from 1 (got "x")');
    expect(() => T.parseCost("x", T.BUDGET_NAMES.cost)).toThrow(
      '/budget cost must be a number of US dollars above 0, such as 2 or 0.50 (got "x")',
    );
  });
});

describe("budgetText: a dollar limit with a model that has no price (W20 to W25)", () => {
  const m = "openai:gpt-6";
  it("says each refusal", () => {
    expect(T.noPriceAtLaunch(m)).toBe(
      "--max-cost needs --max-time or --max-requests as well: openai:gpt-6 has no price, so what it spends cannot be counted.",
    );
    expect(T.costNotSet(m)).toBe(
      "The cost limit was not set: openai:gpt-6 has no price, so a cost limit needs a time or request limit as well. Set one first with /budget time or /budget requests.",
    );
    expect(T.notRemoved("time", m)).toBe(
      "The time limit was not removed: openai:gpt-6 has no price, so the cost limit needs a time or request limit as well.",
    );
    expect(T.notRemoved("requests", m)).toBe(
      "The request limit was not removed: openai:gpt-6 has no price, so the cost limit needs a time or request limit as well.",
    );
    expect(T.notLead(m)).toBe(
      "openai:gpt-6 was not made the lead: it has no price, so the cost limit needs a time or request limit as well (/budget time or /budget requests).",
    );
    expect(T.settingStays("worker", m, "anthropic:claude-haiku-5-5")).toBe(
      'settings.json: "worker": openai:gpt-6 has no price, so the cost limit needs a time or request limit as well; it stays anthropic:claude-haiku-5-5.',
    );
  });

  it("says a skill's line, whole and its ending", () => {
    expect(T.noPriceStays(m)).toBe("openai:gpt-6 has no price, so the cost limit needs a time or request limit as well.");
    expect(T.skillStays("review", m)).toBe(
      "/review stays on the lead: openai:gpt-6 has no price, so the cost limit needs a time or request limit as well.",
    );
    expect(T.forkStays("review", "anthropic:claude-opus-5-5", m)).toBe(
      "/review's subagent stays on anthropic:claude-opus-5-5: openai:gpt-6 has no price, so the cost limit needs a time or request limit as well.",
    );
  });
});

describe("budgetText: reasons, skips and what the model reads (W26 to W33)", () => {
  it("gives the four reasons", () => {
    expect(T.reasonText("time")).toBe("the time limit ran out");
    expect(T.reasonText("requests")).toBe("the request limit ran out");
    expect(T.reasonText("cost")).toBe("the cost limit ran out");
    expect(T.reasonText("unknown")).toBe("a request's charge was not reported, and the cost limit cannot be counted on alone");
  });

  it("says the skipped lines", () => {
    expect(T.skipped("lesson", "time")).toBe("Skipped the lesson question: the time limit ran out.");
    expect(T.skipped("offer", "unknown")).toBe(
      "Skipped the skill offer: a request's charge was not reported, and the cost limit cannot be counted on alone.",
    );
  });

  it("says the model's lines", () => {
    expect(T.notRun("cost")).toBe("Not run: the cost limit ran out.");
    expect(T.stoppedPartWay("time")).toBe("Stopped: the time limit ran out.");
    expect(T.noSubagent("requests")).toBe("No subagent was started: the request limit ran out.");
    expect(T.subagentStopped("t3", "time")).toBe("t3 was stopped: the time limit ran out.");
    expect(T.subagentNotStarted("t3", "requests")).toBe("t3 was not started: the request limit ran out.");
    expect(T.backgroundStopped("t3", "npm run build", "cost")).toBe(
      "Background command t3 (npm run build) was stopped: the cost limit ran out.",
    );
    expect(T.judgeNotAsked("unknown")).toBe(
      "the judge could not be asked: a request's charge was not reported, and the cost limit cannot be counted on alone",
    );
  });
});

describe("budgetText: flags, settings and help (W34 to W40)", () => {
  it("gives the help lines", () => {
    expect(T.HELP_FLAGS).toBe(
      [
        "  --max-time <time>     stop the work after this long, such as 90s, 30m, 1h or 1h30m (no limit unless set)",
        "  --max-requests <n>    stop after this many model requests (no limit unless set)",
        "  --max-cost <dollars>  stop once this many US dollars are spent, such as 2 or 0.50 (no limit unless set);",
        "                        with a model that has no price it needs --max-time or --max-requests too",
        "  --time-counts <kind>  working | wall (default: working): whether --max-time counts only the time Tachikoma",
        '                        is working, or all the time since launch (to keep it, set "timeLimitCounts")',
      ].join("\n"),
    );
    expect(T.HELP_BUDGET).toBe(
      "/budget shows the limits and what is used (/budget time 45m, /budget requests 100 and /budget cost 3 set one; /budget cost off removes it),",
    );
    expect(T.BUDGET_COMMAND).toBe("/budget [time|requests|cost <value|off>]");
    expect(T.BUDGET_MENU).toEqual({ label: "/budget", note: "Show the limits and what is used; /budget cost 3 sets one, /budget cost off removes it" });
  });

  it("refuses bad flags with the flag's words", () => {
    expect(() => T.parseTime("90", T.FLAG_NAMES.time)).toThrow('--max-time must be a time such as 90s, 30m, 1h or 1h30m (got "90")');
    expect(() => T.parseRequests("0", T.FLAG_NAMES.requests)).toThrow('--max-requests must be a whole number from 1 (got "0")');
    expect(() => T.parseCost("0", T.FLAG_NAMES.cost)).toThrow('--max-cost must be a number of US dollars above 0, such as 2 or 0.50 (got "0")');
    expect(() => T.parseTimeCounts("all", "--time-counts")).toThrow('--time-counts must be one of: working, wall (got "all")');
  });

  it("words a bad request count as taskCount does, and a bad time-counts as oneOf does", () => {
    expect(() => taskCount("x", "--max-requests")).toThrow('--max-requests must be a whole number from 1 (got "x")');
    expect(() => oneOf("--time-counts", "all", ["working", "wall"])).toThrow('--time-counts must be one of: working, wall (got "all")');
  });

  it("reads how time counts, and words the settings entry", () => {
    expect(T.parseTimeCounts("working", "--time-counts")).toBe("working");
    expect(T.parseTimeCounts("wall", "--time-counts")).toBe("wall");
    expect(T.parseTimeCounts(undefined, "--time-counts")).toBeUndefined();
    expect(() => T.parseTimeCounts("Wall", 'settings.json: "timeLimitCounts"')).toThrow(
      'settings.json: "timeLimitCounts" must be one of: working, wall (got "Wall")',
    );
    expect(T.TIME_COUNTS_LIVE).toBe('"timeLimitCounts" changes in settings.json take effect at the next launch');
  });
});

describe("budgetText: the parsers", () => {
  it("reads times: hours, minutes, seconds in that order", () => {
    expect(T.parseTime("90s", "--max-time")).toBe(90_000);
    expect(T.parseTime("30m", "--max-time")).toBe(30 * MIN);
    expect(T.parseTime("1h", "--max-time")).toBe(HOUR);
    expect(T.parseTime("1h30m", "--max-time")).toBe(90 * MIN);
    expect(T.parseTime("1h2m5s", "--max-time")).toBe(3_725_000);
    expect(T.parseTime("0h30m", "--max-time")).toBe(30 * MIN);
  });

  it("refuses bad times", () => {
    const huge = "9".repeat(13) + "h"; // its milliseconds are past what the program holds exactly
    for (const x of ["", "0", "0s", "0h0m", "90", "1.5h", "-1", "1e1", "m30", "30m1h", "1h 30m", "1H", " 1h", huge]) {
      expect(() => T.parseTime(x, "--max-time"), x).toThrow(`--max-time must be a time such as 90s, 30m, 1h or 1h30m (got "${x}")`);
    }
  });

  it("reads request counts", () => {
    expect(T.parseRequests("2", "--max-requests")).toBe(2);
    expect(T.parseRequests("100", "--max-requests")).toBe(100);
    expect(T.parseRequests(String(Number.MAX_SAFE_INTEGER), "--max-requests")).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("refuses bad request counts, a 30-digit one among them", () => {
    const big = "1".repeat(30);
    for (const x of ["", "0", "-1", "1.5", "1e1", " 8", "0x10", big, String(Number.MAX_SAFE_INTEGER + 1)]) {
      expect(() => T.parseRequests(x, "--max-requests"), x).toThrow(`--max-requests must be a whole number from 1 (got "${x}")`);
    }
  });

  it("reads dollars as units", () => {
    expect(T.parseCost("2", "--max-cost")).toBe(2 * U);
    expect(T.parseCost("0.50", "--max-cost")).toBe(U / 2);
    expect(T.parseCost("2.5", "--max-cost")).toBe(2.5 * U);
    expect(T.parseCost(ONE_UNIT, "--max-cost")).toBe(1);
  });

  it("reads a figure with no digit on one side of the point (answers.md item 28, Q3)", () => {
    expect(T.parseCost(".5", "--max-cost")).toBe(U / 2);
    expect(T.parseCost("2.", "--max-cost")).toBe(2 * U);
    expect(T.parseCost(".5", T.BUDGET_NAMES.cost)).toBe(U / 2);
    expect(T.parseCost("2.", T.BUDGET_NAMES.cost)).toBe(2 * U);
  });

  it("refuses bad dollars, a figure too large to hold exactly among them", () => {
    const tooBig = "9".repeat(10); // ten billion dollars is past what the program holds exactly in units
    for (const x of ["", ".", "0", "0.0", ".0", "-1", "1e1", "$2", "2,5", "1.2.3", "Infinity", "NaN", " 2", FINER, tooBig]) {
      expect(() => T.parseCost(x, "--max-cost"), x).toThrow(`--max-cost must be a number of US dollars above 0, such as 2 or 0.50 (got "${x}")`);
    }
  });

  it("gives limits the controller takes", () => {
    expect(() => new Budget({ limits: { time: T.parseTime("1h30m", "t"), requests: T.parseRequests("100", "r"), cost: T.parseCost(".5", "c") } })).not.toThrow();
  });
});

describe("budgetText: the time formatter", () => {
  it("writes time as the flag is written", () => {
    expect(T.timeText(90_000)).toBe("1m30s");
    expect(T.timeText(45 * MIN)).toBe("45m");
    expect(T.timeText(HOUR)).toBe("1h");
    expect(T.timeText(90 * MIN)).toBe("1h30m");
    expect(T.timeText(26 * HOUR + 5000)).toBe("26h5s");
  });
});

describe("budgetText: the status line's parts (W41 to W43)", () => {
  it("writes the cost part", () => {
    expect(T.costPart("anthropic:claude-opus-5-5", SAMPLE)).toBe("$0.42 of $2.00");
    expect(T.costPart("anthropic:claude-opus-5-5", { ...SAMPLE, unknown: 1 })).toBe("$0.42+ of $2.00");
    expect(T.costPart("chatgpt:gpt-6", snap({ cost: [0, usd(200)] }))).toBe("ChatGPT plan + $0.00 of $2.00");
  });

  it("writes the time part, <1s under a second (answers.md item 28, Q1)", () => {
    expect(T.timePart(SAMPLE)).toBe("⏱ 14m of 1h");
    expect(T.timePart(snap({ time: [400, 90_000] }))).toBe("⏱ <1s of 1m30s");
    expect(T.timePart(snap({ time: [30_000, HOUR] }))).toBe("⏱ <1m of 1h");
  });

  it("writes the requests part", () => {
    expect(T.requestsPart(SAMPLE)).toBe("12 of 50 requests");
  });
});

describe("budgetText: the controller's own stop gone wrong (W44) and a held settings change (W54)", () => {
  it("says the fault line in the window and with -p", () => {
    expect(T.stopFault("boom")).toBe(
      "Something went wrong while a spending limit was stopping the work (boom). Nothing new will start; check /tasks for anything still running.",
    );
    expect(T.stopFault("boom", true)).toBe("Something went wrong while a spending limit was stopping the work (boom). Nothing new will start.");
  });

  it("says the held change with each of the four reasons", () => {
    const end = ". Save the file again once the limit is raised.";
    const start = "The change to settings.json was not applied: ";
    expect(T.settingsHeld("time")).toBe(`${start}the time limit ran out${end}`);
    expect(T.settingsHeld("requests")).toBe(`${start}the request limit ran out${end}`);
    expect(T.settingsHeld("cost")).toBe(`${start}the cost limit ran out${end}`);
    expect(T.settingsHeld("unknown")).toBe(`${start}a request's charge was not reported, and the cost limit cannot be counted on alone${end}`);
  });
});

// Release 12a plan, step 25: what the model is told of its limits, W55 on the first line and W56 on the second
// (section 3.15, approved by the user 2026-12-09, answers.md item 21), every sample line of that section word for word.
describe("budgetText: the model's limits line and pacing hint (W55, W56)", () => {
  const W56 =
    "Tachikoma stops the work itself when a limit runs out, so there is no need to hurry, stop early or write hand-off notes because of these figures. Use what is left to do the task well.";
  const lines = (s: BudgetSnapshot, counts: "working" | "wall" = "working") => T.limitsText(s, counts)?.split("\n");

  it("writes each of the seven combinations of limits word for word, W56 on the second line", () => {
    const cases: [BudgetSnapshot, string][] = [
      [snap({ time: [14 * MIN, HOUR] }), "Tachikoma's note, not the user's words. Limits on this session at this point, shared by all its work: time 14m used of 1h, 46m left (only time spent working counts)."],
      [snap({ requests: [12, 50] }), "Tachikoma's note, not the user's words. Limits on this session at this point, shared by all its work: model requests 12 used of 50, 38 left."],
      [snap({ cost: [usd(42), usd(200)] }), "Tachikoma's note, not the user's words. Limits on this session at this point, shared by all its work: cost $0.42 used of $2.00, $1.58 left."],
      [snap({ time: [14 * MIN, HOUR], requests: [12, 50] }), "Tachikoma's note, not the user's words. Limits on this session at this point, shared by all its work: time 14m used of 1h, 46m left (only time spent working counts); model requests 12 used of 50, 38 left."],
      [snap({ time: [14 * MIN, HOUR], cost: [usd(42), usd(200)] }), "Tachikoma's note, not the user's words. Limits on this session at this point, shared by all its work: time 14m used of 1h, 46m left (only time spent working counts); cost $0.42 used of $2.00, $1.58 left."],
      [snap({ requests: [12, 50], cost: [usd(42), usd(200)] }), "Tachikoma's note, not the user's words. Limits on this session at this point, shared by all its work: model requests 12 used of 50, 38 left; cost $0.42 used of $2.00, $1.58 left."],
      [SAMPLE, "Tachikoma's note, not the user's words. Limits on this session at this point, shared by all its work: time 14m used of 1h, 46m left (only time spent working counts); model requests 12 used of 50, 38 left; cost $0.42 used of $2.00, $1.58 left."],
    ];
    for (const [s, w55] of cases) expect(lines(s)).toEqual([w55, W56]);
  });

  it("writes wall-clock counting and charges not reported, one and two", () => {
    expect(lines({ ...SAMPLE, unknown: 1 }, "wall")).toEqual([
      "Tachikoma's note, not the user's words. Limits on this session at this point, shared by all its work: time 14m used of 1h, 46m left (all time since launch counts); model requests 12 used of 50, 38 left; cost $0.42 confirmed of $2.00, $1.58 left, not counting 1 request whose charge was not reported.",
      W56,
    ]);
    expect(lines({ ...SAMPLE, unknown: 2 }, "wall")).toEqual([
      "Tachikoma's note, not the user's words. Limits on this session at this point, shared by all its work: time 14m used of 1h, 46m left (all time since launch counts); model requests 12 used of 50, 38 left; cost $0.42 confirmed of $2.00, $1.58 left, not counting 2 requests whose charge was not reported.",
      W56,
    ]);
  });

  it("gives no text when no limit is set, a charge not reported or not", () => {
    expect(T.limitsText(snap({ time: [14 * MIN, undefined], requests: [12, undefined], cost: [usd(42), undefined] }), "working")).toBeUndefined();
    expect(T.limitsText(snap({ unknown: 2 }), "wall")).toBeUndefined();
  });

  it("never writes left below zero when a limit is passed", () => {
    expect(lines(snap({ time: [2 * HOUR, HOUR], requests: [60, 50], cost: [usd(250), usd(200)] }))![0]).toBe(
      "Tachikoma's note, not the user's words. Limits on this session at this point, shared by all its work: time 2h used of 1h, 0m left (only time spent working counts); model requests 60 used of 50, 0 left; cost $2.50 used of $2.00, $0.00 left.",
    );
  });
});

// Release 12c plan, step 1: the budget's words for money set aside for a Claude Code task (W105 to W111, with W110d by
// QE's answer 1), approved by the user with the plan on 2026-12-17, compared word for word with the plan. Nothing calls
// them until step 8.
describe("budgetText: money set aside for a Claude Code task (W105 to W111)", () => {
  it("gives the reason (W105) and the line when it refuses a turn (W106)", () => {
    expect(T.ASIDE_REASON).toBe("the rest of the cost limit is set aside for a Claude Code task");
    expect(T.asideLine(["t3"], usd(400), usd(600), usd(1000))).toBe(
      "The rest of the cost limit is set aside for t3 until it ends: $4.00 spent and $6.00 set aside, of $10.00. Stop it with /tasks stop, or raise the limit with /budget, to go on.",
    );
    expect(T.asideLine(["t3", "t5"], usd(400), usd(600), usd(1000), true)).toBe(
      "The rest of the cost limit is set aside for t3, t5 until it ends: $4.00 spent and $6.00 set aside, of $10.00.",
    );
  });

  it("gives /budget's and the status line's parts (W107 to W109) and the model's (W111)", () => {
    expect(T.asideFor(usd(600), ["t3"])).toBe(", $6.00 set aside for t3");
    expect(T.countedFor(usd(600), ["t3", "t5"])).toBe(", with $6.00 counted for t3, t5, whose cost was not reported");
    expect(T.asideCostPart(usd(400), usd(600), usd(1000))).toBe("$4.00 + $6.00 set aside of $10.00");
    expect(T.asideNote(usd(600))).toBe("; $6.00 of what is left is set aside for a Claude Code task");
  });

  it("gives /budget's refusals (W110)", () => {
    const shown = "Claude Code on the API key (opus)";
    expect(T.costNotChanged("t3", shown, usd(600), usd(1000), usd(400), usd(600))).toBe(
      "The cost limit was not changed: t3 (Claude Code on the API key (opus)) is running with $6.00 set aside, so the limit must be at least $10.00 ($4.00 spent plus $6.00 set aside). Stop it with /tasks stop t3 to go lower.",
    );
    expect(T.costCapMissing("t3", shown)).toBe(
      "The cost limit was not set: t3 (Claude Code on the API key (opus)) was started with no cost cap and is still running. Stop it with /tasks stop t3 first.",
    );
    expect(T.timeStays("t3", "Claude Code")).toBe(
      "The time limit was not removed: t3 (Claude Code) is running, and with another limit set, time is the only limit Tachikoma can enforce on it. Stop it with /tasks stop t3 first.",
    );
    expect(T.requestsNeedTime("t3", shown)).toBe(
      "The request limit was not set: t3 (Claude Code on the API key (opus)) is running with no time limit, and time is the only limit Tachikoma can enforce on it. Set a time limit with /budget time first, or stop it with /tasks stop t3.",
    );
    // W110e (Codex review fix, answers.md item 99).
    expect(T.costNeedsTime("t3", shown)).toBe(
      "The cost limit was not set: t3 (Claude Code on the API key (opus)) is running with no time limit, and time is the only limit Tachikoma can enforce on it. Set a time limit with /budget time first, or stop it with /tasks stop t3.",
    );
  });
});

// Release 12c plan, step 8: the same words in the lines that word a reason or show the cost, from the controller's
// snapshot: $4 spent of $10 with $6 set aside, the plan's figures (test fixtures, A17).
describe("budgetText: money set aside, in the lines (W105 to W109, W111)", () => {
  const W105 = "the rest of the cost limit is set aside for a Claude Code task";
  const aside = (ids: [string, number][], used = usd(400), max: number | undefined = usd(1000)): BudgetSnapshot => ({
    ...snap({ cost: [used, max] }),
    aside: ids.map(([id, units]) => ({ id, units })),
  });

  it("words the reason (W105) in every frame and its line (W106), in the window and with -p", () => {
    expect([T.reasonText("aside"), T.notRun("aside"), T.noSubagent("aside"), T.subagentNotStarted("t2", "aside")]).toEqual([
      W105, `Not run: ${W105}.`, `No subagent was started: ${W105}.`, `t2 was not started: ${W105}.`,
    ]);
    expect(T.skipped("lesson", "aside")).toBe(`Skipped the lesson question: ${W105}.`);
    expect(T.settingsHeld("aside")).toBe(`The change to settings.json was not applied: ${W105}. Save the file again once the limit is raised.`);
    const s = aside([["t3", usd(200)], ["t5", usd(400)]]);
    expect(T.limitLine("aside", s, "working")).toBe(
      "The rest of the cost limit is set aside for t3, t5 until it ends: $4.00 spent and $6.00 set aside, of $10.00. Stop it with /tasks stop, or raise the limit with /budget, to go on.",
    );
    expect(T.limitLine("aside", s, "working", true)).toBe(
      "The rest of the cost limit is set aside for t3, t5 until it ends: $4.00 spent and $6.00 set aside, of $10.00.",
    );
  });

  it("adds the set-aside after left (W107) and the sums counted at the end (W108) of /budget's cost line", () => {
    expect(T.budgetLines(aside([["t3", usd(600)]]), "working")[2]).toBe("Cost: $4.00 confirmed of $10.00, $6.00 left, $6.00 set aside for t3");
    expect(T.budgetLines({ ...aside([["t3", usd(200)], ["t5", usd(400)]]), unknown: 1 }, "working")[2]).toBe(
      "Cost: $4.00 confirmed of $10.00, $6.00 left, $6.00 set aside for t3, t5, and 1 request whose charge was not reported",
    );
    const counted = { ...snap({ cost: [usd(1000), usd(1000)] }), counted: [{ id: "t3", units: usd(200) }, { id: "t5", units: usd(400) }] };
    expect(T.budgetLines(counted, "working")[2]).toBe(
      "Cost: $10.00 confirmed of $10.00, $0.00 left, with $6.00 counted for t3, t5, whose cost was not reported",
    );
    expect(T.budgetLines({ ...counted, cost: { used: usd(600), max: undefined }, unknown: 2 }, "working")[2]).toBe(
      "Cost: $6.00 confirmed, no limit, and 2 requests whose charge was not reported, with $6.00 counted for t3, t5, whose cost was not reported",
    );
    expect(T.budgetLines(aside([]), "working")[2]).toBe("Cost: $4.00 confirmed of $10.00, $6.00 left");
  });

  // Step 8 review (answers.md item 28 (f)): money still held after the dollar limit was removed.
  it("adds the set-aside after no limit (W107) when there is no dollar limit", () => {
    expect(T.budgetLines({ ...aside([["t1", usd(600)]]), cost: { used: usd(400), max: undefined } }, "working")[2]).toBe(
      "Cost: $4.00 confirmed, no limit, $6.00 set aside for t1",
    );
  });

  it("writes the status line's cost part with the set-aside (W109)", () => {
    expect(T.costPart("anthropic:claude-opus-5-5", aside([["t3", usd(600)]]))).toBe("$4.00 + $6.00 set aside of $10.00");
    expect(T.costPart("anthropic:claude-opus-5-5", aside([]))).toBe("$4.00 of $10.00");
  });

  it("adds the set-aside to the model's cost part (W111)", () => {
    expect(T.limitsText(aside([["t3", usd(600)]]), "working")?.split("\n")[0]).toBe(
      "Tachikoma's note, not the user's words. Limits on this session at this point, shared by all its work: cost $4.00 used of $10.00, $6.00 left; $6.00 of what is left is set aside for a Claude Code task.",
    );
    expect(T.limitsText(aside([]), "working")?.split("\n")[0]).toBe(
      "Tachikoma's note, not the user's words. Limits on this session at this point, shared by all its work: cost $4.00 used of $10.00, $6.00 left.",
    );
  });

  it("gives the lines from a real controller's snapshot", () => {
    const b = new Budget({ limits: { cost: usd(1000), time: HOUR }, now: () => 0, setTimer: () => 0, clearTimer: () => {} });
    b.settle({ usd: 4 });
    b.startClaude("t3", "key");
    expect(T.costPart("anthropic:claude-opus-5-5", b.snapshot())).toBe("$4.00 + $6.00 set aside of $10.00");
    expect(T.budgetLines(b.snapshot(), "wall")[2]).toBe("Cost: $4.00 confirmed of $10.00, $6.00 left, $6.00 set aside for t3");
  });
});
