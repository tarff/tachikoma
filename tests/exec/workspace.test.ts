import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalWorkspace } from "../../src/exec/local.js";
import { tempDir } from "../helpers.js";

// Release 7 plan, Task 14: the file tools and the App's areas reach the project's files through the Workspace
// (src/exec/workspace.ts), so in the sandbox nothing on the host opens a path in the box's folder. Each line
// there that names node:fs is listed here, with its reason: a new one fails, and so does a listed one that has gone.
const ALLOWED: Record<string, { lines: string[]; why: string }> = {
  "tools/files.ts": {
    lines: ['import { type BigIntStats, existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";'],
    why:
      "resolveIn and its checks on the host, for LocalWorkspace.resolve and the instruction files at launch; and protectedOf's look for another " +
      "name of a write's real place",
  },
  "tools/search.ts": {
    lines: [
      'import type { BigIntStats } from "node:fs";',
      'import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";',
      'const { readFileSync } = process.getBuiltinModule("node:fs");',
    ],
    why: "the walk and the search on the host, with the search's worker, which only LocalWorkspace calls (filesIn, findIn, searchIn)",
  },
  "tui/menus.ts": {
    lines: ['import { readdirSync, statSync } from "node:fs";'],
    why: "choice 98: the @ menu lists the host folder",
  },
  "tui/app/constants.ts": {
    lines: ['import { statSync } from "node:fs";'],
    why: "choice 99: pasted paths are read on the host",
  },
  "tui/app/handover.tsx": {
    lines: ['import { mkdirSync, writeFileSync } from "node:fs";'],
    why: "/settings and /keybindings make a missing file in the settings folder, not in the project",
  },
  "tui/app/queue.ts": {
    lines: ['import { lstat, writeFile } from "node:fs/promises";'],
    why: "/export writes the file the user names on the host, refusing any entry already at that name",
  },
  "tui/app/rewind.ts": {
    lines: ['import { realpathSync } from "node:fs";'],
    why:
      "Restore code's lines name a file the store keys by its real place, so a project reached by a short name or a link " +
      "is also tried by the real path of its own folder; only the root's name is looked up, and in the box the root is /work",
  },
};

const src = fileURLToPath(new URL("../../src/", import.meta.url));
const NAMES_FS = /["'](?:node:)?fs(?:\/promises)?["']/;
// The modules in `folder` and the folders in it, by their paths from src with forward slashes.
const inFolder = (folder: string) =>
  readdirSync(path.join(src, folder), { recursive: true, encoding: "utf8" })
    .filter((f) => /[.]tsx?$/.test(f))
    .map((f) => `${folder}/${f.split(path.sep).join("/")}`);

describe("the Workspace's callers", () => {
  it("name node:fs only in the lines allowed, each for its reason", () => {
    const found: Record<string, string[]> = {};
    for (const m of [...inFolder("tools"), "tui/menus.ts", ...inFolder("tui/app")]) {
      const lines = readFileSync(path.join(src, m), "utf8").split(/\r?\n/).filter((l) => NAMES_FS.test(l)).map((l) => l.trim());
      if (lines.length) found[m] = lines;
    }
    expect(found).toEqual(Object.fromEntries(Object.entries(ALLOWED).map(([m, a]) => [m, a.lines])));
  });
});

// Release 12b plan, step 6: the host workspace is made with the places inside the data folder its file tools may use,
// and its resolve, find and search each honour them; made without, it refuses the data folder as before.
describe("the host workspace's places in the data folder", () => {
  afterEach(() => vi.unstubAllEnvs());

  function world() {
    const data = path.join(tempDir("tachi-data-"), "data");
    const work = path.join(data, "writers", "s1", "t2", "work");
    mkdirSync(work, { recursive: true });
    writeFileSync(path.join(work, "a.txt"), "token");
    writeFileSync(path.join(data, "chatgpt.json"), "token");
    vi.stubEnv("TACHI_DATA_DIR", data);
    return { data, work };
  }

  it("resolves, finds and searches inside a place it is given", async () => {
    const { work } = world();
    const ws = new LocalWorkspace(work, [{ path: work, write: true }]);
    expect(await ws.resolve("a.txt")).toMatchObject({ abs: path.join(work, "a.txt"), outside: false, real: path.join(realpathSync.native(work), "a.txt") });
    expect(await ws.find(".", "**/*")).toEqual(["a.txt"]);
    expect(await ws.search(".", "token", undefined)).toEqual({ matches: [{ file: "a.txt", line: 1, text: "token" }], beyond: 0 });
  });

  it("refuses the rest of the data folder, and all of it when given no places", async () => {
    const { data, work } = world();
    const refused = "is in Tachikoma's data folder, which the file tools never touch";
    const ws = new LocalWorkspace(work, [{ path: work, write: true }]);
    await expect(ws.resolve(path.join(data, "chatgpt.json"))).rejects.toThrow(refused);
    expect(() => ws.find(data, "**/*")).toThrow(refused);
    expect(() => ws.search(data, "token", undefined)).toThrow(refused);
    const none = new LocalWorkspace(work);
    await expect(none.resolve("a.txt")).rejects.toThrow(refused);
    expect(() => none.find(".", "**/*")).toThrow(refused);
  });
});
