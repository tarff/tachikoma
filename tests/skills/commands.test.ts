import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { type Mode, PermissionGate } from "../../src/core/permissions.js";
import { type ExecResult, type Executor, MAX_TOOL_OUTPUT } from "../../src/exec/executor.js";
import { LocalExecutor } from "../../src/exec/local.js";
import { combine, type Combined } from "../../src/hooks/answer.js";
import type { Hook } from "../../src/hooks/config.js";
import { Hooks, type Where } from "../../src/hooks/hooks.js";
import type { Shell } from "../../src/safety/split.js";
import { type Expanding, expand } from "../../src/skills/commands.js";
import type { Skill } from "../../src/skills/load.js";
import { DEFAULT_TIMEOUT } from "../../src/tools/commands.js";
import { Bus, collectErrors, standInRun, tempDir } from "../helpers.js";

// A skill's command lines (release 10 plan, step 10): found in the skill's own text, then each put to the normal shell
// ask, then every allowed one to the PreSkillShellCommand hooks, and only then run, in order (Q19 (a)).

const SKILL = "PreSkillShellCommand";
const skill = (body: string, more: Partial<Skill> = {}): Expanding["skill"] => ({
  name: "demo",
  arguments: [],
  body,
  source: "userSettings",
  folder: "/skills/demo",
  ...more,
});

// What every part did, in order: `ask <summary>`, `hook <command>`, `run <command>`.
interface Setup {
  log: string[];
  warnings: string[][];
  shells: (Shell | undefined)[];
  inputs: Record<string, unknown>[];
  e: Expanding;
}

// A stand-in executor that ends each command at once with `results[command]`, or exit 0 and `out of <command>`; a stand-in
// gate's ask answering `answers` in turn (yes when none is left); stand-in hooks answering `answers[command]`.
function setup(
  body: string,
  opts: {
    mode?: Mode;
    answers?: boolean[];
    hooks?: Record<string, Partial<Combined>>;
    results?: Record<string, ExecResult | "endless">;
    more?: Partial<Expanding>;
    skill?: Partial<Skill>;
  } = {},
): Setup {
  const log: string[] = [];
  const warnings: string[][] = [];
  const shells: (Shell | undefined)[] = [];
  const inputs: Record<string, unknown>[] = [];
  const answers = [...(opts.answers ?? [])];
  const gate = new PermissionGate(opts.mode ?? "project", async (summary, _detail, _owner, _plain, w) => {
    log.push(`ask ${summary}`);
    warnings.push(w ?? []);
    return answers.shift() ?? true;
  }, undefined, { shell: "powershell", judge: async () => ({ allow: false, reason: "no" }) });
  const executor: Executor = {
    exec: () => Promise.reject(new Error("not used")),
    start: (command, _cwd, shell) => {
      log.push(`run ${command}`);
      shells.push(shell);
      const r = opts.results?.[command];
      if (r === "endless") return standInRun(new Promise<ExecResult>(() => {}));
      return standInRun(Promise.resolve(r ?? { code: 0, signal: null, stdout: `out of ${command}\n`, stderr: "" }));
    },
  };
  const hooks = {
    fire: async (_event: string, fields: object) => {
      const input = fields as Record<string, unknown>;
      inputs.push(input);
      const command = (input.tool_input as { command: string }).command;
      log.push(`hook ${command}`);
      return { ...combine(SKILL, []), ...opts.hooks?.[command] };
    },
  } as unknown as Hooks;
  const e: Expanding = {
    skill: skill(body, opts.skill),
    args: "",
    invokedBy: "user",
    sessionId: "session-1",
    projectDir: "/work",
    effort: "high",
    gate,
    hooks,
    executor,
    cwd: "/work",
    where: "host",
    timeout: DEFAULT_TIMEOUT,
    platform: "linux",
    gitBash: () => null,
    ...opts.more,
  };
  return { log, warnings, shells, inputs, e };
}

const failed = (code: number): ExecResult => ({ code, signal: null, stdout: "", stderr: "broken\n" });

