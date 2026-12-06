import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { projectFile } from "../../src/core/datadir.js";
import { uvEnv } from "../../src/memory/env.js";
import { type OsLock, tryLock } from "../../src/memory/oslock.js";
import { lockHash } from "../../src/memory/paths.js";
import {
  ENCODER,
  indexFolder,
  lockFolder,
  lockFolderNamed,
  newAttempt,
  searchPaths,
} from "../../src/search/paths.js";
import { SHIPPED } from "../../src/search/shipped.js";
import { tempDir } from "../helpers.js";

// Release 11, step 7: search's folders under the data folder, each project's index and lock folders, the encoder's
// constants on the TypeScript side, and the two new lock names. Made-up data folders are never made; the tests that
// need real folders make them in Temp.
const data = path.join(tmpdir(), "tachi-data-not-made");
const inside = (file: string, folder: string) => {
  const rel = path.relative(folder, file);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};
const PLATFORMS = ["win32", "linux", "darwin"] as const;

// A project folder of the test's own, by its real path.
function project(name = "a project") {
  const dir = path.join(realpathSync.native(tempDir("tachi-search-paths-")), name);
  mkdirSync(dir);
  return dir;
}

describe("search's own folders", () => {
  it("are all inside <data>/search/", () => {
    const paths = searchPaths(data, "0123456789ab");
    expect(paths.root).toBe(path.join(data, "search"));
    const { root, envParent, ...rest } = paths;
    for (const [name, folder] of [...Object.entries(rest), ...Object.entries(envParent)]) {
      expect(inside(folder, root), `${name}: ${folder}`).toBe(true);
    }
  });

  it("give uv's cache, its Pythons and Temp inside <data>/search/ and nothing inside memory's", () => {
    const memory = path.join(data, "memory");
    for (const platform of PLATFORMS) {
      const paths = searchPaths(data, "0123456789ab");
      const env = uvEnv(paths, { Path: "C:\\Windows\\System32" }, platform);
      for (const name of ["UV_CACHE_DIR", "UV_PYTHON_INSTALL_DIR", "UV_PYTHON_CACHE_DIR", "UV_PYTHON_BIN_DIR", "TEMP",
        "TMP", "TMPDIR", "HOME"]) {
        expect(inside(env[name]!, paths.root), `${platform} ${name}: ${env[name]}`).toBe(true);
      }
      for (const [name, value] of Object.entries(env)) {
        expect(value !== undefined && (value === memory || inside(value, memory)), `${platform} ${name}`).toBe(false);
      }
    }
  });

  it("name each set's environment parent by the lock file's hash, so a changed lock is a new one", () => {
    const dir = tempDir("tachi-search-lock-");
    const [a, b] = [path.join(dir, "a.lock"), path.join(dir, "b.lock")];
    writeFileSync(a, "one\n");
    writeFileSync(b, "two\n");
    const first = searchPaths(data, lockHash(a));
    const second = searchPaths(data, lockHash(b));
    for (const set of ["nvidia", "cpu"] as const) {
      expect(first.envParent[set]).not.toBe(second.envParent[set]);
      expect(first.envParent[set]).toContain(lockHash(a));
    }
    expect(first.envParent.nvidia).not.toBe(first.envParent.cpu);
    expect(first.ready).not.toBe(second.ready);
    // By default, the hash of the shipped search/uv.lock, not of memory's.
    expect(searchPaths(data).envParent.cpu).toContain(lockHash(SHIPPED.lock));
  });

  it("name the model's parent by its revision", () => {
    expect(searchPaths(data).modelParent).toContain(ENCODER.revision);
  });

  it("give two install attempts two different folders inside the parent", () => {
    const parent = tempDir("tachi-search-attempts-");
    const one = newAttempt(parent);
    const two = newAttempt(parent);
    expect(one).not.toBe(two);
    for (const dir of [one, two]) expect(path.dirname(dir)).toBe(parent);
  });
});

describe("a project's index and lock folders", () => {
  it("put the index inside the data folder, named by the hash projectFile gives for the same root", () => {
    const root = project();
    const index = indexFolder(root, data);
    expect(inside(index, data)).toBe(true);
    expect(index).toBe(path.join(data, "index", path.basename(projectFile("index", root, data), ".jsonl")));
    expect(path.basename(index)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("give two spellings of one folder one index folder and one lock folder", () => {
    const root = project("Mixed Case");
    const spellings = [`${root}${path.sep}`, path.relative(process.cwd(), root)];
    if (process.platform === "win32") spellings.push(root.toUpperCase());
    for (const other of spellings) {
      expect(indexFolder(other, data), other).toBe(indexFolder(root, data));
      expect(lockFolder(other, data), other).toBe(lockFolder(root, data));
    }
  });

  it("keep the lock folder outside the index folder, and find the same one from the index folder's name alone", () => {
    const root = project();
    const index = indexFolder(root, data);
    const lock = lockFolder(root, data);
    expect(inside(lock, index)).toBe(false);
    expect(inside(lock, data)).toBe(true);
    expect(lockFolderNamed(path.basename(index), data)).toBe(lock);
  });

  it("find no lock folder from a name not of the index folder's form", () => {
    for (const name of ["", "..", "x".repeat(64), "A".repeat(64), "a".repeat(63), `${"a".repeat(64)}.jsonl`]) {
      expect(lockFolderNamed(name, data), name).toBeNull();
    }
  });
});

describe("the encoder's constants", () => {
  it("equal the ones search/code_search.py defines", () => {
    const text = readFileSync(SHIPPED.code, "utf8");
    const entry = /"name": "([^"]+)", "revision": "([^"]+)"/.exec(text);
    const rules = /^RULES_VERSION = "([^"]*)"$/m.exec(text);
    expect([entry?.[1], entry?.[2], rules?.[1]]).toEqual([ENCODER.model, ENCODER.revision, ENCODER.rules]);
  });
});

describe("the build and answers locks", () => {
  it("are taken and refused as the other lock names are, each apart from the other", () => {
    const folder = tempDir("tachi-search-locks-");
    const held: OsLock[] = [];
    try {
      for (const name of ["build", "answers"] as const) {
        const lock = tryLock(folder, name);
        expect(lock, name).not.toBeNull();
        held.push(lock!);
        expect(tryLock(folder, name), name).toBeNull();
      }
      held.shift()!.release();
      const again = tryLock(folder, "build");
      expect(again).not.toBeNull();
      held.push(again!);
      expect(tryLock(folder, "answers")).toBeNull();
    } finally {
      for (const lock of held) lock.release();
    }
  });
});
