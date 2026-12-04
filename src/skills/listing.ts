import type { Registry } from "./registry.js";

// The list of skills the model sees (release 10 plan, step 8): each skill's name, then its description with
// `when_to_use`. The limits are Claude Code's, from the design's "What the model sees": each entry is cut at 1,536
// characters, which covers `description` and `when_to_use` together (the before-build checks, section D, item 8), and
// the whole list gets 1% of the lead's context window. When it does not fit, descriptions drop first, starting with the
// least used skills; every name stays.

// The design's cut of one entry's description and `when_to_use`, in characters.
export const ENTRY_LIMIT = 1536;
// The design's share of the lead's context window for the whole list, in percent.
const LIST_PERCENT = 1;

export interface ListingInput {
  // The skills the model may use: `registry.model()` leaves out those with `disable-model-invocation`.
  registry: Pick<Registry, "model">;
  // The lead's context window in tokens; null when unknown.
  window: number | null;
  // The lead's size estimate (`Sizes.estimate` in src/core/fit.ts) for this many characters; null when it has no figure
  // yet, which counts as an unknown window (plan Q7 (a)).
  tokens: (chars: number) => number | null;
  // Each skill's uses in this session, by listed name (Q7 (a)).
  uses: ReadonlyMap<string, number>;
  // The `paths` skills switched on in this session, by listed name.
  active: ReadonlySet<string>;
}

// A skill's text cleaned as Claude Code's skills page says it cleans it: control characters are removed, and in text
// that reaches the model angle brackets are escaped, so the text cannot imitate the request's own formatting. A control
// character with no blank or line break beside it is removed, so a word stays whole; a run of them with a blank or a
// line break (U+0085 counts as one) becomes one space, so words do not merge and an entry stays one line (the user's
// choice after step 8's review). The `/` menu cleans a skill's text with it too (menus.ts; step 15's review). Each
// run of blanks and control characters is matched once and left as it is when it has no control character, so a
// long run of blanks costs one pass (Codex's second final review).
export const clean = (text: string) =>
  text
    .replace(/[\s\p{Cc}]+/gu, (run) => (!/\p{Cc}/u.test(run) ? run : /[\s\u0085]/u.test(run) ? " " : ""))
    .trim();
const ESCAPES: Record<string, string> = { "<": "&lt;", ">": "&gt;" };

// One entry's text, escaped and then cut at ENTRY_LIMIT characters of the listing text: each character is kept whole,
// so a cut never splits an escape or a character outside the BMP.
function entry(text: string): string {
  let out = "";
  let count = 0;
  for (const c of text) {
    const shown = ESCAPES[c] ?? c;
    const size = Array.from(shown).length;
    if (count + size > ENTRY_LIMIT) break;
    out += shown;
    count += size;
  }
  return out;
}

// `over`: the one line to show when the names alone are over the budget; they are all still sent (Q21 (a)).
export function listing(input: ListingInput): { text: string; over?: string } {
  const skills = input.registry.model().filter((s) => s.paths.length === 0 || input.active.has(s.name));
  const descriptions = skills.map((s) =>
    entry([s.description, s.whenToUse].map((t) => clean(t ?? "")).filter(Boolean).join(" - ")));
  const render = () =>
    skills.map((s, i) => (descriptions[i] ? `- ${s.name}: ${descriptions[i]}` : `- ${s.name}`)).join("\n");
  // An unknown window, or no estimate yet, makes no whole-list cut; each entry is still cut (Q7 (a)). The list is
  // measured as src/core/fit.ts `characters()` measures a request, by its JSON string, as the estimate's ratio was
  // learned from that.
  const fits = () => {
    const tokens = input.tokens(JSON.stringify(render()).length);
    return input.window === null || tokens === null || tokens <= (input.window * LIST_PERCENT) / 100;
  };
  // The least used first; of those used as often, the later in the list first (Q7 (a)).
  const order = skills
    .map((s, i) => ({ i, uses: input.uses.get(s.name) ?? 0 }))
    .sort((a, b) => a.uses - b.uses || b.i - a.i);
  for (const { i } of order) {
    if (fits()) return { text: render() };
    descriptions[i] = "";
  }
  if (fits()) return { text: render() };
  return {
    text: render(),
    over: `The skills list is over its budget of ${LIST_PERCENT}% of the model's context window ` +
      `even with every description left out, so every name is still sent.`,
  };
}
