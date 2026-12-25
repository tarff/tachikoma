import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { Bus } from "../../src/core/bus.js";
import { PermissionGate } from "../../src/core/permissions.js";
import { Tasks } from "../../src/core/tasks.js";
import { SUBAGENT_TYPES } from "../../src/core/writerText.js";
import {
  errorOf, fromClaude, outputFrom, pathsFor, responseOf, tachikomaName, toClaude,
} from "../../src/hooks/tools.js";
import { shellTools } from "../../src/tools/commands.js";
import { delegateTool } from "../../src/tools/delegate.js";
import { writeFileTool } from "../../src/tools/files.js";
import { SUBAGENT_TOOLS } from "../../src/tools/index.js";
import { FakeProvider, reply, standInRun, tempContext } from "../helpers.js";

// No hook runs here, and no path is opened but the test's own folder (release 8b plan, "Rules for every task").
const HOST = pathsFor("/proj", null, "linux");
const WINDOWS = pathsFor("C:\\proj", null, "win32");
const LIVE = pathsFor("C:\\proj", { mode: "live" }, "win32");
const COPY = pathsFor("C:\\proj", { mode: "copy" }, "win32");

// Each tool's input in the form the tool takes, with its path whole, and what hooks are sent for it (design, "Tool hooks").
const CASES: [string, Record<string, unknown>, string, Record<string, unknown>][] = [
  ["shell", { command: "npm test" }, "Bash", { command: "npm test" }],
  ["read_file", { path: "/proj/a.ts", offset: 3, limit: 10 }, "Read", { file_path: "/proj/a.ts", offset: 3, limit: 10 }],
  ["write_file", { path: "/proj/a.ts", content: "x\n" }, "Write", { file_path: "/proj/a.ts", content: "x\n" }],
  ["edit_file", { path: "/proj/a.ts", old_text: "a", new_text: "b" }, "Edit", { file_path: "/proj/a.ts", old_string: "a", new_string: "b" }],
  ["find_files", { pattern: "src/**/*.ts" }, "Glob", { pattern: "src/**/*.ts" }],
  ["search_files", { pattern: "max", path: "/proj/src", glob: "*.ts" }, "Grep", { pattern: "max", path: "/proj/src", glob: "*.ts" }],
  ["delegate", { description: "find x", task: "Find where x is set.", background: true }, "Agent", {
    description: "find x", prompt: "Find where x is set.", run_in_background: true, subagent_type: "Explore" }],
  // Release 12b plan, step 23: a writer's call as Claude Code's writing agent.
  ["delegate", { description: "fix x", task: "Fix x.", write: true }, "Agent", {
    description: "fix x", prompt: "Fix x.", subagent_type: "general-purpose" }],
  ["todo", { items: [{ text: "one", status: "done" }, { text: "two", status: "in_progress" }] }, "TodoWrite", {
    todos: [{ content: "one", status: "completed" }, { content: "two", status: "in_progress" }] }],
  // Release 8c plan, choice 44.
  ["tool_search", { query: "select:mcp__a__b", max_results: 2 }, "ToolSearch", { query: "select:mcp__a__b", max_results: 2 }],
  // Background commands plan, choice 16.
  ["shell", { command: "npm run dev", background: true, timeout: 5000 }, "Bash", { command: "npm run dev", run_in_background: true, timeout: 5000 }],
  ["stop_task", { id: "t4" }, "TaskStop", { task_id: "t4" }],
  ["shell_output", { id: "t4" }, "shell_output", { id: "t4" }],
  // 8d plan, step 23: the memory tools, by their own names, as shell_output.
  ["memory_search", { query: "lock file", scope: "all" }, "memory_search", { query: "lock file", scope: "all" }],
  ["memory_save", { text: "a note" }, "memory_save", { text: "a note" }],
  ["record_lesson", { lesson: "a lesson" }, "record_lesson", { lesson: "a lesson" }],
  // Release 10 plan, step 9: Claude Code's Skill tool, its input `skill` and `args`.
  ["skill", { skill: "deploy", args: "staging v2" }, "Skill", { skill: "deploy", args: "staging v2" }],
  // Release 13a plan-stage2c, piece 15a-1: a round's skill's own files, by its own name, as shell_output.
  ["skill_file", { file: "docs/steps.md" }, "skill_file", { file: "docs/steps.md" }],
];

