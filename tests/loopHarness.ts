// What the tests of loops need to run the real command (release 13a plan, step 16, R8), modelled on tests/cli.test.ts's
// own: a build of their own, a pretend home and data folder, a stand-in model server whose every reply the test gives,
// and the stand-in Docker (tests/standin/docker.mjs), driven by files. A process the command starts, a round of
// `tachi loop` included, is started with its Node options and environment, so it gets the same stand-ins and the same
// empty PATH: none finds a docker program, the user's settings, keys or data, and all of them write inside one folder.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, onTestFinished, vi } from "vitest";
import { killTree } from "../src/exec/local.js";
import { alive } from "../src/sandbox/executor.js";
import { marked, removeTree, RETRY_LIMIT_MS, RETRY_PAUSE_MS, tempDir, USERS, warnUnmarked } from "./helpers.js";

// As tests/cli.test.ts waits for what a whole started run does, and the limit of its build. The longest wait took about
// 6 s here, and GitHub's machines have been 3.4 times slower.
export const WAIT = { timeout: 30_000, interval: 20 };
const BUILD_LIMIT_MS = 30_000;

const BUILD = path.resolve(`dist-test-loops-${process.pid}-${Date.now()}`);
const BUILD_URL = `${pathToFileURL(BUILD).href}/`;
let made = false;
beforeAll(() => {
  mkdirSync(BUILD); // fails when it is there, so the folder removed below is always this run's own
  made = true;
  const tsc = path.resolve("node_modules/typescript/bin/tsc");
  const r = spawnSync(process.execPath, [tsc, "-p", "tsconfig.build.json", "--outDir", BUILD], { encoding: "utf8", timeout: BUILD_LIMIT_MS });
  if (r.status !== 0) throw new Error(`The build into ${BUILD} failed${r.error ? ` (${r.error.message})` : ""}:\n${r.stdout}${r.stderr}`);
}, BUILD_LIMIT_MS);
afterAll(async () => {
  if (made) await removeTree(BUILD);
});

// The flags a run is given unless its test is about them: the stand-in model, and memory off, as its stand-in
// (tests/standin/memory.mjs) refuses a launch with memory.
export const LEAD = ["--lead", "openai:lead", "--no-memory"];

// One reply of the stand-in model: words, tool calls, the cost OpenRouter reports, or a refusal with this status.
export interface Reply { text?: string; tools?: { name: string; args: unknown }[]; cost?: number; status?: number }
export interface Request { tools?: { function: { name: string } }[]; messages: { role: string; content?: unknown }[] }
export interface Run { child: ChildProcess; stdout(): string; stderr(): string; closed: Promise<number | null> }
// A round, started with a channel, the test in the place of its loop's process: `exited` at its "exit", what it sent over the
// channel, and letting go of the channel, as the end of the loop's process does.
export interface RoundRun extends Run { exited: Promise<number | null>; messages: unknown[]; letGo(): void }

