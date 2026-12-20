import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import { createReadStream, existsSync, linkSync, statSync } from "node:fs";
import { mkdir, readFile, rename, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { describe, expect, it, onTestFinished, type TestContext } from "vitest";
import { MAX_TOOL_OUTPUT } from "../../src/exec/executor.js";
import { LocalWorkspace } from "../../src/exec/local.js";
import { BoxWorkspace, helperCode, LOADER } from "../../src/sandbox/boxWorkspace.js";
import { type DockerRun, launch } from "../../src/sandbox/docker.js";
import { BoxState, DockerExecutor } from "../../src/sandbox/executor.js";
import { helper, type Request } from "../../src/sandbox/helper.js";
import { RETRY_LIMIT_MS, RETRY_PAUSE_MS, tempDir, TREE } from "../helpers.js";

// Runs `node -e <loader>` with its input on the host, as the call would in the box: what node writes, and how it ends.
function node(args: string[], input: Buffer | undefined, signal?: AbortSignal): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { signal, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
    child.stdin.on("error", () => {}).end(input);
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, out, err }));
  });
}

// The host's Node in place of Docker (choice 69): a call (`exec -i`) runs what follows the wrapper's "_" as `node -e`
// (its loader, or release 9's raw-byte program and its arguments), through the runner's own pipes (docker.ts, launch),
// so a host file's bytes go in and out as a box's would; any other docker command (Esc's kill) is recorded and
// answered with exit 0. No file is written or run, and PATH is not changed. `started` is told when a call's node starts.
function hostNode(started?: () => void) {
  const calls: string[][] = [];
  const run: DockerRun = async (args, opts = {}) => {
    calls.push(args);
    if (args[1] !== "-i") return { code: 0, out: "", err: "" };
    const ran = launch(process.execPath, ["-e", ...args.slice(args.indexOf("_") + 1)], opts);
    started?.();
    return ran;
  };
  return { run, calls };
}

// A test folder holding `tree`, each file's folders made, removed when the test ends.
async function folderWith(tree: Record<string, string | Buffer>, prefix = "tachi-helper-"): Promise<string> {
  const root = tempDir(prefix);
  for (const [p, text] of Object.entries(tree)) {
    await mkdir(path.dirname(path.join(root, p)), { recursive: true });
    await writeFile(path.join(root, p), text);
  }
  return root;
}

// A link at `link` to the folder `target`: a junction on Windows, which needs no special rights, and a symbolic link
// elsewhere. Skips the test where none can be made.
async function folderLink(ctx: TestContext, target: string, link: string): Promise<void> {
  const made = await symlink(target, link, "junction").then(
    () => true,
    (err: NodeJS.ErrnoException) => {
      if (err.code !== "EPERM" && err.code !== "EACCES") throw err;
      return false;
    },
  );
  if (!made) ctx.skip("this system cannot make a link here without more rights");
}

// The same folder through LocalWorkspace and through the helper, run by the host's Node.
async function both(tree: Record<string, string | Buffer> = TREE) {
  const root = await folderWith(tree);
  return { root, local: new LocalWorkspace(root), box: new BoxWorkspace("box1", hostNode().run, root) };
}

describe("the helper, run by the host's Node, against LocalWorkspace on the same folder", () => {
  it("finds the same files, .gitignore files included", async () => {
    const { local, box } = await both();
    const asked = [[".", "**"], [".", "**/.gitignore"], [".", "src/**/*.ts"], ["src", "**/*.ts"], [".", "**/*.log"], [".", "notes\\*"]] as const;
    for (const [start, pattern] of asked) {
      const want = await local.find(start, pattern);
      expect(await box.find(start, pattern)).toEqual(want);
    }
    // As in a shell, ** leaves out names starting with a dot.
    expect(await box.find(".", "**")).toEqual(["bin.dat", "keep.log", "notes/caf\u00e9.txt", "src/a.ts", "src/b.ts", "src/core/c.ts"]);
    expect(await box.find(".", "**/.gitignore")).toEqual([".gitignore", "src/.gitignore"]);
  });

  it("finds one file given as the start, and none the .gitignore leaves out", async () => {
    const { local, box } = await both();
    expect(await box.find("src/a.ts", "**")).toEqual(await local.find("src/a.ts", "**"));
    expect(await box.find("src/secret.ts", "**")).toEqual([]);
    expect(await local.find("src/secret.ts", "**")).toEqual([]);
  });

  it("searches the same lines: binary files, .git and what .gitignore leaves out skipped", async () => {
    const { local, box } = await both();
    for (const [start, glob] of [[".", undefined], [".", "*.ts"], ["src", "src/**"], ["notes", undefined]] as const) {
      expect(await box.search(start, "match", glob)).toEqual(await local.search(start, "match", glob));
    }
    expect(await box.search(".", "match", undefined)).toEqual({
      matches: [
        { file: "keep.log", line: 1, text: "match kept" },
        { file: "notes/caf\u00e9.txt", line: 1, text: "caf\u00e9 match" },
        { file: "src/b.ts", line: 2, text: "match here" },
        { file: "src/core/c.ts", line: 1, text: "match again" },
      ],
      beyond: 0,
    });
  });

  it("keeps the same output cap and line cut", async () => {
    const many = Array.from({ length: 3000 }, (_, i) => `match number ${i}`).join("\n");
    const { local, box } = await both({ "many.txt": many, "long.txt": `match ${"x".repeat(1500)}` });
    const got = await box.search(".", "match", undefined);
    expect(got).toEqual(await local.search(".", "match", undefined));
    expect(got.beyond).toBeGreaterThan(0);
    expect(got.matches[0]!.text).toBe(`match ${"x".repeat(994)} [cut: 506 more characters]`);
    const size = got.matches.reduce((n, m) => n + `${m.file}:${m.line}: ${m.text}`.length + 1, 0);
    expect(size).toBeLessThanOrEqual(MAX_TOOL_OUTPUT);
  });

  it("reads the same text, CRLF and non-ASCII kept", async () => {
    const { root, local, box } = await both();
    for (const p of ["src/b.ts", "notes/caf\u00e9.txt"]) {
      const abs = path.join(root, p);
      expect(await box.readText(abs)).toBe(await local.readText(abs));
    }
    expect(await box.readText(path.join(root, "src/b.ts"))).toBe("line one\r\nmatch here\r\n");
  });

  it("fails a read of a missing file with Node's own words and code", async () => {
    const { root, local, box } = await both();
    const abs = path.join(root, "missing.txt");
    const want = await local.readText(abs).catch((err: NodeJS.ErrnoException) => err);
    await expect(box.readText(abs)).rejects.toMatchObject({ message: (want as Error).message, code: "ENOENT" });
  });

  it("resolves a path to the same place, one not made yet included", async () => {
    const { local, box } = await both();
    for (const p of ["src/a.ts", "src", ".", "new/folder/file.txt"]) {
      const want = await local.resolve(p);
      expect(await box.resolve(p)).toEqual({ ...want, linked: false }); // the box's says whether a file has another name
      expect(want.outside).toBe(false);
    }
  });

  // Task 16: the write tools' check for a file with another name (files.ts, protectedOf) takes it from the box.
  it("says when a file has another name, a hard link", async () => {
    const { root, box } = await both({ "a.txt": "a\n" });
    linkSync(path.join(root, "a.txt"), path.join(root, "b.txt"));
    expect(await box.resolve("b.txt")).toMatchObject({ linked: true });
    expect(await box.resolve("new.txt")).toMatchObject({ linked: false });
  });

  it("reads the same branch, and HEAD for a commit with no branch", async () => {
    const { local, box } = await both();
    expect(await box.branch()).toBe("feature/x");
    expect(await local.branch()).toBe("feature/x");
    const detached = await both({ ".git/HEAD": "0123456789abcdef0123456789abcdef01234567\n" });
    expect(await detached.box.branch()).toBe("HEAD");
    expect(await detached.local.branch()).toBe("HEAD");
  });

  it("reads a worktree's branch from the repository its .git file names", async () => {
    const { local, box } = await both({ ".git": "gitdir: repo/worktrees/w\n", "repo/worktrees/w/HEAD": "ref: refs/heads/side\n" });
    expect(await box.branch()).toBe("side");
    expect(await local.branch()).toBe("side");
  });

  it("writes text, making the parent folders, as LocalWorkspace.writeText does", async () => {
    const { root, box } = await both({});
    await box.writeText(path.join(root, "made/here/new.txt"), "caf\u00e9\r\nnext\n");
    expect(await readFile(path.join(root, "made/here/new.txt"), "utf8")).toBe("caf\u00e9\r\nnext\n");
  });
});

describe("the helper's refusals", () => {
  it("refuses a path that a link leads outside the folder, which LocalWorkspace only marks as outside", async (ctx) => {
    const elsewhere = await folderWith({ "secret.txt": "far away\n" }, "tachi-outside-");
    const { root, local, box } = await both({ "near.txt": "here\n" });
    await folderLink(ctx, elsewhere, path.join(root, "out"));
    const abs = path.join(root, "out", "secret.txt");
    const refused = `${abs} is outside the project, which the sandbox never opens`;
    await expect(box.resolve("out/secret.txt")).rejects.toThrow(refused);
    await expect(box.readText(abs)).rejects.toThrow(refused);
    await expect(box.writeText(abs, "x")).rejects.toThrow(refused);
    await expect(box.find("out", "**")).rejects.toThrow(`${path.join(root, "out")} is outside the project, which the sandbox never opens`);
    expect((await local.resolve("out/secret.txt")).outside).toBe(true);
    expect(await readFile(path.join(elsewhere, "secret.txt"), "utf8")).toBe("far away\n");
  });

  it("refuses a path given outside the folder", async () => {
    const { root, box } = await both({});
    const abs = path.resolve(root, "..", "other.txt");
    await expect(box.resolve("../other.txt")).rejects.toThrow(`${abs} is outside the project, which the sandbox never opens`);
  });

  it("refuses a path through a link that leads nowhere", async (ctx) => {
    const { root, box } = await both({});
    await folderLink(ctx, path.join(root, "gone"), path.join(root, "dangling"));
    const abs = path.join(root, "dangling", "x.txt");
    await expect(box.writeText(abs, "x")).rejects.toThrow(`${abs} goes through a link that leads nowhere, which the sandbox never opens`);
  });
});

