import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Declined, PermissionGate } from "../../src/core/permissions.js";
import { Session } from "../../src/core/session.js";
import { Tasks } from "../../src/core/tasks.js";
import type { Provider } from "../../src/core/types.js";
import type { ExecResult, Executor } from "../../src/exec/executor.js";
import { combine } from "../../src/hooks/answer.js";
import type { Hooks } from "../../src/hooks/hooks.js";
import type { Invoking } from "../../src/skills/invoke.js";
import { type Skill, skillFrom } from "../../src/skills/load.js";
import { type Kept, Registry, SUPERPOWERS } from "../../src/skills/registry.js";
import { DEFAULT_TIMEOUT } from "../../src/tools/commands.js";
import { skillTool } from "../../src/tools/skill.js";
import { Bus, callTool, FakeProvider, reply, standInRun, tempContext, tempDir } from "../helpers.js";

// The `skill` tool (release 10 plan, step 12; Q6 (a)): its description holds the list of skills the model may use
// (step 8), and a call runs a listed skill through the shared path (skills/invoke.ts) with invoked_by "claude".

const skillOf = (name: string, front = ""): Skill => {
  const text = `---\nname: ${name}\ndescription: does ${name}\n${front}---\n${name} $ARGUMENTS: !\`echo ${name}\`\n`;
  return skillFrom(text, `/skills/${name}`, "userSettings").skill!;
};
// The line naming a skill's folder, then a blank line, that its text begins with on the host (step 19b).
const line = (folder: string) => `Base directory for this skill: ${folder}\n\n`;

// The tool's own words, before the list.
const HEAD =
  "Run a skill: instructions for one kind of task, returned for you to follow. When one of the skills below fits the " +
  "task, call this before you start, with the skill's name, and in args anything the skill should be given. To read " +
  "a file that a skill's text names, call this with the skill's name and in file the file's path inside the skill's " +
  "folder; that returns the file and does not run the skill.\n\n" +
  "Skills:\n";
const OVER =
  "The skills list is over its budget of 1% of the model's context window even with every description left out, so " +
  "every name is still sent.";

// `blocked`: the commands a stand-in PreSkillShellCommand hook blocks, with its reason; `fails`: those that exit 1.
interface Stand {
  blocked?: Record<string, string>;
  fails?: string[];
  kept?: { user: Kept; project: Kept };
  more?: () => Partial<Omit<Invoking, "skill" | "args" | "invokedBy" | "signal">>; // more of what the launch gives
  registry?: Registry; // a real one, in place of the stand-in over `skills`
}
function setup(skills: Skill[], answers: boolean[] = [], o: Stand = {}) {
  const ran: string[] = [];
  const taken: string[][] = [];
  const notes: string[] = [];
  const uses = new Map<string, number>();
  const active = new Set<string>();
  const executor: Executor = {
    exec: () => Promise.reject(new Error("not used")),
    start: (handed) => {
      const command = handed.replace(/^exec 2>&1\n/, "");
      ran.push(command);
      const code = o.fails?.includes(command) ? 1 : 0;
      const end: ExecResult = { code, signal: null, stdout: `out of ${command}\n`, stderr: "" };
      return standInRun(Promise.resolve(end));
    },
  };
  const gate = new PermissionGate("project", async () => answers.shift() ?? true);
  const hooks = {
    fire: async (_event: string, fields: { tool_input: { command: string } }) => {
      const block = o.blocked?.[fields.tool_input.command];
      return { ...combine("PreSkillShellCommand", []), ...(block !== undefined && { block }) };
    },
  } as unknown as Hooks;
  const tool = skillTool({
    registry: o.registry ?? {
      model: () => skills.filter((s) => !s.disableModelInvocation),
      lookup: (n) => skills.find((s) => s.name === n),
      kept: o.kept ?? { user: { refused: "not used" }, project: { refused: "not used" } },
    },
    uses,
    active,
    context: () => ({
      sessionId: "session-1",
      projectDir: "/work",
      effort: "",
      gate,
      hooks,
      executor,
      cwd: "/work",
      where: "host",
      timeout: DEFAULT_TIMEOUT,
      platform: "linux",
      gitBash: () => null,
      onPath: () => "/usr/bin/bash",
      ...o.more?.(),
    }),
    takeAway: (names) => taken.push([...names]),
    note: (line) => notes.push(line),
  });
  return { tool, ran, taken, notes, uses, active };
}

