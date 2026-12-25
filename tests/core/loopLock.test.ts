import { spawn, type ChildProcessByStdio } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  lockFolder,
  loopsDir,
  makeAndTake,
  readHolder,
  recordFolder,
  roundFolder,
  roundLockFolder,
  take,
  waitForRound,
  writeHolder,
} from "../../src/core/loopLock.js";
import { type Holder, inUse } from "../../src/core/loopText.js";
import { sessionsDir } from "../../src/core/sessions.js";
import { FIGURES } from "../../src/memory/hub.js";
import type { OsLock } from "../../src/memory/oslock.js";
import { tempDir } from "../helpers.js";

// The real sleep, its calls kept, so the test of the wait sees how long each one was asked to be.
vi.mock("node:timers/promises", async (original) => {
  const real = await original<typeof import("node:timers/promises")>();
  return { ...real, setTimeout: vi.fn(real.setTimeout) };
});

const CHILD = path.resolve("tests/core/loopLock-child.ts");

type Child = ChildProcessByStdio<Writable, Readable, Readable>;

// Everything a test started or took, stopped or let go after it, whether it passed or not.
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

// An answer in one word; a lock taken is let go after the test.
function word(got: OsLock | string): string {
  if (typeof got === "string") return got;
  locks.push(got);
  return "took";
}

