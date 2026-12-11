import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { StagedStep } from "../../src/sandbox/apply.js";
import { NEVER_APPLIED } from "../../src/sandbox/changes.js";
import { writeHostFile } from "../../src/sandbox/merge.js";
import { type Fingerprint, fingerprintOf, readLog, startLog } from "../../src/sandbox/mergeLog.js";
import { tempDir } from "../helpers.js";

// Release 12b plan, step 12: one file of a merge written into a host folder in logged steps (design, section 2,
// "Writing" and "The log"). Each test stops or looks at the test hook between the steps, and reads the log there.

const none: Fingerprint = { kind: "none" };

// A test's own folder: the target a merge writes into, a writer's folder holding the log and the files to write, and a
// folder outside the target for a link to reach.
async function world(tree: Record<string, string> = {}) {
  const dir = realpathSync.native(tempDir("tachi-merge-"));
  const target = path.join(dir, "target");
  const writer = path.join(dir, "writer");
  const outside = path.join(dir, "elsewhere");
  for (const folder of [target, writer, path.join(writer, "work"), outside]) mkdirSync(folder);
  const at = (rel: string) => path.join(target, ...rel.split("/"));
  for (const [rel, text] of Object.entries(tree)) {
    mkdirSync(path.dirname(at(rel)), { recursive: true });
    writeFileSync(at(rel), text);
  }
  const source = (name: string, text: string) => {
    const file = path.join(writer, "work", name);
    writeFileSync(file, text);
    return file;
  };
  const log = await startLog(writer, 1, { target, backups: path.join(writer, "backups-1") });
  // Staged files left in a folder of the target.
  const stagedIn = (rel: string) => readdirSync(at(rel)).filter((name) => name.endsWith(".tmp"));
  return { target, writer, outside, at, source, log, stagedIn };
}

// A test hook that stops the write at `step`, as a crash would.
const crashAt = (step: StagedStep) => (at: StagedStep) => {
  if (at === step) throw new Error("crash");
};