describe("toClaude and fromClaude: every tool both ways", () => {
  it.each(CASES)("%s is sent as %s, and its input comes back as it was", (name, input, claude, sent) => {
    const call = toClaude({ name, input }, HOST);
    expect(call).toEqual({ tool_name: claude, tool_input: sent });
    expect(fromClaude(name, call.tool_input, HOST)).toEqual({ input });
  });

  // Release 10 plan, steps 9 and 11: `skill` is required and `args` is not; the skill tool's Claude Code name finds it.
  it("takes Skill's skill as required and its args as optional, and turns the name Skill into skill", () => {
    expect(toClaude({ name: "skill", input: { skill: "deploy" } }, HOST))
      .toEqual({ tool_name: "Skill", tool_input: { skill: "deploy" } });
    expect(fromClaude("skill", { skill: "deploy" }, HOST)).toEqual({ input: { skill: "deploy" } });
    expect(fromClaude("skill", { args: "staging" }, HOST)).toEqual({ problem: '"updatedInput" has no "skill"' });
    expect(fromClaude("skill", { skill: "deploy", args: 2 }, HOST))
      .toEqual({ problem: '"args" must be text in quotes' });
    expect(tachikomaName("Skill")).toBe("skill");
  });

  // Release 13a plan-stage2c, piece 15a-1: `file` is a path in the skill's folder, not the project's, so it goes as given.
  it("sends skill_file's file as given and takes a rewrite of it, with file required and text", () => {
    for (const paths of [HOST, WINDOWS, LIVE, COPY]) {
      expect(toClaude({ name: "skill_file", input: { file: "docs/../ref.md", skill: "other" } }, paths)).toEqual({ tool_name: "skill_file", tool_input: { file: "docs/../ref.md" } });
      expect(fromClaude("skill_file", { file: "../other/SKILL.md" }, paths)).toEqual({ input: { file: "../other/SKILL.md" } });
    }
    expect(fromClaude("skill_file", {}, HOST)).toEqual({ problem: '"updatedInput" has no "file"' });
    expect(fromClaude("skill_file", { file: 3 }, HOST)).toEqual({ problem: '"file" must be text in quotes' });
    expect(fromClaude("skill_file", { file: "a.md", skill: "other" }, HOST)).toEqual({ problem: '"skill" is not a field Tachikoma can take' });
  });

  it("leaves out the optional fields the model left out", () => {
    expect(toClaude({ name: "read_file", input: { path: "/proj/a.ts" } }, HOST).tool_input).toEqual({ file_path: "/proj/a.ts" });
    expect(toClaude({ name: "search_files", input: { pattern: "x" } }, HOST).tool_input).toEqual({ pattern: "x" });
    expect(toClaude({ name: "delegate", input: { description: "d", task: "t" } }, HOST).tool_input).toEqual({
      description: "d", prompt: "t", subagent_type: "Explore" });
    expect(fromClaude("read_file", { file_path: "/proj/a.ts" }, HOST)).toEqual({ input: { path: "/proj/a.ts" } });
  });

  // Claude Code's file_path is always whole (its hooks reference); the model's may be relative to the project.
  it("makes a path whole against the project's root", () => {
    expect(toClaude({ name: "read_file", input: { path: "src/a.ts" } }, HOST).tool_input).toEqual({ file_path: "/proj/src/a.ts" });
    expect(toClaude({ name: "search_files", input: { pattern: "x", path: "." } }, HOST).tool_input).toEqual({ pattern: "x", path: "/proj" });
  });

  // Release 8c plan, choices 18 and 19: an MCP call under its own name, its arguments as they came, and a rewrite that is
  // an object taken as its new arguments.
  it("sends an MCP call by its own name with its arguments, and takes back a rewrite that is an object", () => {
    const call = toClaude({ name: "mcp__s__echo", input: { text: "hi", n: [1] } }, HOST);
    expect(call).toEqual({ tool_name: "mcp__s__echo", tool_input: { text: "hi", n: [1] } });
    expect(fromClaude("mcp__s__echo", { text: "new", extra: null }, HOST)).toEqual({ input: { text: "new", extra: null } });
    expect(fromClaude("mcp__s__echo", ["x"], HOST)).toEqual({ problem: '"updatedInput" must be an object' });
  });

  it("sends a tool it does not know by its own name, with its input", () => {
    expect(toClaude({ name: "other", input: { a: 1 } }, HOST)).toEqual({ tool_name: "other", tool_input: { a: 1 } });
    expect(toClaude({ name: "other", input: "text" }, HOST)).toEqual({ tool_name: "other", tool_input: {} });
  });

  // Task 5's code review: a plain lookup finds the names every object has.
  it("takes the names every object has as unknown", () => {
    expect(toClaude({ name: "constructor", input: { a: 1 } }, HOST)).toEqual({ tool_name: "constructor", tool_input: { a: 1 } });
    expect(fromClaude("constructor", {}, HOST)).toEqual({ problem: "Tachikoma takes rewrites only for its own tools" });
    expect(fromClaude("shell", { command: "ls", constructor: "x" }, HOST)).toEqual({ problem: '"constructor" is not a field Tachikoma can take' });
    // As a hook's JSON is read, so "__proto__" is a field of its own.
    expect(fromClaude("shell", JSON.parse('{"command": "ls", "__proto__": 1}'), HOST)).toEqual({ problem: '"__proto__" is not a field Tachikoma can take' });
    expect(fromClaude("todo", { todos: [{ content: "a", status: "toString" }] }, HOST)).toEqual({
      problem: 'each "status" in "todos" must be "pending", "in_progress" or "completed"' });
    expect(toClaude({ name: "todo", input: { items: [{ text: "a", status: "toString" }] } }, HOST).tool_input).toEqual({
      todos: [{ content: "a", status: "toString" }] });
  });

  // The session fires PreToolUse before the tool's own check, so the model's input may be any shape.
  it("sends an input of the wrong shape as it came, field by field", () => {
    expect(toClaude({ name: "read_file", input: { path: 7, extra: true } }, HOST).tool_input).toEqual({ file_path: 7 });
    expect(toClaude({ name: "todo", input: { items: "none" } }, HOST).tool_input).toEqual({ todos: "none" });
    expect(toClaude({ name: "shell", input: null }, HOST).tool_input).toEqual({});
  });
});