describe("a call to the helper", () => {
  it("is docker exec -i of node -e, by bash and setsid, with the code and request on stdin", async () => {
    const root = await folderWith({ "a.txt": "a\n" });
    const fake = hostNode();
    await new BoxWorkspace("box1", fake.run, root).branch();
    expect(fake.calls).toHaveLength(1);
    const [call] = fake.calls;
    expect(call!.slice(0, 5)).toEqual(["exec", "-i", "box1", "bash", "-c"]);
    expect(call![5]).toMatch(/^exec 3>&2 2>\/dev\/null; setsid -w bash -c 'echo \$\$ > \/tmp\/tachikoma-[0-9a-f-]+; .*exec node -e "\$1"'/);
    expect(call!.slice(6)).toEqual(["_", LOADER]);
  });

  it("sends the group kill on an abort, and rejects with Cancelled", async () => {
    let start!: () => void;
    const started = new Promise<void>((resolve) => (start = resolve));
    const root = await folderWith({ "slow.txt": `${"a".repeat(40)}b\n` });
    const fake = hostNode(() => start());
    const stop = new AbortController();
    // A pattern that takes practically forever on that line.
    const searching = new BoxWorkspace("box1", fake.run, root).search(".", "^(a+)+$", undefined, stop.signal);
    await started;
    stop.abort();
    await expect(searching).rejects.toThrow("Cancelled");
    const group = /> (\/tmp\/tachikoma-[0-9a-f-]+);/.exec(fake.calls[0]![5]!)![1];
    expect(fake.calls[1]).toEqual(["exec", "box1", "bash", "-c", `touch ${group}.stop; kill -KILL -- -"$(cat ${group} 2>/dev/null)" 2>/dev/null; exit 0`]);
  });

  it("does not start once aborted", async () => {
    const fake = hostNode();
    await expect(new BoxWorkspace("box1", fake.run, "/work").search(".", "a", undefined, AbortSignal.abort())).rejects.toThrow("Cancelled");
    expect(fake.calls).toEqual([]);
  });

  // The box's one stopped state (Task 16), in the executor's words, as both now share it.
  it("says when Docker fails, in its words, as the shell does", async () => {
    const run: DockerRun = async () => ({ code: 1, out: "", err: "Error response from daemon: container box1 is not running\n" });
    await expect(new BoxWorkspace("box1", run).branch()).rejects.toThrow(
      "The sandbox stopped working: Error response from daemon: container box1 is not running. Shell and file tools are off until Tachikoma is launched again.",
    );
    await expect(new BoxWorkspace("box1", async () => "missing").branch()).rejects.toThrow(
      "The sandbox stopped working: no docker program is on PATH any more. Shell and file tools are off until Tachikoma is launched again.",
    );
  });
});

// Choice 106: an answer that is not JSON asks Docker whether the box still runs; while it runs only that call fails, and
// only a box or Docker gone turns the shell and file tools off. Docker is a stand-in that records its calls.
describe("a helper answer that is not JSON (choice 106)", () => {
  const LIMITS = { memory: 512 * 2 ** 20, cpus: 1, pids: 64 };
  const ok = (out = "") => ({ code: 0, out, err: "" });
  // `call` answers each helper call in turn; the box runs while `running` says so, with `kills` memory kills counted.
  function stand(call: () => { code: number; out: string; err: string }, box: { running?: boolean; kills?: number } = {}) {
    const calls: string[][] = [];
    const run: DockerRun = async (args) => {
      calls.push(args);
      if (args[0] === "run") return ok("box1\n");
      if (args.includes("{{.State.Running}}")) return ok(`${box.running ?? true}\n`);
      if (args.includes("/sys/fs/cgroup/memory.events")) return ok(`oom_kill ${box.kills ?? 0}\n`);
      if (args[1] === "-i") return call();
      return ok();
    };
    return { run, calls, box };
  }
  const answer = (ok: unknown) => ({ code: 0, out: JSON.stringify({ ok }), err: "" });
  const stopped = (words: string) => `The sandbox stopped working: ${words}. Shell and file tools are off until Tachikoma is launched again.`;

  it("fails only that call while the box runs, in the helper's words, and the tools stay on", async () => {
    const answers = [{ code: 1, out: "", err: "Segmentation fault\n" }, answer("main")];
    const fake = stand(() => answers.shift()!);
    const state = new BoxState("box1", fake.run, LIMITS);
    state.oomKills = 0;
    const ws = new BoxWorkspace("box1", fake.run, "/work", state);
    await expect(ws.branch()).rejects.toThrow(/^The file tool stopped in the box before it answered: Segmentation fault\.$/);
    expect(state.broken).toBeUndefined();
    expect(await ws.branch()).toBe("main");
  });

  it("names the memory limit when the box's memory-kill count rose, as the shell's out-of-memory line does", async () => {
    const fake = stand(() => ({ code: 137, out: "", err: "" }), { kills: 1 });
    const state = new BoxState("box1", fake.run, LIMITS);
    state.oomKills = 0;
    await expect(new BoxWorkspace("box1", fake.run, "/work", state).find(".", "**")).rejects.toThrow(
      'The file tool stopped in the box before it answered: it used more than the box\'s memory limit of 512m. "sandboxLimits" in settings.json changes it.',
    );
    expect(state.broken).toBeUndefined();
  });

  it("gives the exit code when the helper says nothing", async () => {
    const fake = stand(() => ({ code: 3, out: "", err: "" }));
    await expect(new BoxWorkspace("box1", fake.run, "/work", new BoxState("box1", fake.run, LIMITS)).branch()).rejects.toThrow(
      "The file tool stopped in the box before it answered: exit code 3.",
    );
  });

  it("turns the shell and file tools off when the box is gone, and the shell then refuses without Docker", async () => {
    const fake = stand(() => ({ code: 137, out: "", err: "" }), { running: true });
    const box = await DockerExecutor.start(
      { image: "tachikoma-sandbox:0123456789ab", folder: os.tmpdir(), network: "off", limits: LIMITS, mounts: [], session: "s1", user: "1000:1000" },
      fake.run,
    );
    // Removed through the stand-in at once, so a failed assertion cannot leave the exit handler a real `docker rm -f`.
    onTestFinished(async () => void (await box.stop()));
    const ws = new BoxWorkspace(box.id, fake.run, "/work", box.state);
    fake.box.running = false;
    await expect(ws.readText("/work/a.txt")).rejects.toThrow(stopped("the box stopped"));
    const made = fake.calls.length;
    await expect(box.exec("echo hi", "/work")).rejects.toThrow(stopped("the box stopped"));
    await expect(ws.readText("/work/a.txt")).rejects.toThrow(stopped("the box stopped"));
    expect(fake.calls.length).toBe(made);
  });

  // Task 14's review: the branch is read after every turn, so under the stopped state it is not read, and stays as shown.
  it("gives the branch last read while the tools are off, without Docker", async () => {
    const answers = [answer("main"), { code: 1, out: "", err: "" }];
    const fake = stand(() => answers.shift()!);
    const state = new BoxState("box1", fake.run, LIMITS);
    const ws = new BoxWorkspace("box1", fake.run, "/work", state);
    expect(await ws.branch()).toBe("main");
    fake.box.running = false;
    await expect(ws.readText("/work/a.txt")).rejects.toThrow(stopped("the box stopped"));
    const made = fake.calls.length;
    expect(await ws.branch()).toBe("main");
    expect(fake.calls.length).toBe(made);
  });
});

