import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { tryLock, withLock, withLockOnce } from "../../src/auth/lock.js";
import { tempDir } from "../helpers.js";

const lockUrl = pathToFileURL(path.resolve("src/auth/lock.ts")).href;

// Runs TypeScript in a separate Node process, as a second Tachikoma would be.
function run(dir: string, name: string, source: string): { done: Promise<number | null>; output: () => string; kill: () => void } {
  const file = path.join(dir, `${name}.mts`);
  writeFileSync(file, `import { withLock } from ${JSON.stringify(lockUrl)};\n${source}`);
  const child = spawn(process.execPath, ["--import", "tsx", file], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  return { done: new Promise((resolve) => child.on("close", resolve)), output: () => out, kill: () => child.kill("SIGKILL") };
}

describe("withLock", () => {
  it("lets one process at a time in", async () => {
    const dir = tempDir("tachi-lock-");
    const lock = JSON.stringify(path.join(dir, "login.lock"));
    const log = JSON.stringify(path.join(dir, "log"));
    const workers = ["a", "b", "c"].map((tag) =>
      run(
        dir,
        tag,
        `import { appendFileSync } from "node:fs";
await withLock(${lock}, async () => {
  appendFileSync(${log}, "${tag} in\\n");
  await new Promise((r) => setTimeout(r, 300));
  appendFileSync(${log}, "${tag} out\\n");
});`,
      ),
    );
    expect(await Promise.all(workers.map((w) => w.done))).toEqual([0, 0, 0]);
    const lines = readFileSync(path.join(dir, "log"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(6);
    for (let i = 0; i < 6; i += 2) expect(lines[i + 1]).toBe(lines[i]!.replace(" in", " out"));
    expect(existsSync(path.join(dir, "login.lock"))).toBe(false);
  }, 30_000);

  it("queues calls within one process", async () => {
    const file = path.join(tempDir("tachi-lock-"), "login.lock");
    const order: string[] = [];
    const step = (tag: string) =>
      withLock(file, async () => {
        order.push(`${tag} in`);
        await new Promise((r) => setTimeout(r, 20));
        order.push(`${tag} out`);
      });
    await Promise.all([step("a"), step("b")]);
    expect(order).toEqual(["a in", "a out", "b in", "b out"]);
  });

  it("is released when the work fails", async () => {
    const file = path.join(tempDir("tachi-lock-"), "login.lock");
    await expect(withLock(file, () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await withLock(file, async () => "next")).toBe("next");
  });

  it("takes over a lock whose owner is no longer running", async () => {
    const file = path.join(tempDir("tachi-lock-"), "login.lock");
    const gone = spawn(process.execPath, ["-e", ""]);
    await new Promise((r) => gone.on("close", r));
    writeFileSync(file, String(gone.pid));
    expect(await withLock(file, async () => "taken")).toBe("taken");
  });

  it("takes over a lock made before the computer last started, whatever process has its pid now", async () => {
    const file = path.join(tempDir("tachi-lock-"), "login.lock");
    writeFileSync(file, String(process.ppid)); // running, and not this process
    const boot = Date.now() / 1000 - uptime();
    utimesSync(file, boot - 1, boot - 1);
    let waited = false;
    expect(await withLock(file, async () => "taken", () => (waited = true))).toBe("taken");
    expect(waited).toBe(false);
  });

  // A backup or antivirus program can hold a leftover lock open, so that it cannot be removed yet.
  it.runIf(process.platform === "win32")("waits without blocking while another program holds a leftover lock open", async () => {
    const file = path.join(tempDir("tachi-lock-"), "login.lock");
    const gone = spawn(process.execPath, ["-e", ""]);
    await new Promise((r) => gone.on("close", r));
    writeFileSync(file, String(gone.pid));
    const holder = spawn("powershell.exe", ["-NoProfile", "-Command", `$f = [IO.File]::Open('${file}', 'Open', 'Read', 'Read'); 'open'; Start-Sleep -Seconds 2; $f.Close()`]);
    let out = "";
    holder.stdout.on("data", (d) => (out += d));
    while (!out.includes("open")) await new Promise((r) => setTimeout(r, 20));
    const mine = withLock(file, async () => "taken");
    const start = Date.now();
    await new Promise((r) => setTimeout(r, 100));
    expect(Date.now() - start).toBeLessThan(1_000); // not held up for the program's 2 s
    expect(await mine).toBe("taken");
  }, 30_000);

  it("leaves a lock that another process took over in the meantime", async () => {
    const file = path.join(tempDir("tachi-lock-"), "login.lock");
    await withLock(file, async () => writeFileSync(file, String(process.ppid)));
    expect(readFileSync(file, "utf8")).toBe(String(process.ppid));
  });

  it("takes over a lock with no pid in it", async () => {
    const file = path.join(tempDir("tachi-lock-"), "login.lock");
    writeFileSync(file, "");
    expect(await withLock(file, async () => "taken")).toBe("taken");
  });

  it("goes on when the owner it waits for is killed outright, which changes nothing in the folder", async () => {
    const dir = tempDir("tachi-lock-");
    const file = path.join(dir, "login.lock");
    const owner = run(dir, "owner", `await withLock(${JSON.stringify(file)}, async () => {
  console.log("held");
  setInterval(() => {}, 1000);
  await new Promise(() => {});
});`);
    while (!owner.output().includes("held")) await new Promise((r) => setTimeout(r, 20));
    let waiting = false;
    const mine = withLock(file, async () => "in", () => (waiting = true));
    while (!waiting) await new Promise((r) => setTimeout(r, 20));
    owner.kill(); // no exit handler runs, so the lock file stays
    await owner.done;
    expect(existsSync(file)).toBe(true);
    expect(await mine).toBe("in");
  }, 30_000);

  it("stops waiting when cancelled, in this process's queue and behind another process", async () => {
    const dir = tempDir("tachi-lock-");
    const file = path.join(dir, "login.lock");
    let release!: () => void;
    let firstDone = false;
    const first = withLock(file, () => new Promise<void>((r) => (release = r)).then(() => void (firstDone = true)));
    const queued = new AbortController();
    const second = withLock(file, async () => "second", undefined, queued.signal);
    // The cancelled call's place in the queue still waits for the first.
    const third = withLock(file, async () => (firstDone ? "third" : "third, while the first held the lock"));
    queued.abort();
    await expect(second).rejects.toThrow("aborted");
    release();
    await first;
    expect(await third).toBe("third");

    const owner = run(dir, "owner", `await withLock(${JSON.stringify(file)}, async () => {
  console.log("held");
  setInterval(() => {}, 1000);
  await new Promise(() => {});
});`);
    while (!owner.output().includes("held")) await new Promise((r) => setTimeout(r, 20));
    const behind = new AbortController();
    let waiting = false;
    const mine = withLock(file, async () => "in", () => (waiting = true), behind.signal);
    while (!waiting) await new Promise((r) => setTimeout(r, 20));
    behind.abort();
    await expect(mine).rejects.toThrow("aborted");
    owner.kill();
    await owner.done;
  }, 30_000);

  it("waits for a running owner, says which, and goes on when it is released", async () => {
    const dir = tempDir("tachi-lock-");
    const file = path.join(dir, "login.lock");
    let release!: () => void;
    const first = withLock(file, () => new Promise<void>((r) => (release = r)));
    while (!existsSync(file)) await new Promise((r) => setTimeout(r, 10));
    const other = run(dir, "other", `await withLock(${JSON.stringify(file)}, async () => console.log("got it"), (pid) => console.log("waiting for " + pid));`);
    while (!other.output().includes("waiting")) await new Promise((r) => setTimeout(r, 20));
    expect(other.output().trim()).toBe(`waiting for ${process.pid}`);
    const released = Date.now();
    release();
    await first;
    while (!other.output().includes("got it")) await new Promise((r) => setTimeout(r, 20));
    // Woken by the release itself: the 5 s recheck alone would take most of 5 s here.
    expect(Date.now() - released).toBeLessThan(2_500);
    expect(await other.done).toBe(0);
  }, 30_000);
});

// Release 8a plan, Task 4 (choice 8): the open-session lock, taken at once or not at all. Each lock is two levels inside
// a fresh temporary folder (plan, "Rules for every task"), removed when the case ends.
describe("tryLock", () => {
  async function lockFile() {
    const top = tempDir("tachi-lock-");
    const dir = path.join(top, "data", "sessions");
    mkdirSync(dir, { recursive: true });
    return path.join(dir, "s1.lock");
  }

  it("is taken once, until it is released", async () => {
    const file = await lockFile();
    const release = tryLock(file);
    expect(release).not.toBeNull();
    expect(readFileSync(file, "utf8")).toBe(String(process.pid));
    expect(tryLock(file)).toBeNull();
    release!();
    expect(existsSync(file)).toBe(false);
    const again = tryLock(file);
    expect(again).not.toBeNull();
    again!();
  });

  it("is released once: an old release leaves the lock taken since standing", async () => {
    const file = await lockFile();
    const first = tryLock(file)!;
    first();
    const second = tryLock(file);
    expect(second).not.toBeNull();
    first();
    expect(readFileSync(file, "utf8")).toBe(String(process.pid));
    expect(tryLock(file)).toBeNull();
    second!();
    expect(existsSync(file)).toBe(false);
  });

  it("is not taken while another process holds it, and does not wait", async () => {
    const file = await lockFile();
    // A plain Node process writes the lock as tryLock does, its pid in it, and holds it until its input ends.
    const holder = 'require("fs").writeFileSync(process.argv[1], String(process.pid), { flag: "wx" }); console.log("held"); process.stdin.resume();';
    const child = spawn(process.execPath, ["-e", holder, file], { stdio: ["pipe", "pipe", "inherit"] });
    const ended = new Promise((r) => child.on("close", r));
    await new Promise<void>((resolve) => child.stdout.on("data", (d) => String(d).includes("held") && resolve()));
    try {
      expect(tryLock(file)).toBeNull();
      expect(readFileSync(file, "utf8")).toBe(String(child.pid));
    } finally {
      child.stdin.end();
      await ended;
    }
  }, 15_000);

  it("takes a lock whose pid is no longer running", async () => {
    const file = await lockFile();
    const gone = spawn(process.execPath, ["-e", ""]);
    await new Promise((r) => gone.on("close", r));
    writeFileSync(file, String(gone.pid));
    const release = tryLock(file);
    expect(release).not.toBeNull();
    expect(readFileSync(file, "utf8")).toBe(String(process.pid));
    release!();
  });

  // Release 13a, step 16's review: a waiter of the same process took such a lock's own pid for an earlier process's.
  // A waiter's first try comes before the event loop's next turn, so after one turn it is in, or waits.
  const turn = () => new Promise((r) => setImmediate(r));
  const holders: Record<string, (file: string) => () => void> = {
    tryLock: (file) => tryLock(file)!,
    withLockOnce: (file) => {
      let letGo!: () => void;
      void withLockOnce(file, () => new Promise<void>((r) => (letGo = r)));
      return letGo;
    },
  };
  for (const [name, hold] of Object.entries(holders)) {
    it(`a lock held through ${name} makes withLock in the same process wait, nothing said, and go in once it is let go`, async () => {
      const file = await lockFile();
      const letGo = hold(file);
      const seen: string[] = [];
      const waiter = withLock(file, async () => void seen.push(`in, held by ${readFileSync(file, "utf8")}`), (pid) => seen.push(`waits for ${pid}`));
      await turn();
      expect([seen, readFileSync(file, "utf8"), tryLock(file)]).toEqual([[], String(process.pid), null]);
      const released = Date.now();
      letGo();
      await waiter;
      expect(seen).toEqual([`in, held by ${process.pid}`]);
      // Woken by the release itself: the 5 s recheck alone would take most of 5 s here.
      expect(Date.now() - released).toBeLessThan(2_500);
      expect(existsSync(file)).toBe(false);
    }, 15_000);
  }

  it("a waiter behind a lock held in the same process stops when cancelled, the lock left with its holder", async () => {
    const file = await lockFile();
    const letGo = tryLock(file)!;
    const stop = new AbortController();
    const waiter = withLock(file, async () => "in", undefined, stop.signal);
    await turn();
    stop.abort();
    await expect(waiter).rejects.toThrow("aborted");
    expect([readFileSync(file, "utf8"), tryLock(file)]).toEqual([String(process.pid), null]);
    letGo();
    expect(existsSync(file)).toBe(false);
    expect(await withLock(file, async () => "next")).toBe("next");
  });

  it("a lock with this process's pid that it does not hold, left by an earlier process, is taken over by each way", async () => {
    const file = await lockFile();
    const left = () => writeFileSync(file, String(process.pid));
    let waited = false;
    left();
    expect(await withLock(file, async () => "taken", () => (waited = true))).toBe("taken");
    left();
    expect(await withLockOnce(file, async () => "taken")).toBe("taken");
    left();
    const release = tryLock(file);
    expect([release === null, waited]).toEqual([false, false]);
    release!();
    expect(existsSync(file)).toBe(false);
  });
});
