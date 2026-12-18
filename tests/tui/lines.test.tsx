import chalk from "chalk";
import { Box, Static } from "ink";
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolOutcome } from "../../src/core/bus.js";
import type { TodoItem } from "../../src/tools/todo.js";
import type { CommandTask, Task } from "../../src/core/tasks.js";
import { WRITER_STATES } from "../../src/core/writerText.js";
import { names } from "../../src/tui/app/constants.js";
import { Printed } from "../../src/tui/Conversation.js";
import type { Message } from "../../src/core/types.js";
import {
  callRow,
  describe as describeMessage,
  gapped,
  type Line,
  notice,
  resultRow,
  screen,
} from "../../src/tui/describe.js";
import { taskRows } from "../../src/tui/TaskPanel.js";
import { type Colour, type Look, palette, ThemeContext } from "../../src/tui/theme.js";
import { Rows, textWidth } from "../../src/tui/view.js";
import { todoRows } from "../../src/tui/TodoList.js";
import { toolParts } from "../../src/tui/ToolLine.js";
import { workingText } from "../../src/tui/WorkingLine.js";

describe("workingText", () => {
  const spend = { lead: "anthropic:claude-opus-5-5", output: 0, cost: 0, costUnknown: false };

  it("shows the label, the turn's time in seconds, its tokens and cost, and Esc, the spinner moving every 80 ms", () => {
    expect(workingText("Working", 0, spend, "Esc")).toBe("⠋ Working · 0s · ↓ 0 tokens · $0.00 · Esc to stop");
    expect(workingText("Working", 80, spend, "Esc")).toBe("⠙ Working · 0s · ↓ 0 tokens · $0.00 · Esc to stop");
    expect(workingText("Working", 72_400, { ...spend, output: 2_345, cost: 0.0412 }, "Esc")).toBe(
      "⠴ Working · 1m 12s · ↓ 2.3k tokens · $0.04 · Esc to stop",
    );
  });

  it("follows the status line's rules for the cost: the ChatGPT plan, and a model without a price", () => {
    expect(workingText("Working", 1_000, { ...spend, lead: "chatgpt:gpt-6.1-sol" }, "Esc")).toBe(
      "⠹ Working · 1s · ↓ 0 tokens · ChatGPT plan · Esc to stop",
    );
    expect(workingText("Working", 1_000, { ...spend, lead: "ollama:x", costUnknown: true }, "Esc")).toBe(
      "⠹ Working · 1s · ↓ 0 tokens · $0.00+ · Esc to stop", // choice D (TUI design pass, Task 10)
    );
  });

  it("leaves out tokens and cost for what is not a turn", () => {
    expect(workingText("Waiting for the browser", 5_000, null, "Esc")).toBe("⠹ Waiting for the browser · 5s · Esc to stop");
  });

  it("leaves out the stop key when no key is bound to chat:cancel", () => {
    expect(workingText("Working", 1_000, null, undefined)).toBe("⠹ Working · 1s");
  });

  // Background commands plan, Task 10 (the user's choice 33): the key that moves a held foreground command, last.
  it("ends with the key that moves a running command to the background, after the stop key when there is one", () => {
    expect(workingText("Working", 1_000, spend, "Esc", "Ctrl+B")).toBe("⠹ Working · 1s · ↓ 0 tokens · $0.00 · Esc to stop · Ctrl+B to run in background");
    expect(workingText("Working", 1_000, null, undefined, "Ctrl+G")).toBe("⠹ Working · 1s · Ctrl+G to run in background");
  });
});

describe("toolParts", () => {
  let n = 0;
  const call = (name: string, outcome?: ToolOutcome, target: string | null = null) => ({ id: `c${n++}`, name, target, ...(outcome ? { outcome } : {}) });
  const shown = (calls: ReturnType<typeof call>[]) => toolParts(calls).map((p) => `${p.mark} ${p.rest}`);

  it("shows the running call with its target, then the finished ones counted by tool and how they ended, most first, four at most", () => {
    const calls = [
      call("edit_file", "ok"),
      call("read_file", "ok"),
      call("read_file", "ok"),
      call("shell", "failed"),
      call("read_file", "ok"),
      call("write_file", "declined"),
      call("shell", "cancelled"),
      call("shell", undefined, "npm test"),
    ];
    expect(shown(calls)).toEqual(["◐ shell npm test", "✓ read_file ×3", "✓ edit_file ×1", "✗ shell ×1", "⊘ write_file ×1"]);
    expect(toolParts(calls).map((p) => [p.color, p.whole])).toEqual([["warning", false], ["success", false], ["success", false], ["error", true], ["muted", true]]);
  });

  // Release 8c plan, choice 68 (Task 18, the user's answer, 2026-11-12): an MCP call by its server and tool as the server
  // gives them, escaped; without the window's names, the safe server and the full name's tool part.
  it("names an MCP call by its server and tool as the server gives them", () => {
    const names = (full: string) => (full === "mcp__my_tv__foo_bar" ? { server: "my.tv", tool: "foo\u0007.bar" } : { server: "?", tool: "?" });
    const dotted = [call("mcp__my_tv__foo_bar", "ok"), call("mcp__my_tv__foo_bar", undefined, null)];
    expect(toolParts(dotted, names).map((p) => `${p.mark} ${p.rest}`)).toEqual(["◐ my.tv foo\\u0007.bar", "✓ my.tv foo\\u0007.bar ×1"]);
    expect(shown([call("mcp__tradingview__chart_set_symbol", "ok")])).toEqual(["✓ tradingview chart_set_symbol ×1"]);
    expect(shown([call("mcp__tradingview", "failed")])).toEqual(["✗ tradingview ×1"]); // no tool part: the server alone (the review)
  });

  it("escapes what the model named, and has nothing to show with no calls", () => {
    expect(shown([call("x\u001b[2J", undefined, "a\rb")])).toEqual(["◐ x\\u001b[2J a␍b"]);
    expect(toolParts([])).toEqual([]);
  });
});

