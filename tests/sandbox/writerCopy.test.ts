import { existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { copyWhy, diskWhy, writerNotStarted } from "../../src/core/writerText.js";
import { removeCopy, snapshot } from "../../src/sandbox/snapshot.js";
import { heldCopies, keep, keptCopies, removeWriter, writerCopy, writerLock } from "../../src/sandbox/writerCopy.js";
import { tempDir, TREE } from "../helpers.js";

// Release 12b plan, step 7: a writer's copy folder, taken on the host, in Tachikoma's data folder at
// writers/<session>/<tN>/.

// A test's own folder, holding a project with `tree` in it, a data folder and a folder outside the project for links
// to reach. Plenty of free space unless a test says otherwise.
function world(tree: Record<string, string> = {}) {
  const dir = realpathSync.native(tempDir("tachi-writer-copy-"));
  const root = path.join(dir, "project");
  const data = path.join(dir, "data");
  const outside = path.join(dir, "elsewhere");
  mkdirSync(root);
  mkdirSync(data);
  mkdirSync(outside);
  writeFileSync(path.join(outside, "secret.txt"), "made-up outside text\n");
  const at = (rel: string) => path.join(root, rel);
  for (const [rel, text] of Object.entries(tree)) {
    mkdirSync(path.dirname(at(rel)), { recursive: true });
    writeFileSync(at(rel), text);
  }
  const writer = (id: string) => path.join(data, "writers", "s1", id);
  return { dir, root, data, outside, at, writer };
}
const roomy = { free: async () => Number.MAX_SAFE_INTEGER };
const t2 = { session: "s1", id: "t2", description: "fix the parser" };

// What a successful copy gave, or the test fails with the refusal it got instead.
async function made(...args: Parameters<typeof writerCopy>) {
  const got = await writerCopy(...args);
  if ("refused" in got) throw new Error(`refused: ${got.refused}`);
  return got;
}

describe("writerCopy", () => {
  it("makes writers/<session>/<tN>/ with base/, work/ and a manifest under its holding name, not listed as kept", async () => {
    const w = world(TREE);
    const got = await made(w.root, t2, w.data, roomy);
    const folder = w.writer("t2");
    expect(got.folder).toBe(folder);
    expect(got.base).toBe(path.join(folder, "base"));
    expect(got.work).toBe(path.join(folder, "work"));
    // As copy mode makes its copy: ignored files in, .git out.
    for (const rel of ["src/a.ts", "build/out.js", "x.log"]) expect(readFileSync(path.join(got.work, rel), "utf8")).toBe(TREE[rel]);
    expect(existsSync(path.join(got.work, ".git"))).toBe(false);
    expect(JSON.parse(readFileSync(path.join(folder, "manifest.pending.json"), "utf8"))).toEqual(got.manifest);
    expect(existsSync(path.join(folder, "manifest.json"))).toBe(false);
    expect(existsSync(path.join(w.data, "copies"))).toBe(false);
    expect(await keptCopies("s1", w.data)).toEqual([]);
    expect((await heldCopies("s1", w.data)).map((c) => c.folder)).toEqual([folder]);
  });

  it("is left in place when a copy-mode session copy is removed whole", async () => {
    const w = world(TREE);
    const got = await made(w.root, t2, w.data, roomy);
    const session = await snapshot(w.root, "s1", w.data);
    await removeCopy(path.dirname(session.work));
    expect(existsSync(path.join(w.data, "copies", "s1"))).toBe(false);
    expect(readFileSync(path.join(got.work, "src/a.ts"), "utf8")).toBe(TREE["src/a.ts"]);
    expect(existsSync(path.join(got.folder, "manifest.pending.json"))).toBe(true);
  });

  it("refuses with what is needed and what is free when the disk is short, leaving nothing behind", async () => {
    const w = world(TREE);
    // Twice the files the copy would hold (base/ and work/), .git left out as the copy leaves it.
    const bytes = Object.entries(TREE)
      .filter(([rel]) => !rel.startsWith(".git/"))
      .reduce((n, [, text]) => n + Buffer.byteLength(text), 0);
    const asked: string[] = [];
    const free = async (folder: string) => (asked.push(folder), 2 * bytes - 1);
    expect(await writerCopy(w.root, t2, w.data, { free })).toEqual({ refused: diskWhy(2 * bytes, 2 * bytes - 1) });
    expect(asked).toEqual([w.data]); // the disk the data folder is on
    expect(existsSync(path.join(w.data, "writers"))).toBe(false);
    // Exactly enough is enough.
    expect("refused" in (await writerCopy(w.root, t2, w.data, { free: async () => 2 * bytes }))).toBe(false);
  });

  it("removes a copy stopped part way, and gives the stop back", async () => {
    const w = world(TREE);
    const stop = new AbortController();
    const copied = () => stop.abort();
    await expect(writerCopy(w.root, t2, w.data, { ...roomy, copied, signal: stop.signal })).rejects.toThrow(/aborted/i);
    expect(existsSync(w.writer("t2"))).toBe(false);
  });

  it("removes a copy the snapshot refuses, and gives its words back", async () => {
    const w = world({ "a.txt": "one\n", "b.txt": "two\n" });
    // The file changes after each copy of it, so the snapshot refuses ("would not hold still").
    let n = 0;
    const copied = (rel: string) => {
      if (rel === "a.txt") writeFileSync(w.at("a.txt"), `changed ${++n}\n`);
    };
    const got = await writerCopy(w.root, t2, w.data, { ...roomy, copied });
    // The words' own full stop dropped, as W72 adds its own (step 7's review).
    expect(got).toEqual({
      refused: copyWhy("The project would not hold still while it was copied (a.txt kept changing); try again when nothing is writing to it"),
    });
    expect(writerNotStarted("t2", "refused" in got ? got.refused : "")).toBe(
      "t2 was not started: the project could not be copied: The project would not hold still while it was copied (a.txt kept changing); try again when nothing is writing to it.",
    );
    expect(existsSync(w.writer("t2"))).toBe(false);
  });

  // Step 7's review: a removal that fails leaves the copy under its holding name, for the next launch, and the reason
  // or the stop still comes back, not the removal's own error.
  it("gives the reason back when the failed copy cannot be removed", async () => {
    const w = world({ "a.txt": "one\n" });
    const copied = () => {
      throw new Error("made-up read failure.");
    };
    const remove = async () => {
      throw new Error("made-up removal failure");
    };
    expect(await writerCopy(w.root, t2, w.data, { ...roomy, copied, remove })).toEqual({ refused: copyWhy("made-up read failure") });
    expect(existsSync(path.join(w.writer("t2"), "manifest.json"))).toBe(false);
  });

  it("gives the stop back when the stopped copy cannot be removed", async () => {
    const w = world(TREE);
    const stop = new AbortController();
    const copied = () => stop.abort();
    const remove = async () => {
      throw new Error("made-up removal failure");
    };
    await expect(writerCopy(w.root, t2, w.data, { ...roomy, copied, remove, signal: stop.signal })).rejects.toThrow(/aborted/i);
  });

  it("removes a failed copy holding a link to a folder outside it whole, never following the link", async () => {
    const w = world({ "a.txt": "one\n", "b.txt": "two\n" });
    const work = path.join(w.writer("t2"), "work");
    // A junction on Windows needs no special rights; elsewhere it is an ordinary symlink.
    const copied = (rel: string) => {
      if (rel !== "a.txt") return;
      symlinkSync(w.outside, path.join(work, "out"), "junction");
      throw new Error("made-up read failure");
    };
    expect(await writerCopy(w.root, t2, w.data, { ...roomy, copied })).toEqual({ refused: copyWhy("made-up read failure") });
    expect(existsSync(w.writer("t2"))).toBe(false);
    expect(readFileSync(path.join(w.outside, "secret.txt"), "utf8")).toBe("made-up outside text\n");
  });

  it("never copies over a writer folder already there, and leaves it as it was", async () => {
    const w = world(TREE);
    const first = await made(w.root, t2, w.data, roomy);
    const got = await writerCopy(w.root, t2, w.data, roomy);
    expect("refused" in got && got.refused).toMatch(/^the project could not be copied: EEXIST/);
    expect(readFileSync(path.join(first.work, "src/a.ts"), "utf8")).toBe(TREE["src/a.ts"]);
    expect(existsSync(path.join(first.folder, "manifest.pending.json"))).toBe(true);
  });

  it("keeps a link inside the project as a link and leaves out one leading outside or nowhere", async () => {
    const w = world({ "src/a.ts": "inside\n" });
    // A junction on Windows needs no special rights; elsewhere it is an ordinary symlink.
    symlinkSync(w.at("src"), w.at("joined"), "junction");
    symlinkSync(w.outside, w.at("out"), "junction");
    symlinkSync(w.at("missing"), w.at("gone"), "junction");
    const got = await made(w.root, t2, w.data, roomy);
    expect(got.manifest.entries.joined?.type).toBe("link");
    expect(path.resolve(path.dirname(path.join(got.work, "joined")), readlinkSync(path.join(got.work, "joined")))).toBe(path.join(got.work, "src"));
    expect(readFileSync(path.join(got.work, "joined", "a.ts"), "utf8")).toBe("inside\n");
    expect(got.manifest.leftOut.map((l) => l.path).sort()).toEqual(["gone", "out"]);
    for (const rel of ["out", "gone"]) expect(existsSync(path.join(got.work, rel))).toBe(false);
  });

  it("writes its record once, as the copy is made: id, description, parent, pid and the folder its changes go to", async () => {
    const w = world(TREE);
    const got = await made(w.root, t2, w.data, roomy);
    const record = { id: "t2", description: "fix the parser", pid: process.pid, to: w.root };
    expect(got.record).toEqual(record);
    expect(JSON.parse(readFileSync(path.join(got.folder, "record.json"), "utf8"))).toEqual(record);
    const child = await made(got.work, { session: "s1", id: "t3", description: "add a test", parent: "t2" }, w.data, roomy);
    expect(child.record).toEqual({ id: "t3", description: "add a test", parent: "t2", pid: process.pid, to: got.work });
  });

  it("gives the manifest its final name when the copy is kept, and then lists it with its record", async () => {
    const w = world(TREE);
    const got = await made(w.root, t2, w.data, roomy);
    await keep(got.folder);
    expect(existsSync(path.join(got.folder, "manifest.pending.json"))).toBe(false);
    expect(JSON.parse(readFileSync(path.join(got.folder, "manifest.json"), "utf8"))).toEqual(got.manifest);
    expect(await keptCopies("s1", w.data)).toEqual([{ folder: got.folder, manifest: got.manifest, record: got.record }]);
    expect(await heldCopies("s1", w.data)).toEqual([]);
  });

  it("writes into a kept child's folder its parent's copy and destination, which still read once the parent's folder is gone", async () => {
    const w = world(TREE);
    const parent = await made(w.root, { session: "s1", id: "t1", description: "the parent" }, w.data, roomy);
    const child = await made(parent.work, { session: "s1", id: "t3", description: "the child", parent: "t1" }, w.data, roomy);
    await keep(child.folder);
    const applies = { copy: parent.folder, to: w.root };
    expect(JSON.parse(readFileSync(path.join(child.folder, "parent.json"), "utf8"))).toEqual(applies);
    await removeWriter(parent.folder);
    expect(existsSync(parent.folder)).toBe(false);
    expect(await keptCopies("s1", w.data)).toEqual([{ folder: child.folder, manifest: child.manifest, record: child.record, parent: applies }]);
  });

  it("has its lock beside the writer folder, not in it", async () => {
    const w = world();
    expect(writerLock(w.writer("t2"))).toBe(`${w.writer("t2")}.lock`);
  });
});
