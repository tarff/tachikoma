import { spawn } from "node:child_process";
import { killTree, running } from "../exec/local.js";
import { tail } from "../exec/tail.js";
import { runArgs, type TaskKind, TOOLS } from "./claudeArgs.js";
import type { Program } from "./claudeProgram.js";
import { type ClaudeEvent, claudeStream } from "./claudeStream.js";
import { mcpStarted, NO_TOOLS_REPORTED, noAnswer, notStarted, reportedError, toolsNotGiven } from "./claudeText.js";

// One Claude Code task run on the host (release 12c plan, step 6).

// The plan's allowance figures last seen, each a fraction from 0 to 1 (W103).
export interface Allowance {
  fiveHour?: number;
  sevenDay?: number;
}

// How a run ended: its answer, a failure in W100's words, or stopped by the caller. `cost` is the last result's, in
// dollars, when it was a good figure; `started` says whether the program ever started.
export type RunWay = { kind: "answer"; answer: string } | { kind: "failed"; why: string } | { kind: "stopped" };
export type ClaudeRunEnd = RunWay & {
  cost: number | "not reported";
  started: boolean;
  allowance: Allowance;
};

export interface ClaudeRunOptions {
  program: Program;
  // The folder it works in, and its environment: step 3's, the same the sign-in check had.
  cwd: string;
  env: NodeJS.ProcessEnv;
  run: { kind: TaskKind; task: string; model?: string; cap?: number };
  signal?: AbortSignal;
  // Each event as it is read, once it has passed the start-up check.
  onEvent?: (event: ClaudeEvent) => void;
}

// What is wrong with a start-up event, in W100's words, or nothing. Missing or malformed evidence is never read as
// permission (A6); any MCP server or mcp__ tool stops it, as does any tool it was not given. W100b names the MCP
// servers that have a name and the mcp__ tools; with servers but nothing to name it is W100c, never W100b with nothing
// named (answers.md, 25 and 26). A box's run uses it too (src/sandbox/claudeBox.ts, step 15).
export function startProblem(e: Extract<ClaudeEvent, { kind: "start" }>, given: string[]): string | undefined {
  if (e.tools === "malformed" || e.mcpServers === "malformed") return NO_TOOLS_REPORTED;
  const mcp = [...e.mcpServers.filter((s): s is string => s !== null), ...e.tools.filter((t) => t.startsWith("mcp__"))];
  if (mcp.length) return mcpStarted(mcp);
  if (e.mcpServers.length) return NO_TOOLS_REPORTED;
  const extra = e.tools.filter((t) => !given.includes(t));
  if (extra.length) return toolsNotGiven(extra);
  return undefined;
}

// The keeper's text as lines, without the line ending after the last.
export const lines = (text: string) => (text === "" ? [] : text.replace(/\r?\n$/, "").split(/\r?\n/));

// Starts the program in `cwd` with no input, in its own process group as src/exec/local.ts starts commands, and in the
// running set, so Tachikoma's exit kills its tree. Its ordinary output goes to step 4's reader; its error output only
// to the keeper, whose last characters W100e shows. A start-up check that fails, or the caller's stop, kills the whole
// tree at once, and the run ends once the program is gone. Never rejects.
export function claudeRun(o: ClaudeRunOptions): Promise<ClaudeRunEnd> {
  const allowance: Allowance = {};
  let cost: number | "not reported" = "not reported";
  const end = (e: RunWay, started: boolean): ClaudeRunEnd => ({ ...e, cost, started, allowance });
  if (o.signal?.aborted) return Promise.resolve(end({ kind: "stopped" }, false));
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(o.program.file, [...o.program.args, ...runArgs(o.run)], {
      cwd: o.cwd,
      env: o.env,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    // An argument the system cannot be given at all (a NUL character): Node's spawn throws at once.
    return Promise.resolve(end({ kind: "failed", why: notStarted(e instanceof Error ? e.message : String(e)) }, false));
  }
  running.add(child);
  const errors = tail(child.stderr!);
  return new Promise((resolve) => {
    let begun = false;
    let ending: RunWay | undefined;
    let settled = false;
    const settle = (e: RunWay) => {
      if (settled) return;
      settled = true;
      running.delete(child);
      o.signal?.removeEventListener("abort", onStop);
      child.stdout!.destroy();
      child.stderr!.destroy();
      resolve(end(e, child.pid !== undefined));
    };
    // The whole tree at once; the run ends when the program is gone.
    const kill = (e: RunWay) => {
      if (ending || settled) return;
      ending = e;
      killTree(child);
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) settle(e);
      else child.once("exit", () => settle(e));
    };
    const onStop = () => kill({ kind: "stopped" });
    o.signal?.addEventListener("abort", onStop, { once: true });
    const stream = claudeStream((e) => {
      if (ending || settled) return;
      const why =
        e.kind === "start"
          ? startProblem(e, TOOLS[o.run.kind])
          : !begun && (e.kind === "message" || e.kind === "toolResult" || e.kind === "result")
            ? NO_TOOLS_REPORTED
            : undefined;
      if (why) return kill({ kind: "failed", why });
      if (e.kind === "start") begun = true;
      if (e.kind === "result") cost = e.cost;
      if (e.kind === "rateLimit") {
        if (e.fiveHour !== undefined) allowance.fiveHour = e.fiveHour;
        if (e.sevenDay !== undefined) allowance.sevenDay = e.sevenDay;
      }
      o.onEvent?.(e);
    });
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (d: string) => stream.add(d));
    // A start the system refuses (no such program, a command line too long): it never started (A11).
    child.on("error", (e) => {
      if (child.pid === undefined) settle({ kind: "failed", why: notStarted(e.message) });
    });
    child.on("close", (code, signal) => {
      const last = stream.end();
      if (ending || settled) return settle(ending ?? { kind: "stopped" });
      if (last !== "no result" && !last.isError && last.answer !== undefined) {
        return settle({ kind: "answer", answer: last.answer });
      }
      if (last !== "no result" && last.isError) {
        return settle({ kind: "failed", why: reportedError(last.answer || last.errors.join("\n")) });
      }
      settle({ kind: "failed", why: noAnswer(code ?? String(signal), lines(errors())) });
    });
  });
}