describe("todoRows", () => {
  const list = (...statuses: TodoItem["status"][]): TodoItem[] => statuses.map((status, n) => ({ text: `item ${n}`, status }));
  const shown = (items: TodoItem[], rows: number) => todoRows(items, rows).map((r) => `${r.mark} ${r.text}`.trim());

  it("marks each item: to do, doing in yellow, done in grey", () => {
    expect(todoRows(list("done", "in_progress", "pending"), 5)).toEqual([
      { mark: "☑", text: "item 0", color: "muted" },
      { mark: "◐", text: "item 1", color: "warning" },
      { mark: "☐", text: "item 2" },
    ]);
  });

  it("when short of rows, shows the item in progress and those next to it, then how many more", () => {
    const items = list("done", "done", "done", "in_progress", "pending", "pending", "pending");
    expect(shown(items, 4)).toEqual(["☑ item 2", "◐ item 3", "☐ item 4", "+4 more"]);
    expect(shown(items, 2)).toEqual(["◐ item 3", "+6 more"]);
    expect(shown(items, 1)).toEqual(["◐ item 3"]);
    expect(shown(items, 0)).toEqual([]);
  });

  it("with nothing in progress, centres on the first item not done; near an end, keeps the rows full", () => {
    expect(shown(list("done", "pending", "pending", "pending", "pending"), 3)).toEqual(["☑ item 0", "☐ item 1", "+3 more"]);
    expect(shown(list("done", "done", "done", "done", "in_progress"), 3)).toEqual(["☑ item 3", "◐ item 4", "+3 more"]);
  });

  it("escapes what the model wrote", () => {
    expect(shown([{ text: "a\u001b[2Jb\rc", status: "pending" }], 1)).toEqual(["☐ a\\u001b[2Jb␍c"]);
  });
});

