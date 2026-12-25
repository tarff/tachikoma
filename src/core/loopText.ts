import { type LimitKind, UNITS_PER_DOLLAR } from "./budget.js";
import { cents, dollars, FLAG_NAMES, parseRequests, parseTime, timeText, timeUsed } from "./budgetText.js";
import type { Part } from "./types.js";

// The words of the loops (release 13a plan, step 1): every line of the plan's section 4 that is not a README sentence,
// W1 to W59, W68 to W73, W78, W79 and W81, copied as written; and the parsers of --max-rounds and --every. The user
// approved the lines stage 1 shows (section 4 lists them) on 2026-12-22 (answers.md item 17), and the others with the
// stage that first shows them. W74 is in src/core/writerText.ts. As with the spending
// limits' words (src/core/budgetText.ts), nothing here is escaped: the caller passes a line it shows through visible().

// What can run out for a loop: the budget's three limits, and the rounds.
export type LoopLimit = LimitKind | "rounds";
const LIMIT_FLAGS = { rounds: "--max-rounds", ...FLAG_NAMES } as const;

// How long a timer loop waits: one time, or a shortest and a longest wait. In milliseconds.
export type Every = { shortest: number; longest?: number };

// How a check ended when it did not pass.
export type CheckFailed = { code: number } | { signal: string };
export type CheckResult = "passed" | CheckFailed;

// "2 of 5", or "2" without a rounds limit.
const ofMax = (n: number, max: number | undefined) => (max === undefined ? `${n}` : `${n} of ${max}`);
const everyText = (e: Every) => (e.longest === undefined ? timeText(e.shortest) : `${timeText(e.shortest)}-${timeText(e.longest)}`);

// W1 to W3: --help's usage lines.
export const HELP_UNTIL_USAGE = '  tachi -p "<prompt>" --until "<command>"           run the prompt again until the command passes';
export const HELP_EVERY_USAGE = '  tachi -p "<prompt>" --every <time>                 run the prompt again on a timer';
export const HELP_LOOP_USAGE = "  tachi loop [resume <name> [limits]]                list the loops that did not finish, or carry one on";

// W4 to W7: --help's options, after HELP_FLAGS.
export const HELP_UNTIL = `  --until <command>     with -p: run the prompt, then this command, and the prompt again with the command's
                        output until it exits with 0; the command runs without asking, where the model's
                        commands run. A loop needs a limit: --max-rounds, --max-time, --max-requests or --max-cost`;
export const HELP_EVERY = `  --every <time>        with -p: run the prompt again each time this long has passed, such as 30m, each round
                        a run of its own; 10m-2h lets the model pick each wait between the two. Needs a limit`;
export const HELP_MAX_ROUNDS = "  --max-rounds <n>      stop a loop after this many rounds (no limit unless set)";
export const HELP_LOOP_DEFAULTS = `                        A -p loop that names no mode runs in never when its sandbox is copy, and one that names
                        no sandbox runs in copy; a timer loop's --max-time counts all the time since it started
                        unless --time-counts or "timeLimitCounts" says otherwise`;

// W8: --help's "In a session" paragraph, after the /budget sentence.
export const HELP_LOOP = `/loop repeats a prompt until a command passes or on a timer (/loop --until "npm test" --max-rounds 5 fix the
failing tests, /loop --every 30m --max-rounds 10 check for new issues; /loop shows the running loop, /loop stop
ends it),`;

// W9 to W13: refusals at the start.
export const NEEDS_LIMIT = "A loop needs a limit: add --max-rounds, --max-time, --max-requests or --max-cost.";
export const UNTIL_AND_EVERY = "--until and --every cannot be used together.";
export const ONLY_WITH_PRINT = "--until, --every and --max-rounds work only with -p; in a session, use /loop.";
export const STARTS_NEW =
  "--until and --every start a new loop, so they do not work with -c, -r or --fork-session; tachi loop resume <name> carries a loop on.";
export const ROUNDS_WITHOUT_LOOP = "--max-rounds works only with --until or --every.";
// A blank --until (approved 2026-12-22, answers.md item 59).
export const NEEDS_COMMAND = "--until needs a command";
// A -p prompt whose first word is /loop, with no skill of that name (approved 2026-12-24, answers.md item 107 c).
export const LOOP_IN_PRINT = "/loop works only in a session. With -p, use --until or --every.";