// The helper is sent as its function's own source. These run that source as tsx (dev) and tsc (the built package) give
// it, beside Vitest's, which every test above runs: tsx names each inner function with a `__name` call of its own.
describe("the helper's text", () => {
  const ROOT = path.resolve(import.meta.dirname, "../..");
  const ask = async (code: string, root: string, request: object = { op: "find", path: ".", pattern: "**" }) => {
    const got = await node(["-e", LOADER], Buffer.from(JSON.stringify({ code, request: { ...request, root } })));
    return JSON.parse(got.out);
  };
  // Release 12b plan, step 8: the tree walk, as each build gives the helper.
  const walked = (root: string) => ({
    ok: [
      { path: path.join(root, "a.txt"), kind: "file", size: 2, exec: false },
      { path: path.join(root, "sub"), kind: "folder" },
      { path: path.join(root, "sub", "b.txt"), kind: "file", size: 2, exec: false },
    ],
  });

  // Release 12b plan, step 13: the first of the swap's two finishing requests, on a new file the test made in the raw
  // program's place: it sets the bits (not on Windows) and gives back the file's identity, fingerprint and mode.
  const checked = async (code: string, root: string) => {
    const staged = path.join(root, "a.txt.tachikoma-restore.1.0123abcd.tmp");
    await writeFile(staged, "new\n");
    const id = async () => {
      const st = await stat(staged, { bigint: true });
      return `${st.dev}:${st.ino}`;
    };
    const file = await id();
    const sha256 = createHash("sha256").update("new\n").digest("hex");
    const request = { op: "swapCheck", path: path.join(root, "a.txt"), expect: {}, staged: { path: staged, file, sha256 }, mode: 0o640, made: [] };
    expect(await ask(code, root, request)).toEqual({ ok: { kind: "read", file, sha256, mode: (await stat(staged)).mode & 0o777 } });
    if (process.platform !== "win32") expect((await stat(staged)).mode & 0o777).toBe(0o640);
  };

  it("runs as tsx gives it", { timeout: 0 }, async () => {
    const root = await folderWith({ "a.txt": "a\n", "sub/b.txt": "b\n" });
    const tsx = path.join(ROOT, "node_modules/tsx/dist/cli.mjs");
    const script = 'import { helperCode } from "./src/sandbox/boxWorkspace.ts"; process.stdout.write(helperCode());';
    const printed = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [tsx, "-e", script], { cwd: ROOT, windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
      child.on("error", reject);
      child.on("close", () => resolve(out));
    });
    expect(printed).toContain("__name(");
    expect(await ask(printed, root)).toEqual({ ok: ["a.txt", "sub/b.txt"] });
    expect(await ask(printed, root, { op: "tree" })).toEqual(walked(root));
    await checked(printed, await folderWith({ "a.txt": "a\n" }));
  });

  it("runs as tsc builds it", { timeout: 0 }, async () => {
    const root = await folderWith({ "a.txt": "a\n", "sub/b.txt": "b\n" });
    const out = await folderWith({ "package.json": '{ "type": "module" }' }, "tachi-built-");
    const tsc = path.join(ROOT, "node_modules/typescript/bin/tsc");
    // tsconfig.json's options, as the build (tsconfig.build.json) takes them; a file given by name needs --ignoreConfig.
    const flags = ["--ignoreConfig", "--outDir", out, "--target", "es2023", "--module", "nodenext", "--moduleResolution", "nodenext", "--strict"];
    flags.push("--noUncheckedIndexedAccess", "--verbatimModuleSyntax", "--skipLibCheck", "--types", "node");
    const built = await node([tsc, path.join(ROOT, "src/sandbox/helper.ts"), ...flags], undefined);
    expect(built).toMatchObject({ code: 0 });
    const { helper } = await import(pathToFileURL(path.join(out, "helper.js")).href);
    expect(await ask(helperCode(String(helper)), root)).toEqual({ ok: ["a.txt", "sub/b.txt"] });
    expect(await ask(helperCode(String(helper)), root, { op: "tree" })).toEqual(walked(root));
    await checked(helperCode(String(helper)), await folderWith({ "a.txt": "a\n" }));
  });
});

// Release 12b plan, step 25b: the helper's two batched jobs, run by this process itself, so a test can hand it a watched
// node:fs and read the stream it writes. "Take many out" sends each listed file as one record, in the list's order:
// its position, then its bytes in pieces, each with its length first, a mark that they are over and a footer with the
// file's identity and hash; or a skip; or an error. "Look at many" gives each path what a look gives it alone.
type TakeRecord =
  | { at: number; kind: "file"; pieces: number[]; bytes: Buffer; footer: { file: string; sha256: string } }
  | { at: number; kind: "skipped" }
  | { at: number; kind: "error"; pieces: number[]; bytes: Buffer; footer: { error: string; code?: string }; size: number };
// The records a stream holds, whether it ended with the end marker, and how many bytes came after that marker.
function records(stream: Buffer): { taken: TakeRecord[]; end: boolean; after: number } {
  const taken: TakeRecord[] = [];
  let i = 0;
  const mark = () => String.fromCharCode(stream[i++]!);
  const length = () => ((i += 4), stream.readUInt32BE(i - 4));
  const json = () => {
    const size = length();
    i += size;
    return { value: JSON.parse(stream.subarray(i - size, i).toString("utf8")), size };
  };
  while (i < stream.length) {
    const m = mark();
    if (m === "Q") return { taken, end: true, after: stream.length - i };
    if (m !== "R") throw new Error(`a record began with ${m}`);
    const at = length();
    let next = mark();
    if (next === "S") {
      taken.push({ at, kind: "skipped" });
      continue;
    }
    if (next === "E") {
      const { value, size } = json();
      taken.push({ at, kind: "error", pieces: [], bytes: Buffer.alloc(0), footer: value, size });
      continue;
    }
    const pieces: Buffer[] = [];
    while (next === "P") {
      const size = length();
      pieces.push(stream.subarray(i, (i += size)));
      next = mark();
    }
    if (next !== "Z") throw new Error(`pieces ended with ${next}`);
    const kind = mark();
    const { value, size } = json();
    const bytes = Buffer.concat(pieces);
    const sizes = pieces.map((p) => p.length);
    taken.push(kind === "F" ? { at, kind: "file", pieces: sizes, bytes, footer: value } : { at, kind: "error", pieces: sizes, bytes, footer: value, size });
  }
  return { taken, end: false, after: 0 };
}

const localRequire = createRequire(import.meta.url);
// The take reads no .gitignore file.
const noIgnore = (() => {
  throw new Error("the batched jobs read no .gitignore file");
}) as Parameters<typeof helper>[1];
const errno = (code: string, message = `${code}: made up`) => Object.assign(new Error(message), { code });
// node:fs with its promise calls `readdir`, `lstat` and `open` watched: `fail` is told each call's name and path and may
// give an error to fail it with; `opened` is given each file handle the take opens.
function watched(fail: (call: string, at: string) => Error | undefined, opened?: (h: import("node:fs/promises").FileHandle) => void): typeof nodeFs {
  const promises: Record<string, unknown> = { ...nodeFs.promises };
  for (const name of ["readdir", "lstat", "open"] as const) {
    const real = nodeFs.promises[name] as (...a: unknown[]) => Promise<unknown>;
    promises[name] = async (...args: unknown[]) => {
      const err = fail(name, String(args[0]));
      if (err) throw err;
      const got = await real(...args);
      if (name === "open") opened?.(got as import("node:fs/promises").FileHandle);
      return got;
    };
  }
  return { ...nodeFs, promises } as unknown as typeof nodeFs;
}
// The take run here, with `limit` as sent: the records of its stream, the stream's length, and how the job ended.
async function take(root: string, paths: string[], limit: unknown, fs: typeof nodeFs = nodeFs) {
  const parts: Buffer[] = [];
  const out = new Writable({
    write(chunk: Buffer, _encoding, done) {
      parts.push(chunk);
      done();
    },
  });
  const require = Object.assign((id: string) => (id === "node:fs" ? fs : localRequire(id)), localRequire) as NodeJS.Require;
  const request = { op: "takeMany", root, paths, limit } as Request;
  const result = await (helper(request, noIgnore, require, out) as Promise<unknown>).then(
    () => "done",
    (err: NodeJS.ErrnoException) => ({ error: err.message, code: err.code }),
  );
  const stream = Buffer.concat(parts);
  return { ...records(stream), sent: stream.length, result };
}

