import { describe, expect, it } from "vitest";
import { PermissionGate } from "../../src/core/permissions.js";
import type { Provider } from "../../src/core/types.js";
import type { ExecResult, Executor } from "../../src/exec/executor.js";
import { combine } from "../../src/hooks/answer.js";
import type { Hooks } from "../../src/hooks/hooks.js";
import { type Invoking, invoke } from "../../src/skills/invoke.js";
import { type Skill, skillFrom } from "../../src/skills/load.js";
import { DEFAULT_TIMEOUT } from "../../src/tools/commands.js";
import { FakeProvider, standInRun } from "../helpers.js";

// The one path every way of running a skill takes (release 10 plan, step 12): it fills the text, runs the commands
// (step 10) and gives back the text with the tools the skill's disallowed-tools take away (step 11), or the one line
// saying why the skill did not run.

const skillOf = (text: string): Skill => skillFrom(text, "/skills/deploy", "userSettings").skill!;

// A stand-in gate answering `answers` in turn (yes when none is left), executor (each command ends at once with
// `out of <command>`) and hooks, each recording what it did in `log`; the hooks' input in `fields`.
function setup(skill: Skill, answers: boolean[] = []) {
  const log: string[] = [];
  const fields: Record<string, unknown>[] = [];
  const gate = new PermissionGate("project", async (summary) => (log.push(`ask ${summary}`), answers.shift() ?? true));
  const executor: Executor = {
    exec: () => Promise.reject(new Error("not used")),
    start: (handed) => {
      const command = handed.replace(/^exec 2>&1\n/, "");
      log.push(`run ${command}`);
      const end: ExecResult = { code: 0, signal: null, stdout: `out of ${command}\n`, stderr: "" };
      return standInRun(Promise.resolve(end));
    },
  };
  const hooks = {
    fire: async (_event: string, f: object) => {
      fields.push(f as Record<string, unknown>);
      return combine("PreSkillShellCommand", []);
    },
  } as unknown as Hooks;
  const i: Invoking = {
    skill,
    args: "staging",
    invokedBy: "claude",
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
  };
  return { log, fields, i };
}

const DEPLOY =
  '---\nname: deploy\ndescription: Deploys\ndisallowed-tools: ["Bash(rm *)", Write]\n---\n' +
  "Deploy $ARGUMENTS: !`git status`\n";
const FORK =
  "Skill deploy has `context: fork` in frontmatter, which Tachikoma does not run yet (built in a later step)";

describe("invoke", () => {
  it("gives the filled text with each output in place, the tools taken away and the lines for the user", async () => {
    const s = setup(skillOf(DEPLOY));
    expect(await invoke(s.i)).toEqual({
      text: "Deploy staging: out of git status\n",
      taken: ["shell", "write_file"],
      notes: ['/deploy takes the whole shell tool away for "Bash(rm *)": Tachikoma cannot take away part of a tool.'],
    });
    expect(s.log).toEqual(["ask run for /deploy: git status", "run git status"]);
    expect(s.fields.map((f) => f.invoked_by)).toEqual(["claude"]);
  });

  it("gives the one line when a command is refused, having run nothing and taken nothing away", async () => {
    const s = setup(skillOf(DEPLOY), [false]);
    const refused = 'Shell command permission check failed for pattern "git status"';
    expect(await invoke(s.i)).toEqual({ refused, declined: true });
    expect(s.log).toEqual(["ask run for /deploy: git status"]);
  });

  it("refuses a fork skill until it is built, asking and running nothing", async () => {
    const s = setup(skillOf("---\nname: deploy\ndescription: Deploys\ncontext: fork\n---\nDeploy: !`git status`\n"));
    expect(await invoke(s.i)).toEqual({ refused: FORK });
    expect(s.log).toEqual([]);
  });

  // Step 16: a typed skill's `model` is chosen in this path, before its commands run, so the window and -p choose
  // alike; the model's own call keeps the session's model.
  const MODEL = "---\nname: deploy\ndescription: Deploys\nmodel: other:x\n---\nDeploy $ARGUMENTS: !`git status`\n";
  const choosing = (s: ReturnType<typeof setup>, stop?: AbortController) => {
    const made: Provider = { id: "other:x", complete: () => Promise.reject(new Error("not used")) };
    const i: Invoking = {
      ...s.i,
      models: { lead: new FakeProvider("a", []), make: (spec) => (s.log.push(`make ${spec}`), made) },
      ask: async (question) => {
        s.log.push(`question ${question}`);
        stop?.abort();
        return true;
      },
      ...(stop && { signal: stop.signal }),
    };
    return { i, made };
  };

  it("chooses the model of a skill the user runs before its commands, its lines first", async () => {
    const s = setup(skillOf(MODEL));
    const { i, made } = choosing(s);
    const r = await invoke({ ...i, invokedBy: "user" });
    expect(r).toEqual({ text: "Deploy staging: out of git status\n", taken: [], notes: [], model: made });
    expect(s.log).toEqual([
      "make other:x",
      "question This skill runs on `other:x`, which will be sent this conversation. Go ahead",
      "ask run for /deploy: git status",
      "run git status",
    ]);
    expect(s.fields.map((f) => f.source ?? f.invoked_by)).toEqual(["skill", "user"]);
  });

  it("keeps the session's model for the model's own call, choosing nothing", async () => {
    const s = setup(skillOf(MODEL));
    const plain = { text: "Deploy staging: out of git status\n", taken: [], notes: [] };
    expect(await invoke(choosing(s).i)).toEqual(plain);
    expect(s.log).toEqual(["ask run for /deploy: git status", "run git status"]);
  });

  it("runs no command when the user's stop comes at the model's question", async () => {
    const s = setup(skillOf(MODEL));
    await expect(invoke({ ...choosing(s, new AbortController()).i, invokedBy: "user" })).rejects.toThrow("Cancelled");
    expect(s.log).toEqual([
      "make other:x",
      "question This skill runs on `other:x`, which will be sent this conversation. Go ahead",
    ]);
  });
});
