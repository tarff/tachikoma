import { describe, expect, it } from "vitest";
import { type Action, Declined, type PermissionGate } from "../../src/core/permissions.js";
import type { Searched } from "../../src/search/search.js";
import { SEARCH_WORDS } from "../../src/search/words.js";
import { SUBAGENT_TOOLS, TOOLS } from "../../src/tools/index.js";
import { searchCodeTool } from "../../src/tools/searchCode.js";
import { InvalidInput } from "../../src/tools/tool.js";
import { tempContext } from "../helpers.js";

// Release 11 plan, step 14: the SearchCode tool, against a stand-in for step 13's service (its one call the tool uses,
// ask), which answers as the test scripts it and records what it was given. Nothing here starts a search process.

// A service stand-in: each question gets `answer`, or, with `held`, waits until the turn's signal fires and then
// answers "cancelled", as the service's own ask does (src/search/search.ts, ask).
function service(answer: Searched | "held" = { is: "found", text: "src/a.ts:1-9  0.5000" }) {
  const asked: { question: string; signal?: AbortSignal }[] = [];
  return {
    asked,
    ask: (question: string, signal?: AbortSignal): Promise<Searched> => {
      asked.push({ question, signal });
      if (answer !== "held") return Promise.resolve(answer);
      return new Promise((resolve) => {
        if (signal?.aborted) return resolve({ is: "cancelled" });
        signal?.addEventListener("abort", () => resolve({ is: "cancelled" }), { once: true });
      });
    },
  };
}

// The call's answer, or its error's message, or "still waiting" once the test's own short bound has passed (a bound
// for this file only, long enough for a call that ends at once).
const ended = (p: Promise<unknown>) =>
  Promise.race([
    p.then((v) => `answered: ${String(v)}`, (e: Error) => e.message),
    new Promise<string>((resolve) => setTimeout(() => resolve("still waiting"), 500)),
  ]);

