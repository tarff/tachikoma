import { hideLogin } from "../jsonWords.js";
import { type BudgetSnapshot, type LimitKind, type Reason, type TimeCounts, UNITS_PER_DOLLAR } from "./budget.js";

// The words of the spending limits (release 12a plan, step 7): every line of the plan's section 3, W1 to W44 and W54,
// approved by the user 2026-12-09 (answers.md items 14 and 16), copied as written; the parsers for the limits; and the
// formatters by the rules at the top of that section. How a time of zero is written, and time used with no time limit,
// are the user's answers of the same day (answers.md item 28). The model's own line (W55, W56) is step 25's, approved
// with the plan's section 3.15 (answers.md item 21), and is at the end.

// Time is written as the flag is written: hours, minutes, seconds, the parts that are zero left out, no spaces.
export function timeText(ms: number): string {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h ? `${h}h` : ""}${m ? `${m}m` : ""}${s % 60 ? `${s % 60}s` : ""}`;
}

// Time used is shown to the minute when the limit is a whole number of minutes, and with no limit (answers.md item 28,
// Q2), else to the second; rounded down, as the status line's `<1m` is. Under its unit it is `<1m` or `<1s`; "left" is
// the limit less the used figure as shown (zero used for `<1m` and `<1s`), never below zero, and a zero is written in
// the unit shown, `0m` or `0s` (item 28, Q1), as less than a second is (release 13a's answers.md, item 178 (c)).
export function timeUsed(used: number, max: number | undefined): { text: string; left: string } {
  const unit = max === undefined || max % 60_000 === 0 ? 60_000 : 1000;
  const shown = Math.floor(used / unit) * unit;
  const zero = unit === 60_000 ? "m" : "s";
  const left = max === undefined ? 0 : Math.max(0, max - shown);
  return { text: shown === 0 ? `<1${zero}` : timeText(shown), left: left < 1000 ? `0${zero}` : timeText(left) };
}

// Dollars with two decimals, as the status line writes them, rounded to the nearest cent with a half cent going up (as
// toFixed does), worked from the controller's whole units so no fraction can drift.
export function cents(units: number): bigint {
  const u = BigInt(UNITS_PER_DOLLAR);
  return (BigInt(units) * 200n + u) / (2n * u);
}

function centsText(c: bigint): string {
  return `$${c / 100n}.${String(c % 100n).padStart(2, "0")}`;
}

export function dollars(units: number): string {
  return centsText(cents(units));
}

// "Left" in dollars: the limit less the used figure as shown, never below zero.
function dollarsLeft(used: number, max: number): string {
  const left = cents(max) - cents(used);
  return centsText(left > 0n ? left : 0n);
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const counting = (counts: TimeCounts) => (counts === "wall" ? "wall-clock time" : "working time");

// The reasons (section 3.6), for W26 to W33 and W54.
export function reasonText(reason: Reason): string {
  return {
    time: "the time limit ran out",
    requests: "the request limit ran out",
    cost: "the cost limit ran out",
    unknown: "a request's charge was not reported, and the cost limit cannot be counted on alone",
    aside: ASIDE_REASON,
  }[reason];
}

// The sums of a snapshot's lists of money set aside or counted (release 12c plan, step 8), and their task ids.
const total = (list: { units: number }[] = []) => list.reduce((n, x) => n + x.units, 0);
const idsOf = (list: { id: string }[] = []) => list.map((x) => x.id);

// W1 to W8: the line said when a limit stops work; in the window it says how to go on (3.1), with -p it does not (3.2).
// Money set aside says W106 (release 12c plan, step 8).
export function limitLine(reason: Reason, s: BudgetSnapshot, counts: TimeCounts, print = false): string {
  if (reason === "aside") return asideLine(idsOf(s.aside), s.cost.used, total(s.aside), s.cost.max ?? 0, print);
  const raise = print ? "" : " Raise it with /budget to go on.";
  if (reason === "time") {
    return `The time limit ran out: ${timeUsed(s.time.used, s.time.max).text} of ${timeText(s.time.max ?? 0)} (${counting(counts)}).${raise}`;
  }
  if (reason === "requests") return `The request limit ran out: ${s.requests.used} of ${s.requests.max ?? 0} requests.${raise}`;
  const of = `${dollars(s.cost.used)} of ${dollars(s.cost.max ?? 0)}`;
  if (reason === "cost") return `The cost limit ran out: ${of}.${raise}`;
  const then = print ? "Run again with --max-time or --max-requests as well." : "Add a time or request limit with /budget to go on.";
  return `A request's charge was not reported, so the cost limit cannot be counted on alone: ${of} confirmed, ${plural(s.unknown, "request")} unknown. ${then}`;
}

