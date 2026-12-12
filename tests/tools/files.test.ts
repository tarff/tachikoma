import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, realpathSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tryLock } from "../../src/auth/lock.js";
import { type Mode, PermissionGate } from "../../src/core/permissions.js";
import { inKeptCopy } from "../../src/core/writerText.js";
import { MAX_TOOL_OUTPUT } from "../../src/exec/executor.js";
import { LocalExecutor, LocalWorkspace } from "../../src/exec/local.js";
import { BoxWorkspace } from "../../src/sandbox/boxWorkspace.js";
import { type DockerRun, launch } from "../../src/sandbox/docker.js";
import { inMergeLock, mergeLockFile } from "../../src/sandbox/mergeLock.js";
import type { Changing, ToolContext } from "../../src/tools/tool.js";
import { editFileTool, programEnvironment, readFileTool, inData, inSettings, type Place, resolveIn, sameIgnoringCase, writeFileTool } from "../../src/tools/files.js";
import { searchFilesTool } from "../../src/tools/search.js";
import { fakeWorkspace, shortName, tempContext, tempDir } from "../helpers.js";

const onShare = (abs: string) =>
  `${abs} is a network or device path not written as a path in the project, so the file tools do not open it; a shell command can reach it, after asking`;

describe("resolveIn", () => {
  it("marks paths that leave the project", () => {
    const root = path.resolve("/proj");
    expect(resolveIn(root, "a/b.txt").outside).toBe(false);
    expect(resolveIn(root, "../x").outside).toBe(true);
    expect(resolveIn(root, path.resolve("/elsewhere/x")).outside).toBe(true);
    expect(resolveIn(root, "..foo").outside).toBe(false); // a file named "..foo" is inside
  });
});

describe("a program's environment, on Linux", () => {
  it("is found by its real path, a thread's included", () => {
    expect(programEnvironment("/proc/1234/environ")).toBe(true);
    expect(programEnvironment("/proc/1234/task/1235/environ")).toBe(true);
    expect(programEnvironment("/proc/1234/cmdline")).toBe(false);
    expect(programEnvironment("/home/me/proc/1234/environ")).toBe(false);
  });

  it.runIf(process.platform === "linux")("is refused after following /proc/self", () => {
    expect(() => resolveIn("/tmp", "/proc/self/environ")).toThrow("/proc/self/environ is a program's environment, which can hold API keys, so the file tools never read it");
  });
});

describe("the data folder", () => {
  afterEach(() => vi.unstubAllEnvs());

  // The project itself holds the data folder here, so `never` mode would otherwise allow everything.
  async function setup() {
    const ctx = await tempContext("never");
    const data = path.join(ctx.root, "data");
    await mkdir(data);
    await writeFile(path.join(data, "chatgpt.json"), "{}");
    vi.stubEnv("TACHI_DATA_DIR", data);
    return ctx;
  }

  it("is refused to every file tool, even in never mode", async () => {
    const ctx = await setup();
    const refused = "is in Tachikoma's data folder, which the file tools never touch";
    await expect(readFileTool.run({ path: "data/chatgpt.json" }, ctx)).rejects.toThrow(refused);
    await expect(writeFileTool.run({ path: "data/new.json", content: "x" }, ctx)).rejects.toThrow(refused);
    await expect(editFileTool.run({ path: "data/chatgpt.json", old_text: "{}", new_text: "[]" }, ctx)).rejects.toThrow(refused);
    await expect(readFileTool.run({ path: "data" }, ctx)).rejects.toThrow(refused);
    expect(await readFile(path.join(ctx.root, "data", "chatgpt.json"), "utf8")).toBe("{}");
  });

  it("is refused through a link too", async () => {
    const ctx = await setup();
    // A junction on Windows needs no special rights; elsewhere it is an ordinary symlink.
    await symlink(path.join(ctx.root, "data"), path.join(ctx.root, "innocent"), "junction");
    await expect(readFileTool.run({ path: "innocent/chatgpt.json" }, ctx)).rejects.toThrow("Tachikoma's data folder");
  });

  // From the outside review of PR #8: a project folder the lookup cannot place still refuses the data folder.
  it("is refused when the project's own folder cannot be looked up", async () => {
    const ctx = await setup();
    const real = realpathSync.native;
    const native = vi.spyOn(realpathSync, "native").mockImplementation((p, ...rest) => {
      if (p === ctx.root) throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${ctx.root}'`), { code: "ENOENT" });
      return real(p, ...rest);
    });
    try {
      expect(() => resolveIn(ctx.root, "data/chatgpt.json")).toThrow("Tachikoma's data folder");
      expect(() => resolveIn(ctx.root, "data/chatgpt.json", { trusted: true })).toThrow("Tachikoma's data folder");
    } finally {
      native.mockRestore();
    }
  });

  it("is refused through a hard link to one of its files", async () => {
    const ctx = await setup();
    linkSync(path.join(ctx.root, "data", "chatgpt.json"), path.join(ctx.root, "innocent.json"));
    await expect(readFileTool.run({ path: "innocent.json" }, ctx)).rejects.toThrow("Tachikoma's data folder");
    await expect(writeFileTool.run({ path: "innocent.json", content: "x" }, ctx)).rejects.toThrow("Tachikoma's data folder");
    expect(await readFile(path.join(ctx.root, "data", "chatgpt.json"), "utf8")).toBe("{}");
    // Other hard-linked files, as a pnpm project is full of, are still read.
    await writeFile(path.join(ctx.root, "a.txt"), "fine");
    linkSync(path.join(ctx.root, "a.txt"), path.join(ctx.root, "b.txt"));
    expect(await readFileTool.run({ path: "b.txt" }, ctx)).toBe("     1\tfine");
  });

  // Windows reaches one folder by its short name (TACHIK~1), by \\?\ and by the loopback share
  // \\localhost\C$, and macOS ignores case. Each spelling that reaches the file on this machine is tried.
  it.runIf(process.platform === "win32" || process.platform === "darwin")("is refused by every spelling that reaches it", async () => {
    const ctx = await tempContext("never");
    const data = path.join(ctx.root, "tachikoma");
    await mkdir(data);
    await writeFile(path.join(data, "chatgpt.json"), "{}");
    vi.stubEnv("TACHI_DATA_DIR", data);
    const file = path.join(data, "chatgpt.json");
    const spellings = [path.join(ctx.root, "TACHIKOMA", "chatgpt.json")];
    if (process.platform === "win32") {
      const short = /(\S+~\d+)\s+tachikoma\s*$/im.exec(execFileSync("cmd", ["/c", "dir", "/x", ctx.root], { encoding: "utf8" }))?.[1];
      if (short) spellings.push(path.join(ctx.root, short, "chatgpt.json"));
      spellings.push(`\\\\?\\${file}`, `\\\\localhost\\${file[0]}$${file.slice(2)}`);
    }
    const reaching = spellings.filter((p) => existsSync(p));
    expect(reaching.length).toBeGreaterThan(0);
    for (const p of reaching) {
      // The loopback share is refused before the disk, as any share outside the project is (review fixes plan, fix 2).
      const words = p.startsWith("\\\\localhost") ? onShare(p) : "Tachikoma's data folder";
      await expect(readFileTool.run({ path: p }, ctx)).rejects.toThrow(words);
      await expect(writeFileTool.run({ path: p, content: "x" }, ctx)).rejects.toThrow(words);
    }
    expect(await readFile(file, "utf8")).toBe("{}");
  });

  // Windows cannot stat a drive's root spelled \\?\C:\ (EISDIR), which the walk up from a \\?\ path reaches.
  it.runIf(process.platform === "win32")("reads and writes a long path (\\\\?\\) outside it, once it exists", async () => {
    const ctx = await tempContext("never");
    await mkdir(path.join(ctx.root, "tachikoma"));
    vi.stubEnv("TACHI_DATA_DIR", path.join(ctx.root, "tachikoma"));
    const file = `\\\\?\\${path.join(ctx.root, "a.txt")}`;
    await writeFileTool.run({ path: file, content: "fine" }, ctx);
    expect(await readFileTool.run({ path: file }, ctx)).toBe("     1\tfine");
  });

  // As for the settings folder (the security review's finding 5, release 6 plan, choice 30): before the data folder is
  // made only its path can match it, and macOS's disks, as Windows', ignore case.
  // The system's own path rules are passed in with it, so on any machine, Windows included, whose paths ignore case
  // anyway, only the case rule matches macOS's .TACHIKOMA-DATA (found at the combined review). None of these exist.
  it("matches its path, and paths inside it, ignoring case on Windows and macOS, and exactly elsewhere", () => {
    expect(inData("/Users/me/.tachikoma-data", "/Users/me/.TACHIKOMA-DATA", "darwin")).toBe(true);
    expect(inData("/Users/me/.tachikoma-data", "/Users/me/.Tachikoma-Data/auth/chatgpt.json", "darwin")).toBe(true);
    expect(inData("C:\\Users\\me\\tachikoma", "c:\\users\\ME\\TACHIKOMA\\x", "win32")).toBe(true);
    expect(inData("/home/me/.tachikoma-data", "/home/me/.TACHIKOMA-DATA/chatgpt.json", "linux")).toBe(false);
    expect(inData("/home/me/.tachikoma-data", "/home/me/.tachikoma-data/chatgpt.json", "linux")).toBe(true);
    expect(inData("/Users/me/.tachikoma-data", "/Users/me/.tachikoma-data2/x", "darwin")).toBe(false);
  });

  it.runIf(process.platform === "win32" || process.platform === "darwin")("is refused before it exists by another case of its name", async () => {
    const ctx = await tempContext("never");
    vi.stubEnv("TACHI_DATA_DIR", path.join(ctx.root, "tachikoma"));
    const p = path.join("TACHIKOMA", "chatgpt.json");
    await expect(writeFileTool.run({ path: p, content: "{}" }, ctx)).rejects.toThrow("Tachikoma's data folder");
    expect(existsSync(path.join(ctx.root, "TACHIKOMA"))).toBe(false);
  });

  it("leaves a folder whose name only starts the same alone", async () => {
    const ctx = await setup();
    await writeFile(path.join(ctx.root, "data2.txt"), "fine");
    expect(await readFileTool.run({ path: "data2.txt" }, ctx)).toBe("     1\tfine");
  });
});

