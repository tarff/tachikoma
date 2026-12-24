import { type Every, NEEDS_COMMAND, parseEvery, parseRounds, UNTIL_AND_EVERY, WINDOW_USAGE } from "../core/loopText.js";
import { errorText } from "../core/types.js";

// What a typed /loop line asks for (release 13a plan, part 2c, piece 2): a loop to start, the running one shown or stopped,
// or the one line that refuses it, not escaped (loopText.ts). `first` is the prompt's first word as typed: whether a loop
// can take it, a command or a skill, is the caller's to say.
export interface LoopStart {
  repeat: { until: string } | { every: Every };
  maxRounds?: number;
  prompt: string;
  first: string;
}
export type LoopArgs = { start: LoopStart } | "show" | "stop" | { refused: string };

const FLAG = /^--(until|every|max-rounds)(?:\s+|$)/;
// --until's command in double or single quotes; a backslash keeps a quote of that kind, any other backslash is as typed.
const QUOTED = /^(["'])((?:\\\1|(?!\\?\1)[^])*)\1(?=\s|$)/;

// `line` is the whole line, its first word /loop in any letter case. The flags come first, in any order, the last of a kind
// winning as with -p; the rest is the prompt as typed, flags and line breaks in it too (the plan's D13). A prompt that
// begins with -- is refused, so `--max-rounds=5 fix it` is not sent as one (the user's choice, 2026-12-25, QA).
export function loopArgs(line: string): LoopArgs {
  let rest = line.trim().replace(/^\S+\s*/, "");
  if (!rest) return "show";
  if (rest.toLowerCase() === "stop") return "stop";
  const typed: { until?: string; every?: string; "max-rounds"?: string } = {};
  for (let flag = FLAG.exec(rest); flag; flag = FLAG.exec(rest)) {
    const name = flag[1] as keyof typeof typed;
    rest = rest.slice(flag[0].length);
    // A flag where the value belongs, a mistyped one too: the value is missing. A command that begins with -- goes in quotes.
    const quoted = name === "until" && /^["']/.test(rest);
    const value = rest.startsWith("--") ? [""] : (quoted ? QUOTED : /^\S*/).exec(rest);
    if (!value) return { refused: WINDOW_USAGE };
    typed[name] = quoted ? value[2]!.replaceAll(`\\${value[1]}`, value[1]!) : value[0]!;
    rest = rest.slice(value[0]!.length).trimStart();
  }
  const { until, every, "max-rounds": rounds } = typed;
  if (until !== undefined && every !== undefined) return { refused: UNTIL_AND_EVERY };
  if (until !== undefined && !until.trim()) return { refused: NEEDS_COMMAND };
  try {
    const repeat = until !== undefined ? { until } : every !== undefined ? { every: parseEvery(every) } : undefined;
    if (!repeat) return { refused: WINDOW_USAGE };
    const maxRounds = rounds === undefined ? undefined : parseRounds(rounds);
    if (!rest || rest.startsWith("--")) return { refused: WINDOW_USAGE };
    return { start: { repeat, maxRounds, prompt: rest, first: rest.split(/\s+/)[0]! } };
  } catch (err) {
    return { refused: errorText(err) };
  }
}