describe("pathsFor: the paths hooks see", () => {
  it("on Windows, sends the host's paths with backslashes, as Claude Code does", () => {
    expect(toClaude({ name: "read_file", input: { path: "src/a.ts" } }, WINDOWS).tool_input).toEqual({ file_path: "C:\\proj\\src\\a.ts" });
    expect(fromClaude("write_file", { file_path: "C:\\proj\\src\\b.ts", content: "" }, WINDOWS)).toEqual({
      input: { path: "C:\\proj\\src\\b.ts", content: "" } });
  });

  it("in live link, turns the box's /work into the real project, and back", () => {
    expect(LIVE.toHost("/work/src/a.ts")).toBe("C:\\proj\\src\\a.ts");
    expect(LIVE.toHost("src/a.ts")).toBe("C:\\proj\\src\\a.ts");
    expect(LIVE.toHost("/work")).toBe("C:\\proj");
    expect(LIVE.fromHost("C:\\proj\\src\\a.ts")).toBe("/work/src/a.ts");
    expect(LIVE.fromHost("C:\\proj")).toBe("/work");
    const call = toClaude({ name: "edit_file", input: { path: "/work/a.ts", old_text: "a", new_text: "b" } }, LIVE);
    expect(call.tool_input).toEqual({ file_path: "C:\\proj\\a.ts", old_string: "a", new_string: "b" });
    expect(fromClaude("edit_file", call.tool_input, LIVE)).toEqual({ input: { path: "/work/a.ts", old_text: "a", new_text: "b" } });
  });

  it("in live link, leaves a box path outside /work, and a path not whole, as they are", () => {
    expect(LIVE.toHost("/etc/hosts")).toBe("/etc/hosts");
    expect(LIVE.fromHost("/etc/hosts")).toBe("/etc/hosts");
    expect(LIVE.fromHost("/work/a.ts")).toBe("/work/a.ts");
    expect(LIVE.fromHost("src\\a.ts")).toBe("src\\a.ts");
  });

  // The user's choice, 2026-11-09: the box would take it as a name in /work.
  it("in live link, refuses a rewritten path outside the project", () => {
    expect(LIVE.fromHost("C:\\other\\a.ts")).toBeNull();
    expect(LIVE.fromHost("\\\\server\\share\\a.ts")).toBeNull();
    expect(fromClaude("read_file", { file_path: "C:\\other\\a.ts" }, LIVE)).toEqual({
      problem: '"file_path" is outside the project, which the sandbox cannot reach' });
    expect(fromClaude("search_files", { pattern: "x", path: "C:\\other" }, LIVE)).toEqual({
      problem: '"path" is outside the project, which the sandbox cannot reach' });
    // Off Windows a host path and a box path look alike; hooks are sent host paths in live link, so it is the host's.
    const linux = pathsFor("/proj", { mode: "live" }, "linux");
    expect(linux.fromHost("/home/u/a.ts")).toBeNull();
    expect(linux.fromHost("/proj/a.ts")).toBe("/work/a.ts");
  });

  it("on the host, leaves a rewritten path outside the project for the gate", () => {
    expect(fromClaude("read_file", { file_path: "C:\\other\\a.ts" }, WINDOWS)).toEqual({ input: { path: "C:\\other\\a.ts" } });
    expect(fromClaude("read_file", { file_path: "/other/a.ts" }, HOST)).toEqual({ input: { path: "/other/a.ts" } });
  });

  // The user's choice, 2026-11-09: its place in the copy, the file the tool works on.
  it("in copy mode, turns a Windows host path in the project into its place in the copy", () => {
    expect(COPY.fromHost("C:\\proj\\src\\a.ts")).toBe("/work/src/a.ts");
    expect(COPY.fromHost("C:\\proj")).toBe("/work");
    expect(fromClaude("edit_file", { file_path: "C:\\proj\\a.ts", old_string: "a", new_string: "b" }, COPY)).toEqual({
      input: { path: "/work/a.ts", old_text: "a", new_text: "b" } });
  });

  // Task 5's code review: Windows' spellings of a path in the project, and of ones outside it, in both sandbox modes.
  it.each<[string, string | null]>([
    ["c:\\PROJ\\x", "/work/x"],
    ["C:/proj/sub/../x", "/work/x"],
    ["C:\\proj\\", "/work"],
    ["C:\\projother\\x", null],
    ["C:\\proj\\a\\..\\..\\other", null],
    ["\\\\?\\C:\\proj\\x", null],
    ["D:\\proj\\x", null],
  ])("in live link and copy mode, %s from a hook is %s", (p, expected) => {
    expect(LIVE.fromHost(p)).toBe(expected);
    expect(COPY.fromHost(p)).toBe(expected);
  });

  // The box resolves C:\other\a.ts against /work as one odd name in it, as in live link.
  it("in copy mode, refuses a Windows host path outside the project, and keeps the box's own paths", () => {
    expect(COPY.fromHost("C:\\other\\a.ts")).toBeNull();
    expect(fromClaude("write_file", { file_path: "C:\\other\\a.ts", content: "" }, COPY)).toEqual({
      problem: '"file_path" is outside the project, which the sandbox cannot reach' });
    expect(fromClaude("search_files", { pattern: "x", path: "\\\\server\\share" }, COPY)).toEqual({
      problem: '"path" is outside the project, which the sandbox cannot reach' });
    expect(COPY.fromHost("/etc/hosts")).toBe("/etc/hosts");
    expect(COPY.fromHost("src\\a.ts")).toBe("src\\a.ts");
    // Off Windows, hooks are sent the box's paths in copy mode, so a whole path is the box's.
    expect(pathsFor("/proj", { mode: "copy" }, "linux").fromHost("/home/u/a.ts")).toBe("/home/u/a.ts");
  });

  // Design, "Tool hooks": real in live, the box's in copy.
  it("in copy mode, keeps the box's /work paths both ways", () => {
    expect(COPY.toHost("src/a.ts")).toBe("/work/src/a.ts");
    expect(COPY.toHost("/work/src/a.ts")).toBe("/work/src/a.ts");
    expect(COPY.fromHost("/work/src/a.ts")).toBe("/work/src/a.ts");
    const call = toClaude({ name: "search_files", input: { pattern: "x", path: "src" } }, COPY);
    expect(call.tool_input).toEqual({ pattern: "x", path: "/work/src" });
    expect(fromClaude("search_files", call.tool_input, COPY)).toEqual({ input: { pattern: "x", path: "/work/src" } });
  });
});

