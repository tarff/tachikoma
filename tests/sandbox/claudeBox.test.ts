import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { containerWhy } from "../../src/core/writerText.js";
import { type DockerRun, type RunOptions } from "../../src/sandbox/docker.js";
import { claudeImageFor } from "../../src/sandbox/claudeImage.js";
import { type ClaudeBox, type ClaudeBoxInfo, LOGIN_IN_BOX, startClaudeBox } from "../../src/sandbox/claudeBox.js";
import { atExit, killLine, NO_DOCKER, type Room, type SitesNet } from "../../src/sandbox/executor.js";
import type { Mount } from "../../src/sandbox/mounts.js";
import { checkSignIn } from "../../src/workers/claudeAuth.js";
import { NEVER_INHERITED } from "../../src/workers/claudeEnv.js";
import { NO_TOOLS_REPORTED, NOT_HANDED, noAnswer, toolsNotGiven } from "../../src/workers/claudeText.js";
import { tempDir } from "../helpers.js";

// Release 12c plan, step 15: a Claude Code task's own box. Every call goes to a stand-in for Docker (release 7 plan,
// choice 69): it records each call's arguments and options and answers by them. Nothing is run, in a box or on this
// computer, and no image is built or pulled. The login file is a made-up one in a test folder, never read.
type Answer = Awaited<ReturnType<DockerRun>>;
const ok = (out = ""): Answer => ({ code: 0, out, err: "" });
// What the answer's `out` holds: argvInGroup cuts it (answer 38), so the box must never read it.
const CUT = "not the whole output";

const KEY = "made-up-key-for-the-test";
const ROOM: Room = { cpus: 8, memory: 16 * 2 ** 30, unlimited: [], rootless: false };
const INFO: ClaudeBoxInfo = {
  image: "tachikoma-sandbox:0123456789ab",
  limits: { memory: 4 * 2 ** 30, cpus: 4, pids: 1024 },
  room: ROOM,
  user: "1000:1000",
  env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "/work" },
  network: "on",
  project: false,
  mounts: [],
};
const PLAN_AUTH = '{\n  "loggedIn": true,\n  "authMethod": "claude.ai",\n  "apiProvider": "firstParty"\n}\n';
const KEY_AUTH = '{"loggedIn": true, "authMethod": "api_key", "apiProvider": "firstParty"}\n';
const event = (e: Record<string, unknown>) => `${JSON.stringify(e)}\n`;
const init = (tools: string[]) => event({ type: "system", subtype: "init", tools, mcp_servers: [] });
const said = event({ type: "assistant", message: { content: [{ type: "text", text: "working" }] } });
const result = event({ type: "result", subtype: "success", is_error: false, result: "the answer", total_cost_usd: 0.25 });

// The program a call runs in the box through argvInGroup (`... _ env [-u NAME ...] -- <program> <args>`), or undefined.
function programOf(args: string[]): string[] | undefined {
  const env = args.indexOf("env");
  return args[0] === "exec" && env > 0 ? args.slice(args.indexOf("--", env) + 1) : undefined;
}
// The names a call removes in the box (`env -u NAME`).
function removed(args: string[]): string[] {
  const env = args.indexOf("env");
  return args.slice(env + 1, args.indexOf("--", env)).filter((a) => a !== "-u");
}
// Rejects once the signal is aborted, as the real runner does when its signal stops docker; at once when the stand-in's
// own output above already led to the stop.
const untilStopped = (opts: RunOptions) =>
  new Promise<Answer>((_, reject) => {
    const stop = () => reject(new Error("docker was stopped"));
    if (opts.signal!.aborted) return stop();
    opts.signal!.addEventListener("abort", stop, { once: true });
  });