// A second process, as another Tachikoma would be: it tries once the file `go` is there. `next` gives its next line.
function start(mode: "take" | "make", folder: string, go: string, what?: Holder["what"]) {
  const child = spawn(process.execPath, ["--import", "tsx", CHILD, mode, folder, go, ...(what ? [what] : [])], { stdio: "pipe" });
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

// A process that holds the lock in `folder`, which it made.
async function holder(folder: string, what?: Holder["what"]) {
  const go = path.join(tempDir("tachi-looplock-go-"), "go");
  writeFileSync(go, "");
  const held = start("make", folder, go, what);
  expect(await held.next()).toBe("ready");
  expect(await held.next()).toBe("took");
  return held;
}

// Two processes that both wait for one file, then try together. Now and then both are refused (the plan's R1), so what
// is looked for is that never both take it, a taker holding it until both have answered, and that once any taker has let
// go, by exiting, a new try takes it.
async function neverBoth(mode: "take" | "make", folder: string): Promise<void> {
  const go = path.join(tempDir("tachi-looplock-go-"), "go");
  const both = [start(mode, folder, go), start(mode, folder, go)];
  for (const one of both) expect(await one.next()).toBe("ready");
  writeFileSync(go, "");
  const answers = await Promise.all(both.map((one) => one.next()));
  expect(["busy,busy", "busy,took"]).toContain([...answers].sort().join());
  for (const [i, one] of both.entries()) {
    if (answers[i] === "took") one.child.stdin.write("exit\n");
    await one.closed;
  }
  expect(word(take(folder))).toBe("took");
}

const newFolder = () => path.join(tempDir("tachi-looplock-"), "locks", "a-loop");

describe("where a loop's things are", () => {
  it("keeps a loop's record under its project, named as the project's sessions folder is", () => {
    const [root, data] = [tempDir("tachi-looplock-"), tempDir("tachi-looplock-")];
    const loops = loopsDir(root, data);
    expect(loops).toBe(path.join(data, "loops", path.basename(sessionsDir(root, data))));
    expect(recordFolder(loops, "l1")).toBe(path.join(loops, "l1"));
    expect(roundFolder(loops, "l1", "r1")).toBe(path.join(loops, "l1", "rounds", "r1"));
  });

  it("keeps the locks beside the records, never inside one", () => {
    expect(lockFolder("loops", "l1")).toBe(path.join("loops", "locks", "l1"));
    expect(roundLockFolder("loops", "l1", "r1")).toBe(path.join("loops", "locks", "l1", "rounds", "r1"));
  });
});

describe("taking a loop's lock", () => {
  it("is busy while another process holds it, and taken once that process is killed outright", async () => {
    const folder = newFolder();
    const held = await holder(folder);
    expect(word(take(folder))).toBe("busy");
    expect(word(makeAndTake(folder))).toBe("busy");
    held.child.kill("SIGKILL");
    await held.closed;
    expect(word(take(folder))).toBe("took");
  });

  it("never goes to both of two processes that try together after the holder was killed, and can be taken after them", async () => {
    const folder = newFolder();
    const held = await holder(folder);
    held.child.kill("SIGKILL");
    await held.closed;
    await neverBoth("take", folder);
  });

  it("never goes to both of two processes that make the missing folder together, and can be taken after them", async () => {
    await neverBoth("make", newFolder());
  });

  it("answers missing to a round whose folder is not there, and makes none", () => {
    const folder = newFolder();
    expect(word(take(folder))).toBe("missing");
    expect(existsSync(path.dirname(folder))).toBe(false);
  });

  it("makes the folder for everyone else, and leaves the lock's file there when it is let go", () => {
    const folder = newFolder();
    const lock = makeAndTake(folder);
    expect(word(lock)).toBe("took");
    (lock as OsLock).release();
    expect(readdirSync(folder)).toEqual(["use.lock"]);
    expect(word(take(folder))).toBe("took");
  });

  it("throws any other error, never calling it busy or missing", () => {
    const folder = newFolder();
    mkdirSync(path.join(folder, "use.lock"), { recursive: true }); // a folder where the lock's file goes
    expect(() => take(folder)).toThrow("unable to open database file");
    expect(() => makeAndTake(folder)).toThrow("unable to open database file");
  });
});

describe("a lock's file that is read-only", () => {
  // SQLite then opens it for reading only, and two processes would each be given the lock.
  it("gives the lock to nobody, throwing the file's own error, and leaves it free", async () => {
    const folder = newFolder();
    (makeAndTake(folder) as OsLock).release();
    const file = path.join(folder, "use.lock");
    const mode = statSync(file).mode;
    const said = (err: unknown) => String(err);
    const attempt = (how: typeof take) => {
      try {
        return word(how(folder));
      } catch (err) {
        return said(err);
      }
    };
    chmodSync(file, 0o444);
    try {
      const go = path.join(tempDir("tachi-looplock-go-"), "go");
      writeFileSync(go, "");
      const other = start("take", folder, go);
      expect(await other.next()).toBe("ready");
      const answers = [await other.next().catch(said), attempt(take), attempt(makeAndTake)];
      const refused = expect.stringMatching(/(EPERM|EACCES).*access/);
      expect(answers).toEqual([refused, refused, refused]);
    } finally {
      chmodSync(file, mode);
    }
    expect(word(take(folder))).toBe("took");
  });
});

describe("waiting for a round's lock", () => {
  it("takes it once the holder exits, trying again at the lock's own interval", async () => {
    const folder = newFolder();
    const held = await holder(folder);
    vi.mocked(sleep).mockClear();
    // The first try is made before the call returns, so it was refused by the process that still runs.
    const wait = waitForRound(folder, new AbortController().signal);
    expect(vi.mocked(sleep).mock.calls.map(([ms]) => ms)).toEqual([FIGURES.lockRetry]);
    held.child.stdin.write("exit\n");
    expect(word(await wait)).toBe("took");
    expect(new Set(vi.mocked(sleep).mock.calls.map(([ms]) => ms))).toEqual(new Set([FIGURES.lockRetry]));
  });

  it("stops on its signal while the lock is still held", async () => {
    const folder = newFolder();
    const held = await holder(folder);
    const stop = new AbortController();
    const wait = waitForRound(folder, stop.signal);
    stop.abort();
    expect(await wait).toBe("stopped");
    expect(held.child.exitCode).toBeNull();
    expect(word(take(folder))).toBe("busy");
  });

  it("takes nothing when its signal has fired already", async () => {
    const folder = newFolder();
    expect(await waitForRound(folder, AbortSignal.abort())).toBe("stopped");
    expect(existsSync(folder)).toBe(false);
  });

  it("makes the folder when it is missing", async () => {
    expect(word(await waitForRound(newFolder(), new AbortController().signal))).toBe("took");
  });
});

describe("the holder's note", () => {
  it.each(["a running loop", "an open session", "a review"] as const)("names the process that holds the lock as %s", async (what) => {
    const folder = newFolder();
    const held = await holder(folder, what);
    expect(readHolder(folder)).toEqual({ pid: held.child.pid, what });
    expect(inUse(readHolder(folder))).toBe(`in use by process ${held.child.pid} (${what})`);
  });

  it("is not trusted once its process is dead", async () => {
    const folder = newFolder();
    const held = await holder(folder, "a running loop");
    held.child.kill("SIGKILL");
    await held.closed;
    expect(readdirSync(folder)).toContain("holder.json");
    expect(inUse(readHolder(folder))).toBe("in use by another Tachikoma process");
  });

  it("is not there when none was written", () => {
    const folder = newFolder();
    expect(inUse(readHolder(folder))).toBe("in use by another Tachikoma process");
    mkdirSync(folder, { recursive: true });
    expect(inUse(readHolder(folder))).toBe("in use by another Tachikoma process");
  });

  it("is replaced whole by the next holder's, with no temporary file left", () => {
    const folder = newFolder();
    mkdirSync(folder, { recursive: true });
    writeHolder(folder, "a running loop");
    writeHolder(folder, "a review");
    expect(readHolder(folder)).toEqual({ pid: process.pid, what: "a review" });
    expect(readdirSync(folder)).toEqual(["holder.json"]);
  });

  it("is emptied by a holder that lets go and stays running, so the next one is not taken for it", async () => {
    const folder = newFolder();
    const lock = makeAndTake(folder);
    expect(word(lock)).toBe("took");
    writeHolder(folder, "an open session");
    expect(readHolder(folder)).toEqual({ pid: process.pid, what: "an open session" });
    writeHolder(folder);
    (lock as OsLock).release();
    await holder(folder); // it leaves no note
    expect(word(take(folder))).toBe("busy");
    expect(inUse(readHolder(folder))).toBe("in use by another Tachikoma process");
    expect(readFileSync(path.join(folder, "holder.json"), "utf8")).toBe("{}");
  });

  it.each(["", "{", "null", '{"pid":0,"what":"a review"}', `{"pid":${process.pid},"what":"something else"}`])(
    "is ignored when it does not read as one: %s",
    (text) => {
      const folder = newFolder();
      mkdirSync(folder, { recursive: true });
      writeFileSync(path.join(folder, "holder.json"), text);
      expect(readHolder(folder)).toBeUndefined();
    },
  );

  it("does not stop the holder when it cannot be written", () => {
    const folder = newFolder();
    mkdirSync(path.join(folder, "holder.json"), { recursive: true }); // a folder where the note goes
    expect(() => writeHolder(folder, "a running loop")).not.toThrow();
    expect(readHolder(folder)).toBeUndefined();
  });
});