describe("fromClaude: a rewrite Tachikoma cannot take", () => {
  it.each<[string, string, unknown, string]>([
    ["a tool without a table entry", "other", { a: 1 }, "Tachikoma takes rewrites only for its own tools"],
    ["an input that is not an object", "shell", "ls", '"updatedInput" must be an object'],
    ["a missing field", "shell", {}, '"updatedInput" has no "command"'],
    ["a missing path", "write_file", { content: "x" }, '"updatedInput" has no "file_path"'],
    ["text of the wrong type", "shell", { command: 3 }, '"command" must be text in quotes'],
    ["a path of the wrong type", "read_file", { file_path: ["a"] }, '"file_path" must be text in quotes'],
    ["a count that is not a whole number", "read_file", { file_path: "/proj/a", offset: 1.5 }, '"offset" must be a whole number above 0'],
    ["a count of 0", "read_file", { file_path: "/proj/a", limit: 0 }, '"limit" must be a whole number above 0'],
    ["a flag that is not true or false", "delegate", { description: "d", prompt: "p", run_in_background: "yes" }, '"run_in_background" must be true or false'],
    ["a field neither choice 14 nor Tachikoma's tool has", "search_files", { pattern: "x", head_limit: 5 }, '"head_limit" is not a field Tachikoma can take'],
    ["todos that are not a list", "todo", { todos: {} }, '"todos" must be a list'],
    ["a todo that is not an object", "todo", { todos: ["one"] }, 'each of "todos" must be an object'],
    ["a todo without content", "todo", { todos: [{ status: "pending" }] }, 'one of "todos" has no "content"'],
    ["a todo's content of the wrong type", "todo", { todos: [{ content: 1, status: "pending" }] }, 'each "content" in "todos" must be text in quotes'],
    ["a todo without status", "todo", { todos: [{ content: "a" }] }, 'one of "todos" has no "status"'],
    ["a todo's unknown status", "todo", { todos: [{ content: "a", status: "done" }] },
      'each "status" in "todos" must be "pending", "in_progress" or "completed"'],
    ["a todo's activeForm of the wrong type", "todo", { todos: [{ content: "a", status: "pending", activeForm: 1 }] },
      'each "activeForm" in "todos" must be text in quotes'],
    ["a todo's unknown field", "todo", { todos: [{ content: "a", status: "pending", priority: "high" }] },
      '"priority" in "todos" is not a field Tachikoma can take'],
    ["Bash's description of the wrong type", "shell", { command: "ls", description: 1 }, '"description" must be text in quotes'],
    // Background commands plan, choice 16: the shell tool's own range for a timeout, and TaskStop's deprecated shell_id.
    ["Bash's timeout of 0", "shell", { command: "ls", timeout: 0 }, '"timeout" must be a whole number of milliseconds from 1 to 7200000'],
    ["Bash's timeout above two hours", "shell", { command: "ls", timeout: 7_200_001 }, '"timeout" must be a whole number of milliseconds from 1 to 7200000'],
    ["Bash's timeout of 1.5", "shell", { command: "ls", timeout: 1.5 }, '"timeout" must be a whole number of milliseconds from 1 to 7200000'],
    ["Bash's timeout as text", "shell", { command: "ls", timeout: "5000" }, '"timeout" must be a whole number of milliseconds from 1 to 7200000'],
    ["Bash's run_in_background that is not true or false", "shell", { command: "ls", run_in_background: "yes" }, '"run_in_background" must be true or false'],
    ["TaskStop's shell_id", "stop_task", { task_id: "t1", shell_id: "t1" }, '"shell_id" is not a field Tachikoma can take'],
    ["TaskStop without task_id", "stop_task", { shell_id: "t1" }, '"updatedInput" has no "task_id"'],
  ])("%s", (_, name, input, problem) => {
    expect(fromClaude(name, input, HOST)).toEqual({ problem });
  });

  // Release 8b plan, choice 14: the fields Claude Code has and Tachikoma has not, set other than Tachikoma's own way.
  it.each<[string, string, Record<string, unknown>, string]>([
    ["Edit's replace_all: true", "edit_file", { file_path: "/proj/a", old_string: "a", new_string: "b", replace_all: true },
      '"replace_all" must be false, as Tachikoma\'s edit_file replaces one exact match'],
    ["Grep's output_mode", "search_files", { pattern: "x", output_mode: "count" },
      '"output_mode" must be "content", as Tachikoma\'s search_files gives the matching lines'],
    ["Grep's -i", "search_files", { pattern: "x", "-i": true }, '"-i" must be false, as Tachikoma\'s search_files matches letter case exactly'],
    ["Grep's multiline", "search_files", { pattern: "x", multiline: true }, '"multiline" must be false, as Tachikoma\'s search_files matches within one line'],
    ["Glob's path", "find_files", { pattern: "*.ts", path: "/proj/src" }, '"path" cannot be set, as Tachikoma\'s find_files searches the whole project'],
    // Release 12b plan, step 23: W90, in the frame of answers.md, answer 64.
    ["Agent's subagent_type other than Tachikoma's two", "delegate", { description: "d", prompt: "p", subagent_type: "Plan" },
      `"subagent_type" cannot be "Plan": ${SUBAGENT_TYPES}`],
    ["Agent's subagent_type that is not text", "delegate", { description: "d", prompt: "p", subagent_type: 3 },
      `"subagent_type" cannot be 3: ${SUBAGENT_TYPES}`],
    ["Agent's model", "delegate", { description: "d", prompt: "p", model: "opus" },
      '"model" cannot be set, as a subagent runs on the model --worker names, or else the lead\'s'],
  ])("%s", (_, name, input, problem) => {
    expect(fromClaude(name, input, HOST)).toEqual({ problem });
  });

  it("takes those fields at Tachikoma's own way, and Claude Code's labels, leaving them out", () => {
    expect(fromClaude("edit_file", { file_path: "/proj/a", old_string: "a", new_string: "b", replace_all: false }, HOST)).toEqual({
      input: { path: "/proj/a", old_text: "a", new_text: "b" } });
    expect(fromClaude("shell", { command: "ls", description: "List files" }, HOST)).toEqual({ input: { command: "ls" } });
    expect(fromClaude("search_files", { pattern: "x", output_mode: "content", "-i": false, multiline: false }, HOST)).toEqual({ input: { pattern: "x" } });
    expect(fromClaude("delegate", { description: "d", prompt: "p", subagent_type: "Explore" }, HOST)).toEqual({ input: { description: "d", task: "p" } });
    expect(fromClaude("todo", { todos: [{ content: "a", status: "completed", activeForm: "Doing a" }] }, HOST)).toEqual({
      input: { items: [{ text: "a", status: "done" }] } });
  });

  // Release 12b plan, step 23: the delegate call is sent `subagent_type` by its `write`, and a rewrite of it to either
  // name sets `write` to match.
  it("sends a delegate call general-purpose with write: true and Explore without, and a rewrite to either sets write to match", () => {
    const sent = (input: Record<string, unknown>) => toClaude({ name: "delegate", input: { description: "d", task: "t", ...input } }, HOST).tool_input.subagent_type;
    expect([sent({ write: true }), sent({ write: false }), sent({})]).toEqual(["general-purpose", "Explore", "Explore"]);
    expect(fromClaude("delegate", { description: "d", prompt: "p", subagent_type: "general-purpose" }, HOST))
      .toEqual({ input: { description: "d", task: "p", write: true } });
    // A writer's call rewritten to Explore runs as a reader: no write.
    const reader = fromClaude("delegate", { description: "d", prompt: "p", run_in_background: true, subagent_type: "Explore" }, HOST);
    expect(reader).toEqual({ input: { description: "d", task: "p", background: true } });
    expect("write" in (reader as { input: object }).input).toBe(false);
    // One that leaves subagent_type out runs a reader too: no write (answers.md, answer 65 (b)).
    expect(fromClaude("delegate", { description: "d", prompt: "p" }, HOST)).toEqual({ input: { description: "d", task: "p" } });
  });

  // Background commands plan, choice 16: the shell's own fields now, so the tool's schema and its rules run on them (Task 5).
  it("takes Bash's run_in_background and timeout as the shell's background and timeout, at both ends of the range", () => {
    expect(fromClaude("shell", { command: "npm run dev", run_in_background: true }, HOST)).toEqual({ input: { command: "npm run dev", background: true } });
    expect(fromClaude("shell", { command: "ls", run_in_background: false, timeout: 7_200_000, description: "List files" }, HOST)).toEqual({
      input: { command: "ls", background: false, timeout: 7_200_000 } });
    expect(fromClaude("shell", { command: "ls", timeout: 1 }, HOST)).toEqual({ input: { command: "ls", timeout: 1 } });
  });

  // answer.ts reads a field set to null as not set; so does this.
  it("takes null for a field as not set", () => {
    expect(fromClaude("read_file", { file_path: "/proj/a", offset: null }, HOST)).toEqual({ input: { path: "/proj/a" } });
    expect(fromClaude("shell", { command: null }, HOST)).toEqual({ problem: '"updatedInput" has no "command"' });
  });
});