describe("writing one file into a host folder", () => {
  it("logs each row before its step: the file, its missing folders, the staged name, the staged file read back, the move", async () => {
    const w = await world();
    const src = w.source("c.txt", "new\n");
    const seen: StagedStep[] = [];
    const step = async (at: StagedStep) => {
      seen.push(at);
      const [f] = (await readLog(w.log)).files;
      expect(f).toMatchObject({ path: "a/b/c.txt", before: none, missing: "a" });
      if (at === "announced") {
        expect(f!.stage).toBe("announced");
        expect(existsSync(w.at("a"))).toBe(false);
      } else if (at === "folder") expect(f!.stage).toBe("announced");
      else if (at === "named") {
        // Beside its place, and named before a byte of it is there.
        expect(f).toMatchObject({ stage: "named", staged: expect.stringMatching(/^a\/b\/c\.txt\..+\.tmp$/) });
        expect(existsSync(w.at(f!.staged!))).toBe(false);
      } else if (at === "written") {
        expect(f!.stage).toBe("named");
        expect(readFileSync(w.at(f!.staged!), "utf8")).toBe("new\n");
      } else if (at === "read") {
        expect(f!.stage).toBe("staged");
        expect(f!.after).toEqual(await fingerprintOf(w.at(f!.staged!)));
        expect(f!.after).toMatchObject({ kind: "file" });
        expect(existsSync(w.at("a/b/c.txt"))).toBe(false);
      } else if (at === "moved") {
        expect(readFileSync(w.at("a/b/c.txt"), "utf8")).toBe("new\n");
        expect(existsSync(w.at(f!.staged!))).toBe(false);
      }
    };
    const file = { path: "a/b/c.txt", expected: none, source: { file: src, exec: false } };
    expect(await writeHostFile(w.log, w.target, file, false, step)).toEqual({ path: "a/b/c.txt", result: "applied" });
    expect(seen).toEqual(["announced", "folder", "folder", "named", "written", "read", "moved"]);
    expect((await readLog(w.log)).made).toEqual(["a"]);
  });

  it("replaces a file with the check's fingerprint as its row's before, and deletes one with no staged row", async () => {
    const w = await world({ "x.txt": "old\n", "gone.txt": "bye\n" });
    const expected = await fingerprintOf(w.at("x.txt"));
    const file = { path: "x.txt", expected, source: { file: w.source("x.txt", "new\n"), exec: false } };
    expect(await writeHostFile(w.log, w.target, file, false)).toEqual({ path: "x.txt", result: "applied" });
    expect(readFileSync(w.at("x.txt"), "utf8")).toBe("new\n");
    const seen: StagedStep[] = [];
    const gone = { path: "gone.txt", expected: await fingerprintOf(w.at("gone.txt")) };
    const step = async (at: StagedStep) => {
      seen.push(at);
      if (at === "read") expect(existsSync(w.at("gone.txt"))).toBe(true);
    };
    expect(await writeHostFile(w.log, w.target, gone, false, step)).toEqual({ path: "gone.txt", result: "applied" });
    expect(existsSync(w.at("gone.txt"))).toBe(false);
    expect(seen).toEqual(["announced", "read", "moved"]);
    const log = await readLog(w.log);
    expect(log.files).toEqual([
      { path: "x.txt", before: expected, stage: "moved", staged: expect.stringMatching(/^x\.txt\..+\.tmp$/), after: await fingerprintOf(w.at("x.txt")) },
      { path: "gone.txt", before: gone.expected, stage: "staged", after: none },
    ]);
    expect(log.made).toEqual([]);
    expect(w.stagedIn("")).toEqual([]);
  });

  it("leaves a row naming the topmost missing folder when stopped while the folders are made", async () => {
    const w = await world();
    const file = { path: "a/b/c.txt", expected: none, source: { file: w.source("c.txt", "new\n"), exec: false } };
    await expect(writeHostFile(w.log, w.target, file, false, crashAt("folder"))).rejects.toThrow("crash");
    // Stopped after the first of the two folders was made.
    expect(existsSync(w.at("a"))).toBe(true);
    expect(existsSync(w.at("a/b"))).toBe(false);
    const log = await readLog(w.log);
    expect(log.files).toEqual([{ path: "a/b/c.txt", before: none, missing: "a", stage: "announced" }]);
    expect(log.made).toEqual(["a"]);
  });

  it("leaves the staged file, named by a row, when stopped after staging", async () => {
    const w = await world({ "x.txt": "old\n" });
    const file = { path: "x.txt", expected: await fingerprintOf(w.at("x.txt")), source: { file: w.source("x.txt", "new\n"), exec: false } };
    await expect(writeHostFile(w.log, w.target, file, false, crashAt("written"))).rejects.toThrow("crash");
    const [f] = (await readLog(w.log)).files;
    expect(f!.stage).toBe("named");
    expect(readFileSync(w.at(f!.staged!), "utf8")).toBe("new\n");
    expect(w.stagedIn("")).toEqual([path.basename(f!.staged!)]);
    expect(readFileSync(w.at("x.txt"), "utf8")).toBe("old\n");
  });

  it("stops with nothing moved when the target changed after the check, before the move", async () => {
    const w = await world({ "x.txt": "old\n", "gone.txt": "bye\n" });
    const cases = [
      { path: "x.txt", expected: await fingerprintOf(w.at("x.txt")), source: { file: w.source("x.txt", "new\n"), exec: false } },
      { path: "added.txt", expected: none, source: { file: w.source("added.txt", "new\n"), exec: false } },
      { path: "gone.txt", expected: await fingerprintOf(w.at("gone.txt")) },
    ];
    for (const [i, file] of cases.entries()) {
      // Each its own attempt, as a stop ends a merge.
      const log = await startLog(w.writer, i + 2, { target: w.target, backups: path.join(w.writer, `backups-${i + 2}`) });
      const someone = (at: StagedStep) => {
        if (at === "read") writeFileSync(w.at(file.path), "someone else's\n");
      };
      expect(await writeHostFile(log, w.target, file, false, someone)).toMatchObject({ path: file.path, result: "conflict" });
      expect(readFileSync(w.at(file.path), "utf8")).toBe("someone else's\n");
      expect((await readLog(log)).files.map((f) => f.stage)).toEqual(["staged"]);
    }
    // Each staged file removed, and none moved in.
    expect(w.stagedIn("")).toEqual([]);
  });

  it("stops with nothing moved when the staged file was swapped for other bytes before the move", async () => {
    const w = await world({ "x.txt": "old\n" });
    const file = { path: "x.txt", expected: await fingerprintOf(w.at("x.txt")), source: { file: w.source("x.txt", "new\n"), exec: false } };
    const swap = async (at: StagedStep) => {
      if (at !== "read") return;
      const [f] = (await readLog(w.log)).files;
      writeFileSync(w.at(f!.staged!), "not new\n");
    };
    expect(await writeHostFile(w.log, w.target, file, false, swap)).toMatchObject({ path: "x.txt", result: "conflict" });
    expect(readFileSync(w.at("x.txt"), "utf8")).toBe("old\n");
    expect(w.stagedIn("")).toEqual([]);
  });

  it("refuses a write through a link in the target, and a file with another name, writing nothing", async () => {
    const w = await world({ "two.txt": "two\n" });
    // A junction on Windows needs no special rights; elsewhere it is an ordinary symlink.
    symlinkSync(w.outside, w.at("lib"), "junction");
    linkSync(w.at("two.txt"), w.at("other-name.txt"));
    const through = { path: "lib/x.txt", expected: none, source: { file: w.source("x.txt", "new\n"), exec: false } };
    expect(await writeHostFile(w.log, w.target, through, false)).toMatchObject({ path: "lib/x.txt", result: "refused", why: expect.stringContaining("lib is a link") });
    expect(readdirSync(w.outside)).toEqual([]);
    const named = { path: "two.txt", expected: await fingerprintOf(w.at("two.txt")), source: { file: w.source("two.txt", "new\n"), exec: false } };
    expect(await writeHostFile(w.log, w.target, named, false)).toMatchObject({ path: "two.txt", result: "refused", why: expect.stringContaining("other names") });
    expect(readFileSync(w.at("two.txt"), "utf8")).toBe("two\n");
    // Refused before anything was made, so no row was written either.
    expect((await readLog(w.log)).files).toEqual([]);
    expect(w.stagedIn("")).toEqual([]);
  });

  it("refuses a path that is or passes through .git or .tachikoma, in any spelling where case is ignored, before any row", async () => {
    const w = await world();
    const cases = [
      { rel: ".git", folds: false },
      { rel: ".tachikoma/settings.json", folds: false },
      { rel: ".GIT", folds: true },
      { rel: "sub/.Tachikoma/x.txt", folds: true },
    ];
    for (const { rel, folds } of cases) {
      const file = { path: rel, expected: none, source: { file: w.source("x.txt", "new\n"), exec: false } };
      expect(await writeHostFile(w.log, w.target, file, folds)).toEqual({ path: rel, result: "refused", why: NEVER_APPLIED });
    }
    // Nothing made, and no row written.
    expect(readdirSync(w.target)).toEqual([]);
    expect((await readLog(w.log)).files).toEqual([]);
  });
});
