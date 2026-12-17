import { describe, expect, it } from "vitest";
import { isClaudeCode, readWorker, workerList } from "../../src/workers/names.js";

// Release 12c plan, step 2 (answers.md item 7, Q5 answer 1): a worker name is one of four forms, claude-code and
// claude-code-api, each with an optional model after a colon that must not be empty.

const USE = "use claude-code, claude-code:<model>, claude-code-api or claude-code-api:<model>";

describe("readWorker", () => {
  it("reads each of the four forms", () => {
    expect(readWorker("claude-code")).toEqual({ form: "plan" });
    expect(readWorker("claude-code:opus")).toEqual({ form: "plan", model: "opus" });
    expect(readWorker("claude-code-api")).toEqual({ form: "key" });
    expect(readWorker("claude-code-api:claude-sonnet-5")).toEqual({ form: "key", model: "claude-sonnet-5" });
  });

  it("keeps a model with colons of its own whole", () => {
    expect(readWorker("claude-code:a:b")).toEqual({ form: "plan", model: "a:b" });
  });

  it("refuses an empty model and any other name", () => {
    for (const bad of [
      "claude-code:", "claude-code-api:", "codex", "claude", "Claude-Code", "claude-code-apix", "claude-codex",
      "", " claude-code", "anthropic:claude-opus-5-5",
    ]) {
      expect(readWorker(bad)).toBeUndefined();
      expect(isClaudeCode(bad)).toBe(false);
    }
  });

  it("says each of the four forms is a Claude Code name", () => {
    for (const name of ["claude-code", "claude-code:opus", "claude-code-api", "claude-code-api:opus"]) {
      expect(isClaudeCode(name)).toBe(true);
    }
  });
});

describe("workerList", () => {
  it("keeps the names in order, each once, without spaces around them", () => {
    expect(workerList(["claude-code", " claude-code-api:opus ", "claude-code"], "--workers")).toEqual([
      "claude-code",
      "claude-code-api:opus",
    ]);
    expect(workerList([], "--workers")).toEqual([]);
  });

  it("refuses an entry that is not a Claude Code worker with W113, naming where it came from", () => {
    expect(() => workerList(["claude-code", "codex"], "--workers")).toThrow(`--workers: "codex" is not a Claude Code worker; ${USE}`);
    expect(() => workerList(["claude-code:"], 'settings.json: "workers"')).toThrow(
      `settings.json: "workers": "claude-code:" is not a Claude Code worker; ${USE}`,
    );
    expect(() => workerList([""], "--workers")).toThrow(`--workers: "" is not a Claude Code worker; ${USE}`);
  });
});