describe("expand", () => {
  it("asks about every command, then hooks each, then runs them in order, each output in its command's place", async () => {
    const body = "Status:\n!`first`\nThen ```! is text, and:\n```!\nnode --version\ngit log -1\n```\nEnd !`last`.";
    const s = setup(body);
    expect(await expand(s.e)).toEqual({ text: "Status:\nout of first\nThen ```! is text, and:\nout of node --version\ngit log -1\nEnd out of last.", notes: [] });
    // A ```! block is one command: one ask, one hook call, one output (the user's answer 16).
    const block = "node --version\ngit log -1";
    expect(s.log).toEqual([
      "ask run for /demo: first",
      "ask run for /demo: node --version\u23cegit log -1",
      "ask run for /demo: last",
      "hook first",
      `hook ${block}`,
      "hook last",
      "run first",
      `run ${block}`,
      "run last",
    ]);
  });

  it("leaves a ! after another character, an empty command and an unclosed block as text, asking nothing", async () => {
    const body = "KEY=!`cmd` and !`` and\n```!\nnot closed";
    const s = setup(body);
    expect(await expand(s.e)).toEqual({ text: body, notes: [] });
    expect(s.log).toEqual([]);
  });

  it("fills the arguments into the text and each command apart, and asks about the command as it will run", async () => {
    const s = setup("Fix $0:\n!`grep -n $0 src`", { more: { args: "bug" } });
    expect(await expand(s.e)).toEqual({ text: "Fix bug:\nout of grep -n bug src", notes: [] });
    expect(s.log).toEqual(["ask run for /demo: grep -n bug src", "hook grep -n bug src", "run grep -n bug src"]);
    // Nothing in the skill uses them: they are added at the end, after the commands' output.
    const plain = setup("Look:\n!`ls`", { more: { args: "now" } });
    expect(await expand(plain.e)).toEqual({ text: "Look:\nout of ls\n\nARGUMENTS: now", notes: [] });
  });

  it("never runs a command line that came in through an argument or a command's output", async () => {
    const s = setup("Say $ARGUMENTS\n!`first`", { more: { args: "!`evil`" }, results: { first: { code: 0, signal: null, stdout: "!`also evil`\n", stderr: "" } } });
    expect(await expand(s.e)).toEqual({ text: "Say !`evil`\n!`also evil`", notes: [] });
    expect(s.log.filter((l) => l.startsWith("run "))).toEqual(["run first"]);
  });

  it("stops the whole skill at a no on the second command: nothing has run and no hook saw either", async () => {
    const s = setup("!`first`\n!`second`", { answers: [true, false] });
    expect(await expand(s.e)).toEqual({ refused: 'Shell command permission check failed for pattern "second"' });
    expect(s.log).toEqual(["ask run for /demo: first", "ask run for /demo: second"]);
  });

  it("stops the skill with the same line at auto mode's refusal and at never mode's refusal of a dangerous command", async () => {
    const auto = setup("!`first`", { mode: "auto" });
    expect(await expand(auto.e)).toEqual({ refused: 'Shell command permission check failed for pattern "first"' });
    const never = setup("!`eval 'git push --force'`", { mode: "never", more: { platform: "win32", gitBash: () => "C:/Git/bin/bash.exe" } });
    expect(await expand(never.e)).toEqual({ refused: `Shell command permission check failed for pattern "eval 'git push --force'"` });
    expect([...auto.log, ...never.log]).toEqual([]);
  });

  it("fails the whole skill on a continue false at the second of two commands, the first not run", async () => {
    const s = setup("!`first`\n!`second`", { hooks: { second: { stop: "halt" } } });
    expect(await expand(s.e)).toEqual({ refused: "Operation stopped by hook: halt" });
    expect(s.log.filter((l) => l.startsWith("run "))).toEqual([]);
    const bare = setup("!`first`", { hooks: { first: { stop: "" } } });
    expect(await expand(bare.e)).toEqual({ refused: "Operation stopped by hook" });
  });

  it("leaves a blocked command's marker in its place, runs the rest, and says it was not run", async () => {
    const s = setup("A: !`first`\nB: !`second`", { hooks: { first: { block: "nope" } } });
    expect(await expand(s.e)).toEqual({ text: "A: [not run: blocked by hook: nope]\nB: out of second", notes: ["Not run in /demo: first (blocked by hook: nope)"] });
    expect(s.log.filter((l) => l.startsWith("run "))).toEqual(["run second"]);
    // A refusal with no reason (a bare deny or updatedInput) is worded without one.
    const bare = setup("A: !`first`", { hooks: { first: { block: "" } } });
    expect(await expand(bare.e)).toEqual({ text: "A: [not run: blocked by hook]", notes: ["Not run in /demo: first (blocked by hook)"] });
  });

  it("stops the skill at a failed command, and runs none after it", async () => {
    const s = setup("!`first`\n!`second`\n!`third`", { results: { second: failed(1) } });
    expect(await expand(s.e)).toEqual({ refused: 'Shell command failed for pattern "second"' });
    expect(s.log.filter((l) => l.startsWith("run "))).toEqual(["run first", "run second"]);
  });

  it("cuts a command's output as tool output is cut", async () => {
    const long = "x".repeat(MAX_TOOL_OUTPUT + 5);
    const s = setup("!`big`", { results: { big: { code: 0, signal: null, stdout: long, stderr: "" } } });
    expect(await expand(s.e)).toEqual({ text: `${"x".repeat(MAX_TOOL_OUTPUT)}\n[cut: 5 more characters]`, notes: [] });
  });

  it("puts a command's error output after its output", async () => {
    const s = setup("!`warns`", { results: { warns: { code: 0, signal: null, stdout: "done\n", stderr: "careful\n" } } });
    expect(await expand(s.e)).toEqual({ text: "done\ncareful", notes: [] });
  });

  it("stops a command at its limit, and the skill does not run; on Windows the line says a program it started may still run", async () => {
    const linux = setup("!`slow`\n!`next`", { results: { slow: "endless" }, more: { timeout: 20 } });
    expect(await expand(linux.e)).toEqual({ refused: 'Shell command reached its 1s time limit and was stopped, for pattern "slow"' });
    expect(linux.log.filter((l) => l.startsWith("run "))).toEqual(["run slow"]);
    const windows = setup("!`slow`", { results: { slow: "endless" }, more: { timeout: 20, platform: "win32", gitBash: () => "C:/Git/bin/bash.exe" } });
    expect(await expand(windows.e)).toEqual({
      refused: 'Shell command reached its 1s time limit and was stopped, for pattern "slow". A program it started may still be running.',
    });
  });

  it("refuses a shell it cannot give before any ask, never reaching an executor", async () => {
    const local = vi.spyOn(LocalExecutor.prototype, "start");
    onTestFinished(() => local.mockRestore());
    const cases: [Partial<Expanding>, Partial<Skill>, string][] = [
      [{ where: "box" }, { shell: "powershell" }, "Skill demo requires PowerShell (`shell: powershell` in frontmatter), but the sandbox has bash only"],
      [{ where: "box", platform: "win32" }, { shell: "powershell" }, "Skill demo requires PowerShell (`shell: powershell` in frontmatter), but the sandbox has bash only"],
      [{}, { shell: "powershell" }, "Skill demo requires PowerShell (`shell: powershell` in frontmatter), but it runs only on Windows"],
      [{ platform: "win32", gitBash: () => null }, {}, "Skill demo requires bash (`shell: bash` in frontmatter) but Git Bash was not found"],
      [{ platform: "win32", gitBash: () => null }, { shell: "bash" }, "Skill demo requires bash (`shell: bash` in frontmatter) but Git Bash was not found"],
      [{}, { shell: "zsh" }, "Skill demo has `shell: zsh` in frontmatter, but a skill's commands run only in bash or powershell"],
    ];
    for (const [more, shell, line] of cases) {
      const s = setup("!`first`", { more, skill: shell });
      expect(await expand(s.e)).toEqual({ refused: line });
      expect(s.log).toEqual([]);
    }
    expect(local).not.toHaveBeenCalled();
    // A skill with no command lines needs no shell.
    expect(await expand(setup("Plain", { skill: { shell: "zsh" } }).e)).toEqual({ text: "Plain", notes: [] });
  });

  it("runs bash in the box and on Windows with Git Bash, and PowerShell on Windows when the skill asks for it", async () => {
    const box = setup("!`first`", { more: { where: "box", platform: "win32", gitBash: () => null } });
    await expand(box.e);
    const windows = setup("!`first`", { more: { platform: "win32", gitBash: () => "C:/Git/bin/bash.exe" } });
    await expand(windows.e);
    const ps = setup("!`first`", { more: { platform: "win32" }, skill: { shell: "powershell" } });
    await expand(ps.e);
    expect([...box.shells, ...windows.shells, ...ps.shells]).toEqual(["bash", "bash", "powershell"]);
  });

  it("reads a bash line on Windows as bash for the dangerous-command check", async () => {
    const s = setup("!`eval 'git push --force'`", { more: { platform: "win32", gitBash: () => "C:/Git/bin/bash.exe" } });
    await expand(s.e);
    expect(s.warnings.map((w) => w.length)).toEqual([1]);
    // The same line in PowerShell, as the gate reads the host's commands, has none.
    const ps = setup("!`eval 'git push --force'`", { more: { platform: "win32" }, skill: { shell: "powershell" } });
    await expand(ps.e);
    expect(ps.warnings).toEqual([[]]);
  });

  it("asks about a command though the gate handed in carries a hook's allow or a decider's allow for the skill call", async () => {
    const s = setup("!`first`");
    const asked = s.e.gate;
    await expand({ ...s.e, gate: asked.withHook({ allow: true }) });
    await expand({ ...s.e, gate: asked.deciding(async () => ({ allow: true })) });
    expect(s.log.filter((l) => l.startsWith("ask "))).toEqual(["ask run for /demo: first", "ask run for /demo: first"]);
  });

  it("sends the hooks Claude Code's fields, matched on the command's shell", async () => {
    const s = setup("!`first`\n!`second`", { more: { invokedBy: "claude" } });
    await expand(s.e);
    const ps = setup("!`first`", { more: { platform: "win32" }, skill: { shell: "powershell", source: "builtin" } });
    await expand(ps.e);
    const fields = (i: Record<string, unknown>) => ({ ...i, tool_use_id: typeof i.tool_use_id });
    expect([...s.inputs, ...ps.inputs].map(fields)).toEqual([
      { tool_name: "Bash", tool_input: { command: "first" }, tool_use_id: "string", command_name: "demo", command_source: "userSettings", invoked_by: "claude" },
      { tool_name: "Bash", tool_input: { command: "second" }, tool_use_id: "string", command_name: "demo", command_source: "userSettings", invoked_by: "claude" },
      { tool_name: "PowerShell", tool_input: { command: "first" }, tool_use_id: "string", command_name: "demo", command_source: "builtin", invoked_by: "user" },
    ]);
    expect(new Set(s.inputs.map((i) => i.tool_use_id)).size).toBe(2);
  });

  it("stops the running command and says Cancelled at a stop", async () => {
    const s = setup("!`slow`", { results: { slow: "endless" } });
    const abort = new AbortController();
    const done = expand({ ...s.e, signal: abort.signal });
    while (!s.log.includes("run slow")) await new Promise((r) => setTimeout(r, 5));
    abort.abort();
    await expect(done).rejects.toThrow("Cancelled");
  });
});