describe("the helper's batched jobs (release 12b plan, step 25b)", () => {
  // Node's own size for a file read stream's pieces, as the host reads it for the take's limit (boxWorkspace.ts).
  const ownSize = (() => {
    const probe = createReadStream(import.meta.filename);
    const n = probe.readableHighWaterMark;
    probe.destroy();
    return n;
  })();
  const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
  const idOf = (file: string) => {
    const st = statSync(file, { bigint: true });
    return `${st.dev}:${st.ino}`;
  };

  it("takes the files out in the list's order, each whole, in pieces no longer than the limit, nor than Node's own size", async () => {
    const big = Buffer.from(Array.from({ length: ownSize * 3 + 5 }, (_, i) => (i * 7) % 256));
    const root = await folderWith({ "a.txt": "one\r\ntwo\n", "sub/big.bin": big, "empty.txt": "" });
    const paths = ["sub/big.bin", "a.txt", "empty.txt"].map((p) => path.join(root, p));
    const bodies = [big, Buffer.from("one\r\ntwo\n"), Buffer.alloc(0)];
    const want = bodies.map((bytes, at) => ({ at, kind: "file", bytes, footer: { file: idOf(paths[at]!), sha256: sha(bytes) } }));
    const small = await take(root, paths, 1000);
    expect(small).toMatchObject({ end: true, after: 0, result: "done" });
    expect(small.taken).toMatchObject(want);
    const smallPieces = small.taken.flatMap((t) => (t.kind === "file" ? t.pieces : []));
    expect(Math.max(...smallPieces)).toBe(1000);
    const large = await take(root, paths, ownSize * 10);
    expect(large).toMatchObject({ end: true, after: 0, result: "done" });
    expect(large.taken).toMatchObject(want);
    expect(Math.max(...large.taken.flatMap((t) => (t.kind === "file" ? t.pieces : [])))).toBe(ownSize);
  });

  it("refuses a limit that is zero, negative, not a whole number or not a number, and sends nothing", async () => {
    const root = await folderWith({ "a.txt": "a" });
    for (const limit of [0, -1, 1.5, "100", Number.NaN]) {
      const got = await take(root, [path.join(root, "a.txt")], limit);
      expect(got.result).toMatchObject({ error: expect.any(String) });
      expect(got.sent).toBe(0);
    }
  });

  it("skips a file reached through a link, a path that is now a link, a folder at the name and a file gone, and goes on", async (ctx) => {
    const root = await folderWith({ "real/a.txt": "a", "folder/inner.txt": "i", "keep.txt": "kept" });
    const at = (p: string) => path.join(root, p);
    await folderLink(ctx, at("real"), at("through"));
    await folderLink(ctx, at("real"), at("now-a-link"));
    const got = await take(root, [at("through/a.txt"), at("now-a-link"), at("folder"), at("gone.txt"), at("keep.txt")], 1000);
    expect(got.taken).toEqual([
      ...[0, 1, 2, 3].map((n) => ({ at: n, kind: "skipped" })),
      { at: 4, kind: "file", pieces: [4], bytes: Buffer.from("kept"), footer: { file: idOf(at("keep.txt")), sha256: sha("kept") } },
    ]);
    expect(got).toMatchObject({ end: true, result: "done" });
  });

  for (const code of ["ENOENT", "ENOTDIR"]) {
    for (const [call, where] of [
      ["readdir", "a folder on its way is listed"],
      ["lstat", "its details are read"],
    ] as const) {
      it(`skips a file whose path is found gone part way (${code} when ${where}), and the next comes out whole`, async () => {
        const root = await folderWith({ "sub/b.txt": "b", "c.txt": "c" });
        const target = call === "readdir" ? path.join(root, "sub") : path.join(root, "sub", "b.txt");
        let failed = 0;
        const fs = watched((name, at) => (name === call && at === target && failed++ === 0 ? errno(code) : undefined));
        const got = await take(root, [path.join(root, "sub", "b.txt"), path.join(root, "c.txt")], 1000, fs);
        expect(failed).toBeGreaterThan(0);
        expect(got.taken).toEqual([
          { at: 0, kind: "skipped" },
          { at: 1, kind: "file", pieces: [1], bytes: Buffer.from("c"), footer: { file: idOf(path.join(root, "c.txt")), sha256: sha("c") } },
        ]);
        expect(got).toMatchObject({ end: true, result: "done" });
      });
    }
  }

  it("refuses a path outside the root with an error record, and sends nothing after it", async () => {
    const root = await folderWith({ "a.txt": "a", "b.txt": "b" });
    const outside = path.resolve(root, "..", "other.txt");
    const refused = `${outside} is outside the project, which the sandbox never opens`;
    const got = await take(root, [path.join(root, "a.txt"), outside, path.join(root, "b.txt")], 1000);
    expect(got.taken).toMatchObject([
      { at: 0, kind: "file", bytes: Buffer.from("a") },
      { at: 1, kind: "error", pieces: [], footer: { error: refused } },
    ]);
    expect(got.taken).toHaveLength(2);
    expect(got).toMatchObject({ end: false, result: { error: refused } });
  });

  it("gives an error record with no bytes for a file that cannot be opened for another reason", async () => {
    const root = await folderWith({ "a.txt": "a", "b.txt": "b" });
    const denied = errno("EACCES", "EACCES: permission denied, open 'a.txt'");
    const fs = watched((name, at) => (name === "open" && at === path.join(root, "a.txt") ? denied : undefined));
    const got = await take(root, [path.join(root, "a.txt"), path.join(root, "b.txt")], 1000, fs);
    expect(got.taken).toEqual([{ at: 0, kind: "error", pieces: [], bytes: Buffer.alloc(0), footer: { error: denied.message, code: "EACCES" }, size: expect.any(Number) }]);
    expect(got).toMatchObject({ end: false, result: { error: denied.message, code: "EACCES" } });
  });

  it("closes the pieces, then sends an error footer and nothing more, when a read fails after some bytes", async () => {
    const big = Buffer.alloc(ownSize * 2 + 1, 9);
    const root = await folderWith({ "big.bin": big, "after.txt": "after" });
    const fs = watched(
      () => undefined,
      (h) => {
        let reads = 0;
        const real = h.read.bind(h) as (...a: unknown[]) => Promise<unknown>;
        (h as unknown as { read: (...a: unknown[]) => Promise<unknown> }).read = (...a: unknown[]) => (++reads === 2 ? Promise.reject(errno("EIO")) : real(...a));
      },
    );
    const got = await take(root, [path.join(root, "big.bin"), path.join(root, "after.txt")], ownSize * 10, fs);
    expect(got.taken).toEqual([{ at: 0, kind: "error", pieces: [ownSize], bytes: big.subarray(0, ownSize), footer: { error: "EIO: made up", code: "EIO" }, size: expect.any(Number) }]);
    expect(got).toMatchObject({ end: false, result: { error: "EIO: made up", code: "EIO" } });
  });

  it("cuts an error message longer than the limit, so its footer fits", async () => {
    const root = await folderWith({ "a.txt": "a" });
    const long = errno("EACCES", `EACCES: permission denied, ${"x".repeat(5000)}`);
    const fs = watched((name) => (name === "open" ? long : undefined));
    const got = await take(root, [path.join(root, "a.txt")], 300, fs);
    const [record] = got.taken;
    if (record?.kind !== "error") throw new Error(`expected an error record, got ${record?.kind}`);
    expect(record.size).toBeLessThanOrEqual(300);
    expect(record.footer.code).toBe("EACCES");
    expect(record.footer.error.length).toBeGreaterThan(100);
    expect(long.message.startsWith(record.footer.error)).toBe(true);
  });

  it("looks at many paths, giving each with its position what a look gives it alone, and a failed one its own error", async (ctx) => {
    const root = await folderWith({ "a.txt": "a", "sub/b.txt": "b" });
    const at = (p: string) => path.join(root, p);
    await folderLink(ctx, at("sub"), at("linked"));
    const outside = path.resolve(root, "..", "other.txt");
    const paths = [at("a.txt"), at("none.txt"), at("linked/b.txt"), at("linked"), at("sub"), outside, at("sub/b.txt")];
    const alone = (p: string) =>
      (helper({ op: "look", root, path: p }, noIgnore, localRequire) as Promise<object>).then(
        (seen) => seen,
        (err: Error) => ({ kind: "error", error: err.message }),
      );
    const many = await helper({ op: "lookMany", root, paths } as Request, noIgnore, localRequire);
    expect(many).toEqual(await Promise.all(paths.map(async (p, n) => ({ position: n, ...(await alone(p)) }))));
    expect((many as object[]).map((m) => (m as { kind: string }).kind)).toEqual(["file", "absent", "link", "link", "other", "error", "file"]);
    // A link's and something else's own `at`, the path, kept beside the position.
    expect((many as object[])[3]).toEqual({ position: 3, kind: "link", at: at("linked") });
    expect((many as object[])[5]).toEqual({ position: 5, kind: "error", error: `${outside} is outside the project, which the sandbox never opens` });
  });
});