// W14: a rounds limit, by the rule and the wording of a request limit.
export const parseRounds = (value: string) => parseRequests(value, LIMIT_FLAGS.rounds);

// W15: one time, or a shortest and a longest wait with the shortest not above the longest, each read by parseTime.
export function parseEvery(value: string): Every {
  const parts = value.split("-");
  try {
    const [shortest, longest] = parts.map((part) => parseTime(part, "--every"));
    if (parts.length === 1) return { shortest: shortest! };
    if (parts.length === 2 && shortest! <= longest!) return { shortest: shortest!, longest: longest! };
  } catch {
    // Said below, in --every's own words.
  }
  throw new Error(`--every must be a time such as 30m or 1h, or a shortest and a longest wait such as 10m-2h (got "${value}")`);
}

// W16: the cost limit alone, with a model that costs nothing.
export const costAlone = (option: "--max-cost" | "The cost limit", model: string) =>
  `${option} alone is no limit for a loop: ${model} runs on this computer and costs nothing, so the cost limit never runs out. Add a time, request or rounds limit.`;

// W71: an until-done -p loop that could not be saved at its start.
export const loopNotStarted = (error: string) =>
  `The loop did not start: its conversation could not be saved (${error}), so it could not be carried on later.`;

// W17 to W25, W72, W78 and W79: a loop's lines with -p.
export const roundsRanOut = (max: number) => `The rounds limit ran out: ${max} of ${max} rounds.`;

export function checkLine(n: number, max: number | undefined, check: CheckResult): string {
  const how = check === "passed" ? "passed" : `failed (${"code" in check ? `exit code ${check.code}` : `ended by ${check.signal}`})`;
  return `Round ${ofMax(n, max)}: the check ${how}.`;
}

// W19's two lines: the second when the check fails again.
export const stuckLine = (reason: string) => `The model reported it was stuck: ${reason}`;
export const STILL_FAILS = "The check still fails, so the loop stopped.";

// The check's own error, by whether it failed or could not be stopped (approved 2026-12-22, answers.md item 57).
export const checkNotCompleted = (error: string) => `The check could not be completed: ${error}`;
export const checkMayRun = (error: string) => `The check may still be running: ${error}`;

// W20, with the limit that ran out when one ended the loop; the flag's value is printed as written, as in W29. The command
// ends the line, here and in W35, so that it can be copied to the end of the line.
export function notFinished(name: string, ranOut?: LoopLimit): string {
  const value = { rounds: "<n>", time: "<time>", requests: "<n>", cost: "<dollars>" };
  const how = ranOut ? `To carry it on, raise the limit that ran out by adding ${LIMIT_FLAGS[ranOut]} ${value[ranOut]}` : "Carry it on with";
  return `This loop did not finish. ${how}: tachi loop resume ${name}`;
}

export const recordNotWritten = (error: string) =>
  `The loop stopped: its record could not be written (${error}). Nothing more is spent.`;
export const FREE_REQUEST =
  "The loop ended: a request cost $0.00, so the cost limit alone would never run out. Add a time, request or rounds limit.";

// W23: how a timer round ended.
export function roundLine(n: number, max: number | undefined, ended: "finished" | "failed" | "limit" | "stopped" | { stuck: string }): string {
  const how = typeof ended === "object"
    ? `the model reported it was stuck: ${ended.stuck}`
    : { finished: "finished.", failed: "a request failed.", limit: "stopped by a limit.", stopped: "stopped." }[ended];
  return `Round ${ofMax(n, max)}: ${how}`;
}

// As a timer loop's wait for round `n` begins; `when` is written as in W28's row (approved 2026-12-25, answers.md item 344).
export const waitingLine = (n: number, when: string) => `Waiting: round ${n} starts at ${when}.`;
// The same when the time limit ends no later than that round would start (approved 2026-12-25, answers.md item 357).
export const waitingForLimit = (n: number, when: string) =>
  `Waiting: the time limit runs out at ${when}, before round ${n} would start.`;

