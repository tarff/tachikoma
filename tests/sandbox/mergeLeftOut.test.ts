import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { checkMerge } from "../../src/sandbox/merge.js";
import { type Manifest, NOT_COPIED } from "../../src/sandbox/snapshot.js";
import { tempDir } from "../helpers.js";

// Codex's review of release 12b (answers.md, answer 130): what changes() lists as left out of work/, a box's socket or
// pipe where the snapshot had a file or a folder, is never planned as a delete. A socket or a pipe cannot be made on
// Windows, so here changes() is the real one, run over a work/ where the path is gone, with the left-out entry it lists
// for a socket or a pipe added (changes.ts: "whatever the snapshot had here counts as deleted"). The Linux test with a
// real socket and a real pipe is in tests/sandbox/mergeLinux.test.ts.
const left = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock("../../src/sandbox/changes.js", async (original) => {
  const real = await original<typeof import("../../src/sandbox/changes.js")>();
  return {
    ...real,
    changes: async (...args: Parameters<typeof real.changes>) => {
      const got = await real.changes(...args);
      return { ...got, leftOut: [...got.leftOut, ...left.paths.map((p) => ({ path: p, why: NOT_COPIED }))] };
    },
  };
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

// A writer's copy of a target holding `tree`, as the snapshot leaves one (tests/sandbox/merge.test.ts makes its own).
function copyOf(tree: Record<string, string>) {
  const dir = realpathSync.native(tempDir("tachi-merge-leftout-"));
  const target = path.join(dir, "target");
  const folder = path.join(dir, "writer");
  const work = path.join(folder, "work");
  const manifest: Manifest = { session: "s1", pid: process.pid, root: target, at: new Date().toISOString(), entries: Object.create(null), leftOut: [] };
  for (const [rel, text] of Object.entries(tree)) {
    for (const copy of [target, path.join(folder, "base"), work]) {
      const file = path.join(copy, ...rel.split("/"));
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
    const st = statSync(path.join(work, ...rel.split("/")));
    manifest.entries[rel] = { type: "file", sha256: sha(text), exec: false, size: st.size, mtimeMs: st.mtimeMs };
    for (let i = rel.indexOf("/"); i !== -1; i = rel.indexOf("/", i + 1)) manifest.entries[rel.slice(0, i)] = { type: "folder" };
  }
  return { work, target, copy: { folder, manifest } };
}

describe("checking a merge with a path left out of the copy", () => {
  it("plans no delete of a file, or of a folder's files, whose path work/ holds as neither a file, a folder nor a link, and lists it as left out", async () => {
    const w = copyOf({ "a.txt": "a\n", "d/x.txt": "x\n", "gone.txt": "g\n", "keep.txt": "k\n" });
    // The writer deleted gone.txt; a.txt and the folder d became a socket or a pipe.
    for (const rel of ["a.txt", "d", "gone.txt"]) rmSync(path.join(w.work, rel), { recursive: true });
    left.paths = ["a.txt", "d"];
    try {
      const plan = await checkMerge(w.copy, { host: w.target }, { protectedOf: () => undefined });
      expect(plan.write.map((f) => [f.path, f.how])).toEqual([["gone.txt", "deleted"]]);
      expect(plan.leftOut).toEqual([
        { path: "a.txt", why: NOT_COPIED },
        { path: "d", why: NOT_COPIED },
      ]);
      expect(plan.conflicts).toEqual([]);
    } finally {
      left.paths = [];
    }
  });
});
