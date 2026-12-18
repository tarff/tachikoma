import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type TaskKind, TOOLS } from "../../src/workers/claudeArgs.js";
import { checkSignIn } from "../../src/workers/claudeAuth.js";
import { workerEnv } from "../../src/workers/claudeEnv.js";
import { claudeProgram } from "../../src/workers/claudeProgram.js";
import { claudeRun } from "../../src/workers/claudeRun.js";
import type { ClaudeEvent } from "../../src/workers/claudeStream.js";
import { tempDir } from "../helpers.js";

// Release 12c plan, step 25: the real `claude` on the user's Claude plan, one tiny read task for each kind of host
// task, a reader and a writer. It runs only with TACHI_LIVE_CLAUDE=1, a switch of its own, so the TACHI_LIVE tests,
// which spend on real APIs, never run with it; CI never sets it. In Windows PowerShell:
//   $env:TACHI_LIVE_CLAUDE="1"; node node_modules/vitest/vitest.mjs run tests/live/claude.live.test.ts
// The key form (claude-code-api) is not run: it would spend on the user's key. Each run is first checked by
// Tachikoma's own sign-in check with the run's own environment, so a run that would sign in any other way than the
// plan is never started. The model is the cheapest the design's checks used, haiku. No time limit (Q10, answers.md
// item 70), as the real-Docker and real-MemPalace groups have none: the user's Ctrl-C ends a run that hangs.

const RUN = process.env.TACHI_LIVE_CLAUDE === "1";

// `claude auth status --json` as Tachikoma's sign-in check is handed it: the exit code (or the system's code for a
// start it refused) and the ordinary output.
const authRun = (file: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) =>
  new Promise<{ code: number | string; stdout: string }>((resolve) =>
    execFile(file, [...args], { cwd, env, windowsHide: true }, (err, stdout) =>
      resolve({ code: err ? ((err as { code?: number | string }).code ?? "") : 0, stdout }),
    ),
  );

describe.runIf(RUN)("the real Claude Code on the user's plan", { timeout: 0 }, () => {
  const name = "a %s on the host starts with exactly the tools it was given and answers";
  it.each<TaskKind>(["reader", "hostWriter"])(name, async (kind) => {
    const program = claudeProgram();
    if (!program) throw new Error("claude was not found on PATH");
    const made = workerEnv("plan");
    if (!("env" in made)) throw new Error("the plan form always has an environment");
    const dir = tempDir("tachi-live-claude-");
    writeFileSync(path.join(dir, "secret.txt"), "the word is pelican", "utf8");
    const auth = (args: readonly string[]) => authRun(program.file, [...program.args, ...args], dir, made.env);
    const signIn = await checkSignIn(auth, "plan");
    expect(signIn, "Tachikoma's sign-in check refused the plan form").toBeUndefined();

    let start: Extract<ClaudeEvent, { kind: "start" }> | undefined;
    const end = await claudeRun({
      program,
      cwd: dir,
      env: made.env,
      run: { kind, task: "Read secret.txt and tell me the word in it.", model: "haiku" },
      onEvent: (e) => {
        if (e.kind === "start") start = e;
      },
    });
    // A start-up event with any tool beyond the list, or an MCP server, ends the run as a failure naming them.
    expect(end).toMatchObject({ kind: "answer" });
    const tools = start?.tools;
    expect(Array.isArray(tools) ? [...tools].sort() : tools).toEqual([...TOOLS[kind]].sort());
    expect(start?.mcpServers).toEqual([]);
    expect(end.kind === "answer" ? end.answer.toLowerCase() : "").toContain("pelican");
  });
});