// Release 12c plan, step 11 (QA answer 1): a delegate call's `worker` is sent to hooks under its own name when the call
// has one, and a rewrite may not change, remove or add it (W127), the original call's worker given by the caller.
describe("a delegate call's worker", () => {
  const W127a = (worker: string) => `"worker" must be ${JSON.stringify(worker)}, as a hook cannot change which worker a task goes to`;
  const W127b = '"worker" cannot be set, as a hook cannot hand a task to Claude Code';

  it("is sent to hooks under its own name when the call has one, and not when it has none", () => {
    expect(toClaude({ name: "delegate", input: { description: "d", task: "t", worker: "claude-code" } }, HOST).tool_input).toEqual({
      description: "d", prompt: "t", subagent_type: "Explore", worker: "claude-code" });
    expect(toClaude({ name: "delegate", input: { description: "d", task: "t" } }, HOST).tool_input).toEqual({
      description: "d", prompt: "t", subagent_type: "Explore" });
  });

  it("is kept when a rewrite carries it unchanged, the task's text and subagent_type still taken", () => {
    const back = fromClaude("delegate", { description: "d", prompt: "new", subagent_type: "general-purpose", worker: "claude-code-api:opus" }, HOST, "claude-code-api:opus");
    expect(back).toEqual({ input: { description: "d", task: "new", write: true, worker: "claude-code-api:opus" } });
    expect(fromClaude("delegate", { description: "d", prompt: "p" }, HOST, undefined)).toEqual({ input: { description: "d", task: "p" } });
  });

  it("refuses a rewrite that changes or removes it with W127a", () => {
    expect(fromClaude("delegate", { description: "d", prompt: "p", worker: "claude-code-api" }, HOST, "claude-code")).toEqual({ problem: W127a("claude-code") });
    expect(fromClaude("delegate", { description: "d", prompt: "p" }, HOST, "claude-code")).toEqual({ problem: W127a("claude-code") });
    expect(fromClaude("delegate", { description: "d", prompt: "p", worker: null }, HOST, "claude-code")).toEqual({ problem: W127a("claude-code") });
  });

  // Step 11's review (answers.md, answer 32): by value, so a hook that echoes back a worker that is not text, unchanged,
  // as a new object, is not refused.
  it("compares it by value, keeping an unchanged worker that is not text and refusing a changed one with W127a", () => {
    const worker = { name: "claude-code", models: ["opus"] };
    const echoed = JSON.parse(JSON.stringify(worker)) as unknown;
    expect(fromClaude("delegate", { description: "d", prompt: "p", worker: echoed }, HOST, worker)).toEqual({ input: { description: "d", task: "p", worker } });
    const changed = { name: "claude-code", models: ["haiku"] };
    expect(fromClaude("delegate", { description: "d", prompt: "p", worker: changed }, HOST, worker)).toEqual({
      problem: `"worker" must be ${JSON.stringify(worker)}, as a hook cannot change which worker a task goes to` });
  });

  // Step 11's second review (answers.md, answer 33): an object's keys in another order are the same worker; a list's
  // items in another order are not.
  it("compares it ignoring the order of an object's keys, and not of a list's items", () => {
    const worker = { name: "claude-code", options: { model: "opus", effort: "high" }, models: ["opus", "haiku"] };
    const reordered = JSON.parse('{"models":["opus","haiku"],"options":{"effort":"high","model":"opus"},"name":"claude-code"}') as unknown;
    expect(fromClaude("delegate", { description: "d", prompt: "p", worker: reordered }, HOST, worker)).toEqual({ input: { description: "d", task: "p", worker } });
    const swapped = { ...worker, models: ["haiku", "opus"] };
    expect(fromClaude("delegate", { description: "d", prompt: "p", worker: swapped }, HOST, worker)).toEqual({
      problem: `"worker" must be ${JSON.stringify(worker)}, as a hook cannot change which worker a task goes to` });
  });

  it("refuses a rewrite that adds it to a call that had none with W127b", () => {
    expect(fromClaude("delegate", { description: "d", prompt: "p", worker: "claude-code" }, HOST)).toEqual({ problem: W127b });
    expect(fromClaude("delegate", { description: "d", prompt: "p", worker: "claude-code" }, HOST, undefined)).toEqual({ problem: W127b });
  });
});

