import { describe, expect, it } from "vitest";
import { parseCost } from "../../src/core/budgetText.js";
import { AUTH_STATUS_ARGS, runArgs, type TaskKind } from "../../src/workers/claudeArgs.js";

// Release 12c plan, step 3: the options of a Claude Code run, as Parts A and D of the design's checks ran them, and the
// sign-in check's (check-d2-auth.mjs, line 16, in the design notes).

const START = [
  "-p", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--restricted",
  "--strict-mcp-config", "--permission-prompts", "none",
];
const TOOLS: Record<TaskKind, string> = {
  reader: "Read,Glob,Grep",
  hostWriter: "Read,Glob,Grep,Write,Edit",
  boxWriter: "Read,Glob,Grep,Write,Edit,Bash",
};
const KINDS = Object.keys(TOOLS) as TaskKind[];

describe("runArgs", () => {
  for (const kind of KINDS) {
    const tools = ["--tools", TOOLS[kind], "--allowed-tools", TOOLS[kind]];

    it(`gives a ${kind} its exact list, with no model and no cap`, () => {
      expect(runArgs({ kind, task: "Read a.txt" })).toEqual([...START, ...tools, "--", "Read a.txt"]);
    });

    it(`gives a ${kind} its exact list with a model`, () => {
      expect(runArgs({ kind, task: "t", model: "opus" })).toEqual([...START, ...tools, "--model", "opus", "--", "t"]);
    });

    it(`gives a ${kind} its exact list with a cap`, () => {
      expect(runArgs({ kind, task: "t", cap: parseCost("0.05", "cap") })).toEqual([
        ...START, ...tools, "--max-budget-usd", "0.05", "--", "t",
      ]);
    });

    it(`gives a ${kind} its exact list with a model and a cap`, () => {
      expect(runArgs({ kind, task: "t", model: "claude-sonnet-5", cap: parseCost("2", "cap") })).toEqual([
        ...START, ...tools, "--model", "claude-sonnet-5", "--max-budget-usd", "2", "--", "t",
      ]);
    });
  }

  it("puts the task last, after --, even when it starts with --", () => {
    for (const task of ["--bare", "--", "-p", "--model x"]) {
      const args = runArgs({ kind: "reader", task, model: "opus", cap: parseCost("1", "cap") });
      expect(args.at(-1)).toBe(task);
      expect(args.at(-2)).toBe("--");
      expect(args.indexOf("--")).toBe(args.length - 2);
    }
  });

  it("writes the cap as an exact decimal of the budget's whole units", () => {
    for (const text of ["0.3", "0.21", "1.1", "12", "0.000001", "123456.789012"]) {
      const cap = parseCost(text, "cap");
      expect(runArgs({ kind: "reader", task: "t", cap }).at(-3)).toBe(text);
    }
    // Any number of units, the largest held exactly included, is written so it reads back as the same units, with no
    // exponent and no trailing zero.
    for (const cap of [1, 7, 999_999, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - 1]) {
      const written = runArgs({ kind: "reader", task: "t", cap }).at(-3)!;
      expect(written).toMatch(/^\d+(\.\d*[1-9])?$/);
      expect(parseCost(written, "cap")).toBe(cap);
    }
  });

  it("writes a cap of zero units as 0", () => {
    expect(runArgs({ kind: "reader", task: "t", cap: 0 }).at(-3)).toBe("0");
  });

  it("refuses a cap that is not a whole number of units of zero or more, as a caller's mistake", () => {
    for (const cap of [0.5, -5, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      expect(() => runArgs({ kind: "reader", task: "t", cap })).toThrow(/^the cap must be a whole number of units/);
    }
  });

  it("never holds --bare or a skip-safety option", () => {
    for (const kind of KINDS) {
      for (const args of [runArgs({ kind, task: "t" }), runArgs({ kind, task: "t", model: "m", cap: 1 })]) {
        expect(args.slice(0, -1)).not.toContain("--bare");
        expect(args.slice(0, -1).filter((a) => /dangerous|skip/i.test(a))).toEqual([]);
      }
    }
  });

  it("gives a new list each time", () => {
    const one = runArgs({ kind: "reader", task: "t" });
    one.push("changed");
    expect(runArgs({ kind: "reader", task: "t" })).not.toContain("changed");
  });
});

describe("AUTH_STATUS_ARGS", () => {
  it("is exactly auth status --json", () => {
    expect(AUTH_STATUS_ARGS).toEqual(["auth", "status", "--json"]);
  });
});
