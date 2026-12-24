import { describe, expect, it } from "vitest";
import { NEEDS_COMMAND, UNTIL_AND_EVERY, WINDOW_USAGE } from "../../src/core/loopText.js";
import { loopArgs } from "../../src/tui/loopArgs.js";

const MIN = 60_000;
const usage = { refused: WINDOW_USAGE };

describe("loopArgs: a start", () => {
  it("reads the design's two examples", () => {
    expect(loopArgs('/loop --until "npm test" --max-rounds 5 fix the failing tests')).toEqual({
      start: { repeat: { until: "npm test" }, maxRounds: 5, prompt: "fix the failing tests", first: "fix" },
    });
    expect(loopArgs("/loop --every 30m --max-rounds 10 check for new issues")).toEqual({
      start: { repeat: { every: { shortest: 30 * MIN } }, maxRounds: 10, prompt: "check for new issues", first: "check" },
    });
  });

  it("takes the flags in either order, and no rounds limit", () => {
    expect(loopArgs('/loop --max-rounds 5 --until "npm test" fix it')).toEqual(loopArgs('/loop --until "npm test" --max-rounds 5 fix it'));
    expect(loopArgs("/loop --every 10m-2h look")).toEqual({
      start: { repeat: { every: { shortest: 10 * MIN, longest: 120 * MIN } }, maxRounds: undefined, prompt: "look", first: "look" },
    });
  });

  it("takes the last of a flag given twice, as -p does", () => {
    expect(loopArgs("/loop --max-rounds 3 --until a --max-rounds 5 --until b fix it")).toMatchObject({
      start: { repeat: { until: "b" }, maxRounds: 5, prompt: "fix it" },
    });
    expect(loopArgs("/loop --every 30m --every 1h look")).toMatchObject({ start: { repeat: { every: { shortest: 60 * MIN } }, prompt: "look" } });
  });

  it.each([
    ["double quotes", '"npm test"', "npm test"],
    ["single quotes", "'npm test'", "npm test"],
    ["the other quotes inside", `"echo 'a b'"`, "echo 'a b'"],
    ["a double quote kept by a backslash", String.raw`"echo \"a b\" c"`, 'echo "a b" c'],
    ["a single quote kept by a backslash", String.raw`'echo it\'s'`, "echo it's"],
    ["any other backslash as typed", String.raw`"C:\tools\check.exe \'a\'"`, String.raw`C:\tools\check.exe \'a\'`],
    ["a quote kept after a Windows path", String.raw`"C:\my tools\check.exe \"a b\""`, String.raw`C:\my tools\check.exe "a b"`],
    ["quotes, though it begins with --", '"--check it"', "--check it"],
    ["a bare word", "./check.sh", "./check.sh"],
  ])("takes --until's command in %s", (_, typed, until) => {
    expect(loopArgs(`/loop --until ${typed} fix it`)).toMatchObject({ start: { repeat: { until }, prompt: "fix it" } });
  });

  it("takes tabs and line breaks where spaces go", () => {
    expect(loopArgs('/loop\t--until\t"npm test"\t--max-rounds\t5\tfix\tit')).toEqual({
      start: { repeat: { until: "npm test" }, maxRounds: 5, prompt: "fix\tit", first: "fix" },
    });
    expect(loopArgs('/loop --until "npm test"\nfix it')).toMatchObject({ start: { repeat: { until: "npm test" }, prompt: "fix it" } });
  });

  it("keeps the prompt as typed: its line breaks, spaces, quotes and flags", () => {
    const prompt = 'fix  the "--until" flag:\n\n  --until "x" --max-rounds 3\nand stop';
    expect(loopArgs(`/loop --until "npm test" ${prompt}`)).toEqual({
      start: { repeat: { until: "npm test" }, maxRounds: undefined, prompt, first: "fix" },
    });
    expect(loopArgs(`/loop --every 30m\n${prompt}`)).toMatchObject({ start: { prompt } });
  });

  it.each(["fix it with --force", "fix -- it", "-v is not read", "- a list item"])("takes the prompt %j as typed", (prompt) => {
    expect(loopArgs(`/loop --until "npm test" ${prompt}`)).toMatchObject({ start: { prompt } });
    expect(loopArgs(`/loop --every 30m ${prompt}`)).toMatchObject({ start: { prompt } });
  });

  it("answers the prompt's first word as typed, a skill's or a command's too, refusing neither", () => {
    expect(loopArgs("/loop --every 30m /My-Skill\nand more")).toMatchObject({ start: { prompt: "/My-Skill\nand more", first: "/My-Skill" } });
    expect(loopArgs("/loop --until x /clear")).toMatchObject({ start: { prompt: "/clear", first: "/clear" } });
    expect(loopArgs("/loop --every 30m /project:name a b")).toMatchObject({ start: { prompt: "/project:name a b", first: "/project:name" } });
  });
});

