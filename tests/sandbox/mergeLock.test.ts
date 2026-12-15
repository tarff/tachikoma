import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { symlink } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { inMergeLock, mergeLockFile } from "../../src/sandbox/mergeLock.js";
import { shortName, tempDir } from "../helpers.js";

// Release 12b plan, step 14 (A6): one writer into a folder at a time, by a lock file in the data folder named for the
// folder, never a file inside it.

const tick = () => new Promise((r) => setTimeout(r, 50));

// A test's own data folder and a folder to write into, both in the test's own folder, by their real names.
function world() {
  const dir = realpathSync.native(tempDir("tachi-mlock-"));
  const data = path.join(dir, "data");
  const folder = path.join(dir, "project");
  mkdirSync(folder);
  return { dir, data, folder };
}

// A promise and the call that settles it, for holding a lock until the test lets it go.
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

describe("the merge lock (release 12b plan, step 14)", () => {
  it("is a file in the data folder's merge-locks, never inside the folder it is for", async () => {
    const w = world();
    const file = mergeLockFile(w.folder, w.data);
    expect(path.dirname(file)).toBe(path.join(w.data, "merge-locks"));
    expect(path.basename(file)).toMatch(/^[0-9a-f]{64}\.lock$/);
    let inside: string[] = [];
    await inMergeLock(w.folder, async () => void (inside = readdirSync(path.join(w.data, "merge-locks"))), { data: w.data });
    expect(inside).toContain(path.basename(file));
    expect(readdirSync(w.folder)).toEqual([]);
  });

  it("lets two holders of one folder's lock run one after the other", async () => {
    const w = world();
    const order: string[] = [];
    const first = gate();
    const a = inMergeLock(w.folder, async () => {
      order.push("first in");
      await first.opened;
      order.push("first out");
    }, { data: w.data });
    await tick();
    const b = inMergeLock(w.folder, async () => void order.push("second in"), { data: w.data });
    await tick();
    expect(order).toEqual(["first in"]);
    first.open();
    await Promise.all([a, b]);
    expect(order).toEqual(["first in", "first out", "second in"]);
  });

  it("never makes two folders wait for each other", async () => {
    const w = world();
    const other = path.join(w.dir, "other");
    mkdirSync(other);
    const first = gate();
    const a = inMergeLock(w.folder, () => first.opened, { data: w.data });
    await tick();
    let ran = false;
    await inMergeLock(other, async () => void (ran = true), { data: w.data });
    expect(ran).toBe(true);
    first.open();
    await a;
  });

  it.runIf(process.platform === "win32")("is one lock for the same folder spelled in another letter case or by its short name", async () => {
    const w = world();
    const long = path.join(w.dir, "a folder with a long name");
    mkdirSync(long);
    const short = shortName(w.dir, "a folder with a long name");
    expect(short).toBeDefined();
    const spellings = [long.toUpperCase(), path.join(w.dir, short!)];
    for (const s of spellings) expect(mergeLockFile(s, w.data)).toBe(mergeLockFile(long, w.data));
    for (const s of spellings) {
      const first = gate();
      const order: string[] = [];
      const a = inMergeLock(long, async () => {
        await first.opened;
        order.push("long");
      }, { data: w.data });
      await tick();
      const b = inMergeLock(s, async () => void order.push("other spelling"), { data: w.data });
      await tick();
      expect(order).toEqual([]);
      first.open();
      await Promise.all([a, b]);
      expect(order).toEqual(["long", "other spelling"]);
    }
  });

  it("is let go by a holder that throws, so the next one runs", async () => {
    const w = world();
    await expect(inMergeLock(w.folder, async () => {
      throw new Error("the holder failed");
    }, { data: w.data })).rejects.toThrow("the holder failed");
    const next = inMergeLock(w.folder, async () => "ran", { data: w.data });
    expect(await Promise.race([next, tick().then(() => "still waiting")])).toBe("ran");
  });

  it("is one lock for a folder reached through a link to it", async (t) => {
    const w = world();
    const link = path.join(w.dir, "through a link");
    const made = await symlink(w.folder, link, "junction").then(
      () => true,
      (err: NodeJS.ErrnoException) => {
        if (err.code !== "EPERM" && err.code !== "EACCES") throw err;
        return false;
      },
    );
    if (!made) t.skip("this system cannot make a link here without more rights");
    expect(mergeLockFile(link, w.data)).toBe(mergeLockFile(w.folder, w.data));
  });

  it("fails as a rejection, never a throw, when its folder in the data folder cannot be made", async () => {
    const w = world();
    mkdirSync(w.data);
    writeFileSync(path.join(w.data, "merge-locks"), "a file where the folder goes");
    let ran = false;
    let got: Promise<void> | undefined;
    expect(() => void (got = inMergeLock(w.folder, async () => void (ran = true), { data: w.data }))).not.toThrow();
    await expect(got).rejects.toThrow();
    expect(ran).toBe(false);
  });

  it("makes this process wait while a second process holds it, saying W78 through the wait's callback", async () => {
    const w = world();
    const file = mergeLockFile(w.folder, w.data);
    mkdirSync(path.dirname(file), { recursive: true });
    // The second process takes the lock file as lock.ts does, its pid linked in, says "held", and lets it go when told.
    const script = [
      "const fs = require('node:fs');",
      "const file = process.argv[1];",
      "const mine = `${file}.${process.pid}`;",
      "fs.writeFileSync(mine, String(process.pid));",
      "fs.linkSync(mine, file);",
      "fs.unlinkSync(mine);",
      "process.stdout.write('held\\n');",
      "process.stdin.once('data', () => { fs.unlinkSync(file); process.exit(0); });",
    ].join("\n");
    const child = spawn(process.execPath, ["-e", script, file], { stdio: ["pipe", "pipe", "inherit"] });
    onTestFinished(() => void child.kill());
    await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
    const said: string[] = [];
    let ran = false;
    const waiting = inMergeLock(w.folder, async () => void (ran = true), { data: w.data, say: (line) => said.push(line) });
    await tick();
    expect(ran).toBe(false);
    expect(said).toEqual([`A merge into ${w.folder} is under way; waiting for it to end...`]);
    const gone = new Promise((resolve) => child.on("exit", resolve));
    child.stdin.write("go\n");
    await gone;
    await waiting;
    expect(ran).toBe(true);
    expect(said).toHaveLength(1);
  });
});
