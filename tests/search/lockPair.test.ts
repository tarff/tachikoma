import { spawn, type ChildProcessByStdio } from "node:child_process";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { tryLock, type OsLock } from "../../src/memory/oslock.js";
import { tempDir } from "../helpers.js";

// Release 11, step 3: the build lock is taken by search's Python process while it writes an index (plan 2b item 5) and
// by Tachikoma's own code where it writes itself, so Python's built-in SQLite and Node's must shut each other out on
// the same lock file, and a holder that is killed must let it go. Run where TACHI_TEST_SEARCH_PYTHON names a Python
// with numpy (the local test env, or CI's); skipped elsewhere, unless TACHI_TEST_SEARCH_REQUIRED is set, which makes
// a missing Python a failure.
const python = process.env.TACHI_TEST_SEARCH_PYTHON;
const PY_HOLDER = path.resolve("tests/search/py/killed_writer.py");
const NODE_HOLDER = path.resolve("tests/memory/oslock-child.ts");
const NAME = "save"; // a lock name that exists now; step 7 adds "build"

type Child = ChildProcessByStdio<Writable, Readable, Readable>;

const children: Child[] = [];
const locks: OsLock[] = [];

afterEach(async () => {
  for (const lock of locks.splice(0)) lock.release();
  await Promise.all(
    children.splice(0).map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const closed = new Promise((resolve) => child.on("close", resolve));
      child.kill("SIGKILL");
      await closed;
    }),
  );
});

// A second process holding the lock, as tests/memory/oslock.test.ts starts one. `next` gives its next line of output.
function start(command: string, args: string[]) {
  const child = spawn(command, args, { stdio: "pipe" });
  children.push(child);
  const lines: string[] = [];
  const waiting: ((line: string) => void)[] = [];
  let rest = "";
  let errors = "";
  child.stdout.on("data", (d) => {
    rest += d;
    for (let at = rest.indexOf("\n"); at >= 0; at = rest.indexOf("\n")) {
      const line = rest.slice(0, at).replace(/\r$/, "");
      rest = rest.slice(at + 1);
      const wake = waiting.shift();
      if (wake) wake(line);
      else lines.push(line);
    }
  });
  child.stderr.on("data", (d) => (errors += d));
  const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
  return {
    child,
    closed,
    next: () =>
      lines.length
        ? Promise.resolve(lines.shift()!)
        : new Promise<string>((resolve, reject) => {
            waiting.push(resolve);
            void closed.then((code) => reject(new Error(`exited ${code}; stderr: ${errors}`)));
          }),
  };
}

// `-B`: no __pycache__ beside search/code_search.py, which the package would otherwise take in.
const pythonHolder = (dir: string) =>
  start(python!, ["-I", "-B", PY_HOLDER, "hold", dir, path.join(dir, `${NAME}.lock`), "0"]);
const nodeHolder = (dir: string) => start(process.execPath, ["--import", "tsx", NODE_HOLDER, "hold", dir, NAME]);

const take = (dir: string) => {
  const lock = tryLock(dir, NAME);
  if (lock) locks.push(lock);
  return lock;
};

describe.skipIf(!python && !process.env.TACHI_TEST_SEARCH_REQUIRED)("the build lock, between Python and Node", () => {
  beforeAll(() => {
    if (!python) throw new Error("TACHI_TEST_SEARCH_REQUIRED is set, but TACHI_TEST_SEARCH_PYTHON names no Python");
  });

  it("refuses Node while Python holds it, and lets Node in once Python lets go", async () => {
    const dir = tempDir("tachi-lockpair-");
    const holder = pythonHolder(dir);
    expect(await holder.next()).toBe("took");
    expect(take(dir)).toBeNull();
    holder.child.stdin.write("release\n");
    expect(await holder.next()).toBe("released");
    expect(take(dir)).not.toBeNull();
  });

  it("refuses Python while Node holds it, and lets Python in once Node lets go", async () => {
    const dir = tempDir("tachi-lockpair-");
    const lock = take(dir)!;
    expect(lock).not.toBeNull();
    expect(await pythonHolder(dir).next()).toBe("busy");
    lock.release();
    expect(await pythonHolder(dir).next()).toBe("took");
  });

  it("lets Node in once the Python holder is killed outright", async () => {
    const dir = tempDir("tachi-lockpair-");
    const holder = pythonHolder(dir);
    expect(await holder.next()).toBe("took");
    expect(take(dir)).toBeNull();
    holder.child.kill("SIGKILL");
    await holder.closed;
    expect(take(dir)).not.toBeNull();
  });

  it("lets Python in once the Node holder is killed outright", async () => {
    const dir = tempDir("tachi-lockpair-");
    const holder = nodeHolder(dir);
    expect(await holder.next()).toBe("took");
    expect(await pythonHolder(dir).next()).toBe("busy");
    holder.child.kill("SIGKILL");
    await holder.closed;
    expect(await pythonHolder(dir).next()).toBe("took");
  });
});