describe("loopArgs: show and stop", () => {
  it("shows the loop with no words, and stops it, in any letter case", () => {
    for (const line of ["/loop", "/LOOP", " /loop \n"]) expect(loopArgs(line)).toBe("show");
    for (const line of ["/loop stop", "/LOOP Stop", "/loop  STOP "]) expect(loopArgs(line)).toBe("stop");
  });
});

describe("loopArgs: one refusal line", () => {
  it.each([
    ["words after stop", "/loop stop now"],
    ["no flag", "/loop fix the tests"],
    ["a rounds limit alone", "/loop --max-rounds 5 fix the tests"],
    ["no prompt after --until", '/loop --until "npm test" --max-rounds 5'],
    ["no prompt after --every", "/loop --every 30m"],
    ["a quote that is never closed", '/loop --until "npm test --max-rounds 5 fix it'],
    ["a quote closed only by one a backslash keeps", String.raw`/loop --until "npm test\" fix it`],
    ["a word joined to the closing quote", '/loop --until "npm test"fix it'],
    ["a flag with = where a space belongs", '/loop --until "npm test" --max-rounds=5 fix it'],
    ["an unknown flag first", '/loop --max-time 5m --until "npm test" fix it'],
    ["an unknown flag after --until", '/loop --until "npm test" --max-time 5m fix it'],
    ["a flag with = after --every", "/loop --every 30m --max-rounds=5 look"],
    ["an unknown flag after --every", "/loop --every 30m --max-time 5m look"],
  ])("says the usage for %s", (_, line) => {
    expect(loopArgs(line)).toEqual(usage);
  });

  it.each(['""', "''", '"  "', "", "--max-rounds 5", "--max-rounds=5", "--max-time 5m", "--every=30m"])("says --until needs a command for --until %s", (typed) => {
    expect(loopArgs(`/loop --until ${typed} ${typed && "fix it"}`)).toEqual({ refused: NEEDS_COMMAND });
  });

  it("refuses both kinds together, in either order", () => {
    expect(loopArgs('/loop --until "npm test" --every 30m fix it')).toEqual({ refused: UNTIL_AND_EVERY });
    expect(loopArgs('/loop --every 30m --until "npm test" fix it')).toEqual({ refused: UNTIL_AND_EVERY });
  });

  it.each([
    ["0", "0"],
    ["five", "five"],
    ["", ""],
  ])("refuses --max-rounds %j in its own words", (typed, got) => {
    expect(loopArgs(`/loop --until x --max-rounds ${typed}${typed && " fix it"}`)).toEqual({
      refused: `--max-rounds must be a whole number from 1 (got "${got}")`,
    });
  });

  it.each(["2h-10m", "soon", ""])("refuses --every %j in its own words", (typed) => {
    expect(loopArgs(`/loop --every ${typed}${typed && " look"}`)).toEqual({
      refused: `--every must be a time such as 30m or 1h, or a shortest and a longest wait such as 10m-2h (got "${typed}")`,
    });
  });

  it.each(["--max-rounds 5", "--max-rounds=5"])("takes --every's value as missing before %s", (typed) => {
    expect(loopArgs(`/loop --every ${typed} look`)).toEqual({
      refused: '--every must be a time such as 30m or 1h, or a shortest and a longest wait such as 10m-2h (got "")',
    });
  });
});