describe("taskRows", () => {
  const now = 1_000_000;
  const task = (over: Partial<Task>): Task =>
    ({
      kind: "subagent",
      id: "t2",
      description: "find the login code",
      task: "In the project, find the login code.",
      model: "anthropic:claude-haiku-5-5",
      background: true,
      state: "running",
      started: now - 12_000,
      output: 1_234,
      cost: 0.0123,
      costUnknown: false,
      lastTool: { name: "read_file", input: { path: "src/auth/oauth.ts" } },
      shown: true,
      messages: [],
      done: Promise.resolve({ state: "done", text: "" }),
      ...over,
    }) as Task;
  const shown = (tasks: Task[], rows = 10) => taskRows(tasks, rows, now).map((r) => `${r.mark} ${r.text}`);

  it("shows a running subagent's number and description, then under it its model, time, tokens, cost and latest tool call", () => {
    expect(shown([task({})])).toEqual(["◐ t2 find the login code", "  ⎿ claude-haiku-5-5 · 12s · ↓ 1.2k tokens · $0.01 · read_file src/auth/oauth.ts"]);
    expect(taskRows([task({})], 2, now)[0]!.color).toBe("warning");
  });

  // Choice D (TUI design pass, Task 10): the status line's `+`, the user's "Same everywhere".
  it("marks a cost with calls of no known price with a `+`, as the status line does", () => {
    expect(shown([task({ cost: 0.42, costUnknown: true })])[1]).toBe("  ⎿ claude-haiku-5-5 · 12s · ↓ 1.2k tokens · $0.42+ · read_file src/auth/oauth.ts");
  });

  it("says when one waits for a place, and marks finished ones as the tool line does, without a tool", () => {
    const rows = taskRows(
      [task({ id: "t1", state: "waiting" }), task({ id: "t3", state: "done", ended: now - 2_000 }), task({ id: "t4", state: "failed", ended: now }), task({ id: "t5", state: "stopped", ended: now })],
      10,
      now,
    );
    expect(rows.filter((_, i) => i % 2 === 0).map((r) => [r.mark, r.color])).toEqual([["◐", "muted"], ["✓", "success"], ["✗", "error"], ["⊘", "muted"]]);
    expect(rows[1]!.text).toBe("⎿ claude-haiku-5-5 · waiting");
    expect(rows[3]!.text).toBe("⎿ claude-haiku-5-5 · 10s · ↓ 1.2k tokens · $0.01");
  });

  // Release 12b plan, step 20 (W76): a writer's state, in the place where a waiting subagent says `waiting`; with no state
  // of its own a running writer's line is any running subagent's.
  it("says a writer's state where a waiting subagent says waiting, each of W76's", () => {
    const states = Object.entries(WRITER_STATES) as [keyof typeof WRITER_STATES, string][];
    for (const [stage, words] of states) {
      expect(taskRows([task({ writes: true, stage })], 10, now)[1]!.text).toBe(`⎿ claude-haiku-5-5 · ${words}`);
    }
    expect(states.map(([, words]) => words)).toEqual([
      "copying the project", "waiting for a container", "starting its container", "waiting for its subagents",
      "waiting for your answer to merge", "waiting to merge", "checking the merge", "writing the merge",
    ]);
    expect(shown([task({ writes: true })])).toEqual(shown([task({})]));
    expect(taskRows([task({ writes: true, state: "waiting" })], 10, now)[1]!.text).toBe("⎿ claude-haiku-5-5 · waiting");
  });

  // Release 12b plan, step 24: a writer's own subagent is shown under it, indented two spaces, running ones first among
  // them too, whatever order they started in among the lead's.
  it("shows a writer's own subagents under it, indented, running ones first", () => {
    const tasks = [
      task({ id: "t1", writes: true }),
      task({ id: "t2" }),
      task({ id: "t3", parent: "t1", state: "done", ended: now }),
      task({ id: "t4", parent: "t1" }),
    ];
    expect(shown(tasks).map((r) => r.replace(/ · .*/, ""))).toEqual([
      "◐ t1 find the login code", "  ⎿ claude-haiku-5-5",
      "  ◐ t4 find the login code", "    ⎿ claude-haiku-5-5",
      "  ✓ t3 find the login code", "    ⎿ claude-haiku-5-5",
      "◐ t2 find the login code", "  ⎿ claude-haiku-5-5",
    ]);
  });

  it("puts running ones first, leaves out those taken off the panel, and says how many more do not fit", () => {
    const tasks = [task({ id: "t1", state: "done", ended: now }), task({ id: "t2" }), task({ id: "t3" }), task({ id: "t4", shown: false, state: "done", ended: now })];
    expect(shown(tasks).filter((r) => !r.startsWith(" ")).map((r) => r.split(" ")[1])).toEqual(["t2", "t3", "t1"]);
    expect(shown(tasks, 4)).toEqual([...shown(tasks).slice(0, 2), "  +2 more"]);
    expect(shown(tasks, 1)).toEqual(["  +3 more"]);
  });

  // Release 8c plan, choice 68 and Task 18: an MCP call names its server and its tool as the server gives them, escaped;
  // without the window's names, the safe server and the full name's tool part.
  it("names a latest MCP call by its server and tool as the server gives them", () => {
    const mcp = task({ lastTool: { name: "mcp__my_tv__foo_bar", input: { x: 1 } } });
    const names = (full: string) => (full === "mcp__my_tv__foo_bar" ? { server: "my.tv", tool: "foo\u0007.bar" } : { server: "?", tool: "?" });
    expect(taskRows([mcp], 10, now, names)[1]!.text).toBe("⎿ claude-haiku-5-5 · 12s · ↓ 1.2k tokens · $0.01 · my.tv foo\\u0007.bar");
    expect(taskRows([mcp], 10, now)[1]!.text).toBe("⎿ claude-haiku-5-5 · 12s · ↓ 1.2k tokens · $0.01 · my_tv foo_bar");
  });

  it("escapes what the model wrote, and keeps a description to its first line", () => {
    expect(shown([task({ description: "a\u001b[2Jb\nsecond line", lastTool: { name: "read_file", input: { path: "x\ry" } } })])).toEqual(["◐ t2 a\\u001b[2Jb", "  ⎿ claude-haiku-5-5 · 12s · ↓ 1.2k tokens · $0.01 · read_file x␍y"]);
  });

  // Background commands plan, choice 18: a command's rows; one that ended with no exit code shows the running row's
  // shape, its mark saying how it ended (Task 9).
  const command = (over: Partial<CommandTask>): Task =>
    ({ kind: "command", id: "t4", command: "npm run dev\nnext", background: true, state: "running", started: now - 12_000, shown: true, ...over }) as Task;

  it("shows a command by its first line, then shell, its exit code once it ended with one, and its time", () => {
    expect(shown([command({})])).toEqual(["◐ t4 npm run dev", "  ⎿ shell · 12s"]);
    expect(shown([command({ state: "done", code: 0, signal: null, ended: now - 2_000 })])).toEqual(["✓ t4 npm run dev", "  ⎿ shell · exit code 0 · 10s"]);
    expect(shown([command({ state: "stopped", stoppedBy: "user", ended: now - 2_000 })])).toEqual(["⊘ t4 npm run dev", "  ⎿ shell · 10s"]);
    expect(shown([command({ state: "failed", code: null, signal: "SIGKILL", ended: now - 2_000 })])).toEqual(["✗ t4 npm run dev", "  ⎿ shell · 10s"]);
  });

  // Release 12c plan, step 19: a Claude Code task's row names it with W91 where the model goes, and its cost as W102:
  // a plan task's `plan` alone until Claude Code reports a figure, then `plan · list {dollars}` (answers.md item
  // 47); a key task's dollars as today, with `+` when not reported.
  describe("a Claude Code task's row", () => {
    const claude = (model: string, over: Partial<Task> = {}) =>
      task({ model, claude: model.startsWith("claude-code-api") ? "key" : "plan", cost: 0, ...over } as Partial<Task>);
    const ended = { state: "done", ended: now - 2_000 } as const;

    it("names each of the four forms with W91, waiting, running and ended", () => {
      const names = [
        ["claude-code", "Claude Code"],
        ["claude-code:opus", "Claude Code (opus)"],
        ["claude-code-api", "Claude Code on the API key"],
        ["claude-code-api:opus", "Claude Code on the API key (opus)"],
      ] as const;
      for (const [model, name] of names) {
        const cost = model.startsWith("claude-code-api") ? "$0.00" : "plan";
        expect(taskRows([claude(model, { state: "waiting" })], 10, now)[1]!.text).toBe(`⎿ ${name} · waiting`);
        expect(taskRows([claude(model)], 10, now)[1]!.text).toBe(`⎿ ${name} · 12s · ↓ 1.2k tokens · ${cost} · read_file src/auth/oauth.ts`);
        expect(taskRows([claude(model, ended)], 10, now)[1]!.text).toBe(`⎿ ${name} · 10s · ↓ 1.2k tokens · ${cost}`);
      }
    });

    // The figure as Tasks marks it reported (step 19's review, answers.md item 48), so a reported $0 is shown too.
    it("shows a plan task's cost as plan alone until a figure is reported, then plan · list {dollars}", () => {
      expect(taskRows([claude("claude-code", ended)], 10, now)[1]!.text).toBe("⎿ Claude Code · 10s · ↓ 1.2k tokens · plan");
      expect(taskRows([claude("claude-code", { ...ended, cost: 0.4213, listReported: true })], 10, now)[1]!.text).toBe(
        "⎿ Claude Code · 10s · ↓ 1.2k tokens · plan · list $0.42",
      );
      expect(taskRows([claude("claude-code:opus", { cost: 1.5, listReported: true })], 10, now)[1]!.text).toBe(
        "⎿ Claude Code (opus) · 12s · ↓ 1.2k tokens · plan · list $1.50 · read_file src/auth/oauth.ts",
      );
      expect(taskRows([claude("claude-code", { ...ended, listReported: true })], 10, now)[1]!.text).toBe(
        "⎿ Claude Code · 10s · ↓ 1.2k tokens · plan · list $0.00",
      );
    });

    it("shows a key task's dollars as today, with a + when its cost was not reported", () => {
      expect(taskRows([claude("claude-code-api", { ...ended, cost: 0.4213 })], 10, now)[1]!.text).toBe(
        "⎿ Claude Code on the API key · 10s · ↓ 1.2k tokens · $0.42",
      );
      expect(taskRows([claude("claude-code-api:opus", { ...ended, state: "failed", costUnknown: true })], 10, now)[1]!.text).toBe(
        "⎿ Claude Code on the API key (opus) · 10s · ↓ 1.2k tokens · $0.00+",
      );
    });
  });

  it("counts a command in the +N more of a panel too short for every row", () => {
    const tasks = [task({ id: "t1" }), command({ id: "t2" }), command({ id: "t3" })];
    expect(shown(tasks, 4)).toEqual(["◐ t1 find the login code", expect.stringContaining("⎿ claude-haiku-5-5"), "  +2 more"]);
  });
});