describe("skill tool", () => {
  it("describes itself with the list of skills the model may use, whole until a window and a size are given", () => {
    const hidden = skillOf("hidden", "disable-model-invocation: true\n");
    const s = setup([skillOf("alpha"), hidden, skillOf("lazy", "paths: src/**\n")]);
    expect(s.tool.spec.name).toBe("skill");
    expect(s.tool.spec.description).toBe(`${HEAD}- alpha: does alpha`);
    expect(s.tool.listed(null, () => null)).toEqual({ spec: s.tool.spec });
    s.active.add("lazy");
    expect(s.tool.listed(null, () => null).spec.description).toBe(`${HEAD}- alpha: does alpha\n- lazy: does lazy`);
    // Over 1% of the window once a size is known: descriptions go first, and the names alone over it say so.
    const cut = s.tool.listed(100, (chars) => chars);
    expect(cut.spec.description).toBe(`${HEAD}- alpha\n- lazy`);
    expect(cut.over).toBe(OVER);
  });

  it("runs a listed skill: its text with output in place, a use counted, its tools taken, its lines said", async () => {
    const s = setup([skillOf("alpha", 'disallowed-tools: ["Bash(rm *)"]\n')]);
    const ctx = await tempContext();
    expect(await s.tool.run({ skill: "alpha", args: "now" }, ctx)).toBe(
      `${line("/skills/alpha")}alpha now: out of echo alpha\n`,
    );
    expect(s.ran).toEqual(["echo alpha"]);
    expect([...s.uses]).toEqual([["alpha", 1]]);
    expect(s.taken).toEqual([["shell"]]);
    expect(s.notes).toEqual([
      '/alpha takes the whole shell tool away for "Bash(rm *)": Tachikoma cannot take away part of a tool.',
    ]);
    expect(await s.tool.run({ skill: "alpha" }, ctx)).toBe(`${line("/skills/alpha")}alpha : out of echo alpha\n`);
    expect([...s.uses]).toEqual([["alpha", 2]]);
  });

  it("refuses a name not on the model's list with one line, running nothing: hidden, paths off, unknown", async () => {
    const s = setup([skillOf("hidden", "disable-model-invocation: true\n"), skillOf("lazy", "paths: src/**\n")]);
    const ctx = await tempContext();
    for (const name of ["hidden", "lazy", "nope"]) {
      await expect(s.tool.run({ skill: name }, ctx)).rejects.toThrow(`Unknown skill: ${name}`);
    }
    expect([s.ran, [...s.uses], s.taken, s.notes]).toEqual([[], [], [], []]);
    s.active.add("lazy");
    expect(await s.tool.run({ skill: "lazy" }, ctx)).toBe(`${line("/skills/lazy")}lazy : out of echo lazy\n`);
  });

  it("gives the one line when the skill does not run, counting no use and taking nothing away", async () => {
    const s = setup([skillOf("alpha", 'disallowed-tools: ["Bash"]\n')], [false]);
    const ctx = await tempContext();
    // A refusal, the user's no here, is a declined call, as the shell tool's own (step 12's review); the rest fail.
    const declined = 'Shell command permission check failed for pattern "echo alpha"';
    const no = s.tool.run({ skill: "alpha" }, ctx);
    await expect(no).rejects.toThrow(declined);
    await expect(no).rejects.toBeInstanceOf(Declined);
    expect([s.ran, [...s.uses], s.taken, s.notes]).toEqual([[], [], [], []]);
  });

  // Step 12's review (the user's choice): the lines gathered before the skill stopped still reach the user.
  it("says the lines gathered before a skill that then does not run, its failure no refusal", async () => {
    const text = "---\nname: pair\ndescription: two\n---\n!`echo one`\n!`echo two`\n";
    const pair = skillFrom(text, "/skills/pair", "userSettings");
    const s = setup([pair.skill!], [], { blocked: { "echo one": "nope" }, fails: ["echo two"] });
    const failed = s.tool.run({ skill: "pair" }, await tempContext());
    await expect(failed).rejects.toThrow('Shell command failed for pattern "echo two":\nout of echo two');
    await expect(failed).rejects.not.toBeInstanceOf(Declined);
    expect([s.ran, s.notes]).toEqual([["echo two"], ["Not run in /pair: echo one (blocked by hook: nope)"]]);
    expect([[...s.uses], s.taken]).toEqual([[], []]);
  });

  // Step 13 (Q5 part 1 (a)): one of a skill's own files, which Tachikoma reads itself (skills/files.ts).
  it("reads one of a listed skill's files with file, running nothing and counting no use", async () => {
    const folder = path.join(tempDir("tachi-skilltool-"), "alpha");
    await mkdir(folder);
    await writeFile(path.join(folder, "ref.md"), "the reference");
    const alpha = skillFrom("---\nname: alpha\ndescription: does alpha\n---\n!`echo alpha`\n", folder, "userSettings");
    const st = await stat(path.dirname(folder), { bigint: true });
    const kept = { real: path.dirname(folder), id: `${st.dev}:${st.ino}`, missing: [] };
    const hidden = skillOf("hidden", "disable-model-invocation: true\n");
    const s = setup([alpha.skill!, hidden], [], { kept: { user: kept, project: { refused: "not used" } } });
    const ctx = await tempContext();
    expect(await s.tool.run({ skill: "alpha", file: "ref.md" }, ctx)).toBe("the reference");
    const missing = s.tool.run({ skill: "alpha", file: "nope.md" }, ctx);
    await expect(missing).rejects.toThrow("The skill alpha has no file nope.md.");
    await expect(missing).rejects.not.toBeInstanceOf(Declined);
    await expect(s.tool.run({ skill: "hidden", file: "ref.md" }, ctx)).rejects.toThrow("Unknown skill: hidden");
    expect([s.ran, [...s.uses], s.taken, s.notes]).toEqual([[], [], [], []]);
    // The user's skills folder kept at launch is the one the file is read from (step 13's review).
    const other = setup([alpha.skill!], [], { kept: { user: { ...kept, id: "0:0" }, project: kept } });
    await expect(other.tool.run({ skill: "alpha", file: "ref.md" }, ctx)).rejects.toThrow(
      "ref.md was not read: the skills folder of the skill alpha is not the one found at launch.",
    );
  });

  // Step 17: a fork skill the model calls runs in a subagent through the shared path, in the background unless it says
  // otherwise, and always waited for when the caller must wait (-p).
  it("runs a fork skill in a subagent, in the background as delegate starts one, or waited for", async () => {
    const ctx = await tempContext();
    const worker = new FakeProvider("w", [reply("found it"), reply("found it again")]);
    const tasks = new Tasks({ bus: new Bus(), max: 1, worker: () => worker, system: "sub", tools: [], ctx });
    let wait = false;
    const s = setup([skillOf("forky", "context: fork\n")], [], { more: () => ({ fork: { tasks, wait } }) });
    const running: unknown[] = [];
    const started = await s.tool.run({ skill: "forky", args: "now" }, { ...ctx, running: () => running.push(1) });
    expect(started).toBe("Started t1 in the background; its answer will come in a later message.");
    expect(running).toHaveLength(1); // not a call that worked yet, for the lesson ask
    expect(await tasks.all[0]!.done).toEqual({ state: "done", text: "found it" });
    const task = (text: string) => [{ role: "user", parts: [{ type: "text", text }] }];
    expect(worker.seen[0]).toEqual(task(`${line("/skills/forky")}forky now: out of echo forky\n`));
    wait = true;
    expect(await s.tool.run({ skill: "forky", args: "again" }, ctx)).toBe("found it again");
    expect([s.ran, [...s.uses], s.taken, s.notes]).toEqual([
      ["echo forky", "echo forky"], [["forky", 2]], [[], []], [],
    ]);
  });

  // Step 17: with no subagent model configured, the model that would otherwise run a fork's subagent is the session's
  // lead (cli.tsx: worker ?? session.lead), even during a turn a typed skill runs on a model of its own (step 16).
  it("compares a fork skill's model with the session's lead, not the model a typed skill's turn runs on", async () => {
    const ctx = await tempContext();
    const bus = new Bus();
    const lead = new FakeProvider("a", [reply("the fork's answer")]);
    const b = new FakeProvider("b", [callTool("c1", "skill", { skill: "forky" }), reply("done")]);
    const x: Provider = { id: "other:x", complete: () => Promise.reject(new Error("not used")) };
    const tasks = new Tasks({ bus, max: 1, worker: () => session.lead, system: "sub", tools: [], ctx });
    const asked: string[] = [];
    const more = () => ({
      models: { lead: session.lead, make: (spec: string) => (spec === "fake:b" ? b : x) },
      fork: { tasks, wait: true },
      ask: async (question: string) => (asked.push(question), false),
    });
    const inline = skillOf("inline", "model: fake:b\n");
    const s = setup([inline, skillOf("forky", "context: fork\nmodel: other:x\n")], [], { more });
    const session: Session = new Session({ lead, tools: [s.tool], system: "t", ctx, bus, skills: s.tool });
    await session.send("/inline", undefined, undefined, undefined, s.tool.typed(inline, ""));
    expect(asked).toEqual([
      "This skill runs on `other:x`, which will be sent the skill's filled-in text and its commands' output, not the " +
        "conversation. Go ahead",
    ]);
    expect(s.notes).toEqual(["/forky's subagent stays on fake:a: you said no to other:x."]);
    // The subagent ran on the lead, sent its task alone, none of the conversation; the turn ran on b.
    const text = `${line("/skills/forky")}forky : out of echo forky\n`;
    expect(lead.seen).toEqual([[{ role: "user", parts: [{ type: "text", text }] }]]);
    expect(b.seen).toHaveLength(2);
  });
});

