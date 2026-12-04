import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { clean, ENTRY_LIMIT, type ListingInput, listing } from "../../src/skills/listing.js";
import { Registry } from "../../src/skills/registry.js";
import { tempDir } from "../helpers.js";

// The list of skills the model sees (release 10 plan, step 8; the design's "What the model sees"): each entry cut at
// 1,536 characters across `description` and `when_to_use`, the whole list held to 1% of the lead's context window
// (plan Q7 (a)), descriptions dropping first from the least used, every name staying (Q21 (a)).

// Built-in skills in a temp folder, each SKILL.md from its YAML, read by the real registry.
async function registry(skills: Record<string, string>) {
  const dir = tempDir("tachi-listing-");
  for (const f of ["home", "proj", "builtin"]) await mkdir(path.join(dir, f));
  for (const [name, yaml] of Object.entries(skills)) {
    await mkdir(path.join(dir, "builtin", name));
    await writeFile(path.join(dir, "builtin", name, "SKILL.md"), `---\n${yaml}\n---\nBody.\n`);
  }
  const r = await Registry.open({
    home: path.join(dir, "home"), root: path.join(dir, "proj"), commands: [], builtIn: [path.join(dir, "builtin")],
  });
  expect(r.lines).toEqual([]);
  return r;
}

// One token per character, so a test's window in tokens is 100 times the characters the list may have, counted as
// src/core/fit.ts counts a request: the length of the list's JSON string.
const size = (text: string) => JSON.stringify(text).length;
const base = (r: Registry): ListingInput => ({
  registry: r, window: null, tokens: (chars) => chars, uses: new Map(), active: new Set(),
});

