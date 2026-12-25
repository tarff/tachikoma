import { randomUUID } from "node:crypto";
import type { Budget } from "../core/budget.js";
import { Declined, type PermissionGate, visible } from "../core/permissions.js";
import { gitBash, onPath } from "../exec/env.js";
import { type ExecResult, type Executor, MAX_TOOL_OUTPUT, type Running } from "../exec/executor.js";
import type { Hooks } from "../hooks/hooks.js";
import type { Shell } from "../safety/split.js";
import { addArguments, fill } from "./fill.js";
import type { Skill } from "./load.js";

// A skill's `` !`command` `` lines and ```! blocks (release 10 plan, step 10; the design's "What a skill can do"; the
// before-build checks, section D, items 16 and 18, and the user's answers 1 and 4).
// They are found in the skill's own text
// before anything is filled in,
// so text that came in through an argument or a command's output is never read for commands
// (A14). Every command is put to the normal shell ask first, then every allowed one to the PreSkillShellCommand hooks,
// and only when nothing has stopped the skill do they run, in order (Q19 (a)).

// What a caller hands in. `gate`: the session's own, or the one handed to the skill's call; each command is asked about
// through a fresh copy of it, with no hook's allow or call's decider (PermissionGate.fresh).
// `executor` and `cwd`: where
// the shell tool runs, `where` saying whether that is the box. `timeout`: the shell tool's DEFAULT_TIMEOUT
// (tools/commands.ts). `platform`, `gitBash` and `onPath` (the executor's own look for bash on another system's host)
// are the host's unless a test gives others. `started`: told as each command starts, as files may have changed (release
// 11 plan, step 15; Q10 (i)(a)); cli.tsx's context gives it, for a skill the model calls and one the user types alike.
// `budget`: the launch's controller, asked immediately before each command starts (release 12a plan, step 18).
export interface Expanding {
  skill: Pick<Skill, "name" | "arguments" | "shell" | "body" | "source" | "folder">;
  args: string;
  invokedBy: "user" | "claude";
  sessionId: string;
  projectDir: string;
  effort: string;
  gate: PermissionGate;
  hooks?: Pick<Hooks, "fire">;
  executor: Executor;
  cwd: string;
  where: "host" | "box";
  timeout: number;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
  gitBash?: () => string | null;
  onPath?: (name: string) => string | undefined;
  started?: () => void;
  budget?: Pick<Budget, "admit">;
}

// The skill's text with each command's output in its place, and a `Not run in /<name>` line for each command a hook
// blocked; or the one line that says why the skill did not run, with the lines gathered before it stopped, and
// `declined` when it was refused (the user's no, the gate's or a hook's stop) rather than failed (step 12's review).
export type Expanded = { text: string; notes: string[] } | { refused: string; notes?: string[]; declined?: true };

type Piece = { text: string } | { command: string };