// Step 19b (the user's choice after step 19; the approved drafts/skill-folder-line.md): with the sandbox off, a skill's
// filled text begins with one line naming its folder on the host, then a blank line, as Claude Code begins it, so the
// model can run the skill's scripts by their full paths. In the sandbox the host's folder is not there: no line.
describe("skill tool, the skill's folder line", () => {
  const task = (text: string) => [{ role: "user", parts: [{ type: "text", text }] }];

  it("begins what a skill the model calls gives with the line naming its folder, then a blank line", async () => {
    const s = setup([skillOf("alpha")]);
    const ctx = await tempContext();
    expect(await s.tool.run({ skill: "alpha", args: "now" }, ctx)).toBe(
      `${line("/skills/alpha")}alpha now: out of echo alpha\n`,
    );
  });

  it("puts the line after the typed line for a skill the user types, before the skill's text", async () => {
    const ctx = await tempContext();
    const lead = new FakeProvider("a", [reply("ok")]);
    const alpha = skillOf("alpha");
    const s = setup([alpha]);
    const session = new Session({ lead, tools: [s.tool], system: "t", ctx, bus: new Bus(), skills: s.tool });
    await session.send("/alpha now", undefined, undefined, undefined, s.tool.typed(alpha, "now"));
    expect(lead.seen[0]!.at(-1)!.parts).toEqual([
      { type: "text", text: "/alpha now" },
      { type: "text", text: `${line("/skills/alpha")}alpha now: out of echo alpha\n`, from: "skill" },
    ]);
  });

  it("begins a fork skill's subagent task, its whole task, with the line", async () => {
    const ctx = await tempContext();
    const worker = new FakeProvider("w", [reply("found it")]);
    const tasks = new Tasks({ bus: new Bus(), max: 1, worker: () => worker, system: "sub", tools: [], ctx });
    const s = setup([skillOf("forky", "context: fork\n")], [], { more: () => ({ fork: { tasks, wait: true } }) });
    expect(await s.tool.run({ skill: "forky", args: "now" }, ctx)).toBe("found it");
    expect(worker.seen[0]).toEqual(task(`${line("/skills/forky")}forky now: out of echo forky\n`));
  });

  it("adds no line in the sandbox: not to a skill the model calls, one the user types, or a fork's task", async () => {
    const ctx = await tempContext();
    const lead = new FakeProvider("a", [reply("ok")]);
    const worker = new FakeProvider("w", [reply("found it")]);
    const tasks = new Tasks({ bus: new Bus(), max: 1, worker: () => worker, system: "sub", tools: [], ctx });
    const alpha = skillOf("alpha");
    const more = () => ({ where: "box" as const, fork: { tasks, wait: true } });
    const s = setup([alpha, skillOf("forky", "context: fork\n")], [], { more });
    expect(await s.tool.run({ skill: "alpha", args: "now" }, ctx)).toBe("alpha now: out of echo alpha\n");
    const session = new Session({ lead, tools: [s.tool], system: "t", ctx, bus: new Bus(), skills: s.tool });
    await session.send("/alpha now", undefined, undefined, undefined, s.tool.typed(alpha, "now"));
    expect(lead.seen[0]!.at(-1)!.parts).toEqual([
      { type: "text", text: "/alpha now" },
      { type: "text", text: "alpha now: out of echo alpha\n", from: "skill" },
    ]);
    expect(await s.tool.run({ skill: "forky", args: "now" }, ctx)).toBe("found it");
    expect(worker.seen[0]).toEqual(task("forky now: out of echo forky\n"));
  });

  it("adds no line to a skill's file read with file, which is a file and not the skill's text", async () => {
    const folder = path.join(tempDir("tachi-skilltool-"), "alpha");
    await mkdir(folder);
    await writeFile(path.join(folder, "ref.md"), "the reference");
    const alpha = skillFrom("---\nname: alpha\ndescription: does alpha\n---\nalpha\n", folder, "userSettings");
    const st = await stat(path.dirname(folder), { bigint: true });
    const kept = { real: path.dirname(folder), id: `${st.dev}:${st.ino}`, missing: [] };
    const s = setup([alpha.skill!], [], { kept: { user: kept, project: { refused: "not used" } } });
    expect(await s.tool.run({ skill: "alpha", file: "ref.md" }, await tempContext())).toBe("the reference");
  });

  it("names the real folder on the host: a built-in skill's in the install, a user's and a project's", async () => {
    const home = tempDir("tachi-skillhome-");
    const root = tempDir("tachi-skillroot-");
    for (const [base, name] of [[home, "mine"], [root, "ours"]] as const) {
      const folder = path.join(base, ".tachikoma", "skills", name);
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, "SKILL.md"), `---\ndescription: does ${name}\n---\n${name}\n`);
    }
    const registry = await Registry.open({ home, root, commands: [] });
    const s = setup([], [], { registry });
    const ctx = await tempContext();
    const begins = async (name: string) => String(await s.tool.run({ skill: name }, ctx)).split("\n\n")[0];
    expect(await begins("brainstorming")).toBe(line(path.join(SUPERPOWERS, "brainstorming")).trimEnd());
    const user = path.join(await realpath(home), ".tachikoma", "skills", "mine");
    const project = path.join(await realpath(root), ".tachikoma", "skills", "ours");
    expect(await begins("mine")).toBe(line(user).trimEnd());
    expect(await begins("ours")).toBe(line(project).trimEnd());
  });
});