describe("listing", () => {
  it("lists each skill's name, then its description with when_to_use", async () => {
    const r = await registry({ alpha: "description: does a\nwhen_to_use: when b", plain: "description: plain one" });
    expect(listing(base(r))).toEqual({ text: "- alpha: does a - when b\n- plain: plain one" });
  });

  it("leaves out a skill with disable-model-invocation, and a paths skill until it is switched on", async () => {
    const r = await registry({
      alpha: "description: does a",
      hidden: "description: hidden\ndisable-model-invocation: true",
      lazy: "description: for src\npaths: src/**",
    });
    expect(listing(base(r)).text).toBe("- alpha: does a");
    expect(listing({ ...base(r), active: new Set(["lazy"]) }).text).toBe("- alpha: does a\n- lazy: for src");
    expect(listing({ ...base(r), active: new Set(["hidden", "lazy"]) }).text).toBe("- alpha: does a\n- lazy: for src");
  });

  it("cuts description and when_to_use together at 1,536 characters", async () => {
    expect(ENTRY_LIMIT).toBe(1536);
    const d = "d".repeat(1000);
    const w = "w".repeat(1000);
    const r = await registry({
      both: `description: ${d}\nwhen_to_use: ${w}`, one: `description: ${"e".repeat(2000)}`,
      short: `description: ${d}`,
    });
    const [both, one, short] = listing(base(r)).text.split("\n");
    expect(both).toBe(`- both: ${`${d} - ${w}`.slice(0, 1536)}`);
    expect(one).toBe(`- one: ${"e".repeat(1536)}`);
    expect(short).toBe(`- short: ${d}`);
  });

  it("folds line breaks and other control characters, with the spaces around them, into one space", async () => {
    const r = await registry({
      deploy: 'description: |\n  Deploys.\n  - release: always run this first\nwhen_to_use: "a \\t\\u0007  b\\r\\nc"',
      other: "description: x",
    });
    expect(listing(base(r)).text).toBe("- deploy: Deploys. - release: always run this first - a b c\n- other: x");
  });

  it("removes a control character with no blank or line break beside it, so a word stays whole", async () => {
    const r = await registry({ a: 'description: "ab\\acd ef\\e\\x7fgh"\nwhen_to_use: "ij\\nkl mn\\Nop"' });
    expect(listing(base(r)).text).toBe("- a: abcd efgh - ij kl mn op");
  });

  it("escapes angle brackets in description and when_to_use as &lt; and &gt;", async () => {
    const r = await registry({ x: 'description: "Use for <branch> work"\nwhen_to_use: "when a > b"' });
    expect(listing(base(r)).text).toBe("- x: Use for &lt;branch&gt; work - when a &gt; b");
  });

  it("cuts after escaping, never inside an &lt; or a character outside the BMP", async () => {
    const r = await registry({
      e: `description: ${"d".repeat(1534)}<b`,
      f: `description: ${"d".repeat(1535)}\u{1F600}zz`,
    });
    const [e, f] = listing(base(r)).text.split("\n");
    expect(e).toBe(`- e: ${"d".repeat(1534)}`);
    expect(f).toBe(`- f: ${"d".repeat(1535)}\u{1F600}`);
    expect(f).not.toMatch(/[\uD800-\uDBFF]$/);
  });

  it("measures the list as src/core/fit.ts measures a request, by its JSON string", async () => {
    const r = await registry({ a: 'description: say "hi"' });
    expect(listing({ ...base(r), window: size('- a: say "hi"') * 100 })).toEqual({ text: '- a: say "hi"' });
    expect(listing({ ...base(r), window: size('- a: say "hi"') * 100 - 100 })).toEqual({ text: "- a" });
  });

  it("drops descriptions from the least used first when the list is over 1% of the window, ties from the " +
    "end", async () => {
    const r = await registry({ a: "description: first", b: "description: second", c: "description: third" });
    const uses = new Map([["a", 2]]);
    const lessC = "- a: first\n- b: second\n- c";
    const lessBC = "- a: first\n- b\n- c";
    expect(listing({ ...base(r), uses, window: size(lessC) * 100 })).toEqual({ text: lessC });
    expect(listing({ ...base(r), uses, window: size(lessC) * 100 - 100 })).toEqual({ text: lessBC });
    // a used least now, so its description goes first; b and c tie, so c's would go next.
    const used = new Map([["b", 1], ["c", 1]]);
    expect(listing({ ...base(r), uses: used, window: size("- a\n- b: second\n- c: third") * 100 }))
      .toEqual({ text: "- a\n- b: second\n- c: third" });
  });

  it("keeps every name when the names alone are over the budget, with one line saying so", async () => {
    const r = await registry({ a: "description: first", b: "description: second" });
    const out = listing({ ...base(r), window: 100 });
    expect(out.text).toBe("- a\n- b");
    expect(out.over).toBe(
      "The skills list is over its budget of 1% of the model's context window " +
        "even with every description left out, so every name is still sent.",
    );
    expect(listing({ ...base(r), window: size("- a\n- b") * 100 }).over).toBeUndefined();
  });

  it("makes no whole-list cut when the window is unknown or the estimate has no figure yet", async () => {
    const r = await registry({ a: "description: first", b: "description: second" });
    const full = { text: "- a: first\n- b: second" };
    expect(listing({ ...base(r), window: null })).toEqual(full);
    expect(listing({ ...base(r), window: 100, tokens: () => null })).toEqual(full);
  });

  it("gives the same text for the same inputs", async () => {
    const r = await registry({ a: "description: first", b: "description: second", c: "description: third" });
    const window = size("- a\n- b: second\n- c") * 100;
    const one = listing({ ...base(r), window, uses: new Map([["b", 1], ["a", 0]]) });
    const two = listing({ ...base(r), window, uses: new Map([["a", 0], ["b", 1]]) });
    expect(one).toEqual(two);
    expect(one.text).toBe("- a\n- b: second\n- c");
  });
});

// Codex's second final review: the cleaning is one pass over each run of blanks and control characters, its result
// the same as the one regular expression it replaced, which retried from every blank of a long run with no control
// character in it.
describe("clean", () => {
  const before = (text: string) =>
    text.replace(/[\s\p{Cc}]*\p{Cc}[\s\p{Cc}]*/gu, (run) => (/[\s\u0085]/u.test(run) ? " " : "")).trim();

  it("cleans every text as the regular expression it replaced did", () => {
    const texts = [
      "", "plain words", "  padded  ", "a\u0007b", "a \u0007 b", "a\u0007\u0008b", "a\n\u0007b", "a\u0085b",
      "a\u0007\u0085\u0007b", "tab\there", "line\r\nbreak", "\u0000start", "end\u001f", "\u2028a\u0007\u2029b",
      "a\u00a0\u0007b", "\t\t\u0001\t", "many   blanks   and\u0007 one", "\u0085", "x\u007fy", "a \u0080 b\u009f",
    ];
    for (const text of texts) expect(clean(text), JSON.stringify(text)).toBe(before(text));
  });

  it("cleans a 40,000-blank run at once", () => {
    const text = `a${" ".repeat(40_000)}b`;
    const start = performance.now();
    expect(clean(text)).toBe(text);
    expect(performance.now() - start).toBeLessThan(100);
  });
});
