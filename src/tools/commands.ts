import { z } from "zod";
import { backgroundKillFailed, backgroundStopped } from "../core/budgetText.js";
import type { CommandTask, Tasks } from "../core/tasks.js";
import type { ExecResult, Running } from "../exec/executor.js";
import { deliver, headCommand } from "../exec/log.js";
import { shellText } from "./shell.js";
import { defineTool, type Tool, type ToolContext } from "./tool.js";

// Claude Code's tools reference, "Timeout and output limits": two minutes when no timeout is given, ten at most, and a
// timeout is cut to that rather than refused (background commands plan, "Numbers in this plan").
export const DEFAULT_TIMEOUT = 120_000;
const MOST_FOREGROUND = 600_000;
// The most a timeout can ask for at all, a -p background limit's most: "up to a maximum of 2 hours" (the same page).
export const MOST_TIMEOUT = 7_200_000;
// Under -p, a background start's limit when no timeout is given, and a moved command's from the move: for a -p run given
// its prompt as text "both defaults are 10 minutes" (the same page, "Time limit for background commands").
export const HEADLESS_LIMIT = 600_000;

// Choice 12: a model that sleeps is waiting on purpose, so its command stops at its timeout instead of moving. The first
// word is read after leading spaces, up to a space or `;`: `sleep` or PowerShell's Start-Sleep, in any letter case, as
// PowerShell takes `sleep` as Start-Sleep and ignores letter case in both.
const sleeps = (command: string) => {
  const first = /^\s*([^\s;]*)/.exec(command)![1]!.toLowerCase();
  return first === "sleep" || first === "start-sleep";
};

// How a foreground command's wait ended (firstOf).
type Way = { end: ExecResult } | "cancelled" | "timeout" | "moved";