describe("responseOf and errorOf: what PostToolUse and PostToolUseFailure are sent", () => {
  it("gives Bash's shape from the shell's parts", () => {
    expect(responseOf("shell", "exit code: 0\n...", { stdout: "hi\n", stderr: "", code: 0 })).toEqual({
      stdout: "hi\n", stderr: "", interrupted: false, isImage: false });
  });

  it("gives Agent's shape from the delegate's parts", () => {
    expect(responseOf("delegate", "It is in a.ts", { id: "t1", text: "It is in a.ts" })).toEqual({
      status: "completed", agentId: "t1", content: [{ type: "text", text: "It is in a.ts" }] });
  });

  it("gives Write's shape, its filePath as hooks see paths", () => {
    expect(responseOf("write_file", "Wrote 1 characters to a.ts", { path: "/work/a.ts", created: true }, LIVE)).toEqual({
      filePath: "C:\\proj\\a.ts", type: "create" });
  });

  it("gives the text the model reads for the other tools, and for a tool that reported nothing", () => {
    for (const name of ["read_file", "edit_file", "find_files", "search_files", "todo", "tool_search", "shell_output", "stop_task", "other"]) {
      expect(responseOf(name, "the text")).toBe("the text");
    }
    expect(responseOf("shell", "the text")).toBe("the text");
  });

  // Release 8b plan, choice 12.
  it("starts Bash's error with its exit code, then its error output, then its output", () => {
    expect(errorOf("shell", "exit code: 1\n...", { stdout: "out\n", stderr: "err\n", code: 1 })).toBe("Exit code 1\nerr\nout\n");
    expect(errorOf("shell", "", { stdout: "out", stderr: "err", code: 1 })).toBe("Exit code 1\nerr\nout");
    expect(errorOf("shell", "", { stdout: "out", stderr: "", code: 1 })).toBe("Exit code 1\nout");
  });

  it("gives the error's text for the other tools, and for a command a signal ended", () => {
    expect(errorOf("read_file", "a.ts was not found")).toBe("a.ts was not found");
    expect(errorOf("shell", "killed by SIGKILL\n...", { stdout: "", stderr: "", code: null })).toBe("killed by SIGKILL\n...");
  });
});