// `!` at the start of a line or after whitespace, then a command in single backticks on that line (item 16).
const INLINE = /(?<=^|\s)!`([^`\r\n]+)`/my;
// A line that is ```!, the command's lines, and a line that is ```: one command (the user's answer 16). A ```! line
// with no such line after it opens an ordinary fence; one with such a line right after it is an empty block, text, as
// an empty !`` is (Codex's third final review, the user's choice).
const BANG_OPEN = /^```![^\S\r\n]*$/;
const BANG_CLOSE = /^```[^\S\r\n]*$/;
// An ordinary fenced code block's opening line: three or more backticks with no backtick after them on the line, or
// three or more tildes, as CommonMark has it, but indented any amount, as in a list item, so an example there never
// runs (Codex's third final review, the user's choice), and after one or more > of a quote, nested too (Codex's fourth
// final review, the user's choice). It ends at a line of at least as many of the same character after as many > as
// its opener had, none for an unquoted fence (the user's choice at the final re-check of round 5), with only blanks
// after, or, never closed, at the end of the text, past the end of any quote.
const QUOTED = "[ \\t]*(?:>[ \\t]*)*";
const FENCE_OPEN = new RegExp(`^(${QUOTED})(?:(\`{3,})[^\`]*|(~{3,}).*)$`);
// A blank line, which ends a paragraph and so any code span in it.
const BLANK = /\n[^\S\n]*\n/g;

// Where the code span opened by a run of `n` backticks ending at `from` closes, as CommonMark has it: just after the
// next run of exactly `n` backticks in the same paragraph; undefined when there is none, the run then plain text.
function spanEnd(text: string, from: number, n: number): number | undefined {
  BLANK.lastIndex = from;
  const limit = BLANK.exec(text)?.index ?? text.length;
  const runs = /`+/g;
  runs.lastIndex = from;
  for (let m = runs.exec(text); m && m.index < limit; m = runs.exec(text)) if (m[0].length === n) return m.index + n;
  return undefined;
}

// The skill's text cut into plain text and commands, in order. Ordinary fenced code blocks and code spans are text,
// so an example in them is never run (Codex's second final review, the user's choice); a bare `` !`command` `` is
// `!` and a code span of one backtick, which runs.
function pieces(source: string): Piece[] {
  const out: Piece[] = [];
  const text = (t: string) => {
    const last = out.at(-1);
    if (last && "text" in last) last.text += t;
    else if (t) out.push({ text: t });
  };
  // A stretch of text outside fences: each backtick run, left to right, is a marker's, a code span's start, or text.
  // A backtick after an odd number of backslashes is an escaped one, which opens nothing.
  const prose = (t: string) => {
    let at = 0;
    let i = 0;
    for (let tick = t.indexOf("`", i); tick !== -1; tick = t.indexOf("`", i)) {
      let end = tick;
      while (t[end] === "`") end++;
      let slashes = 0;
      while (t[tick - 1 - slashes] === "\\") slashes++;
      const start = slashes % 2 === 1 ? tick + 1 : tick;
      if (start === tick && end - tick === 1 && t[tick - 1] === "!") {
        INLINE.lastIndex = tick - 1;
        const m = INLINE.exec(t);
        if (m) {
          text(t.slice(at, tick - 1));
          out.push({ command: m[1]! });
          at = i = tick - 1 + m[0].length;
          continue;
        }
      }
      i = end > start ? (spanEnd(t, end, end - start) ?? end) : end;
    }
    text(t.slice(at));
  };
  const lines = source.split(/(?<=\n)/);
  const bare = (line: string) => line.replace(/\r?\n$/, "");
  let stretch = "";
  for (let i = 0; i < lines.length; ) {
    const line = bare(lines[i]!);
    const close = BANG_OPEN.test(line) ? lines.findIndex((l, j) => j > i && BANG_CLOSE.test(bare(l))) : -1;
    if (close === i + 1) {
      prose(stretch);
      stretch = "";
      text(lines[i]! + lines[close]!);
      i = close + 1;
      continue;
    }
    if (close !== -1) {
      prose(stretch);
      out.push({ command: lines.slice(i + 1, close).join("").replace(/\r?\n$/, "").replace(/\r\n/g, "\n") });
      // The closing line's line break stays text, after the command's output.
      stretch = lines[close]!.slice(bare(lines[close]!).length);
      i = close + 1;
      continue;
    }
    const fence = FENCE_OPEN.exec(line);
    if (fence) {
      const mark = fence[2] ?? fence[3]!;
      const depth = fence[1]!.split(">").length - 1;
      const closing = new RegExp(`^[ \\t]*(?:>[ \\t]*){${depth}}${mark[0]}{${mark.length},}[ \\t]*$`);
      const end = lines.findIndex((l, j) => j > i && closing.test(bare(l)));
      const last = end === -1 ? lines.length - 1 : end;
      prose(stretch);
      stretch = "";
      text(lines.slice(i, last + 1).join(""));
      i = last + 1;
      continue;
    }
    stretch += lines[i];
    i++;
  }
  prose(stretch);
  return out;
}

