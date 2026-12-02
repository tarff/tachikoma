import { visible } from "../core/permissions.js";
import type { Provider } from "../core/types.js";
import { type Expanding, expand } from "./commands.js";
import { toolsTaken } from "./disallowed.js";
import type { Skill } from "./load.js";
import { type Choosing, turnModel } from "./models.js";

// The one path every way of running a skill takes (release 10 plan, step 12): the `skill` tool, a typed `/name` (step
// 15) and -p (step 18). It fills the skill's text and runs its commands (commands.ts), and holds no window state: what
// it needs comes from its caller, the session's own gate among it. `models`: what choosing a typed skill's model for
// its turn needs (step 16; models.ts), none where no model is chosen; `ask`: the caller's way to ask the user, none
// with -p.
export type Invoking = Omit<Expanding, "skill"> & {
  skill: Skill;
  models?: Choosing;
  ask?: (question: string) => Promise<boolean>;
};

// The filled text; the tools its `disallowed-tools` take away, by Tachikoma's names (disallowed.ts), for the caller to
// take away for the turn; and the lines for the user, the commands' `Not run` and `Ran anyway` lines, then those about
// its `disallowed-tools`. Or the one line that says why the skill did not run, with the lines gathered before it
// stopped, and `declined` when it was refused rather than failed (commands.ts, Expanded). `model`: the model a skill
// the user typed runs its turn on, none for the lead as it is (step 16), and `followsEffort` when a live effort change
// reaches it too (models.ts).
export type Invoked =
  | { text: string; taken: string[]; notes: string[]; model?: Provider; followsEffort?: true }
  | { refused: string; notes?: string[]; declined?: true };

const LATER = "(built in a later step)";

export async function invoke(i: Invoking): Promise<Invoked> {
  // A fork skill runs in a subagent, which step 17 builds.
  if (i.skill.context === "fork") {
    const name = visible(i.skill.name);
    return { refused: `Skill ${name} has \`context: fork\` in frontmatter, which Tachikoma does not run yet ${LATER}` };
  }
  // A skill the user typed has its turn's model chosen first, so a question about it comes before its commands run, and
  // a stop there runs none of them. The model's own call keeps the session's model, as in Claude Code.
  const chosen = i.invokedBy === "user" && i.models
    ? await turnModel({ ...i.models, skill: i.skill, hooks: i.hooks, ask: i.ask, signal: i.signal })
    : { notes: [] };
  if (!chosen) throw new Error("Cancelled"); // as a stop while a command runs (commands.ts)
  const r = await expand(i);
  if ("refused" in r) {
    const notes = [...chosen.notes, ...(r.notes ?? [])];
    return { ...r, ...(notes.length && { notes }) };
  }
  const taken = toolsTaken(i.skill.name, i.skill.disallowedTools);
  const follows = chosen.followsEffort && { followsEffort: true as const };
  const model = chosen.model && { model: chosen.model, ...follows };
  return { text: r.text, taken: taken.names, notes: [...chosen.notes, ...r.notes, ...taken.lines], ...model };
}