// Release 12b plan, step 6 (the design's choice 12): the host workspace made with places inside the data folder, each
// for reading and writing or for reading only; every other path there stays refused, after links are followed.
describe("a place in the data folder", () => {
  afterEach(() => vi.unstubAllEnvs());
  const refused = "is in Tachikoma's data folder, which the file tools never touch";

  // A folder the test made holding the data folder, with the login file, a session, and two writers' folders; `work` is
  // t2's work/.
  async function world() {
    const top = tempDir("tachi-data-");
    const data = path.join(top, "data");
    const tree: Record<string, string> = {
      "chatgpt.json": "{}",
      "sessions/s1.jsonl": "session",
      "writers/s1/t2/manifest.json": "manifest",
      "writers/s1/t2/base/a.txt": "base",
      "writers/s1/t2/work/a.txt": "work",
      "writers/s1/t3/work/b.txt": "other",
    };
    for (const [p, text] of Object.entries(tree)) {
      await mkdir(path.dirname(path.join(data, p)), { recursive: true });
      await writeFile(path.join(data, p), text);
    }
    vi.stubEnv("TACHI_DATA_DIR", data);
    return { top, data, work: path.join(data, "writers", "s1", "t2", "work") };
  }
  // A context whose host workspace is made with `places`, in never mode unless told.
  function context(root: string, places: Place[], mode: Mode = "never", answers: boolean[] = []) {
    const asked: string[] = [];
    const gate = new PermissionGate(mode, async (summary) => (asked.push(summary), answers.shift() ?? false));
    return { root, executor: new LocalExecutor(), workspace: new LocalWorkspace(root, places), gate, asked };
  }

  it("lets read, write and edit work inside a place for reading and writing", async () => {
    const { work } = await world();
    const ctx = context(work, [{ path: work, write: true }]);
    expect(await readFileTool.run({ path: "a.txt" }, ctx)).toBe("     1\twork");
    await writeFileTool.run({ path: "new/n.txt", content: "made" }, ctx);
    await editFileTool.run({ path: "a.txt", old_text: "work", new_text: "edited" }, ctx);
    expect(await readFile(path.join(work, "new", "n.txt"), "utf8")).toBe("made");
    expect(await readFile(path.join(work, "a.txt"), "utf8")).toBe("edited");
  });

  it("refuses a neighbouring folder, a file beside the place and the sessions folder, with today's words", async () => {
    const { data, work } = await world();
    const ctx = context(work, [{ path: work, write: true }]);
    const others = [path.join(data, "writers", "s1", "t3", "work", "b.txt"), path.join(data, "writers", "s1", "t2", "manifest.json"), path.join(data, "writers", "s1", "t2", "base", "a.txt"), path.join(data, "sessions", "s1.jsonl")];
    for (const p of others) {
      await expect(readFileTool.run({ path: p }, ctx)).rejects.toThrow(`${p} ${refused}`);
      await expect(writeFileTool.run({ path: p, content: "x" }, ctx)).rejects.toThrow(`${p} ${refused}`);
      await expect(editFileTool.run({ path: p, old_text: "o", new_text: "x" }, ctx)).rejects.toThrow(`${p} ${refused}`);
    }
    // Relative to the place too, and a new file beside it.
    await expect(readFileTool.run({ path: "../manifest.json" }, ctx)).rejects.toThrow(refused);
    await expect(writeFileTool.run({ path: "../new.txt", content: "x" }, ctx)).rejects.toThrow(refused);
    expect(existsSync(path.join(data, "writers", "s1", "t2", "new.txt"))).toBe(false);
    expect(await readFile(path.join(data, "sessions", "s1.jsonl"), "utf8")).toBe("session");
  });

  it("refuses a link from the place into the rest of the data folder, written as an absolute path or a chain of two", async () => {
    const { top, data, work } = await world();
    const ctx = context(work, [{ path: work, write: true }]);
    // Junctions on Windows (absolute, no special rights needed); elsewhere ordinary symlinks.
    await symlink(path.join(data, "sessions"), path.join(work, "abs"), "junction");
    await symlink(path.join(data, "sessions"), path.join(top, "hop"), "junction");
    await symlink(path.join(top, "hop"), path.join(work, "chain"), "junction");
    for (const link of ["abs", "chain"]) {
      await expect(readFileTool.run({ path: `${link}/s1.jsonl` }, ctx)).rejects.toThrow(refused);
      await expect(writeFileTool.run({ path: `${link}/new.txt`, content: "x" }, ctx)).rejects.toThrow(refused);
      await expect(editFileTool.run({ path: `${link}/s1.jsonl`, old_text: "session", new_text: "x" }, ctx)).rejects.toThrow(refused);
    }
    expect(existsSync(path.join(data, "sessions", "new.txt"))).toBe(false);
    expect(await readFile(path.join(data, "sessions", "s1.jsonl"), "utf8")).toBe("session");
  });

  it("refuses a relative link from the place into the rest of the data folder", async ({ skip }) => {
    const { data, work } = await world();
    const ctx = context(work, [{ path: work, write: true }]);
    // Windows makes a relative folder symlink only with Developer Mode or as an administrator.
    const made = await symlink(path.join("..", "..", "t3", "work"), path.join(work, "rel"), "dir").then(
      () => true,
      (err: NodeJS.ErrnoException) => {
        if (err.code !== "EPERM") throw err;
        return false;
      },
    );
    if (!made) skip("this system cannot make a relative folder symlink without more rights");
    await expect(readFileTool.run({ path: "rel/b.txt" }, ctx)).rejects.toThrow(refused);
    await expect(writeFileTool.run({ path: "rel/b.txt", content: "x" }, ctx)).rejects.toThrow(refused);
    await expect(editFileTool.run({ path: "rel/b.txt", old_text: "other", new_text: "x" }, ctx)).rejects.toThrow(refused);
    expect(await readFile(path.join(data, "writers", "s1", "t3", "work", "b.txt"), "utf8")).toBe("other");
  });

  it("refuses a hard link in the place to one of the data folder's files, and protects one to a file deeper in it", async () => {
    const { data, work } = await world();
    const ctx = context(work, [{ path: work, write: true }]);
    linkSync(path.join(data, "chatgpt.json"), path.join(work, "token.json"));
    await expect(readFileTool.run({ path: "token.json" }, ctx)).rejects.toThrow(refused);
    await expect(writeFileTool.run({ path: "token.json", content: "x" }, ctx)).rejects.toThrow(refused);
    await expect(editFileTool.run({ path: "token.json", old_text: "{}", new_text: "[]" }, ctx)).rejects.toThrow(refused);
    expect(await readFile(path.join(data, "chatgpt.json"), "utf8")).toBe("{}");
    // As a hard link inside a project is today: read, and its write protected.
    linkSync(path.join(data, "sessions", "s1.jsonl"), path.join(work, "s.txt"));
    expect(await readFileTool.run({ path: "s.txt" }, ctx)).toBe("     1\tsession");
    await expect(writeFileTool.run({ path: "s.txt", content: "x" }, ctx)).rejects.toThrow("is a protected path (a file with another name)");
    expect(await readFile(path.join(data, "sessions", "s1.jsonl"), "utf8")).toBe("session");
  });

  it("lets a place for reading only be read, and refuses a write or an edit there with W65", async () => {
    const { top, work } = await world();
    const ctx = context(top, [{ path: work, write: false }]);
    const file = path.join("data", "writers", "s1", "t2", "work", "a.txt");
    expect(await readFileTool.run({ path: file }, ctx)).toBe("     1\twork");
    await expect(writeFileTool.run({ path: file, content: "x" }, ctx)).rejects.toThrow(inKeptCopy(path.join(top, file)));
    await expect(writeFileTool.run({ path: path.join("data", "writers", "s1", "t2", "work", "new.txt"), content: "x" }, ctx)).rejects.toThrow("kept copy");
    await expect(editFileTool.run({ path: file, old_text: "work", new_text: "x" }, ctx)).rejects.toThrow(inKeptCopy(path.join(top, file)));
    expect(await readFile(path.join(work, "a.txt"), "utf8")).toBe("work");
    expect(existsSync(path.join(work, "new.txt"))).toBe(false);
    // The rest of the data folder is still refused.
    await expect(readFileTool.run({ path: path.join("data", "writers", "s1", "t2", "manifest.json") }, ctx)).rejects.toThrow(refused);
  });

  // The user's choice, "Refuse first": W65 comes before the gate, so a kept copy outside the project, whose write would
  // be asked or judged, is refused with nobody asked and no judge called; its read and search are never asked nor judged,
  // as a place of the lead's, though it stays outside the project for the `paths` skills (step 20's review, F1).
  it.each(["ask", "project", "auto"] as const)("refuses a write or an edit into a place for reading only before the gate in %s mode", async (mode) => {
    const { work } = await world();
    const project = tempDir("tachi-");
    const asked: string[] = [];
    const judged: string[] = [];
    const gate = new PermissionGate(mode, async (summary) => (asked.push(summary), true), undefined, {
      root: project,
      judge: async (action) => (judged.push(action.summary), { allow: true }),
    });
    const touched: boolean[] = [];
    const ctx = {
      root: project,
      executor: new LocalExecutor(),
      workspace: new LocalWorkspace(project, [{ path: work, write: false }]),
      gate,
      touched: (_abs: string, outside: boolean) => void touched.push(outside),
    };
    const file = path.join(work, "a.txt");
    expect(await readFileTool.run({ path: file }, ctx)).toBe("     1\twork");
    expect(touched).toEqual([true]);
    expect(await searchFilesTool.run({ pattern: "work", path: work }, ctx)).toContain("a.txt:1: work");
    expect([...asked, ...judged]).toEqual([]);
    await expect(writeFileTool.run({ path: file, content: "x" }, ctx)).rejects.toThrow(inKeptCopy(file));
    await expect(writeFileTool.run({ path: path.join(work, "new.txt"), content: "x" }, ctx)).rejects.toThrow(inKeptCopy(path.join(work, "new.txt")));
    await expect(editFileTool.run({ path: file, old_text: "work", new_text: "x" }, ctx)).rejects.toThrow(inKeptCopy(file));
    expect([...asked, ...judged]).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("work");
    expect(existsSync(path.join(work, "new.txt"))).toBe(false);
  });

  // Step 6's review: a place counts only when its folder is inside the data folder; one that is the data folder, or
  // holds it, is ignored.
  it("ignores a place that is the data folder or holds it, refusing its files with today's words", async () => {
    const { top, data } = await world();
    const login = path.join(data, "chatgpt.json");
    for (const place of [data, top, path.join(data, ".", "..", "data")]) {
      for (const root of [top, path.join(data, "writers", "s1", "t2", "work")]) {
        const ctx = context(root, [{ path: place, write: true }]);
        await expect(readFileTool.run({ path: login }, ctx)).rejects.toThrow(`${login} ${refused}`);
        await expect(writeFileTool.run({ path: login, content: "x" }, ctx)).rejects.toThrow(`${login} ${refused}`);
        await expect(editFileTool.run({ path: login, old_text: "{}", new_text: "[]" }, ctx)).rejects.toThrow(`${login} ${refused}`);
      }
    }
    expect(await readFile(login, "utf8")).toBe("{}");
  });

  // Step 6's review: a path in more than one place is read-only when any of them is, whatever the order given.
  it("refuses a write with W65 in a place for writing inside one for reading only, given in either order", async () => {
    const { top, data, work } = await world();
    const t2 = path.join(data, "writers", "s1", "t2");
    const file = path.join(work, "a.txt");
    for (const places of [[{ path: t2, write: false }, { path: work, write: true }], [{ path: work, write: true }, { path: t2, write: false }]]) {
      const ctx = context(top, places);
      expect(await readFileTool.run({ path: file }, ctx)).toBe("     1\twork");
      await expect(writeFileTool.run({ path: file, content: "x" }, ctx)).rejects.toThrow(inKeptCopy(file));
      await expect(editFileTool.run({ path: file, old_text: "work", new_text: "x" }, ctx)).rejects.toThrow(inKeptCopy(file));
    }
    expect(await readFile(file, "utf8")).toBe("work");
  });

  it("refuses everything there, the place included, when the workspace is made with no list", async () => {
    const { top, work } = await world();
    const ctx = context(work, []);
    await expect(readFileTool.run({ path: "a.txt" }, ctx)).rejects.toThrow(refused);
    await expect(writeFileTool.run({ path: "a.txt", content: "x" }, ctx)).rejects.toThrow(refused);
    await expect(editFileTool.run({ path: "a.txt", old_text: "work", new_text: "x" }, ctx)).rejects.toThrow(refused);
    const lead = context(top, []);
    await expect(readFileTool.run({ path: path.join("data", "writers", "s1", "t2", "work", "a.txt") }, lead)).rejects.toThrow(refused);
    expect(await readFile(path.join(work, "a.txt"), "utf8")).toBe("work");
  });
});