// W24: a loop in the window has no name to carry on, so its line ends before that.
export const noRequest = (n: number, name?: string) =>
  `Round ${n} sent no request to a model, so the loop stopped: rounds like it would repeat without using up any limit.` +
  (name === undefined ? "" : ` Once the cause is mended: tachi loop resume ${name}`);
export const loopFinished = (n: number, max: number) => `The loop finished: ${n} of ${max} rounds.`;
export const conversationNotSaved = (error: string) =>
  `The loop stopped: its conversation could not be saved (${error}). Nothing more is spent.`;
export const noResult = (n: number) =>
  `Round ${n} ended without a result, so the loop stopped: it may have been killed, or its record could not be written. What it spent is counted.`;
export const recordNotRead = (name: string, error: string) =>
  `Loop ${name} cannot go on: its record could not be read (${error}). Its record was kept.`;
// Its error when the record is another loop's (approved 2026-12-24, answers.md item 192).
export const OTHER_LOOP = "its first row names another loop";

// W26: the data of --json's "loop" events, for jsonLine (src/clilib.ts), which leaves out what is undefined.
export type RoundEnded = "finished" | "failed" | "stuck" | "limit" | "stopped" | "no request" | "no result";
export type LoopEnded =
  | "passed" | "finished" | "rounds" | "limit" | "stuck" | "failed" | "stopped" | "not saved" | "no request" | "no result" | "record";
export const checkEvent = (round: number, of: number | undefined, check: CheckResult) =>
  check === "passed" ? { round, of, check } : { round, of, check: "failed", ...check };
export const roundEvent = (round: number, of: number | undefined, ended: RoundEnded) => ({ round, of, ended });
export const endEvent = (ended: LoopEnded, resume?: string) => ({ ended, resume });

// Who has a loop in use, from the note beside its lock (Q6); without one, the holder cannot be told.
export type Holder = { pid: number; what: "a running loop" | "an open session" | "a review" };
export const inUse = (holder?: Holder) =>
  holder ? `in use by process ${holder.pid} (${holder.what})` : "in use by another Tachikoma process";

// W27 to W29: tachi loop.
export const NO_LOOPS = "No unfinished loops in this folder.";
export const LOOPS_HEADING = "Unfinished loops:";
export const LOOP_USAGE =
  "Usage: tachi loop, tachi loop resume <name> [--max-rounds <n>] [--max-time <time>] [--max-requests <n>] [--max-cost <dollars>]";

// W28's words for how a loop last ended; one in use says inUse() in their place.
export const HOW = {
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
} as const;

// W28's row. `name` is the -n name; `when` is written as `tachi review` writes a time (src/sandbox/copies.ts).
export function loopRow(
  l: { id: string; name?: string; round: number; max?: number; how: string; when: string } & ({ until: string } | { every: Every }),
): string {
  const name = l.name === undefined ? l.id : `${l.id} (${l.name})`;
  const kind = "until" in l ? `until "${l.until}"` : `every ${everyText(l.every)}`;
  return `  ${name}  ${kind}  round ${ofMax(l.round, l.max)}  ${l.how}  ${l.when}`;
}

// W28's row for a loop whose record cannot be read (approved 2026-12-24, answers.md item 108 b); without `when`, its
// record's date could not be read either.
export const unreadRow = (id: string, when?: string) => `  ${id}  ${HOW.notRead}${when === undefined ? "" : `  ${when}`}`;

// W30 to W37, W68, W70, W73 and W81: tachi loop resume.
export const noSuchLoop = (name: string) => `No unfinished loop named ${name} in this folder; tachi loop lists them.`;
export const loopInUse = (name: string, holder?: Holder) => `Loop ${name} is ${inUse(holder)}.`;
export const copyDiscarded = (name: string) => `Loop ${name} cannot be carried on: its copy was discarded.`;
export const copyApplied = (name: string) =>
  `Loop ${name} cannot be carried on: a review began to apply its copy. The copy stays for tachi review ${name}.`;
export const onHold = (name: string) =>
  `Loop ${name} has a request whose charge was not reported, so the cost limit cannot be counted on alone: add --max-time or --max-requests to carry it on.`;
