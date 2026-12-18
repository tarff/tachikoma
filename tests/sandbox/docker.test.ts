import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { type DockerRun, dockerState, HostFileError, launch, lineSplitter, mergedEnv } from "../../src/sandbox/docker.js";
import { RETRY_LIMIT_MS, RETRY_PAUSE_MS, tempDir } from "../helpers.js";

// A stand-in for Docker (release 7 plan, choice 69): it records each call's arguments and gives a set answer. No file is
// written or run, and PATH is not changed.
function fakeDocker(answer: Awaited<ReturnType<DockerRun>>) {
  const calls: string[][] = [];
  const run: DockerRun = async (args) => {
    calls.push(args);
    return answer;
  };
  return { run, calls };
}

describe("dockerState", () => {
  it("asks for the server's OS, and is ready when it is Linux", async () => {
    const docker = fakeDocker({ code: 0, out: "linux\n", err: "" });
    expect(await dockerState(docker.run)).toBe("ready");
    expect(docker.calls).toEqual([["version", "--format", "{{.Server.Os}}"]]);
  });

  it("is windows when Docker is set to Windows containers (choice 78)", async () => {
    expect(await dockerState(fakeDocker({ code: 0, out: "windows\n", err: "" }).run)).toBe("windows");
  });

  it("is denied when this user is not allowed to use Docker (choice 78)", async () => {
    const err = "permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: connect: Permission Denied\n";
    expect(await dockerState(fakeDocker({ code: 1, out: "\n", err }).run)).toBe("denied");
  });

  it("is missing when no docker program is found", async () => {
    expect(await dockerState(fakeDocker("missing").run)).toBe("missing");
  });

  it("is stopped when the client cannot reach the server", async () => {
    const err = "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\n";
    const docker = fakeDocker({ code: 1, out: "\n", err });
    expect(await dockerState(docker.run)).toBe("stopped");
  });
});

// Release 9 plan, step 10 (Q1 (a)): the part of `docker` that starts a program and wires its pipes, given Node's own
// program in Docker's place, so a host file's raw bytes go to the program and its raw output to a host file.
describe("launch, the runner's raw-byte route", () => {
  // A program that copies its input to its output.
  const echo = ["-e", "process.stdin.pipe(process.stdout)"];

  it("passes a file with every byte value, larger than one stream chunk, to the program and back unchanged", async () => {
    // More than one stream chunk, by Node's own chunk size.
    const probe = createReadStream(import.meta.filename);
    const chunk = probe.readableHighWaterMark;
    probe.destroy();
    const dir = tempDir("tachi-raw-");
    const bytes = Buffer.from(Array.from({ length: chunk * 2 + 1 }, (_, i) => i % 256));
    await writeFile(path.join(dir, "in.bin"), bytes);
    const got = await launch(process.execPath, echo, { from: path.join(dir, "in.bin"), to: path.join(dir, "out.bin") });
    expect(got).toEqual({ code: 0, out: "", err: "", sha256: createHash("sha256").update(bytes).digest("hex") });
    expect(await readFile(path.join(dir, "out.bin"))).toEqual(bytes);
  });

  it("rejects with the host-file kind of error when the output file's folder is missing, and when the input cannot be read", async () => {
    const dir = tempDir("tachi-raw-");
    await writeFile(path.join(dir, "in.bin"), "x");
    const noFolder = launch(process.execPath, echo, { from: path.join(dir, "in.bin"), to: path.join(dir, "missing", "out.bin") });
    await expect(noFolder).rejects.toBeInstanceOf(HostFileError);
    await expect(noFolder).rejects.toMatchObject({ error: { code: "ENOENT" } });
    const noInput = launch(process.execPath, echo, { from: path.join(dir, "none.bin"), to: path.join(dir, "out.bin") });
    await expect(noInput).rejects.toBeInstanceOf(HostFileError);
    expect(existsSync(path.join(dir, "out.bin"))).toBe(false);
  });
});