// A test's own project, home, data folder, model and Docker. `reply` is asked for each request's answer, told the
// request's number from 1 and what it holds; an answer given as a promise is held until it settles.
export async function harness(reply: (n: number, request: Request) => Reply | Promise<Reply> = () => ({ text: "done" })) {
  const top = realpathSync.native(tempDir("tachi-loops-"));
  const at = (...names: string[]) => path.join(top, ...names);
  const [proj, home, data, temp, empty, box] = ["proj", "home", "data", "temp", "empty", "box"].map((name) => at(name)) as [string, string, string, string, string, string];
  for (const dir of [proj, home, temp, empty, box]) mkdirSync(dir);
  writeFileSync(path.join(proj, "notes.txt"), "made-up notes\n");
  for (const name of ["system.gitconfig", "global.gitconfig"]) writeFileSync(at(name), "");
  const pids = at("pids");
  writeFileSync(pids, "");

  const sent: Request[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (d: string) => (body += d));
    req.on("end", async () => {
      const request = JSON.parse(body) as Request;
      const n = sent.push(request);
      const json = (code: number, o: unknown) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(o));
      try {
        const { text, tools, cost, status } = await reply(n, request);
        if (status !== undefined) return json(status, { error: { message: "the stand-in refused", type: "invalid_request_error" } });
        const calls = tools?.map((t, i) => ({ id: `call-${n}-${i}`, type: "function", function: { name: t.name, arguments: JSON.stringify(t.args) } }));
        const message = { role: "assistant", content: text ?? null, ...(calls && { tool_calls: calls }) };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, ...(cost !== undefined && { cost }) };
        json(200, { id: "r", object: "chat.completion", created: 0, model: "lead", choices: [{ index: 0, finish_reason: calls ? "tool_calls" : "stop", message }], usage });
      } catch (err) {
        json(400, { error: { message: `the test's reply failed: ${String(err)}`, type: "invalid_request_error" } });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    server.close();
    server.closeAllConnections();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;

  const env: Record<string, string | undefined> = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !USERS.test(name) && name.toLowerCase() !== "path")),
    PATH: empty, Path: empty, TEMP: temp, TMP: temp, TMPDIR: temp,
    HOME: home, USERPROFILE: home, HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2), CODEX_HOME: "",
    XDG_CONFIG_HOME: path.join(home, ".config"), APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"),
    GIT_CONFIG_SYSTEM: at("system.gitconfig"), GIT_CONFIG_GLOBAL: at("global.gitconfig"),
    TACHI_DATA_DIR: data, TACHI_INSTRUCTIONS_TOP: top, TACHI_LEAD: "", ANTHROPIC_API_KEY: "",
    OPENAI_API_KEY: "x", OPENAI_BASE_URL: url, OPENROUTER_API_KEY: "x", TACHI_TEST_MODEL: url,
    TACHI_TEST_BUILD: BUILD_URL, TACHI_TEST_STANDIN_LOG: at("docker.jsonl"), TACHI_TEST_STANDIN_BOX: box,
    TACHI_TEST_PIDS: pids, TACHI_TEST_CTRL_C: at("ctrl-c"),
  };

  // Runs `tachi` with these words. `o.env`: more variables; `o.imports`: more modules loaded before the program.
  const children: ChildProcess[] = [];
  interface How { env?: Record<string, string>; imports?: string[] }
  const tachi = (args: string[], o: How & { channel?: boolean } = {}): Run => {
    const standins = ["register.mjs", "hold.mjs"].map((name) => pathToFileURL(path.resolve("tests/standin", name)).href);
    const imports = [...(o.imports ?? []), ...standins].flatMap((module) => ["--import", module]);
    const child = spawn(process.execPath, [...imports, path.join(BUILD, "cli.js"), ...args], { cwd: proj, env: { ...env, ...o.env }, stdio: ["ignore", "pipe", "pipe", ...(o.channel ? ["ipc" as const] : [])], windowsHide: true });
    children.push(child);
    let [stdout, stderr] = ["", ""];
    child.stdout!.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr!.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    const closed = new Promise<number | null>((resolve, reject) => child.on("error", reject).on("close", resolve));
    return { child, stdout: () => stdout, stderr: () => stderr, closed };
  };
  // `tachi loop resume` with these words after it, switched on for this child alone (part 2b, choice 13), until piece 27 is built.
  const resume = (args: string[], o: How = {}): Run =>
    tachi(["loop", "resume", ...args], { ...o, env: { ...o.env, TACHI_LOOP_RESUME_UNFINISHED: "tests" } });
  // The same with a channel, as the round whose record is in this folder.
  const round = (folder: string, args: string[], o: How = {}): RoundRun => {
    const run = tachi(args, { ...o, env: { ...o.env, TACHI_LOOP_ROUND: folder }, channel: true });
    const messages: unknown[] = [];
    run.child.on("message", (m) => messages.push(m));
    const exited = new Promise<number | null>((resolve) => run.child.on("exit", resolve));
    // Once its output has ended too; Node gives no "close" when this end let go of the channel first.
    const output = [run.child.stdout!, run.child.stderr!].map((s) => new Promise((resolve) => s.on("end", resolve)));
    const closed = Promise.all(output).then(() => exited);
    return { ...run, closed, exited, messages, letGo: () => run.child.connected && run.child.disconnect() };
  };
  // However the test went, every process it caused is ended before its folder is removed: each command still running with
  // its tree, then whatever wrote its id down (hold.mjs), which a killed loop's round outlives. An id that is now another
  // program's is left alone. One still starting has no id there yet: it ends by itself, as the file goes with the folder.
  onTestFinished(async () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) killTree(child);
    const running = () => (existsSync(pids) ? readFileSync(pids, "utf8").split("\n").filter(Boolean).map(Number).filter(alive) : []);
    const limit = Date.now() + RETRY_LIMIT_MS;
    let left = running();
    while (left.length && Date.now() < limit) {
      const { ours, others } = marked(left, [BUILD]);
      for (const pid of ours) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // It ended by itself meanwhile.
        }
      }
      if (!ours.length) return warnUnmarked(others);
      await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
      left = running();
    }
  });

  return {
    top, proj, home, data, sent, pids, env, tachi, resume, round,
    // A file that drives the stand-in Docker (tests/standin/docker.mjs, "Driven by files"): a switch, a scripted check's
    // answers, or what lets a held call go. Renamed into place, as a call may look between a file's making and its text.
    box: (name: string, text = "") => {
      writeFileSync(at("box.new"), text);
      renameSync(at("box.new"), path.join(box, name));
    },
    // The stand-in Docker's log: each call's arguments, and what it held.
    calls: () => (existsSync(at("docker.jsonl")) ? readFileSync(at("docker.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) : []),
    ctrlC: () => writeFileSync(at("ctrl-c"), ""),
    // Waits until `check` stops throwing, up to WAIT's limit.
    until: <T>(check: () => T) => vi.waitFor(check, WAIT),
  };
}
