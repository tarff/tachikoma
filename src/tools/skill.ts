import { z } from "zod";
import type { Budget } from "../core/budget.js";
import { Declined, type Owner, type PermissionGate } from "../core/permissions.js";
import type { TypedSkill } from "../core/session.js";
import type { Provider, ToolSpec } from "../core/types.js";
import type { Executor } from "../exec/executor.js";
import type { Hooks } from "../hooks/hooks.js";
import { skillFile, type SkillFile } from "../skills/files.js";
import { type Forking, type Invoking, invoke } from "../skills/invoke.js";
import { listing } from "../skills/listing.js";
import type { Skill } from "../skills/load.js";
import { switchOn } from "../skills/paths.js";
import type { Choosing } from "../skills/models.js";
import type { Registry } from "../skills/registry.js";
import { DEFAULT_TIMEOUT } from "./commands.js";
import { defineTool, type Tool } from "./tool.js";

// The `skill` tool (release 10 plan, step 12): the model runs a skill with it, by the skill's name and its arguments,
// the input Claude Code's Skill tool takes (the user's answer to step 1, item 15). Its description holds the list of
// skills the model may use (Q6 (a)), cut per request by the session (listed). The lead's alone: subagents never get it.

const DESCRIPTION =
  "Run a skill: instructions for one kind of task, returned for you to follow. When one of the skills below fits the " +
  "task, call this before you start, with the skill's name, and in args anything the skill should be given. To read " +
  "a file that a skill's text names, call this with the skill's name and in file the file's path inside the skill's " +
  "folder; that returns the file and does not run the skill.\n\n" +
  "Skills:\n";

type SkillContext = Omit<Invoking, "skill" | "args" | "invokedBy" | "signal">;

// `uses`: each skill's uses in this session, by listed name, which the call counts and the list drops descriptions by
// (Q7 (a)); `active`: the `paths` skills switched on (step 14). `context`: what the shared path needs from the launch,
// read at each call, the session's own gate among it, and the window's way to ask, for a fork skill's model the model
// calls (step 17; A5), none with -p. `takeAway`: the tools the skill's `disallowed-tools` take away, for the rest of
// the turn (step 11); `note`: a line for the user, `atLoad` when it is one the launch says as it loads the skills, such as
// that one was skipped. The registry's `read` reads the skills again (below); a launch gives the whole registry, a test
// that reads no file may leave it out.
export interface SkillToolOptions {
  registry: Pick<Registry, "model" | "lookup" | "kept"> & Partial<Pick<Registry, "read">>;
  uses: Map<string, number>;
  active: Set<string>;
  context: () => SkillContext;
  takeAway: (names: readonly string[]) => void;
  note: (line: string, atLoad?: boolean) => void;
}

// `listed`: the tool's spec for one request, its list cut for the lead's window and tokens per character (listing.ts),
// with the line to show when the names alone are over the list's budget. `spec` is the list whole, as it is when no
// size is known yet, at the launch's start line. `switchOn`: the `paths` skills a file the lead's file tool worked on
// matches join `active` (step 14; skills/paths.ts), `rel` the file's path from the project's root.
// `typed`: a skill the user typed as `/name args` (release 10 plan, step 15), whatever its spelling, the caller having
// found it one the user may type: its UserPromptExpansion fields (A2; the checks' answer 3), and its run through the
// shared path as the user's, one use counted when it runs. The session fires the event, then runs it. `ask`: the
// window's way to ask the user, for the question before a model of another provider (step 16); none with -p.
export interface SkillTool extends Tool {
  listed(window: number | null, tokens: (chars: number) => number | null): { spec: ToolSpec; over?: string };
  switchOn(rel: string): void;
  typed(skill: Skill, args: string, ask?: (question: string) => Promise<boolean>): TypedSkill;
}

