import { spawnSync } from "node:child_process";
import { linkSync } from "node:fs";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PermissionGate } from "../../src/core/permissions.js";
import { MAX_TOOL_OUTPUT } from "../../src/exec/executor.js";
import { LocalExecutor, LocalWorkspace } from "../../src/exec/local.js";
import type { Place } from "../../src/tools/files.js";
import { TOOLS } from "../../src/tools/index.js";
import { findFilesTool, searchFilesTool } from "../../src/tools/search.js";
import { brief } from "../../src/tui/describe.js";
import { fakeWorkspace, shortName, tempContext, tempDir } from "../helpers.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

// Writes each file, making its folders, under `root`.
async function files(root: string, tree: Record<string, string>) {
  for (const [p, text] of Object.entries(tree)) {
    await mkdir(path.dirname(path.join(root, p)), { recursive: true });
    await writeFile(path.join(root, p), text);
  }
}

// A project that is the test's home folder, its ~/.tachikoma holding the settings and keys files, a
// save's lock, and the error log, each with "token" in it.
async function settingsHome() {
  const ctx = await tempContext();
  vi.stubEnv("USERPROFILE", ctx.root);
  vi.stubEnv("HOME", ctx.root);
  const names = ["settings.json", "keybindings.json", "settings.json.lock", "errors.jsonl"];
  await files(ctx.root, Object.fromEntries(names.map((name) => [`.tachikoma/${name}`, "token"])));
  return ctx;
}

