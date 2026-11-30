import { renderToString } from "ink";
import { render } from "ink-testing-library";
import { describe, expect, it, onTestFinished } from "vitest";
import { REWIND_WORDS } from "../../src/tui/app/constants.js";
import { Bindings, DEFAULTS, tableOf } from "../../src/tui/bindings.js";
import type { PickerKey } from "../../src/tui/ModelPicker.js";
import { type Choice, type Listed, type Offer, PromptList } from "../../src/tui/PromptList.js";

const tick = () => new Promise((r) => setTimeout(r, 50));
const DOWN = "\u001b[B";
const UP = "\u001b[A";
const ESC = "\u001b";
const paste = (text: string) => `\u001b[200~${text}\u001b[201~`;
// The test terminal's width, read from ink-testing-library's terminal with nothing drawn on it.
function columns() {
  const r = render(<></>);
  r.unmount();
  return r.stdout.columns;
}

const ALL = REWIND_WORDS.choices;
// Oldest first, as the list takes them; the numbers are the prompts' own, not their places.
const PROMPTS: Listed[] = [
  { n: 1, words: "fix the build", files: 0 },
  { n: 2, words: "now add a test", files: 2 },
  { n: 4, words: "tidy the readme", files: 1 },
];
const HINT = "↑↓ move · Enter open · Esc close";
// The choices' own, as one MCP server's view's (McpList.tsx): Esc goes back there (the user's choice, step 16).
const CHOICES_HINT = "↑↓ move · Enter run · Esc back";