// A skill the user typed (SkillTool's `typed`), its run through the shared path in `context`, read as it runs.
const typedSkill = (skill: Skill, args: string, context: () => SkillContext): TypedSkill => ({
  fields: {
    expansion_type: "slash_command",
    command_name: skill.name,
    command_args: args,
    command_source: skill.source,
  },
  run: (signal, waiting) =>
    invoke({ ...context(), skill, args, invokedBy: "user", ...(signal && { signal }), ...(waiting && { waiting }) }),
});

// One of a skill's own files, read by Tachikoma (release 10 plan, step 13): a user or project skill's is reached from its
// skills folder as kept at launch (step 13's review), a built-in one's from the package's own.
const fileOf = (skill: Skill, file: string, kept: Registry["kept"]): Promise<SkillFile> =>
  skillFile(skill, file, skill.source === "builtin" ? undefined : kept[skill.source === "userSettings" ? "user" : "project"]);

// The maker of a round's `skill_file` (release 13a plan-stage2c, piece 15a-1; its words approved by the user on 2026-12-25):
// tied to `skill`, the one the loop handed the round, never looked up again by its name, so it reaches no other skill's
// files. `kept`, the skills folders as kept at launch, is read at each call.
export type SkillFileMaker = (skill: Skill) => Tool;
export const skillFileTool = (kept: () => Registry["kept"]): SkillFileMaker => (skill) =>
  defineTool(
    "skill_file",
    "Read a file from the folder of the skill you were given, such as a reference file that the skill's text names. " +
      "In file, the file's path inside that folder. It only reads: it cannot list the folder, change a file or run anything.",
    z.object({ file: z.string().min(1).describe("The file's path inside the skill's folder, such as reference.md or docs/steps.md.") }),
    async ({ file }) => {
      const f = await fileOf(skill, file, kept());
      if ("refused" in f) throw new Error(f.refused);
      return f.text;
    },
  );

// Where a loop's round runs its prompt's skill (release 13a plan-stage2c, D16; core/tasks.ts): the round's own folder as
// its commands see it, gate and hooks, its box's command runner, none with the sandbox off, when no command may run, the
// model it started with, the owner its questions name, what it is told the skill's own model with (models.ts), none once
// that takes part no longer by the round's choice, and the subagents' tasks, for a skill that runs as one (`context: fork`),
// which then has the round's own skill_file too (piece 15a-3).
export interface RoundPlace {
  root: string;
  gate: PermissionGate;
  hooks?: Hooks;
  executor?: Executor;
  model: Provider;
  owner: Owner;
  picked: (model: Provider | undefined) => void;
  tasks: Forking["tasks"];
  skillFile: Tool;
}
export type RoundSkill = (skill: Skill, args: string, place: RoundPlace) => TypedSkill;

// What a round's skill needs of the launch: how a model is made and the dollar-limit check, as a typed skill's (models.ts),
// and the way to ask the user in the name of the round.
export interface RoundLaunch extends Pick<Choosing, "make" | "unpriced"> {
  sessionId: string;
  ask?: (question: string, owner: Owner) => Promise<boolean>;
  budget?: Budget;
}

// The maker of a round's typed skill (D16): the same path as a typed skill's, in the round's place and never the lead's.
// `launch` is read as the skill runs.
export const roundSkills = (launch: () => RoundLaunch): RoundSkill => (skill, args, place) =>
  typedSkill(skill, args, () => {
    const { sessionId, make, unpriced, ask, budget } = launch();
    return {
      sessionId,
      projectDir: place.root,
      cwd: place.root,
      effort: place.model.effort ?? "",
      gate: place.gate,
      ...(place.hooks && { hooks: place.hooks }),
      ...(place.executor && { executor: place.executor }),
      where: place.executor ? "box" : "host",
      timeout: DEFAULT_TIMEOUT,
      models: { lead: place.model, make, ...(unpriced && { unpriced }), picked: place.picked },
      subagent: true,
      // Its subagent is the round's own, working in a copy of the round's and merged into it, and always waited for. Once
      // started, it names its model as taking part itself.
      fork: {
        wait: true,
        tasks: {
          start: (task, opts) => {
            const t = place.tasks.start(task, { ...opts, parent: place.owner.id, skillFile: place.skillFile });
            place.picked(undefined);
            return t;
          },
          get worker() { return place.tasks.worker; },
          writes: place.tasks.writes,
        },
      },
      // The window shows no owner's name with a question of this kind, so the question names the round itself.
      ...(ask && { ask: (question: string) => ask(`${place.owner.id}: ${question}`, place.owner) }),
      ...(budget && { budget }),
    };
  });