// Claude Code's lines (item 18; the user's answers 1 and 18), each naming the command as it would have run.
const pattern = (command: string) => `for pattern "${visible(command)}"`;
const declined = (command: string) => `Shell command permission check failed ${pattern(command)}`;
// With the command's output under it, as Claude Code's message includes it (the skills page, "When an injected command
// fails"), each of its lines escaped as the window shows prose; the line alone when there is none.
const failed = (command: string, output: string) =>
  `Shell command failed ${pattern(command)}${output
    ? `:\n${output.split(/\r?\n/).map((l) => visible(l, { tabs: true })).join("\n")}`
    : ""}`;
const stopped = (reason: string) =>
  (reason ? `Operation stopped by hook: ${visible(reason)}` : "Operation stopped by hook");
// A refusal with no reason, a bare deny or updatedInput, is worded without one.
const marker = (reason: string) => (reason ? `[not run: blocked by hook: ${reason}]` : "[not run: blocked by hook]");
const notRun = (name: string, command: string, reason: string) =>
  `Not run in /${visible(name)}: ${visible(command)} (blocked by hook${reason ? `: ${visible(reason)}` : ""})`;
// A command that ran after its hook failed or ran out of time (the hooks page, PreSkillShellCommand);
// the failure itself
// is said in red by Hooks.fire.
const ranAnyway = (name: string, command: string) =>
  `Ran anyway in /${visible(name)}: ${visible(command)} (hook failed)`;
// Exit code 1 is a result, not a failure, from these
// (Claude Code's tools reference, "Output limits"; for PowerShell, its
// "Exit code 1 from searches and git diff in PowerShell"); 2 or more still fails. The program is the command's first
// word, and git's the word after it, as written; PowerShell ignores letter case in them. Only for one simple command,
// as the exit code is the whole line's (the user's choice in step 10's second review): a line with `;`, `&`, `|`, a
// backtick, `$(`, `<(`, `>(` or a line break anywhere, even in quotes, is not one.
const BENIGN: Record<Shell, readonly string[]> = {
  bash: ["grep", "rg", "egrep", "fgrep", "find", "diff", "test", "[", "git diff", "git grep"],
  powershell: ["grep", "rg", "egrep", "fgrep", "findstr", "git grep", "git diff"],
};
const NOT_SIMPLE = /[;&|`\r\n]|\$\(|<\(|>\(/;
function benign(command: string, shell: Shell): boolean {
  if (NOT_SIMPLE.test(command.trim())) return false;
  const words = command.trim().split(/\s+/).map((w) => (shell === "powershell" ? w.toLowerCase() : w));
  return BENIGN[shell].includes(words[0] === "git" ? `git ${words[1] ?? ""}` : (words[0] ?? ""));
}
// The limit in whole seconds, as the shell tool says it.
// On Windows a program the command started that outlived its shell
// is not found by the stop (Q30 (a)).
const timedOut = (command: string, ms: number, windows: boolean) =>
  `Shell command reached its ${Math.ceil(ms / 1000)}s time limit and was stopped, ${pattern(command)}` +
  (windows ? ". A program it started may still be running." : "");

// The shell the skill's commands run in (Q2 (b)), or the line saying it cannot be given;
// never the user's machine for the
// box's.
function shellOf(e: Expanding): Shell | { refused: string } {
  const name = visible(e.skill.name);
  const asked = e.skill.shell ?? "bash";
  const platform = e.platform ?? process.platform;
  if (asked !== "bash" && asked !== "powershell") {
    return {
      refused: `Skill ${name} has \`shell: ${visible(asked)}\` in frontmatter, ` +
        `but a skill's commands run only in bash or powershell`,
    };
  }
  if (asked === "powershell") {
    const why = e.where === "box"
      ? "the sandbox has bash only"
      : platform !== "win32" ? "it runs only on Windows" : undefined;
    return why
      ? { refused: `Skill ${name} requires PowerShell (\`shell: powershell\` in frontmatter), but ${why}` }
      : "powershell";
  }
  // Bash on the host, looked for before anything is asked or run: Git Bash on Windows, bash on PATH elsewhere, as the
  // executor finds them (exec/local.ts); the line says whether the skill wrote `shell: bash` (step 35, the user's
  // wording).
  if (e.where === "host") {
    const windows = platform === "win32";
    if (!(windows ? (e.gitBash ?? gitBash)() : (e.onPath ?? onPath)("bash"))) {
      const needs = e.skill.shell === undefined
        ? "runs its commands in bash"
        : "requires bash (`shell: bash` in frontmatter)";
      const missing = windows ? "Git Bash was not found" : "bash was not found on PATH";
      return { refused: `Skill ${name} ${needs}, but ${missing}` };
    }
  }
  return "bash";
}