// W35: the figures and the example come already written, as the flag's own value is written.
export const nothingLeft = (name: string, limit: LoopLimit, used: string, max: string, example: string) =>
  `Loop ${name} has no ${limit === "cost" ? "money" : limit} left (${used} of ${max}); raise the limit to carry it on, ` +
  `such as: tachi loop resume ${name} ${LIMIT_FLAGS[limit]} ${example}`;

// Those figures for one limit, from amounts as its flag's parser gives them (counts, milliseconds, units of a dollar).
// The example is the used figure as shown plus the limit again, rounded up to the unit that figure is shown in
// (answers.md items 108 a, 192 and 203), and never above the largest value the parser takes.
export function limitFigures(limit: LoopLimit, used: number, max: number): { used: string; max: string; example: string } {
  // Time by timeUsed's rule (src/core/budgetText.ts): to the minute when the limit is whole minutes, else to the second.
  const unit = BigInt({ rounds: 1, requests: 1, time: max % 60_000 === 0 ? 60_000 : 1000, cost: UNITS_PER_DOLLAR / 100 }[limit]);
  const shown = limit === "cost" ? cents(used) : BigInt(used) / unit;
  const sum = shown + (BigInt(max) + unit - 1n) / unit;
  const largest = BigInt(Number.MAX_SAFE_INTEGER) / unit;
  const example = Number((sum < largest ? sum : largest) * unit);
  if (limit === "time") return { used: timeUsed(used, max).text, max: timeText(max), example: timeText(example) };
  // As --max-cost takes it: no dollar sign, and whole dollars without cents.
  if (limit === "cost") return { used: dollars(used), max: dollars(max), example: dollars(example).slice(1).replace(".00", "") };
  return { used: `${used}`, max: `${max}`, example: `${example}` };
}

export const carryingOn = (name: string, n: number, max?: number) => `Carrying on loop ${name}: round ${ofMax(n, max)}.`;
export const sessionGone = (name: string) => `Loop ${name} cannot be carried on: its saved session is gone.`;
export const sessionOpen = (name: string) =>
  `Loop ${name} cannot be carried on now: its saved session is open in another Tachikoma process.`;
// A saved model that can no longer be used (approved 2026-12-25, answers.md item 299). The reason is an error's text, without
// its own full stop, as the line ends with one. Not for a timer loop's model that is read afresh.
export const savedModelGone = (name: string, which: "lead" | "fallback" | "worker" | "judge", model: string, reason: string) =>
  `Loop ${name} cannot be carried on: its saved ${which}, ${model}, cannot be used (${reason.replace(/\.$/, "")}).`;
export const containerStays = (name: string, docker: string) =>
  `Loop ${name} cannot be carried on yet: Docker could not remove the container an earlier run may have left over its copy (${docker}). The copy is untouched; try again once Docker answers.`;
// A timer loop whose lead was not typed, with none set now; `file`: the settings file's place (approved 2026-12-25,
// answers.md item 299).
export const noLeadNow = (file: string) =>
  `This loop was started without --lead, and no lead model is set now. Set TACHI_LEAD, or put "lead": "<provider:model>" in ${file}.`;
// After a line that advises --sandbox or --network, which tachi loop resume does not take. `copyKept`: the launch ends there
// and the loop has a copy (approved 2026-12-25, answers.md items 299 and 305).
export const sandboxStays = (copyKept: boolean) =>
  "A loop goes on with the sandbox and network it was started with, so --sandbox and --network cannot be changed here." +
  (copyKept ? " Its copy is kept." : "");
export const sharedName = (name: string, ids: string[]) =>
  `${ids.length} unfinished loops are named ${name}; give one's id instead: ${ids.join(", ")}.`;
export const mergeOutstanding = (name: string) =>
  `Loop ${name} cannot be carried on yet: a subagent's merge into its copy was cut short and has not been undone. Try again.`;
export const mergeUnchecked = (name: string, error: string) =>
  `Loop ${name} cannot be carried on yet: it could not be checked whether a subagent's merge into its copy was cut short (${error}). Try again.`;
// Its error when a lock is held (approved 2026-12-24, answers.md item 108 b).
export const lockInUse = (path: string) =>
  `its lock ${path} is in use, by another Tachikoma or by a program that was given the same process number; it is free once that program ends`;

