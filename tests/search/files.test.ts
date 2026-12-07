import { linkSync } from "node:fs";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { indexable } from "../../src/search/files.js";
import { filesIn } from "../../src/tools/search.js";
import { tempDir } from "../helpers.js";

// Release 11 plan, step 8: which files a build or refresh may read. The project folders are the tests' own, in Temp.
// Permissions are never changed: a folder or .gitignore that cannot be read is made by the stand-in readers below.

// Codex round 3, point 9 (Q13 (i) (a)): a stand-in for the readers the walk uses. A path in `failing` fails with its
// code for the call named; every other call is the real one.
const failing = vi.hoisted(() => new Map<string, { call: "readdir" | "lstat" | "readFile"; code: string }>());
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  const standIn =
    (call: "readdir" | "lstat" | "readFile", real: (...a: unknown[]) => Promise<unknown>) =>
    async (p: unknown, ...rest: unknown[]) => {
      const fail = failing.get(String(p));
      if (fail?.call !== call) return real(p, ...rest);
      throw Object.assign(new Error(`${fail.code}: the stand-in refused ${call} '${p}'`), { code: fail.code });
    };
  return {
    ...fs,
    readdir: standIn("readdir", fs.readdir as (...a: unknown[]) => Promise<unknown>),
    lstat: standIn("lstat", fs.lstat as (...a: unknown[]) => Promise<unknown>),
    readFile: standIn("readFile", fs.readFile as (...a: unknown[]) => Promise<unknown>),
  };
});

afterEach(() => {
  failing.clear();
  vi.unstubAllEnvs();
});

// A project folder of the test's own, by its real path, holding each file, its folders made.
async function project(tree: Record<string, string> = {}) {
  const root = await realpath(tempDir("tachi-search-files-"));
  for (const [p, text] of Object.entries(tree)) {
    await mkdir(path.dirname(path.join(root, p)), { recursive: true });
    await writeFile(path.join(root, p), text);
  }
  return root;
}

// The shown paths of a list, or what else came back.
async function shown(root: string) {
  const listed = await indexable(root);
  if (listed.is !== "files") return listed;
  for (const f of listed.files) expect(f.abs).toBe(path.join(root, ...f.shown.split("/")));
  return listed.files.map((f) => f.shown);
}

const never: typeof filesIn = async function* () {
  throw new Error("the walk was started");
};

describe("the files a build or refresh may read", () => {
  it("refuses a project inside the data folder, rather than listing nothing", async () => {
    const data = await project({ "proj/a.ts": "" });
    vi.stubEnv("TACHI_DATA_DIR", data);
    const listed = await indexable(path.join(data, "proj"));
    expect(listed).toMatchObject({ is: "refused" });
    expect(listed.is === "refused" && listed.reason).toContain("Tachikoma's data folder");
  });

  it("refuses a project whose real place the check cannot tell, and never walks it", async () => {
    const root = await project({ "a.ts": "" });
    const untold = `${root} (where it really leads cannot be told)`;
    const listed = await indexable(root, never, () => ({ abs: root, outside: true, shown: untold }));
    expect(listed).toEqual({ is: "refused", reason: untold });
  });

  it("refuses a project the walk fails on before its first file", async () => {
    const root = await project({ "a.ts": "" });
    const fails: typeof filesIn = async function* () {
      throw new Error("ENOENT: no such file or directory, realpath");
    };
    const reason = "ENOENT: no such file or directory, realpath";
    expect(await indexable(root, fails)).toEqual({ is: "refused", reason });
  });

  it("lists nothing for an empty folder", async () => {
    expect(await shown(await project())).toEqual([]);
  });

  it("leaves out what the .gitignore lists, in a folder without git", async () => {
    const root = await project({ ".gitignore": "secret.ts\nbuild/\n", "secret.ts": "", "build/b.ts": "", "a.ts": "" });
    expect(await shown(root)).toEqual([".gitignore", "a.ts"]);
  });

  it("leaves out a hard link to a file in the data folder", async () => {
    const data = await project({ "chatgpt.json": "token" });
    vi.stubEnv("TACHI_DATA_DIR", data);
    const root = await project({ "a.ts": "" });
    linkSync(path.join(data, "chatgpt.json"), path.join(root, "innocent.ts"));
    expect(await shown(root)).toEqual(["a.ts"]);
  });

  it("leaves out a program's environment the walk gives, on Windows too", async () => {
    const root = await project({ "a.ts": "" });
    const walk: typeof filesIn = async function* () {
      yield "/proc/123/environ";
      yield "/proc/123/task/456/environ";
      yield path.join(root, "a.ts");
    };
    const files = [{ abs: path.join(root, "a.ts"), shown: "a.ts" }];
    expect(await indexable(root, walk)).toEqual({ is: "files", files });
  });

  it("leaves out each data kind in any letter case, and lets code and prose through", async () => {
    const kinds = ["csv", "tsv", "json", "jsonl", "log", "txt", "lock"];
    const tree: Record<string, string> = { "a.ts": "", "b.md": "", "c.py": "" };
    for (const k of kinds) {
      tree[`lower.${k}`] = "";
      tree[`upper.${k.toUpperCase()}`] = "";
      tree[`mixed.${k[0]!.toUpperCase()}${k.slice(1)}`] = "";
    }
    tree["lower/pnpm-lock.yaml"] = "";
    tree["upper/PNPM-LOCK.YAML"] = "";
    tree["mixed/Pnpm-Lock.Yaml"] = "";
    expect(await shown(await project(tree))).toEqual(["a.ts", "b.md", "c.py"]);
  });

  it("gives the new list on a second call, after a file is added and one removed", async () => {
    const root = await project({ "a.ts": "", "b.ts": "" });
    expect(await shown(root)).toEqual(["a.ts", "b.ts"]);
    await writeFile(path.join(root, "c.ts"), "");
    await rm(path.join(root, "a.ts"));
    expect(await shown(root)).toEqual(["b.ts", "c.ts"]);
  });
});