// A stream as the executor gave it: the most it keeps, MAX_TOOL_OUTPUT characters, can end with its note of how many it
// dropped (exec/local.ts, collect, which the box's commands use too); that note is taken off and its number kept.
function uncut(stream: string): { text: string; dropped: number } {
  const note = /\n\[cut: (\d+) more characters\]$/.exec(stream);
  return note && note.index === MAX_TOOL_OUTPUT
    ? { text: stream.slice(0, note.index), dropped: Number(note[1]) }
    : { text: stream, dropped: 0 };
}

// The command's stdout, then its error output, without the line breaks at the end, cut as tool output is, its one note
// counting what the executor dropped too (Codex's final review). A bash line's error output is already in its stdout,
// where the command wrote it (run below).
function outputOf(r: ExecResult): string {
  const out = uncut(r.stdout);
  const err = uncut(r.stderr);
  const joined = err.text
    ? `${out.text}${out.text && !out.text.endsWith("\n") ? "\n" : ""}${err.text}`
    : out.text;
  const text = joined.replace(/(\r?\n)+$/, "");
  const dropped = Math.max(0, text.length - MAX_TOOL_OUTPUT) + out.dropped + err.dropped;
  return dropped ? `${text.slice(0, MAX_TOOL_OUTPUT)}\n[cut: ${dropped} more characters]` : text;
}

// The first of the command's end, the limit and a stop. The timer and the listener go on every way out.
function firstOf(
  run: Running,
  ms: number,
  signal: AbortSignal | undefined,
): Promise<{ end: ExecResult } | "timeout" | "cancelled"> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort = () => {};
  return new Promise<{ end: ExecResult } | "timeout" | "cancelled">((resolve, reject) => {
    run.done.then((end) => resolve({ end }), reject);
    onAbort = () => resolve("cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) resolve("cancelled");
    timer = setTimeout(() => resolve("timeout"), ms);
  }).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  });
}

// Whether a skill has commands, as the filling below reads them (release 13a plan-stage2c, piece 5b-i).
export const hasCommands = (skill: Pick<Skill, "body">) => pieces(skill.body).some((p) => "command" in p);

