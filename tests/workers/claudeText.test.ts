import { describe, expect, it } from "vitest";
import { UNITS_PER_DOLLAR } from "../../src/core/budget.js";
import { writerNotStarted } from "../../src/core/writerText.js";
import * as T from "../../src/workers/claudeText.js";

// Release 12c plan, step 1: Claude Code's words of the plan's section 5 (W91 to W104, W113 to W115, W117 a and c to g),
// approved by the user with the plan on 2026-12-17, in the variants the section-0 answers pick (answers.md: Q2 1, Q3 1,
// Q4 1, QB 1), compared word for word with the plan for sample values. Every figure below is a test fixture.

const usd = (cents: number) => (cents * UNITS_PER_DOLLAR) / 100;

describe("claudeText: a worker as shown (W91)", () => {
  it("names each of the four forms", () => {
    expect(T.workerName("plan")).toBe("Claude Code");
    expect(T.workerName("plan", "opus")).toBe("Claude Code (opus)");
    expect(T.workerName("key")).toBe("Claude Code on the API key");
    expect(T.workerName("key", "opus")).toBe("Claude Code on the API key (opus)");
  });
});

describe("claudeText: the delegate tool (W92 to W94)", () => {
  it("says W92 when write is offered", () => {
    expect(T.DELEGATE_WORKER_WRITE).toBe(
      "With worker, the task goes to Claude Code, a separate coding agent with its own tools, in place of a subagent. " +
        "Without write it can only read the project. With write: true it works in its own copy of the project, and its " +
        "changes are merged back as a writing subagent's are; it runs shell commands only when the sandbox is on. The " +
        "result is its final answer, then a line with its name, the time it took and its cost. The user may be asked to " +
        "approve the hand-off first.",
    );
  });

  it("says W93 when write is not offered", () => {
    expect(T.DELEGATE_WORKER_READ).toBe(
      "With worker, the task goes to Claude Code, a separate coding agent with its own tools, in place of a subagent. " +
        "It can only read the project. The result is its final answer, then a line with its name, the time it took and " +
        "its cost. The user may be asked to approve the hand-off first.",
    );
  });

  it("describes the worker choice with the list (W94)", () => {
    expect(T.workerChoice(["claude-code", "claude-code-api:opus"])).toBe(
      "Hand the task to Claude Code: one of claude-code, claude-code-api:opus. claude-code runs on the user's Claude " +
        "plan; claude-code-api runs on the user's Anthropic API key, where its cost counts against any cost limit; a " +
        "name after the colon is the model. Leave worker out for a subagent.",
    );
  });
});