describe("SearchCode", () => {
  it("has the approved description, with the copy-mode sentence in copy mode only, and one input, question", () => {
    const plain = searchCodeTool({ search: service(), copy: false });
    expect(plain.spec.name).toBe("SearchCode");
    expect(plain.spec.description).toBe(SEARCH_WORDS.description(false));
    expect(searchCodeTool({ search: service(), copy: true }).spec.description).toBe(SEARCH_WORDS.description(true));
    const schema = plain.spec.inputSchema as { properties: Record<string, unknown>; required: string[] };
    expect(Object.keys(schema.properties)).toEqual(["question"]);
    expect(schema.required).toEqual(["question"]);
  });

  it("is in neither the lead's built-in tools nor the subagents'", () => {
    expect(TOOLS.map((t) => t.spec.name)).not.toContain("SearchCode");
    expect(SUBAGENT_TOOLS.map((t) => t.spec.name)).not.toContain("SearchCode");
  });

  it("passes the process's lines through exactly, giving the service the question and the turn's signal", async () => {
    const text = "src/search/search.ts:120-180  0.6123\nsrc/tools/searchCode.ts:1-40  0.5000\n" +
      "README.md:700-760  0.4100";
    const s = service({ is: "found", text });
    const ctx = await tempContext("ask");
    const stop = new AbortController();
    expect(await searchCodeTool({ search: s, copy: false }).run({ question: "where is the lock?" },
      { ...ctx, signal: stop.signal })).toBe(text);
    expect(s.asked).toEqual([{ question: "where is the lock?", signal: stop.signal }]);
  });

  it("answers no index, being rebuilt, being set up again and no files match as text, not as failures", async () => {
    const ctx = await tempContext("ask");
    const cases: [Searched, string][] = [
      [{ is: "no index" }, SEARCH_WORDS.noIndex],
      [{ is: "rebuilding" }, SEARCH_WORDS.rebuilding],
      [{ is: "setting up again" }, SEARCH_WORDS.settingUpAgain],
      [{ is: "no files match" }, SEARCH_WORDS.noMatch],
    ];
    for (const [answer, words] of cases)
      expect(await searchCodeTool({ search: service(answer), copy: false }).run({ question: "q" }, ctx)).toBe(words);
  });

  // The user's choice at step 14: the service has already written its own `search` row, so no second, red `tool` row.
  it("answers search gone off as text, with the off line the service gives", async () => {
    const ctx = await tempContext("ask");
    const off = SEARCH_WORDS.notLoaded("a model file is damaged");
    const tool = searchCodeTool({ search: service({ is: "off", reason: off }), copy: false });
    expect(await tool.run({ question: "q" }, ctx)).toBe(off);
  });

  it("fails with the approved words for an index that cannot be read and for no room on the card", async () => {
    const ctx = await tempContext("ask");
    const run = (answer: Searched) =>
      searchCodeTool({ search: service(answer), copy: false }).run({ question: "q" }, ctx);
    await expect(run({ is: "unreadable", why: "its vectors failed their checks" })).rejects.toThrow(
      new Error(SEARCH_WORDS.unreadable("its vectors failed their checks")));
    await expect(run({ is: "no room", why: "CUDA out of memory" })).rejects.toThrow(
      new Error(SEARCH_WORDS.noRoom("CUDA out of memory")));
  });

  // The user's choice at step 14: these three are failed calls.
  it("fails with the approved words for another encoder's index, no answer and withheld", async () => {
    const ctx = await tempContext("ask");
    const run = (answer: Searched) =>
      searchCodeTool({ search: service(answer), copy: false }).run({ question: "q" }, ctx);
    await expect(run({ is: "another encoder", why: "another revision" })).rejects.toThrow(
      new Error(SEARCH_WORDS.otherEncoderNow("another revision")));
    await expect(run({ is: "no answer", reason: "the process ended" })).rejects.toThrow(
      new Error(SEARCH_WORDS.noAnswer("the process ended")));
    await expect(run({ is: "withheld" })).rejects.toThrow(new Error(SEARCH_WORDS.withheld("SearchCode")));
  });

  it("runs with no question in each permission mode, through a real gate", async () => {
    for (const mode of ["ask", "project", "auto", "never"] as const) {
      const ctx = await tempContext(mode);
      const s = service();
      expect(await searchCodeTool({ search: s, copy: false }).run({ question: "q" }, ctx)).toBe("src/a.ts:1-9  0.5000");
      expect(ctx.asked, mode).toEqual([]);
      expect(s.asked, mode).toHaveLength(1);
    }
  });

  it("asks the gate about a read inside the project before it asks the service, and asks nothing on a refusal",
    async () => {
      const ctx = await tempContext("ask");
      const order: string[] = [];
      const actions: Action[] = [];
      const s = service();
      const search = { ask: (q: string, signal?: AbortSignal) => (order.push("service"), s.ask(q, signal)) };
      const gate = { require: async (a: Action) => void (actions.push(a), order.push("gate")) } as unknown as
        PermissionGate;
      await searchCodeTool({ search, copy: false }).run({ question: "q" }, { ...ctx, gate });
      expect(order).toEqual(["gate", "service"]);
      const { shown } = await ctx.workspace.resolve(".");
      expect(actions).toEqual([{ kind: "read", outside: false, summary: `search ${shown}` }]);

      const refusing = { require: async () => { throw new Declined("no"); } } as unknown as PermissionGate;
      const before = s.asked.length;
      await expect(searchCodeTool({ search, copy: false }).run({ question: "q" }, { ...ctx, gate: refusing }))
        .rejects.toThrow(Declined);
      expect(s.asked).toHaveLength(before);
    });

  it("ends the call as Cancelled when the turn is cancelled, as memory's tools do", async () => {
    const ctx = await tempContext("ask");
    const s = service("held");
    const stop = new AbortController();
    const pending = searchCodeTool({ search: s, copy: false }).run({ question: "q" }, { ...ctx, signal: stop.signal });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(s.asked).toHaveLength(1);
    stop.abort();
    expect(await ended(pending)).toBe("Cancelled");
  });

  it("refuses an empty or missing question by its schema, without asking the service", async () => {
    const ctx = await tempContext("ask");
    const s = service();
    const tool = searchCodeTool({ search: s, copy: false });
    await expect(tool.run({ question: "" }, ctx)).rejects.toThrow(InvalidInput);
    await expect(tool.run({}, ctx)).rejects.toThrow(InvalidInput);
    expect(s.asked).toEqual([]);
  });
});