// W10 to W13 (and W9, -p's totals): /budget's three lines, always. Money set aside goes after "left", or after "no
// limit" (W107; the step 8 review, answers.md item 28 (f)), sums counted for tasks whose cost was not reported at the
// end (W108) (release 12c plan, step 8).
export function budgetLines(s: BudgetSnapshot, counts: TimeCounts): string[] {
  const t = timeUsed(s.time.used, s.time.max);
  const time = s.time.max === undefined ? `Time: ${t.text}, no limit` : `Time: ${t.text} of ${timeText(s.time.max)}, ${t.left} left`;
  const r = s.requests;
  const requests = r.max === undefined ? `Requests: ${r.used}, no limit` : `Requests: ${r.used} of ${r.max}, ${Math.max(0, r.max - r.used)} left`;
  const c = s.cost;
  const aside = total(s.aside) > 0 ? asideFor(total(s.aside), idsOf(s.aside)) : "";
  const cost = c.max === undefined
    ? `Cost: ${dollars(c.used)} confirmed, no limit${aside}`
    : `Cost: ${dollars(c.used)} confirmed of ${dollars(c.max)}, ${dollarsLeft(c.used, c.max)} left${aside}`;
  const unknown = s.unknown > 0 ? `, and ${plural(s.unknown, "request")} whose charge was not reported` : "";
  const counted = total(s.counted) > 0 ? countedFor(total(s.counted), idsOf(s.counted)) : "";
  return [`${time} (${counting(counts)})`, requests, `${cost}${unknown}${counted}`];
}

// W14 to W17: /budget's changes. The value is in the controller's units: milliseconds, a count, or units of a dollar.
export function limitSet(kind: LimitKind, value: number, counts: TimeCounts): string {
  if (kind === "time") return `Time limit set to ${timeText(value)} (${counting(counts)}).`;
  if (kind === "requests") return `Request limit set to ${value}.`;
  return `Cost limit set to ${dollars(value)}.`;
}

export function limitRemoved(kind: LimitKind): string {
  return `${{ time: "Time", requests: "Request", cost: "Cost" }[kind]} limit removed.`;
}

// W18.
export const BUDGET_USAGE = "Usage: /budget, /budget time <time|off>, /budget requests <n|off>, /budget cost <dollars|off>";

// The names the parsers put before their words: the flags' (W38) and /budget's (W19).
export const FLAG_NAMES = { time: "--max-time", requests: "--max-requests", cost: "--max-cost" } as const;
export const BUDGET_NAMES = { time: "/budget time", requests: "/budget requests", cost: "/budget cost" } as const;

// A time limit in milliseconds: hours, minutes, seconds in that order, digits only, at least one part, above 0, and a
// safe whole number of milliseconds (A12); anything else gets the bad-value line (W19, W38).
export function parseTime(value: string, name: string): number {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value);
  const ms = m && value !== ""
    ? BigInt(m[1] ?? 0) * 3_600_000n + BigInt(m[2] ?? 0) * 60_000n + BigInt(m[3] ?? 0) * 1000n
    : 0n;
  if (ms <= 0n || ms > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${name} must be a time such as 90s, 30m, 1h or 1h30m (got "${value}")`);
  return Number(ms);
}

// A request limit: the rule of `taskCount` in src/clilib.ts (digits only, from 1), and also a number the program can
// hold exactly, which taskCount lets through.
export function parseRequests(value: string, name: string): number {
  const n = /^\d+$/.test(value) ? BigInt(value) : 0n;
  if (n < 1n || n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${name} must be a whole number from 1 (got "${value}")`);
  return Number(n);
}