// How the sandbox's start line begins over a loop's kept copy; the rest is as for a new copy (approved 2026-12-24,
// answers.md item 108 b).
export const keptCopyOf = (root: string) => `Sandbox: the loop's kept copy of ${root}`;

// W38 to W40 and W69: other commands meeting a loop.
export const copyInUse = (name: string, holder?: Holder) =>
  `${name} is the copy of a loop that is ${inUse(holder)}; try again when it has ended.`;
export const COPY_IN_USE = "in use: a loop's copy";
export const sessionInUse = (holder?: Holder) => `That session belongs to a loop that is ${inUse(holder)}.`;
export const mergesIntoLoop = (name: string, holder?: Holder) =>
  `${name} merges into the copy of a loop that is ${inUse(holder)}; try again when it has ended.`;
// -r, -c and /resume of an unfinished loop whose copy is still there (approved 2026-12-24, answers.md item 107 d).
export const keptCopyNotUsed = (name: string) =>
  `This conversation belongs to an unfinished loop with a kept copy, which this session does not use. To carry the loop on in its copy: tachi loop resume ${name}`;

// W41: a later until-done round's prompt. The output comes already cut, as shell output is.
export const checkFailedPrompt = (command: string, check: CheckFailed, output: string) =>
  `Tachikoma's note, not the user's words. The check command (${command}) ${failedHow(check)}. Its output:\n` +
  `${output}\n\nGo on with the task until the check passes.`;
const failedHow = (check: CheckFailed) => ("code" in check ? `failed with exit code ${check.code}` : `was ended by ${check.signal}`);

// W42: the first prompt after a resume, in parts: only Tachikoma's own sentences are marked as a note, never the user's
// prompt between them (answers.md item 57). The line breaks are the note's, so the parts joined are W42 as written. In copy
// mode nobody else edits the files. `last`: the last check, when it failed and the model has not been told (approved
// 2026-12-25, answers.md item 301); without `output`, only how it failed.
export type LastCheck = { command: string; check: CheckFailed; output?: string };
export const carriedOnPrompt = (prompt: string, sandbox: "off" | "live" | "copy", last?: LastCheck): Part[] => [
  {
    type: "text",
    text: "Tachikoma's note, not the user's words. This loop was interrupted and is now carried on. The task:\n",
    from: "note",
  },
  { type: "text", text: prompt },
  ...(sandbox === "copy" ? [] : [{ type: "text" as const, text: "\nFiles in the project may have changed since.", from: "note" as const }]),
  ...(last ? [{ type: "text" as const, text: lastCheckText(last), from: "note" as const }] : []),
];

const lastCheckText = ({ command, check, output }: LastCheck) =>
  `\nThe last check (${command}) ${failedHow(check)}.${output === undefined ? "" : ` Its output:\n${output}`}`;

// W43: the report_stuck tool.
export const STUCK_DESCRIPTION =
  "Report that you cannot make further progress on this task, with the reason. It ends your turn. Use it only when trying again would not help.";
export const STUCK_REASON = "Why you are stuck.";
export const STUCK_RESULT = "Reported.";

// W44: the next_wait tool. Times are in milliseconds; a refused wait is given back as the model wrote it.
export const waitDescription = (shortest: number, longest: number) =>
  `Choose how long Tachikoma waits before this loop's next round starts: between ${timeText(shortest)} and ${timeText(longest)}, ` +
  "counted from this round's start. You may also leave a short note for the next round, which starts with no memory of " +
  `this one. If you do not call this, the wait is ${timeText(longest)}.`;
export const WAIT_TIME = "A time such as 45m or 1h30m.";
export const WAIT_NOTE = "A short note for the next round (optional).";
export const waitSet = (wait: number) => `The next round starts ${timeText(wait)} after this one started.`;
export const waitRefused = (shortest: number, longest: number, value: string) =>
  `The wait must be between ${timeText(shortest)} and ${timeText(longest)} (got ${value}).`;

// W45: after a timer round's prompt.
export const noteBefore = (note: string) =>
  `Tachikoma's note, not the user's words. A note left by this loop's previous round:\n${note}`;