// Release 9 plan, step 16 (design, "The list"): the prompts oldest first, the newest chosen at first, each its first
// line with the count of files under it when there is one; Enter shows the picked prompt's choices in the same list,
// Esc goes back, then closes. Keys and pastes as /resume's list takes them (SessionList.tsx).
describe("PromptList", () => {
  function draw(o: { prompts?: Listed[]; offer?: (n: number) => Offer; maxRows?: number; keys?: { current: ((k: PickerKey) => void) | null } } = {}) {
    const picked: ([number, Choice] | null)[] = [];
    const offered: number[] = [];
    const bindings = new Bindings(tableOf(DEFAULTS));
    const given = o.keys ? { keys: o.keys } : {};
    const r = render(
      <PromptList
        prompts={o.prompts ?? PROMPTS}
        offer={(n) => {
          offered.push(n);
          return o.offer?.(n) ?? { choices: ALL };
        }}
        bindings={bindings}
        onPick={(n, choice) => picked.push([n, choice])}
        onClose={() => picked.push(null)}
        maxRows={o.maxRows ?? 20}
        {...given}
      />,
    );
    onTestFinished(() => r.unmount());
    return { ...r, picked, offered, lines: () => r.lastFrame()!.split("\n") };
  }
  async function keys(r: ReturnType<typeof draw>, ...pressed: string[]) {
    for (const key of pressed) {
      r.stdin.write(key);
      await tick();
    }
  }

  it("lists the prompts oldest first under the heading, a count under each prompt that has one, then the hint", () => {
    expect(draw().lines()).toEqual([
      "Prompts in this conversation, oldest first:",
      "fix the build",
      "now add a test",
      "  2 files changed",
      "tidy the readme",
      "  1 file changed",
      HINT,
    ]);
  });

  it("chooses the newest prompt at first", async () => {
    const r = draw();
    await keys(r, "\r", "\r");
    expect(r.offered).toEqual([4]);
    expect(r.picked).toEqual([[4, ALL[0]]]);
  });

  it("moves with Up and Down and stops at the ends", async () => {
    const down = draw();
    await keys(down, DOWN, "\r"); // already the last
    expect(down.offered).toEqual([4]);
    const up = draw();
    await keys(up, UP, UP, UP, UP, DOWN, "\r"); // the third Up is already at the first
    expect(up.offered).toEqual([2]);
  });

  it("shows the picked prompt's choices on Enter, in the same list", async () => {
    const r = draw();
    await keys(r, UP, "\r");
    expect(r.offered).toEqual([2]);
    expect(r.lines()).toEqual([...ALL, CHOICES_HINT]);
    expect(r.picked).toEqual([]);
  });

  it("gives the prompt's number and the choice on Enter in the choices, Up and Down stopping at their ends", async () => {
    const r = draw();
    await keys(r, UP, "\r", UP, DOWN, DOWN, "\r"); // Up is already at the first choice
    expect(r.picked).toEqual([[2, ALL[2]]]);
    const last = draw();
    await keys(last, "\r", ...ALL.map(() => DOWN), "\r");
    expect(last.picked).toEqual([[4, "Never mind"]]);
  });

  it("goes back to the prompts with Esc in the choices, the picked prompt still chosen, and closes with Esc there", async () => {
    const r = draw();
    const first = r.lastFrame();
    await keys(r, UP, "\r", ESC);
    expect(r.picked).toEqual([]);
    expect(r.lines()[0]).toBe("Prompts in this conversation, oldest first:");
    await keys(r, "\r");
    expect(r.offered).toEqual([2, 2]);
    await keys(r, ESC, DOWN, ESC);
    expect(r.lastFrame()).toBe(first);
    expect(r.picked).toEqual([null]);
  });

  it("takes Enter, Down, Enter written in one go, before any redraw, as the prompt and then the second choice", async () => {
    const r = draw();
    r.stdin.write(`\r${DOWN}\r`);
    await tick();
    expect(r.picked).toEqual([[4, ALL[1]]]);
  });

  it("drops a paste while either list shows", async () => {
    const r = draw();
    const prompts = r.lastFrame();
    await keys(r, paste(`x${UP}\r`));
    expect(r.offered).toEqual([]);
    expect(r.lastFrame()).toBe(prompts);
    await keys(r, "\r");
    const choices = r.lastFrame();
    await keys(r, paste(`x${DOWN}\r`), paste(ESC));
    expect(r.picked).toEqual([]);
    expect(r.lastFrame()).toBe(choices);
  });

  it("shows a count only under a prompt that changed files", () => {
    const lines = draw({ prompts: [{ n: 1, words: "one", files: 0 }, { n: 2, words: "two", files: 0 }, { n: 3, words: "three", files: 3 }] }).lines();
    expect(lines.slice(1, -1)).toEqual(["one", "two", "three", "  3 files changed"]);
  });

  it("cuts a prompt to its first line, and a long one to one row", () => {
    const width = columns();
    const long = "word ".repeat(width);
    const lines = draw({ prompts: [{ n: 1, words: "first line\nsecond line", files: 0 }, { n: 2, words: long, files: 1 }] }).lines();
    expect(lines).toHaveLength(5);
    expect(lines[1]).toBe("first line");
    expect(lines[2]!.endsWith("…")).toBe(true);
    expect(lines[2]!.length).toBeLessThanOrEqual(width);
    expect(lines[3]).toBe("  1 file changed");
  });

  // Release 9 plan, step 16's review (the user's choice): the count's row is cut as the prompt's is.
  it("cuts a count's row to one row on a terminal narrower than it", () => {
    const count = `  ${REWIND_WORDS.changed(2)}`;
    const narrow = count.length - 1; // one column short of the count's row
    const drawn = renderToString(
      <PromptList prompts={[{ n: 1, words: "one", files: 2 }]} offer={() => ({ choices: ALL })} bindings={new Bindings(tableOf(DEFAULTS))} onPick={() => {}} onClose={() => {}} keys={{ current: null }} maxRows={20} />,
      { columns: narrow },
    ).split("\n");
    expect(drawn[2]).toBe(`${count.slice(0, narrow - 1)}…`);
  });

  it("escapes control characters in a prompt", () => {
    const lines = draw({ prompts: [{ n: 1, words: "a\u001b[31mb\u0007c\td", files: 0 }] }).lines();
    expect(lines[1]).toBe("a\\u001b[31mb\\u0007c⇥d");
  });

  it("shows a prompt's not-offered line above its choices", async () => {
    const r = draw({ offer: () => ({ choices: ALL.slice(1), note: REWIND_WORDS.gaps }) });
    await keys(r, "\r");
    expect(r.lines()).toEqual([REWIND_WORDS.gaps, ...ALL.slice(1), CHOICES_HINT]);
    await keys(r, DOWN, "\r");
    expect(r.picked).toEqual([[4, ALL[2]]]);
  });

  // Release 9 plan, step 16's review (the user's choice): a not-offered line wider than the terminal is shown whole,
  // the rows it wraps to counted, so the choices get fewer rows and the frame keeps to the rows it was given.
  it("shows a long not-offered line whole, counts the rows it wraps to, and keeps the chosen choice in view", async () => {
    const note = REWIND_WORDS.otherPlace("/work/projects/the-first-checkout-of-this-project", "/work/projects/the-second-checkout-of-this-project");
    expect(note.length).toBeGreaterThan(columns());
    const r = draw({ offer: () => ({ choices: ALL, note }), maxRows: 5 });
    await keys(r, "\r", ...ALL.map(() => DOWN));
    const lines = r.lines();
    const at = lines.findIndex((l) => (ALL as readonly string[]).includes(l));
    expect(at).toBeGreaterThan(1);
    expect(lines.slice(0, at).join(" ")).toBe(note);
    expect(lines).toHaveLength(5 + 1); // the rows given, then the hint
    expect(lines.slice(-2)).toEqual(["Never mind", CHOICES_HINT]);
  });

  // Release 9 plan, step 16's re-check (the user's choice): a space falling just past the row's last column, where
  // Ink's own wrapping would start the next row with it, so the note is drawn with a break there (view.ts, edgeBroken).
  it("breaks a long not-offered line at a space falling at the row's edge where its rows were counted", async () => {
    const width = columns();
    // The first folder's name made as long as puts its comma in the row's last column and the space after it past it.
    const lead = REWIND_WORDS.otherPlace("", "").indexOf(",");
    const note = REWIND_WORDS.otherPlace("a".repeat(width - 1 - lead), "/work/projects/the-second-checkout-of-this-project");
    expect([note[width - 1], note[width]]).toEqual([",", " "]);
    const r = draw({ offer: () => ({ choices: ALL, note }), maxRows: 5 });
    await keys(r, "\r", ...ALL.map(() => DOWN));
    const lines = r.lines();
    const at = lines.findIndex((l) => (ALL as readonly string[]).includes(l));
    expect(at).toBeGreaterThan(1);
    expect(lines.slice(0, at).join(" ")).toBe(note);
    expect(lines).toHaveLength(5 + 1); // the rows given, then the hint
    expect(lines.slice(-2)).toEqual(["Never mind", CHOICES_HINT]);
  });

  it("keeps the chosen prompt in view, a count's row counted", async () => {
    const prompts = [1, 2, 3, 4].map((n) => ({ n, words: `prompt ${n}`, files: n }));
    const r = draw({ prompts, maxRows: 5 }); // the heading and two prompts with their counts
    const shown = () => r.lines().filter((l) => l.startsWith("prompt"));
    expect(shown()).toEqual(["prompt 3", "prompt 4"]);
    await keys(r, UP);
    expect(shown()).toEqual(["prompt 3", "prompt 4"]);
    await keys(r, UP);
    expect(shown()).toEqual(["prompt 2", "prompt 3"]);
    await keys(r, UP, UP, DOWN); // the second Up is already at the first
    expect(shown()).toEqual(["prompt 1", "prompt 2"]);
    expect(r.lines()).toHaveLength(6);
  });

  // In the window the App hands it the keys it finds in the table, as /resume's list (App.tsx); its own key reading is
  // off.
  it("takes the keys the App hands it, and not the terminal's", async () => {
    const handed: { current: ((k: PickerKey) => void) | null } = { current: null };
    const r = draw({ keys: handed });
    await keys(r, "\r");
    expect(r.offered).toEqual([]);
    handed.current!({ action: "select:previous" });
    handed.current!({ action: "select:accept" });
    handed.current!({ action: "select:next" });
    handed.current!({ action: "select:accept" });
    await tick();
    expect(r.picked).toEqual([[2, ALL[1]]]);
  });
});