// A dollar limit in units of UNITS_PER_DOLLAR (step 5's unit): digits with an optional decimal point, a digit on either
// side of the point enough (`.5`, `2.`: answers.md item 28, Q3), above 0, and a safe whole number of units, so a
// figure finer than the unit, or too large to hold exactly, is refused.
export function parseCost(value: string, name: string): number {
  const m = /^(\d*)(?:\.(\d*))?$/.exec(value);
  const places = String(UNITS_PER_DOLLAR).length - 1;
  let units = 0n;
  if (m && /\d/.test(value)) {
    const fraction = (m[2] ?? "").replace(/0+$/, "");
    if (fraction.length <= places) units = BigInt(m[1] || 0) * BigInt(UNITS_PER_DOLLAR) + BigInt(fraction.padEnd(places, "0") || 0);
  }
  if (units <= 0n || units > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`${name} must be a number of US dollars above 0, such as 2 or 0.50 (got "${value}")`);
  }
  return Number(units);
}

// How the time limit counts, from --time-counts or the settings entry, in today's form for a value not in the list (W38,
// W39: `oneOf` in src/clilib.ts words it the same).
export function parseTimeCounts(value: string | undefined, name: string): TimeCounts | undefined {
  if (value === undefined) return undefined;
  if (value !== "working" && value !== "wall") throw new Error(`${name} must be one of: working, wall (got "${hideLogin(value)}")`);
  return value;
}

// W40, grey.
export const TIME_COUNTS_LIVE = '"timeLimitCounts" changes in settings.json take effect at the next launch';

// W20 to W25: a dollar limit with a model that has no price.
export const noPriceAtLaunch = (model: string) =>
  `--max-cost needs --max-time or --max-requests as well: ${model} has no price, so what it spends cannot be counted.`;
export const costNotSet = (model: string) =>
  `The cost limit was not set: ${model} has no price, so a cost limit needs a time or request limit as well. Set one first with /budget time or /budget requests.`;
export const notRemoved = (kind: "time" | "requests", model: string) =>
  `The ${kind === "time" ? "time" : "request"} limit was not removed: ${model} has no price, so the cost limit needs a time or request limit as well.`;
export const notLead = (model: string) =>
  `${model} was not made the lead: it has no price, so the cost limit needs a time or request limit as well (/budget time or /budget requests).`;
export const settingStays = (entry: "lead" | "worker" | "fallback", model: string, was: string) =>
  `settings.json: "${entry}": ${model} has no price, so the cost limit needs a time or request limit as well; it stays ${was}.`;
// W25's ending, for turnModel's own "stays" path in src/skills/models.ts, which writes the beginning; and the whole line.
export const noPriceStays = (model: string) => `${model} has no price, so the cost limit needs a time or request limit as well.`;
export const skillStays = (name: string, model: string) => `/${name} stays on the lead: ${noPriceStays(model)}`;
export const forkStays = (name: string, lead: string, model: string) => `/${name}'s subagent stays on ${lead}: ${noPriceStays(model)}`;

// W26, W27: grey in the window.
export const skipped = (what: "lesson" | "offer", reason: Reason) =>
  `Skipped the ${what === "lesson" ? "lesson question" : "skill offer"}: ${reasonText(reason)}.`;

// W28 to W33: lines the model reads.
export const notRun = (reason: Reason) => `Not run: ${reasonText(reason)}.`;
export const stoppedPartWay = (reason: Reason) => `Stopped: ${reasonText(reason)}.`;
export const noSubagent = (reason: Reason) => `No subagent was started: ${reasonText(reason)}.`;
export const subagentStopped = (id: string, reason: Reason) => `${id} was stopped: ${reasonText(reason)}.`;
export const subagentNotStarted = (id: string, reason: Reason) => `${id} was not started: ${reasonText(reason)}.`;
export const backgroundStopped = (id: string, head: string, reason: Reason) =>
  `Background command ${id} (${head}) was stopped: ${reasonText(reason)}.`;
