import { existsSync, readFileSync } from "node:fs";
import { mkdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { Declined, type Mode, PermissionGate } from "../../src/core/permissions.js";
import { Session } from "../../src/core/session.js";
import { type SubagentTask, Tasks } from "../../src/core/tasks.js";
import type { CompletionRequest, Provider, Turn } from "../../src/core/types.js";
import { type Kit, mergeCopy } from "../../src/core/writer.js";
import { WHERE } from "../../src/core/writerText.js";
import type { ExecResult, Executor } from "../../src/exec/executor.js";
import { LocalExecutor, LocalWorkspace } from "../../src/exec/local.js";
import { combine } from "../../src/hooks/answer.js";
import type { Hooks } from "../../src/hooks/hooks.js";
import type { Invoking } from "../../src/skills/invoke.js";
import { readPlace, type Skill, skillFrom } from "../../src/skills/load.js";
import { type Kept, Registry, SUPERPOWERS } from "../../src/skills/registry.js";
import { DEFAULT_TIMEOUT } from "../../src/tools/commands.js";
import { SUBAGENT_TOOLS, WRITER_TOOLS } from "../../src/tools/index.js";
import { skillFileTool, skillTool } from "../../src/tools/skill.js";
import { defineTool } from "../../src/tools/tool.js";
import { Bus, callTool, FakeProvider, reply, standInRun, tempContext, tempDir } from "../helpers.js";

// Release 13a piece 15a-2's stand-in: the reading of one skills folder, run as it is unless a test fails it.
vi.mock("../../src/skills/load.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/skills/load.js")>();
  return { ...real, readPlace: vi.fn(real.readPlace) };
});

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
    await writeFile(path.join(folder, "SKILL.md"), "---\nname: alpha\ndescription: does alpha\n---\n!`echo alpha`\n");
    const alpha = (await readPlace(path.dirname(folder), "userSettings")).skills[0]!;
    const st = await stat(path.dirname(folder), { bigint: true });
    const kept = { real: path.dirname(folder), id: `${st.dev}:${st.ino}`, missing: [] };
    const hidden = skillOf("hidden", "disable-model-invocation: true\n");
    const s = setup([alpha, hidden], [], { kept: { user: kept, project: { refused: "not used" } } });
    const ctx = await tempContext();
    expect(await s.tool.run({ skill: "alpha", file: "ref.md" }, ctx)).toBe("the reference");
    const missing = s.tool.run({ skill: "alpha", file: "nope.md" }, ctx);
    await expect(missing).rejects.toThrow("The skill alpha has no file nope.md.");
    await expect(missing).rejects.not.toBeInstanceOf(Declined);
    await expect(s.tool.run({ skill: "hidden", file: "ref.md" }, ctx)).rejects.toThrow("Unknown skill: hidden");
    expect([s.ran, [...s.uses], s.taken, s.notes]).toEqual([[], [], [], []]);
    // The user's skills folder kept at launch is the one the file is read from (step 13's review).
    const other = setup([alpha], [], { kept: { user: { ...kept, id: "0:0" }, project: kept } });
    await expect(other.tool.run({ skill: "alpha", file: "ref.md" }, ctx)).rejects.toThrow(
      "ref.md was not read: the skills folder of the skill alpha is not the one found at launch.",
    );
  });

  // Release 13a plan-stage2c, piece 15a-2 (Q3 (a)): a file refused as the skill's folder is not the one it was loaded from
  // has the skills read again, so that the model's next call works. The skills alpha and beta in a user's, a project's or a
  // built-in place, loaded by a real registry; `replace` puts another folder in the place of alpha's own.
  async function replaceable(source: Skill["source"] = "userSettings", skipped?: string) {
    const [home, root, builtIn, aside] = [0, 1, 2, 3].map(() => tempDir("tachi-skillagain-")) as [string, string, string, string];
    const top = source === "builtin" ? builtIn : path.join(source === "userSettings" ? home : root, ".tachikoma", "skills");
    const put = async (ref: string, front = "", name = "alpha") => {
      await mkdir(path.join(top, name), { recursive: true });
      await writeFile(path.join(top, name, "SKILL.md"), `---\ndescription: does ${name}\n${front}---\nSee ref.md.\n`);
      await writeFile(path.join(top, name, "ref.md"), ref);
    };
    await put("the old reference");
    await put("beta's reference", "", "beta");
    if (skipped) await mkdir(path.join(top, skipped)); // a folder with no SKILL.md, there from the start
    const registry = await Registry.open({ home, root, commands: [], builtIn: [builtIn] });
    const s = setup([], [], { registry });
    const ctx = await tempContext();
    let n = 0;
    return {
      ...s, top, put, aside, read: vi.spyOn(registry, "read"),
      replace: async (ref: string, front?: string) => (await rename(path.join(top, "alpha"), path.join(aside, `${++n}`)), await put(ref, front)),
      call: (file = "ref.md", skill = "alpha") => s.tool.run({ skill, file }, ctx).then(String, (err: Error) => err.message),
      // Whether the model can still run both, by their texts.
      both: async () => (await Promise.all(["alpha", "beta"].map((skill) => s.tool.run({ skill }, ctx).then(String, (err: Error) => err.message)))).map((text) => text.split("\n\n")[1] ?? text),
    };
  }
  const AWAY = "ref.md was not read: the folder of the skill alpha is not the one the skill was loaded from.";

  it.each(["userSettings", "projectSettings", "builtin"] as const)("refuses a file once when the skill's folder was replaced (%s), and reads it at the next call", async (source) => {
    const s = await replaceable(source);
    expect([await s.call(), s.read.mock.calls.length]).toEqual(["the old reference", 0]);
    await s.replace("the new reference");
    expect([await s.call(), s.read.mock.calls.length]).toEqual([AWAY, 1]);
    expect([await s.call(), s.read.mock.calls.length]).toEqual(["the new reference", 1]);
    expect([[...s.uses], s.notes]).toEqual([[], []]);
  });

  it("gives the same refusal when the skills cannot be read again, and tries that anew at the next call", async () => {
    const s = await replaceable();
    await s.replace("the new reference");
    s.read.mockRejectedValueOnce(new Error("disk"));
    expect([await s.call(), await s.call(), await s.call(), s.read.mock.calls.length]).toEqual([AWAY, AWAY, "the new reference", 2]);
  });

  // The review of piece 15a-2: a reading at a bad moment does not throw, it finds fewer skills.
  it.each(["its folder half copied back, another skill's not yet", "the skills folder not to be read for a moment"] as const)("loses no skill to a reading that does not find the refused one: %s", async (moment) => {
    const s = await replaceable();
    const [alpha, beta] = ["alpha", "beta"].map((name) => path.join(s.top, name)) as [string, string];
    const half = moment.startsWith("its folder");
    if (half) {
      await rename(alpha, path.join(s.aside, "alpha"));
      await rename(beta, path.join(s.aside, "beta"));
      await mkdir(alpha);
      await writeFile(path.join(alpha, "ref.md"), "the new reference");
    } else {
      await s.replace("the new reference");
      const original = vi.mocked(readPlace).getMockImplementation()!;
      onTestFinished(() => void vi.mocked(readPlace).mockImplementation(original));
      let failed = false;
      vi.mocked(readPlace).mockImplementation(async (dir, source) => {
        if (failed || source !== "userSettings") return original(dir, source);
        failed = true;
        return { skills: [], lines: [`Could not read the skills folder ${dir} (EBUSY).`] };
      });
    }
    const run = ["See ref.md.\n", "See ref.md.\n"];
    expect([await s.call(), await s.both()]).toEqual([AWAY, run]);
    if (half) {
      await s.put("the new reference");
      await rename(path.join(s.aside, "beta"), beta);
    }
    expect([await s.call(), await s.call(), await s.call("ref.md", "beta"), await s.both()]).toEqual([AWAY, "the new reference", "beta's reference", run]);
    expect(s.read).toHaveBeenCalledTimes(2);
  });

  // Piece 2c-16 (W-2).
  it("says why the refused skill's new folder is skipped, once, and nothing for a skill already skipped at launch", async () => {
    const s = await replaceable("projectSettings", "gamma");
    await s.replace("the new reference");
    await rm(path.join(s.top, "alpha", "SKILL.md"));
    const line = `Skipped the skill in ${path.join(await realpath(s.top), "alpha")}: it has no SKILL.md.`;
    expect([await s.call(), s.notes]).toEqual([AWAY, [line]]);
    expect([await s.call(), s.notes]).toEqual([AWAY, [line]]);
    await s.put("the new reference");
    expect([await s.call(), await s.call(), s.notes]).toEqual([AWAY, "the new reference", [line]]);
  });

  it("refuses the next call as unknown when the model may not call the skill now there", async () => {
    for (const front of ["disable-model-invocation: true\n", "paths: src/**\n"]) {
      const s = await replaceable();
      await s.replace("the new reference", front);
      expect([await s.call(), await s.call()]).toEqual([AWAY, "Unknown skill: alpha"]);
    }
  });

  it("reads the skills again for no other refusal, whatever its words", async () => {
    const s = await replaceable();
    expect(await s.call(AWAY)).toBe(`The skill alpha has no file ${AWAY}.`);
    expect(await s.call("../alpha/ref.md")).toBe("../alpha/ref.md is not inside the folder of the skill alpha.");
    await rename(s.top, path.join(s.aside, "skills"));
    await s.put("the new reference");
    expect(await s.call()).toBe("ref.md was not read: the skills folder of the skill alpha is not the one found at launch.");
    expect(s.read).not.toHaveBeenCalled();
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

// Release 13a plan-stage2c, piece 15a-1: a loop's round reads its one skill's other files with a tool of its own, tied to
// that skill when it is made (core/tasks.ts), through the reader the `skill` tool's `file` uses (skills/files.ts).
describe("skill_file tool", () => {
  // The user's skills folder with alpha and beta, each with a ref.md of its own, loaded; and how it was kept at launch.
  async function two() {
    const top = tempDir("tachi-skillfile-");
    for (const name of ["alpha", "beta"]) {
      await mkdir(path.join(top, name));
      await writeFile(path.join(top, name, "SKILL.md"), `---\nname: ${name}\ndescription: does ${name}\n---\n${name}\n`);
      await writeFile(path.join(top, name, "ref.md"), `${name}'s reference`);
    }
    const st = await stat(top, { bigint: true });
    const kept: Kept = { real: top, id: `${st.dev}:${st.ino}`, missing: [] };
    return { top, kept, skills: (await readPlace(top, "userSettings")).skills };
  }
  const none: Kept = { refused: "not used" };

  it("takes file alone, in the approved words", async () => {
    const { kept, skills } = await two();
    expect(skillFileTool(() => ({ user: kept, project: none }))(skills[0]!).spec).toEqual({
      name: "skill_file",
      description:
        "Read a file from the folder of the skill you were given, such as a reference file that the skill's text names. " +
        "In file, the file's path inside that folder. It only reads: it cannot list the folder, change a file or run anything.",
      inputSchema: {
        type: "object",
        properties: {
          file: { type: "string", minLength: 1, description: "The file's path inside the skill's folder, such as reference.md or docs/steps.md." },
        },
        required: ["file"],
        additionalProperties: false,
      },
    });
  });

  it("reads a file of the skill it was made for, whatever skill the call names, and nothing outside its folder", async () => {
    const { top, kept, skills } = await two();
    const alpha = skills.find((s) => s.name === "alpha")!;
    const tool = skillFileTool(() => ({ user: kept, project: none }))(alpha);
    const ctx = await tempContext();
    expect(await tool.run({ file: "ref.md" }, ctx)).toBe("alpha's reference");
    expect(await tool.run({ skill: "beta", file: "ref.md" }, ctx)).toBe("alpha's reference");
    const beta = path.join(top, "beta", "ref.md");
    for (const file of ["../beta/ref.md", "..\\beta\\ref.md", beta]) {
      const run = tool.run({ file }, ctx);
      await expect(run).rejects.toThrow(`${file} is not inside the folder of the skill alpha.`);
      await expect(run).rejects.not.toBeInstanceOf(Declined);
    }
    await expect(tool.run({ skill: "beta" }, ctx)).rejects.toThrow("Invalid input for skill_file");
    expect(ctx.asked).toEqual([]);
  });

  it("reaches a user's, a project's and a built-in skill's file as the skill tool does, by the folders kept at launch", async () => {
    const { kept, skills } = await two();
    const ctx = await tempContext();
    const away = "ref.md was not read: the skills folder of the skill alpha is not the one found at launch.";
    let now: { user: Kept; project: Kept };
    const made = skillFileTool(() => now); // read at each call: the launch opens the registry after it made this
    const [user, project, builtin] = (["userSettings", "projectSettings", "builtin"] as const).map((source) => ({ ...skills.find((s) => s.name === "alpha")!, source }));
    const answers = async (skill: Skill) => {
      const lead = setup([skill], [], { kept: now });
      const both = [() => made(skill).run({ file: "ref.md" }, ctx), () => lead.tool.run({ skill: "alpha", file: "ref.md" }, ctx)];
      return Promise.all(both.map((run) => run().catch((err: Error) => err.message)));
    };
    now = { user: kept, project: none };
    expect(await Promise.all([user!, project!, builtin!].map(answers))).toEqual([Array(2).fill("alpha's reference"), Array(2).fill(away), Array(2).fill("alpha's reference")]);
    now = { user: none, project: kept };
    expect(await Promise.all([user!, project!, builtin!].map(answers))).toEqual([Array(2).fill(away), Array(2).fill("alpha's reference"), Array(2).fill("alpha's reference")]);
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

  it("counts a use of a skill the user types when it runs, and none when it does not", async () => {
    const alpha = skillOf("alpha");
    const s = setup([alpha], [true, true, false]);
    const typed = s.tool.typed(alpha, "now");
    for (const uses of [1, 2, 2]) {
      await typed.run();
      expect([...s.uses]).toEqual([["alpha", uses]]);
    }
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
    await writeFile(path.join(folder, "SKILL.md"), "---\nname: alpha\ndescription: does alpha\n---\nalpha\n");
    const alpha = (await readPlace(path.dirname(folder), "userSettings")).skills[0]!;
    const st = await stat(path.dirname(folder), { bigint: true });
    const kept = { real: path.dirname(folder), id: `${st.dev}:${st.ino}`, missing: [] };
    const s = setup([alpha], [], { kept: { user: kept, project: { refused: "not used" } } });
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

// Release 12b plan, step 30 (choices 8 and 18): a fork skill whose `agent` is left out or is general-purpose runs as a
// writer, in its own copy, merged back as delegate's writers are (step 20); Explore, Plan or any other name as a
// reader. Its commands run first, on the lead's side, through the lead's gate and in its folder, before any copy is
// made, and their output is in the writer's task. Real temporary folders, the data folder moved there; fake models.
describe("skill tool, a fork skill that writes", () => {
  afterEach(() => vi.unstubAllEnvs());

  // A model that keeps each request's system prompt and tool names as well as its messages.
  class Seeing extends FakeProvider {
    readonly asked: { system: string; tools: string[] }[] = [];
    override async complete(req: CompletionRequest): Promise<Turn> {
      this.asked.push({ system: req.system, tools: req.tools.map((t) => t.name) });
      return super.complete(req);
    }
  }
  // A shell tool standing in for a writer's own in its box, so a skill can be seen to take it away.
  const shellStandIn = defineTool("shell", "Runs a command.", z.object({ command: z.string() }), async () => "ran");

  // A project holding a.txt, a writer's kit over it whose merge is the real one through the lead's gate in `mode`
  // (answering `answer` to a merge question and yes to any other), and the skill tool over `skills` with that gate,
  // Tasks and a stand-in for the commands that records where each ran and whether any copy existed by then.
  async function world(skills: Skill[], o: { mode: Mode; worker: Provider; answer?: boolean; tools?: Kit["tools"]; wait?: boolean }) {
    const top = tempDir("tachi-forkwrite-");
    const data = path.join(top, "data");
    vi.stubEnv("TACHI_DATA_DIR", data);
    const project = path.join(top, "project");
    await mkdir(project);
    await writeFile(path.join(project, "a.txt"), "old\n");
    const copies = () => existsSync(path.join(data, "writers"));
    const asked: string[] = [];
    const gate = new PermissionGate(o.mode, async (summary) => (asked.push(`${summary}${copies() ? " (a copy exists)" : ""}`), summary.startsWith("merge ") ? o.answer ?? true : true), undefined, { root: project });
    const merge: Kit["merge"] = (copy, answer, w) =>
      mergeCopy(copy, answer, w, { gate, folder: project, data, where: WHERE.project, filesChanged: () => {}, say: () => {} });
    const kit: Kit = { folder: project, data, session: () => "s1", tools: o.tools ?? WRITER_TOOLS, instructions: "", merge };
    const ctx = { root: project, executor: new LocalExecutor(), workspace: new LocalWorkspace(project), gate };
    const tasks = new Tasks({ bus: new Bus(), max: 8, worker: () => o.worker, system: "sub", tools: SUBAGENT_TOOLS, ctx, kit });
    const ran: string[] = [];
    const executor: Executor = {
      exec: () => Promise.reject(new Error("not used")),
      start: (handed, cwd) => {
        const command = handed.replace(/^exec 2>&1\n/, "");
        ran.push(`${command} in ${cwd}${copies() ? " (a copy exists)" : ""}`);
        return standInRun(Promise.resolve({ code: 0, signal: null, stdout: `out of ${command}\n`, stderr: "" }));
      },
    };
    const more = () => ({ gate, executor, cwd: project, projectDir: project, fork: { tasks, wait: o.wait ?? false } });
    const s = setup(skills, [], { more });
    const a = () => readFileSync(path.join(project, "a.txt"), "utf8");
    return { ...s, project, data, asked, ran, tasks, ctx, a, copies };
  }
  const writes = () => [callTool("w1", "write_file", { path: "a.txt", content: "new\n" }), reply("changed a.txt")];

  // Its own limit: 3.4 times, the rule in vitest.config.ts, of its usual 5,761 ms on CI's Windows machine (release
  // 12c's green main CI run).
  it("runs agent left out or general-purpose as a writer and Explore, Plan or another name as a reader, typed or " +
    "called, its commands first through the lead's gate in its folder", async () => {
    const cases: [string, boolean][] = [
      ["", true], ["agent: general-purpose\n", true], ["agent: Explore\n", false], ["agent: Plan\n", false],
      ["agent: reviewer\n", false],
    ];
    for (const [agent, writer] of cases)
      for (const way of ["typed", "called"] as const) {
        const said = `${agent}${way}`;
        const forky = skillOf("forky", `context: fork\n${agent}`);
        const worker = new Seeing("w", writer ? writes() : [reply("found it")]);
        const w = await world([forky], { mode: "project", worker });
        if (way === "called") expect(await w.tool.run({ skill: "forky" }, w.ctx), said).toMatch(/^Started t1 in the background/);
        else {
          const session = new Session({ lead: new FakeProvider("a", [reply("ok")]), tools: [w.tool], system: "t", ctx: w.ctx, bus: new Bus(), skills: w.tool });
          await session.send("/forky", undefined, undefined, undefined, w.tool.typed(forky, ""));
        }
        expect(w.ran, said).toEqual([`echo forky in ${w.project}`]);
        expect(w.asked.filter((q) => q.startsWith("run ")), said).toEqual(["run for /forky: echo forky"]);
        const done = await (w.tasks.all[0] as SubagentTask).done;
        expect(String(worker.seen[0]![0]!.parts[0]!.type === "text" && worker.seen[0]![0]!.parts[0]!.text), said)
          .toContain("forky : out of echo forky\n");
        expect([worker.asked[0]!.tools.includes("write_file"), worker.asked[0]!.system.startsWith("You are a Tachikoma subagent. The lead agent gave you one task, which may change files.")], said)
          .toEqual([writer, writer]);
        expect([w.a(), w.copies()], said).toEqual(writer ? ["new\n", true] : ["old\n", false]);
        expect(done.text, said).toBe(writer ? "changed a.txt\n\nMerged 1 file from t1: a.txt." : "found it");
      }
  }, 20_000);

  it("asks a typed writing fork's merge question in ask mode: a yes merges, a no leaves the project as it was",
    async () => {
      for (const answer of [true, false]) {
        const forky = skillOf("forky", "context: fork\n");
        const w = await world([forky], { mode: "ask", worker: new Seeing("w", writes()), answer });
        const session = new Session({ lead: new FakeProvider("a", [reply("ok")]), tools: [w.tool], system: "t", ctx: w.ctx, bus: new Bus(), skills: w.tool });
        await session.send("/forky", undefined, undefined, undefined, w.tool.typed(forky, ""));
        const done = await (w.tasks.all[0] as SubagentTask).done;
        expect(w.asked.filter((q) => !q.startsWith("write ")), String(answer)).toEqual([
          "run for /forky: echo forky",
          "merge t1 (skill forky)'s changes into your project: 1 file (a copy exists)",
        ]);
        expect(w.a(), String(answer)).toBe(answer ? "new\n" : "old\n");
        expect(done.state).toBe("done");
        expect(done.text).toContain(answer ? "Merged 1 file from t1: a.txt." : "Nothing was merged from t1: the user said no to the merge.");
      }
    });

  it("takes a writing fork's shell away for disallowed-tools: Bash, from its tools and its prompt's names", async () => {
    for (const [front, kept] of [["", true], ["disallowed-tools: Bash\n", false]] as const) {
      const forky = skillOf("forky", `context: fork\n${front}`);
      const worker = new Seeing("w", [reply("nothing to change")]);
      const w = await world([forky], { mode: "project", worker, tools: [...WRITER_TOOLS, shellStandIn], wait: true });
      expect(await w.tool.run({ skill: "forky" }, w.ctx)).toBe("nothing to change\n\nt1 changed no file, so there was nothing to merge.");
      const names = worker.asked[0]!.system.split("\n").find((l) => l.startsWith("Your tools include "))!;
      expect([worker.asked[0]!.tools.includes("shell"), /\bshell\b/.test(names), worker.asked[0]!.tools.includes("write_file")], front)
        .toEqual([kept, kept, true]);
    }
  });
});
