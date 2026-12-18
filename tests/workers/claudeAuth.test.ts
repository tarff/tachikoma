import { spawn } from "node:child_process";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { killTree } from "../../src/exec/local.js";
import { type AuthStatusRun, checkSignIn } from "../../src/workers/claudeAuth.js";
import { tempDir } from "../helpers.js";

// Release 12c plan, step 5: the sign-in check, on the stand-in `claude`'s real `auth status --json` answers in each of
// its modes, for both forms, and on answers given by hand for the shapes the stand-in does not print (answers.md, 20).

const STANDIN = path.resolve("tests/standin/claude.mjs");
const MADE_UP = ["made-up-user@example.com", "Made-up Organisation"];

// A way to run the stand-in, as the host or the box gives one: its arguments are the check's own. `env.mode` is read at
// each call, so a test can change the answer between two calls. With `signal`, an abort kills it and rejects, as a
// caller's stop does.
function standIn(env: { mode: string; file?: string }, signal?: AbortSignal) {
  const theirs = /^(anthropic_api_key|tachi_test_standin_claude.*)$/i;
  const own = Object.fromEntries(Object.entries(process.env).filter(([k]) => !theirs.test(k)));
  const given: (readonly string[])[] = [];
  let holding = () => {};
  const run: AuthStatusRun = (args) =>
    new Promise((resolve, reject) => {
      given.push(args);
      const child = spawn(process.execPath, [STANDIN, ...args], {
        cwd: tempDir("tachi-claude-"),
        env: { ...own, TACHI_TEST_STANDIN_CLAUDE: env.mode, TACHI_TEST_STANDIN_CLAUDE_FILE: env.file },
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
      const kill = () => {
        if (child.exitCode === null && child.signalCode === null) killTree(child);
      };
      onTestFinished(kill);
      signal?.addEventListener("abort", () => {
        kill();
        reject(new Error("Cancelled"));
      });
      let stdout = "";
      child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
      child.stderr.setEncoding("utf8").once("data", () => holding());
      child.on("close", (code, sig) => resolve({ code: code ?? String(sig), stdout }));
    });
  return { run, given, onHolding: (f: () => void) => (holding = f) };
}
const check = (mode: string, form: "plan" | "key") => checkSignIn(standIn({ mode }).run, form);
// An answer given by hand: what it printed and its exit code.
const answered = (stdout: string, code: number | string = 0): AuthStatusRun => async () => ({ code, stdout });

describe("checkSignIn, the plan form, on the stand-in", () => {
  it("passes on the plan's answer only", async () => {
    expect(await check("", "plan")).toBeUndefined();
    expect(await check("auth-plan", "plan")).toBeUndefined();
  });

  it("refuses a stray key, a token and Bedrock, naming the source", async () => {
    expect(await check("auth-api-key", "plan")).toBe("Claude Code would sign in with api_key, not the Claude plan");
    expect(await check("auth-oauth-token", "plan")).toBe(
      "Claude Code would sign in with oauth_token, not the Claude plan",
    );
    expect(await check("auth-bedrock", "plan")).toBe(
      "Claude Code would sign in with third_party (bedrock), not the Claude plan",
    );
  });

  it("refuses when not logged in", async () => {
    expect(await check("auth-logged-out", "plan")).toBe("Claude Code is not logged in");
  });

  it("refuses an answer it cannot read, with the exit code only", async () => {
    expect(await check("auth-not-json", "plan")).toBe("claude auth status could not be read (exit code 0)");
    expect(await check("auth-no-logged-in", "plan")).toBe("claude auth status could not be read (exit code 0)");
    expect(await check("auth-no-method", "plan")).toBe("claude auth status could not be read (exit code 0)");
    expect(await check("auth-fail", "plan")).toBe("claude auth status could not be read (exit code 1)");
  });
});

describe("checkSignIn, the key form, on the stand-in", () => {
  it("passes on api_key with loggedIn true only", async () => {
    expect(await check("auth-api-key", "key")).toBeUndefined();
  });

  it("refuses the plan's answer, a token and Bedrock, naming the source", async () => {
    expect(await check("", "key")).toBe("Claude Code would sign in with claude.ai, not the API key");
    expect(await check("auth-plan", "key")).toBe("Claude Code would sign in with claude.ai, not the API key");
    expect(await check("auth-oauth-token", "key")).toBe("Claude Code would sign in with oauth_token, not the API key");
    expect(await check("auth-bedrock", "key")).toBe(
      "Claude Code would sign in with third_party (bedrock), not the API key",
    );
  });

  it("refuses when not logged in", async () => {
    expect(await check("auth-logged-out", "key")).toBe("Claude Code is not logged in");
  });

  it("refuses an answer it cannot read, with the exit code only", async () => {
    expect(await check("auth-not-json", "key")).toBe("claude auth status could not be read (exit code 0)");
    expect(await check("auth-no-logged-in", "key")).toBe("claude auth status could not be read (exit code 0)");
    expect(await check("auth-no-method", "key")).toBe("claude auth status could not be read (exit code 0)");
    expect(await check("auth-fail", "key")).toBe("claude auth status could not be read (exit code 1)");
  });
});

describe("checkSignIn", () => {
  it("runs claude auth status --json, through the function it is given", async () => {
    const s = standIn({ mode: "" });
    await checkSignIn(s.run, "plan");
    expect(s.given).toEqual([["auth", "status", "--json"]]);
  });

  it("remembers nothing: two calls with the answer changed between them give two results", async () => {
    const env = { mode: "auth-plan" };
    const s = standIn(env);
    expect(await checkSignIn(s.run, "plan")).toBeUndefined();
    env.mode = "auth-api-key";
    expect(await checkSignIn(s.run, "plan")).toBe("Claude Code would sign in with api_key, not the Claude plan");
    env.mode = "auth-plan";
    expect(await checkSignIn(s.run, "plan")).toBeUndefined();
  });

  it("never puts the answer's own text in a reason, also when it prints it as its first line", async () => {
    const modes = ["", "auth-plan", "auth-api-key", "auth-oauth-token", "auth-bedrock", "auth-logged-out"]
      .concat(["auth-not-json", "auth-no-logged-in", "auth-no-method", "auth-fail"]);
    for (const mode of modes) {
      for (const form of ["plan", "key"] as const) {
        const why = (await check(mode, form)) ?? "";
        for (const text of MADE_UP) expect(why.includes(text), `${mode}, ${form}`).toBe(false);
      }
    }
    // The plan's answer with the email and organisation, refused by the key form: only authMethod is named.
    const plan = { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" };
    const madeUp = { ...plan, email: MADE_UP[0], orgName: MADE_UP[1] };
    expect(await checkSignIn(answered(JSON.stringify(madeUp)), "key")).toBe(
      "Claude Code would sign in with claude.ai, not the API key",
    );
  });

  it("has no time limit of its own: the caller's stop ends it", async () => {
    const stop = new AbortController();
    const dir = tempDir("tachi-claude-");
    const s = standIn({ mode: "auth-held", file: path.join(dir, "release") }, stop.signal);
    s.onHolding(() => stop.abort());
    await expect(checkSignIn(s.run, "plan")).rejects.toThrow("Cancelled");
  });
});

// Answer 20 (answers.md): the answer is read before the exit code; the real program's signed-out exit code and fields
// were never measured.
describe("checkSignIn on answers given by hand", () => {
  it("loggedIn false is 'not logged in' whatever the exit code, and with authMethod missing", async () => {
    const out = JSON.stringify({ loggedIn: false, authMethod: "none", apiProvider: "firstParty" });
    expect(await checkSignIn(answered(out, 1), "plan")).toBe("Claude Code is not logged in");
    expect(await checkSignIn(answered(out, 1), "key")).toBe("Claude Code is not logged in");
    expect(await checkSignIn(answered(JSON.stringify({ loggedIn: false }), 1), "plan")).toBe(
      "Claude Code is not logged in",
    );
  });

  // Answer 24 (answers.md): a good answer passes only with exit code 0.
  it("a good answer with a non-zero exit or a signal cannot be read; a wrong one names its source", async () => {
    const plan = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" });
    const key = JSON.stringify({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" });
    expect(await checkSignIn(answered(plan, 1), "plan")).toBe("claude auth status could not be read (exit code 1)");
    expect(await checkSignIn(answered(key, 2), "key")).toBe("claude auth status could not be read (exit code 2)");
    expect(await checkSignIn(answered(plan, "SIGTERM"), "plan")).toBe(
      "claude auth status could not be read (exit code SIGTERM)",
    );
    expect(await checkSignIn(answered(plan, 1), "key")).toBe(
      "Claude Code would sign in with claude.ai, not the API key",
    );
  });

  // Answer 24 (answers.md): authMethod and apiProvider are used only when made of letters, digits, '.', '_' and '-'.
  it("an authMethod or apiProvider with any other character cannot be read", async () => {
    const unread = "claude auth status could not be read (exit code 0)";
    const odd = ["claude.ai\nmade-up-user@example.com", "claude ai", `${"a".repeat(200)}/`, ""];
    for (const value of odd) {
      for (const form of ["plan", "key"] as const) {
        const method = JSON.stringify({ loggedIn: true, authMethod: value, apiProvider: "firstParty" });
        expect(await checkSignIn(answered(method), form), JSON.stringify(value)).toBe(unread);
        const provider = JSON.stringify({ loggedIn: true, authMethod: "oauth_token", apiProvider: value });
        expect(await checkSignIn(answered(provider), form), JSON.stringify(value)).toBe(unread);
      }
    }
    const fine = JSON.stringify({ loggedIn: true, authMethod: "third_party", apiProvider: "made-up.Provider_2" });
    expect(await checkSignIn(answered(fine), "plan")).toBe(
      "Claude Code would sign in with third_party (made-up.Provider_2), not the Claude plan",
    );
  });

  it("an answer whose loggedIn or authMethod is of the wrong kind cannot be read", async () => {
    const unread = "claude auth status could not be read (exit code 0)";
    const shapes = [
      { loggedIn: "true", authMethod: "claude.ai", apiProvider: "firstParty" },
      { loggedIn: 1, authMethod: "claude.ai", apiProvider: "firstParty" },
      { loggedIn: true, authMethod: 7, apiProvider: "firstParty" },
      { loggedIn: true, authMethod: null, apiProvider: "firstParty" },
    ];
    for (const shape of shapes) expect(await checkSignIn(answered(JSON.stringify(shape)), "plan")).toBe(unread);
    for (const text of ["", "null", "[]", "true", '"claude.ai"', "{}"]) {
      expect(await checkSignIn(answered(text), "plan"), text).toBe(unread);
    }
  });

  // Answer 23 (answers.md): apiProvider missing or not text cannot be read, as a missing authMethod.
  it("an answer whose apiProvider is missing or not text cannot be read", async () => {
    const unread = (code: number) => `claude auth status could not be read (exit code ${code})`;
    for (const apiProvider of [undefined, 3, null, true, ["firstParty"], { name: "firstParty" }]) {
      for (const form of ["plan", "key"] as const) {
        const authMethod = form === "plan" ? "claude.ai" : "api_key";
        const out = JSON.stringify({ loggedIn: true, authMethod, apiProvider });
        expect(await checkSignIn(answered(out), form), `${form}, ${String(apiProvider)}`).toBe(unread(0));
        expect(await checkSignIn(answered(out, 1), form), `${form}, ${String(apiProvider)}`).toBe(unread(1));
      }
    }
  });

  it("reads JSON spread over several lines, with blank space around it", async () => {
    const plan = { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" };
    expect(await checkSignIn(answered(`\n${JSON.stringify(plan, null, 2)}\n\n`), "plan")).toBeUndefined();
  });

  it("names the provider beside the method when it is not firstParty", async () => {
    const vertex = JSON.stringify({ loggedIn: true, authMethod: "third_party", apiProvider: "vertex" });
    expect(await checkSignIn(answered(vertex), "key")).toBe(
      "Claude Code would sign in with third_party (vertex), not the API key",
    );
    const plan = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "bedrock" });
    expect(await checkSignIn(answered(plan), "plan")).toBe(
      "Claude Code would sign in with claude.ai (bedrock), not the Claude plan",
    );
  });
});