// W32b: one the budget stopped whose kill failed (approved by the user, answers.md item 38).
export const backgroundKillFailed = (id: string, head: string, reason: Reason, error: string) =>
  `${backgroundStopped(id, head, reason)} Its kill failed: ${error}.`;
export const judgeNotAsked = (reason: Reason) => `the judge could not be asked: ${reasonText(reason)}`;

// W34: --help's lines, after the --no-memory line.
export const HELP_FLAGS = `  --max-time <time>     stop the work after this long, such as 90s, 30m, 1h or 1h30m (no limit unless set)
  --max-requests <n>    stop after this many model requests (no limit unless set)
  --max-cost <dollars>  stop once this many US dollars are spent, such as 2 or 0.50 (no limit unless set);
                        with a model that has no price it needs --max-time or --max-requests too
  --time-counts <kind>  working | wall (default: working): whether --max-time counts only the time Tachikoma
                        is working, or all the time since launch (to keep it, set "timeLimitCounts")`;

// W35: --help's "In a session" paragraph, after the /tasks sentence.
export const HELP_BUDGET =
  "/budget shows the limits and what is used (/budget time 45m, /budget requests 100 and /budget cost 3 set one; /budget cost off removes it),";

// W36: the commands list; W37: the / menu.
export const BUDGET_COMMAND = "/budget [time|requests|cost <value|off>]";
export const BUDGET_MENU = { label: "/budget", note: "Show the limits and what is used; /budget cost 3 sets one, /budget cost off removes it" };

// W41 to W43: the status line's parts, each only with its limit set; the cost part W109 while money is set aside
// (release 12c plan, step 8).
export function costPart(lead: string, s: BudgetSnapshot): string {
  const text = total(s.aside) > 0
    ? asideCostPart(s.cost.used, total(s.aside), s.cost.max ?? 0)
    : `${dollars(s.cost.used)}${s.unknown > 0 ? "+" : ""} of ${dollars(s.cost.max ?? 0)}`;
  return lead.startsWith("chatgpt:") ? `ChatGPT plan + ${text}` : text;
}

export const timePart = (s: BudgetSnapshot) => `⏱ ${timeUsed(s.time.used, s.time.max).text} of ${timeText(s.time.max ?? 0)}`;
export const requestsPart = (s: BudgetSnapshot) => `${s.requests.used} of ${s.requests.max ?? 0} requests`;

// W44: red in the window, on stderr with -p.
export const stopFault = (error: string, print = false) =>
  `Something went wrong while a spending limit was stopping the work (${error}). Nothing new will start${print ? "." : "; check /tasks for anything still running."}`;

// W54: grey in the window, a settings-file change the budget held (answers.md item 16).
export const settingsHeld = (reason: Reason) =>
  `The change to settings.json was not applied: ${reasonText(reason)}. Save the file again once the limit is raised.`;

// W55 and W56 (section 3.15): what the model is told of its limits, one piece of text, W55 on the first line with a part
// for each limit set, in the order time, requests, cost, and W56 on the second; nothing when no limit is set.
export function limitsText(s: BudgetSnapshot, counts: TimeCounts): string | undefined {
  const parts: string[] = [];
  if (s.time.max !== undefined) {
    const t = timeUsed(s.time.used, s.time.max);
    const how = counts === "wall" ? "all time since launch counts" : "only time spent working counts";
    // A timer loop's round can be handed less than a second (release 13a's answers.md, item 182 (b)).
    const of = s.time.max < 1000 ? "0s" : timeText(s.time.max);
    parts.push(`time ${t.text} used of ${of}, ${t.left} left (${how})`);
  }
  const r = s.requests;
  if (r.max !== undefined) parts.push(`model requests ${r.used} used of ${r.max}, ${Math.max(0, r.max - r.used)} left`);
  const c = s.cost;
  if (c.max !== undefined) {
    const of = `${dollars(c.used)} ${s.unknown > 0 ? "confirmed" : "used"} of ${dollars(c.max)}, ${dollarsLeft(c.used, c.max)} left`;
    const unknown = s.unknown > 0 ? `, not counting ${plural(s.unknown, "request")} whose charge was not reported` : "";
    // W111 while money is set aside (release 12c plan, step 8).
    parts.push(`cost ${of}${unknown}${total(s.aside) > 0 ? asideNote(total(s.aside)) : ""}`);
  }
  if (!parts.length) return undefined;
  return (
    `Tachikoma's note, not the user's words. Limits on this session at this point, shared by all its work: ${parts.join("; ")}.\n` +
    "Tachikoma stops the work itself when a limit runs out, so there is no need to hurry, stop early or write hand-off notes " +
    "because of these figures. Use what is left to do the task well."
  );
}

