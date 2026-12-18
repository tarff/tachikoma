import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, type TestContext, vi } from "vitest";
import { sandboxReady, sandboxStart, type Started } from "../../src/clilib.js";
import { PermissionGate } from "../../src/core/permissions.js";
import { systemPrompt } from "../../src/core/prompt.js";
import { Session } from "../../src/core/session.js";
import { localDate } from "../../src/core/setup.js";
import { Tasks } from "../../src/core/tasks.js";
import { onPath } from "../../src/exec/env.js";
import type { McpBox } from "../../src/mcp/box.js";
import type { ServerConfig } from "../../src/mcp/config.js";
import { Server } from "../../src/mcp/server.js";
import { gitSettings } from "../../src/safety/gitconfig.js";
import { type ReviewIo, reviewCommand } from "../../src/sandbox/copies.js";
import { docker, dockerState } from "../../src/sandbox/docker.js";
import { boxLimits, dockerRoom } from "../../src/sandbox/executor.js";
import { imageFor } from "../../src/sandbox/image.js";
import { shellTools } from "../../src/tools/commands.js";
import { TOOLS } from "../../src/tools/index.js";
import { Bus, callTool, FakeProvider, reply, tempDir } from "../helpers.js";
import { fakeServer } from "../mcp/fake.js";
import { cleanUp } from "./cleanUp.js";

const TEST_LABEL = { "tachikoma.test": "1" }; // the plan's rule for every container a test starts

// The variables a test sets itself, so the user's own never reach git: as in tests/sandbox/session.test.ts.
const OWN = /^(path|home|homedrive|homepath|userprofile|xdg_config_home|git_.*)$/i;

// A test's own folder: a home, empty system and user git settings files, a data folder, where the copy is made, and a
// project holding one made-up file. At the end the box is removed, then the folder, the copy with it.
function world() {
  const dir = realpathSync.native(tempDir("tachi-copy-"));
  const home = path.join(dir, "home");
  const root = path.join(dir, "project");
  mkdirSync(home);
  mkdirSync(root);
  writeFileSync(path.join(root, "notes.txt"), "made-up notes\n");
  const system = path.join(dir, "system.cfg");
  const global = path.join(dir, "global.cfg");
  writeFileSync(system, "");
  writeFileSync(global, "");
  const drive = path.parse(home).root.replace(/[\\/]$/, ""); // "C:" on Windows, "" elsewhere
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !OWN.test(name))),
    PATH: process.env.PATH,
    HOME: home,
    HOMEDRIVE: drive,
    HOMEPATH: home.slice(drive.length),
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    GIT_CONFIG_SYSTEM: system,
    GIT_CONFIG_GLOBAL: global,
  };
  const data = path.join(dir, "data");
  vi.stubEnv("TACHI_DATA_DIR", data);
  return { dir, root, env, data };
}

// Copy mode's launch as cli.tsx runs it (clilib.ts), on real Docker with the sandbox's own image (choice 73: never
// pulled, labelled, removed), or a skip with the reason on any Docker the box cannot use. Copy mode is not refused on a
// folder that ignores letter case (choice 104 is live link's), so nothing is injected here.
async function launch(ctx: TestContext, w: ReturnType<typeof world>, session: string): Promise<Started> {
  const state = await dockerState();
  if (state === "missing") ctx.skip("no docker program on PATH");
  if (state === "stopped") ctx.skip("Docker is not running");
  if (state !== "ready") ctx.skip(state === "denied" ? "this user is not allowed to use Docker" : "Docker is set to Windows containers");
  const info = await imageFor(w.root);
  if (!info.built) ctx.skip(`the sandbox's image (${info.tag}) is not built`);
  const limits = boxLimits(undefined, await dockerRoom());
  if (!("limits" in limits)) ctx.skip(limits.problem);
  const said: string[] = [];
  const io = {
    out: (line: string) => said.push(line),
    err: (line: string) => said.push(line),
    signal: new AbortController().signal,
    gitSettings: (root: string) => gitSettings(root, w.env),
  };
  const ready = await sandboxReady(w.root, io, { session });
  if ("exit" in ready) throw new Error(said.join("\n"));
  const opts = { network: "off", limits: undefined, session, labels: TEST_LABEL, data: w.data } as const;
  const started = await cleanUp(session).launch(
    (run) => sandboxStart(w.root, ready, opts, { ...io, run }),
    async (started) => void ("box" in started && (await started.box.stop())),
  );
  if ("exit" in started) throw new Error(said.join("\n"));
  return started;
}

