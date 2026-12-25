import { describe, expect, it } from "vitest";
import { Budget, UNITS_PER_DOLLAR } from "../../src/core/budget.js";
import { combine, type Combined } from "../../src/hooks/answer.js";
import type { Hooks } from "../../src/hooks/hooks.js";
import type { Effort } from "../../src/providers/anthropic.js";
import { SHORT_NAMES, specOf, turnModel, type TurnModelInput } from "../../src/skills/models.js";
import { workerAsModel } from "../../src/workers/claudeText.js";
import { FakeProvider } from "../helpers.js";

// A skill's `model` and `effort` for the one turn it is typed in (release 10 plan, step 16; Q8, Q9, Q24): the name's
// forms, the provider's set-up, the question before another provider, PreModelSwitch with source "skill", and the
// effort only on Anthropic's models, never set on the lead's own provider object.

// A stand-in model with the id given, holding an effort as Anthropic's does (setEffort sets it in place).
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
const GPT = "openai:gpt-5.5";
const QUESTION = (spec: string) => `This skill runs on \`${spec}\`, which will be sent this conversation. Go ahead`;

interface Stand {
  lead?: Model;
  model?: string;
  effort?: string;
  answers?: boolean[]; // the user's answers, in turn; no way to ask when not given
  hook?: Partial<Combined>; // what the PreModelSwitch hooks answer; nothing when not given
  fails?: Record<string, string>; // what making a spec throws, by spec
  stop?: AbortController; // stopped when the user is asked
  context?: number; // the status line's context number handed in
  budget?: Budget; // the launch's controller, whose dollar-limit check is handed in over the spec and the lead (A18)
}
// The input turnModel is given, and what it did: the specs made, the questions asked, the hooks' calls.
function setup(o: Stand) {
  const made: Model[] = [];
  const asked: string[] = [];
  const fired: { event: string; fields: Record<string, unknown>; opts: Record<string, unknown> }[] = [];
  const lead = o.lead ?? new Model(OPUS, "low");
  const hooks = {
    fire: async (event: string, fields: object, opts: object) => {
      fired.push({ event, fields: fields as Record<string, unknown>, opts: opts as Record<string, unknown> });
      return { ...combine("PreModelSwitch", []), ...o.hook };
    },
  } as unknown as Hooks;
  const i: TurnModelInput = {
    skill: {
      name: "deploy",
      ...(o.model !== undefined && { model: o.model }),
      ...(o.effort !== undefined && { effort: o.effort }),
    },
    lead,
    ...(o.context !== undefined && { contextTokens: o.context }),
    make: (spec) => {
      const why = o.fails?.[spec];
      if (why !== undefined) throw new Error(why);
      const m = new Model(spec);
      made.push(m);
      return m;
    },
    hooks,
    ...(o.answers && {
      ask: async (question: string) => {
        asked.push(question);
        o.stop?.abort();
        return o.answers!.shift() ?? false;
      },
    }),
    ...(o.stop && { signal: o.stop.signal }),
    ...(o.budget && { unpriced: (spec: string) => o.budget!.unpriced([spec, lead.id]) }),
  };
  return { i, lead, made, asked, fired };
}

describe("SHORT_NAMES", () => {
  it("holds Claude Code's four short names as its model page gave them for Anthropic's API on 2026-12-02", () => {
    expect(SHORT_NAMES).toEqual({
      opus: "claude-opus-5-5",
      sonnet: "claude-sonnet-5-5",
      haiku: "claude-haiku-5-5",
      fable: "claude-fable-5-2",
    });
  });
});