describe("the settings and keys files", () => {
  afterEach(() => vi.unstubAllEnvs());

  // The project is the test's home folder, so ~/.tachikoma is inside it, where `project` and `never`
  // mode would otherwise let the model rewrite the files unasked.
  async function home(mode: Mode, names = ["settings.json", "keybindings.json", "settings.json.lock", "errors.jsonl"], answers: boolean[] = []) {
    const ctx = await tempContext(mode, answers);
    vi.stubEnv("USERPROFILE", ctx.root);
    vi.stubEnv("HOME", ctx.root);
    await mkdir(path.join(ctx.root, ".tachikoma"));
    for (const name of names) await writeFile(path.join(ctx.root, ".tachikoma", name), "{}");
    return ctx;
  }
  const refused = (abs: string) => `${abs} is one of Tachikoma's settings files, which the file tools never touch; edit it with /settings or /keybindings`;

  it.each(["ask", "project", "never"] as const)("are refused to read, write and edit in %s mode, a save's lock and temporary files too", async (mode) => {
    const ctx = await home(mode);
    for (const name of ["settings.json", "keybindings.json", "settings.json.lock", "settings.json.1234.0a1b2c3d.tmp"]) {
      const p = path.join(".tachikoma", name);
      const message = refused(path.join(ctx.root, p));
      await expect(readFileTool.run({ path: p }, ctx)).rejects.toThrow(message);
      await expect(writeFileTool.run({ path: p, content: "x" }, ctx)).rejects.toThrow(message);
      await expect(editFileTool.run({ path: p, old_text: "{}", new_text: "[]" }, ctx)).rejects.toThrow(message);
    }
    expect(ctx.asked).toEqual([]);
    for (const name of ["settings.json", "keybindings.json", "settings.json.lock"]) {
      expect(await readFile(path.join(ctx.root, ".tachikoma", name), "utf8")).toBe("{}");
    }
    expect(existsSync(path.join(ctx.root, ".tachikoma", "settings.json.1234.0a1b2c3d.tmp"))).toBe(false);
  });

  // Windows gives each a short name on a volume that makes them (SETTIN~1.JSO), and the real path keeps
  // that spelling, so only what the file is shows it is one of them. The folder's short name too.
  it.for(["ask", "project", "never"] as const)("are refused by their short names in %s mode", async (mode, { skip }) => {
    const ctx = await home(mode);
    const folder = path.join(ctx.root, ".tachikoma");
    const short = ["settings.json", "keybindings.json", "settings.json.lock"].map((name) => shortName(folder, name));
    const shortFolder = shortName(ctx.root, ".tachikoma");
    if (!shortFolder || short.some((s) => !s)) skip("this system or volume makes no short names");
    for (const p of [...short.map((s) => path.join(".tachikoma", s!)), path.join(shortFolder!, short[0]!)]) {
      const message = refused(path.join(ctx.root, p));
      await expect(readFileTool.run({ path: p }, ctx)).rejects.toThrow(message);
      await expect(editFileTool.run({ path: p, old_text: "{}", new_text: "[]" }, ctx)).rejects.toThrow(message);
      await expect(writeFileTool.run({ path: p, content: "x" }, ctx)).rejects.toThrow(message);
    }
    expect(ctx.asked).toEqual([]);
    for (const name of ["settings.json", "keybindings.json", "settings.json.lock"]) {
      expect(await readFile(path.join(folder, name), "utf8")).toBe("{}");
    }
  });

  // An editor saving the keys file can leave companions beside it, as a settings save does.
  it("refuse the keys file's companions too", async () => {
    const ctx = await home("never", ["keybindings.json.bak"]);
    for (const name of ["keybindings.json.bak", "keybindings.json.1234.0a1b2c3d.tmp"]) {
      const p = path.join(".tachikoma", name);
      await expect(readFileTool.run({ path: p }, ctx)).rejects.toThrow(refused(path.join(ctx.root, p)));
      await expect(writeFileTool.run({ path: p, content: "x" }, ctx)).rejects.toThrow(refused(path.join(ctx.root, p)));
    }
    expect(await readFile(path.join(ctx.root, ".tachikoma", "keybindings.json.bak"), "utf8")).toBe("{}");
    expect(existsSync(path.join(ctx.root, ".tachikoma", "keybindings.json.1234.0a1b2c3d.tmp"))).toBe(false);
  });

  it("are refused before they exist, so a write cannot make them", async () => {
    const ctx = await tempContext("never");
    vi.stubEnv("USERPROFILE", ctx.root);
    vi.stubEnv("HOME", ctx.root);
    for (const name of ["settings.json", "keybindings.json"]) {
      const p = path.join(".tachikoma", name);
      await expect(writeFileTool.run({ path: p, content: "{}" }, ctx)).rejects.toThrow(refused(path.join(ctx.root, p)));
    }
    expect(existsSync(path.join(ctx.root, ".tachikoma"))).toBe(false);
  });

  // The security review's finding 5 (release 6 plan, choice 30): before ~/.tachikoma is made only its path can match it,
  // and macOS's disks, as Windows', ignore case, so .TACHIKOMA is the same folder there.
  it("match their folder's path ignoring case on Windows and macOS, and exactly elsewhere", () => {
    expect(sameIgnoringCase("/Users/me/.tachikoma", "/Users/me/.TACHIKOMA", "darwin")).toBe(true);
    expect(sameIgnoringCase("C:\\Users\\me\\.tachikoma", "c:\\users\\ME\\.Tachikoma", "win32")).toBe(true);
    expect(sameIgnoringCase("/home/me/.tachikoma", "/home/me/.TACHIKOMA", "linux")).toBe(false);
    expect(sameIgnoringCase("/Users/me/.tachikoma", "/Users/me/.tachikoma2", "darwin")).toBe(false);
    // Through inSettings, with the system's own path rules, as for the data folder above. None of these exist.
    expect(inSettings("/Users/me/.tachikoma", "/Users/me/.TACHIKOMA/settings.json", "darwin")).toBe(true);
    expect(inSettings("/home/me/.tachikoma", "/home/me/.TACHIKOMA/settings.json", "linux")).toBe(false);
    expect(inSettings("/home/me/.tachikoma", "/home/me/.tachikoma/keybindings.json", "linux")).toBe(true);
  });

  it.runIf(process.platform === "win32" || process.platform === "darwin")("are refused before they exist by another case of their folder", async () => {
    const ctx = await tempContext("never");
    vi.stubEnv("USERPROFILE", ctx.root);
    vi.stubEnv("HOME", ctx.root);
    const p = path.join(".TACHIKOMA", "settings.json");
    await expect(writeFileTool.run({ path: p, content: "{}" }, ctx)).rejects.toThrow(refused(path.join(ctx.root, p)));
    expect(existsSync(path.join(ctx.root, ".TACHIKOMA"))).toBe(false);
  });

  it.each(["ask", "project", "never"] as const)("are refused through a link to their folder, and through a hard link to one, in %s mode", async (mode) => {
    const ctx = await home(mode);
    await symlink(path.join(ctx.root, ".tachikoma"), path.join(ctx.root, "innocent"), "junction");
    const p = path.join("innocent", "settings.json");
    await expect(readFileTool.run({ path: p }, ctx)).rejects.toThrow(refused(path.join(ctx.root, p)));
    await expect(writeFileTool.run({ path: p, content: "x" }, ctx)).rejects.toThrow(refused(path.join(ctx.root, p)));
    await expect(editFileTool.run({ path: p, old_text: "{}", new_text: "[]" }, ctx)).rejects.toThrow(refused(path.join(ctx.root, p)));
    linkSync(path.join(ctx.root, ".tachikoma", "keybindings.json"), path.join(ctx.root, "innocent.json"));
    await expect(readFileTool.run({ path: "innocent.json" }, ctx)).rejects.toThrow(refused(path.join(ctx.root, "innocent.json")));
    await expect(writeFileTool.run({ path: "innocent.json", content: "x" }, ctx)).rejects.toThrow(refused(path.join(ctx.root, "innocent.json")));
    expect(await readFile(path.join(ctx.root, ".tachikoma", "settings.json"), "utf8")).toBe("{}");
    expect(await readFile(path.join(ctx.root, ".tachikoma", "keybindings.json"), "utf8")).toBe("{}");
    expect(ctx.asked).toEqual([]);
  });

  // Windows and macOS ignore case, and Windows drops dots at the end of a name, so these reach the same
  // files. A path inside one would make it a folder.
  it("are refused by other spellings of their names, and to a path inside one", async () => {
    const ctx = await home("never", []);
    for (const p of ["SETTINGS.JSON", "settings.json.", "Keybindings.Json", path.join("settings.json", "x")].map((n) => path.join(".tachikoma", n))) {
      await expect(writeFileTool.run({ path: p, content: "{}" }, ctx)).rejects.toThrow(refused(path.join(ctx.root, p)));
    }
    expect(readdirSync(path.join(ctx.root, ".tachikoma"))).toEqual([]);
  });

  // Windows reaches one folder by \\?\ and by the loopback share \\localhost\C$, and macOS ignores case.
  it.runIf(process.platform === "win32" || process.platform === "darwin")("are refused by every spelling of their folder that reaches it", async () => {
    const ctx = await home("never");
    const file = path.join(ctx.root, ".tachikoma", "settings.json");
    const spellings = [path.join(ctx.root, ".TACHIKOMA", "settings.json")];
    if (process.platform === "win32") spellings.push(`\\\\?\\${file}`, `\\\\localhost\\${file[0]}$${file.slice(2)}`);
    const reaching = spellings.filter((p) => existsSync(p));
    expect(reaching.length).toBeGreaterThan(0);
    for (const p of reaching) {
      const words = p.startsWith("\\\\localhost") ? onShare(p) : refused(path.resolve(p)); // as for the data folder
      await expect(writeFileTool.run({ path: p, content: "x" }, ctx)).rejects.toThrow(words);
    }
    expect(await readFile(file, "utf8")).toBe("{}");
  });

  // `.tachikoma` is a protected folder (release 7 plan, Task 8), so each write asks, and is allowed here.
  it("leave the folder's other files, and settings files elsewhere, alone", async () => {
    const ctx = await home("ask", undefined, [true, true, true, true]);
    await mkdir(path.join(ctx.root, "project", ".tachikoma"), { recursive: true });
    for (const p of [".tachikoma/errors.jsonl", ".tachikoma/settings.json5", ".tachikoma/old-settings.json", "project/.tachikoma/settings.json"]) {
      await writeFileTool.run({ path: p, content: "fine" }, ctx);
      expect(await readFileTool.run({ path: p }, ctx)).toBe("     1\tfine");
    }
    expect(ctx.asked).toHaveLength(4);
  });
});

