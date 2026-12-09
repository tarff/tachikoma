import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { Budget, BudgetRefusal } from "../../src/core/budget.js";
import { type Mode, PermissionGate, visible } from "../../src/core/permissions.js";
import { type ExecResult, type Executor, MAX_TOOL_OUTPUT } from "../../src/exec/executor.js";
import { gitBash } from "../../src/exec/env.js";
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

// What every part did, in order: `ask <summary>`, `hook <command>`, `run <command>`; `given`, each command as the
// executor was handed it.
interface Setup {
  log: string[];
  given: string[];
  warnings: string[][];
  shells: (Shell | undefined)[];
  inputs: Record<string, unknown>[];
  e: Expanding;
}

// A stand-in executor that ends each command at once with `results[command]`, or exit 0 and `out of <command>`;
// a stand-in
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
  const given: string[] = [];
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
    start: (handed, _cwd, shell) => {
      given.push(handed);
      // A bash line comes with its error output folded into its output first (step 10's review).
      const command = handed.replace(/^exec 2>&1\n/, "");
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
    onPath: () => "/usr/bin/bash",
    ...opts.more,
  };
  return { log, given, warnings, shells, inputs, e };
}

const failed = (code: number): ExecResult => ({ code, signal: null, stdout: "", stderr: "broken\n" });

