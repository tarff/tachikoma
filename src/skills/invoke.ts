import { visible } from "../core/permissions.js";
import { type Expanding, expand } from "./commands.js";
import { toolsTaken } from "./disallowed.js";
import type { Skill } from "./load.js";

// The one path every way of running a skill takes (release 10 plan, step 12): the `skill` tool, a typed `/name` (step
// 15) and -p (step 18). It fills the skill's text and runs its commands (commands.ts), and holds no window state: what
// it needs comes from its caller, the session's own gate among it.
export type Invoking = Omit<Expanding, "skill"> & { skill: Skill };

// The filled text; the tools its `disallowed-tools` take away, by Tachikoma's names (disallowed.ts), for the caller to
// take away for the turn; and the lines for the user, the commands' `Not run` and `Ran anyway` lines, then those about
// its `disallowed-tools`. Or the one line that says why the skill did not run, with the lines gathered before it
// stopped, and `declined` when it was refused rather than failed (commands.ts, Expanded).
export type Invoked =
  | { text: string; taken: string[]; notes: string[] }
  | { refused: string; notes?: string[]; declined?: true };

const LATER = "(built in a later step)";

export async function invoke(i: Invoking): Promise<Invoked> {
  // A fork skill runs in a subagent, which step 17 builds.
  if (i.skill.context === "fork") {
    const name = visible(i.skill.name);
    return { refused: `Skill ${name} has \`context: fork\` in frontmatter, which Tachikoma does not run yet ${LATER}` };
  }
  const r = await expand(i);
  if ("refused" in r) return r;
  const taken = toolsTaken(i.skill.name, i.skill.disallowedTools);
  return { text: r.text, taken: taken.names, notes: [...r.notes, ...taken.lines] };
}
