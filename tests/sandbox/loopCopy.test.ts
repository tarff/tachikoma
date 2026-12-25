import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, type TestContext, vi } from "vitest";
import { type Ready, sandboxReady, sandboxStart, type Started } from "../../src/clilib.js";
import { loopsDir } from "../../src/core/loopLock.js";
import { gitSettings } from "../../src/safety/gitconfig.js";
import { docker, type DockerRun, dockerState } from "../../src/sandbox/docker.js";
import { boxLimits, dockerRoom, SETUP_LIMIT_MS } from "../../src/sandbox/executor.js";
import { imageFor } from "../../src/sandbox/image.js";
import { tempDir } from "../helpers.js";
import { cleanUp } from "./cleanUp.js";

// Release 13a plan, step 37 (R4): a loop's kept copy gets a new box in real Docker, and Docker itself keeps two boxes off
// one copy, by the name they share. Every box is the sandbox's own image, never pulled or built, with no network, and has
// the test's label. A test removes only its own: the program by the loop's name or the box's id, the clean-up by the
// session's label.
const TEST_LABEL = { "tachikoma.test": "1" }; // as in copy.test.ts

// The longest any one Docker command here may take, and a test's whole clean-up: the program's own limit for a launch's
// set-up (executor.ts, with its source).
const LIMIT_MS = SETUP_LIMIT_MS;
const limited = (run: DockerRun): DockerRun => (args, opts = {}) => {
  const limit = AbortSignal.timeout(LIMIT_MS);
  return run(args, { ...opts, signal: opts.signal ? AbortSignal.any([opts.signal, limit]) : limit });
};

// The variables a test sets itself, so the user's own never reach git: as in copy.test.ts.
const OWN = /^(path|home|homedrive|homepath|userprofile|xdg_config_home|git_.*)$/i;

// A test's own folder, as copy.test.ts's: a home, empty system and user git settings files, a data folder, and a project
// holding one made-up file.
function world() {
  const dir = realpathSync.native(tempDir("tachi-loop-copy-"));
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
  return { root, env, data };
}

// A loop's first launch in copy mode, as cli.tsx makes it, its box left running under the loop's name, as a killed loop
// leaves it; or a skip with the reason, before anything is made, on any Docker the box cannot use.
async function loop(ctx: TestContext) {
  const w = world();
  const plain = limited(docker);
  const state = await dockerState(plain);
  if (state === "missing") ctx.skip("no docker program on PATH");
  if (state === "stopped") ctx.skip("Docker is not running");
  if (state !== "ready") ctx.skip(state === "denied" ? "this user is not allowed to use Docker" : "Docker is set to Windows containers");
  const info = await imageFor(w.root, plain);
  if (!info.built) ctx.skip(`the sandbox's image (${info.tag}) is not built`);
  const limits = boxLimits(undefined, await dockerRoom(plain));
  if (!("limits" in limits)) ctx.skip(limits.problem);

  const id = `test-${randomUUID()}`;
  const name = `tachikoma-loop-${id}`;
  const clean = cleanUp(id, { limitMs: LIMIT_MS });
  const own = limited(clean.run);
  // What Docker answered to each removal by the loop's name.
  const removals: Awaited<ReturnType<DockerRun>>[] = [];
  const run: DockerRun = async (args, opts) => {
    // The launch's sweep of dead sessions' boxes and networks (sweepBoxes) finds none, as it would remove what this test
    // did not make. It would leave the box here anyway: this process, which the box's label names, is running.
    if (args.includes("label=tachikoma.session")) return { code: 0, out: "", err: "" };
    const got = await own(args, opts);
    if (args[0] === "rm" && args.at(-1) === name) removals.push(got);
    return got;
  };
  const said: string[] = [];
  const io = {
    out: (line: string) => said.push(line),
    err: (line: string) => said.push(line),
    note: () => {}, // "Copying ...", said while the launch works
    signal: new AbortController().signal,
    gitSettings: (root: string) => gitSettings(root, w.env),
    run,
  };
  const ready = async (copy: { session: string } | { loop: string; loops: string }): Promise<Ready> => {
    const got = await sandboxReady(w.root, io, copy);
    if ("exit" in got) throw new Error(said.join("\n"));
    return got;
  };
  const start = (r: Ready) =>
    clean.launch(
      () => sandboxStart(w.root, r, { network: "off", limits: undefined, session: id, labels: TEST_LABEL, data: w.data, name }, io),
      async (got) => void ("box" in got && (await got.box.stop())),
    );
  const started = async (r: Ready): Promise<Started> => {
    const got = await start(r);
    if ("exit" in got) throw new Error(said.join("\n"));
    return got;
  };

  const fresh = await ready({ session: id });
  const { box } = await started(fresh);
  const folder = path.join(w.data, "copies", id);
  renameSync(path.join(folder, "manifest.pending.json"), path.join(folder, "manifest.json")); // kept, as dropOnExit keeps it
  return {
    box,
    name,
    said,
    removals,
    run,
    // The same launch once more, which removes nothing first.
    again: () => start(fresh),
    // The loop carried on: its kept copy, in a new box (step 26's path).
    back: async () => (await started(await ready({ loop: id, loops: loopsDir(w.root, w.data) }))).box,
    manifest: () => readFileSync(path.join(folder, "manifest.json"), "utf8"),
    // The ids of this loop's containers, running or not.
    listed: async () => {
      const ps = await run(["ps", "-a", "-q", "--no-trunc", "--filter", `label=tachikoma.session=${id}`]);
      if (ps === "missing" || ps.code !== 0) throw new Error("docker ps failed");
      return ps.out.split(/\s+/).filter(Boolean);
    },
  };
}