describe("specOf", () => {
  it("reads a short name as Anthropic's model", () => {
    expect(["opus", "sonnet", "haiku", "fable"].map((n) => specOf(n, GPT))).toEqual([
      "anthropic:claude-opus-5-5",
      "anthropic:claude-sonnet-5-5",
      "anthropic:claude-haiku-5-5",
      "anthropic:claude-fable-5-2",
    ]);
  });

  it("reads a full Claude model name as Anthropic's, a dated one included", () => {
    expect(specOf("claude-haiku-4-5-20251001", GPT)).toBe("anthropic:claude-haiku-4-5-20251001");
  });

  // Release 12c plan, step 2's second review (answers.md item 18): a Claude Code worker's name, one of the four forms,
  // is kept as it is, so making it gives W114; every other name starting claude- is still Anthropic's.
  it("reads one of the Claude Code workers' names as it is, and any other claude- name as Anthropic's", () => {
    for (const name of ["claude-code", "claude-code:opus", "claude-code-api", "claude-code-api:opus"]) {
      expect(specOf(name, GPT)).toBe(name);
    }
    for (const name of ["claude-code:", "claude-code-api:", "claude-codex", "claude-opus-5-5"]) {
      expect(specOf(name, GPT)).toBe(`anthropic:${name}`);
    }
  });

  it("reads provider:model as it is, a colon inside the model kept", () => {
    expect(specOf("openai:gpt-5.5", OPUS)).toBe("openai:gpt-5.5");
    expect(specOf("ollama:qwen3:8b", OPUS)).toBe("ollama:qwen3:8b");
  });

  it("reads inherit as the lead's own model", () => {
    expect(specOf("inherit", GPT)).toBe(GPT);
  });

  it("knows no other name", () => {
    expect(["gpt-5.5", "", "Opus", "opus-5", ":x", "x:", "default"].map((n) => specOf(n, OPUS))).toEqual(
      Array(7).fill(undefined),
    );
  });
});