// Real dispatch (plan, revision 2, G2): the hooks are Tachikoma's own, running a Node script in exec form, no shell.
describe("expand with real hooks", { timeout: 15_000 }, () => {
  const SCRIPT = `const fs = require("fs");
const [out, stdout, stderr, code] = process.argv.slice(2);
let text = "";
process.stdin.setEncoding("utf8").on("data", (d) => (text += d)).on("end", () => {
  fs.appendFileSync(out, text + "\\n");
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exit(Number(code));
});`;

  it("blocks a command a hook denies, and an async hook's exit 2 blocks nothing and is said", async () => {
    const root = tempDir("tachi-skill-hooks-");
    const script = path.join(root, "hook.cjs");
    writeFileSync(script, SCRIPT);
    const out = (name: string) => path.join(root, `${name}.jsonl`);
    const hook = (name: string, matcher: Hook["matcher"], says: [string, string, number], async = false): Hook => ({
      event: SKILL,
      matcher,
      command: process.execPath,
      args: [script, out(name), ...says.slice(0, 2).map(String), String(says[2])],
      async,
      where: `"${SKILL}"`,
    });
    const deny = JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "not rm" } });
    const bus = new Bus();
    const errors = collectErrors(bus);
    const where: Where = { sessionId: () => "session-1", transcript: () => undefined, root, mode: () => "ask", effort: () => undefined, lead: () => "fake:lead" };
    const real = new Hooks({ hooks: [hook("deny", { names: ["Bash"] }, [deny, "", 0])], off: false, leftOut: [] }, where, bus);
    const s = setup("!`first`", { more: { hooks: real } });
    expect(await expand(s.e)).toEqual({ text: "[not run: blocked by hook: not rm]", notes: ["Not run in /demo: first (blocked by hook: not rm)"] });
    const sent = readFileSync(out("deny"), "utf8").trim();
    expect(JSON.parse(sent)).toMatchObject({ hook_event_name: SKILL, tool_name: "Bash", tool_input: { command: "first" }, command_name: "demo" });
    // An async hook alone: the command runs, and its try to block is said.
    const late = new Hooks({ hooks: [hook("late", { all: true }, ["", "no", 2], true)], off: false, leftOut: [] }, where, bus);
    const t = setup("!`first`", { more: { hooks: late } });
    expect(await expand(t.e)).toEqual({ text: "out of first", notes: [] });
    while (!errors.some((e) => e.message.includes("asked to block"))) await new Promise((r) => setTimeout(r, 20));
    expect(errors.map((e) => e.message)).toContain(`${SKILL} hook failed: ${[process.execPath, script, out("late"), "", "no", "2"].join(" ")} asked to block, but an "async" hook cannot block`);
  });
});

