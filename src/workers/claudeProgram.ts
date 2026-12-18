import { onPath } from "../exec/env.js";

// The program a Claude Code task starts (release 12c plan, step 6): `claude` by its full path, from the first folder on
// PATH that holds it, or nothing when none does (W98c). On Windows only claude.exe counts: an install that is only a
// .cmd file is "not found", a known limit (A10). `args` come before the run's own; the tests' stand-in gives Node and
// its script here (step 7).
export interface Program {
  file: string;
  args: string[];
}

export function claudeProgram(env: NodeJS.ProcessEnv = process.env): Program | undefined {
  const file = onPath("claude", env);
  return file === undefined ? undefined : { file, args: [] };
}
