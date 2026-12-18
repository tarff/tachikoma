import { describe, expect, it } from "vitest";
import { EVENTS, matcherOf, matches, readHooks } from "../../src/hooks/config.js";
import { readSettings } from "../../src/settings.js";

const read = (data: unknown) => readSettings(JSON.stringify(data));
const problem = (data: unknown) => {
  const r = read(data);
  return "problem" in r ? r.problem : undefined;
};
const warnings = (hooks: unknown) => {
  const r = read({ hooks });
  if ("problem" in r) throw new Error(r.problem);
  return r.warnings;
};
const command = (more: Record<string, unknown> = {}) => ({ type: "command", command: "check.sh", ...more });
// One PreToolUse group holding the hooks given, as Claude Code's file has them.
const pre = (...hooks: unknown[]) => ({ PreToolUse: [{ matcher: "Bash", hooks }] });
const hooksOf = (hooks: unknown) => readHooks('settings.json: "hooks"', hooks, []);
const TIMEOUT = "a number of seconds above 0 and no more than 2147483, such as 30";
// A wrong value as a problem shows it: an object or a list by its kind only, as it may hold a password (answer 53).
const got = (v: unknown) => (Array.isArray(v) ? "a list" : typeof v === "object" && v !== null ? "an object" : JSON.stringify(v));
// Release 8e plan, step 1: the nine events 8e adds, and the design's two warnings ("Two events get their own warning").
const NEW = ["PermissionRequest", "PermissionDenied", "StopFailure", "Notification", "PreModelSwitch", "PostModelSwitch", "PostToolBatch",
  "InstructionsLoaded", "ConfigChange"];
const FILE_CHANGED = "FileChanged: Tachikoma doesn't watch files for hooks, so this event never happens; its hooks were left out.";
const CWD_CHANGED = "CwdChanged: Tachikoma's working folder never changes, as each command starts in the project folder, so this event never " +
  "happens; its hooks were left out.";
const TEAMMATE = '"TeammateIdle" is not an event Tachikoma runs hooks at; its hooks were left out';