// The fast-merge plan, step 4: the helper's batched swap jobs, run by this process itself, each built from the one-file
// ones. Start many and check many answer a list, each answer with its position, and stop at the first file skipped or
// failed; the finish runs a file only once its "go" has come on its input, and ends when its input ends; the removal
// of folders by path climbs from a file's own folder to the topmost one found missing, as the host's recovery does.
describe("the helper's batched swap jobs (the fast-merge plan, step 4)", () => {
  const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
  const idOf = (file: string) => {
    const st = statSync(file, { bigint: true });
    return `${st.dev}:${st.ino}`;
  };
  const ask = (root: string, request: Record<string, unknown>, require: NodeJS.Require = localRequire) =>
    helper({ ...request, root } as Request, noIgnore, require) as Promise<Record<string, unknown> | Record<string, unknown>[] | null>;
  // The new file made as the raw program makes it (boxWorkspace.ts, RAW): never over one there, the owner's read and
  // write added, flushed; its identity.
  const rawIn = (staged: string, body: string, mode: number) => {
    const fd = nodeFs.openSync(staged, "wx", mode | 0o600);
    nodeFs.writeSync(fd, body);
    nodeFs.fsyncSync(fd);
    const st = nodeFs.fstatSync(fd, { bigint: true });
    nodeFs.closeSync(fd);
    return `${st.dev}:${st.ino}`;
  };
  // node:fs with the promise calls named in `fail` failing as it says for a path.
  const failing = (fail: (call: string, at: string) => Error | undefined): NodeJS.Require => {
    const promises: Record<string, unknown> = { ...nodeFs.promises };
    for (const name of ["open", "rename", "mkdir", "rmdir"] as const) {
      const real = nodeFs.promises[name] as (...a: unknown[]) => Promise<unknown>;
      promises[name] = async (...args: unknown[]) => {
        const err = fail(name, String(args[0]));
        if (err) throw err;
        return real(...args);
      };
    }
    const fs = { ...nodeFs, promises };
    return Object.assign((id: string) => (id === "node:fs" ? fs : localRequire(id)), localRequire) as NodeJS.Require;
  };
  // The finish run here, its input held by the test: the answers it has written, line by line, a "go" for a position,
  // and how it ended.
  const finishing = (root: string, files: object[], require: NodeJS.Require = localRequire) => {
    const input = new PassThrough();
    const lines: Record<string, unknown>[] = [];
    let held = "";
    const out = new Writable({
      write(chunk: Buffer, _encoding, done) {
        held += chunk.toString("utf8");
        for (let nl = held.indexOf("\n"); nl >= 0; nl = held.indexOf("\n")) {
          lines.push(JSON.parse(held.slice(0, nl)));
          held = held.slice(nl + 1);
        }
        done();
      },
    });
    let ended = false;
    const result = (helper({ op: "finishMany", root, files } as Request, noIgnore, require, out, input) as Promise<unknown>).then(
      () => "done",
      (err: Error) => ({ error: err.message }),
    );
    void result.finally(() => (ended = true));
    return { input, lines, result, go: (k: number) => input.write(`${JSON.stringify({ go: k })}\n`), ended: () => ended };
  };
  const until = async (ready: () => boolean, what: string) => {
    const limit = Date.now() + RETRY_LIMIT_MS;
    while (!ready()) {
      if (Date.now() > limit) throw new Error(`${what} did not happen`);
      await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
    }
  };
  // `value` with the root put as <root>, a new file's random part as <tmp>, and each identity as id1, id2, ... by first
  // appearance, so what two folders holding the same files gave can be compared.
  const plain = (value: unknown, root: string): unknown => {
    const ids = new Map<string, string>();
    const walk = (v: unknown): unknown => {
      if (typeof v === "string") {
        if (/^\d+:\d+$/.test(v)) return ids.get(v) ?? (ids.set(v, `id${ids.size + 1}`), ids.get(v));
        return v.split(root).join("<root>").replace(/\.tachikoma-restore\.\d+\.[0-9a-f]{8}\.tmp$/, ".<tmp>");
      }
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
      return v;
    };
    return walk(value);
  };
  const unplaced = ({ position: _, ...rest }: Record<string, unknown>) => rest;
  // A look's expectation, as the merge gives the swap one.
  const expectOf = async (root: string, file: string) => {
    const seen = (await ask(root, { op: "look", path: file })) as { kind: string; folder?: string; file?: string; sha256?: string };
    return seen.kind === "file" ? { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } } : seen.folder ? { folder: seen.folder } : {};
  };

  it("gives, per file, what the one-file start, check and finish give it", async () => {
    const tree = { "keep.txt": "old", "gone.txt": "bye" };
    const plan = [
      { rel: "new/a.txt", body: "added" },
      { rel: "keep.txt", body: "kept, new" },
      { rel: "gone.txt", body: undefined },
    ];
    const sent = (body: string | undefined) => body && { mode: 0o644 };
    // One file at a time, each swap to its end before the next.
    const one = await folderWith(tree);
    const alone: unknown[] = [];
    for (const f of plan) {
      const at = path.join(one, f.rel);
      const expect = await expectOf(one, at);
      const start = (await ask(one, { op: "swapStart", path: at, bytes: sent(f.body), expect })) as { abs: string; folder?: string; staged?: string; mode?: number };
      const id = f.body === undefined ? undefined : rawIn(start.staged!, f.body, start.mode!);
      const check = id && ((await ask(one, { op: "swapCheck", path: start.abs, expect, folder: start.folder, staged: { path: start.staged, file: id, sha256: sha(f.body!) }, mode: start.mode, made: [] })) as { file: string; sha256: string; mode: number });
      const staged = check && { path: start.staged, file: check.file, sha256: check.sha256, mode: check.mode };
      const end = await ask(one, { op: "swapEnd", path: start.abs, expect, folder: start.folder, staged, made: [] });
      alone.push([start, check, end]);
    }
    // The same files through the three list jobs.
    const many = await folderWith(tree);
    const files = await Promise.all(plan.map(async (f) => ({ path: path.join(many, f.rel), bytes: sent(f.body), expect: await expectOf(many, path.join(many, f.rel)) })));
    const starts = (await ask(many, { op: "startMany", files })) as { position: number; abs: string; folder?: string; staged?: string; mode?: number }[];
    expect(starts.map((s) => s.position)).toEqual([0, 1, 2]);
    const withBytes = plan.flatMap((f, i) => (f.body === undefined ? [] : [i]));
    const ids = withBytes.map((i) => rawIn(starts[i]!.staged!, plan[i]!.body!, starts[i]!.mode!));
    const checks = (await ask(many, {
      op: "checkMany",
      files: withBytes.map((i, n) => ({ path: starts[i]!.abs, expect: files[i]!.expect, folder: starts[i]!.folder, staged: { path: starts[i]!.staged, file: ids[n], sha256: sha(plan[i]!.body!) }, mode: starts[i]!.mode })),
    })) as { position: number; file: string; sha256: string; mode: number }[];
    expect(checks.map((c) => c.position)).toEqual([0, 1]);
    const checkOf = (i: number) => checks[withBytes.indexOf(i)];
    const ends = plan.map((_, i) => {
      const c = checkOf(i);
      return { path: starts[i]!.abs, expect: files[i]!.expect, folder: starts[i]!.folder, staged: c && { path: starts[i]!.staged, file: c.file, sha256: c.sha256, mode: c.mode } };
    });
    const fin = finishing(many, ends);
    for (const k of [0, 1, 2]) {
      fin.go(k);
      await until(() => fin.lines.length === k + 1, `the answer for ${k}`);
    }
    fin.input.end();
    expect(await fin.result).toBe("done");
    expect(fin.lines.map((l) => l.position)).toEqual([0, 1, 2]);
    const batched = plan.map((_, i) => [unplaced(starts[i]!), checkOf(i) && unplaced(checkOf(i)!), unplaced(fin.lines[i]!)]);
    expect(plain(batched, many)).toEqual(plain(alone, one));
    expect([await readFile(path.join(many, "new/a.txt"), "utf8"), await readFile(path.join(many, "keep.txt"), "utf8"), existsSync(path.join(many, "gone.txt"))]).toEqual([
      "added",
      "kept, new",
      false,
    ]);
  });

  it("gives a failure at one file as that file's answer, and stops there, in each list job", async () => {
    const root = await folderWith({ "a.txt": "a", "b.txt": "b", "c.txt": "c" });
    const at = (p: string) => path.join(root, p);
    const outside = path.resolve(root, "..", "other.txt");
    const files = [{ path: at("a.txt"), bytes: { mode: 0o644 }, expect: await expectOf(root, at("a.txt")) }, { path: outside, bytes: { mode: 0o644 }, expect: {} }, { path: at("c.txt"), expect: await expectOf(root, at("c.txt")) }];
    const starts = (await ask(root, { op: "startMany", files })) as Record<string, unknown>[];
    expect(starts).toMatchObject([
      { position: 0, kind: "started" },
      { position: 1, kind: "error", error: `${outside} is outside the project, which the sandbox never opens` },
    ]);
    expect(starts).toHaveLength(2);
    // A check whose new file cannot be opened.
    const made = [at("a.txt.tachikoma-restore.1.0000000a.tmp"), at("b.txt.tachikoma-restore.1.0000000b.tmp")];
    const ids = made.map((m) => rawIn(m, "new", 0o644));
    const denied = errno("EACCES", "EACCES: permission denied, open");
    const checks = (await ask(
      root,
      {
        op: "checkMany",
        files: ["a.txt", "b.txt"].map((p, n) => ({ path: at(p), expect: {}, staged: { path: made[n], file: ids[n], sha256: sha("new") }, mode: 0o644 })),
      },
      failing((call, p) => (call === "open" && p === made[1] ? denied : undefined)),
    )) as Record<string, unknown>[];
    expect(checks).toEqual([
      { position: 0, kind: "read", file: ids[0], sha256: sha("new"), mode: expect.any(Number) },
      { position: 1, kind: "error", error: denied.message, code: "EACCES" },
    ]);
    // A finish whose rename fails: that file's error, and nothing after it. The failed check removed its new file, so
    // the second file is given another.
    const fresh = [made[0]!, at("b.txt.tachikoma-restore.1.0000000c.tmp")];
    const freshIds = [ids[0]!, rawIn(fresh[1]!, "new", 0o644)];
    const exp = await Promise.all(["a.txt", "b.txt"].map((p) => expectOf(root, at(p))));
    const fin = finishing(
      root,
      ["a.txt", "b.txt"].map((p, n) => ({ path: at(p), expect: exp[n], folder: exp[n]!.folder, staged: { path: fresh[n], file: freshIds[n], sha256: sha("new"), mode: statSync(fresh[n]!).mode & 0o777 } })),
      failing((call, p) => (call === "rename" && p === fresh[0] ? denied : undefined)),
    );
    fin.go(0);
    expect(await fin.result).toBe("done");
    expect(fin.lines).toEqual([{ position: 0, kind: "error", error: denied.message, code: "EACCES" }]);
    expect([await readFile(at("a.txt"), "utf8"), await readFile(at("b.txt"), "utf8")]).toEqual(["a", "b"]);
  });

  it("answers, when start many stops at its third file, the first two with their names and folders, the third's own folders gone", async () => {
    const root = await folderWith({ "keep.txt": "k" });
    const at = (p: string) => path.join(root, p);
    // The third expects a file at a path whose folders are missing: its walk makes them, then it skips.
    const files = [
      { path: at("a/x.txt"), bytes: { mode: 0o644 }, expect: {} },
      { path: at("b/c/y.txt"), bytes: { mode: 0o644 }, expect: {} },
      { path: at("d/e/z.txt"), bytes: { mode: 0o644 }, expect: { file: { id: "1:1", sha256: sha("z") } } },
    ];
    const starts = (await ask(root, { op: "startMany", files })) as { position: number; kind: string; staged?: string; made?: { folder: string }[] }[];
    expect(starts.map((s) => [s.position, s.kind])).toEqual([
      [0, "started"],
      [1, "started"],
      [2, "skipped"],
    ]);
    expect(starts.slice(0, 2).map((s) => [path.dirname(s.staged!), s.made!.map((m) => m.folder)])).toEqual([
      [at("a"), [at("a")]],
      [at("b/c"), [at("b"), at("b/c")]],
    ]);
    expect([existsSync(at("a")), existsSync(at("b/c")), existsSync(at("d"))]).toEqual([true, true, false]);
  });

  it("refuses a new file's name at which something already is, and picks another", async () => {
    const root = await folderWith({ "a.txt": "a" });
    const taken = path.join(root, `a.txt.tachikoma-restore.${process.pid}.aaaaaaaa.tmp`);
    await writeFile(taken, "someone else's");
    const names = [Buffer.alloc(4, 0xaa), Buffer.alloc(4, 0xbb)];
    const crypto = localRequire("node:crypto") as typeof import("node:crypto");
    const random = { ...crypto, randomBytes: () => names.shift()! };
    const require = Object.assign((id: string) => (id === "node:crypto" ? random : localRequire(id)), localRequire) as NodeJS.Require;
    const starts = (await ask(root, { op: "startMany", files: [{ path: path.join(root, "a.txt"), bytes: { mode: 0o644 }, expect: await expectOf(root, path.join(root, "a.txt")) }] }, require)) as {
      staged: string;
    }[];
    expect(starts[0]!.staged).toBe(path.join(root, `a.txt.tachikoma-restore.${process.pid}.bbbbbbbb.tmp`));
    expect(await readFile(taken, "utf8")).toBe("someone else's");
  });

  it("skips, in a take given expectations, a file whose parent folder was replaced and one whose file was replaced", async () => {
    const root = await folderWith({ "sub/a.txt": "a", "two/b.txt": "b", "c.txt": "c", "d.txt": "d" });
    const at = (p: string) => path.join(root, p);
    const expected = (p: string) => ({ folder: idOf(path.dirname(at(p))), file: idOf(at(p)) });
    const expect4 = [expected("sub/a.txt"), expected("two/b.txt"), expected("c.txt"), null];
    // The file moved into a new folder given the old one's name: its identity and bytes kept.
    await rename(at("sub"), at("old"));
    await mkdir(at("sub"));
    await rename(at("old/a.txt"), at("sub/a.txt"));
    // Another file put in its place.
    await writeFile(at("two/b2.txt"), "b");
    await rename(at("two/b2.txt"), at("two/b.txt"));
    const parts: Buffer[] = [];
    const out = new Writable({
      write(chunk: Buffer, _encoding, done) {
        parts.push(chunk);
        done();
      },
    });
    const paths = ["sub/a.txt", "two/b.txt", "c.txt", "d.txt"].map(at);
    await helper({ op: "takeMany", root, paths, limit: 1000, expect: expect4 } as Request, noIgnore, localRequire, out);
    const got = records(Buffer.concat(parts));
    expect(got.taken.map((t) => [t.at, t.kind])).toEqual([
      [0, "skipped"],
      [1, "skipped"],
      [2, "file"],
      [3, "file"],
    ]);
    expect(got.end).toBe(true);
  });

  it("runs no file of the finish without its go, and stops when its input ends with files left", async () => {
    const root = await folderWith({ "a.txt": "a", "b.txt": "b" });
    const at = (p: string) => path.join(root, p);
    const exp = await Promise.all(["a.txt", "b.txt"].map((p) => expectOf(root, at(p))));
    const files = (await ask(root, { op: "startMany", files: ["a.txt", "b.txt"].map((p, n) => ({ path: at(p), bytes: { mode: 0o644 }, expect: exp[n] })) })) as {
      abs: string;
      folder: string;
      staged: string;
      mode: number;
    }[];
    const ids = files.map((s, n) => rawIn(s.staged, `new ${n}`, s.mode));
    const checks = (await ask(root, {
      op: "checkMany",
      files: files.map((s, n) => ({ path: s.abs, expect: exp[n], folder: s.folder, staged: { path: s.staged, file: ids[n], sha256: sha(`new ${n}`) }, mode: s.mode })),
    })) as { file: string; sha256: string; mode: number }[];
    const fin = finishing(
      root,
      files.map((s, n) => ({ path: s.abs, expect: exp[n], folder: s.folder, staged: { path: s.staged, file: checks[n]!.file, sha256: checks[n]!.sha256, mode: checks[n]!.mode } })),
    );
    // The input held open with no go: nothing is answered and nothing moved, for the suite's whole waiting limit.
    const end = Date.now() + RETRY_LIMIT_MS;
    while (Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
      expect([fin.lines, fin.ended(), await readFile(at("a.txt"), "utf8")]).toEqual([[], false, "a"]);
    }
    fin.go(0);
    await until(() => fin.lines.length === 1, "the first answer");
    expect([fin.lines, await readFile(at("a.txt"), "utf8"), await readFile(at("b.txt"), "utf8")]).toEqual([[{ position: 0, kind: "done" }], "new 0", "b"]);
    fin.input.end();
    expect(await fin.result).toBe("done");
    expect([fin.lines.length, await readFile(at("b.txt"), "utf8"), existsSync(files[1]!.staged)]).toEqual([1, "b", true]);
  });

  it("removes folders by path: an empty chain, not a folder holding a file, not one above the missing one, none through a link, passing over one never made", async (ctx) => {
    const root = await folderWith({ "full/f/other.txt": "o" });
    const at = (p: string) => path.join(root, p);
    for (const folder of ["keep/n1/n2", "deep/a"]) await mkdir(at(folder), { recursive: true });
    const away = tempDir("tachi-helper-away-");
    await mkdir(path.join(away, "x"));
    await folderLink(ctx, away, at("via"));
    const files = [
      { path: at("keep/n1/n2/a.txt"), missing: at("keep/n1") },
      { path: at("full/f/b.txt"), missing: at("full") },
      { path: at("never/made/c.txt"), missing: at("never") },
      { path: at("via/x/d.txt"), missing: at("via") },
      { path: at("deep/a/b/e.txt"), missing: at("deep/a") },
    ];
    expect(await ask(root, { op: "unmakeMany", files })).toBeNull();
    expect([existsSync(at("keep")), existsSync(at("keep/n1"))]).toEqual([true, false]);
    expect([existsSync(at("full/f/other.txt"))]).toEqual([true]);
    expect([existsSync(path.join(away, "x")), existsSync(at("via"))]).toEqual([true, true]);
    expect([existsSync(at("deep")), existsSync(at("deep/a"))]).toEqual([true, false]);
  });
});