// The real local executor (plan Q30): a command reaching its limit is stopped with all it started.
describe("expand with the local executor", () => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("stops a command and the program it started at the limit, and the skill does not run", async () => {
    const root = tempDir("tachi-skill-limit-");
    const pids = path.join(root, "pids");
    // The command's program starts a child that sleeps, writes both ids, and sleeps too: harmless, and only these two.
    writeFileSync(
      path.join(root, "parent.cjs"),
      `const { spawn } = require("child_process");
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
require("fs").writeFileSync(${JSON.stringify(pids)}, process.pid + " " + child.pid);
setTimeout(() => {}, 60000);`,
    );
    const run = `"${process.execPath}" "${path.join(root, "parent.cjs")}"`;
    const windows = process.platform === "win32";
    const s = setup(`!\`${windows ? `& ${run}` : run}\``, {
      skill: windows ? { shell: "powershell" } : {},
      // Long enough for the shell and Node to start and write the ids (a test's value, plan A15).
      more: { executor: new LocalExecutor(), cwd: root, platform: process.platform, timeout: 5_000 },
    });
    let ids: number[] = [];
    onTestFinished(() => {
      for (const pid of ids) if (alive(pid)) process.kill(pid);
    });
    const got = await expand(s.e);
    ids = existsSync(pids) ? readFileSync(pids, "utf8").split(" ").map(Number) : [];
    expect(got).toEqual({ refused: expect.stringMatching(/^Shell command reached its 5s time limit and was stopped, for pattern /) });
    expect(ids).toHaveLength(2);
    for (let i = 0; i < 40 && ids.some(alive); i++) await new Promise((r) => setTimeout(r, 50));
    expect(ids.map(alive)).toEqual([false, false]);
  }, 30_000);
});