// W46, W47 and W49 to W51: /loop in the window.
export const WINDOW_USAGE =
  'Usage: /loop --until "<command>" [--max-rounds <n>] <prompt>, /loop --every <time> [--max-rounds <n>] <prompt>, /loop, /loop stop';
export const WINDOW_NEEDS_LIMIT =
  "A loop needs a limit: add --max-rounds, or set one first with /budget time, /budget requests or /budget cost.";
export const NO_COMMANDS = "This loop's rounds can read and edit files but not run commands, as the sandbox is off.";
export const ALREADY_RUNNING = "A loop is already running; /loop stop ends it.";
export const NOT_RUNNING = "No loop is running.";

// W48: how a timer round in the window ended; `id` is its task's.
export function windowRound(n: number, max: number | undefined, id: string, ended: "finished" | "failed" | "noAnswer" | "stopped" | "merged" | { stuck: string }): string {
  const how = typeof ended === "object"
    ? `the model reported it was stuck: ${ended.stuck}${/[.!?]$/.test(ended.stuck) ? "" : "."} Nothing was merged; /tasks ${id} shows what was kept.`
    : {
        finished: `finished. /tasks ${id} shows its answer.`,
        failed: `a request failed. /tasks ${id} shows it.`,
        noAnswer: `ended without an answer. /tasks ${id} shows it.`,
        stopped: "stopped.",
        merged: `stopped, but its changes had already been merged. /tasks ${id} shows them.`, // stopped, all of them merged by then
      }[ended];
  return `Loop round ${ofMax(n, max)} (${id}): ${how}`;
}

// W52: /loop alone. `next` is the time to the next round, already written; without it the round is running.
export const untilState = (command: string, n: number, max?: number) => `Loop: until "${command}" passes, round ${ofMax(n, max)}.`;
export const everyState = (every: Every, n: number, max?: number, next?: string) =>
  `Loop: every ${everyText(every)}, round ${ofMax(n, max)}${next === undefined ? " running" : `, next in ${next}`}.`;

// W53.
export const WINDOW_ENDED = {
  stopped: "The loop was stopped.",
  turn: "The loop ended: the turn was stopped.",
  passed: "The loop is done: the check passed.",
  closing: "The loop ended: the window is closing.",
} as const;

// W54 to W57: a change the running loop does not allow.
const LIMIT_WORDS = { time: "time", requests: "request", cost: "cost" } as const;
export const lastLimit = (kind: LimitKind) =>
  `The ${LIMIT_WORDS[kind]} limit was not removed: the running loop would have no limit left. Set another limit first, or /loop stop.`;
export const costLeftAlone = (kind: "time" | "requests", model: string) =>
  `The ${LIMIT_WORDS[kind]} limit was not removed: the running loop would be left with the cost limit alone, which never runs out on ${model}, a model on this computer. Set another limit first, or /loop stop.`;
export const localNotLead = (model: string) =>
  `${model} was not made the lead: it runs on this computer and costs nothing, and the running loop's only limit is the cost limit. Set another limit first, or /loop stop.`;
export const localSettingStays = (entry: "lead" | "worker" | "fallback", model: string, was: string) =>
  `settings.json: "${entry}": ${model} runs on this computer and costs nothing, and the running loop's only limit is the cost limit; it stays ${was}.`;

// W58: the status line's part; `next` as W52's.
export const loopPart = (n: number, max?: number) => `loop ${ofMax(n, max)}`;
export const nextPart = (next: string) => `loop: next in ${next}`;
// The time to a loop's next round, as W52 and W58 take it, rounded up: to a whole minute while a minute or more is left,
// else to a whole second (release 13a, plan 2c, D14); `0s` once it is due, as timeText writes no zero.
export const untilNext = (ms: number) => {
  const unit = ms >= 60_000 ? 60_000 : 1000;
  return timeText(Math.max(0, Math.ceil(ms / unit) * unit)) || "0s";
};

// W59: the commands list; the / menu.
export const LOOP_COMMAND = "/loop [--until <command>|--every <time> [--max-rounds <n>] <prompt>|stop]";
export const LOOP_MENU = { label: "/loop", note: "Repeat a prompt until a command passes, or on a timer; /loop stop ends it" };