afterEach(() => vi.unstubAllEnvs());

// No time limit, as in session.test.ts (choice 81).
describe("a session in the box with copy mode, in real Docker", { timeout: 0 }, () => {
  // -p in never, as cli.tsx makes it: the gate headless, nothing asked. The model's write lands in the copy only, and
  // with no review the copy is kept, for `tachi review` (choice 29).
  it("writes the model's file in the copy, never in the folder, and keeps the copy", async (ctx) => {
    const w = world();
    const session = `test-${randomUUID()}`;
    const started = await launch(ctx, w, session);
    const bus = new Bus();
    const gate = new PermissionGate("never", async () => false, "Not allowed in -p mode, where nobody can approve it", { ...started.gate, headless: true });
    gate.protection = started.protection;
    const lead = new FakeProvider("lead", [callTool("c1", "shell", { command: "echo hi > a.txt" }), reply("done")]);
    const { root, executor, workspace } = started;
    const on = { root, executor, workspace, gate };
    // The box's shell tool, made as cli.tsx makes it over a task list (background commands plan, Task 5).
    const tasks = new Tasks({ bus, max: 8, worker: () => lead, system: started.subagentSystem, tools: [], ctx: on });
    const tools = [...TOOLS, ...shellTools(tasks, { shell: "bash", headless: true })];
    // The lead's prompt as cli.tsx builds it in copy mode's box (system prompt plan, Task 2).
    const setup = { sandbox: "copy", network: "off", git: "copy" } as const;
    const system = systemPrompt({ root, date: localDate(), setup, lead: lead.id });
    await new Session({ lead, tools, system, ctx: on, bus }).send("make a.txt", AbortSignal.timeout(600_000));
    const folder = path.join(w.data, "copies", session);
    expect(readFileSync(path.join(folder, "work", "a.txt"), "utf8")).toBe("hi\n");
    expect(readdirSync(w.root)).toEqual(["notes.txt"]);
    expect(readFileSync(path.join(w.root, "notes.txt"), "utf8")).toBe("made-up notes\n");
    // The box made /work one commit by Tachikoma (choice 24), and the model's file is a change against it.
    const log = await started.box.exec("git log --format='%an <%ae>' && git status --porcelain", "/work");
    expect(log.stdout).toBe("Tachikoma <tachikoma@localhost>\n?? a.txt\n");
    await started.box.stop();
    expect(existsSync(path.join(folder, "manifest.pending.json"))).toBe(true); // not kept: cli.tsx keeps it (dropOnExit)
    expect(readFileSync(path.join(folder, "base", "notes.txt"), "utf8")).toBe("made-up notes\n");
  });

  // 8c-2a plan, Task 5: a box server's call writes in the copy, never in the folder. The fake goes to the box's /tmp
  // over docker exec's input, so the copy holds only what the call made. The server is stopped before the box is
  // removed, then the folder.
  it("makes a box server's file in the copy, never in the folder", async (ctx) => {
    const w = world();
    const session = `test-${randomUUID()}`;
    const started = await launch(ctx, w, session);
    const id = started.box.id;
    const put = await docker(["exec", "-i", id, "bash", "-c", "cat > /tmp/fake.cjs"], {
      input: readFileSync(await fakeServer(w.dir)),
    });
    expect(put !== "missing" && put.code).toBe(0);
    const box: McpBox = { id, kind: "copy", state: started.box.state, run: docker };
    const config: ServerConfig = {
      name: "fake", safe: "fake", where: "user", trusted: null, trustedTools: [], alwaysLoad: false, written: "",
      entry: { kind: "stdio", command: "node", args: ["/tmp/fake.cjs"], env: {} },
      asWritten: { command: "node", args: ["/tmp/fake.cjs"] },
    };
    const server = new Server(config, { root: w.root, env: w.env, onChange: () => {}, box });
    onTestFinished(() => server.stop());
    await server.start();
    expect(server.state.is).toBe("ready");
    await server.callTool("write", { path: "made.txt" }, {});
    expect(existsSync(path.join(w.data, "copies", session, "work", "made.txt"))).toBe(true);
    expect((await started.box.exec("git status --porcelain", "/work")).stdout).toBe("?? made.txt\n");
    expect(readdirSync(w.root)).toEqual(["notes.txt"]);
  });
});

