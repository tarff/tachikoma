import { describe, expect, it } from "vitest";
import { boxRemoved, NEVER_INHERITED, workerEnv } from "../../src/workers/claudeEnv.js";

// Release 12c plan, step 3: the environment a Claude Code worker gets on the host, and the names removed inside a box.
// The key below is made up; no test reads or prints a real one.

const FAKE_KEY = "sk-ant-fake-not-a-real-key";

const NAMES = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
];

// The key under `key`, and every other name set in upper case and in mixed case, beside an ordinary variable and two
// that commandEnv already removes.
const given = (key = "ANTHROPIC_API_KEY"): NodeJS.ProcessEnv => ({
  [key]: FAKE_KEY,
  ...Object.fromEntries(NAMES.slice(1).map((name) => [name, "x"])),
  ...Object.fromEntries(NAMES.slice(1).map((name) => [name.toLowerCase().replace(/^a/, "A"), "x"])),
  OPENAI_API_KEY: "x",
  CdPath: "x",
  HOME_FOLDER: "kept",
});

const upper = (env: NodeJS.ProcessEnv) => Object.keys(env).map((name) => name.toUpperCase());

// "No key", checked by the result's names only, so a failure never prints an environment's values (step 3 review).
const expectNoKey = (out: ReturnType<typeof workerEnv>) => expect(Object.keys(out)).toEqual(["noKey"]);

describe("NEVER_INHERITED", () => {
  it("is the design's list", () => {
    expect(NEVER_INHERITED).toEqual(NAMES);
  });
});

describe("workerEnv", () => {
  for (const platform of ["win32", "linux"] as const) {
    it(`gives the plan form none of the names, in any case (${platform})`, () => {
      for (const key of ["ANTHROPIC_API_KEY", "anthropic_Api_Key"]) {
        const out = workerEnv("plan", given(key), platform);
        if (!("env" in out)) throw new Error("the plan form needs no key");
        for (const name of NAMES) expect(upper(out.env)).not.toContain(name);
        expect(out.env.HOME_FOLDER).toBe("kept");
      }
    });

    it(`removes what commandEnv removes for both forms (${platform})`, () => {
      for (const form of ["plan", "key"] as const) {
        const out = workerEnv(form, given(), platform);
        if (!("env" in out)) throw new Error("the key is set");
        expect(upper(out.env)).not.toContain("OPENAI_API_KEY");
        expect(upper(out.env)).not.toContain("CDPATH");
      }
    });

    it(`gives the key form only ANTHROPIC_API_KEY of the names, equal to the given key (${platform})`, () => {
      const out = workerEnv("key", given(), platform);
      if (!("env" in out)) throw new Error("the key is set");
      expect(out.env.ANTHROPIC_API_KEY === FAKE_KEY).toBe(true);
      const keys = Object.keys(out.env).filter((name) => name.toUpperCase() === "ANTHROPIC_API_KEY");
      expect(keys).toEqual(["ANTHROPIC_API_KEY"]);
      for (const name of NAMES.slice(1)) expect(upper(out.env)).not.toContain(name);
      expect(out.env.HOME_FOLDER).toBe("kept");
    });

    it(`says so when the key form has no key (${platform})`, () => {
      for (const key of [undefined, ""]) {
        const env = given();
        delete env.ANTHROPIC_API_KEY;
        if (key !== undefined) env.ANTHROPIC_API_KEY = key;
        expectNoKey(workerEnv("key", env, platform));
      }
    });
  }

  it("takes the key whatever the case of its name on Windows, as Windows reads it", () => {
    const out = workerEnv("key", { anthropic_api_key: FAKE_KEY }, "win32");
    if (!("env" in out)) throw new Error("the key is set");
    expect(out.env.ANTHROPIC_API_KEY === FAKE_KEY).toBe(true);
    expect(Object.keys(out.env)).toEqual(["ANTHROPIC_API_KEY"]);
  });

  it("takes only the exact name elsewhere, which is the only one Claude Code reads there", () => {
    expectNoKey(workerEnv("key", { anthropic_api_key: FAKE_KEY }, "linux"));
  });

  it("leaves the given environment as it was", () => {
    const env = given();
    const before = { ...env };
    workerEnv("plan", env, "win32");
    workerEnv("key", env, "win32");
    expect(Object.keys(env)).toEqual(Object.keys(before));
    expect(Object.keys(env).filter((name) => env[name] !== before[name])).toEqual([]);
  });
});

describe("boxRemoved", () => {
  it("removes every name for the plan form, the key's included", () => {
    expect(boxRemoved("plan")).toEqual(NAMES);
    expect(boxRemoved("plan")).toContain("ANTHROPIC_API_KEY");
  });

  it("leaves the key in for the key form, as it is the one variable passed in on purpose", () => {
    expect(boxRemoved("key")).toEqual(NAMES.slice(1));
    expect(boxRemoved("key")).not.toContain("ANTHROPIC_API_KEY");
  });
});
