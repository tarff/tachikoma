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

  it("reads the arguments with shell-style quoting: single quotes too, and quoted parts joined to the word", () => {
    expect(run("[$0] [$1] [$2] [$3]", { args: `a 'hello world' ab"c d"e "it's"` })).toEqual({
      text: "[a] [hello world] [abc de] [it's]",
      used: true,
    });
  });

  it("takes a quote with no closing partner as an ordinary character", () => {
    expect(run("[$0] [$1]", { args: "don't stop" })).toEqual({ text: "[don't] [stop]", used: true });
    expect(run("[$0] [$1] [$2]", { args: 'say "hi there' })).toEqual({ text: '[say] ["hi] [there]', used: true });
  });

  it("opens a single-quoted part only at the start of a word, so an apostrophe is a letter", () => {
    expect(run("[$0] [$1] [$2]", { args: "don't touch 'config'" }))
      .toEqual({ text: "[don't] [touch] [config]", used: true });
    expect(run("[$0] [$1] [$2]", { args: "it's 'a b' c" })).toEqual({ text: "[it's] [a b] [c]", used: true });
    expect(run("[$0] [$1]", { args: "'a b'c d" })).toEqual({ text: "[a bc] [d]", used: true });
  });

  it("still groups a matched pair of quotes after an unmatched one", () => {
    expect(run("[$0] [$1] [$2]", { args: `it's "a b" c` })).toEqual({ text: "[it's] [a b] [c]", used: true });
  });

  it("leaves a missing $2 as written, and does not count it as receiving an argument", () => {
    expect(run("$2 and $ARGUMENTS[2]", { args: "only" })).toEqual({ text: "$2 and $ARGUMENTS[2]", used: false });
    expect(run("$0 $2", { args: "only" })).toEqual({ text: "only $2", used: true });
  });

  it("makes a missing named argument empty", () => {
    expect(run("[$file] [$mode]", { args: "a.ts", names: ["file", "mode"] }))
      .toEqual({ text: "[a.ts] []", used: true });
  });

  it("keeps \\$ before an argument placeholder as a dollar sign, and fills nothing there", () => {
    expect(run("\\$ARGUMENTS \\$ARGUMENTS[0] \\$0 \\$file costs \\$1.00", { args: "x", names: ["file"] })).toEqual({
      text: "$ARGUMENTS $ARGUMENTS[0] $0 $file costs $1.00",
      used: false,
    });
  });

  it("leaves a backslash before any other $ unchanged", () => {
    expect(run("\\$HOME \\$files", { args: "x", names: ["file"] })).toEqual({ text: "\\$HOME \\$files", used: false });
  });

  it("leaves a doubled backslash in place and still fills the placeholder after it", () => {
    expect(run("\\\\$0", { args: "x" })).toEqual({ text: "\\\\x", used: true });
  });

  it("fills a ${CLAUDE_*} variable after a backslash, leaving the backslash", () => {
    expect(run("\\${CLAUDE_SKILL_DIR}", { args: "x" })).toEqual({ text: "\\/skills/review", used: false });
  });

  it.each([
    ["${CLAUDE_SKILL_DIR}/scripts/run.sh", "/skills/review/scripts/run.sh"],
    ["session ${CLAUDE_SESSION_ID}", "session session-1"],
    ["in ${CLAUDE_PROJECT_DIR}", "in /work"],
    ["effort ${CLAUDE_EFFORT}", "effort high"],
  ])("fills in %s", (piece, text) => {
    expect(run(piece, { args: "x" })).toEqual({ text, used: false });
  });

  it("inserts $1 or $ARGUMENTS inside an argument as plain text", () => {
    expect(run("Summarize $0", { args: '"$ARGUMENTS from yesterday" $1' })).toEqual({
      text: "Summarize $ARGUMENTS from yesterday",
      used: true,
    });
  });

  it("fills a ${CLAUDE_*} variable that came in through an argument, after the arguments", () => {
    expect(run("Log to $0", { args: "logs/${CLAUDE_SESSION_ID}.log" }))
      .toEqual({ text: "Log to logs/session-1.log", used: true });
  });

  it("gives an argument that looks like a command line as plain text", () => {
    expect(run("Run $0 and $ARGUMENTS", { args: '"!`echo $1`"' })).toEqual({
      text: 'Run !`echo $1` and "!`echo $1`"',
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