describe("file tools", () => {
  it("writes, then reads back", async () => {
    const ctx = await tempContext();
    await writeFileTool.run({ path: "sub/a.txt", content: "hello" }, ctx);
    expect(await readFileTool.run({ path: "sub/a.txt" }, ctx)).toBe("     1\thello");
  });

  it("numbers the lines it reads, and reads a part when given offset and limit", async () => {
    const ctx = await tempContext();
    await writeFile(path.join(ctx.root, "a.txt"), "one\r\ntwo\nthree\n");
    expect(await readFileTool.run({ path: "a.txt" }, ctx)).toBe("     1\tone\n     2\ttwo\n     3\tthree");
    expect(await readFileTool.run({ path: "a.txt", offset: 2, limit: 1 }, ctx)).toBe(
      "(showing lines 2-2 of 3; use offset and limit to read the rest)\n     2\ttwo",
    );
  });

  it("reads 2,000 lines unless told otherwise, saying so first, where a cut-off cannot hide it", async () => {
    const ctx = await tempContext();
    await writeFile(path.join(ctx.root, "a.txt"), Array.from({ length: 2500 }, (_, i) => `l${i + 1}`).join("\n"));
    const out = await readFileTool.run({ path: "a.txt" }, ctx);
    expect(out.split("\n")[0]).toBe("(showing lines 1-2000 of 2500; use offset and limit to read the rest)");
    expect(out).toContain("  2000\tl2000");
    expect(out).not.toContain("l2001");
  });

  it("says how long a file is when asked to start past its end, and when it is empty", async () => {
    const ctx = await tempContext();
    await writeFile(path.join(ctx.root, "a.txt"), "one\ntwo\n");
    await writeFile(path.join(ctx.root, "empty.txt"), "");
    expect(await readFileTool.run({ path: "a.txt", offset: 5 }, ctx)).toBe("(a.txt has 2 lines)");
    expect(await readFileTool.run({ path: "empty.txt" }, ctx)).toBe("(empty.txt is empty)");
  });

  it("shows what a write or an edit will put in the file when asking", async () => {
    const ctx = await tempContext("ask", [true, true]);
    await writeFileTool.run({ path: "a.txt", content: "one\ntwo" }, ctx);
    await editFileTool.run({ path: "a.txt", old_text: "one\ntwo", new_text: "three" }, ctx);
    expect(ctx.details).toEqual(["one\ntwo", "- one\n- two\n+ three"]);
  });

  it("edits one unique match", async () => {
    const ctx = await tempContext();
    await writeFileTool.run({ path: "a.txt", content: "one two three" }, ctx);
    await editFileTool.run({ path: "a.txt", old_text: "two", new_text: "$&2" }, ctx);
    expect(await readFile(path.join(ctx.root, "a.txt"), "utf8")).toBe("one $&2 three");
  });

  it("refuses an edit that matches nothing or more than once", async () => {
    const ctx = await tempContext();
    await writeFileTool.run({ path: "a.txt", content: "x x" }, ctx);
    await expect(editFileTool.run({ path: "a.txt", old_text: "y", new_text: "z" }, ctx)).rejects.toThrow("was not found");
    await expect(editFileTool.run({ path: "a.txt", old_text: "x", new_text: "z" }, ctx)).rejects.toThrow("appears 2 times");
  });

  it("rejects input that does not match the schema", async () => {
    const ctx = await tempContext();
    await expect(writeFileTool.run({ path: "a.txt" }, ctx)).rejects.toThrow("Invalid input for write_file");
  });

  it("asks before writing outside the project in project mode", async () => {
    const ctx = await tempContext("project", [false]);
    await expect(writeFileTool.run({ path: "../escape.txt", content: "x" }, ctx)).rejects.toThrow("The user declined");
    expect(ctx.asked).toHaveLength(1);
  });

  it("treats a path through a link that leads out of the project as outside", async () => {
    const ctx = await tempContext("project", [false]);
    const elsewhere = tempDir("tachi-outside-");
    // A junction needs no special rights on Windows; on other systems this makes a directory symlink.
    await symlink(elsewhere, path.join(ctx.root, "linked"), "junction");
    expect(resolveIn(ctx.root, "linked/x.txt").outside).toBe(true);
    await expect(writeFileTool.run({ path: "linked/x.txt", content: "x" }, ctx)).rejects.toThrow("The user declined");
    expect(ctx.asked).toHaveLength(1);
  });

  // Review fixes plan, fix 12: Node's lstat does not see a junction to a drive named by its ID (\\?\Volume{...}\) as a
  // link, and follows it, so the JavaScript realpath, which goes part by part, put its target inside the project.
  // Windows' own answer, realpathSync.native, is used, and the JavaScript one when that throws.
  it.runIf(process.platform === "win32")("treats a junction to a folder named by its volume ID as leading there", async () => {
    const ctx = await tempContext("ask", [false]);
    const elsewhere = realpathSync.native(tempDir("tachi-outside-"));
    await writeFile(path.join(elsewhere, "b.txt"), "elsewhere");
    const mountvol = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "mountvol.exe");
    const volume = execFileSync(mountvol, [elsewhere.slice(0, 2), "/L"], { encoding: "utf8" }).trim();
    const link = path.join(ctx.root, "byId");
    execFileSync("cmd", ["/c", "mklink", "/J", link, volume + elsewhere.slice(3)]);
    try {
      expect(resolveIn(ctx.root, path.join("byId", "b.txt")).outside).toBe(true);
      await expect(readFileTool.run({ path: path.join("byId", "b.txt") }, ctx)).rejects.toThrow("The user declined");
      expect(ctx.asked).toEqual([`read ${path.join(link, "b.txt")} (really ${path.join(elsewhere, "b.txt")})`]);
    } finally {
      execFileSync("cmd", ["/c", "rmdir", link]);
    }
  });

  // Fix 15: Windows' lookup throws ENOENT for a junction to a volume with no drive letter, and the JavaScript one put
  // it inside the project, so a path it cannot look up is outside and asks (the user's choice, "always ask").
  it.runIf(process.platform === "win32")("treats a file Windows' own realpath cannot look up as outside", async () => {
    const ctx = await tempContext();
    await writeFile(path.join(ctx.root, "a.txt"), "fine");
    const abs = path.join(ctx.root, "a.txt");
    const real = realpathSync.native;
    const native = vi.spyOn(realpathSync, "native").mockImplementation((p, ...rest) => {
      if (p === abs) throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${abs}'`), { code: "ENOENT" });
      return real(p, ...rest);
    });
    try {
      expect(resolveIn(ctx.root, "a.txt")).toEqual({ abs, outside: true, shown: `${abs} (where it really leads cannot be told)` });
      expect(native).toHaveBeenCalled();
    } finally {
      native.mockRestore();
    }
  });

  // Fix 16: Windows' lookup gives the real case, which is the same file there (the user's choice, "Hide case-only").
  it.runIf(process.platform === "win32")("names a path typed in another case without its real place", async () => {
    const ctx = await tempContext();
    await writeFile(path.join(ctx.root, "a.txt"), "fine");
    const abs = path.join(ctx.root, "A.TXT");
    expect(resolveIn(ctx.root, "A.TXT")).toEqual({ abs, outside: false, shown: abs, real: path.join(realpathSync.native(ctx.root), "a.txt") });
  });

  it("shows where a path through a link really leads when asking", async () => {
    const ctx = await tempContext("project", [false]);
    const elsewhere = tempDir("tachi-outside-");
    await symlink(elsewhere, path.join(ctx.root, "linked"), "junction");
    await expect(writeFileTool.run({ path: "linked/x.txt", content: "x" }, ctx)).rejects.toThrow("The user declined");
    // Windows' own realpath, as the tool's: the JavaScript one keeps a short name (RUNNER~1, the CI trial).
    expect(ctx.asked[0]).toContain(`(really ${path.join(realpathSync.native(elsewhere), "x.txt")})`);
  });

  it("treats a link that leads nowhere as outside", async () => {
    // A write through it could create its missing target, wherever that is.
    const ctx = await tempContext("project", [false]);
    const missing = path.join(tmpdir(), `tachi-missing-${process.pid}-${Date.now()}`);
    await symlink(missing, path.join(ctx.root, "dangling"), "junction");
    expect(resolveIn(ctx.root, "dangling/x.txt").outside).toBe(true);
    await expect(writeFileTool.run({ path: "dangling/x.txt", content: "x" }, ctx)).rejects.toThrow("The user declined");
  });

  // Release 7 plan, Task 21: its real place cannot be told, so no protected part is found; never refuses it as outside,
  // and nothing is made where the link leads.
  it("refuses a write through a link that leads nowhere in never mode", async () => {
    const ctx = await tempContext("never");
    const missing = path.join(tmpdir(), `tachi-missing-${process.pid}-${Date.now()}`);
    await symlink(missing, path.join(ctx.root, "dangling"), "junction");
    const abs = path.join(ctx.root, "dangling", "x.txt");
    await expect(writeFileTool.run({ path: "dangling/x.txt", content: "x" }, ctx)).rejects.toThrow(
      `Not allowed in never mode: write ${abs} (through a link that leads nowhere), which is outside the project.`,
    );
    expect(existsSync(missing)).toBe(false);
    expect(ctx.asked).toEqual([]);
  });

  it("asks before reading or editing a file outside the project, given by absolute path", async () => {
    const ctx = await tempContext("project", [false, false]);
    const outside = path.join(tempDir("tachi-outside-"), "a.txt");
    await writeFile(outside, "one");
    await expect(readFileTool.run({ path: outside }, ctx)).rejects.toThrow("The user declined");
    await expect(editFileTool.run({ path: outside, old_text: "one", new_text: "two" }, ctx)).rejects.toThrow("The user declined");
    expect(ctx.asked).toHaveLength(2);
    expect(await readFile(outside, "utf8")).toBe("one");
  });

  it("refuses to edit a file that is not UTF-8 text, leaving it unchanged", async () => {
    const ctx = await tempContext();
    const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x6f, 0x6c, 0x64]); // "café old" in Latin-1
    await writeFile(path.join(ctx.root, "a.txt"), latin1);
    await expect(editFileTool.run({ path: "a.txt", old_text: "old", new_text: "new" }, ctx)).rejects.toThrow("not UTF-8 text");
    expect(await readFile(path.join(ctx.root, "a.txt"))).toEqual(latin1);
  });

  it("reads \\n in an edit as \\r\\n in a file with Windows line endings, which read_file does not show", async () => {
    const ctx = await tempContext();
    await writeFileTool.run({ path: "a.txt", content: "one\r\ntwo\r\n" }, ctx);
    await editFileTool.run({ path: "a.txt", old_text: "one\ntwo", new_text: "un\ndeux" }, ctx);
    expect(await readFile(path.join(ctx.root, "a.txt"), "utf8")).toBe("un\r\ndeux\r\n");
  });

  it("matches the text as sent first, so a file that mixes line endings can be edited in either part", async () => {
    const ctx = await tempContext();
    await writeFile(path.join(ctx.root, "m.txt"), "a\r\nb\r\nc\nd\ne\n");
    await editFileTool.run({ path: "m.txt", old_text: "c\nd", new_text: "x\ny" }, ctx);
    await editFileTool.run({ path: "m.txt", old_text: "a\nb", new_text: "p\nq" }, ctx);
    expect(await readFile(path.join(ctx.root, "m.txt"), "utf8")).toBe("p\r\nq\r\nx\ny\ne\n");
  });

  it("checks an edit inside the project before asking, so the user is not asked about one that cannot work", async () => {
    const ctx = await tempContext("ask", [true]);
    await writeFile(path.join(ctx.root, "a.txt"), "one");
    await expect(editFileTool.run({ path: "a.txt", old_text: "three", new_text: "x" }, ctx)).rejects.toThrow("old_text was not found");
    expect(ctx.asked).toEqual([]);
  });

  it("gives a whole file that fits under the output limit in one piece, with no note", async () => {
    const ctx = await tempContext();
    await writeFile(path.join(ctx.root, "a.txt"), Array.from({ length: 10 }, () => "x".repeat(2991)).join("\n"));
    const out = await readFileTool.run({ path: "a.txt" }, ctx);
    expect(out.startsWith("(showing")).toBe(false);
    expect(out).toHaveLength(29_989); // just under MAX_TOOL_OUTPUT, closer than any note would leave room for
  });

  it("stops reading before the output limit, and names the last line it really shows", async () => {
    const ctx = await tempContext();
    await writeFile(path.join(ctx.root, "a.txt"), Array.from({ length: 2500 }, (_, i) => `${i + 1} ${"x".repeat(100)}`).join("\n"));
    const out = await readFileTool.run({ path: "a.txt" }, ctx);
    const last = Number(/^\(showing lines 1-(\d+) of 2500;/.exec(out)![1]);
    expect(last).toBeLessThan(2000);
    expect(out.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT);
    expect(out.split("\n").at(-1)).toMatch(new RegExp(`^ *${last}\\t${last} x`));
  });

  it("treats a new file in a new folder inside the project as inside", async () => {
    const ctx = await tempContext();
    await mkdir(path.join(ctx.root, "real"));
    expect(resolveIn(ctx.root, "real/new/deeper/x.txt").outside).toBe(false);
  });

  it("writes inside the project without asking in project mode", async () => {
    const ctx = await tempContext("project");
    await writeFileTool.run({ path: "a.txt", content: "x" }, ctx);
    expect(ctx.asked).toEqual([]);
  });
});

