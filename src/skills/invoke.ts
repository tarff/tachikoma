import { visible } from "../core/permissions.js";
import { truncateLeaving } from "../core/session.js";
import type { Result, Tasks } from "../core/tasks.js";
import type { Provider } from "../core/types.js";
import type { Executor } from "../exec/executor.js";
import { type Expanded, type Expanding, expand, hasCommands } from "./commands.js";
import { toolsTaken } from "./disallowed.js";
import { type Skill, writes } from "./load.js";
import { type Chosen, type Choosing, turnModel } from "./models.js";

// The one path every way of running a skill takes (release 10 plan, step 12): the `skill` tool, a typed `/name` (step
// 15) and -p (step 18). It fills the skill's text and runs its commands (commands.ts), and holds no window state: what
// it needs comes from its caller, the session's own gate among it. `models`: what choosing a typed skill's model for
// its turn needs (step 16; models.ts), none where no model is chosen; `ask`: the caller's way to ask the user, none
// with -p. `fork`: what a fork skill's subagent needs (step 17). `waiting`: the caller's way to say that, from now until
// the call it returns is made, it only waits for a subagent, the tool call's when the model started the skill and the
// turn's when the user typed it (release 12a plan, step 16; A14). No `executor`: no command may run, as in a loop's round
// with the sandbox off, and a skill that has any is refused (release 13a plan-stage2c, D16). `subagent`: the skill runs in
// a subagent of its caller's, that round, so its model's lines and question are in a subagent's words, and its text begins
// without the line naming its folder, which a round cannot open (piece 15a-2).
export type Invoking = Omit<Expanding, "skill" | "executor"> & {
  skill: Skill;
  executor?: Executor;
  models?: Choosing;
  ask?: (question: string) => Promise<boolean>;
  fork?: Forking;
  waiting?: () => () => void;
  subagent?: true;
};

// A fork skill's subagent (release 10 plan, step 17; Q10): started through the subagents' `tasks`, whose `worker` is
// the model that would otherwise run it (the configured subagent model, or the session's lead); `wait`: with -p, which
// has no later turn to read a background answer in, and in a loop's round (tools/skill.ts, roundSkills), it is always
// waited for (as delegate.ts does). `tasks.writes`: whether a writer can be started (release 12b plan, step 30).
export interface Forking {
  tasks: Pick<Tasks, "start" | "worker" | "writes">;
  wait: boolean;
}

// The filled text; the tools its `disallowed-tools` take away, by Tachikoma's names (disallowed.ts), for the caller to
// take away for the turn; and the lines for the user, the commands' `Not run` and `Ran anyway` lines, then those about
// its `disallowed-tools`. Or the one line that says why the skill did not run, with the lines gathered before it
// stopped, and `declined` when it was refused rather than failed (commands.ts, Expanded). `model`: the model a skill
// the user typed runs its turn on, none for the lead as it is (step 16), and `followsEffort` when a live effort change
// reaches it too (models.ts). For a fork skill the text is its subagent's answer, or, with `started` its id, the line
// that it started in the background; its tools are taken from the subagent, none from the lead (step 17).
export type Invoked =
  | { text: string; taken: string[]; notes: string[]; model?: Provider; followsEffort?: true; started?: string }
  | { refused: string; notes?: string[]; declined?: true };

// Said before the skill's model is chosen, so no question comes first (the user's wording).
const noCommands = (name: string) =>
  `/${visible(name)} was not run: it has commands, and this loop's rounds cannot run commands, as the sandbox is off.`;

export async function invoke(i: Invoking): Promise<Invoked> {
  if (!i.executor && hasCommands(i.skill)) return { refused: noCommands(i.skill.name) };
  if (i.skill.context === "fork") return forked(i);
  // A skill the user typed has its turn's model chosen first, so a question about it comes before its commands run, and
  // a stop there runs none of them. The model's own call keeps the session's model, as in Claude Code.
  const chosen = i.invokedBy === "user" && i.models
    ? await turnModel({ ...i.models, skill: i.skill, hooks: i.hooks, ask: i.ask, signal: i.signal, ...(i.subagent && { fork: true }) })
    : { notes: [] };
  if (!chosen) throw new Error("Cancelled"); // as a stop while a command runs (commands.ts)
  const r = await expanded({ ...i, effort: effortOf(chosen, i.effort) });
  if ("refused" in r) {
    const notes = [...chosen.notes, ...(r.notes ?? [])];
    return { ...r, ...(notes.length && { notes }) };
  }
  const taken = toolsTaken(i.skill.name, i.skill.disallowedTools);
  const follows = chosen.followsEffort && { followsEffort: true as const };
  const model = chosen.model && { model: chosen.model, ...follows };
  return { text: r.text, taken: taken.names, notes: [...chosen.notes, ...r.notes, ...taken.lines], ...model };
}

