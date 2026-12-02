import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Declined, PermissionGate } from "../../src/core/permissions.js";
import type { ExecResult, Executor } from "../../src/exec/executor.js";
import { combine } from "../../src/hooks/answer.js";
import type { Hooks } from "../../src/hooks/hooks.js";
import { type Skill, skillFrom } from "../../src/skills/load.js";
import type { Kept } from "../../src/skills/registry.js";
import { DEFAULT_TIMEOUT } from "../../src/tools/commands.js";
import { skillTool } from "../../src/tools/skill.js";
import { standInRun, tempContext, tempDir } from "../helpers.js";

// The `skill` tool (release 10 plan, step 12; Q6 (a)): its description holds the list of skills the model may use
// (step 8), and a call runs a listed skill through the shared path (skills/invoke.ts) with invoked_by "claude".

const skillOf = (name: string, front = ""): Skill => {
  const text = `---\nname: ${name}\ndescription: does ${name}\n${front}---\n${name} $ARGUMENTS: !\`echo ${name}\`\n`;
  return skillFrom(text, `/skills/${name}`, "userSettings").skill!;
};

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
    registry: {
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
    expect(await s.tool.run({ skill: "alpha", args: "now" }, ctx)).toBe("alpha now: out of echo alpha\n");
    expect(s.ran).toEqual(["echo alpha"]);
    expect([...s.uses]).toEqual([["alpha", 1]]);
    expect(s.taken).toEqual([["shell"]]);
    expect(s.notes).toEqual([
      '/alpha takes the whole shell tool away for "Bash(rm *)": Tachikoma cannot take away part of a tool.',
    ]);
    expect(await s.tool.run({ skill: "alpha" }, ctx)).toBe("alpha : out of echo alpha\n");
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
    expect(await s.tool.run({ skill: "lazy" }, ctx)).toBe("lazy : out of echo lazy\n");
  });

  it("gives the one line when the skill does not run, counting no use and taking nothing away", async () => {
    const s = setup([skillOf("alpha", 'disallowed-tools: ["Bash"]\n'), skillOf("forked", "context: fork\n")], [false]);
    const ctx = await tempContext();
    // A refusal, the user's no here, is a declined call, as the shell tool's own (step 12's review); the rest fail.
    const declined = 'Shell command permission check failed for pattern "echo alpha"';
    const no = s.tool.run({ skill: "alpha" }, ctx);
    await expect(no).rejects.toThrow(declined);
    await expect(no).rejects.toBeInstanceOf(Declined);
    const fork = s.tool.run({ skill: "forked" }, ctx);
    await expect(fork).rejects.toThrow(
      "Skill forked has `context: fork` in frontmatter, which Tachikoma does not run yet (built in a later step)",
    );
    await expect(fork).rejects.not.toBeInstanceOf(Declined);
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
});