describe("readHooks", () => {
  // Release 8b design, "The settings entry": Claude Code's shape, each command hook's fields kept as written.
  it("reads Claude Code's shape, each command hook with its fields", () => {
    const file = {
      PreToolUse: [
        { matcher: "Edit|Write", hooks: [command({ args: ["a", "b"], timeout: 30, onFailure: "block", statusMessage: "Checking" })] },
        { hooks: [{ type: "command", command: "log.sh", shell: "powershell", async: true }] },
      ],
      SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "wake.sh", shell: "bash" }] }],
    };
    const r = read({ hooks: file });
    expect(r).toEqual({
      settings: {
        hooks: [
          {
            event: "PreToolUse", matcher: { names: ["Edit", "Write"] }, command: "check.sh", args: ["a", "b"], timeout: 30, async: false,
            onFailure: "block", statusMessage: "Checking", where: '"PreToolUse"',
          },
          { event: "PreToolUse", matcher: { all: true }, command: "log.sh", shell: "powershell", async: true, where: '"PreToolUse"' },
          { event: "SessionStart", matcher: { names: ["startup"] }, command: "wake.sh", shell: "bash", async: false, where: '"SessionStart"' },
        ],
      },
      warnings: [],
      hooksLeftOut: [],
    });
  });

  // Release 8c plan, Task 8: Elicitation and ElicitationResult, matched on the server's name. Release 8e plan, step 1: the
  // nine more events. Release 10 plan, step 9: the two skills bring.
  it("knows Claude Code's names for the 24 events", () => {
    expect(EVENTS).toEqual([
      "SessionStart", "SessionEnd", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure",
      "Stop", "SubagentStart", "SubagentStop", "PreCompact", "PostCompact", "Elicitation", "ElicitationResult",
      ...NEW, "UserPromptExpansion", "PreSkillShellCommand",
    ]);
    expect(hooksOf({ Elicitation: [{ matcher: "memory", hooks: [command()] }] })[0]!.matcher).toEqual({ names: ["memory"] });
  });

  it("leaves out an event it does not run hooks at, with a warning, and keeps the rest", () => {
    const hooks = { Setup: [{ hooks: [command()] }], TeammateIdle: "anything", PreToolUse: [{ hooks: [command()] }] };
    expect(warnings(hooks)).toEqual([
      'settings.json: "hooks": "Setup" is not an event Tachikoma runs hooks at; its hooks were left out',
      'settings.json: "hooks": "TeammateIdle" is not an event Tachikoma runs hooks at; its hooks were left out',
    ]);
    expect(hooksOf(hooks).map((h) => h.event)).toEqual(["PreToolUse"]);
  });

  // Release 8e plan, step 1: a hook at each of the nine more events is read, with its matcher.
  it("reads a hook at each of the nine events release 8e adds, with no warning", () => {
    const hooks = Object.fromEntries(NEW.map((event) => [event, [{ matcher: "x", hooks: [command()] }]]));
    expect(warnings(hooks)).toEqual([]);
    expect(hooksOf(hooks).map((h) => [h.event, h.where])).toEqual(NEW.map((event) => [event, JSON.stringify(event)]));
  });

  // Release 8e plan, step 1 (Q32): the nine are checked as the other 13 are, so a value of the wrong shape under one of
  // them, which before 8e was left out with a warning, stops the settings read in 8b's words.
  it("refuses a value that is not a list under each of the nine events release 8e adds", () => {
    for (const event of NEW) {
      expect(problem({ hooks: { [event]: "anything" } })).toBe(
        `settings.json: "hooks": "${event}" must be a list, such as [{"matcher": "Bash", "hooks": [{"type": "command", "command": "check.sh"}]}] ` +
          '(got "anything")',
      );
    }
  });

  // Release 8e plan, step 1 (Q1): FileChanged and CwdChanged get the design's own warning in place of the general one,
  // whatever their value; at the launch after the entry's name, and alone as /hooks's left-out row.
  it("leaves out FileChanged and CwdChanged with their own warnings, whatever their value, and another event with the general one", () => {
    const r = read({ hooks: { FileChanged: "anything", CwdChanged: [{ hooks: [command()] }], TeammateIdle: "anything" } });
    expect(r).toEqual({
      settings: { hooks: [] },
      warnings: [`settings.json: "hooks": ${FILE_CHANGED}`, `settings.json: "hooks": ${CWD_CHANGED}`, `settings.json: "hooks": ${TEAMMATE}`],
      hooksLeftOut: [FILE_CHANGED, CWD_CHANGED, TEAMMATE],
    });
  });

  // Release 8e design, "Matchers": PostToolBatch takes none, as Stop.
  it("ignores a matcher on PostToolBatch, which takes none", () => {
    expect(hooksOf({ PostToolBatch: [{ matcher: "(", hooks: [command()] }] }).map((h) => h.matcher)).toEqual([{ all: true }]);
  });

  // Release 8e design, "`if`": Claude Code checks it at PermissionRequest too, but Tachikoma cannot.
  it("leaves out a hook with if at PermissionRequest, with 8b's warning", () => {
    const hooks = { PermissionRequest: [{ hooks: [command({ if: "Bash(git *)" }), command({ command: "other.sh" })] }] };
    expect(warnings(hooks)).toEqual([
      'settings.json: "hooks": "PermissionRequest" has a hook with "if", which Tachikoma cannot check, so it was left out: check.sh',
    ]);
    expect(hooksOf(hooks).map((h) => h.command)).toEqual(["other.sh"]);
  });

  // Matching minds letter case, so an event's name does too.
  it("takes an event's name only as Claude Code writes it", () => {
    expect(warnings({ pretooluse: [{ hooks: [command()] }] })).toEqual([
      'settings.json: "hooks": "pretooluse" is not an event Tachikoma runs hooks at; its hooks were left out',
    ]);
  });

  it("leaves out a hook of another kind, with a warning", () => {
    const hooks = pre({ type: "prompt", prompt: "Is this safe?" }, command(), { type: "http", url: "http://localhost" });
    expect(warnings(hooks)).toEqual([
      'settings.json: "hooks": "PreToolUse" has a "prompt" hook; only "command" and "mcp_tool" hooks run, so it was left out',
      'settings.json: "hooks": "PreToolUse" has a "http" hook; only "command" and "mcp_tool" hooks run, so it was left out',
    ]);
    expect(hooksOf(hooks)).toHaveLength(1);
  });

  // Release 8c plan, Task 8 and choice 22: an mcp_tool hook's server, tool and input, with the fields hooks share.
  it("reads an mcp_tool hook, its input kept as written, none as an empty one", () => {
    const mcp = { type: "mcp_tool", server: "memory", tool: "search", input: { q: "${tool_input.file_path}", n: 2 } };
    const hooks = pre({ ...mcp, timeout: 10, statusMessage: "Recalling", onFailure: "block", once: true }, { type: "mcp_tool", server: "s", tool: "t" });
    expect(warnings(hooks)).toEqual([]);
    expect(hooksOf(hooks)).toEqual([
      {
        event: "PreToolUse", matcher: { names: ["Bash"] }, command: "", mcp: { server: "memory", tool: "search", input: mcp.input }, timeout: 10,
        async: false, onFailure: "block", statusMessage: "Recalling", where: '"PreToolUse"',
      },
      { event: "PreToolUse", matcher: { names: ["Bash"] }, command: "", mcp: { server: "s", tool: "t", input: {} }, async: false, where: '"PreToolUse"' },
    ]);
  });

  it("refuses an mcp_tool hook without server or tool, or with either or its input of the wrong type", () => {
    const place = 'settings.json: "hooks": "PreToolUse"';
    const example = '{"type": "mcp_tool", "server": "memory", "tool": "search"}';
    expect(problem({ hooks: pre({ type: "mcp_tool", tool: "search" }) })).toBe(`${place}: an "mcp_tool" hook must have "server", such as ${example}`);
    expect(problem({ hooks: pre({ type: "mcp_tool", server: "memory" }) })).toBe(`${place}: an "mcp_tool" hook must have "tool", such as ${example}`);
    expect(problem({ hooks: pre({ type: "mcp_tool", server: 3, tool: "t" }) })).toBe(`${place}: a hook's "server" must be text in quotes (got 3)`);
    expect(problem({ hooks: pre({ type: "mcp_tool", server: "s", tool: ["t"] }) })).toBe(`${place}: a hook's "tool" must be text in quotes (got a list)`);
    expect(problem({ hooks: pre({ type: "mcp_tool", server: "s", tool: "t", input: "x" }) })).toBe(`${place}: a hook's "input" must be an object (got "x")`);
  });

  // A command hook's own fields are not an mcp_tool hook's; its warnings name it by its server and tool.
  it("drops a command hook's fields from an mcp_tool hook, and leaves one with if out, each warning naming its server and tool", () => {
    const hooks = pre(
      { type: "mcp_tool", server: "memory", tool: "search", command: "x.sh", shell: "bash" },
      { type: "mcp_tool", server: "s", tool: "t", if: "Bash" },
    );
    expect(warnings(hooks)).toEqual([
      'settings.json: "hooks": "PreToolUse" has a hook with "command", which is not a hook field; it was left out: memory search',
      'settings.json: "hooks": "PreToolUse" has a hook with "shell", which is not a hook field; it was left out: memory search',
      'settings.json: "hooks": "PreToolUse" has a hook with "if", which Tachikoma cannot check, so it was left out: s t',
    ]);
    expect(hooksOf(hooks).map((h) => h.mcp)).toEqual([{ server: "memory", tool: "search", input: {} }]);
  });

  // The coordinator's fix 3 at Task 1's review (the user's words): a hook's own warnings end with its command and args,
  // so two alike can be told apart.
  it("leaves out a hook with if, with a warning naming its command", () => {
    const hooks = pre(command({ command: "node", args: ["audit.js"], if: "Bash(git *)" }), command({ command: "other.sh" }));
    expect(warnings(hooks)).toEqual([
      'settings.json: "hooks": "PreToolUse" has a hook with "if", which Tachikoma cannot check, so it was left out: node audit.js',
    ]);
    expect(hooksOf(hooks).map((h) => h.command)).toEqual(["other.sh"]);
  });

  it("runs a hook with asyncRewake as plain async, with a warning naming its command", () => {
    const hooks = pre(command({ asyncRewake: true }));
    expect(warnings(hooks)).toEqual(['settings.json: "hooks": "PreToolUse" has a hook with "asyncRewake"; it runs as plain "async": check.sh']);
    expect(hooksOf(hooks)[0]!.async).toBe(true);
  });

  it("drops a field that is not a hook field, with a warning naming its command, and keeps the hook", () => {
    const hooks = pre(command({ comment: "mine", timeout: 5 }));
    expect(warnings(hooks)).toEqual([
      'settings.json: "hooks": "PreToolUse" has a hook with "comment", which is not a hook field; it was left out: check.sh',
    ]);
    expect(hooksOf(hooks)).toEqual([
      { event: "PreToolUse", matcher: { names: ["Bash"] }, command: "check.sh", timeout: 5, async: false, where: '"PreToolUse"' },
    ]);
  });

  // Release 8b design, "The settings entry": Claude Code ignores once in settings files.
  it("drops once without a word", () => {
    const hooks = pre(command({ once: true }));
    expect(warnings(hooks)).toEqual([]);
    expect(hooksOf(hooks)).toEqual([{ event: "PreToolUse", matcher: { names: ["Bash"] }, command: "check.sh", async: false, where: '"PreToolUse"' }]);
  });

  // The coordinator's fix 1 at Task 1's review (the user's words): a misspelled key is dropped, the rest of its entry kept.
  it("drops a key of an entry that is not matcher or hooks, with a warning, and reads the entry's hooks", () => {
    const hooks = { PreToolUse: [{ matchers: "Bash", hooks: [command()] }] };
    expect(warnings(hooks)).toEqual([
      'settings.json: "hooks": "PreToolUse" has an entry with "matchers", which is not "matcher" or "hooks"; it was left out',
    ]);
    expect(hooksOf(hooks)).toEqual([{ event: "PreToolUse", matcher: { all: true }, command: "check.sh", async: false, where: '"PreToolUse"' }]);
  });

  it("ignores a matcher on UserPromptSubmit and Stop, which take none", () => {
    const hooks = { UserPromptSubmit: [{ matcher: "Bash", hooks: [command()] }], Stop: [{ matcher: "(", hooks: [command()] }] };
    expect(hooksOf(hooks).map((h) => h.matcher)).toEqual([{ all: true }, { all: true }]);
  });

  it("refuses hooks that are not an object of events", () => {
    for (const bad of [[], "PreToolUse", null, 5]) {
      expect(problem({ hooks: bad })).toBe(
        'settings.json: "hooks" must be an object of events, each a list, such as ' +
          `{"PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": "check.sh"}]}]} (got ${got(bad)})`,
      );
    }
  });

  it("refuses an event that is not a list, and a list entry that is not an object with a list of hooks", () => {
    expect(problem({ hooks: { PreToolUse: { hooks: [] } } })).toBe(
      'settings.json: "hooks": "PreToolUse" must be a list, such as [{"matcher": "Bash", "hooks": [{"type": "command", "command": "check.sh"}]}] ' +
        '(got an object)',
    );
    for (const bad of [5, {}, { matcher: "Bash", hooks: command() }]) {
      expect(problem({ hooks: { PreToolUse: [bad] } })).toBe(
        'settings.json: "hooks": "PreToolUse": each entry must be an object with a list of "hooks", such as ' +
          `{"matcher": "Bash", "hooks": [{"type": "command", "command": "check.sh"}]} (got ${got(bad)})`,
      );
    }
  });

  it("refuses a hook that is not an object, and a matcher that is not text", () => {
    expect(problem({ hooks: pre("check.sh") })).toBe(
      'settings.json: "hooks": "PreToolUse": each hook must be an object, such as {"type": "command", "command": "check.sh"} (got "check.sh")',
    );
    expect(problem({ hooks: { PreToolUse: [{ matcher: 5, hooks: [] }] } })).toBe(
      'settings.json: "hooks": "PreToolUse": "matcher" must be text in quotes (got 5)',
    );
  });

  it("refuses a matcher that is not a regular expression that compiles, in the engine's words", () => {
    let words = "";
    try {
      new RegExp("Bash(");
    } catch (err) {
      words = (err as Error).message;
    }
    expect(problem({ hooks: { PreToolUse: [{ matcher: "Bash(", hooks: [] }] } })).toBe(
      `settings.json: "hooks": "PreToolUse": "matcher" "Bash(" is not a regular expression that can be read (${words})`,
    );
  });

  // The coordinator's fix 2 at Task 1's review (the user's words): a missing field is said to be missing.
  it("refuses a hook without a type or a command, saying which is missing", () => {
    const missing = (field: string) =>
      `settings.json: "hooks": "PreToolUse": a hook must have "${field}", such as {"type": "command", "command": "check.sh"}`;
    expect(problem({ hooks: pre({ type: "command" }) })).toBe(missing("command"));
    expect(problem({ hooks: pre({ command: "check.sh" }) })).toBe(missing("type"));
    expect(problem({ hooks: pre({ type: "command", if: "Bash(*)" }) })).toBe(missing("command")); // before the warning that names it
  });

  // Fix 3: the command is checked before the warnings that name it.
  it("refuses a command of the wrong type before a warning would name it", () => {
    expect(problem({ hooks: pre({ type: "command", command: 5, if: "Bash(*)" }) })).toBe(
      'settings.json: "hooks": "PreToolUse": a hook\'s "command" must be text in quotes (got 5)',
    );
    expect(problem({ hooks: pre(command({ args: "a b", asyncRewake: true })) })).toBe(
      'settings.json: "hooks": "PreToolUse": a hook\'s "args" must be a list of text in quotes (got "a b")',
    );
  });

  it("refuses each field of the wrong type", () => {
    const at = 'settings.json: "hooks": "PreToolUse": a hook\'s';
    const bad: [string, unknown, string][] = [
      ["command", 5, "text in quotes"],
      ["args", "a b", "a list of text in quotes"],
      ["args", ["a", 5], "a list of text in quotes"],
      ["shell", "zsh", '"bash" or "powershell"'],
      ["timeout", 0, TIMEOUT],
      ["timeout", -1, TIMEOUT],
      ["timeout", "30", TIMEOUT],
      ["async", "yes", "true or false, without quotes"],
      ["asyncRewake", 1, "true or false, without quotes"],
      ["onFailure", "stop", '"continue" or "block"'],
      ["statusMessage", 5, "text in quotes"],
    ];
    for (const [field, value, what] of bad) {
      expect(problem({ hooks: pre(command({ [field]: value })) })).toBe(`${at} "${field}" must be ${what} (got ${got(value)})`);
    }
    expect(readSettings('{"hooks": {"PreToolUse": [{"hooks": [{"type": "command", "command": "a", "timeout": 1e999}]}]}}')).toEqual({
      problem: `${at} "timeout" must be ${TIMEOUT} (got null)`,
    });
  });

  // Node's setTimeout waits at most 2,147,483,647 ms and fires after 1 ms past it, so a longer timeout would kill the
  // hook at once.
  it("takes a timeout up to 2147483 seconds and refuses one past it", () => {
    const at = 'settings.json: "hooks": "PreToolUse": a hook\'s';
    for (const timeout of [2147484, 2147483.5]) {
      expect(problem({ hooks: pre(command({ timeout })) })).toBe(`${at} "timeout" must be ${TIMEOUT} (got ${timeout})`);
    }
    expect(read({ hooks: pre(command({ timeout: 2147483 })) })).toMatchObject({ settings: { hooks: [{ timeout: 2147483 }] } });
  });
});