// Release 12b plan, step 25b: the route the batched take reads its stream by, the program's output handed piece by piece
// to a reader the caller gives, the program held back while the reader is behind.
describe("launch, the reader's route", () => {
  const TOTAL = 4 * 1024 * 1024;
  const SIZE = 64 * 1024;
  // A program with far more to write than the pipes between it and this process hold. It says its process id, then,
  // after each piece has got out, the bytes it has got out so far, on stderr; it writes the next piece only then.
  const WRITER =
    `const total=${TOTAL},size=${SIZE};let out=0;process.stderr.write("pid "+process.pid+"\\n");` +
    'const next=()=>{if(out>=total)return;const b=Buffer.alloc(size,(out/size)%256);process.stdout.write(b,()=>{out+=size;process.stderr.write("out "+out+"\\n");next()})};next()';
  // A program that says its process id, writes one piece, and then stays until it is ended.
  const ENDLESS = 'process.stderr.write("pid "+process.pid+"\\n");process.stdout.write(Buffer.alloc(65536,1));setInterval(()=>{},1000)';
  const whole = Buffer.concat(Array.from({ length: TOTAL / SIZE }, (_, i) => Buffer.alloc(SIZE, i % 256)));
  // The output compared by its digest: vitest's toEqual walks 4 MB one byte at a time, about 6 s on the user's PC and
  // 13.5 s on CI's Windows machine (run 49657152686), where it took the second test past its limit.
  const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  // What the program says on stderr, as it says it. A program still there when the test ends is ended then.
  function told() {
    const said = { pid: 0, out: 0 };
    onTestFinished(() => {
      if (said.pid && alive(said.pid)) process.kill(said.pid);
    });
    let held = "";
    const data = (d: string) => {
      const lines = (held + d).split("\n");
      held = lines.pop()!;
      for (const line of lines) {
        if (line.startsWith("pid ")) said.pid = Number(line.slice(4));
        else if (line.startsWith("out ")) said.out = Number(line.slice(4));
      }
    };
    return { said, data };
  }
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const pause = () => new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
  // Waits, within the suite's own retry figures (tests/helpers.ts), until `ready` holds.
  async function until(ready: () => boolean, what: string) {
    const limit = Date.now() + RETRY_LIMIT_MS;
    while (!ready()) {
      if (Date.now() > limit) throw new Error(`${what} did not happen`);
      await pause();
    }
  }

  it("hands the reader the output's exact bytes, all of it, with no release needed when the reader keeps up", async () => {
    const { said, data } = told();
    const got: Buffer[] = [];
    const ran = await launch(process.execPath, ["-e", WRITER], { data, read: async (p) => (got.push(Buffer.from(p)), "more") });
    expect(ran).toEqual({ code: 0, out: "", err: expect.any(String) });
    expect(said.out).toBe(TOTAL);
    expect(digest(Buffer.concat(got))).toBe(digest(whole));
  });

  it("holds the program back while the reader is behind, and lets it go on once the reader catches up", async () => {
    const { said, data } = told();
    const got: Buffer[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const read = async (p: Buffer) => {
      got.push(Buffer.from(p));
      if (got.length === 1) await held;
      return "more" as const;
    };
    const running = launch(process.execPath, ["-e", WRITER], { data, read });
    await until(() => got.length === 1 && said.out > 0, "the first piece");
    // The count stops rising...
    let last = -1;
    await until(() => {
      const same = said.out === last;
      last = said.out;
      return same;
    }, "a stall");
    // ...and stays where it is for the suite's whole waiting limit, short of the whole output, the program still alive.
    const stalled = said.out;
    const end = Date.now() + RETRY_LIMIT_MS;
    while (Date.now() < end) {
      await pause();
      expect(said.out).toBe(stalled);
    }
    expect(stalled).toBeLessThan(TOTAL);
    expect(alive(said.pid)).toBe(true);
    release();
    expect(await running).toEqual({ code: 0, out: "", err: expect.any(String) });
    expect(said.out).toBe(TOTAL);
    expect(digest(Buffer.concat(got))).toBe(digest(whole));
  });

  it("ends the program when the reader's own file fails, and rejects with the host-file kind of error", async () => {
    const { said, data } = told();
    const enospc = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    const failing = launch(process.execPath, ["-e", ENDLESS], { data, read: async () => Promise.reject(enospc) });
    await expect(failing).rejects.toBeInstanceOf(HostFileError);
    await expect(failing).rejects.toMatchObject({ error: { code: "ENOSPC" } });
    expect(said.pid).toBeGreaterThan(0);
    await until(() => !alive(said.pid), "the program's end");
  });

  it("ends the program when the reader asks it to stop, and rejects with an error that is not a host file's", async () => {
    const { said, data } = told();
    const stopped = launch(process.execPath, ["-e", ENDLESS], { data, read: async () => "stop" });
    const err = await stopped.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(HostFileError);
    expect(said.pid).toBeGreaterThan(0);
    await until(() => !alive(said.pid), "the program's end");
  });
});

// The fast-merge plan, step 4: the route the batched swap's finish talks to its program by, the caller giving the
// program's input piece by piece over time while its output is handed to a reader, each side held back while the other
// is behind.
describe("launch, the caller's pieces route", () => {
  const TOTAL = 4 * 1024 * 1024;
  const SIZE = 64 * 1024;
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const pause = () => new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
  async function until(ready: () => boolean, what: string) {
    const limit = Date.now() + RETRY_LIMIT_MS;
    while (!ready()) {
      if (Date.now() > limit) throw new Error(`${what} did not happen`);
      await pause();
    }
  }

  it("hands the program the caller's pieces and the reader its output, both byte for byte", async () => {
    const probe = createReadStream(import.meta.filename);
    const chunk = probe.readableHighWaterMark;
    probe.destroy();
    const bytes = Buffer.from(Array.from({ length: chunk * 2 + 1 }, (_, i) => i % 256));
    // Pieces of uneven sizes, each given only after a turn of the event loop.
    async function* pieces() {
      for (let o = 0, n = 1; o < bytes.length; o += n, n = n * 3 + 1) {
        await new Promise((resolve) => setImmediate(resolve));
        yield bytes.subarray(o, o + n);
      }
    }
    const got: Buffer[] = [];
    const ran = await launch(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { feed: pieces(), read: async (p) => (got.push(Buffer.from(p)), "more") });
    expect(ran).toEqual({ code: 0, out: "", err: "" });
    expect(Buffer.concat(got)).toEqual(bytes);
  });

  it("holds the caller back while the program does not read, and takes the rest once it does", async () => {
    const flag = path.join(tempDir("tachi-feed-"), "read now");
    // A program that says its process id, reads nothing until the test's file is there, then counts what comes.
    const program =
      `process.stderr.write("pid "+process.pid+"\\n");const f=${JSON.stringify(flag)};let n=0;` +
      `const t=setInterval(()=>{if(!require("node:fs").existsSync(f))return;clearInterval(t);` +
      `process.stdin.on("data",(d)=>{n+=d.length}).on("end",()=>process.stderr.write("got "+n+"\\n"))},${RETRY_PAUSE_MS})`;
    let pid = 0;
    onTestFinished(() => {
      if (pid && alive(pid)) process.kill(pid);
    });
    let pulled = 0;
    async function* pieces() {
      while (pulled < TOTAL / SIZE) {
        pulled++;
        yield Buffer.alloc(SIZE, pulled % 256);
      }
    }
    const data = (d: string) => {
      const m = /pid (\d+)/.exec(d);
      if (m) pid = Number(m[1]);
    };
    const running = launch(process.execPath, ["-e", program], { feed: pieces(), data, read: async () => "more" });
    await until(() => pid > 0 && pulled > 0, "the first piece");
    // The count stops rising...
    let last = -1;
    await until(() => {
      const same = pulled === last;
      last = pulled;
      return same;
    }, "a stall");
    // ...and stays where it is for the suite's whole waiting limit, short of the whole input, the program still alive.
    const stalled = pulled;
    const end = Date.now() + RETRY_LIMIT_MS;
    while (Date.now() < end) {
      await pause();
      expect(pulled).toBe(stalled);
    }
    expect(stalled).toBeLessThan(TOTAL / SIZE);
    expect(alive(pid)).toBe(true);
    await writeFile(flag, "");
    const ran = await running;
    expect(ran).toMatchObject({ code: 0, out: "" });
    expect(ran.err).toContain(`got ${TOTAL}\n`);
    expect(pulled).toBe(TOTAL / SIZE);
  });

  it("stops the caller's pieces when the program ends early, and gives the program's own exit code and error output", async () => {
    let stopped = false;
    async function* pieces() {
      try {
        for (;;) {
          yield Buffer.alloc(1024, 7);
          await pause();
        }
      } finally {
        stopped = true;
      }
    }
    const ran = await launch(process.execPath, ["-e", 'process.stderr.write("done early");process.exit(3)'], { feed: pieces(), read: async () => "more" });
    expect(ran).toEqual({ code: 3, out: "", err: "done early" });
    await until(() => stopped, "the caller's stop");
  });
});

// Release 12c plan, step 12: variables for the started program itself, on top of the environment commands get, so a
// caller can pass `-e NAME` with no value in the arguments (A4); and its ordinary and error output received apart, as they
// arrive, `data` still getting both. Node's own program stands in for Docker. The program is given only PATH, SystemRoot
// and the made-up variable (answer 31): the test's environment is swapped for that short list while launch starts it.
describe("launch, a variable by name and output in two streams", () => {
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  function started<T>(start: () => T): T {
    const saved = process.env;
    process.env = { PATH: path.dirname(process.execPath), ...(saved.SystemRoot !== undefined && { SystemRoot: saved.SystemRoot }) };
    try {
      return start();
    } finally {
      process.env = saved;
    }
  }

  it("gives the program a variable it is given, which is in no argument, even one commands never get", async () => {
    const value = "made-up-value-not-a-key";
    // The program says only the variable's hash, so a failure never shows it.
    const args = ["-e", 'process.stdout.write(require("node:crypto").createHash("sha256").update(process.env.ANTHROPIC_API_KEY ?? "").digest("hex"))'];
    const got = await started(() => launch(process.execPath, args, { env: { ANTHROPIC_API_KEY: value } }));
    expect(got.out).toBe(hash(value));
    expect(args.some((a) => a.includes(value))).toBe(false);
  });

  it("hands ordinary and error output to their own receivers as they arrive, and data still gets both", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const data: string[] = [];
    const program = 'process.stdout.write("to out");process.stderr.write("to err")';
    const got = await started(() =>
      launch(process.execPath, ["-e", program], { stdout: (t) => out.push(t), stderr: (t) => err.push(t), data: (t) => data.push(t) }),
    );
    expect(out.join("")).toBe("to out");
    expect(err.join("")).toBe("to err");
    expect([...data].sort()).toEqual(["to err", "to out"]);
    expect(got).toEqual({ code: 0, out: "to out", err: "to err" });
  });
});