// Release 7 plan, Task 14: the file tools reach the project only through the Workspace, here a fake one for a made-up
// folder that is on no disk, and ask as before.
describe("the file tools through the Workspace", () => {
  it("read, write and edit through it, asking before the write and the edit", async () => {
    const root = path.resolve("/made/up/project");
    const [a, b] = [path.join(root, "a.txt"), path.join(root, "b.txt")];
    const { workspace, calls, files } = fakeWorkspace(root, { [a]: "one\ntwo\n" });
    const ctx = { ...(await tempContext("ask", [true, true])), root, workspace };
    expect(await readFileTool.run({ path: "a.txt" }, ctx)).toBe("     1\tone\n     2\ttwo");
    expect(await writeFileTool.run({ path: "b.txt", content: "new" }, ctx)).toBe("Wrote 3 characters to b.txt");
    expect(await editFileTool.run({ path: "a.txt", old_text: "two", new_text: "three" }, ctx)).toBe("Edited a.txt");
    expect(files).toEqual({ [a]: "one\nthree\n", [b]: "new" });
    expect(calls.slice(0, 4)).toEqual(["resolve a.txt", `readText ${a}`, "resolve b.txt", `writeText ${b}`]);
    expect(calls.slice(4)).toEqual(["resolve a.txt", `readText ${a}`, `readText ${a}`, `writeText ${a}`]); // the edit reads before asking
    expect(ctx.asked).toEqual([`write ${b}`, `edit ${a}`]);
  });

  it("writes nothing when the user declines", async () => {
    const root = path.resolve("/made/up/project");
    const { workspace, calls } = fakeWorkspace(root);
    const ctx = { ...(await tempContext("ask", [false])), root, workspace };
    await expect(writeFileTool.run({ path: "b.txt", content: "new" }, ctx)).rejects.toThrow("The user declined");
    expect(calls).toEqual(["resolve b.txt"]);
  });

  // Release 8b plan, Task 7's re-check: a stop, such as a hook's continue: false, that lands while the file is read after
  // the yes writes nothing. write_file reads only when a hook after the call may be sent its result (ctx.report).
  it.each<[string, (ctx: ToolContext) => Promise<string>, number]>([
    ["write_file", (ctx) => writeFileTool.run({ path: "a.txt", content: "new" }, ctx), 1],
    ["edit_file", (ctx) => editFileTool.run({ path: "a.txt", old_text: "old", new_text: "new" }, ctx), 2],
  ])("%s writes nothing when the turn is stopped during its read after the yes", async (_name, run, at) => {
    const root = path.resolve("/made/up/project");
    const a = path.join(root, "a.txt");
    const { workspace, calls, files } = fakeWorkspace(root, { [a]: "old" });
    const stop = new AbortController();
    let reads = 0;
    const stopping = { ...workspace, readText: async (abs: string) => (++reads === at && stop.abort(), workspace.readText(abs)) };
    const ctx = { ...(await tempContext("never")), root, workspace: stopping, signal: stop.signal, report: () => {} };
    await expect(run(ctx)).rejects.toHaveProperty("name", "AbortError");
    expect([files, calls.filter((c) => c.startsWith("writeText"))]).toEqual([{ [a]: "old" }, []]);
  });

  // Task 16, from Task 14's review: in the box the real place is a /work path, which means nothing on the host, so the
  // box's helper says whether the file has another name, and the host's disk is not asked.
  it("take a file with another name from the Workspace's answer, when it gives one, not from the host's disk", async () => {
    const ctx = await tempContext("never");
    const notes = path.join(ctx.root, "notes.txt");
    await writeFile(path.join(ctx.root, "hook"), "old");
    linkSync(path.join(ctx.root, "hook"), notes); // two names on the host, which the Workspace's answer overrides
    const said = (linked: boolean): typeof ctx.workspace => ({
      ...fakeWorkspace(ctx.root, { [notes]: "old" }).workspace,
      resolve: async () => ({ abs: notes, outside: false, shown: notes, real: notes, linked }),
    });
    await expect(writeFileTool.run({ path: "notes.txt", content: "new" }, { ...ctx, workspace: said(true) })).rejects.toThrow(
      `Not allowed: ${notes} is a protected path (a file with another name), which other programs run or read as settings.`,
    );
    expect(await writeFileTool.run({ path: "notes.txt", content: "new" }, { ...ctx, workspace: said(false) })).toBe("Wrote 3 characters to notes.txt");
  });
});