// The stand-in. `built`: whether the Claude Code image is there; `auth`: the sign-in check's answer, given piece by piece
// to the stdout receiver; `claude`: the run's, given its options (by default a reader's good run).
// `down`: Docker itself not there ("missing": no docker program), not answering ("stopped", as `docker` says when
// its engine is not running: every call fails with that line), or its runner failing ("rejects", as the real one does
// when docker cannot be started).
function fakeDocker(o: { built?: boolean; auth?: string; claude?: (opts: RunOptions) => Promise<Answer>; down?: "missing" | "stopped" | "rejects" } = {}) {
  const calls: { args: string[]; opts?: RunOptions }[] = [];
  const run: DockerRun = async (args, opts) => {
    calls.push({ args, opts });
    if (o.down === "missing") return "missing";
    if (o.down === "rejects") throw new Error("made-up: docker could not be run.");
    if (o.down === "stopped") return { code: 1, out: "", err: "error during connect: the made-up engine is not running.\n" };
    if (args[0] === "version") return ok("linux\n");
    if (args[0] === "image") return o.built === false ? { code: 1, out: "", err: "Error: No such image\n" } : ok("sha256:0\n");
    if (args[0] === "run") return ok("c0x\n");
    const program = programOf(args);
    if (program?.[0] === "claude" && program[1] === "auth") {
      const answer = o.auth ?? PLAN_AUTH;
      opts?.stdout?.(answer.slice(0, 9));
      opts?.stdout?.(answer.slice(9));
      return { code: 0, out: CUT, err: "" };
    }
    if (program?.[0] === "claude") {
      if (o.claude) return o.claude(opts ?? {});
      for (const piece of [init(["Read", "Glob", "Grep"]), said.slice(0, 20), said.slice(20), result]) opts?.stdout?.(piece);
      return { code: 0, out: CUT, err: "" };
    }
    if (args[0] === "exec" && args.includes("/sys/fs/cgroup/memory.events")) return ok("oom_kill 0\n");
    return ok();
  };
  return { run, calls };
}

// A made-up home holding a made-up login file, which is only checked to exist; or none.
function home(withLogin = true): { home: string; login: string } {
  const dir = tempDir("tachi-claudebox-home-");
  const login = path.join(dir, ".claude", ".credentials.json");
  if (withLogin) {
    mkdirSync(path.dirname(login));
    writeFileSync(login, "made-up");
  }
  return { home: dir, login };
}

const folder = () => path.join(tempDir("tachi-claudebox-"), "work");
const binds = (args: string[]) => args.filter((_, i) => args[i - 1] === "-v");
const runOf = (calls: { args: string[] }[]) => calls.find((c) => c.args[0] === "run")!.args;
const git = (calls: { args: string[] }[]) => calls.filter((c) => c.args[0] === "exec" && c.args.includes("git"));
const claudeTag = async () => {
  const got = await claudeImageFor({ tag: INFO.image, project: false }, async () => ok("sha256:0\n"));
  if (got === "project") throw new Error("not a project's image");
  return got.tag;
};

// Starts a box, stopping it once the test ends.
async function started(
  info: ClaudeBoxInfo,
  task: Parameters<typeof startClaudeBox>[2],
  fake = fakeDocker(),
  at = home().home,
): Promise<{ box: ClaudeBox; calls: typeof fake.calls }> {
  const got = await startClaudeBox(info, [], task, "t4", "s1", fake.run, at);
  if ("refused" in got) throw new Error(got.refused);
  return { box: got, calls: fake.calls };
}