describe("turnModel", () => {
  it("keeps the lead, making nothing, for a skill that names neither a model nor an effort", async () => {
    const s = setup({});
    expect(await turnModel(s.i)).toEqual({ notes: [] });
    expect([s.made, s.fired, s.asked]).toEqual([[], [], []]);
  });

  it("runs on another model of the lead's own provider without asking, after PreModelSwitch with source skill",
    async () => {
      const s = setup({ model: "haiku", answers: [] });
      const r = await turnModel(s.i);
      expect(r?.model?.id).toBe("anthropic:claude-haiku-5-5");
      expect(r?.notes).toEqual([]);
      expect(s.asked).toEqual([]);
      expect(s.fired).toEqual([{
        event: "PreModelSwitch",
        fields: expect.objectContaining({
          from_model: "claude-opus-5-5", to_model: "claude-haiku-5-5", source: "skill", requested_model: "haiku",
        }),
        opts: { match: "claude-haiku-5-5" },
      }]);
      // The lead is not touched.
      expect(s.lead.effort).toBe("low");
    });

  it("asks before another provider's model, in the design's words, and runs on it on a yes", async () => {
    const s = setup({ model: GPT, answers: [true] });
    const r = await turnModel(s.i);
    expect(s.asked).toEqual([QUESTION(GPT)]);
    expect(r?.model?.id).toBe(GPT);
    expect(r?.notes).toEqual([]);
    // Every hook of the event runs for a model with no canonical name (Q12).
    expect(s.fired.map((f) => [f.event, f.fields.source, f.opts])).toEqual([
      ["PreModelSwitch", "skill", { every: true }],
    ]);
  });

  it("keeps the lead with its line on the user's no, firing no hook", async () => {
    const s = setup({ model: GPT, answers: [false] });
    expect(await turnModel(s.i)).toEqual({ notes: [`/deploy stays on the lead: you said no to ${GPT}.`] });
    expect(s.fired).toEqual([]);
  });

  it("keeps the lead with its line when there is no way to ask, as with -p", async () => {
    const s = setup({ model: GPT });
    expect(await turnModel(s.i)).toEqual({
      notes: [`/deploy stays on the lead: with -p there is no one to ask before this conversation is sent to ${GPT}.`],
    });
    expect(s.fired).toEqual([]);
  });

  it("keeps the lead with its line when the model's provider is not set up, asking nothing", async () => {
    const s = setup({ model: GPT, answers: [true], fails: { [GPT]: "Set OPENAI_API_KEY to use openai" } });
    expect(await turnModel(s.i)).toEqual({
      notes: [`/deploy stays on the lead: ${GPT} is not set up (Set OPENAI_API_KEY to use openai).`],
    });
    expect([s.asked, s.fired]).toEqual([[], []]);
  });

  it("keeps the lead with its line for a name in none of the forms, making nothing", async () => {
    const s = setup({ model: "gpt-5.5", answers: [true] });
    expect(await turnModel(s.i)).toEqual({
      notes: ['/deploy stays on the lead: Tachikoma does not know the model "gpt-5.5".'],
    });
    expect([s.made, s.asked, s.fired]).toEqual([[], [], []]);
  });

  it("keeps the lead with its line when a PreModelSwitch hook stops the switch", async () => {
    const s = setup({ model: "haiku", hook: { decision: "deny", reason: "Too costly" } });
    expect(await turnModel(s.i)).toEqual({
      notes: ["/deploy stays on the lead: the switch to anthropic:claude-haiku-5-5 was stopped by a hook: Too costly."],
    });
    const quiet = setup({ model: "haiku", hook: { decision: "deny" } });
    expect((await turnModel(quiet.i))?.notes).toEqual([
      "/deploy stays on the lead: the switch to anthropic:claude-haiku-5-5 was stopped by a hook.",
    ]);
  });

  it("puts a hook's ask to the user, a no keeping the lead, and says no one can answer it when there is no way to ask",
    async () => {
      const s = setup({ model: "haiku", hook: { decision: "ask", reason: "Costly" }, answers: [false] });
      expect(await turnModel(s.i)).toEqual({
        notes: ["/deploy stays on the lead: you said no to anthropic:claude-haiku-5-5."],
      });
      expect(s.asked).toEqual(["A hook asks: Costly. Switch to anthropic:claude-haiku-5-5"]);
      const yes = setup({ model: "haiku", hook: { decision: "ask", reason: "Costly" }, answers: [true] });
      expect((await turnModel(yes.i))?.model?.id).toBe("anthropic:claude-haiku-5-5");
      // With -p (step 35, the user's wording): the hook asked, and no one can answer; a deny keeps its own line.
      const none = setup({ model: "haiku", hook: { decision: "ask", reason: "Costly" } });
      expect(await turnModel(none.i)).toEqual({
        notes: [
          "/deploy stays on the lead: with -p there is no one to answer a hook's question about the switch to " +
            "anthropic:claude-haiku-5-5: Costly.",
        ],
      });
      const bare = setup({ model: "haiku", hook: { decision: "ask" } });
      expect((await turnModel(bare.i))?.notes).toEqual([
        "/deploy stays on the lead: with -p there is no one to answer a hook's question about the switch to " +
          "anthropic:claude-haiku-5-5.",
      ]);
    });

  it("gives the skill's effort to an Anthropic model made for the turn", async () => {
    const s = setup({ model: "haiku", effort: "max" });
    const r = await turnModel(s.i);
    expect([r?.model?.id, r?.model?.effort, r?.notes]).toEqual(["anthropic:claude-haiku-5-5", "max", []]);
  });

  it("gives another Anthropic model the lead's effort in force when the skill names none", async () => {
    const s = setup({ model: "haiku" });
    expect((await turnModel(s.i))?.model?.effort).toBe("low");
  });

  // Codex's fourth final review, the user's choice: under a lead that is not Anthropic's, an Anthropic model made for a
  // skill that names no effort takes the effort set live, as it is once the questions are answered, before the skill's
  // text is filled in, so ${CLAUDE_EFFORT} and the request's effort agree.
  it("gives an Anthropic model under another provider's lead the effort set live, as it is after the questions",
    async () => {
      let live: { effort: Effort | undefined } = { effort: "max" };
      const s = setup({ model: "haiku", lead: new Model(GPT), answers: [true] });
      expect((await turnModel({ ...s.i, effortNow: () => live }))?.model?.effort).toBe("max");
      const t = setup({ model: "haiku", lead: new Model(GPT), answers: [true] });
      const ask = async (question: string) => ((live = { effort: "high" }), t.i.ask!(question));
      expect((await turnModel({ ...t.i, ask, effortNow: () => live }))?.model?.effort).toBe("high");
      // A skill's own effort holds.
      const own = setup({ model: "haiku", effort: "low", lead: new Model(GPT), answers: [true] });
      expect((await turnModel({ ...own.i, effortNow: () => live }))?.model?.effort).toBe("low");
    });

  it("runs inherit with an effort on a model made for the turn, the lead's own effort unchanged, with no switch",
    async () => {
      const s = setup({ model: "inherit", effort: "high" });
      const r = await turnModel(s.i);
      expect(r?.model).not.toBe(s.lead);
      expect([r?.model?.id, r?.model?.effort, s.lead.effort]).toEqual([OPUS, "high", "low"]);
      expect(s.fired).toEqual([]);
      // No `model` at all is inherit too.
      const bare = setup({ effort: "high" });
      const b = await turnModel(bare.i);
      expect([b?.model?.id, b?.model?.effort, bare.lead.effort]).toEqual([OPUS, "high", "low"]);
    });

  it("leaves the effort out, with its line, on a model that is not Anthropic's", async () => {
    const s = setup({ model: GPT, effort: "high", answers: [true] });
    const r = await turnModel(s.i);
    expect([r?.model?.id, r?.model?.effort]).toEqual([GPT, undefined]);
    expect(r?.notes).toEqual([`/deploy's effort is left out: ${GPT} is not an Anthropic model.`]);
    // On a lead that is not Anthropic's, inherit with an effort keeps the lead as it is.
    const other = setup({ lead: new Model(GPT), effort: "high" });
    expect(await turnModel(other.i)).toEqual({
      notes: [`/deploy's effort is left out: ${GPT} is not an Anthropic model.`],
    });
    expect(other.made).toEqual([]);
  });

  it("leaves out an effort that is none of Anthropic's levels, with its line", async () => {
    const s = setup({ model: "haiku", effort: "huge" });
    const r = await turnModel(s.i);
    expect([r?.model?.id, r?.model?.effort]).toEqual(["anthropic:claude-haiku-5-5", "low"]);
    expect(r?.notes).toEqual(['/deploy\'s effort "huge" is left out: it is not one of low, medium, high, xhigh, max.']);
  });

  it("gives nothing back, firing no hook, when the user's stop comes at the question", async () => {
    const s = setup({ model: GPT, answers: [true], stop: new AbortController() });
    expect(await turnModel(s.i)).toBeUndefined();
    expect(s.fired).toEqual([]);
  });

  // Step 16's review: PreModelSwitch gets the context number as /lead's does, and the cache write it prices.
  it("sends PreModelSwitch the context number handed in, and the cache write priced by it", async () => {
    const s = setup({ model: "sonnet", context: 1000 });
    await turnModel(s.i);
    expect(s.fired[0]!.fields).toEqual(expect.objectContaining({
      context_tokens: 1000, estimated_cache_write_usd: 0.0025, pricing: "catalog",
    }));
  });

  // Step 16's review round 2: requested_model is the model the skill named, as written (hooks.md: "an alias such as
  // `opus`, a full model ID, or `null` when the request was for the default model").
  it("sends PreModelSwitch the skill's model as written for requested_model", async () => {
    const short = setup({ model: "sonnet" });
    await turnModel(short.i);
    const full = setup({ model: GPT, answers: [true] });
    await turnModel(full.i);
    expect([short.fired[0]!.fields.requested_model, full.fired[0]!.fields.requested_model]).toEqual(["sonnet", GPT]);
  });

  // Step 16's review (the user's rule): a live effort change reaches the turn's model only when it is Anthropic's and
  // the skill named no effort of its own.
  it("marks the turn's model as taking live effort changes only when it is Anthropic's and the skill names none",
    async () => {
      expect((await turnModel(setup({ model: "haiku" }).i))?.followsEffort).toBe(true);
      expect((await turnModel(setup({ model: "haiku", effort: "max" }).i))?.followsEffort).toBeUndefined();
      expect((await turnModel(setup({ model: GPT, answers: [true] }).i))?.followsEffort).toBeUndefined();
    });

  it("escapes what the skill's file names in its lines and its question", async () => {
    const s = setup({ model: "x\u001b[31m" });
    expect((await turnModel(s.i))?.notes).toEqual([
      '/deploy stays on the lead: Tachikoma does not know the model "x\\u001b[31m".',
    ]);
  });

  // Release 12a plan, step 21 (A18): a dollar limit standing alone cannot count a model with no price, so the skill
  // stays on the lead, or its subagent on the model that would otherwise run it, with W25, asking, making and firing
  // nothing; with a request limit as well it runs on the model. The limits are fixtures (A17).
  it("no price: keeps the lead with W25 under a dollar limit alone, asking and making nothing; runs on it with a " +
    "request limit as well", async () => {
    const ending = `${GPT} has no price, so the cost limit needs a time or request limit as well.`;
    const cost = 2 * UNITS_PER_DOLLAR;
    const alone = setup({ model: GPT, answers: [true], budget: new Budget({ limits: { cost } }) });
    expect(await turnModel(alone.i)).toEqual({ notes: [`/deploy stays on the lead: ${ending}`] });
    expect([alone.made, alone.asked, alone.fired]).toEqual([[], [], []]);
    const fork = setup({ model: GPT, answers: [true], budget: new Budget({ limits: { cost } }) });
    const subagent = `/deploy's subagent stays on ${OPUS}: ${ending}`;
    expect(await turnModel({ ...fork.i, fork: true })).toEqual({ notes: [subagent] });
    const both = setup({ model: GPT, answers: [true], budget: new Budget({ limits: { cost, requests: 10 } }) });
    const r = await turnModel(both.i);
    expect([r?.model?.id, r?.notes, both.asked]).toEqual([GPT, [], [QUESTION(GPT)]]);
  });

  // Release 13a plan-stage2c, piece 5b-i (its D16): the limits can change while the user or a hook is asked, so the check is
  // made once more just before the model is used; `picked` is told of a model as it is chosen, and of no other.
  it("no price: keeps the lead with W25 when the request limit is taken away at the question or while a hook runs, making " +
    "sure once more just before the model is used", async () => {
    const line = `/deploy stays on the lead: ${GPT} has no price, so the cost limit needs a time or request limit as well.`;
    for (const when of ["ask", "hook", "never"] as const) {
      const budget = new Budget({ limits: { cost: 2 * UNITS_PER_DOLLAR, requests: 10 } });
      const s = setup({ model: GPT, answers: [true], budget });
      const picked: string[] = [];
      const [ask, fire] = [s.i.ask!, s.i.hooks!.fire];
      s.i.ask = async (q) => (when === "ask" && budget.set("requests", undefined), ask(q));
      s.i.hooks = { fire: async (...a) => (when === "hook" && budget.set("requests", undefined), fire(...a)) };
      const r = await turnModel({ ...s.i, picked: (m) => void picked.push(m.id) });
      expect([r?.model?.id, r?.notes, picked, s.asked.length, s.fired.length]).toEqual(
        when === "never" ? [GPT, [], [GPT], 1, 1] : [undefined, [line], [], 1, 1],
      );
    }
  });

  // Release 12c plan, step 8 (A15; carried from step 2's review): a Claude Code worker counts as priced, so a skill whose
  // model is one of the workers' names, under a dollar limit alone, stays on the lead with W114 in the "not set up" line
  // (cli.tsx's make gives W114 with nothing before the name), not with W25.
  it("keeps the lead with W114 in the not-set-up line, not W25, for a Claude Code worker's name under a dollar limit alone",
    async () => {
      for (const name of ["claude-code", "claude-code:opus", "claude-code-api", "claude-code-api:opus"]) {
        const budget = new Budget({ limits: { cost: 2 * UNITS_PER_DOLLAR } });
        const s = setup({ model: name, answers: [true], budget, fails: { [name]: workerAsModel("", name) } });
        expect(await turnModel(s.i)).toEqual({
          notes: [`/deploy stays on the lead: ${name} is not set up (${workerAsModel("", name)}).`],
        });
        expect([s.made, s.asked, s.fired]).toEqual([[], [], []]);
      }
    });
});