// Release 10 plan, step 14: each file tool tells the session the path it acted on, and whether that is outside the
// project, once its work has succeeded, for the `paths` skills a file switches on; a call refused or failed tells
// nothing. It costs no read: write_file reads the file first only for `report`, a hook after the call.
describe("the file tools' word of the path they acted on", () => {
  const root = path.resolve("/made/up/project");
  const [a, far] = [path.join(root, "a.txt"), path.resolve(root, "../b.txt")];
  const project = () => fakeWorkspace(root, { [a]: "one\ntwo\n", [far]: "far" });
  const listening = () => {
    const told: [string, boolean][] = [];
    return { told, touched: (abs: string, outside: boolean) => void told.push([abs, outside]) };
  };

  it("is given once by each tool after its work, with the path and whether it is outside the project", async () => {
    const { workspace, files } = project();
    const { told, touched } = listening();
    const ctx = { ...(await tempContext("ask", [true, true, true])), root, workspace, touched };
    await readFileTool.run({ path: "a.txt" }, ctx);
    await readFileTool.run({ path: "../b.txt" }, ctx);
    await writeFileTool.run({ path: "../b.txt", content: "new" }, ctx);
    await editFileTool.run({ path: "a.txt", old_text: "two", new_text: "three" }, ctx);
    expect(told).toEqual([[a, false], [far, true], [far, true], [a, false]]);
    expect(files).toEqual({ [a]: "one\nthree\n", [far]: "new" });
  });

  it("is not given when the gate declines, the file is missing or an edit's text is not found", async () => {
    const { workspace } = project();
    const { told, touched } = listening();
    const ctx = { ...(await tempContext("ask", [false, false, false])), root, workspace, touched };
    await expect(readFileTool.run({ path: "../b.txt" }, ctx)).rejects.toThrow("The user declined");
    await expect(writeFileTool.run({ path: "a.txt", content: "new" }, ctx)).rejects.toThrow("The user declined");
    const edit = { path: "a.txt", old_text: "two", new_text: "three" };
    await expect(editFileTool.run(edit, ctx)).rejects.toThrow("The user declined");
    const lost = editFileTool.run({ ...edit, old_text: "four" }, ctx);
    await expect(lost).rejects.toThrow("old_text was not found in a.txt");
    const real = { ...(await tempContext("never")), touched };
    await expect(readFileTool.run({ path: "missing.txt" }, real)).rejects.toHaveProperty("code", "ENOENT");
    expect(told).toEqual([]);
  });

  it("leaves each tool's result and the files as they were when nobody listens", async () => {
    const run = async (heard: boolean) => {
      const { workspace, files } = project();
      const ctx = { ...(await tempContext("ask", [true, true])), root, workspace, ...(heard && { touched: () => {} }) };
      return [
        await readFileTool.run({ path: "a.txt" }, ctx),
        await writeFileTool.run({ path: "c.txt", content: "new" }, ctx),
        await editFileTool.run({ path: "a.txt", old_text: "two", new_text: "three" }, ctx),
        files,
      ];
    };
    expect(await run(true)).toEqual(await run(false));
  });

  it("lets write_file write without reading the file first when only this word is listened for", async () => {
    const { workspace, calls } = project();
    const { told, touched } = listening();
    const ctx = { ...(await tempContext("never")), root, workspace, touched };
    await writeFileTool.run({ path: "a.txt", content: "new" }, ctx);
    expect(calls).toEqual(["resolve a.txt", `writeText ${a}`]);
    expect(told).toEqual([[a, false]]);
  });
});

// Release 9 plan, step 12: the lead's file copies, through the tool context's pair of calls. "About to change" comes
// after the answer and the stop check, just before the write; "how it ended" gets the fingerprint of the bytes written,
// "threw", or "never" when a stop came while the copy was taken. A refusal from the first writes nothing (Q20 (a)).
describe("the file tools' copies for rewinding", () => {
  const sha = (text: string) => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
  // A made-up project holding a.txt, and the pair, which keeps what it is told in `heard`, as the workspace keeps its
  // calls in `calls`, in one list.
  async function pair(answers: boolean[] = [], changing: (abs: string) => Promise<Changing | undefined> | undefined = () => undefined) {
    const root = path.resolve("/made/up/project");
    const a = path.join(root, "a.txt");
    const made = fakeWorkspace(root, { [a]: "old é" });
    const heard = made.calls;
    const ctx = {
      ...(await tempContext("ask", answers)),
      root,
      workspace: made.workspace,
      changing: async (abs: string) => {
        heard.push(`changing ${abs}`);
        return (await changing(abs)) ?? { ended: (how: Parameters<Changing["ended"]>[0]) => void heard.push(`ended ${JSON.stringify(how)}`) };
      },
    };
    return { a, ctx, heard, files: made.files };
  }

  it("calls the first after the yes and just before the write, and tells the second the written bytes' fingerprint", async () => {
    const { a, ctx, heard, files } = await pair([true, true]);
    expect(await writeFileTool.run({ path: "a.txt", content: "new é" }, ctx)).toBe("Wrote 5 characters to a.txt");
    expect(await editFileTool.run({ path: "a.txt", old_text: "new", new_text: "newer" }, ctx)).toBe("Edited a.txt");
    expect(files[a]).toBe("newer é");
    expect(heard).toEqual([
      "resolve a.txt",
      `changing ${a}`,
      `writeText ${a}`,
      `ended ${JSON.stringify({ sha256: sha("new é") })}`,
      "resolve a.txt",
      `readText ${a}`,
      `readText ${a}`,
      `changing ${a}`,
      `writeText ${a}`,
      `ended ${JSON.stringify({ sha256: sha("newer é") })}`,
    ]);
    expect(ctx.asked).toEqual([`write ${a}`, `edit ${a}`]);
  });

  it("is not called for a write the user declines", async () => {
    const { ctx, heard } = await pair([false]);
    await expect(writeFileTool.run({ path: "a.txt", content: "new" }, ctx)).rejects.toThrow("The user declined");
    expect(heard).toEqual(["resolve a.txt"]);
  });

  it.each<[string, (ctx: ToolContext) => Promise<string>]>([
    ["write_file", (ctx) => writeFileTool.run({ path: "a.txt", content: "new" }, ctx)],
    ["edit_file", (ctx) => editFileTool.run({ path: "a.txt", old_text: "old", new_text: "new" }, ctx)],
  ])("%s writes nothing and fails with the first call's refusal", async (_name, run) => {
    const { a, ctx, heard, files } = await pair([true], async () => ({ refused: "no record", ended: () => void heard.push("ended") }));
    await expect(run(ctx)).rejects.toThrow("no record");
    expect(files[a]).toBe("old é");
    expect(heard.filter((c) => c.startsWith("writeText") || c.startsWith("ended"))).toEqual([]);
  });

  it.each<[string, (ctx: ToolContext) => Promise<string>]>([
    ["write_file", (ctx) => writeFileTool.run({ path: "a.txt", content: "new" }, ctx)],
    ["edit_file", (ctx) => editFileTool.run({ path: "a.txt", old_text: "old", new_text: "new" }, ctx)],
  ])("%s writes nothing, and says it never began, when a stop comes while the copy is taken", async (_name, run) => {
    const stop = new AbortController();
    const { a, ctx, heard, files } = await pair([true], async () => {
      stop.abort();
      return undefined;
    });
    await expect(run({ ...ctx, signal: stop.signal })).rejects.toHaveProperty("name", "AbortError");
    expect(files[a]).toBe("old é");
    expect(heard.filter((c) => c.startsWith("writeText") || c.startsWith("ended"))).toEqual(['ended "never"']);
  });

  it("says a write that threw, and fails as it did", async () => {
    const { ctx, heard } = await pair([true]);
    const broken = { ...ctx.workspace, writeText: async () => Promise.reject(new Error("the disk is full")) };
    await expect(writeFileTool.run({ path: "a.txt", content: "new" }, { ...ctx, workspace: broken })).rejects.toThrow("the disk is full");
    expect(heard.filter((c) => c.startsWith("ended"))).toEqual(['ended "threw"']);
  });
});