describe("outputFrom: a hook's updatedToolOutput, turned back into what the model reads", () => {
  it("takes text for the tools whose result is the text", () => {
    for (const name of ["read_file", "edit_file", "find_files", "search_files", "todo", "shell_output", "stop_task"]) {
      expect(outputFrom(name, "new text")).toBe("new text");
    }
    for (const name of ["memory_search", "memory_save", "record_lesson", "skill_file"]) {
      expect(outputFrom(name, "new text")).toBe("new text");
    }
  });

  it("rebuilds Bash's shape into the shell tool's own layout", () => {
    expect(outputFrom("shell", { stdout: "out", stderr: "err", interrupted: false, isImage: false })).toBe(
      "exit code: 0\n--- stderr ---\nerr\n--- stdout ---\nout");
  });

  it("takes Agent's content text", () => {
    expect(outputFrom("delegate", { status: "completed", agentId: "t1", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] })).toBe("a\nb");
  });

  it("uses nothing of a shape that does not match", () => {
    expect(outputFrom("read_file", { text: "x" })).toBeNull();
    expect(outputFrom("skill_file", { text: "x" })).toBeNull();
    expect(outputFrom("shell", "plain")).toBeNull();
    expect(outputFrom("shell", { stdout: "out" })).toBeNull();
    expect(outputFrom("delegate", { content: [{ type: "image" }] })).toBeNull();
    expect(outputFrom("delegate", "plain")).toBeNull();
    expect(outputFrom("delegate", { content: [] })).toBeNull();
    expect(outputFrom("write_file", { filePath: "a", type: "create" })).toBeNull();
    expect(outputFrom("other", "x")).toBeNull();
  });

  // Release 8c plan, choice 20; Task 6b: a search's answer is not a hook's to rewrite.
  it("takes text for an MCP call, and nothing for ToolSearch", () => {
    expect(outputFrom("mcp__s__echo", "new text")).toBe("new text");
    expect(outputFrom("mcp__s__echo", { content: [{ type: "text", text: "x" }] })).toBeNull();
    expect(outputFrom("tool_search", "x")).toBeNull();
  });
});