// Answer 35: a variable given to the runner replaces the one of the same name; on Windows, where names are one variable
// whatever their letter case, also one spelled otherwise, so the program never gets both `Path` and `PATH`. Only names
// are compared, never values shown.
describe("mergedEnv", () => {
  const base = { PATH: "made-up-path", Other: "made-up-other" };

  it("replaces a variable whose name differs only in letter case on Windows", () => {
    const got = mergedEnv(base, { Path: "made-up-given" }, "win32");
    expect(Object.keys(got).sort()).toEqual(["Other", "Path"]);
    expect(got.Path === "made-up-given").toBe(true);
  });

  it("keeps both spellings elsewhere, where they are two variables", () => {
    expect(Object.keys(mergedEnv(base, { Path: "made-up-given" }, "linux")).sort()).toEqual(["Other", "PATH", "Path"]);
  });

  it("replaces the same name on every system, and gives the environment as it was without variables", () => {
    for (const platform of ["win32", "linux"] as const) {
      const got = mergedEnv(base, { PATH: "made-up-given" }, platform);
      expect(Object.keys(got).sort()).toEqual(["Other", "PATH"]);
      expect(got.PATH === "made-up-given").toBe(true);
      expect(mergedEnv(base, undefined, platform)).toBe(base);
    }
  });
});

describe("lineSplitter", () => {
  it("gives each whole line as it comes, then what is left at the end", () => {
    const lines: string[] = [];
    const split = lineSplitter((line) => lines.push(line));
    split.add("#1 [internal] load");
    split.add(" build definition\r\n#2 done\n\n#3 ");
    expect(lines).toEqual(["#1 [internal] load build definition", "#2 done", ""]);
    split.add("last");
    split.end();
    expect(lines).toEqual(["#1 [internal] load build definition", "#2 done", "", "#3 last"]);
  });

  it("gives nothing at the end when the output ended with a new line", () => {
    const lines: string[] = [];
    const split = lineSplitter((line) => lines.push(line));
    split.add("one\n");
    split.end();
    expect(lines).toEqual(["one"]);
  });
});
