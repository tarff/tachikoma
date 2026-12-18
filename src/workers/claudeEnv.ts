import { commandEnv } from "../exec/env.js";
import type { WorkerForm } from "./claudeText.js";

// The variables a Claude Code worker never inherits (release 12c plan, step 3; the design's section 2): each would sign
// it in some other way than its form's, silently, as the design's checks found.
export const NEVER_INHERITED = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
];

// The names removed inside a box (step 15): all of them for the plan form; for the key form all but ANTHROPIC_API_KEY,
// the one variable passed in on purpose, which a removal after it was passed in would take away again.
export const boxRemoved = (form: WorkerForm) =>
  form === "plan" ? [...NEVER_INHERITED] : NEVER_INHERITED.filter((name) => name !== "ANTHROPIC_API_KEY");

// The environment a worker gets on the host: what commandEnv leaves, less the names above, in any case of the name, as
// commandEnv treats names. The key form then gets the user's ANTHROPIC_API_KEY back from `env` (on Windows whatever the
// case of its name, as Windows reads it), or noKey when there is none (W98d); an empty key is none, as Tachikoma's own
// provider has it.
export function workerEnv(
  form: WorkerForm,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { env: NodeJS.ProcessEnv } | { noKey: true } {
  const kept = ([name]: [string, unknown]) => !NEVER_INHERITED.includes(name.toUpperCase());
  const out = Object.fromEntries(Object.entries(commandEnv(env, platform)).filter(kept));
  if (form === "plan") return { env: out };
  const isKey = (name: string) => (platform === "win32" ? name.toUpperCase() : name) === "ANTHROPIC_API_KEY";
  const key = Object.entries(env).findLast(([name]) => isKey(name))?.[1];
  return key ? { env: { ...out, ANTHROPIC_API_KEY: key } } : { noKey: true };
}