// Release 8b plan, choice 12: the tools tell the session their result's parts.
describe("report: the parts the tools give", () => {
  it("shell reports its output and exit code, on success and on failure", async () => {
    const ctx = await tempContext("never");
    const parts: unknown[] = [];
    const executor = {
      exec: () => Promise.reject(new Error("exec is not used here")),
      start: () => standInRun(Promise.resolve({ code: 1, signal: null, stdout: "out\n", stderr: "err\n" })),
    };
    const tasks = new Tasks({ bus: new Bus(), max: 8, worker: () => new FakeProvider("w", []), system: "sub", tools: [], ctx: { ...ctx, executor } });
    const [shellTool] = shellTools(tasks, { shell: "sh", headless: false });
    await expect(shellTool!.run({ command: "false" }, { ...ctx, executor, report: (p) => parts.push(p) })).rejects.toThrow("exit code: 1");
    expect(parts).toEqual([{ stdout: "out\n", stderr: "err\n", code: 1 }]);
    expect(errorOf("shell", "", parts[0])).toMatch(/^Exit code 1\n/);
  });

  // Background commands design, "Approval and hooks": Claude Code's docs give no shape for these, so hooks get the text.
  it("shell reports nothing for a background start or a move, so hooks get the text the model reads", async () => {
    const ctx = await tempContext("never");
    const parts: unknown[] = [];
    const executor = {
      exec: () => Promise.reject(new Error("exec is not used here")),
      start: () => standInRun(new Promise(() => {})), // never ends by itself
    };
    const tasks = new Tasks({ bus: new Bus(), max: 8, worker: () => new FakeProvider("w", []), system: "sub", tools: [], ctx: { ...ctx, executor } });
    onTestFinished(() => void tasks.stop());
    const [shellTool] = shellTools(tasks, { shell: "sh", headless: false });
    const run = { ...ctx, executor, report: (p: unknown) => parts.push(p) };
    const started = await shellTool!.run({ command: "npm run dev", background: true }, run);
    const moved = await shellTool!.run({ command: "npm test", timeout: 1 }, run);
    expect(parts).toEqual([]);
    expect([started, moved]).toEqual([
      "Started t1 in the background.",
      "Command did not complete within its 1s timeout and was moved to the background as t2.",
    ]);
  });

  it("write_file reports whether the file was new, so Write's type is create, then update", async () => {
    const ctx = await tempContext("never");
    const parts: unknown[] = [];
    const run = { ...ctx, report: (p: unknown) => parts.push(p) };
    await writeFileTool.run({ path: "new.txt", content: "a" }, run);
    writeFileSync(path.join(ctx.root, "there.txt"), "old");
    await writeFileTool.run({ path: "there.txt", content: "b" }, run);
    const paths = pathsFor(ctx.root, null);
    expect(parts.map((p) => responseOf("write_file", "", p, paths))).toEqual([
      { filePath: path.join(ctx.root, "new.txt"), type: "create" },
      { filePath: path.join(ctx.root, "there.txt"), type: "update" },
    ]);
  });

  it("delegate reports the subagent's id and answer", async () => {
    const ctx = await tempContext();
    const worker = new FakeProvider("w", [reply("It is in a.ts")]);
    const gate = new PermissionGate("project", async () => false);
    const tasks = new Tasks({ bus: new Bus(), max: 8, worker: () => worker, system: "sub", tools: SUBAGENT_TOOLS, ctx: { ...ctx, gate } });
    const parts: unknown[] = [];
    await delegateTool(tasks, { headless: false }).run({ description: "find x", task: "find x" }, { ...ctx, report: (p) => parts.push(p) });
    expect(parts).toEqual([{ id: "t1", text: "It is in a.ts" }]);
  });
});