// Release 12d plan, step 5: the bytes stream's job in the box, run by this process itself. Its files come with the
// request, each a new file's name and bits, by position; its input is one record per file, in order, with the take's
// marks and number form: "R" and the file's position, each piece "P" and its length first, then "Z". It answers each
// file on `out`, one JSON line with its position: made, with the file's identity and the hash of the bytes written;
// taken; not made, with the error; or failed, with the error and the file's identity when it can be read.
describe("the helper's bytes stream job, putMany (release 12d plan, step 5)", () => {
  const LIMIT = 1000;
  const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
  const idOf = (file: string) => {
    const st = statSync(file, { bigint: true });
    return `${st.dev}:${st.ino}`;
  };
  const sized = (m: string, n: number) => {
    const b = Buffer.alloc(5);
    b.write(m, 0, "latin1");
    b.writeUInt32BE(n, 1);
    return b;
  };
  const piece = (bytes: Buffer) => Buffer.concat([sized("P", bytes.length), bytes]);
  const END = Buffer.from("Z", "latin1");
  // A file's whole record, its bytes in pieces no longer than `limit`.
  const record = (at: number, body: Buffer, limit = LIMIT) => {
    const parts = [sized("R", at)];
    for (let o = 0; o < body.length; o += limit) parts.push(piece(body.subarray(o, o + limit)));
    return Buffer.concat([...parts, END]);
  };
  const pause = () => new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
  const until = async (ready: () => boolean, what: string) => {
    const limit = Date.now() + RETRY_LIMIT_MS;
    while (!ready()) {
      if (Date.now() > limit) throw new Error(`${what} did not happen`);
      await pause();
    }
  };
  // node:fs whose promise `open` fails at `at` with `fail` when given, else gives `change` the handle it opened there;
  // `seen.closed` counts that handle's closes that went through.
  const handles = (at: string, change?: (h: import("node:fs/promises").FileHandle) => void, fail?: Error) => {
    const seen = { closed: 0 };
    const real = nodeFs.promises.open as (...a: unknown[]) => Promise<import("node:fs/promises").FileHandle>;
    const promises = {
      ...nodeFs.promises,
      open: async (...args: unknown[]) => {
        if (String(args[0]) === at && fail) throw fail;
        const h = await real(...args);
        if (String(args[0]) !== at) return h;
        const close = h.close.bind(h);
        h.close = async () => {
          await close();
          seen.closed++;
        };
        change?.(h);
        return h;
      },
    };
    const fs = { ...nodeFs, promises };
    return { seen, require: Object.assign((id: string) => (id === "node:fs" ? fs : localRequire(id)), localRequire) as NodeJS.Require };
  };
  // The job run here on files named `names` in `root`: its answers, line by line, each line's length in bytes with its
  // newline, and how it ended. `input` is a held stream unless given.
  const putting = (root: string, names: string[], limit: unknown = LIMIT, require: NodeJS.Require = localRequire, input: NodeJS.ReadableStream = new PassThrough()) => {
    const files = names.map((n) => ({ path: path.join(root, n), mode: 0o644 }));
    const lines: Record<string, unknown>[] = [];
    const sizes: number[] = [];
    let held = "";
    const out = new Writable({
      write(chunk: Buffer, _encoding, done) {
        held += chunk.toString("utf8");
        for (let nl = held.indexOf("\n"); nl >= 0; nl = held.indexOf("\n")) {
          sizes.push(Buffer.byteLength(held.slice(0, nl + 1)));
          lines.push(JSON.parse(held.slice(0, nl)));
          held = held.slice(nl + 1);
        }
        done();
      },
    });
    let ended = false;
    const result = (helper({ op: "putMany", root, files, limit } as Request, noIgnore, require, out, input) as Promise<unknown>).then(
      () => "done",
      (err: NodeJS.ErrnoException) => ({ error: err.message, ...(err.code ? { code: err.code } : {}) }),
    );
    void result.finally(() => (ended = true));
    const pipe = input as PassThrough;
    pipe.on("error", () => {});
    return { at: (k: number) => files[k]!.path, lines, sizes, result, ended: () => ended, send: (b: Buffer) => pipe.write(b), end: () => pipe.end() };
  };
  // An empty file, every byte value, CRLF and LF text, and a file in several pieces.
  const bodies = [
    Buffer.alloc(0),
    Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
    Buffer.from("one\r\ntwo\nthree\r\n"),
    Buffer.from(Array.from({ length: LIMIT * 2 + 7 }, (_, i) => (i * 7) % 256)),
  ];
  const names = bodies.map((_, k) => `${k}.tmp`);
  const made = (put: { at: (k: number) => string }) => bodies.map((b, k) => ({ position: k, kind: "made", file: idOf(put.at(k)), sha256: sha(b) }));
  const NOT_A_RECORD = "putMany was sent something that is not a record";
  const ENDED_INSIDE = "putMany's input ended inside a file's record";

  it("writes the files in order, byte for byte, and answers each one's identity and hash", async () => {
    const put = putting(tempDir("tachi-helper-put-"), names);
    put.send(Buffer.concat(bodies.map((b, k) => record(k, b))));
    put.end();
    expect(await put.result).toBe("done");
    expect(put.lines).toEqual(made(put));
    for (const [k, b] of bodies.entries()) expect(await readFile(put.at(k))).toEqual(b);
  });

  it("gives the same files however the input is cut, one byte at a time included", async () => {
    const wire = Buffer.concat(bodies.map((b, k) => record(k, b)));
    for (const cut of [1, 2, 3, 5, 7, 4096]) {
      const slices: Buffer[] = [];
      for (let o = 0; o < wire.length; o += cut) slices.push(wire.subarray(o, o + cut));
      // Each slice its own chunk.
      const put = putting(tempDir("tachi-helper-put-"), names, LIMIT, localRequire, Readable.from(slices));
      expect(await put.result, `cut ${cut}`).toBe("done");
      expect(put.lines, `cut ${cut}`).toEqual(made(put));
      for (const [k, b] of bodies.entries()) expect(await readFile(put.at(k)), `cut ${cut}, file ${k}`).toEqual(b);
    }
  });

  it("refuses a size limit that is not a whole number above zero", async () => {
    for (const limit of [0, -1, 1.5, "100", Number.NaN, null]) {
      const put = putting(tempDir("tachi-helper-put-"), ["0.tmp"], limit);
      put.send(record(0, Buffer.from("a")));
      put.end();
      expect(await put.result, String(limit)).toEqual({ error: "putMany needs a size limit that is a whole number above zero" });
      expect([put.lines, existsSync(put.at(0))]).toEqual([[], false]);
    }
  });

  it("answers name taken as soon as the record starts, before the file's bytes arrive, does not touch the file there, and makes nothing more", async () => {
    const root = tempDir("tachi-helper-put-");
    await writeFile(path.join(root, "0.tmp"), "someone else's");
    const put = putting(root, ["0.tmp", "1.tmp"]);
    put.send(sized("R", 0));
    await until(() => put.lines.length > 0, "the answer");
    // The create's own error and code, as not made gives them (release 12d plan, step 7: the user's choice (b)).
    expect(put.lines).toEqual([{ position: 0, kind: "taken", error: `EEXIST: file already exists, open '${put.at(0)}'`, code: "EEXIST" }]);
    // Ended with its input still open.
    expect(await put.result).toBe("done");
    put.send(Buffer.concat([piece(Buffer.from("mine")), END, record(1, Buffer.from("b"))]));
    put.end();
    await pause();
    expect([put.lines.length, await readFile(put.at(0), "utf8"), existsSync(put.at(1))]).toEqual([1, "someone else's", false]);
  });

  it("answers name taken for a folder at the name", async () => {
    const root = tempDir("tachi-helper-put-");
    await mkdir(path.join(root, "0.tmp"));
    const put = putting(root, ["0.tmp"]);
    put.send(record(0, Buffer.from("mine")));
    put.end();
    expect(await put.result).toBe("done");
    expect(put.lines).toEqual([{ position: 0, kind: "taken", error: `EEXIST: file already exists, open '${put.at(0)}'`, code: "EEXIST" }]);
    expect([statSync(put.at(0)).isDirectory(), nodeFs.readdirSync(put.at(0))]).toEqual([true, []]);
  });

  it("answers not made, with the error and its code and no identity, when the create fails for another reason, and makes nothing more", async () => {
    const root = tempDir("tachi-helper-put-");
    const denied = errno("EACCES", "EACCES: permission denied, open '0.tmp'");
    const put = putting(root, ["0.tmp", "1.tmp"], LIMIT, handles(path.join(root, "0.tmp"), undefined, denied).require);
    put.send(sized("R", 0));
    await until(() => put.lines.length > 0, "the answer");
    expect(put.lines).toEqual([{ position: 0, kind: "notMade", error: denied.message, code: "EACCES" }]);
    expect(await put.result).toBe("done");
    put.send(Buffer.concat([piece(Buffer.from("mine")), END, record(1, Buffer.from("b"))]));
    put.end();
    await pause();
    expect([put.lines.length, existsSync(put.at(0)), existsSync(put.at(1))]).toEqual([1, false, false]);
  });

  it("cuts an error message too long for an answer line, so the line fits the limit", async () => {
    const root = tempDir("tachi-helper-put-");
    const long = errno("EACCES", `EACCES: permission denied, ${"x".repeat(5000)}`);
    const put = putting(root, ["0.tmp"], 300, handles(path.join(root, "0.tmp"), undefined, long).require);
    put.send(record(0, Buffer.from("mine"), 300));
    put.end();
    expect(await put.result).toBe("done");
    expect(put.sizes[0]).toBeLessThanOrEqual(300);
    const [answer] = put.lines as { kind: string; error: string; code: string }[];
    expect([answer!.kind, answer!.code]).toEqual(["notMade", "EACCES"]);
    expect(answer!.error.length).toBeGreaterThan(100);
    expect(long.message.startsWith(answer!.error)).toBe(true);
  });

  it("cuts an error message of multibyte characters so the whole answer line, newline included, is at most the limit in bytes", async () => {
    const root = tempDir("tachi-helper-put-");
    // Three bytes each in UTF-8.
    const long = errno("EACCES", `EACCES: ${"\u20ac".repeat(5000)}`);
    const put = putting(root, ["0.tmp"], 300, handles(path.join(root, "0.tmp"), undefined, long).require);
    put.send(record(0, Buffer.from("mine"), 300));
    put.end();
    expect(await put.result).toBe("done");
    expect(put.sizes[0]).toBeLessThanOrEqual(300);
    const [answer] = put.lines as { kind: string; error: string; code: string }[];
    expect([answer!.kind, answer!.code]).toEqual(["notMade", "EACCES"]);
    expect(long.message.startsWith(answer!.error)).toBe(true);
  });

  it("refuses a position out of order, a repeated one and a skipped one", async () => {
    const three = ["0.tmp", "1.tmp", "2.tmp"];
    const cases = [
      { wire: Buffer.concat([record(0, Buffer.from("a")), record(2, Buffer.from("c"))]), error: "position 2, expected 1", made: [0] },
      { wire: Buffer.concat([record(0, Buffer.from("a")), record(0, Buffer.from("a"))]), error: "position 0, expected 1", made: [0] },
      { wire: record(1, Buffer.from("b")), error: "position 1, expected 0", made: [] },
    ];
    for (const c of cases) {
      const put = putting(tempDir("tachi-helper-put-"), three);
      put.send(c.wire);
      put.end();
      expect(await put.result).toEqual({ error: `putMany was sent a file out of place: ${c.error}` });
      expect(put.lines.map((l) => l.position)).toEqual(c.made);
      expect([0, 1, 2].filter((k) => existsSync(put.at(k)))).toEqual(c.made);
    }
  });

  it("refuses a piece longer than the limit before reading it", async () => {
    const root = tempDir("tachi-helper-put-");
    const { seen, require } = handles(path.join(root, "0.tmp"));
    const put = putting(root, ["0.tmp"], 10, require);
    // Only the piece's mark and length: its bytes are never sent, and the input stays open.
    put.send(Buffer.concat([sized("R", 0), sized("P", 11)]));
    await until(put.ended, "the refusal");
    expect(await put.result).toEqual({ error: "putMany was sent a piece longer than its limit: 11 bytes" });
    expect([await readFile(put.at(0), "utf8"), seen.closed]).toEqual(["", 1]);
  });

  it("refuses bytes after the last file", async () => {
    const put = putting(tempDir("tachi-helper-put-"), ["0.tmp"]);
    put.send(Buffer.concat([record(0, Buffer.from("a")), Buffer.from("x")]));
    put.end();
    expect(await put.result).toEqual({ error: "putMany was sent bytes after its last file" });
    expect(put.lines.map((l) => l.kind)).toEqual(["made"]);
  });

  it("refuses an unknown mark", async () => {
    // Where a record should start.
    const between = putting(tempDir("tachi-helper-put-"), ["0.tmp"]);
    between.send(Buffer.from("X"));
    between.end();
    expect(await between.result).toEqual({ error: NOT_A_RECORD });
    expect([between.lines, existsSync(between.at(0))]).toEqual([[], false]);
    // Inside a record, where a piece or the end should come, a record's own mark included.
    for (const mark of ["X", "R"]) {
      const root = tempDir("tachi-helper-put-");
      const { seen, require } = handles(path.join(root, "0.tmp"));
      const inside = putting(root, ["0.tmp", "1.tmp"], LIMIT, require);
      inside.send(Buffer.concat([sized("R", 0), piece(Buffer.from("a")), mark === "R" ? sized("R", 1) : Buffer.from(mark)]));
      inside.end();
      expect(await inside.result, mark).toEqual({ error: NOT_A_RECORD });
      expect([seen.closed, existsSync(inside.at(1))]).toEqual([1, false]);
    }
  });

  // Garbled input inside a file's record: the file answered failed, with its identity when it can be read and none
  // when it cannot, and closed, before the job is refused, as for input that ends inside a record.
  const garbled = async (tail: Buffer, error: string) => {
    for (const readable of [true, false]) {
      const root = tempDir("tachi-helper-put-");
      const { seen, require } = handles(path.join(root, "0.tmp"), (h) => {
        if (!readable) h.stat = (() => Promise.reject(errno("EBADF"))) as typeof h.stat;
      });
      const put = putting(root, ["0.tmp", "1.tmp"], LIMIT, require);
      put.send(Buffer.concat([sized("R", 0), piece(Buffer.from("abc")), tail]));
      await until(put.ended, "the refusal");
      expect(await put.result).toEqual({ error });
      expect(put.lines).toEqual([{ position: 0, kind: "failed", error, ...(readable ? { file: idOf(put.at(0)) } : {}) }]);
      expect([seen.closed, existsSync(put.at(1))]).toEqual([1, false]);
    }
  };

  it("answers failed with the identity before refusing a piece over the limit inside a file", async () => {
    await garbled(sized("P", LIMIT + 1), `putMany was sent a piece longer than its limit: ${LIMIT + 1} bytes`);
  });

  it("answers failed with the identity before refusing an unknown mark inside a file", async () => {
    for (const tail of [Buffer.from("X"), sized("R", 1)]) await garbled(tail, NOT_A_RECORD);
  });

  // A file of three ten-byte pieces, as much of it sent as `sent` gives, its handle changed by `change`; once it is
  // answered, the rest of it and the next file are sent, and nothing more may be made or answered.
  const failing = async (change: (h: import("node:fs/promises").FileHandle) => void, sent: (body: Buffer) => Buffer) => {
    const root = tempDir("tachi-helper-put-");
    const body = Buffer.from("0123456789abcdefghijABCDEFGHIJ");
    const { seen, require } = handles(path.join(root, "0.tmp"), change);
    const put = putting(root, ["0.tmp", "1.tmp"], LIMIT, require);
    put.send(sent(body));
    await until(() => put.lines.length > 0, "the answer");
    expect(await put.result).toBe("done");
    // The rest, then the next file: nothing more is made or answered.
    put.send(Buffer.concat([piece(body.subarray(20)), END, record(1, Buffer.from("b"), 10)]));
    put.end();
    await pause();
    expect([put.lines.length, seen.closed, existsSync(put.at(1))]).toEqual([1, 1, false]);
    return { put, body };
  };
  const firstTwo = (body: Buffer) => Buffer.concat([sized("R", 0), piece(body.subarray(0, 10)), piece(body.subarray(10, 20))]);
  const whole = (body: Buffer) => record(0, body, 10);
  // The handle's writes, each given to `nth` with its count, its arguments and the real write; one it gives nothing for
  // is written as asked.
  type Write = (...a: unknown[]) => Promise<unknown>;
  const writes = (h: import("node:fs/promises").FileHandle, nth: (n: number, a: unknown[], real: Write) => Promise<unknown> | undefined) => {
    const real = h.write.bind(h) as Write;
    let n = 0;
    (h as unknown as { write: Write }).write = (...a: unknown[]) => nth(++n, a, real) ?? real(...a);
  };

  it("answers failed with the file's identity and no hash when a write fails after some bytes, with more of the file still to come, closes the file, and makes nothing more", async () => {
    const { put, body } = await failing((h) => writes(h, (n) => (n === 2 ? Promise.reject(errno("EIO")) : undefined)), firstTwo);
    expect(put.lines).toEqual([{ position: 0, kind: "failed", error: "EIO: made up", code: "EIO", file: idOf(put.at(0)) }]);
    expect(await readFile(put.at(0))).toEqual(body.subarray(0, 10));
  });

  it("answers failed with the file's identity and no hash when a write makes no progress, closes the file, and makes nothing more", async () => {
    const { put } = await failing((h) => writes(h, (n, [buffer]) => (n === 2 ? Promise.resolve({ bytesWritten: 0, buffer }) : undefined)), firstTwo);
    expect(put.lines).toEqual([{ position: 0, kind: "failed", error: "putMany could not write any more of a file", file: idOf(put.at(0)) }]);
  });

  it("answers failed with the file's identity and no hash when a flush fails, closes the file, and makes nothing more", async () => {
    const { put, body } = await failing((h) => {
      h.sync = () => Promise.reject(errno("EIO"));
    }, whole);
    expect(put.lines).toEqual([{ position: 0, kind: "failed", error: "EIO: made up", code: "EIO", file: idOf(put.at(0)) }]);
    expect(await readFile(put.at(0))).toEqual(body);
  });

  it("answers failed with the file's identity and no hash when a close fails, closes the file, and makes nothing more", async () => {
    const { put } = await failing((h) => {
      const close = h.close.bind(h);
      h.close = async () => {
        await close();
        throw errno("EIO");
      };
    }, whole);
    expect(put.lines).toEqual([{ position: 0, kind: "failed", error: "EIO: made up", code: "EIO", file: idOf(put.at(0)) }]);
  });

  it("answers failed with no identity and no hash when the write fails and the file's identity cannot be read either, closes the file, and makes nothing more", async () => {
    const { put } = await failing((h) => {
      writes(h, (n) => (n === 2 ? Promise.reject(errno("EIO")) : undefined));
      h.stat = (() => Promise.reject(errno("EBADF"))) as typeof h.stat;
    }, firstTwo);
    expect(put.lines).toEqual([{ position: 0, kind: "failed", error: "EIO: made up", code: "EIO" }]);
  });

  it("writes every byte when the system takes a piece in parts", async () => {
    const root = tempDir("tachi-helper-put-");
    const body = Buffer.from(Array.from({ length: 50 }, (_, i) => i));
    // Each write takes at most three bytes.
    const { require } = handles(path.join(root, "0.tmp"), (h) => writes(h, (_n, [buffer, offset, length, position], real) => real(buffer, offset, Math.min(length as number, 3), position)));
    const put = putting(root, ["0.tmp"], LIMIT, require);
    put.send(record(0, body, 20));
    put.end();
    expect(await put.result).toBe("done");
    expect(put.lines).toEqual([{ position: 0, kind: "made", file: idOf(put.at(0)), sha256: sha(body) }]);
    expect(await readFile(put.at(0))).toEqual(body);
  });

  it("answers failed for a file whose record the input ends inside, and makes nothing after the input ends", async () => {
    // Inside its pieces, and inside a piece's bytes.
    for (const tail of [piece(Buffer.from("abc")), Buffer.concat([sized("P", 5), Buffer.from("ab")])]) {
      const root = tempDir("tachi-helper-put-");
      const { seen, require } = handles(path.join(root, "0.tmp"));
      const put = putting(root, ["0.tmp", "1.tmp"], LIMIT, require);
      put.send(Buffer.concat([sized("R", 0), tail]));
      put.end();
      expect(await put.result).toEqual({ error: ENDED_INSIDE });
      expect(put.lines).toEqual([{ position: 0, kind: "failed", error: ENDED_INSIDE, file: idOf(put.at(0)) }]);
      expect([seen.closed, existsSync(put.at(1))]).toEqual([1, false]);
    }
    // Inside the next record's mark and position, before its file is made.
    const put = putting(tempDir("tachi-helper-put-"), ["0.tmp", "1.tmp"]);
    put.send(Buffer.concat([record(0, Buffer.from("a")), sized("R", 1).subarray(0, 3)]));
    put.end();
    expect(await put.result).toEqual({ error: ENDED_INSIDE });
    expect([put.lines.map((l) => l.kind), existsSync(put.at(1))]).toEqual([["made"], false]);
  });

  it("answers made only after the file's end mark", async () => {
    const root = tempDir("tachi-helper-put-");
    let written = 0;
    const { require } = handles(path.join(root, "0.tmp"), (h) =>
      writes(h, (_n, a, real) => real(...a).then((got) => ((written += (got as { bytesWritten: number }).bytesWritten), got))),
    );
    const put = putting(root, ["0.tmp"], LIMIT, require);
    put.send(Buffer.concat([sized("R", 0), piece(Buffer.from("abc"))]));
    await until(() => written === 3, "the write");
    await pause();
    expect(put.lines).toEqual([]);
    put.send(END);
    await until(() => put.lines.length > 0, "the answer");
    expect(put.lines).toEqual([{ position: 0, kind: "made", file: idOf(put.at(0)), sha256: sha("abc") }]);
    put.end();
    expect(await put.result).toBe("done");
  });

  it("makes no file before its own record starts", async () => {
    const put = putting(tempDir("tachi-helper-put-"), ["0.tmp", "1.tmp"]);
    put.send(Buffer.concat([sized("R", 0), piece(Buffer.from("abc"))]));
    await until(() => existsSync(put.at(0)), "the first file");
    await pause();
    expect(existsSync(put.at(1))).toBe(false);
    put.send(END);
    await until(() => put.lines.length > 0, "the first answer");
    await pause();
    expect(existsSync(put.at(1))).toBe(false);
    put.send(sized("R", 1));
    await until(() => existsSync(put.at(1)), "the second file");
    put.send(Buffer.concat([piece(Buffer.from("de")), END]));
    put.end();
    expect(await put.result).toBe("done");
    expect([await readFile(put.at(0), "utf8"), await readFile(put.at(1), "utf8")]).toEqual(["abc", "de"]);
  });
});
