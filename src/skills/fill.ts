// Filling in a skill's text (release 10 plan, step 6; the design's "Arguments" paragraph, as Claude Code's skills page
// gives it). It works on one piece of text at a time, so the plain text and each command line are filled apart (plan
// A14). The arguments go in first, in one pass, so `$1` or `$ARGUMENTS` inside an argument stays as written; the
// `${CLAUDE_*}` variables are filled after, as Claude Code fills them, also where an argument brought one in.

export interface FillValues {
  // The arguments as typed after the skill's name.
  args: string;
  // The skill's `arguments` field: each name stands for the argument at its place.
  names: string[];
  skillDir: string;
  sessionId: string;
  projectDir: string;
  effort: string;
}

// The arguments one by one, with shell-style quoting: apart at spaces outside quotes;
// text in single or double quotes is
// kept whole without the quotes and joins the word it touches (`ab"c d"` is `abc d`). A quote with no closing partner
// later in the text is an ordinary character, and a single quote opens a quoted part only at the start of a word, so
// an apostrophe is a letter (the user's choices after step 6's review): `don't touch 'config'` is three arguments.
// A backslash is an ordinary character, inside quotes or out.
const split = (args: string) => {
  const parts: string[] = [];
  let word: string | undefined;
  let quote = "";
  for (let i = 0; i < args.length; i++) {
    const c = args.charAt(i);
    if (quote && c === quote) quote = "";
    else if (!quote && (c === '"' || (c === "'" && word === undefined)) && args.includes(c, i + 1)) {
      quote = c;
      word ??= "";
    } else if (!quote && /\s/.test(c)) {
      if (word !== undefined) parts.push(word);
      word = undefined;
    } else word = (word ?? "") + c;
  }
  if (word !== undefined) parts.push(word);
  return parts;
};
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const PLACEHOLDERS = String.raw`\$ARGUMENTS\[(\d+)\]|\$ARGUMENTS|\$(\d+)`;
const VARIABLES = /\$\{(CLAUDE_SKILL_DIR|CLAUDE_SESSION_ID|CLAUDE_PROJECT_DIR|CLAUDE_EFFORT)\}/g;

// `used` says whether a placeholder in the piece received the arguments: $ARGUMENTS, a $n or $ARGUMENTS[n] with an
// argument at its place, or a name. A $n or $ARGUMENTS[n] with none stays as written and does not count; a name with
// none is empty and counts. A name is filled only as a whole word: with the name `issue`, `$issues` stays. One
// backslash just before a placeholder keeps it as written, without the backslash; two or more stay and the placeholder
// is filled; a backslash before any other `$`, `${CLAUDE_*}` included, is left as it is.
export function fill(piece: string, values: FillValues): { text: string; used: boolean } {
  const parts = split(values.args);
  const variables: Record<string, string> = {
    CLAUDE_SKILL_DIR: values.skillDir,
    CLAUDE_SESSION_ID: values.sessionId,
    CLAUDE_PROJECT_DIR: values.projectDir,
    CLAUDE_EFFORT: values.effort,
  };
  const names = values.names
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map(escaped);
  const named = names.length ? `|\\$(${names.join("|")})(?![A-Za-z0-9_])` : "";
  const pattern = new RegExp(`(\\\\*)(${PLACEHOLDERS}${named})`, "g");
  let used = false;
  const filled = piece.replace(pattern, (_match, slashes: string, token: string, index?: string, n?: string,
    name?: string) => {
    if (slashes.length === 1) return token;
    let value: string;
    const at = index ?? n;
    if (token === "$ARGUMENTS") value = values.args;
    else if (at !== undefined) {
      const part = parts[Number(at)];
      if (part === undefined) return slashes + token;
      value = part;
    }
    // Only a name is left (with no names there is no name group, and `name` would be the match's offset).
    else value = parts[values.names.indexOf(name ?? "")] ?? "";
    used = true;
    return slashes + value;
  });
  return { text: filled.replace(VARIABLES, (match, variable: string) => variables[variable] ?? match), used };
}

// When no piece of the skill uses the arguments, they are added at the end, as Claude Code adds them.
export const addArguments = (text: string, args: string) => (args.trim() ? `${text}\n\nARGUMENTS: ${args}` : text);
