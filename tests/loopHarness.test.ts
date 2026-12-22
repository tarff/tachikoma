// The helpers the tests of loops stand on (tests/loopHarness.ts, tests/standin/hold.mjs and docker.mjs's modes driven by
// files), shown with ordinary -p runs, before any loop exists (release 13a plan, step 16).
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Budget } from "../src/core/budget.js";
import { Ledger } from "../src/core/loopLedger.js";
import { runCheck } from "../src/core/untilLoop.js";
import type { DockerRun } from "../src/sandbox/docker.js";
import { alive, DockerExecutor } from "../src/sandbox/executor.js";
import { harness, LEAD, type Reply } from "./loopHarness.js";

const HI = [...LEAD, "--sandbox", "copy", "-p", "hi"];
const CTRL_C = 128 + constants.signals.SIGINT;
type Harness = Awaited<ReturnType<typeof harness>>;
const verbs = (h: Harness) => h.calls().map((c) => c[0]);
const copies = (h: Harness) => (existsSync(path.join(h.data, "copies")) ? readdirSync(path.join(h.data, "copies")).filter((n) => !n.endsWith(".lock")) : []);
const until = (h: Harness, line: string[]) => h.until(() => expect(h.calls()).toContainEqual(line));
// Another whole launch, start to end: time in which a run that is not really held goes on.
const meanwhile = async (h: Harness) => expect(await h.tachi(["--help"]).closed).toBe(0);
// A promise a test lets go.
const gate = <T = void>() => {
  let open!: (value: T) => void;
  const opened = new Promise<T>((resolve) => (open = resolve));
  return { open, opened };
};

