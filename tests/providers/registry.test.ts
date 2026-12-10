import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoginStore } from "../../src/auth/store.js";
import { Budget } from "../../src/core/budget.js";
import { cost } from "../../src/providers/pricing.js";
import { createProvider, parseLead } from "../../src/providers/registry.js";
import { tempDir } from "../helpers.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("parseLead", () => {
  it("splits at the first colon only", () => {
    expect(parseLead("anthropic:claude-opus-5-5")).toEqual({ kind: "anthropic", model: "claude-opus-5-5" });
    expect(parseLead("ollama:qwen3:8b")).toEqual({ kind: "ollama", model: "qwen3:8b" });
  });

  it.each(["claude", ":model", "openai:"])("rejects %s", (spec) => {
    expect(() => parseLead(spec)).toThrow("Expected <provider>:<model>");
  });
});

describe("createProvider", () => {
  it("names unknown providers and lists the known ones", () => {
    expect(() => createProvider("acme:x")).toThrow('Unknown provider "acme". Known: anthropic, chatgpt, openai, openrouter, kimi, ollama');
  });

  it("refuses a ChatGPT lead while signed out, naming the command", () => {
    vi.stubEnv("TACHI_DATA_DIR", path.join(tempDir("tachi-reg-"), "data"));
    expect(() => createProvider("chatgpt:gpt-6.1-sol")).toThrow(
      new Error("Not signed in to ChatGPT. Sign in with `tachi login chatgpt` (or /login chatgpt in a session), or choose another lead (--lead, or /lead in a session)."),
    );
  });

  it("does not mistake names every object has for providers", () => {
    expect(() => createProvider("constructor:x")).toThrow('Unknown provider "constructor"');
  });

  it("says which key is missing", () => {
    vi.stubEnv("OPENROUTER_API_KEY", "");
    expect(() => createProvider("openrouter:some/model")).toThrow("Set OPENROUTER_API_KEY to use openrouter");
  });

  it("needs no key for Ollama", () => {
    expect(createProvider("ollama:qwen3:8b").id).toBe("ollama:qwen3:8b");
  });

  // Release 12a plan, step 10: the budget given beside the effort reaches the Anthropic adapter, whose requests it then
  // counts. The global fetch is stubbed before the provider is made, as the SDK takes it then.
  it("hands a budget to the Anthropic adapter it makes, which counts its requests", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "stop here" } }), { status: 400, headers: { "content-type": "application/json" } }),
    );
    const budget = new Budget({ limits: { requests: 5 } });
    await expect(createProvider("anthropic:claude-opus-5-5", { budget }).complete({ system: "s", messages: [], tools: [] })).rejects.toThrow("stop here");
    expect(budget.snapshot()).toMatchObject({ requests: { used: 1 }, unknown: 1 });
  });

  // Release 12a plan, step 11 (answers.md item 31): the same for the OpenAI-format adapter.
  it("hands a budget to the OpenAI-format adapter it makes, which counts its requests", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-key");
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { message: "stop here" } }), { status: 400, headers: { "content-type": "application/json" } }));
    const budget = new Budget({ limits: { requests: 5 } });
    await expect(createProvider("openrouter:some/model", { budget }).complete({ system: "s", messages: [], tools: [] })).rejects.toThrow("stop here");
    expect(budget.snapshot()).toMatchObject({ requests: { used: 1 }, unknown: 1 });
  });

  // Release 12a plan, step 12: the same for the ChatGPT adapter. The login is a stand-in saved in a data folder the test
  // made, with a token an hour from expiry (a login lasts an hour, src/auth/access.ts), so no renewal is asked for; the
  // model list and the request get the stubbed fetch's answers. A ChatGPT-plan request adds no unknown charge (A1).
  it("hands a budget to the ChatGPT adapter it makes, which counts its requests", async () => {
    const dir = path.join(tempDir("tachi-reg-"), "data");
    vi.stubEnv("TACHI_DATA_DIR", dir);
    await new LoginStore(dir, () => {}).update(async (login, save) => {
      const tokens = { access: "tok-1", refresh: "ref-1", expiresAt: Date.now() + 60 * 60 * 1000, scopes: [] };
      save({ ...login, active: { clientId: "client-1", sub: "user-1", planUse: true, tokens } });
    });
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const where = new URL(String(url)).pathname;
      sent.push(`${init?.method ?? "GET"} ${where}`);
      if (where.endsWith("/models")) return new Response(JSON.stringify({ models: [{ slug: "gpt-6.1-sol", visibility: "list" }] }), { status: 200, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify({ error: { message: "stop here", type: "x", code: null, param: null } }), { status: 400, headers: { "content-type": "application/json" } });
    });
    const budget = new Budget({ limits: { requests: 5 } });
    await expect(createProvider("chatgpt:gpt-6.1-sol", { budget }).complete({ system: "s", messages: [], tools: [] })).rejects.toThrow("stop here");
    expect(sent).toEqual(["GET /v1/models", "POST /v1/responses"]);
    expect(budget.snapshot()).toMatchObject({ requests: { used: 1 }, unknown: 0 });
  });
});

describe("cost", () => {
  const u = { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 };
  it("prices known models", () => {
    expect(cost("anthropic:claude-opus-5-5", u)).toBeCloseTo(4 + 20 + 0.2 + 5);
  });
  it("counts local models as free and unknown ones as unknown", () => {
    expect(cost("ollama:qwen3:8b", u)).toBe(0);
    expect(cost("chatgpt:gpt-6.1-sol", u)).toBe(0); // billed to the plan
    expect(cost("openai:some-model", u)).toBeNull();
  });
});