describe("find_files", () => {
  it("lists the files whose path matches, sorted, with forward slashes", async () => {
    const ctx = await tempContext();
    await files(ctx.root, { "src/b.ts": "", "src/a.ts": "", "src/core/c.ts": "", "src/d.js": "", "e.ts": "" });
    expect(await findFilesTool.run({ pattern: "src/**/*.ts" }, ctx)).toBe("src/a.ts\nsrc/b.ts\nsrc/core/c.ts");
    expect(await findFilesTool.run({ pattern: "*.ts" }, ctx)).toBe("e.ts");
    expect(await findFilesTool.run({ pattern: "**/*.ts" }, ctx)).toBe("e.ts\nsrc/a.ts\nsrc/b.ts\nsrc/core/c.ts");
  });

  it("takes a pattern written with backslashes", async () => {
    const ctx = await tempContext();
    await files(ctx.root, { "src/core/c.ts": "" });
    expect(await findFilesTool.run({ pattern: "src\\**\\*.ts" }, ctx)).toBe("src/core/c.ts");
  });

  it("matches a name starting with a dot only when the pattern names the dot, as a shell does", async () => {
    const ctx = await tempContext();
    await files(ctx.root, { ".github/workflows/ci.yml": "", "a.yml": "" });
    expect(await findFilesTool.run({ pattern: "**/*.yml" }, ctx)).toBe("a.yml");
    expect(await findFilesTool.run({ pattern: ".github/**/*.yml" }, ctx)).toBe(".github/workflows/ci.yml");
  });

  it("says when nothing matches", async () => {
    const ctx = await tempContext();
    await files(ctx.root, { "a.ts": "" });
    expect(await findFilesTool.run({ pattern: "**/*.py" }, ctx)).toBe("No files match **/*.py");
  });

  it("skips .git and what the .gitignore files list, a folder's own rules over its parents'", async () => {
    const ctx = await tempContext();
    await files(ctx.root, {
      ".git/config": "",
      ".gitignore": "*.log\nbuild/\n",
      "a.log": "",
      "a.txt": "",
      "build/out.txt": "",
      "sub/.gitignore": "!keep.log\nsecret.txt\n",
      "sub/keep.log": "",
      "sub/drop.log": "",
      "sub/secret.txt": "",
      "sub/fine.txt": "",
    });
    expect(await findFilesTool.run({ pattern: "**/*" }, ctx)).toBe(["a.txt", "sub/fine.txt", "sub/keep.log"].join("\n"));
  });

  it("does not look inside a folder the rules leave out, as git does not", async () => {
    // git cannot bring back a file whose folder is ignored, so neither does the walk.
    const ctx = await tempContext();
    await files(ctx.root, { ".gitignore": "node_modules/\n!node_modules/x/keep.ts\n", "node_modules/x/keep.ts": "", "a.ts": "" });
    expect(await findFilesTool.run({ pattern: "**/*.ts" }, ctx)).toBe("a.ts");
  });

  it("ignores a .gitignore line that does not parse, as git does", async () => {
    const ctx = await tempContext();
    await files(ctx.root, { ".gitignore": "[\n*.log\n", "a.log": "", "[": "", "b.txt": "" });
    expect(await findFilesTool.run({ pattern: "**/*" }, ctx)).toBe(["[", "b.txt"].join("\n"));
  });

  it("takes no rules from a .gitignore that is a hard link to one of the data folder's files", async () => {
    const ctx = await tempContext();
    await files(ctx.root, { "data/chatgpt.json": "*.txt\n", "a.txt": "" });
    vi.stubEnv("TACHI_DATA_DIR", path.join(ctx.root, "data"));
    linkSync(path.join(ctx.root, "data", "chatgpt.json"), path.join(ctx.root, ".gitignore"));
    expect(await findFilesTool.run({ pattern: "**/*.txt" }, ctx)).toBe("a.txt");
  });

  it("does not follow a .gitignore that is a symbolic link, as git does not", async ({ skip }) => {
    const ctx = await tempContext();
    await files(ctx.root, { rules: "*.txt\n", "a.txt": "" });
    // Windows makes a file symlink only with Developer Mode or as an administrator.
    const made = await symlink("rules", path.join(ctx.root, ".gitignore"), "file").then(
      () => true,
      (err: NodeJS.ErrnoException) => {
        if (err.code !== "EPERM") throw err;
        return false;
      },
    );
    if (!made) skip("this system cannot make a file symlink without more rights");
    expect(await findFilesTool.run({ pattern: "**/*.txt" }, ctx)).toBe("a.txt");
  });

  it("follows no links or junctions", async () => {
    const ctx = await tempContext();
    const elsewhere = tempDir("tachi-outside-");
    await files(elsewhere, { "far.ts": "" });
    await files(ctx.root, { "near.ts": "" });
    // A junction needs no special rights on Windows; on other systems this makes a directory symlink.
    await symlink(elsewhere, path.join(ctx.root, "linked"), "junction");
    await symlink(ctx.root, path.join(ctx.root, "loop"), "junction");
    expect(await findFilesTool.run({ pattern: "**/*.ts" }, ctx)).toBe("near.ts");
  });

  it("skips Tachikoma's data folder inside the project", async () => {
    const ctx = await tempContext();
    await files(ctx.root, { "data/chatgpt.json": "{}", "a.json": "" });
    vi.stubEnv("TACHI_DATA_DIR", path.join(ctx.root, "data"));
    expect(await findFilesTool.run({ pattern: "**/*.json" }, ctx)).toBe("a.json");
  });

  it("refuses a project inside the data folder", async () => {
    const ctx = await tempContext();
    vi.stubEnv("TACHI_DATA_DIR", ctx.root);
    await expect(findFilesTool.run({ pattern: "**/*" }, ctx)).rejects.toThrow("Tachikoma's data folder");
  });

  it("leaves out the settings and keys files when the project is the home folder", async () => {
    const ctx = await settingsHome();
    expect(await findFilesTool.run({ pattern: ".tachikoma/**" }, ctx)).toBe(".tachikoma/errors.jsonl");
  });

  it("cuts a long list and says how many more there were", async () => {
    const ctx = await tempContext();
    const name = (n: number) => `${String(n).padStart(3, "0")}${"x".repeat(140)}.txt`;
    await files(ctx.root, Object.fromEntries(Array.from({ length: 250 }, (_, n) => [name(n), ""])));
    const out = await findFilesTool.run({ pattern: "*.txt" }, ctx);
    expect(out.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT);
    const shown = out.split("\n").slice(0, -1);
    expect(shown[0]).toBe(name(0));
    expect(out.split("\n").at(-1)).toBe(`(${250 - shown.length} more files not shown)`);
  });

  it("stops when the turn is stopped", async () => {
    const ctx = await tempContext();
    await files(ctx.root, { "a.ts": "" });
    const stop = new AbortController();
    stop.abort();
    await expect(findFilesTool.run({ pattern: "**/*" }, { ...ctx, signal: stop.signal })).rejects.toThrow();
  });
});

