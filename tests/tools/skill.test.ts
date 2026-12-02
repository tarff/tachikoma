import { describe, expect, it } from "vitest";
import { PermissionGate } from "../../src/core/permissions.js";
import type { ExecResult, Executor } from "../../src/exec/executor.js";
import { type Skill, skillFrom } from "../../src/skills/load.js";
import { DEFAULT_TIMEOUT } from "../../src/tools/commands.js";
import { skillTool } from "../../src/tools/skill.js";
import { standInRun, tempContext } from "../helpers.js";

// The `skill` tool (release 10 plan, step 12; Q6 (a)): its description holds the list of skills the model may use
// (step 8), and a call runs a listed skill through the shared path (skills/invoke.ts) with invoked_by "claude".

const skillOf = (name: string, front = ""): Skill => {
  const text = `---\nname: ${name}\ndescription: does ${name}\n${front}---\n${name} $ARGUMENTS: !\`echo ${name}\`\n`;
  return skillFrom(text, `/skills/${name}`, "userSettings").skill!;
};

// The tool's own words, before the list.
const HEAD =
  "Run a skill: instructions for one kind of task, returned for you to follow. When one of the skills below fits the " +
  "task, call this before you start, with the skill's name, and in args anything the skill should be given.\n\n" +
  "Skills:\n";
const OVER =
  "The skills list is over its budget of 1% of the model's context window even with every description left out, so " +
  "every name is still sent.";

function setup(skills: Skill[], answers: boolean[] = []) {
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
      const end: ExecResult = { code: 0, signal: null, stdout: `out of ${command}\n`, stderr: "" };
      return standInRun(Promise.resolve(end));
    },
  };
  const gate = new PermissionGate("project", async () => answers.shift() ?? true);
  const tool = skillTool({
    registry: {
      model: () => skills.filter((s) => !s.disableModelInvocation),
      lookup: (n) => skills.find((s) => s.name === n),
    },
    uses,
    active,
    context: () => ({
      sessionId: "session-1",
      projectDir: "/work",
      effort: "",
      gate,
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
    const declined = 'Shell command permission check failed for pattern "echo alpha"';
    await expect(s.tool.run({ skill: "alpha" }, ctx)).rejects.toThrow(declined);
    await expect(s.tool.run({ skill: "forked" }, ctx)).rejects.toThrow(
      "Skill forked has `context: fork` in frontmatter, which Tachikoma does not run yet (built in a later step)",
    );
    expect([s.ran, [...s.uses], s.taken, s.notes]).toEqual([[], [], [], []]);
  });
});