describe("claudeText: the approval question (W95, W96)", () => {
  const plan = T.workerName("plan");
  const key = T.workerName("key", "opus");

  it("gives the summary (W95)", () => {
    expect(T.handOffSummary(plan, "fix the parser")).toBe("hand a task to Claude Code: fix the parser");
    expect(T.handOffSummary(key, "fix the parser")).toBe("hand a task to Claude Code on the API key (opus): fix the parser");
  });

  it("gives a host reader's detail, on the project and on the session's copy", () => {
    expect(T.handOffDetail({ task: "Read the parser.", writer: false, where: "project", box: false, form: "plan" })).toBe(
      [
        "Task: Read the parser.",
        "Folder: your project, read-only",
        "It may: read files; it runs no commands",
        "Runs: on this computer, outside any sandbox",
      ].join("\n"),
    );
    expect(T.handOffDetail({ task: "Read it.", writer: false, where: "copy", box: false, form: "key" })).toBe(
      [
        "Task: Read it.",
        "Folder: this session's copy of your project, read-only",
        "It may: read files; it runs no commands",
        "Runs: on this computer, outside any sandbox",
      ].join("\n"),
    );
  });

  it("gives a host writer's detail", () => {
    expect(T.handOffDetail({ task: "Fix it.", writer: true, where: "project", box: false, form: "plan" })).toBe(
      [
        "Task: Fix it.",
        "Folder: its own copy of your project",
        "It may: read and write files in its copy; it runs no commands",
        "Runs: on this computer, outside any sandbox",
      ].join("\n"),
    );
    expect(T.handOffDetail({ task: "Fix it.", writer: true, where: "copy", box: false, form: "key" })).toBe(
      [
        "Task: Fix it.",
        "Folder: its own copy of this session's copy of your project",
        "It may: read and write files in its copy; it runs no commands",
        "Runs: on this computer, outside any sandbox",
      ].join("\n"),
    );
  });

  it("gives a boxed reader's detail, on the plan and on the key", () => {
    expect(T.handOffDetail({ task: "Read it.", writer: false, where: "copy", box: true, form: "plan" })).toBe(
      [
        "Task: Read it.",
        "Folder: this session's copy of your project, read-only",
        "It may: read files; it runs no commands",
        "Runs: in a container of its own",
        "In its container it can read your Claude login file, .credentials.json.",
      ].join("\n"),
    );
    expect(T.handOffDetail({ task: "Read it.", writer: false, where: "project", box: true, form: "key" })).toBe(
      [
        "Task: Read it.",
        "Folder: your project, read-only",
        "It may: read files; it runs no commands",
        "Runs: in a container of its own",
        "Your Anthropic API key goes into its container.",
      ].join("\n"),
    );
  });

  it("gives a boxed writer's detail, on the plan and on the key", () => {
    expect(T.handOffDetail({ task: "Fix it.", writer: true, where: "copy", box: true, form: "plan" })).toBe(
      [
        "Task: Fix it.",
        "Folder: its own copy of this session's copy of your project",
        "It may: read and write files and run commands in its copy",
        "Runs: in a container of its own",
        "In its container it can read your Claude login file, .credentials.json.",
      ].join("\n"),
    );
    expect(T.handOffDetail({ task: "Fix it.", writer: true, where: "project", box: true, form: "key" })).toBe(
      [
        "Task: Fix it.",
        "Folder: its own copy of your project",
        "It may: read and write files and run commands in its copy",
        "Runs: in a container of its own",
        "Your Anthropic API key goes into its container.",
      ].join("\n"),
    );
  });
});

describe("claudeText: the refusals before the task is made (W97, W98)", () => {
  const plan = T.workerName("plan");
  const key = T.workerName("key");

  it("says each reason in W97's frame", () => {
    expect(T.notHandedTo(plan, T.notOnList("codex", ["claude-code", "claude-code:opus"]))).toBe(
      "Not handed to Claude Code: codex is not on the user's list of workers (claude-code, claude-code:opus).",
    );
    expect(T.notHandedTo(plan, T.NOT_HANDED.noProgram)).toBe("Not handed to Claude Code: the claude program was not found on PATH.");
    expect(T.notHandedTo(key, T.NOT_HANDED.noKey)).toBe("Not handed to Claude Code on the API key: ANTHROPIC_API_KEY is not set.");
    expect(T.notHandedTo(plan, T.NOT_HANDED.timeNeeded)).toBe(
      "Not handed to Claude Code: a limit is set but no time limit, and time is the only limit Tachikoma can enforce " +
        "on Claude Code; the user can set one with --max-time or /budget time.",
    );
    expect(T.notHandedTo(plan, T.NOT_HANDED.networkOff)).toBe(
      "Not handed to Claude Code: the sandbox's network is off, and Claude Code must reach Anthropic.",
    );
    expect(T.notHandedTo(plan, T.siteMissing("api.anthropic.com"))).toBe(
      "Not handed to Claude Code: the sandbox's allowed sites do not include api.anthropic.com, which Claude Code must reach.",
    );
    expect(T.notHandedTo(plan, T.NOT_HANDED.imageNotBuilt)).toBe(
      "Not handed to Claude Code: the image its container needs is not built; the user can run tachi sandbox build claude-code.",
    );
    expect(T.notHandedTo(plan, T.NOT_HANDED.noLoginFile)).toBe(
      "Not handed to Claude Code: the Claude login file, .credentials.json, was not found on this computer, so its " +
        "container cannot be given it.",
    );
    expect(T.notHandedTo(key, T.nothingLeft(usd(400), usd(600), ["t3"]))).toBe(
      "Not handed to Claude Code on the API key: nothing is left of the cost limit to give it: $4.00 is spent and $6.00 " +
        "is set aside for t3.",
    );
    expect(T.notHandedTo(plan, T.NOT_HANDED.projectImage)).toBe(
      "Not handed to Claude Code: this project builds the sandbox from its own .tachikoma/sandbox.Dockerfile, and " +
        "Claude Code's container is built only on Tachikoma's own sandbox image.",
    );
  });

  it("lists several task ids as today's lines do, with commas", () => {
    expect(T.nothingLeft(usd(400), usd(600), ["t3", "t5"])).toBe(
      "nothing is left of the cost limit to give it: $4.00 is spent and $6.00 is set aside for t3, t5",
    );
  });
});