// Fills the skill's text and runs its commands.
// A stop throws Cancelled, as the shell tool's does; a gate's own failure,
// and an executor's (a broken box), are thrown as they come.
export async function expand(e: Expanding): Promise<Expanded> {
  const { skill } = e;
  const values = {
    args: e.args, names: skill.arguments, skillDir: skill.folder, sessionId: e.sessionId, projectDir: e.projectDir,
    effort: e.effort,
  };
  let used = false;
  const filled: Piece[] = pieces(skill.body).map((p) => {
    const f = fill("text" in p ? p.text : p.command, values);
    used ||= f.used;
    return "text" in p ? { text: f.text } : { command: f.text };
  });
  const commands = filled.filter((p): p is { command: string } => "command" in p);
  const outputs = new Map<Piece, string>();
  const notes: string[] = [];
  const kept = () => (notes.length ? { notes } : {}); // the lines so far, for a skill that stops
  if (commands.length) {
    const shell = shellOf(e);
    if (typeof shell !== "string") return shell;
    for (const { command } of commands) {
      // As the shell tool asks (tools/commands.ts), naming the skill;
      // the dangerous-command check reads the line in its shell.
      const action = {
        kind: "shell" as const, outside: false, summary: `run for /${skill.name}: ${command}`, command, shell,
      };
      try {
        await e.gate.fresh().require(action, e.signal);
      } catch (err) {
        // A stop while it is asked about closes the question with a no: that is the user's stop, not a refusal
        // (Codex's fourth final review, the user's choice).
        if (e.signal?.aborted) throw new Error("Cancelled");
        if (err instanceof Declined) return { refused: declined(command), declined: true };
        throw err;
      }
    }
    const blocked = new Map<Piece, string>();
    const hookFailed = new Set<Piece>();
    const tool = shell === "bash" ? "Bash" : "PowerShell";
    for (const c of commands) {
      if (!e.hooks) break;
      const fields = {
        tool_name: tool,
        tool_input: { command: c.command },
        // Names no call in the transcript (the checks, PreSkillShellCommand's input).
        tool_use_id: `skill-${randomUUID()}`,
        command_name: skill.name,
        command_source: skill.source,
        invoked_by: e.invokedBy,
      };
      const a = await e.hooks.fire(
        "PreSkillShellCommand", fields, { match: tool, ...(e.signal ? { signal: e.signal } : {}) });
      if (a.stop !== undefined) return { refused: stopped(a.stop), declined: true };
      if (a.block !== undefined) blocked.set(c, a.block);
      else if (a.failures.length) hookFailed.add(c);
    }
    const windows = e.where === "host" && (e.platform ?? process.platform) === "win32";
    for (const c of commands) {
      const reason = blocked.get(c);
      if (reason !== undefined) {
        outputs.set(c, marker(reason));
        notes.push(notRun(skill.name, c.command, reason));
        continue;
      }
      // Not moved to the background as the shell tool moves one: at the limit it is stopped and the skill does not run
      // (the user's answer 4). With bash, its error output goes into its output as it is written, as Claude Code merges
      // them (the skills page, "stderr"): one line put before the command, the same on the host and in the box's bash.
      // PowerShell's are kept apart, its error output after its output (outputOf).
      // A stop during the asks or hooks, or the command before, starts nothing, as the shell tool checks just before it
      // starts its command (tools/commands.ts; Codex's final review).
      if (e.signal?.aborted) throw new Error("Cancelled");
      // The budget controller, last, so nothing starts once a limit refuses; its refusal is thrown as it comes, for the
      // caller to take as the budget's (release 12a plan, steps 15 and 18).
      e.budget?.admit("command");
      const run = e.executor.start(shell === "bash" ? `exec 2>&1\n${c.command}` : c.command, e.cwd, shell);
      e.started?.();
      const way = await firstOf(run, e.timeout, e.signal);
      if (way === "cancelled" || way === "timeout") {
        run.stop();
        await run.done;
        if (way === "cancelled") throw new Error("Cancelled");
        return { refused: timedOut(c.command, e.timeout, windows), ...kept() };
      }
      const { code } = way.end;
      if (code !== 0 && !(code === 1 && benign(c.command, shell))) {
        return { refused: failed(c.command, outputOf(way.end)), ...kept() };
      }
      outputs.set(c, outputOf(way.end));
      if (hookFailed.has(c)) notes.push(ranAnyway(skill.name, c.command));
    }
  }
  const text = filled.map((p) => ("text" in p ? p.text : outputs.get(p)!)).join("");
  return { text: used ? text : addArguments(text, e.args), notes };
}
