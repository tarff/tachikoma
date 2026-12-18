import { AUTH_STATUS_ARGS } from "./claudeArgs.js";
import { authUnread, NOT_LOGGED_IN, notKey, notPlan, sourceFound, type WorkerForm } from "./claudeText.js";

// The sign-in check (release 12c plan, step 5): `claude auth status --json`, run with the worker's own environment,
// says which sign-in a run would use (Part D's table). A way to run it is given, so the host and the box share the
// check: it is handed the check's arguments and gives the exit code, or what stands for it, and the ordinary output.
// It has no time limit of its own (the check answered in under 0.6 s, Part A1): the caller's stop ends it, and a
// rejection is passed on.
export type AuthStatusRun = (args: readonly string[]) => Promise<{ code: number | string; stdout: string }>;

// Undefined when the form may run, else the reason in W99's words. The answer is read before the exit code (answers.md,
// 20): loggedIn false is W99a whatever the code; W99d, with the exit code only, when there is no readable JSON answer
// holding loggedIn, authMethod and apiProvider (answers.md, 23). Only those three are read, and nothing is kept between
// calls; none of the program's own text is put in a reason but authMethod and apiProvider, as W99's {source found}, and
// those two only when made of letters, digits, '.', '_' and '-'; any other value is unread (answers.md, 24). A good
// answer passes only with exit code 0; any other code is W99d with that code (answers.md, 24).
const PLAIN = /^[A-Za-z0-9._-]+$/;
export async function checkSignIn(run: AuthStatusRun, form: WorkerForm): Promise<string | undefined> {
  const { code, stdout } = await run(AUTH_STATUS_ARGS);
  let answer: unknown;
  try {
    answer = JSON.parse(stdout);
  } catch {
    return authUnread(code);
  }
  if (typeof answer !== "object" || answer === null || Array.isArray(answer)) return authUnread(code);
  const { loggedIn, authMethod, apiProvider } = answer as Record<string, unknown>;
  if (loggedIn === false) return NOT_LOGGED_IN;
  // apiProvider missing or not text is unread too (answers.md, 23).
  if (loggedIn !== true || typeof authMethod !== "string" || typeof apiProvider !== "string") return authUnread(code);
  if (!PLAIN.test(authMethod) || !PLAIN.test(apiProvider)) return authUnread(code);
  const wanted = form === "plan" ? "claude.ai" : "api_key";
  if (authMethod === wanted && apiProvider === "firstParty") return code === 0 ? undefined : authUnread(code);
  const source = sourceFound(authMethod, apiProvider);
  return form === "plan" ? notPlan(source) : notKey(source);
}