// Release 7 plan, Task 8: a write to a protected path asks in ask and project, and is refused in never; so is a write to
// an existing file with more than one name (choice 61). In auto it goes to the judge (Task 10; tests/core/auto.test.ts).
describe("protected writes", () => {
  const notAllowed = (shown: string, part: string) => `Not allowed: ${shown} is a protected path (${part}), which other programs run or read as settings.`;
  // A project holding .husky/pre-commit, and the question's wording for a path in it.
  async function hooked(mode: Mode, answers: boolean[] = []) {
    const ctx = await tempContext(mode, answers);
    await mkdir(path.join(ctx.root, ".husky"));
    await writeFile(path.join(ctx.root, ".husky", "pre-commit"), "old");
    return ctx;
  }
  const hook = (ctx: { root: string }) => path.join(ctx.root, ".husky", "pre-commit");

  it.each(["ask", "project"] as const)("ask in %s mode, for a write and an edit, and go ahead once allowed", async (mode) => {
    const ctx = await hooked(mode, [true, true]);
    await writeFileTool.run({ path: ".husky/pre-commit", content: "new" }, ctx);
    await editFileTool.run({ path: ".husky/pre-commit", old_text: "new", new_text: "newer" }, ctx);
    expect(ctx.asked).toEqual([`write ${hook(ctx)}`, `edit ${hook(ctx)}`]);
    expect(await readFile(hook(ctx), "utf8")).toBe("newer");
  });

  it("are declined in project mode when the user says no, and the file is left", async () => {
    const ctx = await hooked("project", [false]);
    await expect(writeFileTool.run({ path: ".husky/pre-commit", content: "new" }, ctx)).rejects.toThrow(`The user declined: write ${hook(ctx)}`);
    expect(await readFile(hook(ctx), "utf8")).toBe("old");
  });

  it("are refused in never mode, for a write, an edit and a new file in the folder", async () => {
    const ctx = await hooked("never");
    await expect(writeFileTool.run({ path: ".husky/pre-commit", content: "new" }, ctx)).rejects.toThrow(notAllowed(hook(ctx), ".husky"));
    await expect(editFileTool.run({ path: ".husky/pre-commit", old_text: "old", new_text: "new" }, ctx)).rejects.toThrow(notAllowed(hook(ctx), ".husky"));
    const added = path.join(ctx.root, ".husky", "pre-push");
    await expect(writeFileTool.run({ path: ".husky/pre-push", content: "x" }, ctx)).rejects.toThrow(notAllowed(added, ".husky"));
    expect(await readFile(hook(ctx), "utf8")).toBe("old");
    expect(existsSync(added)).toBe(false);
    expect(ctx.asked).toEqual([]);
  });

  it("are found by their real place, through a link to the folder", async () => {
    // A junction on Windows needs no special rights; elsewhere it is an ordinary symlink.
    const ask = await hooked("project", [false]);
    await symlink(path.join(ask.root, ".husky"), path.join(ask.root, "tools"), "junction");
    const typed = path.join(ask.root, "tools", "pre-commit");
    const shown = `${typed} (really ${path.join(realpathSync.native(ask.root), ".husky", "pre-commit")})`;
    await expect(writeFileTool.run({ path: "tools/pre-commit", content: "new" }, ask)).rejects.toThrow(`The user declined: write ${shown}`);
    expect(ask.asked).toEqual([`write ${shown}`]);
    const never = await hooked("never");
    await symlink(path.join(never.root, ".husky"), path.join(never.root, "tools"), "junction");
    const neverShown = `${path.join(never.root, "tools", "pre-commit")} (really ${path.join(realpathSync.native(never.root), ".husky", "pre-commit")})`;
    await expect(writeFileTool.run({ path: "tools/pre-commit", content: "new" }, never)).rejects.toThrow(notAllowed(neverShown, ".husky"));
    expect(await readFile(hook(never), "utf8")).toBe("old");
  });

  it("include an existing file with another name, a hard link, which could be a protected file's", async () => {
    const ask = await hooked("project", [false, false]);
    linkSync(hook(ask), path.join(ask.root, "notes.txt"));
    const notes = path.join(ask.root, "notes.txt");
    await expect(writeFileTool.run({ path: "notes.txt", content: "new" }, ask)).rejects.toThrow(`The user declined: write ${notes}`);
    await expect(editFileTool.run({ path: "notes.txt", old_text: "old", new_text: "new" }, ask)).rejects.toThrow(`The user declined: edit ${notes}`);
    const never = await hooked("never");
    linkSync(hook(never), path.join(never.root, "notes.txt"));
    const neverNotes = path.join(never.root, "notes.txt");
    await expect(writeFileTool.run({ path: "notes.txt", content: "new" }, never)).rejects.toThrow(notAllowed(neverNotes, "a file with another name"));
    expect(await readFile(hook(never), "utf8")).toBe("old");
    // A file with one name, new or not, is an ordinary write.
    await writeFileTool.run({ path: "plain.txt", content: "x" }, never);
    await writeFileTool.run({ path: "plain.txt", content: "y" }, never);
    expect(await readFile(path.join(never.root, "plain.txt"), "utf8")).toBe("y");
  });

  it("include the hooks folders and settings files git's settings name, which the gate holds for the session", async () => {
    const ctx = await tempContext("project", [false, false]);
    // By their real paths, which git's settings give too (gitSettings): the temporary folder can be written with a short
    // name (RUNNER~1, the CI trial), and the questions show the path as typed.
    const hooks = path.join(realpathSync.native(ctx.root), "githooks");
    const config = path.join(realpathSync.native(ctx.root), "team.gitconfig");
    ctx.gate.protection = { hooks: [hooks], files: [config] };
    const checkout = path.join(ctx.root, "githooks", "post-checkout");
    const team = path.join(ctx.root, "team.gitconfig");
    await expect(writeFileTool.run({ path: "githooks/post-checkout", content: "x" }, ctx)).rejects.toThrow(`The user declined: write ${checkout}`);
    await expect(writeFileTool.run({ path: "team.gitconfig", content: "x" }, ctx)).rejects.toThrow(`The user declined: write ${team}`);
    ctx.gate.mode = "never";
    await expect(writeFileTool.run({ path: "githooks/post-checkout", content: "x" }, ctx)).rejects.toThrow(notAllowed(checkout, hooks));
    await expect(writeFileTool.run({ path: "team.gitconfig", content: "x" }, ctx)).rejects.toThrow(notAllowed(team, config));
    expect(readdirSync(ctx.root)).toEqual([]);
    // A subagent's gate reads the lead's.
    const child = ctx.gate.for({ name: "t2", signal: new AbortController().signal, stop: () => {} });
    await expect(writeFileTool.run({ path: "team.gitconfig", content: "x" }, { ...ctx, gate: child })).rejects.toThrow(notAllowed(team, config));
  });

  it("ignore letter case on any system when the gate holds that the project's folder does, as WSL's /mnt/c does", async () => {
    const ctx = await tempContext("never");
    ctx.gate.protection = { hooks: [], files: [], ignoresCase: true };
    const planted = path.join(ctx.root, ".GIT", "hooks", "x");
    await expect(writeFileTool.run({ path: ".GIT/hooks/x", content: "x" }, ctx)).rejects.toThrow(notAllowed(planted, ".GIT"));
    expect(readdirSync(ctx.root)).toEqual([]);
  });
});

// Release 11 plan, step 15 (Q10 (i)): write_file and edit_file say a write was made inside the project, once each,
// after the write, so the lead's turn counts as one that may have changed files. Whether the path is inside comes from
// the workspace's own resolve, not from comparing host paths, so a write in the sandbox's live mode, where the root is
// the box's /work and the write lands in the real project, counts too. A write outside the project, approved or not, a
// refused one and a failed one say nothing.
describe("the file tools' word that files may have changed", () => {
  const counting = () => {
    const heard = { n: 0 };
    return { heard, mayHaveChanged: () => void heard.n++ };
  };

  it("is given once by each write inside the project, after the write, and never by a read", async () => {
    const root = path.resolve("/made/up/project");
    const a = path.join(root, "a.txt");
    const { workspace, files } = fakeWorkspace(root, { [a]: "one\ntwo\n" });
    const { heard, mayHaveChanged } = counting();
    const writeText = async (abs: string, text: string) => {
      expect(heard.n).toBe(0); // not yet: only once the write was made
      return workspace.writeText(abs, text);
    };
    const ctx = { ...(await tempContext("never")), root, workspace: { ...workspace, writeText }, mayHaveChanged };
    await readFileTool.run({ path: "a.txt" }, ctx);
    expect(heard.n).toBe(0);
    await writeFileTool.run({ path: "b.txt", content: "new" }, { ...ctx, workspace });
    expect(heard.n).toBe(1);
    await editFileTool.run({ path: "a.txt", old_text: "two", new_text: "three" }, { ...ctx, workspace });
    expect(heard.n).toBe(2);
    expect(files[a]).toBe("one\nthree\n");
  });

  it("is not given by a write outside the project the user approved, through the real tool and a real gate",
    async () => {
    const ctx = await tempContext("ask", [true, true]);
    const away = tempDir("tachi-away-");
    const far = path.join(away, "far.txt");
    await writeFile(far, "one\n");
    const { heard, mayHaveChanged } = counting();
    expect(await writeFileTool.run({ path: path.join(away, "new.txt"), content: "x" }, { ...ctx, mayHaveChanged }))
      .toBe(`Wrote 1 characters to ${path.join(away, "new.txt")}`);
    expect(await editFileTool.run({ path: far, old_text: "one", new_text: "two" }, { ...ctx, mayHaveChanged }))
      .toBe(`Edited ${far}`);
    expect(ctx.asked).toEqual([`write ${path.join(away, "new.txt")}`, `edit ${far}`]);
    expect([heard.n, await readFile(far, "utf8")]).toEqual([0, "two\n"]);
  });

  it("is not given by a refused write, nor by one that failed", async () => {
    const root = path.resolve("/made/up/project");
    const a = path.join(root, "a.txt");
    const { workspace } = fakeWorkspace(root, { [a]: "one\n" });
    const { heard, mayHaveChanged } = counting();
    const refused = { ...(await tempContext("ask", [false, false])), root, workspace, mayHaveChanged };
    await expect(writeFileTool.run({ path: "a.txt", content: "x" }, refused)).rejects.toThrow("The user declined");
    const editing = { path: "a.txt", old_text: "one", new_text: "two" };
    await expect(editFileTool.run(editing, refused)).rejects.toThrow("The user declined");
    const failing = { ...workspace, writeText: async () => Promise.reject(new Error("disk full")) };
    const failed = { ...(await tempContext("never")), root, workspace: failing, mayHaveChanged };
    await expect(writeFileTool.run({ path: "a.txt", content: "x" }, failed)).rejects.toThrow("disk full");
    await expect(editFileTool.run(editing, failed)).rejects.toThrow("disk full");
    await expect(editFileTool.run({ ...editing, old_text: "nine" }, failed)).rejects.toThrow("old_text was not found");
    expect(heard.n).toBe(0);
  });

  // The box's workspace with the host's Node in Docker's place (as tests/core/restore.test.ts's stand-in): its root, a
  // host folder here, plays /work, the project itself in live mode.
  it("is given by a write in the sandbox's live mode, through the box's workspace", async () => {
    const standIn: DockerRun = async (args, o = {}) => {
      if (args.includes("{{.State.Running}}")) return { code: 0, out: "true\n", err: "" };
      if (args[0] !== "exec" || args[1] !== "-i") return { code: 0, out: "", err: "" };
      return launch(process.execPath, ["-e", ...args.slice(args.indexOf("_") + 1)], o);
    };
    const ctx = await tempContext("never");
    const workspace = new BoxWorkspace("box1", standIn, ctx.root);
    await writeFile(path.join(ctx.root, "a.txt"), "one\n");
    const { heard, mayHaveChanged } = counting();
    const live = { ...ctx, workspace, mayHaveChanged };
    await writeFileTool.run({ path: "b.txt", content: "new" }, live);
    await editFileTool.run({ path: "a.txt", old_text: "one", new_text: "two" }, live);
    expect([heard.n, await readFile(path.join(ctx.root, "b.txt"), "utf8")]).toEqual([2, "new"]);
  });
});

