import { parse } from "yaml";

// The YAML at the top of a SKILL.md (release 10 plan, step 5), read with the `yaml` package (plan Q1 (a)). The fields
// the design acts on, in the forms Claude Code's skills page gives (the before-build checks, section D, items 4 to 7):
// `arguments` a space-separated string or a list, `paths` a comma-separated string or a list, `disallowed-tools` a
// space- or comma-separated string or a list (section B). Broken YAML is "handled as in Claude Code" (the design, "A
// skill that cannot be read"): no settings at all, and the caller says so in one line.

export interface Fields {
  name?: string;
  description?: string;
  whenToUse?: string;
  arguments?: string[];
  argumentHint?: string;
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
  disallowedTools?: string[];
  shell?: string;
  context?: string;
  agent?: string;
  model?: string;
  effort?: string;
  paths?: string[];
  background?: boolean;
}

// `notActedOn`: the fields given that are read but not acted on (the design, "Read but not acted on"). `ignored`: a
// field of the wrong kind, left out, and what it should have been. `broken`: the YAML reader's first line, when the
// YAML is not valid; `notFields`: set when it is valid but not a set of fields. Either gives no settings. `yaml`: the
// text between the two `---` lines, none when there are none. `unclosed`: the text after a first line `---` that is
// never closed; the file is then all body, with no settings.
export interface Frontmatter {
  fields: Fields;
  notActedOn: string[];
  ignored: { field: string; want: string }[];
  body: string;
  broken?: string;
  notFields?: true;
  yaml?: string;
  unclosed?: string;
}

// `agent` left this list in release 12b (plan, step 30; choice 8): a fork skill's `agent` says whether it writes.
const NOT_ACTED_ON = ["allowed-tools", "hooks", "license", "compatibility", "metadata"];

const TEXT = "text";
const FLAG = "true or false";
const WORDS = "text or a list of text";

// A list given as text: split by `split`, or a list of text kept as it is; anything else is the wrong kind.
const words = (value: unknown, split: (text: string) => string[]): string[] | undefined =>
  typeof value === "string"
    ? split(value)
    : Array.isArray(value) && value.every((v) => typeof v === "string") ? value : undefined;
const bySpaces = (text: string) => text.split(/\s+/).filter(Boolean);
const byCommas = (text: string) =>
  text
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
// Names apart by spaces or commas, a pattern's brackets kept whole: `Bash(rm *), Write` is two.
const byTools = (text: string) => text.match(/[^\s,(]+(?:\([^)]*\))?/g) ?? [];
// True or false, also written as the text "true" or "false" (the user's choice after step 5's review).
const flag = (v: unknown) => (typeof v === "boolean" ? v : v === "true" ? true : v === "false" ? false : undefined);

// Each field the design acts on: its YAML name, where it goes, and how its value is read. The YAML reads Claude Code's
// own argument-hint example, `[issue-number]`, as a list, so a list of text is put back as it was written.
const FIELDS: [string, keyof Fields, string, (v: unknown) => unknown][] = [
  ["name", "name", TEXT, (v) => (typeof v === "string" ? v : undefined)],
  ["description", "description", TEXT, (v) => (typeof v === "string" ? v : undefined)],
  ["when_to_use", "whenToUse", TEXT, (v) => (typeof v === "string" ? v : undefined)],
  ["arguments", "arguments", WORDS, (v) => words(v, bySpaces)],
  ["argument-hint", "argumentHint", TEXT,
    (v) => (typeof v === "string" ? v : words(v, () => [])?.map((w) => `[${w}]`).join(" "))],
  ["disable-model-invocation", "disableModelInvocation", FLAG, flag],
  ["user-invocable", "userInvocable", FLAG, flag],
  ["disallowed-tools", "disallowedTools", WORDS, (v) => words(v, byTools)],
  ["shell", "shell", TEXT, (v) => (typeof v === "string" ? v : undefined)],
  ["context", "context", TEXT, (v) => (typeof v === "string" ? v : undefined)],
  // An empty or blank `agent` is of the wrong kind, as a restriction is never empty (answers.md, answer 108).
  ["agent", "agent", TEXT, (v) => (typeof v === "string" && v.trim() !== "" ? v : undefined)],
  ["model", "model", TEXT, (v) => (typeof v === "string" ? v : undefined)],
  ["effort", "effort", TEXT, (v) => (typeof v === "string" ? v : undefined)],
  ["paths", "paths", WORDS, (v) => words(v, byCommas)],
  ["background", "background", FLAG, flag],
];

// The fields that take something away from a skill (load.ts says what one of the wrong kind does). Empty or null is
// of the wrong kind there, not left out, as a restriction is never lost without a word (Codex's final review). `agent`
// is one (release 12b plan, step 30; answers.md, answer 107): left out, a fork skill writes.
export const RESTRICTIONS = ["disable-model-invocation", "disallowed-tools", "agent"];

// `---` on the first line, then the YAML, then `---` on a line of its own; a file without them is all body.
const FENCE = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;
// A first line `---` with no closing one: the text after that line is kept as `unclosed` (Codex's final review).
const OPENING = /^\uFEFF?---[ \t]*\r?\n/;

export function readFrontmatter(text: string): Frontmatter {
  const out: Frontmatter = { fields: {}, notActedOn: [], ignored: [], body: text.replace(/^\uFEFF/, "") };
  const m = FENCE.exec(text);
  const opening = m ? null : OPENING.exec(text);
  if (opening) out.unclosed = text.slice(opening[0].length);
  if (!m) return out;
  out.body = text.slice(m[0].length);
  out.yaml = m[1] ?? "";
  let data: unknown;
  try {
    data = parse(out.yaml);
  } catch (err) {
    out.broken = (err instanceof Error ? err.message : String(err)).split(/\r?\n/)[0]!.replace(/:$/, "");
    return out;
  }
  if (data === null || data === undefined) return out;
  if (typeof data !== "object" || Array.isArray(data)) {
    out.notFields = true;
    return out;
  }
  const given = data as Record<string, unknown>;
  for (const [key, field, want, read] of FIELDS) {
    if (given[key] === undefined || (given[key] === null && !RESTRICTIONS.includes(key))) continue;
    const value = read(given[key]);
    if (value === undefined) out.ignored.push({ field: key, want });
    else (out.fields as Record<string, unknown>)[field] = value;
  }
  out.notActedOn = NOT_ACTED_ON.filter((key) => key in given);
  return out;
}