describe("claudeText: the refusals after the task was made (W99)", () => {
  it("says each reason", () => {
    expect(T.NOT_LOGGED_IN).toBe("Claude Code is not logged in");
    expect(T.notPlan(T.sourceFound("api_key"))).toBe("Claude Code would sign in with api_key, not the Claude plan");
    expect(T.notPlan(T.sourceFound("third_party", "bedrock"))).toBe(
      "Claude Code would sign in with third_party (bedrock), not the Claude plan",
    );
    expect(T.notKey(T.sourceFound("oauth_token", "firstParty"))).toBe("Claude Code would sign in with oauth_token, not the API key");
    expect(T.authUnread(1)).toBe("claude auth status could not be read (exit code 1)");
  });

  it("goes in the existing not-started frame, with a W99 reason and with a W98 reason", () => {
    expect(writerNotStarted("t2", T.NOT_LOGGED_IN)).toBe("t2 was not started: Claude Code is not logged in.");
    expect(writerNotStarted("t2", T.notKey(T.sourceFound("claude.ai")))).toBe(
      "t2 was not started: Claude Code would sign in with claude.ai, not the API key.",
    );
    expect(writerNotStarted("t2", T.NOT_HANDED.timeNeeded)).toBe(
      "t2 was not started: a limit is set but no time limit, and time is the only limit Tachikoma can enforce on Claude " +
        "Code; the user can set one with --max-time or /budget time.",
    );
    expect(writerNotStarted("t4", T.nothingLeft(usd(400), usd(600), ["t3"]))).toBe(
      "t4 was not started: nothing is left of the cost limit to give it: $4.00 is spent and $6.00 is set aside for t3.",
    );
  });
});

describe("claudeText: a run that fails (W100)", () => {
  it("says each failure", () => {
    expect(T.toolsNotGiven(["Bash", "WebFetch"])).toBe("Claude Code started with tools it was not given (Bash, WebFetch), so it was stopped");
    expect(T.mcpStarted(["github", "mcp__github__search"])).toBe(
      "Claude Code started with MCP servers or tools (github, mcp__github__search), so it was stopped",
    );
    expect(T.NO_TOOLS_REPORTED).toBe("Claude Code did not report its tools before it began, so it was stopped");
    expect(T.reportedError("Overloaded")).toBe("Claude Code reported an error: Overloaded");
    expect(T.noAnswer(1, [])).toBe("Claude Code ended without an answer (exit code 1)");
    expect(T.noAnswer(2, ["Error: one", "Error: two"])).toBe("Claude Code ended without an answer (exit code 2): Error: one\nError: two");
    expect(T.notStarted("spawn claude ENOENT")).toBe("Claude Code could not be started (spawn claude ENOENT)");
  });

  it("goes in the existing failed frame", () => {
    expect(T.failedLine("t2", T.reportedError("Overloaded"))).toBe("t2 failed: Claude Code reported an error: Overloaded");
    expect(T.failedLine("t2", T.NO_TOOLS_REPORTED)).toBe(
      "t2 failed: Claude Code did not report its tools before it began, so it was stopped",
    );
  });
});