// TUI design pass, Task 2: a styled line as classic mode prints it. chalk at level 3 (24-bit colour) for the tests that
// look at colours, so the band's hex is drawn as it is.
describe("Printed", () => {
  const mounted: ReturnType<typeof render>[] = [];
  afterEach(() => {
    for (const app of mounted.splice(0)) app.unmount();
  });
  const plain = (s: string) => s.replace(/\u001b\[[\d;]*m/g, "");
  const within = (row: string, open: string, close: string) =>
    [...row.matchAll(new RegExp(`\\u001b\\[${open}m(.*?)\\u001b\\[${close}m`, "g"))].map((m) => plain(m[1]!)).join("");
  const print = (line: Line, columns: number, look?: Look) => {
    const app = render(look ? <ThemeContext value={{ look, palette: palette(look) }}><Printed line={line} columns={columns} /></ThemeContext> : <Printed line={line} columns={columns} />);
    mounted.push(app);
    return app.lastFrame()!.split("\n");
  };
  const coloured = <T,>(run: () => T): T => {
    const level = chalk.level;
    chalk.level = 3;
    try {
      return run();
    } finally {
      chalk.level = level;
    }
  };

  it("prints a line without styles as before: its text in its colour", () => {
    expect(print({ text: "the quick\nbrown fox", color: "error" }, 10)).toEqual(["the quick", "brown fox"]);
  });

  // Task 2's review: an empty line is one row, as Task 3's gaps and a message's band lines need.
  it("prints an empty line as one row, a band one padded with the band colour", () =>
    coloured(() => {
      const items = [{ id: 1, text: "a" }, { id: 2, text: "" }, { id: 3, text: "b" }];
      const app = render(<Static items={items}>{(l) => <Printed key={l.id} line={l} columns={6} />}</Static>);
      mounted.push(app);
      expect(app.lastFrame()!.split("\n").map(plain).slice(0, 3)).toEqual(["a", "", "b"]);
      const band = print({ text: "", band: true }, 6);
      expect(band.map(plain)).toEqual(["      "]);
      expect(band[0]!.startsWith("\u001b[48;2;42;42;42m")).toBe(true);
    }));

  // Choice P3: the lead in a box of its own, the rest in a box beside it that wraps, so the rows are the full screen's.
  it("prints an indented line in a row box, wrapping as full screen does at 50 and 100 columns", () => {
    const reply = `● ${Array.from({ length: 30 }, () => "word").join(" ")}`;
    for (const columns of [50, 100]) {
      const rows = new Rows(columns);
      rows.add([{ text: reply, indent: 2 }]);
      const full = Array.from({ length: rows.total }, (_, i) => rows.row(i).text.trimEnd());
      expect(print({ text: reply, indent: 2 }, columns)).toEqual(full);
    }
    expect(print({ text: "› one\nabc defgh ij", indent: 2 }, 10)).toEqual(["› one", "  abc", "  defgh ij"]);
  });

  it("pads a band line to the width with the band colour, and draws its spans", () =>
    coloured(() => {
      const shown = print({ text: "hi there", band: true, styles: [{ start: 3, end: 8, bold: true }] }, 12);
      expect(shown.map(plain)).toEqual(["hi there    "]);
      expect(shown[0]!.startsWith("\u001b[48;2;42;42;42m")).toBe(true); // the dark look's band, #2a2a2a (theme.ts)
      expect(within(shown[0]!, "1", "22")).toBe("there");
    }));

  // The user's choice (2026-11-16, "Struck through"): a strikethrough is a style, printed as bold is, kept without colour.
  it("prints a struck span on each row it wraps to, without colour too", () =>
    coloured(() => {
      const line: Line = { text: "● the quick brown", indent: 2, styles: [{ start: 6, end: 17, strike: true }] };
      const shown = print(line, 12, { light: false, color: false, full: false });
      // Ink keeps the struck space it breaks the row at, at the first row's end.
      expect(shown.map(plain)).toEqual(["● the quick ", "  brown"]);
      expect(shown.map((r) => within(r, "9", "29"))).toEqual(["quick ", "brown"]);
    }));

  it("drops the spans' colours and the band without colour, and keeps bold (the theme's look)", () =>
    coloured(() => {
      const line: Line = { text: "ab", band: true, styles: [{ start: 0, end: 1, color: "red", bg: "blue", bold: true }] };
      expect(within(print(line, 6)[0]!, "31", "39")).toBe("a");
      const none = print(line, 6, { light: false, color: false, full: false })[0]!;
      expect(none).not.toMatch(/\u001b\[(3|4)\d/);
      expect(within(none, "1", "22")).toBe("a");
      expect(plain(none)).toBe("ab");
    }));

  // Task 7's review, the user's choice (2026-11-13, "Expand first-row tabs"): the terminal skips a raw tab's cells without
  // painting the background, so a tab under a background on a line's first row is printed as the spaces to its stop, as
  // full screen draws it; a tab after the first row's end, or with no background, or without colour, stays a tab.
  const TINT = "48;2;67;33;36"; // the dark look's delete tint, #432124 (theme.ts)
  const tinted = (text: string, color?: Colour): Line => {
    let start = 0;
    const styles = text.split("\n").map((l) => {
      const s = { start, end: Math.min(start + l.length + 1, text.length), bg: "#432124" as const, ...(color ? { color } : {}) };
      start = s.end;
      return s;
    });
    return { text, styles };
  };
  const fullRows = (line: Line, columns: number) => {
    const rows = new Rows(columns);
    rows.add([line]);
    return Array.from({ length: rows.total }, (_, i) => rows.row(i).text);
  };

  // A line with no lead is laid out at the terminal's width, ink-testing-library's 100 columns, as the App's are at its
  // own (`columns`, Ink's useWindowSize).
  it("prints a tab under a background on a line's first row as the spaces to its stop, as full screen draws it", () =>
    coloured(() => {
      const line = tinted("- \tone\n- \t\ttwo");
      const shown = print(line, 100);
      expect(shown.map(plain)).toEqual(["-       one", "-               two"]);
      expect(shown.map(plain)).toEqual(fullRows(line, 100));
      expect(shown.map((r) => within(r, TINT, "49"))).toEqual(["-       one", "-               two"]); // tinted, spaces too
      expect(shown.join("")).not.toContain("\t");
      // An indented line's text counts its columns from the box after its lead (choice P3), as full screen does.
      const indented = { ...tinted("● \tone"), indent: 2 };
      expect(print(indented, 30).map(plain)).toEqual(fullRows(indented, 30).map((r) => r.trimEnd()));
      expect(print(indented, 30).map(plain)).toEqual(["●         one"]);
    }));

  // A tab after the first row is left to Ink: a Text that wraps goes through wrap-ansi, which turns every tab into the
  // spaces to a stop counted from its line's start, not its row's (wrap-ansi 10.0.2, expandTabs), inside the run's
  // background. So it is painted, at its own stop: "end" then 3 spaces (to column 104 of the line), where full screen draws
  // 5 (to column 8 of the row).
  it("leaves a tab after a line's first row to Ink, and one without a background or without colour as a tab", () =>
    coloured(() => {
      const long = `- \t${"word ".repeat(18)}end\tx`; // at 100 columns "end" goes to the second row, the tab after it
      const first = `-       ${"word ".repeat(18)}`;
      expect(fullRows(tinted(long), 100)).toEqual([first, "end     x"]);
      const shown = print(tinted(long), 100);
      expect(shown.map((r) => within(r, TINT, "49"))).toEqual([first, "end   x"]);
      expect(print({ text: "- \tone", styles: [{ start: 0, end: 6, color: "red" }] }, 100).join("")).toContain("\t");
      expect(print(tinted("- \tone"), 100, { light: false, color: false, full: false }).join("")).toContain("\t");
    }));

  // Task 16's code review: a band line's tabs on its first row are printed as the spaces to their stop, with colour and
  // without, styled or not, as the terminal skips a raw tab's cells and Ink counts a tab as no column, which pushed the
  // band's row past the screen's edge; a band from a column has its lead alone in the plain box and its tabs on the
  // band, their stops counted from there, as full screen counts them from the indent. The text keeps its tabs.
  it("prints a band line's first-row tabs as the spaces to their stop, a band from a column's after its lead", () =>
    coloured(() => {
      const lines: [Line, string][] = [
        [{ text: "  \tif x {", band: true, bandFrom: 2, indent: 2 }, `  ${" ".repeat(8)}if x {`],
        [{ text: "  \t\tfmt.Println(1)", band: true, bandFrom: 2, indent: 2 }, `  ${" ".repeat(16)}fmt.Println(1)`],
        [{ text: "● \t}", band: true, bandFrom: 2, indent: 2, styles: [{ start: 0, end: 2, color: "blue" }] }, `● ${" ".repeat(8)}}`],
        [{ text: "\tx", band: true }, `${" ".repeat(8)}x`],
      ];
      for (const look of [undefined, { light: false, color: false, full: false }]) {
        for (const [line, drawn] of lines) {
          const shown = print(line, 40, look);
          expect(shown.map((r) => plain(r).trimEnd())).toEqual([drawn]);
          expect(shown.map((r) => plain(r).trimEnd())).toEqual(fullRows(line, 40).map((r) => r.trimEnd()));
          expect(plain(shown[0]!).length).toBeLessThanOrEqual(40);
          expect(shown.join("")).not.toContain("\t");
        }
      }
      const banded = print(lines[0]![0], 40)[0]!;
      expect(plain(banded.slice(0, banded.indexOf("\u001b[48;2;42;42;42m")))).toBe("  "); // the lead plain, the tab on the band
    }));

  // PR 21's review: a band line's tabs on its later wrapped rows too are printed as the spaces to their stop, counted
  // from their row's start, and each row starts where full screen's does, so the digits after a tab go to a row of
  // their own and do not run past the edge Ink measured. The text keeps its tabs.
  it("prints a band line's tabs on every wrapped row as full screen draws them", () =>
    coloured(() => {
      const cases: [Line, number][] = [
        [{ text: "1234567890 x\t01234567", band: true }, 12],
        [{ text: "  1234567890 x\t01234567", band: true, bandFrom: 2, indent: 2 }, 14],
        [{ text: "ab\tcd 1234567890 x\t0123", band: true }, 12],
      ];
      for (const look of [undefined, { light: false, color: false, full: false }]) {
        for (const [line, columns] of cases) {
          const shown = print(line, columns, look);
          expect(shown.map((r) => plain(r).trimEnd())).toEqual(fullRows(line, columns).map((r) => r.trimEnd()));
          for (const r of shown) expect(plain(r).length).toBeLessThanOrEqual(columns);
          expect(shown.join("")).not.toContain("\t");
        }
      }
      expect(print(cases[0]![0], 12).map((r) => plain(r).trimEnd())).toEqual(["1234567890 x", "", "01234567"]);
    }));

  // Task 17's captures, the user's choice (2026-11-16, "Fix it"): a word that ends exactly at the row's edge, the space
  // after it in no row's room, leaves the next row starting under the text, as full screen draws it, not a column
  // further in: prose, a reply's line, a list item, a quote, your message's band line.
  it("starts the row after a word ending at the edge under the text, as full screen does", () => {
    // A line with no lead wraps at the terminal's own width, ink-testing-library's 100 columns.
    const cases: [Line, number, string[]][] = [
      [{ text: `${"a".repeat(100)} bbb` }, 100, ["a".repeat(100), "bbb"]],
      [{ text: "● aaaaaaaa bbb", indent: 2 }, 10, ["● aaaaaaaa", "  bbb"]],
      [{ text: "  • aaaaaa bbb", indent: 4 }, 10, ["  • aaaaaa", "    bbb"]],
      [{ text: "│ aaaaaaaa bbb", indent: 2 }, 10, ["│ aaaaaaaa", "  bbb"]],
      [{ text: "› aaaaaaaa bbb", band: true, indent: 2 }, 10, ["› aaaaaaaa", "  bbb"]],
    ];
    for (const [line, columns, drawn] of cases) {
      expect(fullRows(line, columns).map((r) => r.trimEnd())).toEqual(drawn);
      expect(print(line, columns).map((r) => r.trimEnd())).toEqual(drawn);
    }
  });

  // Task 7's re-check: the spans are stepped through by their starts, but laid in their own order, a later over an earlier,
  // so the red span given second lies over the green one inside it.
  it("lays a later span over an earlier one that starts after it", () =>
    coloured(() => {
      const row = print({ text: "abcdefghij", styles: [{ start: 2, end: 5, color: "green" }, { start: 0, end: 10, color: "red" }] }, 100)[0]!;
      expect(within(row, "31", "39")).toBe("abcdefghij");
      expect(row).not.toContain("\u001b[32m");
    }));

  // Task 7's review: an edit's preview has a span for each of its lines, so a long one has thousands. A character's style
  // is found by stepping through the spans, not by looking at every span for every character: the spans' fields read
  // grow with the text, where the quadratic way read 2 or more for each span at each character (about 2,000,000 here).
  it("finds each character's spans by stepping through them, not by reading every span for each", () =>
    coloured(() => {
      const n = 300;
      const text = Array.from({ length: n }, (_, k) => `- line ${k}`).join("\n");
      let reads = 0;
      let start = 0;
      const styles = text.split("\n").map((l, k) => {
        const s = { start, end: Math.min(start + l.length + 1, text.length), color: k % 2 ? ("green" as const) : ("red" as const) };
        start = s.end;
        return new Proxy(s, { get: (t, key) => (reads++, t[key as keyof typeof t]) });
      });
      const shown = print({ text, styles }, 100);
      expect(shown.map(plain)).toEqual(text.split("\n"));
      expect(within(shown[0]!, "31", "39")).toBe("- line 0");
      expect(within(shown[299]!, "32", "39")).toBe("- line 299");
      expect(reads).toBeLessThan(20 * (text.length + n));
    }));
});

// Clickable links plan, Task 3: classic mode prints a link span as an OSC 8 link, its id the said line's (`at`) and the
// address's start; Ink's wrap-ansi reopens it on each row it wraps to. chalk at level 3, as above. A line with no lead
// wraps at the box it is in, here one `columns` wide, as the App's are at the terminal's width.
describe("Printed's links", () => {
  const mounted: ReturnType<typeof render>[] = [];
  afterEach(() => {
    for (const app of mounted.splice(0)) app.unmount();
  });
  const CLOSE = "\u001b]8;;\u0007";
  const plain = (s: string) => s.replace(/\u001b\[[\d;]*m/g, "").replace(/\u001b\]8;[^\u0007]*\u0007/g, "");
  const within = (row: string, open: string, close: string) =>
    [...row.matchAll(new RegExp(`\\u001b\\[${open}m(.*?)\\u001b\\[${close}m`, "g"))].map((m) => plain(m[1]!)).join("");
  const linksIn = (row: string) =>
    [...row.matchAll(/\u001b\]8;id=([^;]*);([^\u0007]*)\u0007(.*?)\u001b\]8;;\u0007/g)].map((m) => ({
      id: m[1],
      url: m[2],
      text: plain(m[3]!),
    }));
  const opens = (row: string) => linksIn(row).map(({ id, url }) => ({ id, url })); // without the text inside
  const rowsOf = (shown: string[]) => shown.map((r) => plain(r).trimEnd());
  const BLUE = "38;2;66;120;222"; // #4278de, the accent in both looks (theme.ts)
  const ON: Look = { light: false, color: true, full: true, links: true };
  const OFF: Look = { light: false, color: true, full: true };
  const print = (line: Line, columns: number, look: Look, at?: number) => {
    const app = render(
      <ThemeContext value={{ look, palette: palette(look) }}>
        <Box width={columns}>
          <Printed line={line} columns={columns} {...(at === undefined ? {} : { at })} />
        </Box>
      </ThemeContext>,
    );
    mounted.push(app);
    return app.lastFrame()!.split("\n");
  };
  const coloured = <T,>(run: () => T): T => {
    const level = chalk.level;
    chalk.level = 3;
    try {
      return run();
    } finally {
      chalk.level = level;
    }
  };

  it("prints a wrapped address with an open of the line's id on each row, and a close, the text after it outside", () =>
    coloured(() => {
      const address = `https://example.com/${"a".repeat(27)}`; // 47 characters: 3 rows at 20 columns
      const line = screen({ text: `${address} after` });
      const shown = print(line, 20, ON, 7);
      expect(rowsOf(shown)).toEqual(["https://example.com/", "a".repeat(20), `${"a".repeat(7)} after`]);
      for (const row of shown) expect(opens(row)).toEqual([{ id: "7-0", url: address }]);
      expect(shown.flatMap(linksIn).map((l) => l.text).join("")).toBe(address);
      expect(plain(shown[2]!.slice(shown[2]!.lastIndexOf(CLOSE))).trimEnd()).toBe(" after");
      expect(within(shown[0]!, BLUE, "39")).toBe("https://example.com/");
      // Links off: the frame of the line with no span at all, as today.
      expect(print(line, 20, OFF, 7)).toEqual(print({ text: line.text }, 20, OFF, 7));
    }));

  it("links both rows of a link's text broken at a space at the row's edge (edgeSpaces)", () =>
    coloured(() => {
      const line: Line = {
        text: "aaaaaaaaaa bbb",
        styles: [
          { start: 0, end: 14, underline: true },
          { start: 0, end: 14, link: "https://x.y" },
        ],
      };
      const shown = print(line, 10, ON);
      expect(rowsOf(shown)).toEqual(["aaaaaaaaaa", "bbb"]);
      expect(shown.map(linksIn)).toEqual([
        [{ id: "0-0", url: "https://x.y", text: "aaaaaaaaaa" }],
        [{ id: "0-0", url: "https://x.y", text: "bbb" }],
      ]);
    }));

  it("links each row of an address on a band line with a tab, broken into rows here (rowsAt)", () =>
    coloured(() => {
      const line = screen({ text: "\thttps://example.com/abc", band: true });
      const shown = print(line, 12, ON);
      // The address goes to a row of its own after the tab, then is cut across two, as full screen draws it.
      const full = new Rows(12);
      full.add([line]);
      expect(rowsOf(shown)).toEqual(Array.from({ length: full.total }, (_, i) => full.row(i).text.trimEnd()));
      expect(rowsOf(shown)).toEqual(["", "https://exam", "ple.com/abc"]);
      expect(linksIn(shown[0]!)).toEqual([]);
      for (const row of shown.slice(1)) expect(opens(row)).toEqual([{ id: "0-1", url: "https://example.com/abc" }]);
      expect(shown.flatMap(linksIn).map((l) => l.text).join("")).toBe("https://example.com/abc");
    }));

  // The review's finding 2, in classic: Ink cuts the line itself (cli-truncate), which puts the … after the link's
  // close, in the run's style, as any styled run cut there is: so blue but not linked.
  it("prints a cut one-line entry's … after its link's close, in the run's blue", () =>
    coloured(() => {
      const shown = print(screen({ text: "x https://example.com/a", oneLine: true }), 10, ON);
      expect(plain(shown[0]!)).toBe("x https:/…");
      expect(linksIn(shown[0]!)).toEqual([{ id: "0-2", url: "https://example.com/a", text: "https:/" }]);
      expect(shown[0]!.slice(shown[0]!.lastIndexOf(CLOSE))).toContain("…");
      expect(within(shown[0]!, BLUE, "39")).toBe("https:/…");
    }));
});