describe("expand", () => {
  it("asks about every command, then hooks each, then runs them in order, each output in its command's " +
    "place", async () => {
    const body = "Status:\n!`first`\nThen ```! is text, and:\n```!\nnode --version\ngit log -1\n```\nEnd !`last`.";
    const s = setup(body);
    expect(await expand(s.e)).toEqual({
      text: "Status:\nout of first\nThen ```! is text, and:\nout of node --version\ngit log -1\nEnd out of last.",
      notes: [],
    });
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

  // Codex's second final review, the user's choice: an example in an ordinary fenced code block (``` or ~~~, not the
  // ```! kind) or in a code span is text, never asked about or run; a fence never closed runs to the end of the text,
  // as in CommonMark. A bare !`command` in the text and a ```! block still run.
  it("leaves a marker in an ordinary fenced code block, a ```! line in one included, as text, asking " +
    "nothing", async () => {
    const fenced = "```md\n!`echo x`\n```!\necho y\n```\n~~~~\n!`echo z`\n~~~\n~~~~~\n  ```\n!`echo w`\n" +
      "   ```  \n";
    const s = setup(
      `Before !\`first\`\n${fenced}After !\`last\`\n\`\`\`!\nnode --version\n\`\`\`\nOpen:\n~~~\n!\`echo v\`\n`);
    expect(await expand(s.e)).toEqual({
      text: `Before out of first\n${fenced}After out of last\nout of node --version\nOpen:\n~~~\n!\`echo v\`\n`,
      notes: [],
    });
    expect(s.log.filter((l) => l.startsWith("ask "))).toEqual([
      "ask run for /demo: first", "ask run for /demo: last", "ask run for /demo: node --version",
    ]);
  });

  it("leaves a marker in a code span as text, the span closed by a run of as many backticks", async () => {
    const spans = "Write ``!`echo x` `` or ```!`echo y` `` ``` or `a !`echo z` b`; ";
    const s = setup(`${spans}then !\`first\`, and \\\` is no span: !\`second\``);
    expect(await expand(s.e)).toEqual({
      text: `${spans}then out of first, and \\\` is no span: out of second`,
      notes: [],
    });
    expect(s.log.filter((l) => l.startsWith("ask ")))
      .toEqual(["ask run for /demo: first", "ask run for /demo: second"]);
  });

  it("ends a code span with no closing run at a blank line, so a marker after it still runs", async () => {
    const s = setup("An open `` span\n\n!`first`");
    expect(await expand(s.e)).toEqual({ text: "An open `` span\n\nout of first", notes: [] });
  });

  // Codex's third final review, the user's choice: a ``` or ~~~ line is a fence however far it is indented, as in a
  // list item, and so is its closing line, so an example there never runs, even in never mode, which asks nothing.
  it("takes a fence indented any amount, by spaces or a tab, as code, and its closer too, running " +
    "nothing", async () => {
    const body = "- step\n\n    ```md\n\n    !`echo nested`\n    ```\n\t~~~\n!`echo tab`\n\t\t~~~~\n" +
      "```\n!`echo far`\n        ```\nThen !`first`\n";
    const s = setup(body, { mode: "never" });
    expect(await expand(s.e)).toEqual({ text: body.replace("!`first`", "out of first"), notes: [] });
    expect(s.log.filter((l) => l.startsWith("run "))).toEqual(["run first"]);
  });

  // Codex's third final review, the user's choice: a ```! line with a ``` line right after it is an empty block that
  // ends there, left as text as an empty !`` is, and nothing after it is taken into a command.
  it("leaves an empty ```! block as text, ending at its own closing line", async () => {
    const s = setup("```!\n```\nThen !`first`\n```!\necho two\n```\n");
    expect(await expand(s.e)).toEqual({ text: "```!\n```\nThen out of first\nout of echo two\n", notes: [] });
    expect(s.log.filter((l) => l.startsWith("run "))).toEqual(["run first", "run echo two"]);
  });

  // Codex's fourth final review, the user's choice: a fence after one or more > of a quote, nested too, is code, its
  // closer read the same way; one never closed lasts to the end of the text, past the end of the quote.
  it("takes a fence in a quote, nested or not, as code, running nothing in it, even in never " +
    "mode", async () => {
    const quoted = "> ~~~\n> !`echo tilde`\n> ~~~\n> > ```\n> > !`echo nested`\n>>```\n" +
      ">\t~~~~\n> !`echo tab`\n> ~~~~\n";
    const s = setup(`${quoted}Then !\`first\`\n`, { mode: "never" });
    expect(await expand(s.e)).toEqual({ text: `${quoted}Then out of first\n`, notes: [] });
    expect(s.log.filter((l) => l.startsWith("run "))).toEqual(["run first"]);
    const open = "> ~~~\n> !`echo a`\n\nOutside !`echo b`\n";
    const t = setup(open, { mode: "never" });
    expect([await expand(t.e), t.log]).toEqual([{ text: open, notes: [] }, []]);
  });

  // The final reviewer's re-check of round 5, the user's choice: a quoted fence closes only on a line with as many >
  // as its opener; an unquoted line, or one at another depth, does not close it, so it lasts to the end of the text.
  it("closes a quoted fence only at a line with as many > as its opener", async () => {
    const bodies = ["> ```\n> !`echo quoted`\n```\n!`echo after`\n", "> > ~~~\n> ~~~\n> > > ~~~\n!`echo after`\n"];
    for (const body of bodies) {
      const s = setup(body, { mode: "never" });
      expect([await expand(s.e), s.log], body).toEqual([{ text: body, notes: [] }, []]);
    }
    const closed = "> > ~~~\n> > !`echo x`\n>> ~~~\nThen !`first`\n";
    const t = setup(closed, { mode: "never" });
    expect(await expand(t.e)).toEqual({ text: closed.replace("!`first`", "out of first"), notes: [] });
    expect(t.log).toEqual(["hook first", "run first"]);
  });

  it("fills the arguments into the text and each command apart, and asks about the command as it will " +
    "run", async () => {
    const s = setup("Fix $0:\n!`grep -n $0 src`", { more: { args: "bug" } });
    expect(await expand(s.e)).toEqual({ text: "Fix bug:\nout of grep -n bug src", notes: [] });
    expect(s.log).toEqual(["ask run for /demo: grep -n bug src", "hook grep -n bug src", "run grep -n bug src"]);
    // Nothing in the skill uses them: they are added at the end, after the commands' output.
    const plain = setup("Look:\n!`ls`", { more: { args: "now" } });
    expect(await expand(plain.e)).toEqual({ text: "Look:\nout of ls\n\nARGUMENTS: now", notes: [] });
  });

  it("never runs a command line that came in through an argument or a command's output", async () => {
    const s = setup("Say $ARGUMENTS\n!`first`", {
      more: { args: "!`evil`" }, results: { first: { code: 0, signal: null, stdout: "!`also evil`\n", stderr: "" } },
    });
    expect(await expand(s.e)).toEqual({ text: "Say !`evil`\n!`also evil`", notes: [] });
    expect(s.log.filter((l) => l.startsWith("run "))).toEqual(["run first"]);
  });

  it("stops the whole skill at a no on the second command: nothing has run and no hook saw either", async () => {
    const s = setup("!`first`\n!`second`", { answers: [true, false] });
    const refused = 'Shell command permission check failed for pattern "second"';
    expect(await expand(s.e)).toEqual({ refused, declined: true });
    expect(s.log).toEqual(["ask run for /demo: first", "ask run for /demo: second"]);
  });

  it("stops the skill with the same line at auto mode's refusal and at never mode's refusal of a dangerous " +
    "command", async () => {
    const auto = setup("!`first`", { mode: "auto" });
    const refused = 'Shell command permission check failed for pattern "first"';
    expect(await expand(auto.e)).toEqual({ refused, declined: true });
    const never = setup("!`eval 'git push --force'`", {
      mode: "never", more: { platform: "win32", gitBash: () => "C:/Git/bin/bash.exe" },
    });
    const dangerous = `Shell command permission check failed for pattern "eval 'git push --force'"`;
    expect(await expand(never.e)).toEqual({ refused: dangerous, declined: true });
    expect([...auto.log, ...never.log]).toEqual([]);
  });

  it("fails the whole skill on a continue false at the second of two commands, the first not run", async () => {
    const s = setup("!`first`\n!`second`", { hooks: { second: { stop: "halt" } } });
    expect(await expand(s.e)).toEqual({ refused: "Operation stopped by hook: halt", declined: true });
    expect(s.log.filter((l) => l.startsWith("run "))).toEqual([]);
    const bare = setup("!`first`", { hooks: { first: { stop: "" } } });
    expect(await expand(bare.e)).toEqual({ refused: "Operation stopped by hook", declined: true });
  });

  it("leaves a blocked command's marker in its place, runs the rest, and says it was not run", async () => {
    const s = setup("A: !`first`\nB: !`second`", { hooks: { first: { block: "nope" } } });
    expect(await expand(s.e)).toEqual({
      text: "A: [not run: blocked by hook: nope]\nB: out of second",
      notes: ["Not run in /demo: first (blocked by hook: nope)"],
    });
    expect(s.log.filter((l) => l.startsWith("run "))).toEqual(["run second"]);
    // A refusal with no reason (a bare deny or updatedInput) is worded without one.
    const bare = setup("A: !`first`", { hooks: { first: { block: "" } } });
    expect(await expand(bare.e)).toEqual({
      text: "A: [not run: blocked by hook]", notes: ["Not run in /demo: first (blocked by hook)"],
    });
  });

  it("stops the skill at a failed command, with its output, and runs none after it", async () => {
    const s = setup("!`first`\n!`second`\n!`third`", { results: { second: failed(1) } });
    expect(await expand(s.e)).toEqual({ refused: 'Shell command failed for pattern "second":\nbroken' });
    expect(s.log.filter((l) => l.startsWith("run "))).toEqual(["run first", "run second"]);
    // With no output, the line alone; the output's lines escaped as the window shows prose, and cut as tool output is.
    const quiet = setup("!`first`", { results: { first: { code: 3, signal: null, stdout: "", stderr: "" } } });
    expect(await expand(quiet.e)).toEqual({ refused: 'Shell command failed for pattern "first"' });
    const long = "x".repeat(MAX_TOOL_OUTPUT + 5);
    const loud = setup("!`first`", {
      results: { first: { code: 1, signal: null, stdout: `a\u001b[31m\tb\n${long}`, stderr: "" } },
    });
    expect(await expand(loud.e)).toEqual({
      refused: `Shell command failed for pattern "first":\na\\u001b[31m\tb\n${long.slice(0, MAX_TOOL_OUTPUT - 9)}` +
        `\n[cut: 14 more characters]`,
    });
  });

  // Step 12's review (the user's choice): a skill that does not run keeps the lines gathered before it stopped, for the
  // user, and a failure is not marked declined.
  it("keeps the lines gathered before a failed command with its refusal, which is not marked declined", async () => {
    const s = setup("!`first`\n!`second`", { hooks: { first: { block: "nope" } }, results: { second: failed(1) } });
    expect(await expand(s.e)).toEqual({
      refused: 'Shell command failed for pattern "second":\nbroken',
      notes: ["Not run in /demo: first (blocked by hook: nope)"],
    });
  });

  // Claude Code's tools reference, "Output limits", and for PowerShell "Exit code 1 from searches and git diff in
  // PowerShell": exit 1 from these is a result, not a failure; 2 or more still fails.
  it("takes exit code 1 from one simple search or comparison as a result, by its first word, and git's " +
    "subcommand", async () => {
    const one = { code: 1, signal: null, stdout: "", stderr: "" };
    const bash = [
      "grep -n x a", "rg x", "egrep x a", "fgrep x a", "find . -name x", "diff a b", "test -f a", "[ -f a ]",
      "git diff --quiet", "git grep x", "grep -c x f",
    ];
    for (const command of bash) {
      const s = setup(`A !\`${command}\` B`, { results: { [command]: { ...one, stdout: "none\n" } } });
      expect(await expand(s.e), command).toEqual({ text: "A none B", notes: [] });
    }
    const ps = [
      "grep x a", "rg x", "egrep x a", "fgrep x a", "findstr x a", "git grep x", "git diff", "FINDSTR x a", "Git Diff",
    ];
    for (const command of ps) {
      const s = setup(`!\`${command}\``, {
        results: { [command]: one }, skill: { shell: "powershell" }, more: { platform: "win32" },
      });
      expect(await expand(s.e), command).toEqual({ text: "", notes: [] });
    }
    // Exit 1 from anything else, from more than one simple command
    // (the user's choice in step 10's second review: the exit
    // code is the whole line's), PowerShell's own list, and exit 2 from a search, all fail.
    const fails: [string, Shell, number][] = [
      ["jq -e .a f", "bash", 1], ["cmp a b", "bash", 1], ["git status", "bash", 1], ["grep y f | sort", "bash", 1],
      ["grep x a", "bash", 2],
      ["test -d a && false", "bash", 1], ["grep -q x f; exit 1", "bash", 1], ["find . -name x; false", "bash", 1],
      ["grep x f || true", "bash", 1],
      ["grep x f &", "bash", 1], ["grep x $(cat f)", "bash", 1], ["diff <(sort a) b", "bash", 1],
      ["diff a >(cat)", "bash", 1],
      ["findstr x a; exit 1", "powershell", 1],
      ["GREP x a", "bash", 1], ["find . -name x", "powershell", 1], ["diff a b", "powershell", 1],
      ["git diff", "powershell", 2],
    ];
    for (const [command, shell, code] of fails) {
      const s = setup(`!\`${command}\``, {
        results: { [command]: { ...one, code } }, skill: { shell },
        more: { platform: "win32", gitBash: () => "C:/Git/bin/bash.exe" },
      });
      expect(await expand(s.e), command).toEqual({ refused: `Shell command failed for pattern "${command}"` });
    }
    // A backtick, and a ```! block of several lines, each a search: still not one simple command.
    for (const command of ["grep x `cat f`", "grep x a\ngrep y b"]) {
      const s = setup(["```!", command, "```"].join("\n"), { results: { [command]: one } });
      expect(await expand(s.e), command).toEqual({ refused: `Shell command failed for pattern "${visible(command)}"` });
    }
  });

  it("cuts a command's output as tool output is cut", async () => {
    const long = "x".repeat(MAX_TOOL_OUTPUT + 5);
    const s = setup("!`big`", { results: { big: { code: 0, signal: null, stdout: long, stderr: "" } } });
    expect(await expand(s.e)).toEqual({ text: `${"x".repeat(MAX_TOOL_OUTPUT)}\n[cut: 5 more characters]`, notes: [] });
  });

  // Claude Code's skills page: with bash, stderr is merged into stdout, so the two keep the order they were written in.
  it("hands bash the command with its error output folded into its output, and PowerShell the command as " +
    "written", async () => {
    const bash = setup("!`warns`");
    await expand(bash.e);
    const ps = setup("!`warns`", { skill: { shell: "powershell" }, more: { platform: "win32" } });
    await expand(ps.e);
    expect([...bash.given, ...ps.given]).toEqual(["exec 2>&1\nwarns", "warns"]);
  });

  it("puts a PowerShell command's error output after its output", async () => {
    const s = setup("!`warns`", {
      results: { warns: { code: 0, signal: null, stdout: "done\n", stderr: "careful\n" } },
      skill: { shell: "powershell" },
      more: { platform: "win32" },
    });
    expect(await expand(s.e)).toEqual({ text: "done\ncareful", notes: [] });
  });

  // Claude Code's hooks page:
  // "A `Ran anyway in /<name>` line reports a command that ran after its hook failed or timed out."
  it("says a command ran anyway after its hook failed, and nothing when the hook blocked it or nothing " +
    "failed", async () => {
    const s = setup("!`first`\n!`second`\n!`third`", {
      hooks: { first: { failures: ["check.sh exited 1"] }, second: { failures: ["check.sh exited 1"], block: "bad" } },
    });
    expect(await expand(s.e)).toEqual({
      text: "out of first\n[not run: blocked by hook: bad]\nout of third",
      notes: ["Ran anyway in /demo: first (hook failed)", "Not run in /demo: second (blocked by hook: bad)"],
    });
  });

  it("asks through a fresh gate with the session's own ask, so the skill's call is not marked asked", async () => {
    const s = setup("!`first`");
    let marked = 0;
    await expand({ ...s.e, gate: s.e.gate.noting(() => marked++, "Skill") });
    expect([marked, s.log]).toEqual([0, ["ask run for /demo: first", "hook first", "run first"]]);
  });

  it("stops a command at its limit, and the skill does not run; on Windows the line says a program it started " +
    "may still run", async () => {
    const linux = setup("!`slow`\n!`next`", { results: { slow: "endless" }, more: { timeout: 20 } });
    expect(await expand(linux.e)).toEqual({
      refused: 'Shell command reached its 1s time limit and was stopped, for pattern "slow"',
    });
    expect(linux.log.filter((l) => l.startsWith("run "))).toEqual(["run slow"]);
    const windows = setup("!`slow`", {
      results: { slow: "endless" }, more: { timeout: 20, platform: "win32", gitBash: () => "C:/Git/bin/bash.exe" },
    });
    expect(await expand(windows.e)).toEqual({
      refused: 'Shell command reached its 1s time limit and was stopped, for pattern "slow". ' +
        'A program it started may still be running.',
    });
  });

  it("refuses a shell it cannot give before any ask, never reaching an executor", async () => {
    const local = vi.spyOn(LocalExecutor.prototype, "start");
    onTestFinished(() => local.mockRestore());
    const cases: [Partial<Expanding>, Partial<Skill>, string][] = [
      [
        { where: "box" },
        { shell: "powershell" },
        "Skill demo requires PowerShell (`shell: powershell` in frontmatter), but the sandbox has bash only",
      ],
      [
        { where: "box", platform: "win32" },
        { shell: "powershell" },
        "Skill demo requires PowerShell (`shell: powershell` in frontmatter), but the sandbox has bash only",
      ],
      [
        {},
        { shell: "powershell" },
        "Skill demo requires PowerShell (`shell: powershell` in frontmatter), but it runs only on Windows",
      ],
      // Bash by default, or written: the line says which (step 35, the user's wording).
      [
        { platform: "win32", gitBash: () => null },
        {},
        "Skill demo runs its commands in bash, but Git Bash was not found",
      ],
      [
        { platform: "win32", gitBash: () => null },
        { shell: "bash" },
        "Skill demo requires bash (`shell: bash` in frontmatter), but Git Bash was not found",
      ],
      // A host of another system with no bash on PATH, before anything is asked or run (step 35).
      [{ onPath: () => undefined }, {}, "Skill demo runs its commands in bash, but bash was not found on PATH"],
      [
        { platform: "darwin", onPath: () => undefined },
        { shell: "bash" },
        "Skill demo requires bash (`shell: bash` in frontmatter), but bash was not found on PATH",
      ],
      [
        {},
        { shell: "zsh" },
        "Skill demo has `shell: zsh` in frontmatter, but a skill's commands run only in bash or powershell",
      ],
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

  it("looks for bash on PATH only for a bash line on a host of another system than Windows", async () => {
    const looked: string[] = [];
    const onPath = (name: string) => {
      looked.push(name);
      return undefined;
    };
    // Windows with Git Bash, the box, a PowerShell skill on Windows, and a skill with no command line: never looked.
    await expand(setup("!`first`", { more: { platform: "win32", gitBash: () => "C:/Git/bin/bash.exe", onPath } }).e);
    await expand(setup("!`first`", { more: { where: "box", onPath } }).e);
    await expand(setup("!`first`", { more: { platform: "win32", onPath }, skill: { shell: "powershell" } }).e);
    await expand(setup("Plain", { more: { onPath } }).e);
    expect(looked).toEqual([]);
    // Linux with bash found: looked for once, and the skill runs.
    const bash = (name: string) => {
      looked.push(name);
      return "/usr/bin/bash";
    };
    const found = setup("!`first`", { more: { onPath: bash } });
    expect(await expand(found.e)).toEqual({ text: "out of first", notes: [] });
    expect(looked).toEqual(["bash"]);
  });

  it("runs bash in the box and on Windows with Git Bash, and PowerShell on Windows when the skill asks for " +
    "it", async () => {
    const box = setup("!`first`", { more: { where: "box", platform: "win32", gitBash: () => null } });
    await expand(box.e);
    const windows = setup("!`first`", { more: { platform: "win32", gitBash: () => "C:/Git/bin/bash.exe" } });
    await expand(windows.e);
    const ps = setup("!`first`", { more: { platform: "win32" }, skill: { shell: "powershell" } });
    await expand(ps.e);
    expect([...box.shells, ...windows.shells, ...ps.shells]).toEqual(["bash", "bash", "powershell"]);
  });

  it("reads a bash line on Windows as bash for the dangerous-command check", async () => {
    const s = setup("!`eval 'git push --force'`", {
      more: { platform: "win32", gitBash: () => "C:/Git/bin/bash.exe" },
    });
    await expand(s.e);
    expect(s.warnings.map((w) => w.length)).toEqual([1]);
    // The same line in PowerShell, as the gate reads the host's commands, has none.
    const ps = setup("!`eval 'git push --force'`", { more: { platform: "win32" }, skill: { shell: "powershell" } });
    await expand(ps.e);
    expect(ps.warnings).toEqual([[]]);
  });

  it("asks about a command though the gate handed in carries a hook's allow or a decider's allow for the skill " +
    "call", async () => {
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
      { tool_name: "Bash", tool_input: { command: "first" }, tool_use_id: "string", command_name: "demo",
        command_source: "userSettings", invoked_by: "claude" },
      { tool_name: "Bash", tool_input: { command: "second" }, tool_use_id: "string", command_name: "demo",
        command_source: "userSettings", invoked_by: "claude" },
      { tool_name: "PowerShell", tool_input: { command: "first" }, tool_use_id: "string", command_name: "demo",
        command_source: "builtin", invoked_by: "user" },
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

  // Codex's final review: a stop that comes while the hooks run starts no command, as the shell tool checks for a
  // stop just before it starts its command (tools/commands.ts).
  it("starts no command after a stop during the hooks", async () => {
    const abort = new AbortController();
    const s = setup("!`first`\n!`second`");
    const hooks = { fire: async () => (abort.abort(), combine(SKILL, [])) } as unknown as Hooks;
    await expect(expand({ ...s.e, hooks, signal: abort.signal })).rejects.toThrow("Cancelled");
    expect(s.log.filter((l) => l.startsWith("run "))).toEqual([]);
  });

  // Codex's fourth final review, the user's choice: a stop while a command's question is open closes the question
  // with a no, as the window does; that is the user's stop, Cancelled, not the permission check's refusal.
  it("takes a stop while a command is asked about as a stop, not a refusal", async () => {
    const abort = new AbortController();
    const s = setup("!`first`");
    const gate = new PermissionGate("ask", async () => (abort.abort(), false));
    await expect(expand({ ...s.e, gate, signal: abort.signal })).rejects.toThrow("Cancelled");
    expect(s.log.filter((l) => l.startsWith("run "))).toEqual([]);
  });

  // Codex's final review: the executor keeps the first MAX_TOOL_OUTPUT characters of a stream with its own note of
  // how many it dropped (exec/local.ts, collect; the box's the same); the skill's one note carries that number on.
  it("says how many characters the executor dropped, and those it cuts itself, in one note", async () => {
    const head = "x".repeat(MAX_TOOL_OUTPUT);
    const result = (stdout: string, stderr = ""): ExecResult => ({ code: 0, signal: null, stdout, stderr });
    const bash = setup("!`flood`", { results: { flood: result(`${head}\n[cut: 12345 more characters]`) } });
    expect(await expand(bash.e)).toEqual({ text: `${head}\n[cut: 12345 more characters]`, notes: [] });
    const ps = setup("!`flood`", {
      results: { flood: result(`${head}\n[cut: 100 more characters]`, `${head}\n[cut: 5 more characters]`) },
      skill: { shell: "powershell" },
      more: { platform: "win32" },
    });
    // Cut after its own output: the line break before the error output and all of that output, and both notes' counts.
    expect(await expand(ps.e)).toEqual({
      text: `${head}\n[cut: ${1 + MAX_TOOL_OUTPUT + 100 + 5} more characters]`, notes: [],
    });
    // Output that only ends like a note, not after the most kept, is output.
    const plain = setup("!`says`", { results: { says: result("done\n[cut: 7 more characters]") } });
    expect(await expand(plain.e)).toEqual({ text: "done\n[cut: 7 more characters]", notes: [] });
  });
});

// Release 11 plan, step 15 (Q10 (i)(a)): each command the skill starts is said through the caller's started, so the
// lead's turn counts as one that may have changed files; one blocked, refused or never reached starts nothing and says
// nothing.
describe("expand's word that a command was started", () => {
  it("is given once for each command started, as it starts", async () => {
    const heard: string[] = [];
    const s = setup("A: !`first`\nB: !`second`", { more: { started: () => void heard.push("started") } });
    const start = s.e.executor.start;
    s.e.executor = { ...s.e.executor, start: (...a) => (heard.push("start"), start(...a)) };
    await expand(s.e);
    expect(heard).toEqual(["start", "started", "start", "started"]);
  });

  it("is not given for a command a hook blocked, nor when the skill was refused before running any", async () => {
    let heard = 0;
    const started = () => void heard++;
    const blocked = setup("A: !`first`\nB: !`second`", { hooks: { first: { block: "nope" } }, more: { started } });
    await expand(blocked.e);
    expect(heard).toBe(1);
    const no = setup("A: !`first`\nB: !`second`", { answers: [true, false], more: { started } });
    expect(await expand(no.e)).toHaveProperty("declined", true);
    const stop = setup("A: !`first`", { hooks: { first: { stop: "enough" } }, more: { started } });
    expect(await expand(stop.e)).toHaveProperty("declined", true);
    expect(heard).toBe(1);
  });
});

// Release 12a plan, step 18: the budget controller is asked immediately before each of a skill's commands starts; a
// refusal is thrown as it comes, for the caller to take as the budget's (W28, or the limit ending), and nothing more
// starts. The cost limit is a fixture (A17).
describe("expand and the budget (release 12a plan, step 18)", () => {
  it("asks the controller just before each command starts, and once money is out throws its refusal, starting no more", async () => {
    const budget = new Budget({ limits: { cost: 100 } });
    const s = setup("A: !`first`\nB: !`second`", { more: { budget } });
    const start = s.e.executor.start;
    s.e.executor = { ...s.e.executor, start: (...a) => (budget.settle({ units: 100 }), start(...a)) };
    const got = await expand(s.e).catch((err: unknown) => err);
    expect([got instanceof BudgetRefusal, got]).toEqual([true, expect.objectContaining({ reason: "cost", refused: "command" })]);
    expect(s.log).toEqual(["ask run for /demo: first", "ask run for /demo: second", "hook first", "hook second", "run first"]);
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
    const deny = JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "not rm",
      },
    });
    const bus = new Bus();
    const errors = collectErrors(bus);
    const where: Where = {
      sessionId: () => "session-1", transcript: () => undefined, root, mode: () => "ask", effort: () => undefined,
      lead: () => "fake:lead",
    };
    const real = new Hooks(
      { hooks: [hook("deny", { names: ["Bash"] }, [deny, "", 0])], off: false, leftOut: [] }, where, bus);
    const s = setup("!`first`", { more: { hooks: real } });
    expect(await expand(s.e)).toEqual({
      text: "[not run: blocked by hook: not rm]", notes: ["Not run in /demo: first (blocked by hook: not rm)"],
    });
    const sent = readFileSync(out("deny"), "utf8").trim();
    expect(JSON.parse(sent)).toMatchObject({
      hook_event_name: SKILL, tool_name: "Bash", tool_input: { command: "first" }, command_name: "demo",
    });
    // An async hook alone: the command runs, and its try to block is said.
    const late = new Hooks(
      { hooks: [hook("late", { all: true }, ["", "no", 2], true)], off: false, leftOut: [] }, where, bus);
    const t = setup("!`first`", { more: { hooks: late } });
    expect(await expand(t.e)).toEqual({ text: "out of first", notes: [] });
    while (!errors.some((e) => e.message.includes("asked to block"))) await new Promise((r) => setTimeout(r, 20));
    expect(errors.map((e) => e.message)).toContain(
      `${SKILL} hook failed: ${[process.execPath, script, out("late"), "", "no", "2"].join(" ")} asked to block, ` +
        `but an "async" hook cannot block`);
  });
});

// The real local executor (plan Q30): a command reaching its limit is stopped with all it started.
describe("expand with the local executor", () => {
  it.skipIf(process.platform === "win32" && !gitBash())("gives a bash command's output and error output " +
    "in the order written", async () => {
    const root = tempDir("tachi-skill-order-");
    const s = setup("!`echo one; echo two >&2; echo three`", {
      more: { executor: new LocalExecutor(), cwd: root, platform: process.platform, gitBash },
    });
    expect(await expand(s.e)).toEqual({ text: "one\ntwo\nthree", notes: [] });
  }, 15_000);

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
    expect(got).toEqual({
      refused: expect.stringMatching(/^Shell command reached its 5s time limit and was stopped, for pattern /),
    });
    expect(ids).toHaveLength(2);
    for (let i = 0; i < 40 && ids.some(alive); i++) await new Promise((r) => setTimeout(r, 50));
    expect(ids.map(alive)).toEqual([false, false]);
  }, 30_000);
});