// Release 12b plan, step 14 (A6): write_file and edit_file do their last part inside the folder's merge lock, given by
// the session as the context's `locked`: the path looked up again, an edit's old text read, the Restore copy taken and
// the write. The approval stays before it; a path that leads somewhere else, or is protected, once the lock is held is
// asked about again with the lock let go.
describe("one writer into a folder at a time", () => {
  const tick = () => new Promise((r) => setTimeout(r, 50));
  // A promise and the call that settles it, for holding a lock until the test lets it go.
  const gate = () => {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    return { open, opened };
  };
  // A project of the test's own, by its real name, in `mode`, the questions answered by `answer` and each kept with
  // whether the lock was free while it was asked; and its `locked`, the merge lock of the project's folder in a data
  // folder of the test's own.
  function project(mode: Mode, answer: (summary: string) => boolean | Promise<boolean> = () => true) {
    const root = realpathSync.native(tempDir("tachi-mlock-"));
    const data = realpathSync.native(tempDir("tachi-mlock-data-"));
    mkdirSync(path.dirname(mergeLockFile(root, data))); // for the questions' look at the lock, before any holder made it
    const asked: { summary: string; free: boolean }[] = [];
    const gate = new PermissionGate(mode, async (summary) => {
      const release = tryLock(mergeLockFile(root, data));
      release?.();
      asked.push({ summary, free: release !== null });
      return answer(summary);
    });
    const locked = <T,>(fn: () => Promise<T>, signal?: AbortSignal) => inMergeLock(root, fn, { data, ...(signal && { signal }) });
    const ctx: ToolContext = { root, executor: new LocalExecutor(), workspace: new LocalWorkspace(root), gate, locked };
    const hold = (during: Promise<void>, then?: () => void) => inMergeLock(root, async () => {
      await during;
      then?.();
    }, { data });
    return { root, data, ctx, asked, hold, at: (p: string) => path.join(root, p) };
  }

  it("holds a write_file that arrives while the lock is held until it is let go, and never one into another folder", async () => {
    const p = project("never");
    const other = project("never");
    const held = gate();
    const holding = p.hold(held.opened);
    await tick();
    const writing = writeFileTool.run({ path: "a.txt", content: "new" }, p.ctx);
    await tick();
    expect(existsSync(p.at("a.txt"))).toBe(false);
    expect(await writeFileTool.run({ path: "b.txt", content: "elsewhere" }, other.ctx)).toBe("Wrote 9 characters to b.txt");
    held.open();
    await holding;
    expect(await writing).toBe("Wrote 3 characters to a.txt");
    expect(await readFile(p.at("a.txt"), "utf8")).toBe("new");
  });

  // Step 14's review: Esc ends the wait, and nothing is written.
  it("ends a write_file's wait for the lock on Esc, writing nothing", async () => {
    const p = project("never");
    const held = gate();
    const holding = p.hold(held.opened);
    await tick();
    const esc = new AbortController();
    const writing = writeFileTool.run({ path: "a.txt", content: "new" }, { ...p.ctx, signal: esc.signal });
    await tick();
    esc.abort();
    try {
      const got = await Promise.race([writing.then(() => "written", (err: Error) => err.name), tick().then(() => "still waiting")]);
      expect(got).toBe("AbortError");
      expect(existsSync(p.at("a.txt"))).toBe(false);
    } finally {
      held.open();
      await holding;
    }
  });

  it.each(["the write first", "the holder first"] as const)("makes a holder wait for a write_file's whole last part, %s", async (first) => {
    const p = project("never");
    const order: string[] = [];
    const inside = gate();
    const go = gate();
    // The Restore copy is taken inside the lock: held there, so the write is in its last part.
    p.ctx.changing = async () => {
      order.push("copy taken");
      inside.open();
      await go.opened;
      return { ended: () => void order.push("written") };
    };
    const held = gate();
    let holding: Promise<void> | undefined;
    if (first === "the holder first") holding = p.hold(held.opened, () => order.push("holder"));
    await tick();
    const writing = writeFileTool.run({ path: "a.txt", content: "new" }, p.ctx);
    if (holding) {
      await tick();
      expect(order).toEqual([]); // the write waits for the holder
      held.open();
    }
    await inside.opened;
    const after = p.hold(Promise.resolve(), () => order.push("holder after"));
    await tick();
    expect(order).toEqual([...(holding ? ["holder"] : []), "copy taken"]);
    go.open();
    await Promise.all([writing, after, holding]);
    expect(order).toEqual([...(holding ? ["holder"] : []), "copy taken", "written", "holder after"]);
  });

  it.each([
    ["applies to the new text when its old text is still there", "alpha gamma\n", "beta gamma\n"],
    ["fails without writing when its old text is gone", "delta\n", undefined],
  ] as const)("reads an edit approved before another holder rewrote the file inside the lock: %s", async (_name, rewritten, after) => {
    let holding: Promise<void> | undefined;
    const p = project("ask", () => {
      // The yes is given while another holder takes the lock and rewrites the file.
      const held = gate();
      holding = p.hold(held.opened, () => writeFileSync(p.at("a.txt"), rewritten));
      setTimeout(held.open, 50);
      return true;
    });
    writeFileSync(p.at("a.txt"), "alpha\n");
    const editing = editFileTool.run({ path: "a.txt", old_text: "alpha", new_text: "beta" }, p.ctx);
    if (after === undefined) await expect(editing).rejects.toThrow("old_text was not found in a.txt");
    else expect(await editing).toBe("Edited a.txt");
    await holding;
    expect(await readFile(p.at("a.txt"), "utf8")).toBe(after ?? rewritten);
    expect(p.asked).toEqual([{ summary: `edit ${p.at("a.txt")}`, free: true }]);
  });

  it("asks again, with the lock let go, about a path that became protected while the call waited", async () => {
    const p = project("project", () => false);
    writeFileSync(p.at("notes.txt"), "old");
    const held = gate();
    const holding = p.hold(held.opened);
    await tick();
    const writing = writeFileTool.run({ path: "notes.txt", content: "new" }, p.ctx);
    await tick();
    expect(p.asked).toEqual([]); // one name, so project mode did not ask
    linkSync(p.at("notes.txt"), p.at("another.txt")); // now a file with another name, which is protected
    held.open();
    await holding;
    await expect(writing).rejects.toThrow(`The user declined: write ${p.at("notes.txt")}`);
    expect(p.asked).toEqual([{ summary: `write ${p.at("notes.txt")}`, free: true }]);
    expect(await readFile(p.at("notes.txt"), "utf8")).toBe("old");
  });

  it("asks again, with the lock let go, about a path that leads somewhere else once the call holds the lock", async () => {
    const p = project("ask");
    mkdirSync(p.at("sub"));
    mkdirSync(p.at("elsewhere"));
    let holding: Promise<void> | undefined;
    let first = true;
    p.ctx.gate = new PermissionGate("ask", async (summary) => {
      const release = tryLock(mergeLockFile(p.root, p.data));
      release?.();
      p.asked.push({ summary, free: release !== null });
      if (first) {
        // After the first yes, sub/ is swapped for a link to elsewhere/ while another holder has the lock.
        first = false;
        const held = gate();
        holding = p.hold(held.opened, () => {
          rmdirSync(p.at("sub"));
          symlinkSync(p.at("elsewhere"), p.at("sub"), "junction");
        });
        setTimeout(held.open, 50);
      }
      return true;
    });
    const typed = path.join(p.root, "sub", "x.txt");
    expect(await writeFileTool.run({ path: "sub/x.txt", content: "new" }, p.ctx)).toBe("Wrote 3 characters to sub/x.txt");
    await holding;
    expect(p.asked).toEqual([
      { summary: `write ${typed}`, free: true },
      { summary: `write ${typed} (really ${p.at("elsewhere/x.txt")})`, free: true },
    ]);
    expect(await readFile(p.at("elsewhere/x.txt"), "utf8")).toBe("new");
  });
});