describe("matcherOf", () => {
  // Release 8b design, "The settings entry": Claude Code's rules.
  it("matches everything when empty, missing or *", () => {
    for (const text of ["", "*", undefined]) expect(matcherOf(text)).toEqual({ all: true });
  });

  it("takes letters, digits, _, -, spaces, commas and | as exact names", () => {
    expect(matcherOf("Bash")).toEqual({ names: ["Bash"] });
    expect(matcherOf("Edit|Write")).toEqual({ names: ["Edit", "Write"] });
    expect(matcherOf("Edit, Write")).toEqual({ names: ["Edit", "Write"] });
    expect(matcherOf("my_tool-2")).toEqual({ names: ["my_tool-2"] });
  });

  it("takes anything else as an unanchored regular expression", () => {
    expect(matcherOf("mcp__.*")).toEqual({ regex: /mcp__.*/ });
    expect(matcherOf("^Bash$")).toEqual({ regex: /^Bash$/ });
  });
});

describe("matches", () => {
  it("matches a name exactly, minding letter case", () => {
    expect(matches(matcherOf("Bash"), "Bash")).toBe(true);
    expect(matches(matcherOf("Bash"), "bash")).toBe(false);
    expect(matches(matcherOf("Bash"), "BashOutput")).toBe(false);
    expect(matches(matcherOf("Edit, Write"), "Write")).toBe(true);
  });

  it("matches a regular expression anywhere in the name, minding letter case", () => {
    expect(matches(matcherOf("mcp__.*"), "mcp__github__issue")).toBe(true);
    expect(matches(matcherOf("mcp__.*"), "x_mcp__y")).toBe(true);
    expect(matches(matcherOf("^Bash$"), "Bash")).toBe(true);
    expect(matches(matcherOf("^Bash$"), "bash")).toBe(false);
    expect(matches(matcherOf("^Bash$"), "BashOutput")).toBe(false);
  });

  it("matches anything with all", () => {
    expect(matches(matcherOf("*"), "anything")).toBe(true);
  });
});
