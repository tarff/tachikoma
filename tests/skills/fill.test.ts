import { describe, expect, it } from "vitest";
import { addArguments, fill, type FillValues } from "../../src/skills/fill.js";

// Filling in a skill's text (release 10 plan, step 6; the design's "Arguments" paragraph): one piece of text at a time,
// in one pass.
const values: FillValues = {
  args: "",
  names: [],
  skillDir: "/skills/review",
  sessionId: "session-1",
  projectDir: "/work",
  effort: "high",
};
const run = (piece: string, more: Partial<FillValues> = {}) => fill(piece, { ...values, ...more });

describe("fill", () => {
  it("puts the arguments as typed in place of $ARGUMENTS", () => {
    expect(run("Review: $ARGUMENTS.", { args: 'src/a.ts "two words"' })).toEqual({
      text: 'Review: src/a.ts "two words".',
      used: true,
    });
  });

  it("puts the nth argument, counted from 0, in place of $ARGUMENTS[n]", () => {
    expect(run("$ARGUMENTS[1] then $ARGUMENTS[0]", { args: "first second" })).toEqual({
      text: "second then first",
      used: true,
    });
  });

  it("puts the nth argument, counted from 0, in place of $n", () => {
    expect(run("$1 then $0", { args: "first second" })).toEqual({ text: "second then first", used: true });
  });

  it("puts the argument at a name's place in the arguments field in place of $name", () => {
    expect(run("Fix $issue in $branch, not $issues.", { args: "42 main", names: ["issue", "branch"] })).toEqual({
      text: "Fix 42 in main, not $issues.",
      used: true,
    });
  });

  it("keeps words in quotes together as one argument", () => {
    expect(run("[$0] [$1] [$2]", { args: 'a "hello world" c' })).toEqual({ text: "[a] [hello world] [c]", used: true });
  });

  it("leaves a missing $2 as written", () => {
    expect(run("$0 $2 $ARGUMENTS[2]", { args: "only" })).toEqual({ text: "only $2 $ARGUMENTS[2]", used: true });
  });

  it("makes a missing named argument empty", () => {
    expect(run("[$file] [$mode]", { args: "a.ts", names: ["file", "mode"] })).toEqual({ text: "[a.ts] []", used: true });
  });

  it("keeps \\$ as a dollar sign and fills nothing after it", () => {
    expect(run("\\$ARGUMENTS \\$0 costs \\$5 in \\${CLAUDE_SKILL_DIR}", { args: "x" })).toEqual({
      text: "$ARGUMENTS $0 costs $5 in ${CLAUDE_SKILL_DIR}",
      used: false,
    });
  });

  it.each([
    ["${CLAUDE_SKILL_DIR}/scripts/run.sh", "/skills/review/scripts/run.sh"],
    ["session ${CLAUDE_SESSION_ID}", "session session-1"],
    ["in ${CLAUDE_PROJECT_DIR}", "in /work"],
    ["effort ${CLAUDE_EFFORT}", "effort high"],
  ])("fills in %s", (piece, text) => {
    expect(run(piece, { args: "x" })).toEqual({ text, used: false });
  });

  it("gives an argument that looks like a command line as plain text, not filled again", () => {
    expect(run("Run $0 and $ARGUMENTS", { args: '"!`echo ${CLAUDE_SESSION_ID} $1`"' })).toEqual({
      text: 'Run !`echo ${CLAUDE_SESSION_ID} $1` and "!`echo ${CLAUDE_SESSION_ID} $1`"',
      used: true,
    });
  });
});

describe("addArguments", () => {
  it("adds the arguments at the end as ARGUMENTS: ... when nothing in the skill uses them", () => {
    expect(run("Review the change.", { args: 'a "b c"' }).used).toBe(false);
    expect(addArguments("Review the change.", 'a "b c"')).toBe('Review the change.\n\nARGUMENTS: a "b c"');
  });

  it("adds nothing when there are no arguments", () => {
    expect(addArguments("Review the change.", "")).toBe("Review the change.");
  });
});