describe("search_files", () => {
  it("gives each matching line as path:line: text, in path order", async () => {
    const ctx = await tempContext();
    await files(ctx.root, { "src/b.ts": "one\nlogin()\n", "src/a.ts": "login\r\nother\r\nre-login\r\n", "c.md": "nothing" });
    expect(await searchFilesTool.run({ pattern: "log+in" }, ctx)).toBe("src/a.ts:1: login\nsrc/a.ts:3: re-login\nsrc/b.ts:2: login()");
  });

  it("narrows to a folder or one file with path, and by name with glob", async () => {
    const ctx = await tempContext();
    await files(ctx.root, { "src/a.ts": "x", "src/a.js": "x", "lib/b.ts": "x", "src/deep/c.ts": "x" });
    expect(await searchFilesTool.run({ pattern: "x", path: "src" }, ctx)).toBe("src/a.js:1: x\nsrc/a.ts:1: x\nsrc/deep/c.ts:1: x");
    expect(await searchFilesTool.run({ pattern: "x", path: "src/a.ts" }, ctx)).toBe("src/a.ts:1: x");
    expect(await searchFilesTool.run({ pattern: "x", glob: "*.ts" }, ctx)).toBe("lib/b.ts:1: x\nsrc/a.ts:1: x\nsrc/deep/c.ts:1: x");
    // A glob with a slash in it is matched against the path.
    expect(await searchFilesTool.run({ pattern: "x", glob: "src/*.ts" }, ctx)).toBe("src/a.ts:1: x");
  });

  it("keeps the project's .gitignore rules when narrowed to a folder or a file", async () => {
    const ctx = await tempContext();
    await files(ctx.root, { ".gitignore": "*.gen.ts\n", "src/a.ts": "x", "src/a.gen.ts": "x" });
    expect(await searchFilesTool.run({ pattern: "x", path: "src" }, ctx)).toBe("src/a.ts:1: x");
    expect(await searchFilesTool.run({ pattern: "x", path: "src/a.gen.ts" }, ctx)).toBe("No lines match x");
  });

  it("skips binary files", async () => {
    const ctx = await tempContext();
    await files(ctx.root, { "a.txt": "needle" });
    await writeFile(path.join(ctx.root, "b.bin"), Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x00, 0x01]));
    expect(await searchFilesTool.run({ pattern: "needle" }, ctx)).toBe("a.txt:1: needle");
  });

  it("asks before searching outside the project", async () => {
    const ctx = await tempContext("project", [false, true]);
    const elsewhere = tempDir("tachi-outside-");
    await files(elsewhere, { "notes.txt": "secret" });
    await expect(searchFilesTool.run({ pattern: "secret", path: elsewhere }, ctx)).rejects.toThrow("The user declined");
    expect(await searchFilesTool.run({ pattern: "secret", path: elsewhere }, ctx)).toBe(`${path.join(await realpath(elsewhere), "notes.txt")}:1: secret`);
    expect(ctx.asked).toEqual([`search ${path.resolve(elsewhere)}`, `search ${path.resolve(elsewhere)}`]);
  });

  it("refuses the data folder in every mode", async () => {
    const ctx = await tempContext("never");
    await files(ctx.root, { "data/chatgpt.json": "token" });
    vi.stubEnv("TACHI_DATA_DIR", path.join(ctx.root, "data"));
    await expect(searchFilesTool.run({ pattern: "token", path: "data" }, ctx)).rejects.toThrow("Tachikoma's data folder");
    expect(await searchFilesTool.run({ pattern: "token" }, ctx)).toBe("No lines match token");
  });

  it("skips a hard link to one of the data folder's files, as read_file refuses it", async () => {
    const ctx = await tempContext();
    await files(ctx.root, { "data/chatgpt.json": "token", "a.txt": "token" });
    vi.stubEnv("TACHI_DATA_DIR", path.join(ctx.root, "data"));
    linkSync(path.join(ctx.root, "data", "chatgpt.json"), path.join(ctx.root, "innocent.json"));
    expect(await searchFilesTool.run({ pattern: "token" }, ctx)).toBe("a.txt:1: token");
  });

  it("leaves out the settings and keys files when the project is the home folder, and a hard link to one", async () => {
    const ctx = await settingsHome();
    linkSync(path.join(ctx.root, ".tachikoma", "settings.json"), path.join(ctx.root, "innocent.json"));
    expect(await searchFilesTool.run({ pattern: "token" }, ctx)).toBe(".tachikoma/errors.jsonl:1: token");
    expect(await searchFilesTool.run({ pattern: "token", path: ".tachikoma" }, ctx)).toBe(".tachikoma/errors.jsonl:1: token");
  });

  // Windows gives each a short name on a volume that makes them (SETTIN~1.JSO).
  it("refuses the settings and keys files by their short names", async ({ skip }) => {
    const ctx = await settingsHome();
    const folder = path.join(ctx.root, ".tachikoma");
    const short = ["settings.json", "keybindings.json", "settings.json.lock"].map((name) => shortName(folder, name));
    if (short.some((s) => !s)) skip("this system or volume makes no short names");
    for (const s of short) {
      await expect(searchFilesTool.run({ pattern: "token", path: `.tachikoma/${s}` }, ctx)).rejects.toThrow("is one of Tachikoma's settings files");
    }
  });

  it("says when the pattern is not a regular expression", async () => {
    const ctx = await tempContext();
    await expect(searchFilesTool.run({ pattern: "a(" }, ctx)).rejects.toThrow("a( is not a regular expression: Invalid regular expression: /a(/: Unterminated group");
    await expect(searchFilesTool.run({ pattern: "(?i)max" }, ctx)).rejects.toThrow(
      "(?i)max is not a regular expression: Invalid regular expression: /(?i)max/: Invalid group. JavaScript has no flags inside a pattern, such as (?i); search_files matches case exactly, so give both cases where it matters, as in [Mm]ax",
    );
  });

  it("cuts long output and says how many more lines there were", async () => {
    const ctx = await tempContext();
    await files(ctx.root, { "a.txt": Array.from({ length: 2000 }, (_, n) => `match ${n} ${"y".repeat(20)}`).join("\n") });
    const out = await searchFilesTool.run({ pattern: "match" }, ctx);
    expect(out.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT);
    const shown = out.split("\n").slice(0, -1);
    expect(shown[0]).toBe(`a.txt:1: match 0 ${"y".repeat(20)}`);
    expect(out.split("\n").at(-1)).toBe(`(${2000 - shown.length} more matching lines not shown)`);
  });

  it("cuts a matching line at 1,000 characters, saying how many more it had", async () => {
    const ctx = await tempContext();
    const long = `match ${"y".repeat(MAX_TOOL_OUTPUT)}`;
    const whole = `match ${"z".repeat(994)}`; // 1,000 characters
    await files(ctx.root, { "a.txt": long, "b.txt": whole });
    const cut = `${long.slice(0, 1000)} [cut: ${long.length - 1000} more characters]`;
    expect(await searchFilesTool.run({ pattern: "match" }, ctx)).toBe(`a.txt:1: ${cut}\nb.txt:1: ${whole}`);
  });

  it("works when Node runs the worker's code as a module, as a flag such as --input-type=module makes it", { timeout: 15_000 }, async () => {
    // The worker inherits the flags Node started with. Each start takes about a second; 15 s, as for
    // the other tests that start processes (tests/cli.test.ts).
    const ctx = await tempContext();
    await files(ctx.root, { "a.txt": "needle" });
    const url = (p: string) => JSON.stringify(pathToFileURL(path.resolve(p)).href);
    const script = [
      `import { searchFilesTool } from ${url("src/tools/search.ts")};`,
      `import { PermissionGate } from ${url("src/core/permissions.ts")};`,
      `import { LocalWorkspace } from ${url("src/exec/local.ts")};`,
      "const root = process.argv[1];",
      'const ctx = { root, workspace: new LocalWorkspace(root), gate: new PermissionGate("project", async () => false) };',
      'console.log(await searchFilesTool.run({ pattern: "needle" }, ctx));',
    ].join("\n");
    const r = spawnSync(process.execPath, ["--import", pathToFileURL(path.resolve("node_modules/tsx/dist/loader.mjs")).href, "--input-type=module", "-e", script, ctx.root], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.stdout.trim()).toBe("a.txt:1: needle");
  });

  it("stops a pattern that would take practically forever when the turn is stopped", async () => {
    // (a+)+$ on 28 letters and a b took 20 s on 2026-10-26; each letter more about doubles it.
    const ctx = await tempContext();
    await files(ctx.root, { "a.txt": `${"a".repeat(40)}b` });
    const stop = new AbortController();
    const started = Date.now();
    setTimeout(() => stop.abort(), 300);
    await expect(searchFilesTool.run({ pattern: "(a+)+$" }, { ...ctx, signal: stop.signal })).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

// Release 7 plan, Task 14: find_files and search_files reach the project only through the Workspace, here a fake one for
// a made-up folder that is on no disk. The question comes first, as before: nothing is searched when it is declined.
describe("the search tools through the Workspace", () => {
  it("find and search through it, asking before a search outside the project", async () => {
    const root = path.resolve("/made/up/project");
    const { workspace, calls } = fakeWorkspace(root);
    const ctx = { ...(await tempContext("ask", [false, true])), root, workspace };
    expect(await findFilesTool.run({ pattern: "**/*.ts" }, ctx)).toBe("made/up.ts");
    await expect(searchFilesTool.run({ pattern: "up", path: "../elsewhere" }, ctx)).rejects.toThrow("The user declined");
    expect(await searchFilesTool.run({ pattern: "up", path: "../elsewhere", glob: "*.ts" }, ctx)).toBe("made/up.ts:1: made up");
    expect(calls).toEqual(["resolve .", "find . **/*.ts", "resolve ../elsewhere", "resolve ../elsewhere", "search ../elsewhere up *.ts"]);
    const elsewhere = path.resolve(root, "../elsewhere");
    expect(ctx.asked).toEqual([`search ${elsewhere}`, `search ${elsewhere}`]);
  });
});

// Release 12b plan, step 6 (the design's choice 12): find and search through a host workspace made with places inside
// the data folder; the rest of the data folder stays refused, and so do its .gitignore files.
describe("the search tools in a place in the data folder", () => {
  const refused = "is in Tachikoma's data folder, which the file tools never touch";
  // A folder the test made holding the data folder, with the login file, a session, a writer's folder beside its
  // work/ (`work`), another writer's, and a file of the folder's own.
  async function world() {
    const top = tempDir("tachi-data-");
    const data = path.join(top, "data");
    await files(top, {
      "own.txt": "token own",
      "data/chatgpt.json": "token",
      "data/sessions/s1.jsonl": "token session",
      "data/writers/s1/t2/manifest.json": "token manifest",
      "data/writers/s1/t2/base/a.txt": "token base",
      "data/writers/s1/t2/work/a.txt": "token work",
      "data/writers/s1/t2/work/src/b.txt": "token deeper",
      "data/writers/s1/t3/work/b.txt": "token other",
    });
    vi.stubEnv("TACHI_DATA_DIR", data);
    return { top, data, work: path.join(data, "writers", "s1", "t2", "work") };
  }
  function context(root: string, places: Place[]) {
    return { root, executor: new LocalExecutor(), workspace: new LocalWorkspace(root, places), gate: new PermissionGate("never", async () => false) };
  }

  it("find and search inside a place for reading and writing, as its root", async () => {
    const { work } = await world();
    const ctx = context(work, [{ path: work, write: true }]);
    expect(await findFilesTool.run({ pattern: "**/*.txt" }, ctx)).toBe("a.txt\nsrc/b.txt");
    expect(await searchFilesTool.run({ pattern: "token" }, ctx)).toBe("a.txt:1: token work\nsrc/b.txt:1: token deeper");
    expect(await searchFilesTool.run({ pattern: "token", path: "src" }, ctx)).toBe("src/b.txt:1: token deeper");
  });

  it("find and search a place inside the project, and nothing else of the data folder", async () => {
    const { top } = await world();
    const work = path.join(top, "data", "writers", "s1", "t2", "work");
    for (const write of [true, false]) {
      const ctx = context(top, [{ path: work, write }]);
      const inWork = ["data/writers/s1/t2/work/a.txt", "data/writers/s1/t2/work/src/b.txt"];
      expect(await findFilesTool.run({ pattern: "**/*" }, ctx)).toBe([...inWork, "own.txt"].join("\n"));
      expect(await searchFilesTool.run({ pattern: "token" }, ctx)).toBe(`${inWork[0]}:1: token work\n${inWork[1]}:1: token deeper\nown.txt:1: token own`);
      expect(await searchFilesTool.run({ pattern: "token", path: "data/writers/s1/t2/work/src" }, ctx)).toBe(`${inWork[1]}:1: token deeper`);
    }
  });

  it("refuse a neighbouring folder, a file beside the place, the sessions folder, and links out of the place", async () => {
    const { top, data, work } = await world();
    await symlink(path.join(data, "sessions"), path.join(work, "abs"), "junction");
    await symlink(path.join(data, "sessions"), path.join(top, "hop"), "junction");
    await symlink(path.join(top, "hop"), path.join(work, "chain"), "junction");
    const ctx = context(work, [{ path: work, write: true }]);
    const others = [path.join(data, "writers", "s1", "t3", "work"), path.join(data, "writers", "s1", "t2", "manifest.json"), path.join(data, "writers", "s1", "t2", "base"), path.join(data, "sessions"), "..", "abs", "chain"];
    for (const p of others) await expect(searchFilesTool.run({ pattern: "token", path: p }, ctx)).rejects.toThrow(refused);
    // No link is followed, so the walk does not leave the place.
    expect(await findFilesTool.run({ pattern: "**/*" }, ctx)).toBe("a.txt\nsrc/b.txt");
  });

  it("refuse a relative link out of the place", async ({ skip }) => {
    const { work } = await world();
    const made = await symlink(path.join("..", "..", "t3", "work"), path.join(work, "rel"), "dir").then(
      () => true,
      (err: NodeJS.ErrnoException) => {
        if (err.code !== "EPERM") throw err;
        return false;
      },
    );
    if (!made) skip("this system cannot make a relative folder symlink without more rights");
    const ctx = context(work, [{ path: work, write: true }]);
    await expect(searchFilesTool.run({ pattern: "token", path: "rel" }, ctx)).rejects.toThrow(refused);
    expect(await findFilesTool.run({ pattern: "**/*" }, ctx)).toBe("a.txt\nsrc/b.txt");
  });

  it("skip a hard link in the place to one of the data folder's files, and search one to another of the place's", async () => {
    const { data, work } = await world();
    linkSync(path.join(data, "chatgpt.json"), path.join(work, "token.json"));
    linkSync(path.join(work, "a.txt"), path.join(work, "again.txt"));
    const ctx = context(work, [{ path: work, write: true }]);
    expect(await searchFilesTool.run({ pattern: "token" }, ctx)).toBe("a.txt:1: token work\nagain.txt:1: token work\nsrc/b.txt:1: token deeper");
  });

  it("take the place's .gitignore with another name in the place, but not one that is another name of a data folder's file", async () => {
    const { data, work } = await world();
    await files(work, { "rules.txt": "src/\n" });
    linkSync(path.join(work, "rules.txt"), path.join(work, ".gitignore"));
    const ctx = context(work, [{ path: work, write: true }]);
    expect(await findFilesTool.run({ pattern: "**/*.txt" }, ctx)).toBe("a.txt\nrules.txt");
    const other = path.join(data, "writers", "s1", "t3", "work");
    await files(data, { "rules": "*.txt\n" });
    linkSync(path.join(data, "rules"), path.join(other, ".gitignore"));
    expect(await findFilesTool.run({ pattern: "**/*.txt" }, context(other, [{ path: other, write: true }]))).toBe("b.txt");
  });

  it("read no .gitignore in the data folder outside the place", async () => {
    const { top, data } = await world();
    await files(data, { ".gitignore": "*.txt\n", "writers/s1/t2/.gitignore": "a.txt\n" });
    const work = path.join(data, "writers", "s1", "t2", "work");
    const ctx = context(top, [{ path: work, write: true }]);
    expect(await findFilesTool.run({ pattern: "data/**/*" }, ctx)).toBe("data/writers/s1/t2/work/a.txt\ndata/writers/s1/t2/work/src/b.txt");
    expect(await searchFilesTool.run({ pattern: "token", path: "data/writers/s1/t2/work" }, ctx)).toBe("data/writers/s1/t2/work/a.txt:1: token work\ndata/writers/s1/t2/work/src/b.txt:1: token deeper");
  });

  // Step 6's review: a place that is the data folder, or holds it, is ignored, so the walk still skips the data folder.
  it("ignore a place that is the data folder or holds it", async () => {
    const { top, data } = await world();
    for (const place of [data, top]) {
      const ctx = context(top, [{ path: place, write: true }]);
      expect(await findFilesTool.run({ pattern: "**/*" }, ctx)).toBe("own.txt");
      expect(await searchFilesTool.run({ pattern: "token" }, ctx)).toBe("own.txt:1: token own");
      await expect(searchFilesTool.run({ pattern: "token", path: "data" }, ctx)).rejects.toThrow(refused);
    }
  });

  it("refuse all of the data folder, the place included, with no list", async () => {
    const { top, work } = await world();
    await expect(findFilesTool.run({ pattern: "**/*" }, context(work, []))).rejects.toThrow(refused);
    await expect(searchFilesTool.run({ pattern: "token" }, context(work, []))).rejects.toThrow(refused);
    expect(await findFilesTool.run({ pattern: "**/*" }, context(top, []))).toBe("own.txt");
    await expect(searchFilesTool.run({ pattern: "token", path: "data/writers/s1/t2/work" }, context(top, []))).rejects.toThrow(refused);
  });
});

describe("the lead's tools", () => {
  it("include the search tools, shown on screen by their pattern", () => {
    expect(TOOLS.map((t) => t.spec.name)).toEqual(expect.arrayContaining(["find_files", "search_files"]));
    expect(brief("find_files", { pattern: "src/**/*.ts" })).toBe("src/**/*.ts");
    expect(brief("search_files", { pattern: "log+in", path: "src" })).toBe("log+in");
  });
});