// TUI design pass, Task 3: the blocks and markers describe gives a message's lines, in the dark full look's colours.
describe("describe's blocks and markers", () => {
  const P = palette({ light: false, color: true, full: true });
  const accent = { start: 0, end: 2, color: P.accent };
  const W = textWidth(100, true); // the columns a reply's markdown is laid out for (Task 16)

  it("gives your message as three band lines, `› ` and its text in the middle, a block from the first, later lines indented", () => {
    const typed: Message = { role: "user", parts: [{ type: "text", text: "one\ntwo" }] };
    expect(describeMessage(typed, P, W)).toEqual([
      { text: "", band: true, block: true },
      { text: "› one\ntwo", band: true, indent: 2 },
      { text: "", band: true },
    ]);
  });

  // Task 16: drawn as markdown, each line of the source a line, the later ones two spaces in, under the first's text.
  it("starts a reply with `● ` in the accent colour, indented under its first word, a block", () => {
    const answer: Message = { role: "assistant", parts: [{ type: "text", text: "Done.\nAll of it." }] };
    expect(describeMessage(answer, P, W)).toEqual([
      { text: "● Done.", styles: [accent], indent: 2, block: true },
      { text: "  All of it.", indent: 2 },
    ]);
    // A reply that draws nothing is `● ` alone, as before Task 16.
    const empty: Message = { role: "assistant", parts: [{ type: "text", text: "" }] };
    expect(describeMessage(empty, P, W)).toEqual([{ text: "● ", styles: [accent], indent: 2, block: true }]);
  });

  // Choice P2: the dot is the accent colour on every call row, as a printed row cannot change; its result row says how it
  // went, and is no block.
  it("starts a call row with `● ` in the accent colour, its name and detail in the text colour, a block; its result row no block", () => {
    const call = { type: "tool_call" as const, id: "c", name: "read_file", input: { path: "a.txt" } };
    expect(callRow(call, P)).toEqual({ text: "● read_file a.txt", styles: [accent], oneLine: true, block: true });
    expect(resultRow({ type: "tool_result", callId: "c", output: "x", isError: false })).toEqual({ text: "  ⎿ ok", color: "muted", oneLine: true });
    const asked: Message = { role: "assistant", parts: [call] };
    expect(describeMessage(asked, P, W)).toEqual([callRow(call, P)]);
  });

  // As say() and an opened folded row space lines: a gap before each block, none first, none after an empty line.
  it("puts one empty line before each block, none before the first line and none after an empty one", () => {
    const block = (text: string): Line => ({ text, block: true });
    const texts = (ls: Line[]) => ls.map((l) => l.text);
    expect(texts(gapped([block("a"), { text: "  ⎿ ok" }, block("b")], null))).toEqual(["a", "  ⎿ ok", "", "b"]);
    expect(texts(gapped([block("a")], { text: "before" }))).toEqual(["", "a"]);
    expect(texts(gapped([block("a"), { text: "" }, block("b")], { text: "" }))).toEqual(["a", "", "b"]);
    // An empty band line is part of your message, not a gap (Task 3's code review).
    expect(texts(gapped([block("a")], { text: "", band: true }))).toEqual(["", "a"]);
  });

  // Task 3's code review: a notice's later rows line up after its `● `, as a reply's do, and its own spans move with its
  // text, after the dot's.
  it("indents a notice's later rows under its text, and keeps its own spans after the dot's", () => {
    const shown = notice({ text: "ab", color: "muted", styles: [{ start: 0, end: 1, bold: true }] }, P);
    expect(shown).toEqual({ text: "● ab", color: "muted", styles: [{ start: 0, end: 2, color: P.muted }, { start: 2, end: 3, bold: true }], indent: 2, block: true });
    const long = notice({ text: Array.from({ length: 12 }, () => "word").join(" "), color: "muted" }, P);
    const rows = new Rows(30);
    rows.add([long]);
    const full = Array.from({ length: rows.total }, (_, i) => rows.row(i).text.trimEnd());
    expect(full.length).toBeGreaterThan(1);
    expect(full.slice(1).every((r) => r.startsWith("  word"))).toBe(true);
  });
});

// Background commands plan, choice 19: what a wake reads, subagents first, whatever the order they ended in.
describe("names", () => {
  it("names one or several answers, then one or several commands' output", () => {
    expect(names([{ id: "t3", kind: "subagent" }])).toBe("t3's answer");
    expect(names(["t2", "t3", "t4"].map((id) => ({ id, kind: "subagent" as const })))).toBe("t2, t3 and t4's answers");
    expect(names([{ id: "t4", kind: "command" }])).toBe("t4's output");
    const mixed = [
      { id: "t4", kind: "command" as const },
      { id: "t2", kind: "subagent" as const },
      { id: "t5", kind: "command" as const },
      { id: "t3", kind: "subagent" as const },
    ];
    expect(names(mixed)).toBe("t2 and t3's answers and t4 and t5's output");
  });
});