describe("a Claude Code task's own box (release 12c plan, step 15)", () => {
  it("starts a reader's box from the Claude Code image with /work read-only, and makes no repository in it", async () => {
    const work = folder();
    const { box, calls } = await started(INFO, { worker: { form: "key", key: KEY }, folder: work, writes: false });
    const run = runOf(calls);
    expect(binds(run)).toEqual([`${work}:/work:ro`]);
    expect(run).toContain(await claudeTag());
    expect(run).not.toContain(INFO.image);
    expect(run).toContain("tachikoma.subagent=t4");
    expect(git(calls)).toEqual([]);
    await expect(box.stop()).resolves.toBe(true);
    expect(calls.at(-2)!.args).toEqual(["rm", "-f", "c0x"]);
  });

  it("carries a live launch's mounts into a reader's box: .tachikoma hidden and read-only, and no visible mount writable", async () => {
    const work = folder();
    const mounts: Mount[] = [
      { host: path.join(work, "settings"), box: "/work/settings", readOnly: false },
      { host: path.join(work, ".git"), box: "/work/.git", readOnly: true },
      { host: path.join(work, "settings", "extra.cfg"), box: "/work/settings/extra.cfg", readOnly: true },
      { box: "/work/.tachikoma", hidden: true },
    ];
    const { box, calls } = await started({ ...INFO, mounts }, { worker: { form: "key", key: KEY }, folder: work, writes: false });
    const run = runOf(calls);
    expect(binds(run)).toEqual([
      `${work}:/work:ro`,
      `${path.join(work, "settings")}:/work/settings:ro`,
      `${path.join(work, ".git")}:/work/.git:ro`,
      `${path.join(work, "settings", "extra.cfg")}:/work/settings/extra.cfg:ro`,
    ]);
    expect(run.filter((_, i) => run[i - 1] === "--tmpfs")).toEqual(["/work/.tachikoma:ro"]);
    // The launch's own list is left as it was: the lead's box keeps its writable pins.
    expect(mounts[0]).toEqual({ host: path.join(work, "settings"), box: "/work/settings", readOnly: false });
    await box.stop();
  });

  it("starts a writer's box over its copy, writable, with the repository as 12b makes it", async () => {
    const work = folder();
    const mounts: Mount[] = [{ box: "/work/.tachikoma", hidden: true }];
    const { box, calls } = await started({ ...INFO, mounts }, { worker: { form: "key", key: KEY }, folder: work, writes: true });
    const run = runOf(calls);
    expect(binds(run)).toEqual([`${work}:/work`]);
    expect(run).not.toContain("--tmpfs");
    expect(run).toContain(await claudeTag());
    expect(git(calls).map((c) => c.args.slice(c.args.indexOf("git") + 1, c.args.indexOf("git") + 2))).toEqual([["init"], ["add"], ["-c"]]);
    await box.stop();
  });

  it("mounts the plan form's login file, and only it, read-only at /tmp/.claude/.credentials.json", async () => {
    expect(LOGIN_IN_BOX).toBe("/tmp/.claude/.credentials.json");
    for (const writes of [false, true]) {
      const work = folder();
      const at = home();
      const { box, calls } = await started(INFO, { worker: { form: "plan" }, folder: work, writes }, fakeDocker(), at.home);
      expect(binds(runOf(calls))).toEqual([`${work}:/work${writes ? "" : ":ro"}`, `${at.login}:/tmp/.claude/.credentials.json:ro`]);
      await box.stop();
    }
  });

  it("passes the key form's key by name on the sign-in check and the run alone, its value in no argument, removing every other name", async () => {
    const fake = fakeDocker({ auth: KEY_AUTH });
    const work = folder();
    const { box, calls } = await started(INFO, { worker: { form: "key", key: KEY }, folder: work, writes: false }, fake);
    expect(binds(runOf(calls))).toEqual([`${work}:/work:ro`]);
    await expect(checkSignIn(box.signIn(new AbortController().signal), "key")).resolves.toBeUndefined();
    const end = await box.run({ run: { task: "read the project" } });
    expect(end).toMatchObject({ kind: "answer", answer: "the answer" });
    await box.stop();
    const named = calls.filter((c) => c.args.includes("ANTHROPIC_API_KEY"));
    expect(named.map((c) => programOf(c.args)!.slice(0, 2))).toEqual([["claude", "auth"], ["claude", "-p"]]);
    for (const c of named) {
      expect(c.args.slice(c.args.indexOf("-e"), c.args.indexOf("-e") + 2)).toEqual(["-e", "ANTHROPIC_API_KEY"]);
      expect(c.opts?.env?.ANTHROPIC_API_KEY === KEY).toBe(true);
      expect(removed(c.args)).not.toContain("ANTHROPIC_API_KEY");
      expect(removed(c.args)).toEqual(NEVER_INHERITED.filter((name) => name !== "ANTHROPIC_API_KEY"));
    }
    // The value is in no argument of any call, and in no call's options but those two.
    expect(calls.some((c) => c.args.some((a) => a.includes(KEY)))).toBe(false);
    expect(calls.filter((c) => c.opts?.env !== undefined)).toHaveLength(2);
  });

  it("removes the whole list on the plan form's sign-in check and run, passing nothing", async () => {
    const fake = fakeDocker();
    const { box, calls } = await started(INFO, { worker: { form: "plan" }, folder: folder(), writes: false }, fake);
    await expect(checkSignIn(box.signIn(new AbortController().signal), "plan")).resolves.toBeUndefined();
    await box.run({ run: { task: "read the project" } });
    await box.stop();
    const claude = calls.filter((c) => programOf(c.args)?.[0] === "claude");
    expect(claude).toHaveLength(2);
    for (const c of claude) {
      expect(removed(c.args)).toEqual(NEVER_INHERITED);
      expect(c.args.slice(0, c.args.indexOf("c0x"))).toEqual(["exec", "-w", "/work"]);
      expect(c.opts?.env).toBeUndefined();
    }
  });

  it("gives back a box with no MCP part, so nothing can start MCP servers in it", async () => {
    const { box } = await started(INFO, { worker: { form: "plan" }, folder: folder(), writes: true });
    expect(box).not.toHaveProperty("mcp");
    expect(Object.keys(box).sort()).toEqual(["run", "signIn", "stop"]);
    await box.stop();
  });

  it("starts nothing with the network off, refusing with W98f", async () => {
    const fake = fakeDocker();
    const got = await startClaudeBox({ ...INFO, network: "off" }, [], { worker: { form: "plan" }, folder: folder(), writes: false }, "t4", "s1", fake.run, home().home);
    expect(got).toEqual({ refused: NOT_HANDED.networkOff, gone: true });
    expect(fake.calls).toEqual([]);
  });

  // Step 17's review (answer 42): the hand-off's look and this start share one look, which checks the allowed sites
  // too.
  it("under allowed sites, refuses with W98g unless api.anthropic.com on port 443 is listed, asking Docker nothing", async () => {
    const net: SitesNet = { network: "made-up-net", proxy: "made-up-proxy", address: "made-up-address", port: 1, folder: "made-up", check: "made-up" };
    for (const sites of [[], [{ name: "api.anthropic.com", port: 8443 }]]) {
      const fake = fakeDocker();
      const got = await startClaudeBox({ ...INFO, network: net }, sites, { worker: { form: "key", key: KEY }, folder: folder(), writes: false }, "t4", "s1", fake.run);
      expect(got).toEqual({ refused: "the sandbox's allowed sites do not include api.anthropic.com, which Claude Code must reach", gone: true });
      expect(fake.calls).toEqual([]);
    }
    // Listed, the look goes on to the image: here not built, so W98h.
    const fake = fakeDocker({ built: false });
    const got = await startClaudeBox({ ...INFO, network: net }, [{ name: "api.anthropic.com", port: 443 }], { worker: { form: "key", key: KEY }, folder: folder(), writes: false }, "t4", "s1", fake.run);
    expect(got).toEqual({ refused: NOT_HANDED.imageNotBuilt, gone: true });
  });

  it("gives W72's words with Docker's own when Docker's runner fails at the image's look, starting nothing", async () => {
    const fake = fakeDocker({ down: "rejects" });
    const got = await startClaudeBox(INFO, [], { worker: { form: "key", key: KEY }, folder: folder(), writes: true }, "t4", "s1", fake.run);
    expect(got).toEqual({ refused: containerWhy("made-up: docker could not be run"), gone: true });
    expect(fake.calls.map((c) => c.args.slice(0, 2))).toEqual([["image", "inspect"]]);
  });

  // Final review fix (answers.md item 92 (5)): a runner failure with no message says the exit code, as the Docker check
  // after it does for one (a failure there counts as exit code 1), never W72 with nothing after its colon.
  it("gives W72 with the exit code when Docker's runner fails at the image's look with no message", async () => {
    const run: DockerRun = async () => {
      throw new Error("");
    };
    const got = await startClaudeBox(INFO, [], { worker: { form: "key", key: KEY }, folder: folder(), writes: true }, "t4", "s1", run);
    expect(got).toEqual({ refused: containerWhy("exit code 1"), gone: true });
  });

  it("refuses a launch that chose a project's own image with W98k, asking Docker nothing", async () => {
    const fake = fakeDocker();
    const got = await startClaudeBox({ ...INFO, image: `${INFO.image}-project`, project: true }, [], { worker: { form: "key", key: KEY }, folder: folder(), writes: false }, "t4", "s1", fake.run);
    expect(got).toEqual({ refused: NOT_HANDED.projectImage, gone: true });
    expect(fake.calls).toEqual([]);
  });

  it("refuses with W98h when the Claude Code image is not built, building nothing and starting no box", async () => {
    const fake = fakeDocker({ built: false });
    const got = await startClaudeBox(INFO, [], { worker: { form: "key", key: KEY }, folder: folder(), writes: true }, "t4", "s1", fake.run);
    expect(got).toEqual({ refused: NOT_HANDED.imageNotBuilt, gone: true });
    expect(fake.calls.map((c) => c.args.slice(0, 2))).toEqual([["image", "inspect"], ["version", "--format"]]);
  });

  // Step 15 review (answer 40, F): the image's look counts a Docker it cannot reach as "not built", which W98h would
  // wrongly send the user to build; a writer's box gives W72's words with Docker's own for that (startWriterBox).
  it("gives W72's words with Docker's own, not W98h, when Docker stopped or left PATH since the launch", async () => {
    for (const [down, words] of [["stopped", "error during connect: the made-up engine is not running"], ["missing", NO_DOCKER]] as const) {
      const fake = fakeDocker({ down });
      const got = await startClaudeBox(INFO, [], { worker: { form: "key", key: KEY }, folder: folder(), writes: true }, "t4", "s1", fake.run);
      expect(got).toEqual({ refused: containerWhy(words), gone: true });
      expect(fake.calls.map((c) => c.args.slice(0, 2))).toEqual([["image", "inspect"], ["version", "--format"]]);
    }
  });

  it("refuses the plan form with W98i when the login file is not there, starting nothing", async () => {
    const fake = fakeDocker();
    const got = await startClaudeBox(INFO, [], { worker: { form: "plan" }, folder: folder(), writes: false }, "t4", "s1", fake.run, home(false).home);
    expect(got).toEqual({ refused: NOT_HANDED.noLoginFile, gone: true });
    expect(fake.calls.filter((c) => c.args[0] !== "image")).toEqual([]);
  });

  it("reads the sign-in check's answer from its stream, not the cut output", async () => {
    const { box } = await started(INFO, { worker: { form: "plan" }, folder: folder(), writes: false }, fakeDocker({ auth: KEY_AUTH }));
    await expect(checkSignIn(box.signIn(new AbortController().signal), "plan")).resolves.toBe(
      "Claude Code would sign in with api_key, not the Claude plan",
    );
    await box.stop();
  });

  it("gives the run's answer, cost and events from its stream, with a reader's tools, in /work", async () => {
    const fake = fakeDocker();
    const { box, calls } = await started(INFO, { worker: { form: "plan" }, folder: folder(), writes: false }, fake);
    const kinds: string[] = [];
    const end = await box.run({ run: { task: "-- read the project", model: "made-up-model" }, onEvent: (e) => kinds.push(e.kind) });
    expect(end).toEqual({ kind: "answer", answer: "the answer", cost: 0.25, started: true, allowance: {} });
    expect(kinds).toEqual(["start", "message", "result"]);
    const program = programOf(calls.find((c) => programOf(c.args)?.[1] === "-p")!.args)!;
    expect(program.slice(program.indexOf("--tools"), program.indexOf("--tools") + 2)).toEqual(["--tools", "Read,Glob,Grep"]);
    expect(program).toEqual(expect.arrayContaining(["--model", "made-up-model"]));
    expect(program.slice(-2)).toEqual(["--", "-- read the project"]);
    await box.stop();
  });

  it("gives a writer's run Bash among its tools", async () => {
    const tools = ["Read", "Glob", "Grep", "Write", "Edit", "Bash"];
    const fake = fakeDocker({
      claude: async (opts) => {
        for (const piece of [init(tools), result]) opts.stdout?.(piece);
        return { code: 0, out: CUT, err: "" };
      },
    });
    const { box, calls } = await started(INFO, { worker: { form: "plan" }, folder: folder(), writes: true }, fake);
    expect(await box.run({ run: { task: "change it", cap: 1 } })).toMatchObject({ kind: "answer", answer: "the answer" });
    const program = programOf(calls.find((c) => programOf(c.args)?.[1] === "-p")!.args)!;
    expect(program[program.indexOf("--tools") + 1]).toBe(tools.join(","));
    await box.stop();
  });

  it("kills the run's group in the box when it starts with a tool it was not given, failing with W100a", async () => {
    const fake = fakeDocker({
      claude: (opts) => {
        opts.stdout?.(init(["Read", "Glob", "Grep", "Bash"]));
        opts.stdout?.(said);
        return untilStopped(opts);
      },
    });
    const { box, calls } = await started(INFO, { worker: { form: "plan" }, folder: folder(), writes: false }, fake);
    const kinds: string[] = [];
    const end = await box.run({ run: { task: "read" }, onEvent: (e) => kinds.push(e.kind) });
    expect(end).toEqual({ kind: "failed", why: toolsNotGiven(["Bash"]), cost: "not reported", started: true, allowance: {} });
    expect(kinds).toEqual([]);
    const call = calls.find((c) => programOf(c.args)?.[1] === "-p")!.args;
    const group = /> (\/tmp\/tachikoma-[0-9a-f-]+);/.exec(call[call.indexOf("-c") + 1]!)![1]!;
    expect(calls.map((c) => c.args)).toContainEqual(["exec", "c0x", "bash", "-c", killLine(group)]);
    await box.stop();
  });

  it("never takes a result that came before the start-up event as an answer, failing with W100c", async () => {
    const fake = fakeDocker({
      claude: (opts) => {
        opts.stdout?.(result);
        return untilStopped(opts);
      },
    });
    const { box } = await started(INFO, { worker: { form: "plan" }, folder: folder(), writes: false }, fake);
    expect(await box.run({ run: { task: "read" } })).toEqual({ kind: "failed", why: NO_TOOLS_REPORTED, cost: "not reported", started: true, allowance: {} });
    await box.stop();
  });

  it("ends stopped on the caller's stop, the group killed in the box, and starts nothing once stopped", async () => {
    const stop = new AbortController();
    const fake = fakeDocker({
      claude: (opts) => {
        opts.stdout?.(init(["Read", "Glob", "Grep"]));
        queueMicrotask(() => stop.abort());
        return untilStopped(opts);
      },
    });
    const { box, calls } = await started(INFO, { worker: { form: "plan" }, folder: folder(), writes: false }, fake);
    expect(await box.run({ run: { task: "read" }, signal: stop.signal })).toMatchObject({ kind: "stopped", started: true });
    expect(calls.filter((c) => c.args[0] === "exec" && c.args[2] === "bash" && c.args[4]!.startsWith("touch "))).toHaveLength(1);
    const before = calls.length;
    expect(await box.run({ run: { task: "read" }, signal: stop.signal })).toMatchObject({ kind: "stopped", started: false });
    expect(await box.signIn(stop.signal)(["auth", "status", "--json"])).toEqual({ code: "", stdout: "" });
    expect(calls).toHaveLength(before);
    await box.stop();
  });

  it("fails with W100e and the last lines of its error stream when it ends without an answer", async () => {
    const fake = fakeDocker({
      claude: async (opts) => {
        opts.stdout?.(init(["Read", "Glob", "Grep"]));
        opts.stderr?.("first line\nsecond ");
        opts.stderr?.("line\n");
        return { code: 3, out: CUT, err: "cut" };
      },
    });
    const { box } = await started(INFO, { worker: { form: "plan" }, folder: folder(), writes: false }, fake);
    expect(await box.run({ run: { task: "read" } })).toEqual({
      kind: "failed",
      why: noAnswer(3, ["first line", "second line"]),
      cost: "not reported",
      started: true,
      allowance: {},
    });
    await box.stop();
    expect(atExit.boxes.has("c0x")).toBe(false);
  });
});
