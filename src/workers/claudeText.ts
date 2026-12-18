import { dollars, timeText } from "../core/budgetText.js";
import { WHERE } from "../core/writerText.js";

// The words of Claude Code as a worker (release 12c plan, step 1): W91 to W104, W113 to W115 and W117 a and c to g of the
// plan's section 5, approved by the user with the plan on 2026-12-17, copied as written, in the variants the section-0
// answers pick (answers.md: Q2 1, Q3 1, Q4 1, QB 1, so no W96-QB2, W98m or W98h's second form). Sums are in the
// budget controller's units and written as the status line writes dollars; names and task ids are listed with commas,
// as W94 says and today's "still running" line does (src/tui/app/queue.ts). W112, W116, W117b and W127 come with their
// flags and behaviour in later steps.

const listed = (names: string[]) => names.join(", ");

// W91: a worker as shown. `plan` is claude-code, on the user's Claude plan; `key` is claude-code-api, on the API key.
export type WorkerForm = "plan" | "key";
export const workerName = (form: WorkerForm, model?: string) =>
  `${form === "plan" ? "Claude Code" : "Claude Code on the API key"}${model === undefined ? "" : ` (${model})`}`;

// W92, W93: added after the delegate description when the list is not empty, with `write` offered or not.
export const DELEGATE_WORKER_WRITE =
  "With worker, the task goes to Claude Code, a separate coding agent with its own tools, in place of a subagent. " +
  "Without write it can only read the project. With write: true it works in its own copy of the project, and its " +
  "changes are merged back as a writing subagent's are; it runs shell commands only when the sandbox is on. The result " +
  "is its final answer, then a line with its name, the time it took and its cost. The user may be asked to approve the " +
  "hand-off first.";
export const DELEGATE_WORKER_READ =
  "With worker, the task goes to Claude Code, a separate coding agent with its own tools, in place of a subagent. It " +
  "can only read the project. The result is its final answer, then a line with its name, the time it took and its " +
  "cost. The user may be asked to approve the hand-off first.";

// W94: the `worker` choice's description, with the user's list.
export const workerChoice = (names: string[]) =>
  `Hand the task to Claude Code: one of ${listed(names)}. claude-code runs on the user's Claude plan; claude-code-api ` +
  "runs on the user's Anthropic API key, where its cost counts against any cost limit; a name after the colon is the " +
  "model. Leave worker out for a subagent.";

// W95: the approval question's summary (the window puts "Allow" before it); `worker` as W91 shows it.
export const handOffSummary = (worker: string, description: string) => `hand a task to ${worker}: ${description}`;

// W96: the question's detail, one line each, in the plan's order. `where`: the folder handed over, in writerText's own
// words for it (W73, W74).
export interface HandOff {
  task: string;
  writer: boolean;
  where: keyof typeof WHERE;
  box: boolean;
  form: WorkerForm;
}
export function handOffDetail(h: HandOff): string {
  const where = WHERE[h.where];
  const may = !h.writer
    ? "read files; it runs no commands"
    : h.box
      ? "read and write files and run commands in its copy"
      : "read and write files in its copy; it runs no commands";
  return [
    `Task: ${h.task}`,
    h.writer ? `Folder: its own copy of ${where}` : `Folder: ${where}, read-only`,
    `It may: ${may}`,
    h.box ? "Runs: in a container of its own" : "Runs: on this computer, outside any sandbox",
    ...(!h.box
      ? []
      : [h.form === "plan" ? "In its container it can read your Claude login file, .credentials.json." : "Your Anthropic API key goes into its container."]),
  ].join("\n");
}

// W97: the frame of a refusal before the task is made; `worker` as W91 shows it.
export const notHandedTo = (worker: string, reason: string) => `Not handed to ${worker}: ${reason}.`;

// W98: the reasons (no W98b or W98l; W98g in Q3's first form, W98h in Q2's first, W98k by QB's answer 1, no W98m by
// Q4's answer 1). W98e and W98j are said too in the not-started frame (W99's).
export const NOT_HANDED = {
  noProgram: "the claude program was not found on PATH",
  noKey: "ANTHROPIC_API_KEY is not set",
  timeNeeded:
    "a limit is set but no time limit, and time is the only limit Tachikoma can enforce on Claude Code; the user can " +
    "set one with --max-time or /budget time",
  networkOff: "the sandbox's network is off, and Claude Code must reach Anthropic",
  imageNotBuilt: "the image its container needs is not built; the user can run tachi sandbox build claude-code",
  noLoginFile:
    "the Claude login file, .credentials.json, was not found on this computer, so its container cannot be given it",
  projectImage:
    "this project builds the sandbox from its own .tachikoma/sandbox.Dockerfile, and Claude Code's container is built " +
    "only on Tachikoma's own sandbox image",
} as const;
// W98a.
export const notOnList = (name: string, names: string[]) => `${name} is not on the user's list of workers (${listed(names)})`;
// W98g: `site` as the sandbox's `siteText` writes a site and its port (src/sandbox/sites.ts).
export const siteMissing = (site: string) => `the sandbox's allowed sites do not include ${site}, which Claude Code must reach`;
// W98j.
export const nothingLeft = (spent: number, aside: number, tasks: string[]) =>
  `nothing is left of the cost limit to give it: ${dollars(spent)} is spent and ${dollars(aside)} is set aside for ${listed(tasks)}`;