describe("the loop tests' harness", { timeout: 60_000 }, () => {
  afterEach(() => vi.unstubAllEnvs());
  it("an ordinary copy run answers, its Docker calls in the stand-in's log, its unchanged copy removed", async () => {
    const h = await harness();
    const r = h.tachi(HI);
    expect([await r.closed, r.stdout(), h.sent.length, copies(h)]).toEqual([0, "done\n", 1, []]);
    expect(r.stderr()).toContain("Nothing changed in the copy, so it was removed.");
    const calls = verbs(h);
    expect(calls.filter((v) => v === "run" || v === "rm")).toEqual(["run", "rm"]);
    expect(h.calls().find((c) => c[0] === "run")).not.toContain("--name");
  });

  it("a process of it finds no docker, git or bash on its PATH, no folder outside the test's own, and nothing of the user's settings or keys", async () => {
    vi.stubEnv("TACHI_WORKER", "openai:made-up");
    vi.stubEnv("OPENROUTER_API_KEY", "made-up");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "made-up");
    const h = await harness();
    const seen = path.join(h.top, "seen.json");
    // Asked inside the real process, with the program's own finder; names of variables are written, never their values.
    const look = `import { writeFileSync } from "node:fs"; import os from "node:os";
      const { onPath } = await import(process.env.TACHI_TEST_BUILD + "exec/env.js");
      const at = [os.homedir(), os.tmpdir(), process.env.APPDATA, process.env.LOCALAPPDATA, process.env.TACHI_DATA_DIR, process.cwd()];
      writeFileSync(${JSON.stringify(seen)}, JSON.stringify({
        programs: ["docker", "git", "bash"].filter((name) => onPath(name) !== undefined),
        outside: at.filter((p) => !p.startsWith(${JSON.stringify(h.top)})).length,
        set: Object.keys(process.env).filter((n) => /^(tachi|anthropic|openai|openrouter|moonshot)_/i.test(n) && !/^tachi_test_/i.test(n) && process.env[n]).sort(),
        path: Object.keys(process.env).filter((n) => /^path$/i.test(n)).map((n) => process.env[n] === ${JSON.stringify(path.join(h.top, "empty"))}),
        real: ["made-up", "openai:made-up"].some((v) => Object.values(process.env).includes(v)),
      }));`;
    const r = h.tachi(HI, { imports: [`data:text/javascript,${encodeURIComponent(look)}`] });
    expect(await r.closed).toBe(0);
    expect(JSON.parse(readFileSync(seen, "utf8"))).toEqual({
      programs: [], outside: 0, path: process.platform === "win32" ? [true] : [true, true], real: false,
      set: ["OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENROUTER_API_KEY", "TACHI_DATA_DIR", "TACHI_INSTRUCTIONS_TOP"],
    });
  });

  it("a request to OpenRouter reaches the stand-in with the cost it gives, and one to another real service fails", async () => {
    const h = await harness((n) => (n === 1 ? { cost: 2, tools: [{ name: "list_files", args: { path: "." } }] } : { text: "never" }));
    const r = h.tachi(["--lead", "openrouter:lead", "--no-memory", "--sandbox", "off", "--max-cost", "1", "-p", "hi"]);
    // The first reply cost more than the limit, so no second request is sent.
    expect([await r.closed, h.sent.length]).toEqual([3, 1]);
    expect(r.stderr()).toContain("The cost limit ran out: $2.00 of $1.00."); // a cost not reported would stop it too
    const other = h.tachi(["--lead", "kimi:lead", "--no-memory", "--sandbox", "off", "-p", "hi"], { env: { MOONSHOT_API_KEY: "x" } });
    expect(await other.closed).toBe(1);
    expect([other.stderr(), h.sent.length]).toEqual([expect.stringContaining("(tests/standin/hold.mjs: a test may not reach api.moonshot.ai)"), 1]);
  });

  it("a scripted check answers 1, then 0, then waits for its file, each with its output, and is not counted for other commands", async () => {
    const shell = (command: string): Reply => ({ tools: [{ name: "shell", args: { command } }] });
    const replies = [shell("CHECK it"), shell("echo other"), shell("CHECK it"), shell("CHECK it"), { text: "done" }];
    const h = await harness((n) => replies[n - 1]!);
    h.box("check.json", JSON.stringify({ marker: "CHECK", answers: [{ code: 1, out: "one failed\n" }, { code: 0, out: "all passed\n" }, { code: 3, err: "held\n", wait: "go" }] }));
    const r = h.tachi([...LEAD, "--sandbox", "copy", "--mode", "never", "-p", "hi"]);
    await until(h, ["check held", "go"]);
    await meanwhile(h);
    const results = () => h.sent.at(-1)!.messages.filter((m) => m.role === "tool").map((m) => String(m.content));
    expect(h.sent).toHaveLength(4);
    expect(results()).toEqual([expect.stringContaining("one failed"), expect.not.stringContaining("passed"), expect.stringContaining("all passed")]);
    expect(results()[0]).toMatch(/\b1\b/);
    h.box("go");
    expect([await r.closed, r.stdout(), h.sent.length]).toEqual([0, "done\n", 5]);
    expect(results()[3]).toMatch(/\b3\b[^]*held|held[^]*\b3\b/);
  });

  it("a held stop holds the run's exit until its file is made", async () => {
    const h = await harness();
    h.box("hold-stop");
    const r = h.tachi(HI);
    await until(h, ["stop begun"]);
    await meanwhile(h);
    expect([r.stdout(), r.child.exitCode, copies(h).length]).toEqual(["done\n", null, 1]);
    h.box("stop");
    expect([await r.closed, copies(h)]).toEqual([0, []]);
  });

  it("a held start logs that it began, the model asked nothing until its file is made; then it starts, or fails as the file says", async () => {
    for (const [says, code, answered] of [["", 0, 1], ["fail", 1, 0]] as const) {
      const h = await harness();
      h.box("hold-start");
      const r = h.tachi(HI);
      await until(h, ["start begun"]);
      await meanwhile(h);
      expect([h.sent.length, r.child.exitCode, copies(h).length]).toEqual([0, null, 1]);
      h.box("start", says);
      expect([await r.closed, h.sent.length, copies(h)], says).toEqual([code, answered, []]);
      if (says === "fail") expect(r.stderr()).toContain("The sandbox could not start: docker: Error response from daemon: made-up failure.");
    }
  });

  it("a removal that fails and an inspect that fails are answered so, and the exit finds no docker program to try with", async () => {
    const h = await harness();
    h.box("rm-fails");
    h.box("inspect-fails");
    const r = h.tachi(HI);
    expect(await r.closed).toBe(0);
    const end = verbs(h).slice(verbs(h).indexOf("rm"));
    expect(end.slice(0, 3)).toEqual(["rm", "inspect", "ps"]); // an ordinary run's end asks Docker's list, as before
  });

  it("a file that drives the stand-in is put in place whole, never written there", async () => {
    const h = await harness();
    const file = path.join(h.env.TACHI_TEST_STANDIN_BOX!, "start");
    h.box("start");
    const first = statSync(file, { bigint: true }).ino;
    h.box("start", "fail");
    expect([statSync(file, { bigint: true }).ino === first, readFileSync(file, "utf8")]).toEqual([false, "fail"]);
  });

  // The stand-in itself, in this process, for what no ordinary run asks of it: loaded anew, as it reads its
  // folder's name once.
  const standin = async (h: Harness) => {
    for (const [name, value] of Object.entries(h.env)) if (name.startsWith("TACHI_TEST_")) vi.stubEnv(name, value);
    vi.resetModules();
    return ((await import("./standin/docker.mjs" as string)) as { docker: DockerRun }).docker;
  };

  // A loop's check reads the log the pieces fill, not the answer at the end, which the shell tool also has.
  it("a scripted check's output arrives as it is printed, so a loop's own check has it", async () => {
    const h = await harness();
    h.box("check.json", JSON.stringify({ marker: "CHECK", answers: [{ code: 1, out: "one failed\n", err: "see above\n" }] }));
    const executor = await DockerExecutor.start({ image: "i", folder: h.proj, network: "off", limits: { memory: 2 ** 30, cpus: 1, pids: 64 }, mounts: [], session: "s1", user: "1000:1000" }, await standin(h));
    const budget = new Budget({ limits: {} });
    const ledger = new Ledger({ add: () => {}, time: () => 0, stop: () => {}, limits: () => ({}) });
    ledger.ready();
    const got = await runCheck({ executor, cwd: "/work", command: "CHECK it", budget, ledger, add: () => {}, signal: new AbortController().signal });
    await executor.stop();
    expect(got).toEqual({ check: { code: 1 }, output: "one failed\nsee above\n" });
  });

  // An ordinary run gives no name.
  it("a name that is taken refuses a start with it, one without it going on, until the file is gone; so do the other answers", async () => {
    const h = await harness();
    const docker = await standin(h);
    h.box("name-taken");
    const named = ["run", "-d", "--name", "tachikoma-loop-l1", "image"];
    const taken = await docker(named);
    expect(taken).toEqual({ code: 125, out: "", err: expect.stringContaining('Conflict. The container name "/tachikoma-loop-l1" is already in use') });
    expect(await docker(["run", "-d", "image"])).toEqual({ code: 0, out: "b0x\n", err: "" });
    expect(await docker(["inspect", "b0x"])).toEqual({ code: 0, out: "true\n", err: "" });
    h.box("inspect-fails");
    h.box("rm-fails");
    const failed = { code: 1, out: "", err: expect.stringMatching(/^docker: Error response from daemon: made-up failure to /) };
    expect([await docker(["inspect", "b0x"]), await docker(["rm", "-f", "b0x"])]).toEqual([failed, failed]);
  });

  it("Ctrl-C while the box's start is held ends the run with 130, the start never let go, the model asked nothing, the copy gone", async () => {
    const h = await harness();
    h.box("hold-start");
    const r = h.tachi(HI);
    await until(h, ["start begun"]);
    expect(copies(h)).toHaveLength(1);
    h.ctrlC();
    expect([await r.closed, h.sent.length, copies(h)]).toEqual([CTRL_C, 0, []]);
  });

  it("Ctrl-C while the model's reply is held ends the run with 130", async () => {
    const reply = gate<Reply>();
    const h = await harness(() => reply.opened);
    const r = h.tachi(HI);
    await h.until(() => expect(h.sent).toHaveLength(1));
    h.ctrlC();
    expect([await r.closed, r.stdout()]).toEqual([CTRL_C, ""]);
    reply.open({ text: "late" });
  });

  it("a round, or a launch with the named word, waits before any of the program runs, and others go on at once", async () => {
    const h = await harness();
    const hold = path.join(h.top, "hold");
    const env = { TACHI_TEST_HOLD: hold, TACHI_TEST_HOLD_WORD: "review" };
    const waiting = () => (existsSync(`${hold}.waiting`) ? readFileSync(`${hold}.waiting`, "utf8").trim().split("\n").map(Number) : []);
    const free = h.tachi(["--help"], { env });
    expect([await free.closed, waiting()]).toEqual([0, []]);
    const held = [h.tachi(["review"], { env }), h.tachi(["--help"], { env: { ...env, TACHI_LOOP_ROUND: "x" } })];
    await h.until(() => expect(waiting().sort()).toEqual(held.map((r) => r.child.pid!).sort()));
    await meanwhile(h);
    expect(held.map((r) => [r.child.exitCode, r.stdout(), r.stderr()])).toEqual([[null, "", ""], [null, "", ""]]);
    writeFileSync(hold, "");
    expect(await Promise.all(held.map((r) => r.closed))).toEqual([0, 0]);
  });

  it("a process held before the program, or by the stand-in Docker, ends by itself once the file of ids is gone", async () => {
    const h = await harness();
    h.box("hold-start");
    const hold = path.join(h.top, "hold");
    const held = [h.tachi(["review"], { env: { TACHI_TEST_HOLD: hold, TACHI_TEST_HOLD_WORD: "review" } }), h.tachi(HI)];
    await until(h, ["start begun"]);
    await h.until(() => expect(existsSync(`${hold}.waiting`)).toBe(true));
    expect(held.map((r) => r.child.exitCode)).toEqual([null, null]);
    rmSync(h.pids);
    await Promise.all(held.map((r) => r.closed));
    expect([h.sent.length, held[0]!.stdout()]).toEqual([0, ""]);
  });

  // Two tests, in this order: what the first leaves running, a held process, is gone once it is over. That process is
  // started by the run's own, with its Node options and environment, as a round will be, and the run is then killed by its
  // own id, as a "killed:" test ends a loop: once the round waits, or at once, before it wrote its id down.
  for (const [when, waits] of [["once it waits", true], ["the moment it was started", false]] as const) {
    const left = { pid: 0, top: "" };
    it(`leaves a round going that the test never started itself, the run that did killed ${when}`, async () => {
      const h = await harness();
      const [hold, started] = [path.join(h.top, "never"), path.join(h.top, "started")];
      const start = `import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs";
        if (!process.env.TACHI_LOOP_ROUND) writeFileSync(${JSON.stringify(started)}, String(spawn(process.execPath, [...process.execArgv, process.argv[1], "--help"],
          { env: { ...process.env, TACHI_LOOP_ROUND: "x" }, stdio: "ignore", detached: true }).pid));`;
      const env = { TACHI_TEST_HOLD: hold, TACHI_TEST_HOLD_WORD: "review" }; // the run itself is held too
      const r = h.tachi(["review"], { imports: [`data:text/javascript,${encodeURIComponent(start)}`], env });
      await h.until(() => expect(existsSync(started) && readFileSync(started, "utf8")).toMatch(/^\d+$/));
      Object.assign(left, { pid: Number(readFileSync(started, "utf8")), top: h.top });
      if (waits) await h.until(() => expect(readFileSync(`${hold}.waiting`, "utf8").split("\n")).toContain(String(left.pid)));
      r.child.kill("SIGKILL");
      await r.closed;
      if (waits) await meanwhile(h);
      expect(alive(left.pid)).toBe(true);
    });
    it(`and the end of that test ended it and removed the test's folder (${when})`, () => {
      expect([alive(left.pid), existsSync(left.top)]).toEqual([false, false]);
    });
  }
});
