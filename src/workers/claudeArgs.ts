import { UNITS_PER_DOLLAR } from "../core/budget.js";

// The options of a Claude Code run (release 12c plan, step 3; the design's section 2), as Parts A and D of the design's
// checks ran them. Never --bare, which keeps only Bash, Edit and Read, and never an option that skips its safety.

// A reader reads the project; a writer works in its own copy, on the host or in a box.
export type TaskKind = "reader" | "hostWriter" | "boxWriter";

// The complete set of tools each kind gets: --tools gives them, and the same list in --allowed-tools takes away the
// question, which --permission-prompts none would refuse. Only a box keeps a command inside the copy.
export const TOOLS: Record<TaskKind, string[]> = {
  reader: ["Read", "Glob", "Grep"],
  hostWriter: ["Read", "Glob", "Grep", "Write", "Edit"],
  boxWriter: ["Read", "Glob", "Grep", "Write", "Edit", "Bash"],
};

// A money cap in the budget's whole units as an exact decimal of dollars, worked in whole numbers so no fraction can
// drift: the whole dollars, then the rest without its trailing zeros. A cap that is not a safe whole number of units of
// zero or more is the caller's mistake (step 3 review).
function usd(units: number): string {
  if (!Number.isSafeInteger(units) || units < 0) {
    throw new RangeError(`the cap must be a whole number of units, zero or more (got ${units})`);
  }
  const u = BigInt(UNITS_PER_DOLLAR);
  const rest = (BigInt(units) % u).toString().padStart(String(UNITS_PER_DOLLAR).length - 1, "0").replace(/0+$/, "");
  return `${BigInt(units) / u}${rest && `.${rest}`}`;
}

// The run's list: the task follows --, so a task starting with -- is never read as an option; --model only when a model
// was named, --max-budget-usd only with a cap.
export function runArgs(run: { kind: TaskKind; task: string; model?: string; cap?: number }): string[] {
  const tools = TOOLS[run.kind].join(",");
  return [
    "-p", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--restricted",
    "--strict-mcp-config", "--permission-prompts", "none", "--tools", tools, "--allowed-tools", tools,
    ...(run.model === undefined ? [] : ["--model", run.model]),
    ...(run.cap === undefined ? [] : ["--max-budget-usd", usd(run.cap)]),
    "--", run.task,
  ];
}

// The sign-in check's list, as Part D ran it (check-d2-auth.mjs, line 16, in the design notes).
export const AUTH_STATUS_ARGS: readonly string[] = ["auth", "status", "--json"];