// W99: refusals after the task was made, in the existing frame `{id} was not started: {why}.` (writerNotStarted,
// src/core/writerText.ts). Nothing else the program printed is ever put in these lines.
export const NOT_LOGGED_IN = "Claude Code is not logged in";
export const notPlan = (source: string) => `Claude Code would sign in with ${source}, not the Claude plan`;
export const notKey = (source: string) => `Claude Code would sign in with ${source}, not the API key`;
export const authUnread = (code: number | string) => `claude auth status could not be read (exit code ${code})`;
// W99's `{source found}`: the `authMethod` value, with the `apiProvider` value in brackets when it is not `firstParty`.
export const sourceFound = (authMethod: string, apiProvider?: string) =>
  apiProvider === undefined || apiProvider === "firstParty" ? authMethod : `${authMethod} (${apiProvider})`;

// W100: a run that fails. W100e's last error lines, when it printed any, one to a line.
export const toolsNotGiven = (names: string[]) => `Claude Code started with tools it was not given (${listed(names)}), so it was stopped`;
export const mcpStarted = (names: string[]) => `Claude Code started with MCP servers or tools (${listed(names)}), so it was stopped`;
export const NO_TOOLS_REPORTED = "Claude Code did not report its tools before it began, so it was stopped";
export const reportedError = (message: string) => `Claude Code reported an error: ${message}`;
export const noAnswer = (code: number | string, lines: string[]) =>
  `Claude Code ended without an answer (exit code ${code})${lines.length ? `: ${lines.join("\n")}` : ""}`;
export const notStarted = (error: string) => `Claude Code could not be started (${error})`;
// A failed task's tool result, in the existing frame (src/tools/delegate.ts, and tasks.ts's background line around it).
export const failedLine = (id: string, why: string) => `${id} failed: ${why}`;

// W101: the line after the answer; time as the budget words write it, `<1s` under a second. `cost` is one of RUN_COST,
// planList, keyCost or asideCounted.
export const afterAnswer = (worker: string, ms: number, cost: string) =>
  `[${worker} · ${ms < 1000 ? "<1s" : timeText(ms)} · ${cost}]`;
// W101b, plan with no figure; W101e, key, cost lost with no cap.
export const RUN_COST = { plan: "on the Claude plan", lost: "cost not reported" } as const;
// W101a.
export const planList = (list: number) => `on the Claude plan; list price ${dollars(list)}, not a charge`;
// W101c.
export const keyCost = (cost: number) => `cost ${dollars(cost)}`;
// W101d.
export const asideCounted = (aside: number) => `cost not reported; the ${dollars(aside)} set aside for it counts as spent`;

// W102: a plan task's cost in its row (a key task's reads as today).
export const rowPlanCost = (list: number) => `plan · list ${dollars(list)}`;
// W103: the status line's `tasks` part while a plan task runs and has reported its allowance.
export const planAllowance = (running: number, fiveHours: number, sevenDays: number) =>
  `${running} running · plan 5h ${fiveHours}% · 7d ${sevenDays}%`;
// W104: the status line's `requests` part while any Claude Code task runs.
export const ownRequests = (used: number, max: number) => `${used} of ${max} requests (Tachikoma's own)`;

// W113: `where` is `--workers` or `settings.json: "workers"`.
export const notAWorker = (where: string, entry: string) =>
  `${where}: "${entry}" is not a Claude Code worker; use claude-code, claude-code:<model>, claude-code-api or claude-code-api:<model>`;
// W114: `where` is the flag or settings entry as the caller writes it before the name.
export const workerAsModel = (where: string, spec: string) =>
  `${where}${spec} is a Claude Code worker, which only the lead can hand tasks to; list it in --workers (or "workers" in settings.json)`;
// W115, for the workers entry (the server entries' are in src/providers/localText.ts).
export const WORKERS_LIVE = '"workers" changes in settings.json take effect at the next launch';

// W117, Q2's first form: the Claude Code image's build. a: usage; c: the question; d: up to date; e: no build for this
// machine; f: after a no; g: a project's own sandbox image (QB's answer 1).
export const IMAGE_USAGE = "Usage: tachi sandbox build [claude-code]";
export const buildQuestion = (version: string) =>
  "Claude Code tasks in the sandbox need an image of their own, built here once on top of the sandbox's image. It " +
  `downloads Claude Code ${version} from npm. Build it now? [y/n]`;
export const imageUpToDate = (tag: string) => `The Claude Code image is up to date (${tag}).`;
export const noBuildHere = (architecture: string) => `The Claude Code image cannot be built on this kind of computer (${architecture}).`;
export const IMAGE_NOT_BUILT = "Not built; Claude Code tasks in the sandbox need it.";
export const IMAGE_PROJECT =
  "The Claude Code image is built only on Tachikoma's own sandbox image, and this project builds the sandbox from its " +
  "own .tachikoma/sandbox.Dockerfile.";