// Money set aside for a Claude Code task on the API key (release 12c plan, step 1): W105 to W111 of the plan's section 5,
// approved by the user with the plan on 2026-12-17, W110d by QE's answer 1 (answers.md item 8). Sums are in the
// controller's units; several task ids are listed with commas, as today's "still running" line lists them
// (src/tui/app/queue.ts). `worker` is the task's name as W91 shows it (src/workers/claudeText.ts).
const ids = (list: string[]) => list.join(", ");

// W105: the reason inside W26 to W33's frames.
export const ASIDE_REASON = "the rest of the cost limit is set aside for a Claude Code task";

// W106: the line when that reason refuses a turn; in the window it says how to go on, with -p it does not.
export const asideLine = (tasks: string[], spent: number, aside: number, limit: number, print = false) =>
  `The rest of the cost limit is set aside for ${ids(tasks)} until it ends: ${dollars(spent)} spent and ${dollars(aside)} set aside, of ${dollars(limit)}.` +
  (print ? "" : " Stop it with /tasks stop, or raise the limit with /budget, to go on.");

// W107: /budget's cost line, after "left".
export const asideFor = (aside: number, tasks: string[]) => `, ${dollars(aside)} set aside for ${ids(tasks)}`;

// W108: /budget's cost line and -p's totals, at the end.
export const countedFor = (counted: number, tasks: string[]) =>
  `, with ${dollars(counted)} counted for ${ids(tasks)}, whose cost was not reported`;

// W109: the status line's cost part while a sum is set aside.
export const asideCostPart = (used: number, aside: number, limit: number) =>
  `${dollars(used)} + ${dollars(aside)} set aside of ${dollars(limit)}`;

// W110: /budget refused, red. a: a lower cost limit; b: a cost limit under a task with no cap; c: removing the time
// limit; d: a request limit with no time limit.
export const costNotChanged = (id: string, worker: string, aside: number, least: number, spent: number, allAside: number) =>
  `The cost limit was not changed: ${id} (${worker}) is running with ${dollars(aside)} set aside, so the limit must be at least ` +
  `${dollars(least)} (${dollars(spent)} spent plus ${dollars(allAside)} set aside). Stop it with /tasks stop ${id} to go lower.`;
export const costCapMissing = (id: string, worker: string) =>
  `The cost limit was not set: ${id} (${worker}) was started with no cost cap and is still running. Stop it with /tasks stop ${id} first.`;
export const timeStays = (id: string, worker: string) =>
  `The time limit was not removed: ${id} (${worker}) is running, and with another limit set, time is the only limit ` +
  `Tachikoma can enforce on it. Stop it with /tasks stop ${id} first.`;
export const requestsNeedTime = (id: string, worker: string) =>
  `The request limit was not set: ${needsTime(id, worker)}`;
// W110e (Codex review fix, answers.md item 99): a dollar limit set again while a capped key task runs with no time limit.
export const costNeedsTime = (id: string, worker: string) => `The cost limit was not set: ${needsTime(id, worker)}`;
// What W110d and W110e share after their first words.
const needsTime = (id: string, worker: string) =>
  `${id} (${worker}) is running with no time limit, and time is the only limit Tachikoma can enforce on it. Set a time ` +
  `limit with /budget time first, or stop it with /tasks stop ${id}.`;

// W111: added to W55's cost part while a sum is set aside.
export const asideNote = (aside: number) => `; ${dollars(aside)} of what is left is set aside for a Claude Code task`;