// The effort `${CLAUDE_EFFORT}` is filled in with: the one the skill's request really runs at, its model's when one is
// chosen for it (the skill's own effort, or the effort in force that models.ts gave it), else `otherwise`, the lead's
// for an inline skill and the worker's for a fork skill's subagent (Codex's second final review, the user's choice).
const effortOf = (chosen: Chosen, otherwise: string) => (chosen.model ? (chosen.model.effort ?? "") : otherwise);

// The skill's filled text (commands.ts), after one line naming the skill's folder on the host and a blank line, as
// Claude Code begins a skill's text, so the model can run the skill's scripts by their full paths (step 19b, the
// user's choice after step 19). Before an inline skill's text, the model's call and a typed one alike, and a fork's
// task; none before a file read with `file` (tools/skill.ts), which does not come here. In the sandbox the host's
// folder is not there (sandbox/mounts.ts), so no line: `where` is "box" exactly when the sandbox is on (cli.tsx). None in
// a loop's round either (`subagent`), nor for the subagent its skill starts.
async function expanded(i: Invoking): Promise<Expanded> {
  const r = await expand({ ...i, executor: i.executor! }); // none only for a skill without commands (invoke)
  if ("refused" in r || i.where === "box" || i.subagent) return r;
  return { ...r, text: `Base directory for this skill: ${visible(i.skill.folder)}\n\n${r.text}` };
}

// A fork skill (design, "`context: fork`"; A5, A6): its subagent's model chosen first, however the skill was started,
// against the model that would otherwise run it, which sees no conversation, only the skill's text, the launch's
// dollar-limit check passed on (release 12a plan, step 21); then its commands
// run through the ask and the hooks; then the filled text is the subagent's whole task, its `disallowed-tools` taken
// from it for its whole run. The subagent writes, in its own copy, when `agent` is left out or is general-purpose and a
// writer can be started, else it reads (release 12b plan, step 30; choice 8); its commands have run by then, on the
// lead's side and through the lead's gate, before its copy is made (choice 18); for a loop's round, in the round's place
// and through its gate (release 13a plan-stage2c, D16). In the background unless the skill
// says otherwise or the caller must wait; a subagent waited for stops with the caller's turn, and its answer is given
// as delegate gives one.
async function forked(i: Invoking): Promise<Invoked> {
  const { tasks, wait } = i.fork!;
  const { make, unpriced, picked } = i.models ?? {};
  const choosing = make && { lead: tasks.worker, make, unpriced, picked };
  const chosen = choosing
    ? await turnModel({ ...choosing, skill: i.skill, hooks: i.hooks, ask: i.ask, signal: i.signal, fork: true })
    : { notes: [] };
  if (!chosen) throw new Error("Cancelled");
  const r = await expanded({ ...i, effort: effortOf(chosen, tasks.worker.effort ?? "") });
  if ("refused" in r) {
    const notes = [...chosen.notes, ...(r.notes ?? [])];
    return { ...r, ...(notes.length && { notes }) };
  }
  const taken = toolsTaken(i.skill.name, i.skill.disallowedTools);
  const notes = [...chosen.notes, ...r.notes, ...taken.lines];
  const background = i.skill.background && !wait;
  const name = visible(i.skill.name);
  const t = tasks.start(r.text, {
    description: `skill ${name}`,
    background,
    ...(chosen.model && { model: chosen.model }),
    ...(taken.names.length && { takenAway: taken.names }),
    ...(!background && i.signal && { signal: i.signal }),
    ...(tasks.writes && writes(i.skill) && { writes: true }),
  });
  if (background) {
    // A typed skill's start is said to the user, whose prompt row shows nothing of it; a call's result row says it.
    const said = i.invokedBy === "user" ? [`/${name} started ${t.id} in the background.`] : [];
    const text = `Started ${t.id} in the background; its answer will come in a later message.`; // delegate's words
    return { text, taken: [], notes: [...notes, ...said], started: t.id };
  }
  // Only waiting for the subagent's answer, for working time (release 12a plan, step 16; A14).
  const waited = i.waiting?.();
  let done: Result;
  try {
    done = await t.done;
  } finally {
    waited?.();
  }
  if (i.signal?.aborted) throw new Error("Cancelled");
  return { text: answerOf(t.id, done), taken: [], notes };
}

// A subagent's answer as delegate gives it: a failure the answer too, and a hook's stop after the answer with the
// stop's line kept whole after a cut answer (release 8b plan, Task 9's re-check).
function answerOf(id: string, r: Result): string {
  if (r.stop) return `${truncateLeaving(r.stop.answer, r.stop.line.length + 1)}\n${r.stop.line}`;
  return r.state === "failed" ? `${id} failed: ${r.text}` : r.text;
}