describe("claudeText: the line after the answer (W101)", () => {
  const plan = T.workerName("plan");
  const key = T.workerName("key", "opus");

  it("says each cost, with the time as the budget words write it", () => {
    expect(T.afterAnswer(plan, 90_000, T.planList(usd(42)))).toBe("[Claude Code · 1m30s · on the Claude plan; list price $0.42, not a charge]");
    expect(T.afterAnswer(plan, 500, T.RUN_COST.plan)).toBe("[Claude Code · <1s · on the Claude plan]");
    expect(T.afterAnswer(key, 3_600_000, T.keyCost(usd(125)))).toBe("[Claude Code on the API key (opus) · 1h · cost $1.25]");
    expect(T.afterAnswer(key, 12_000, T.asideCounted(usd(600)))).toBe(
      "[Claude Code on the API key (opus) · 12s · cost not reported; the $6.00 set aside for it counts as spent]",
    );
    expect(T.afterAnswer(key, 12_400, T.RUN_COST.lost)).toBe("[Claude Code on the API key (opus) · 12s · cost not reported]");
  });
});

describe("claudeText: on screen (W102 to W104)", () => {
  it("says a plan task's cost in its row (W102)", () => {
    expect(T.rowPlanCost(usd(42))).toBe("plan · list $0.42");
  });

  it("says the plan's allowance and Tachikoma's own requests (W103, W104)", () => {
    expect(T.planAllowance(2, 14, 3)).toBe("2 running · plan 5h 14% · 7d 3%");
    expect(T.ownRequests(12, 50)).toBe("12 of 50 requests (Tachikoma's own)");
  });
});

describe("claudeText: launch and settings (W113 to W115)", () => {
  it("refuses an entry that is not a Claude Code worker (W113)", () => {
    const use = "use claude-code, claude-code:<model>, claude-code-api or claude-code-api:<model>";
    expect(T.notAWorker("--workers", "codex")).toBe(`--workers: "codex" is not a Claude Code worker; ${use}`);
    expect(T.notAWorker('settings.json: "workers"', "claude-code:")).toBe(
      `settings.json: "workers": "claude-code:" is not a Claude Code worker; ${use}`,
    );
  });

  it("refuses a Claude Code worker as a model (W114)", () => {
    expect(T.workerAsModel("--worker ", "claude-code")).toBe(
      '--worker claude-code is a Claude Code worker, which only the lead can hand tasks to; list it in --workers (or "workers" in settings.json)',
    );
  });

  it("says a change of workers waits for the next launch (W115)", () => {
    expect(T.WORKERS_LIVE).toBe('"workers" changes in settings.json take effect at the next launch');
  });
});

describe("claudeText: the Claude Code image's build (W117)", () => {
  it("says each line", () => {
    expect(T.IMAGE_USAGE).toBe("Usage: tachi sandbox build [claude-code]");
    expect(T.buildQuestion("2.1.351")).toBe(
      "Claude Code tasks in the sandbox need an image of their own, built here once on top of the sandbox's image. It " +
        "downloads Claude Code 2.1.351 from npm. Build it now? [y/n]",
    );
    expect(T.imageUpToDate("tachikoma-claude:abc123")).toBe("The Claude Code image is up to date (tachikoma-claude:abc123).");
    expect(T.noBuildHere("ppc64")).toBe("The Claude Code image cannot be built on this kind of computer (ppc64).");
    expect(T.IMAGE_NOT_BUILT).toBe("Not built; Claude Code tasks in the sandbox need it.");
    expect(T.IMAGE_PROJECT).toBe(
      "The Claude Code image is built only on Tachikoma's own sandbox image, and this project builds the sandbox from " +
        "its own .tachikoma/sandbox.Dockerfile.",
    );
  });
});