afterEach(() => vi.unstubAllEnvs());

// No time limit on a test, as in copy.test.ts (choice 81); each Docker command has its own.
describe("a loop's kept copy, in real Docker", { timeout: 0 }, () => {
  it("gets no second box while one of the loop's name is there: Docker refuses the start, and nothing new is listed", async (ctx) => {
    const l = await loop(ctx);
    const manifest = l.manifest();
    expect(await l.listed()).toEqual([l.box.id]);
    expect(await l.again()).toEqual({ exit: 1 });
    expect(l.said).toEqual([
      expect.stringContaining(
        `The sandbox could not start: docker: Error response from daemon: Conflict. The container name "/${l.name}" is already in use by container "${l.box.id}".`,
      ),
    ]);
    expect(await l.listed()).toEqual([l.box.id]);
    expect((await l.box.exec("cat notes.txt", "/work")).stdout).toBe("made-up notes\n"); // the first goes on
    expect(l.manifest()).toBe(manifest);
  });

  it("is carried on in a new box each time, the one left over removed by its name, with the edits and the one commit as they were", async (ctx) => {
    const l = await loop(ctx);
    const manifest = l.manifest();
    const LOOK = "git log --format='%H %an' && git status --porcelain && cat notes.txt";
    const first = await l.box.exec(`echo edited > notes.txt && ${LOOK}`, "/work");
    expect(first.stdout).toMatch(/^[\da-f]{40} Tachikoma\n M notes\.txt\nedited\n$/);

    const second = await l.back();
    expect(l.removals).toEqual([{ code: 0, out: `${l.name}\n`, err: "" }]);
    expect(await l.listed()).toEqual([second.id]);
    expect((await second.exec(LOOK, "/work")).stdout).toBe(first.stdout);
    expect((await second.exec("echo more > more.txt", "/work")).code).toBe(0);

    const third = await l.back();
    expect(l.removals.slice(1)).toEqual([{ code: 0, out: `${l.name}\n`, err: "" }]);
    expect(await l.listed()).toEqual([third.id]);
    expect((await third.exec(`${LOOK} && cat more.txt`, "/work")).stdout).toBe(
      first.stdout.replace(" M notes.txt\n", " M notes.txt\n?? more.txt\n") + "more\n",
    );

    // Its end, as a loop's that was not killed: the name is free, and its removal still succeeds.
    expect(await third.stop()).toBe(true);
    expect(await l.listed()).toEqual([]);
    expect(await l.run(["rm", "-f", l.name])).toMatchObject({ code: 0 });
    expect(l.manifest()).toBe(manifest);
  });
});
