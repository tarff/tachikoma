import { notAWorker, type WorkerForm } from "./claudeText.js";

// Claude Code workers by name (release 12c plan, step 2; answers.md item 7, Q5 answer 1): claude-code on the user's
// Claude plan, claude-code-api on the API key, each with an optional model after a colon, which must not be empty.
const FORMS: [string, WorkerForm][] = [
  ["claude-code-api", "key"],
  ["claude-code", "plan"],
];

// A worker name's form and model, or undefined for any text that is not one of the four forms.
export function readWorker(text: string): { form: WorkerForm; model?: string } | undefined {
  for (const [name, form] of FORMS) {
    if (text === name) return { form };
    if (text.startsWith(`${name}:`) && text.length > name.length + 1) return { form, model: text.slice(name.length + 1) };
  }
  return undefined;
}

export const isClaudeCode = (text: string) => readWorker(text) !== undefined;

// Whether a spec for a model Tachikoma makes names Claude Code, for W114: the four forms, and the two with nothing after
// the colon, which a list refuses (W113) but which are still Claude Code's names (release 12c plan, step 2's review;
// answers.md item 16).
export const namesClaudeCode = (text: string) =>
  FORMS.some(([name]) => text === name || text.startsWith(`${name}:`));

// The list as --workers and the settings file give it: each entry without spaces around it, as --status's are, and each
// once, where it first appears; one that is not a worker name is W113, `where` naming the flag or the entry.
export function workerList(entries: readonly string[], where: string): string[] {
  const names = entries.map((entry) => {
    const name = entry.trim();
    if (!isClaudeCode(name)) throw new Error(notAWorker(where, name));
    return name;
  });
  return [...new Set(names)];
}