// The shell tool for the shell its commands run in: the host's (shellFor), or bash in the box (release 7 plan, Task 16).
// A foreground command runs until its end, Esc, its timeout or Ctrl+B; a background one joins the task list at once
// (background commands design, "What the model gets", "A command that runs long"; plan, choices 10-13). shell_output
// and stop_task come with it (Task 6). Under -p the shell tool's description ends with W59, its figures the limits
// cli.tsx gives the task list under -p (release 12a plan, section 3.16 and step 26). `parent`: a writer's own (release
// 12b plan, step 26; A16 and answer 89): its background commands are recorded as its, so their endings go to it, and its
// shell_output and stop_task see only its own tasks, any other id getting the "No task" line.
export function shellTools(tasks: Tasks, opts: { shell: string; headless: boolean; parent?: string }): Tool[] {
  const { parent } = opts;
  const find = (id: string) => {
    const t = tasks.get(id);
    return t && (parent === undefined || t.parent === parent) ? t : undefined;
  };
  const owned = parent === undefined ? {} : { parent };
  const shell = defineTool(
    "shell",
    `Run a command with ${opts.shell} in the project root and return its output. ` +
      'A command still running after "timeout" milliseconds (120000 when not given, at most 600000) moves to the background, unless it starts with sleep. ' +
      'With "background": true it starts in the background at once, for a dev server, a watch build or a long test run; ' +
      "read its output with shell_output and stop it with stop_task. You are told when a background command ends." +
      (opts.headless
        ? ` In this run a command in the background is stopped ${HEADLESS_LIMIT} milliseconds after it went there, ` +
          `or, if it was started with "background": true and a "timeout", after that timeout (up to ${MOST_TIMEOUT}).`
        : ""),
    z.object({ command: z.string().min(1), background: z.boolean().optional(), timeout: z.number().int().min(1).max(MOST_TIMEOUT).optional() }),
    async ({ command, background = false, timeout }, ctx) => {
      if (!background) return foreground(command, Math.min(timeout ?? DEFAULT_TIMEOUT, MOST_FOREGROUND), ctx);
      // Choice 13: the question says it, so the user, the judge and auto mode see it; the dangerous-command check reads
      // the command as for any other (release 7 plan, Task 8).
      await ctx.gate.require({ kind: "shell", outside: false, summary: `run in the background: ${command}`, command }, ctx.signal);
      if (ctx.signal?.aborted) throw new Error("Cancelled");
      tasks.admitCommand(); // after the permission, just before the start (release 12a plan, step 17)
      // A window's background command has no time limit; under -p its timeout is its limit (design, "What the model gets").
      const t = tasks.adopt(ctx.executor.start(command, ctx.root), { command, ...owned, ...(opts.headless && timeout !== undefined ? { limit: timeout } : {}) });
      ctx.mayHaveChanged?.(); // a command started may write anything (release 11 plan, step 15; Q10 (i)(a))
      ctx.running?.();
      return `Started ${t.id} in the background.`;
    },
  );

  async function foreground(command: string, ms: number, ctx: ToolContext): Promise<string> {
    // The command goes to the gate, whose dangerous-command check reads it (release 7 plan, Task 8).
    await ctx.gate.require({ kind: "shell", outside: false, summary: `run: ${command}`, command }, ctx.signal);
    if (ctx.signal?.aborted) throw new Error("Cancelled");
    tasks.admitCommand(); // as a background start's
    const started = Date.now();
    const run = ctx.executor.start(command, ctx.root);
    ctx.mayHaveChanged?.(); // as a background start's
    const way = await firstOf(run, ms, ctx.signal);
    // A stop's end is awaited, as exec awaited it: the box's comes once its kill has run there, and an Esc that cannot
    // reach the box rejects with the sandbox's failure, not Cancelled (release 7 plan, choice 87).
    if (way === "cancelled") {
      run.stop();
      await run.done;
      throw new Error("Cancelled");
    }
    // The timeout that applied, in whole seconds.
    const s = Math.ceil(ms / 1000);
    if (way === "timeout" && sleeps(command)) {
      run.stop();
      await run.done;
      throw new Error(
        `Stopped: the command did not complete within its ${s}s timeout. ` +
          "A command that starts with sleep is stopped at its timeout, not moved to the background.",
      );
    }
    if (way === "timeout" || way === "moved") {
      // What it printed so far stays in its log, unread, so the first shell_output gives it (design, "A command that runs long").
      const t = tasks.adopt(run, { command, moved: true, started, ...owned });
      const { id } = t;
      ctx.running?.(() => t.state === "done"); // `done`: it ended by itself with exit code 0 (tasks.ts)
      if (way === "moved") return `Moved to the background as ${id} by the user.`;
      return `Command did not complete within its ${s}s timeout and was moved to the background as ${id}.`;
    }
    const r = way.end;
    ctx.report?.({ stdout: r.stdout, stderr: r.stderr, code: r.code });
    const out = shellText(r);
    // A failing command is an error: the model sees it flagged, and it goes in the error log.
    if (r.code !== 0) throw new Error(out);
    return out;
  }

  // The first of the command's end, Esc, the timeout and Ctrl+B (choice 9's hold, which tasks.moveForeground() calls).
  // A run that fails rejects with its error, as exec did. The timer, the listener and the hold go on every way out.
  function firstOf(run: Running, ms: number, signal: AbortSignal | undefined): Promise<Way> {
    let timer: NodeJS.Timeout | undefined;
    let onAbort = () => {};
    const hold = { move: () => {} };
    return new Promise<Way>((resolve, reject) => {
      run.done.then((end) => resolve({ end }), reject);
      onAbort = () => resolve("cancelled");
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) resolve("cancelled"); // stopped during start, before the listener was there (sandbox/executor.ts, exec)
      timer = setTimeout(() => resolve("timeout"), ms);
      hold.move = () => resolve("moved");
      tasks.holding = hold;
    }).finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (tasks.holding === hold) tasks.holding = undefined;
    });
  }

  // No question: it only reads (design, "What the model gets"). An ended command's entry goes, as the model has its end
  // here, so it is not told twice (choice 7); a subagent's id and an unknown one get their own lines (choice 14).
  const shellOutput = defineTool(
    "shell_output",
    "Read what a background command has printed since you last read it, and whether it has ended. Give its id, such as t4.",
    z.object({ id: z.string().min(1) }),
    async ({ id }) => {
      const t = find(id);
      if (!t) return `No task ${id}.`;
      if (t.kind === "subagent") return `${id} is a subagent, not a command; its answer comes in a message.`;
      if (t.state !== "running") tasks.told(id);
      return deliver(firstLine(t), t.run.log, id);
    },
  );

  // No question (background commands plan, Task 6); a stop by the model is said so at the next turn (choices 7, 27).
  const stopTask = defineTool(
    "stop_task",
    "Stop a background command or a background subagent by its id, such as t4.",
    z.object({ id: z.string().min(1) }),
    async ({ id }, ctx) => {
      const t = find(id);
      if (!t) return `No task ${id}.`;
      // A command in the box is still running until its kill has run there; a kill that failed is said here, so its entry
      // goes, unless Esc ended the wait first (user choice 36, PR #18 review and its second review). A stop already on its
      // way there is waited for as a new one is (its fixes' review).
      const pending = t.kind === "command" && t.stopping !== undefined && t.state === "running";
      if (!pending && !tasks.stop(id, "tool")) return `${id} is not running.`;
      if (t.kind === "command" && t.state === "running") await killed(t, ctx.signal);
      if (t.kind !== "command" || t.state !== "failed") return `Stopped ${id}.`;
      tasks.told(id);
      return `Could not stop ${id}: ${t.error}`;
    },
  );

  // stop_task's wait for the box's kill, which Esc ends as it ends a foreground command, with Cancelled, so a kill that
  // hangs holds no turn; the stop still counts once the kill has run (PR #18 fixes' review).
  function killed(t: CommandTask, signal: AbortSignal | undefined): Promise<void> {
    let onAbort = () => {};
    return new Promise<void>((resolve, reject) => {
      void t.done.then(resolve);
      onAbort = () => reject(new Error("Cancelled"));
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
    }).finally(() => signal?.removeEventListener("abort", onAbort));
  }

  return [shell, shellOutput, stopTask];
}

// shell_output's first line, by the command's state ("Lines this plan adds"). A failed run's line follows choice 23's
// ending line (background commands plan, Task 6); a stop names who stopped it (choice 28, the user's). /tasks t4's record
// says an ended command's end in it too (choice 31, the user's). The budget's stop is said in W32, the record the plan
// gives it (release 12a plan, steps 17 and 20), and W32b when its kill failed (answers.md item 38).
export function firstLine(t: CommandTask): string {
  if (t.state === "running") return `${t.id} is still running.`;
  if (t.stoppedBy === "limit") return `${t.id} was stopped after reaching its background time limit.`;
  if (t.stoppedBy === "budget") return backgroundStopped(t.id, headCommand(t.command), t.ranOut!);
  if (t.stopping === "budget" && t.error !== undefined) return backgroundKillFailed(t.id, headCommand(t.command), t.ranOut!, t.error);
  if (t.stoppedBy) return `${t.id} was stopped by ${t.stoppedBy === "user" ? "the user" : "stop_task"}.`;
  if (t.error !== undefined) return `${t.id} failed: ${t.error}`;
  return t.code !== null ? `${t.id} ended with exit code ${t.code}.` : `${t.id} was killed by ${t.signal}.`;
}