export function skillTool(o: SkillToolOptions): SkillTool {
  const tool = defineTool(
    "skill",
    DESCRIPTION,
    z.object({ skill: z.string().min(1), args: z.string().optional(), file: z.string().min(1).optional() }),
    async ({ skill: name, args, file }, ctx) => {
      const skill = o.registry.lookup(name);
      // Only a skill on the model's list: none with disable-model-invocation, nor a `paths` skill not yet switched on.
      if (!skill || skill.disableModelInvocation || (skill.paths.length > 0 && !o.active.has(skill.name))) {
        throw new Error(`Unknown skill: ${name}`);
      }
      // One of the skill's own files, read by Tachikoma (step 13): the skill does not run, and no use is counted.
      if (file !== undefined) {
        const f = await fileOf(skill, file, o.registry.kept);
        // Another folder in the place of the skill's: this call stays refused, and the skills are read again for the next
        // one (release 13a plan-stage2c, piece 15a-2); when that fails or does not find this one, the next refusal tries it
        // anew. What it skipped is said, though it is not taken (piece 2c-16).
        if ("refused" in f && f.replaced) {
          for (const line of (await o.registry.read?.(skill).catch(() => [])) ?? []) o.note(line, true);
        }
        if ("refused" in f) throw new Error(f.refused);
        return f.text;
      }
      const signal = ctx.signal && { signal: ctx.signal };
      const waiting = ctx.waiting && { waiting: ctx.waiting }; // a fork skill's wait (release 12a plan, step 16)
      const r = await invoke({ ...o.context(), skill, args: args ?? "", invokedBy: "claude", ...signal, ...waiting });
      if ("refused" in r) {
        // The lines gathered before it stopped still reach the user; a refusal is a declined call, as the shell tool's
        // own, with no error logged and no PostToolUseFailure, and a failure a failed one (step 12's review).
        for (const line of r.notes ?? []) o.note(line);
        throw r.declined ? new Declined(r.refused) : new Error(r.refused);
      }
      o.uses.set(skill.name, (o.uses.get(skill.name) ?? 0) + 1);
      for (const line of r.notes) o.note(line);
      o.takeAway(r.taken);
      // A fork skill's subagent started in the background: not a call that worked, for the lesson ask, as delegate's.
      if (r.started !== undefined) ctx.running?.();
      return r.text;
    },
  );
  const listed = (window: number | null, tokens: (chars: number) => number | null) => {
    const l = listing({ registry: o.registry, window, tokens, uses: o.uses, active: o.active });
    return { spec: { ...tool.spec, description: DESCRIPTION + l.text }, ...(l.over !== undefined && { over: l.over }) };
  };
  const switched = (rel: string) => switchOn(o.registry, o.active, rel);
  const typed = (skill: Skill, args: string, ask?: (question: string) => Promise<boolean>): TypedSkill => {
    const { fields, run } = typedSkill(skill, args, () => ({ ...o.context(), ...(ask && { ask }) }));
    return {
      fields,
      run: async (signal, waiting) => {
        const r = await run(signal, waiting);
        if (!("refused" in r)) o.uses.set(skill.name, (o.uses.get(skill.name) ?? 0) + 1);
        return r;
      },
    };
  };
  return { ...tool, spec: listed(null, () => null).spec, listed, switchOn: switched, typed };
}