// The user's choice (Task 21's review): the box's repository takes the host's branch, given to git as
// --initial-branch, which git has had since 2.28 (its 2.28.0 release notes); the image's own git is read here.
describe("the box's branch in copy mode, in real Docker", { timeout: 0 }, () => {
  it("takes the host's branch, on an image whose git has --initial-branch", async (ctx) => {
    const w = world();
    const exe = onPath("git", w.env);
    if (!exe) ctx.skip("no git on PATH");
    for (const args of [["init", "-q"], ["symbolic-ref", "HEAD", "refs/heads/feature/made-up"]]) {
      execFileSync(exe!, args, { cwd: w.root, env: w.env, windowsHide: true });
    }
    const started = await launch(ctx, w, `test-${randomUUID()}`);
    const got = await started.box.exec("git --version && git branch --show-current", "/work");
    const [version, branch] = got.stdout.trim().split("\n");
    const [major, minor] = /(\d+)\.(\d+)/.exec(version!)!.slice(1).map(Number) as [number, number];
    expect(major > 2 || (major === 2 && minor >= 28), version).toBe(true);
    expect(branch).toBe("feature/made-up");
  });
});

// Task 21: no review while the copy's box runs. The box is the sandbox's own image, labelled as a session's box is and as
// a test's (choice 73: never pulled, removed at the end), with no network; the session's process is a stand-in, a
// sleeping node the test starts and kills by its own pid. The copy is made by hand, as the snapshot leaves one, so no
// folder is made private.
describe("tachi review and the copy's box, in real Docker", { timeout: 0 }, () => {
  async function busyCopy(ctx: TestContext) {
    const w = world();
    const state = await dockerState();
    if (state !== "ready") ctx.skip(`Docker cannot run the box here (${state})`);
    const info = await imageFor(w.root);
    if (!info.built) ctx.skip(`the sandbox's image (${info.tag}) is not built`);
    const session = `test-${randomUUID()}`;
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: "ignore" });
    onTestFinished(() => void child.kill());
    const folder = path.join(w.data, "copies", session);
    for (const sub of ["base", "work"]) mkdirSync(path.join(folder, sub), { recursive: true });
    const manifest = { session, pid: child.pid, root: w.root, at: new Date().toISOString(), entries: {}, leftOut: [] };
    writeFileSync(path.join(folder, "manifest.json"), JSON.stringify(manifest));
    const labels = [...Object.entries(TEST_LABEL), ["tachikoma.session", session]].flatMap(([k, v]) => ["--label", `${k}=${v}`]);
    // Removed when the test ends by its session label (cleanUp.ts), as the box is.
    const got = await cleanUp(session).launch((run) =>
      run(["run", "-d", "--pull", "never", "--network", "none", ...labels, info.tag, "sleep", "infinity"]),
    );
    if (got === "missing" || got.code !== 0) throw new Error(got === "missing" ? "no docker" : got.err);
    const listed = async () => {
      const ps = await docker(["ps", "-a", "-q", "--filter", `label=tachikoma.session=${session}`]);
      return ps === "missing" ? "" : ps.out.trim();
    };
    const said: string[] = [];
    const opened: string[] = [];
    const io: ReviewIo = {
      out: (line) => said.push(line),
      err: (line) => said.push(line),
      data: w.data,
      gitSettings: (root) => gitSettings(root, w.env),
      ask: async () => true,
      open: async (copy) => (opened.push(copy.session), { how: "later", outcomes: [], removed: false, lines: [] }),
    };
    return { session, child, folder, listed, said, opened, io };
  }

  it("refuses while the box runs and its session is alive, listing and applying nothing", async (ctx) => {
    const c = await busyCopy(ctx);
    expect(await reviewCommand([c.session], c.io)).toBe(1);
    expect(c.said).toEqual([`The copy ${c.session} is still in use by a running Tachikoma session; review it after that session ends.`]);
    expect(c.opened).toEqual([]);
    expect(await c.listed()).not.toBe("");
    expect(await reviewCommand([c.session, "--discard"], c.io)).toBe(1);
    expect(existsSync(path.join(c.folder, "manifest.json"))).toBe(true);
  });

  it("removes the box once its session's process is gone, then opens the copy", async (ctx) => {
    const c = await busyCopy(ctx);
    c.child.kill();
    await new Promise((resolve) => c.child.once("exit", resolve));
    // What tachi review said, shown on a failure, so it tells which refusal came (final review, answer 92).
    expect(await reviewCommand([c.session], c.io), c.said.join("\n")).toBe(0);
    expect(c.opened).toEqual([c.session]);
    expect(await c.listed()).toBe("");
  });
});
