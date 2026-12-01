// Filling in a skill's text (release 10 plan, step 6; the design's "Arguments" paragraph, as in Claude Code). It works
// on one piece of text at a time, so the plain text and each command line are filled apart (plan A14), and in one
// pass, so nothing that arrives through an argument is filled again.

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

// The arguments one by one: apart at spaces, words in double quotes kept as one argument without the quotes.
const split = (args: string) => [...args.matchAll(/"([^"]*)"?|[^\s"]+/g)].map((m) => m[1] ?? m[0]);
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const FIXED = /\\\$|\$ARGUMENTS\[(\d+)\]|\$ARGUMENTS|\$(\d+)|\$\{(CLAUDE_SKILL_DIR|CLAUDE_SESSION_ID|CLAUDE_PROJECT_DIR|CLAUDE_EFFORT)\}/;

// `used` says whether the piece refers to the arguments ($ARGUMENTS, $ARGUMENTS[n], $n or a name), a missing one too.
// `\$` is a dollar sign. A missing $n or $ARGUMENTS[n] stays as written; a missing named argument is empty. A name is
// filled only as a whole word: with the name `issue`, `$issues` stays.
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
  const pattern = new RegExp(FIXED.source + (names.length ? `|\\$(${names.join("|")})(?![A-Za-z0-9_])` : ""), "g");
  let used = false;
  const text = piece.replace(pattern, (match, index?: string, n?: string, variable?: string, name?: string) => {
    if (match === "\\$") return "$";
    if (variable) return variables[variable] ?? match;
    used = true;
    if (match === "$ARGUMENTS") return values.args;
    const at = index ?? n;
    if (at !== undefined) return parts[Number(at)] ?? match;
    return parts[values.names.indexOf(name ?? "")] ?? "";
  });
  return { text, used };
}

// When no piece of the skill uses the arguments, they are added at the end, as Claude Code adds them.
export const addArguments = (text: string, args: string) => (args.trim() ? `${text}\n\nARGUMENTS: ${args}` : text);
