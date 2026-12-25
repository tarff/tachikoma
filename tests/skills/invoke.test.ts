import { describe, expect, it } from "vitest";
import { Budget, UNITS_PER_DOLLAR } from "../../src/core/budget.js";
import { PermissionGate } from "../../src/core/permissions.js";
import type { Result, SubagentTask, Tasks } from "../../src/core/tasks.js";
import type { Provider } from "../../src/core/types.js";
import type { Effort } from "../../src/providers/anthropic.js";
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
// The line naming the skill's folder that its text begins with on the host (step 19b).
const FOLDER = "Base directory for this skill: /skills/deploy\n\n";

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
    onPath: () => "/usr/bin/bash",
  };
  return { log, fields, i };
}

const DEPLOY =
  '---\nname: deploy\ndescription: Deploys\ndisallowed-tools: ["Bash(rm *)", Write]\n---\n' +
  "Deploy $ARGUMENTS: !`git status`\n";

describe("invoke", () => {
  it("gives the filled text with each output in place, the tools taken away and the lines for the user", async () => {
    const s = setup(skillOf(DEPLOY));
    expect(await invoke(s.i)).toEqual({
      text: `${FOLDER}Deploy staging: out of git status\n`,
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
    expect(r).toEqual({ text: `${FOLDER}Deploy staging: out of git status\n`, taken: [], notes: [], model: made });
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
    const plain = { text: `${FOLDER}Deploy staging: out of git status\n`, taken: [], notes: [] };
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

// Release 10 plan, step 17 (Q10, A5, A6): a fork skill runs in a read-only subagent, its filled text, the commands'
// output in place, its whole task; its `disallowed-tools` go from the subagent for its whole run, and its `model` is
// the subagent's, however the skill was started, compared with the model that would otherwise run it.
// Release 13a plan-stage2c, piece 5b-i (its D16): a loop's round with the sandbox off gives no executor.
describe("invoke, with nothing to run commands in", () => {
  const without = (text: string) => {
    const s = setup(skillOf(text));
    const { executor: _, ...i } = s.i;
    return { log: s.log, i };
  };
  const line = "/deploy was not run: it has commands, and this loop's rounds cannot run commands, as the sandbox is off.";

  it("refuses a skill that has a command, inline or a block, a fork skill too, before its model is chosen", async () => {
    for (const front of ["model: other:x\n", "model: other:x\ncontext: fork\n"])
      for (const command of ["Now !`git status`", "```!\ngit status\n```"]) {
        const { log, i } = without(`---\nname: deploy\ndescription: Deploys\n${front}---\n${command}\n`);
        const made = (what: string) => () => (log.push(what), Promise.reject(new Error("not used")));
        const models = { lead: new FakeProvider("a", []), make: made("make") as never };
        expect(await invoke({ ...i, invokedBy: "user", models, ask: made("question") })).toEqual({ refused: line });
        expect(log).toEqual([]);
      }
  });

  it("runs one whose text only shows a command, in an ordinary code block or its arguments", async () => {
    const { log, i } = without("---\nname: deploy\ndescription: Deploys\n---\n```\n!`git status`\n```\n$ARGUMENTS\n");
    const r = await invoke({ ...i, invokedBy: "user", args: "!`git push`" });
    expect(r).toEqual({ text: `${FOLDER}\`\`\`\n!\`git status\`\n\`\`\`\n!\`git push\`\n`, taken: [], notes: [] });
    expect(log).toEqual([]);
  });
});

// Release 13a plan-stage2c, piece 15a-2: a loop's round cannot open the skill's folder on the host, sandbox or not, so its
// text has no line naming that; `${CLAUDE_SKILL_DIR}` is filled in as for anyone.
it("invoke, run for a subagent, begins a skill's text without the folder's line, though its commands run on the host", async () => {
  const s = setup(skillOf("---\nname: deploy\ndescription: Deploys\n---\nDeploy $ARGUMENTS from ${CLAUDE_SKILL_DIR}: !`git status`\n"));
  const text = "Deploy staging from /skills/deploy: out of git status\n";
  expect(await invoke({ ...s.i, invokedBy: "user", subagent: true })).toEqual({ text, taken: [], notes: [] });
  expect(await invoke({ ...s.i, invokedBy: "user" })).toEqual({ text: FOLDER + text, taken: [], notes: [] });
});

describe("invoke, a fork skill", () => {
  const FORKED =
    "---\nname: deploy\ndescription: Deploys\ncontext: fork\ndisallowed-tools: [Write]\n---\n" +
    "Deploy $ARGUMENTS: !`git status`\n";
  const TASK = `${FOLDER}Deploy staging: out of git status\n`;
  const STARTED = "Started t1 in the background; its answer will come in a later message.";
  const QUESTION =
    "This skill runs on `other:x`, which will be sent the skill's filled-in text and its commands' output, not the " +
    "conversation. Go ahead";
  const front = (lines: string) => FORKED.replace("context: fork\n", `context: fork\n${lines}`);

  // A stand-in for the subagents' tasks: each start recorded in `started` and the log, its signal as "signal"; the
  // worker `fake:w`, the model that would otherwise run it; a subagent waited for ends with `ends`; `writes` whether a
  // writer can be started (a launch's kit).
  function forking(s: ReturnType<typeof setup>, o: { wait?: boolean; ends?: Result; writes?: boolean } = {}) {
    const started: { task: string; opts: Record<string, unknown> }[] = [];
    const worker = new FakeProvider("w", []);
    const tasks: Pick<Tasks, "start" | "worker" | "writes"> = {
      worker,
      writes: o.writes ?? false,
      start: (task, opts) => {
        s.log.push(`start ${task}`);
        started.push({ task, opts: { ...opts, ...(opts.signal && { signal: "signal" }) } });
        const done = Promise.resolve(o.ends ?? { state: "done" as const, text: "found it" });
        return { id: "t1", background: opts.background, done } as SubagentTask;
      },
    };
    return { fork: { tasks, wait: o.wait ?? false }, started, worker };
  }
  // The skill's model `other:x` made on request; the user's answer `answer`, none for no way to ask.
  const models = (s: ReturnType<typeof setup>, answer?: boolean) => {
    const made: Provider = { id: "other:x", complete: () => Promise.reject(new Error("not used")) };
    const ask = answer !== undefined && {
      ask: async (question: string) => (s.log.push(`question ${question}`), answer),
    };
    return { models: { lead: new FakeProvider("a", []), make: (spec: string) => (s.log.push(`make ${spec}`), made) },
      ...ask, made };
  };

  it("starts its subagent in the background, the filled text its whole task, its tools taken away for its run",
    async () => {
      const s = setup(skillOf(FORKED));
      const f = forking(s);
      expect(await invoke({ ...s.i, fork: f.fork })).toEqual({ text: STARTED, taken: [], notes: [], started: "t1" });
      expect(f.started).toEqual([
        { task: TASK, opts: { description: "skill deploy", background: true, takenAway: ["write_file"] } },
      ]);
      expect(s.log).toEqual(["ask run for /deploy: git status", "run git status", `start ${TASK}`]);
    });

  it("says a typed fork skill's start to the user, and keeps the lead's model for the turn", async () => {
    const s = setup(skillOf(FORKED));
    const f = forking(s);
    const { models: m } = models(s);
    expect(await invoke({ ...s.i, invokedBy: "user", fork: f.fork, models: m })).toEqual({
      text: STARTED, taken: [], notes: ["/deploy started t1 in the background."], started: "t1",
    });
  });

  it("waits for its subagent with background: false or when told to (-p), its answer or its failure the text",
    async () => {
      const s = setup(skillOf(front("background: false\n")));
      const f = forking(s);
      const signal = new AbortController().signal;
      expect(await invoke({ ...s.i, fork: f.fork, signal })).toEqual({ text: "found it", taken: [], notes: [] });
      expect(f.started[0]!.opts).toEqual({
        description: "skill deploy", background: false, takenAway: ["write_file"], signal: "signal",
      });
      const p = setup(skillOf(FORKED));
      const failed = forking(p, { wait: true, ends: { state: "failed", text: "it ended without an answer" } });
      expect(await invoke({ ...p.i, fork: failed.fork })).toEqual({
        text: "t1 failed: it ended without an answer", taken: [], notes: [],
      });
      expect(failed.started[0]!.opts.background).toBe(false);
      // A hook's stop after the answer keeps its line after it, as delegate gives it.
      const line = "t1 was stopped by a hook: halt";
      const stop = { state: "stopped" as const, text: `found\n${line}`, stop: { answer: "found", line } };
      const h = setup(skillOf(FORKED));
      expect(await invoke({ ...h.i, fork: forking(h, { wait: true, ends: stop }).fork })).toMatchObject({
        text: `found\n${line}`,
      });
    });

  it("runs its subagent on the skill's model, asked first in the fork's words, however the skill was started",
    async () => {
      for (const invokedBy of ["claude", "user"] as const) {
        const s = setup(skillOf(front("model: other:x\n")));
        const f = forking(s);
        const { made, ...m } = models(s, true);
        const r = await invoke({ ...s.i, ...m, invokedBy, fork: f.fork });
        expect(r).not.toHaveProperty("model"); // the lead's turn keeps its model
        expect(f.started[0]!.opts.model).toBe(made);
        expect(s.log).toEqual([
          "make other:x", `question ${QUESTION}`, "ask run for /deploy: git status", "run git status", `start ${TASK}`,
        ]);
        // PreModelSwitch, from the model that would otherwise run it, which sees no conversation.
        expect(s.fields[0]).toMatchObject({
          source: "skill", from_model: "w", to_model: "x", requested_model: "other:x", context_tokens: null,
          prompt_cache_warm: false,
        });
      }
    });

  it("runs its subagent on the model that would otherwise run it at a no, a hook's stop, or no way to ask",
    async () => {
      const subagent = "/deploy's subagent stays on fake:w: ";
      const no = setup(skillOf(front("model: other:x\n")));
      const nf = forking(no);
      const r = await invoke({ ...no.i, ...models(no, false), fork: nf.fork });
      expect(r).toEqual({ text: STARTED, taken: [], notes: [`${subagent}you said no to other:x.`], started: "t1" });
      expect(nf.started[0]!.opts).not.toHaveProperty("model");
      const none = setup(skillOf(front("model: other:x\n")));
      const pf = forking(none, { wait: true });
      expect((await invoke({ ...none.i, ...models(none), fork: pf.fork })).notes).toEqual([
        `${subagent}with -p there is no one to ask before the skill's text is sent to other:x.`,
      ]);
      expect(pf.started[0]!.opts).not.toHaveProperty("model");
      const hooked = setup(skillOf(front("model: other:x\n")));
      const deny = { ...combine("PreModelSwitch", []), decision: "deny" as const, reason: "Too costly" };
      const hooks = { fire: async () => deny } as unknown as Hooks;
      const hf = forking(hooked);
      const stopped = await invoke({ ...hooked.i, ...models(hooked, true), hooks, fork: hf.fork });
      expect(stopped).toMatchObject({
        notes: [`${subagent}the switch to other:x was stopped by a hook: Too costly.`],
      });
      expect(hf.started[0]!.opts).not.toHaveProperty("model");
      // A hook's question about a model of the worker's own provider, with no way to ask (-p; step 35).
      const asks = setup(skillOf(front("model: fake:y\n")));
      const question = { ...combine("PreModelSwitch", []), decision: "ask" as const, reason: "Costly" };
      const af = forking(asks, { wait: true });
      const asked = await invoke({
        ...asks.i, ...models(asks), hooks: { fire: async () => question } as unknown as Hooks, fork: af.fork,
      });
      expect(asked).toMatchObject({
        notes: [`${subagent}with -p there is no one to answer a hook's question about the switch to fake:y: Costly.`],
      });
      expect(af.started[0]!.opts).not.toHaveProperty("model");
    });

  it("starts no subagent when its command is refused, and none when the user's stop comes at its question",
    async () => {
      const s = setup(skillOf(FORKED), [false]);
      const f = forking(s);
      expect(await invoke({ ...s.i, fork: f.fork })).toEqual({
        refused: 'Shell command permission check failed for pattern "git status"', declined: true,
      });
      const stop = new AbortController();
      const q = setup(skillOf(front("model: other:x\n")));
      const qf = forking(q);
      const ask = async () => (stop.abort(), true);
      const asked = invoke({ ...q.i, ...models(q), ask, signal: stop.signal, fork: qf.fork });
      await expect(asked).rejects.toThrow("Cancelled");
      expect([f.started, qf.started]).toEqual([[], []]);
    });

  it("throws Cancelled when the user's stop comes while its subagent is waited for", async () => {
    const s = setup(skillOf(front("background: false\n")));
    const stop = new AbortController();
    const f = forking(s);
    const start = f.fork.tasks.start;
    f.fork.tasks.start = (task, opts) => (stop.abort(), start(task, opts));
    await expect(invoke({ ...s.i, fork: f.fork, signal: stop.signal })).rejects.toThrow("Cancelled");
  });

  // Release 12a plan, step 16 (A14): a fork skill waits for its subagent itself, not through delegate, and says so
  // round that wait through the way its caller hands it; one started in the background waits for nothing.
  it("says it only waits for its subagent round the wait for a waited one's answer, and nothing for a background one",
    async () => {
      const s = setup(skillOf(front("background: false\n")));
      const f = forking(s);
      const start = f.fork.tasks.start;
      f.fork.tasks.start = (task, opts) => {
        const t = start(task, opts);
        return { ...t, done: t.done.then((r) => (s.log.push("answered"), r)) } as SubagentTask;
      };
      const waiting = () => (s.log.push("waiting"), () => void s.log.push("waited"));
      expect(await invoke({ ...s.i, fork: f.fork, waiting })).toMatchObject({ text: "found it" });
      expect(s.log.slice(-4)).toEqual([`start ${TASK}`, "waiting", "answered", "waited"]);
      const b = setup(skillOf(FORKED));
      const bf = forking(b);
      const none = () => (b.log.push("waiting"), () => void b.log.push("waited"));
      expect(await invoke({ ...b.i, fork: bf.fork, waiting: none })).toMatchObject({ started: "t1" });
      expect(b.log).not.toContain("waiting");
    });

  // Release 12a plan, step 21 (A18): the dollar-limit check the launch hands in with `models` reaches a fork skill's
  // choice too, whose `models` are built afresh. Limits are fixtures (A17).
  it("no price: runs its subagent on the model that would otherwise run it, with W25, under a dollar limit alone; on " +
    "the skill's model with a request limit as well", async () => {
    for (const limits of [{ cost: UNITS_PER_DOLLAR }, { cost: UNITS_PER_DOLLAR, requests: 10 }]) {
      const budget = new Budget({ limits });
      const s = setup(skillOf(front("model: other:x\n")));
      const f = forking(s);
      const { made, models: m, ...asking } = models(s, true);
      const unpriced = (spec: string) => budget.unpriced([spec, f.fork.tasks.worker.id]);
      const r = await invoke({ ...s.i, ...asking, models: { ...m, unpriced }, fork: f.fork });
      if (limits.requests === undefined) {
        const W25 = "/deploy's subagent stays on fake:w: other:x has no price, so the cost limit needs a time or " +
          "request limit as well.";
        expect(r).toEqual({ text: STARTED, taken: [], notes: [W25], started: "t1" });
        expect(f.started[0]!.opts).not.toHaveProperty("model");
        expect(s.log).toEqual(["ask run for /deploy: git status", "run git status", `start ${TASK}`]);
      } else {
        expect(r).toEqual({ text: STARTED, taken: [], notes: [], started: "t1" });
        expect(f.started[0]!.opts.model).toBe(made);
      }
    }
  });

  // Release 13a plan-stage2c, piece 5b-ii: a loop's round names the model as one taking part from then on.
  it("tells the caller of its subagent's model as it is chosen, before its commands are asked about", async () => {
    const s = setup(skillOf(front("model: other:x\n")));
    const { made: _, models: m, ...asking } = models(s, true);
    const picked = (model: Provider) => void s.log.push(`picked ${model.id}`);
    await invoke({ ...s.i, ...asking, models: { ...m, picked }, fork: forking(s).fork });
    expect(s.log).toEqual([
      "make other:x", `question ${QUESTION}`, "picked other:x", "ask run for /deploy: git status", "run git status",
      `start ${TASK}`,
    ]);
  });

  // Release 12b plan, step 30 (choice 8): `agent` left out or `general-purpose` starts a writer, `Explore`, `Plan` or
  // any other name a reader, however the skill was started; its commands run first, through the lead's gate.
  it("starts a writer for agent left out or general-purpose, and a reader for Explore, Plan or another name, typed " +
    "or called", async () => {
    const cases: [string, boolean][] = [
      ["", true], ["agent: general-purpose\n", true], ["agent: Explore\n", false], ["agent: Plan\n", false],
      ["agent: reviewer\n", false], ["agent: explore\n", false],
    ];
    for (const [agent, writes] of cases)
      for (const invokedBy of ["user", "claude"] as const) {
        const s = setup(skillOf(front(agent)));
        const f = forking(s, { writes: true });
        expect(await invoke({ ...s.i, invokedBy, fork: f.fork }), `${agent} ${invokedBy}`).toMatchObject({ started: "t1" });
        expect(f.started[0]!.opts, `${agent} ${invokedBy}`).toEqual({
          description: "skill deploy", background: true, takenAway: ["write_file"], ...(writes && { writes: true }),
        });
        expect(s.log).toEqual(["ask run for /deploy: git status", "run git status", `start ${TASK}`]);
      }
  });

  it("starts a reader when no writer can be started, agent left out", async () => {
    const s = setup(skillOf(FORKED));
    const f = forking(s, { writes: false });
    await invoke({ ...s.i, fork: f.fork });
    expect(f.started[0]!.opts).not.toHaveProperty("writes");
  });

  it("takes a writing fork's shell for disallowed-tools: Bash, and waits for it with -p", async () => {
    const s = setup(skillOf(FORKED.replace("disallowed-tools: [Write]", "disallowed-tools: Bash")));
    const f = forking(s, { writes: true, wait: true });
    expect(await invoke({ ...s.i, fork: f.fork })).toEqual({ text: "found it", taken: [], notes: [] });
    expect(f.started[0]!.opts).toEqual({ description: "skill deploy", background: false, takenAway: ["shell"], writes: true });
  });
});

// Codex's second final review, the user's choice: ${CLAUDE_EFFORT} is the effort the skill's request really runs at:
// the skill's own when it names one, else the lead's, and for a fork skill left on its worker, the worker's.
describe("invoke, ${CLAUDE_EFFORT}", () => {
  // A stand-in model with the id given, holding an effort as Anthropic's does (as models.test.ts's).
  class Model extends FakeProvider {
    effort: Effort | undefined;
    constructor(id: string, effort?: Effort) {
      super("", []);
      (this as { id: string }).id = id;
      this.effort = effort;
    }
    setEffort(effort: Effort | undefined): void {
      this.effort = effort;
    }
  }
  const OPUS = "anthropic:claude-opus-5-5";
  const text = (front: string) => `---\nname: deploy\ndescription: Deploys\n${front}---\nAt \${CLAUDE_EFFORT}.\n`;
  const models = { lead: new Model(OPUS, "low"), make: (spec: string) => new Model(spec) };

  it("fills in the skill's own effort for the turn it runs, else the lead's", async () => {
    const own = setup(skillOf(text("effort: high\n")));
    const r = await invoke({ ...own.i, args: "", effort: "low", invokedBy: "user", models });
    expect("text" in r && r.text).toBe(`${FOLDER}At high.\n`);
    const none = setup(skillOf(text("")));
    expect(await invoke({ ...none.i, args: "", effort: "low", invokedBy: "user", models })).toMatchObject({
      text: `${FOLDER}At low.\n`,
    });
  });

  it("fills in a fork skill's subagent's effort: the skill's own, else its worker's", async () => {
    for (const [front, want] of [["effort: high\n", "high"], ["", "medium"]] as const) {
      const s = setup(skillOf(text(`context: fork\nbackground: false\n${front}`)));
      const tasks: Invoking["fork"] = {
        wait: true,
        tasks: {
          worker: new Model(OPUS, "medium"),
          writes: false,
          start: (task) => ({ id: "t1", background: false, done: Promise.resolve({ state: "done", text: task }) }) as
            SubagentTask,
        },
      };
      const r = await invoke({ ...s.i, args: "", effort: "low", invokedBy: "user", models, fork: tasks });
      expect("text" in r && r.text, front).toBe(`${FOLDER}At ${want}.\n`);
    }
  });
});