// Codex review, point 4: the refresh's listing stops on its signal (Ctrl-C or a close), and a listing the signal cut is
// never given as a list.
describe("a listing whose signal fires", () => {
  it("ends the walk soon after the signal fires part way, as stopped, not as a list", async () => {
    const root = await project({ "a/1.ts": "", "b/2.ts": "", "c/3.ts": "" });
    const stop = new AbortController();
    const seen: string[] = [];
    const walk: typeof filesIn = async function* (...args) {
      for await (const f of filesIn(...args)) {
        seen.push(f);
        stop.abort();
        yield f;
      }
    };
    expect(await indexable(root, walk, undefined, stop.signal)).toEqual({ is: "stopped" });
    expect(seen).toEqual([path.join(root, "a", "1.ts")]);
  });

  it("is stopped, not refused, when the signal had fired before it began", async () => {
    const root = await project({ "a.ts": "" });
    expect(await indexable(root, undefined, undefined, AbortSignal.abort())).toEqual({ is: "stopped" });
  });
});

describe("a folder or .gitignore that cannot be read (Q13 (i) (a))", () => {
  it("names a folder whose listing fails, rather than leaving its files out", async () => {
    const root = await project({ "a.ts": "", "sub/b.ts": "" });
    failing.set(path.join(root, "sub"), { call: "readdir", code: "EPERM" });
    expect(await indexable(root)).toEqual({ is: "unread", paths: [path.join(root, "sub")] });
  });

  it("names a .gitignore that is there but cannot be looked up, and lists none of the files", async () => {
    const root = await project({ ".gitignore": "secret.ts\n", "secret.ts": "", "a.ts": "" });
    failing.set(path.join(root, ".gitignore"), { call: "lstat", code: "EACCES" });
    expect(await indexable(root)).toEqual({ is: "unread", paths: [path.join(root, ".gitignore")] });
  });

  it("names a .gitignore that cannot be read, and lists none of the files", async () => {
    const root = await project({ "sub/.gitignore": "secret.ts\n", "sub/secret.ts": "", "a.ts": "" });
    failing.set(path.join(root, "sub", ".gitignore"), { call: "readFile", code: "EBUSY" });
    expect(await indexable(root)).toEqual({ is: "unread", paths: [path.join(root, "sub", ".gitignore")] });
  });

  // Step 8 review, the user's choice: one the path check refuses gives no rules, so the files it lists would be read.
  it("names a .gitignore that is a hard link to a file in the data folder, and lists none of the files", async () => {
    const data = await project({ "chatgpt.json": "secret.ts\n" });
    vi.stubEnv("TACHI_DATA_DIR", data);
    const root = await project({ "secret.ts": "", "a.ts": "" });
    linkSync(path.join(data, "chatgpt.json"), path.join(root, ".gitignore"));
    expect(await indexable(root)).toEqual({ is: "unread", paths: [path.join(root, ".gitignore")] });
    // Glob and Grep, asking for no reports, still take no rules from it and say nothing (tests/tools/search.test.ts).
    const files: string[] = [];
    for await (const f of filesIn(root, root, false)) files.push(path.relative(root, f));
    expect(files).toEqual([".gitignore", "a.ts", "secret.ts"]);
  });

  it("takes a folder with no .gitignore as one with no rules", async () => {
    const root = await project({ "sub/b.ts": "" });
    failing.set(path.join(root, "sub", ".gitignore"), { call: "lstat", code: "ENOENT" });
    expect(await shown(root)).toEqual(["sub/b.ts"]);
  });

  it("are reported by the walk for a .gitignore above where it starts too", async () => {
    const root = await project({ ".gitignore": "secret.ts\n", "sub/secret.ts": "" });
    failing.set(path.join(root, ".gitignore"), { call: "readFile", code: "EBUSY" });
    const unread: string[] = [];
    const files: string[] = [];
    for await (const f of filesIn(root, path.join(root, "sub"), false, undefined, (p) => unread.push(p))) files.push(f);
    expect(unread).toEqual([path.join(root, ".gitignore")]);
    expect(files).toEqual([path.join(root, "sub", "secret.ts")]); // its rules passed over, as before
  });

  it("are passed over as before when no one asks for them, as Glob and Grep ask for none", async () => {
    const root = await project({ ".gitignore": "secret.ts\n", "secret.ts": "", "sub/b.ts": "", "a.ts": "" });
    failing.set(path.join(root, ".gitignore"), { call: "readFile", code: "EBUSY" });
    failing.set(path.join(root, "sub"), { call: "readdir", code: "EPERM" });
    const files: string[] = [];
    for await (const f of filesIn(root, root, false)) files.push(path.relative(root, f));
    expect(files).toEqual([".gitignore", "a.ts", "secret.ts"]);
  });
});
