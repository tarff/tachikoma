import { createHash } from "node:crypto";
import { copyFileSync, createReadStream, existsSync, linkSync, readFileSync, realpathSync } from "node:fs";
import { chmod, mkdir, open, readdir, readFile, rename, stat, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, onTestFinished, type TestContext, vi } from "vitest";
import { MAX_TOOL_OUTPUT } from "../../src/exec/executor.js";
import { gitBash, system32 } from "../../src/exec/env.js";
import { LocalExecutor, LocalWorkspace, shellFor } from "../../src/exec/local.js";
import { shortName, tempContext, tempDir } from "../helpers.js";

// Git Bash as found, or one answer standing in for it, as tests/hooks/hooks.test.ts does.
vi.mock("../../src/exec/env.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/exec/env.js")>();
  return { ...real, gitBash: vi.fn(real.gitBash) };
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Waits for a script to record its pid. An empty file reads as 0, which would mean our own process group.
async function readPid(file: string): Promise<number> {
  let pid = 0;
  for (let i = 0; i < 100 && !(pid > 0); i++) {
    await new Promise((r) => setTimeout(r, 50));
    pid = existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
  }
  return pid;
}

// Scripts are written to files so the same command works in sh and PowerShell.
async function script(source: string): Promise<string> {
  const { root } = await tempContext();
  await writeFile(path.join(root, "script.js"), source);
  return root;
}

describe("LocalExecutor", () => {
  it("cancelling a command also stops the programs it started", async () => {
    const { root } = await tempContext();
    // A grandchild: the shell starts node, which records its pid and waits.
    await writeFile(path.join(root, "child.js"), `require("fs").writeFileSync("pid", String(process.pid)); setTimeout(() => {}, 60000);`);
    const abort = new AbortController();
    const run = new LocalExecutor().exec("node child.js", root, abort.signal);
    const pid = await readPid(path.join(root, "pid"));
    expect(alive(pid)).toBe(true);

    abort.abort();
    await expect(run).rejects.toThrow("Cancelled");
    for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
    expect(alive(pid)).toBe(false);
  }, 15_000);

  it("cancel returns even when a program the shell started still holds the output pipes", async () => {
    const { root } = await tempContext();
    await writeFile(path.join(root, "grandchild.js"), `require("fs").writeFileSync("pid", String(process.pid)); setTimeout(() => {}, 60000);`);
    // The launcher leaves the grandchild running on its inherited pipes and exits. On POSIX it is not
    // detached, so it stays in the shell's process group. On Windows it must be, or Node kills it when
    // the launcher exits.
    await writeFile(
      path.join(root, "launcher.js"),
      `require("child_process").spawn(process.execPath, ["grandchild.js"], { stdio: "inherit", detached: process.platform === "win32" }).unref();`,
    );
    const abort = new AbortController();
    const run = new LocalExecutor().exec("node launcher.js", root, abort.signal);
    const pid = await readPid(path.join(root, "pid"));
    onTestFinished(() => {
      if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL");
    });
    expect(pid).toBeGreaterThan(0);

    abort.abort();
    await expect(run).rejects.toThrow("Cancelled");
    // Windows cannot find a tree whose root has exited, so the grandchild survives there.
    if (process.platform !== "win32") {
      for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
      expect(alive(pid)).toBe(false);
    }
  }, 15_000);

  it("gives commands no input, so ones that read to the end of input finish", async () => {
    const root = await script(`process.stdin.resume(); process.stdin.on("end", () => console.log("eof"));`);
    const r = await new LocalExecutor().exec("node script.js", root);
    expect(r.stdout).toContain("eof");
  }, 15_000);

  it("keeps at most MAX_TOOL_OUTPUT characters of a stream and says how much it cut", async () => {
    const root = await script(`process.stdout.write("x".repeat(${MAX_TOOL_OUTPUT * 3}));`);
    const r = await new LocalExecutor().exec("node script.js", root);
    const [kept, marker] = r.stdout.split("\n[cut: ");
    expect(kept).toBe("x".repeat(MAX_TOOL_OUTPUT));
    expect(marker).toMatch(/^\d+ more characters\]$/);
  }, 15_000);

  it("does not pass the API keys to commands", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-secret");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const root = await script(`console.log(process.env.OPENAI_API_KEY ?? "none", process.env.PATH ? "path" : "no path");`);
    const r = await new LocalExecutor().exec("node script.js", root);
    expect(r.stdout.trim()).toBe("none path");
  }, 15_000);

  it("decodes characters split across chunks", async () => {
    // 3 bytes each, so some are certain to straddle a chunk boundary.
    const root = await script(`process.stdout.write("€".repeat(300000));`);
    const r = await new LocalExecutor().exec("node script.js", root);
    const [kept] = r.stdout.split("\n[cut: ");
    expect(r.stdout).not.toContain("�");
    expect(kept).toBe("€".repeat(MAX_TOOL_OUTPUT));
  }, 15_000);
  // Windows PowerShell exits 1 for any program that failed, so the model read 1 for every failure (PR #14's review, seen
  // 2026-11-10). A failed PowerShell command still exits 1, a note at the end hides nothing, and the command's own
  // `exit` is kept.
  it.runIf(process.platform === "win32")("keeps a program's exit code in PowerShell", async () => {
    const root = await script(`process.exit(Number(process.argv[2]));`);
    const cases: [string, number][] = [
      ["node script.js 2", 2],
      ["node script.js 0 # a note", 0],
      ["Get-Item tachi-no-such-file", 1],
      ["exit 5", 5],
    ];
    for (const [command, code] of cases) {
      const r = await new LocalExecutor().exec(command, root);
      expect([command, r.code]).toEqual([command, code]);
    }
  }, 30_000);

  // Release 10 plan, step 10 (Q2): a skill's command line runs in the shell the skill asks for; bash on Windows is Git
  // Bash, found as hooks find it.
  it.skipIf(process.platform === "win32" && !gitBash())("runs a command in bash when given bash", async () => {
    const { root } = await tempContext();
    const r = await new LocalExecutor().start("echo $BASH_VERSION", root, "bash").done;
    expect([r.code, r.stdout.trim()]).toEqual([0, expect.stringMatching(/^\d/)]);
  }, 15_000);

  it.runIf(process.platform === "win32")("runs a command in PowerShell when given powershell, and refuses bash " +
    "with no Git Bash", async () => {
    const { root } = await tempContext();
    const r = await new LocalExecutor().start("$PSVersionTable.PSVersion.Major", root, "powershell").done;
    expect([r.code, r.stdout.trim()]).toEqual([0, expect.stringMatching(/^\d/)]);
    vi.mocked(gitBash).mockReturnValueOnce(null);
    expect(() => new LocalExecutor().start("echo hi", root, "bash")).toThrow("Git Bash was not found");
  }, 15_000);

  // On a faked platform, so it runs on Windows too, where CI runs (the way executor.test.ts fakes Linux); the shell is
  // chosen from process.platform at each start, and this one throws before anything is spawned.
  it("refuses powershell outside Windows", async () => {
    const { root } = await tempContext();
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "linux" });
    onTestFinished(() => {
      Object.defineProperty(process, "platform", platform);
    });
    expect(() => new LocalExecutor().start("echo hi", root, "powershell"))
      .toThrow("PowerShell is used only on Windows");
  });

  // Review fixes plan, fix 1: Windows looks in the working folder before PATH, so a plain "powershell.exe" there ran first.
  it("starts PowerShell by its System32 path", () => {
    expect(shellFor("win32").argv("x")[0]).toBe(system32("WindowsPowerShell/v1.0/powershell.exe"));
  });

  it.runIf(process.platform === "win32")("does not run a powershell.exe in the project folder", async () => {
    // Windows skips the working folder when this is set, as it was in the shell this test was written in, which would
    // hide the old behaviour; users cannot be counted on to have it.
    vi.stubEnv("NoDefaultCurrentDirectoryInExePath", undefined);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const { root } = await tempContext();
    copyFileSync(system32("whoami.exe"), path.join(root, "powershell.exe"));
    const r = await new LocalExecutor().exec("Write-Output tachi-shell", root);
    expect(r.stdout.trim()).toBe("tachi-shell");
  }, 15_000);
});

// Background commands plan, choices 1 and 2: start streams both streams into one log as they arrive, and done gives
// each stream apart, as exec always has.
describe("LocalExecutor.start", () => {
  // The script records its pid in its own folder, so a test can stop it whatever the shell did with it.
  const pidLine = `require("fs").writeFileSync(require("path").join(__dirname, "pid"), String(process.pid));`;
  const killAfter = (pid: number) =>
    onTestFinished(() => {
      if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL");
    });

  it("logs both streams in the order they arrive, and done gives each apart", async () => {
    // The pauses keep the three writes apart, so they reach us in the order they were made.
    const root = await script(`process.stdout.write("a");
      setTimeout(() => { process.stderr.write("b"); setTimeout(() => process.stdout.write("c"), 300); }, 300);`);
    const run = new LocalExecutor().start("node script.js", root);
    const r = await run.done;
    expect(run.log.kept()).toBe("abc");
    expect(r).toEqual({ code: 0, signal: null, stdout: "ac", stderr: "b" });
  }, 15_000);

  it("has the output in the log before the command ends", async () => {
    const root = await script(`${pidLine} process.stdout.write("first"); setTimeout(() => {}, 60000);`);
    const run = new LocalExecutor().start("node script.js", root);
    let ended = false;
    void run.done.then(
      () => (ended = true),
      () => {},
    );
    const pid = await readPid(path.join(root, "pid"));
    killAfter(pid);
    for (let i = 0; i < 100 && run.log.kept() !== "first"; i++) await new Promise((r) => setTimeout(r, 50));
    expect(run.log.kept()).toBe("first");
    expect(ended).toBe(false);
    run.stop();
  }, 15_000);

  it("stop kills the programs the command started and ends it at once", async () => {
    const root = await script(`${pidLine} setTimeout(() => {}, 60000);`);
    const run = new LocalExecutor().start("node script.js", root);
    const pid = await readPid(path.join(root, "pid"));
    killAfter(pid);
    expect(alive(pid)).toBe(true);

    run.stop();
    run.stop(); // a second stop is harmless
    expect(await run.done).toEqual({ code: null, signal: "SIGKILL", stdout: "", stderr: "" });
    for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
    expect(alive(pid)).toBe(false);
  }, 15_000);

  it("stop ends the command even when a program it started still holds the output pipes", async () => {
    const { root } = await tempContext();
    await writeFile(path.join(root, "grandchild.js"), `${pidLine} setTimeout(() => {}, 60000);`);
    // As "cancel returns even when ..." above: on Windows the grandchild must be detached, or Node kills it with the
    // launcher.
    await writeFile(
      path.join(root, "launcher.js"),
      `process.stdout.write("launched");\n` +
        `require("child_process").spawn(process.execPath, ["grandchild.js"], { stdio: "inherit", detached: process.platform === "win32" }).unref();`,
    );
    const run = new LocalExecutor().start("node launcher.js", root);
    let ended = false;
    void run.done.then(
      () => (ended = true),
      () => {},
    );
    const pid = await readPid(path.join(root, "pid"));
    killAfter(pid);
    expect(pid).toBeGreaterThan(0);
    expect(ended).toBe(false);

    run.stop();
    expect(await run.done).toMatchObject({ code: null, signal: "SIGKILL", stdout: "launched" });
    // Windows cannot find a tree whose root has exited, so the grandchild survives there.
    if (process.platform !== "win32") {
      for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
      expect(alive(pid)).toBe(false);
    }
  }, 15_000);

  // Background commands design, "Exit": the user's known limit. taskkill finds a command's programs only while its shell
  // is alive, so a program started by Start-Process, whose shell has returned, keeps running after stop.
  it.runIf(process.platform === "win32")("on Windows, stop leaves running a program that outlived its shell", async () => {
    const root = await script(`${pidLine} setTimeout(() => {}, 60000);`);
    const run = new LocalExecutor().start("Start-Process node -ArgumentList script.js -WindowStyle Hidden", root);
    const pid = await readPid(path.join(root, "pid"));
    killAfter(pid);
    expect(pid).toBeGreaterThan(0);
    expect((await run.done).code).toBe(0); // the shell has returned

    // The shell has exited, so killTree does not run taskkill (it does only while the shell is alive), and the program
    // lives on: the known limit.
    run.stop();
    expect(alive(pid)).toBe(true);
  }, 15_000);
});

// Release 9 plan, step 9: the three exact-byte jobs on the host, which Restore code and the store of file copies use.
describe("LocalWorkspace's exact-byte jobs", () => {
  const windows = process.platform === "win32";
  const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
  const idOf = async (p: string) => {
    const st = await stat(p, { bigint: true });
    return `${st.dev}:${st.ino}`;
  };
  // The new file a swap stages beside its target (the user's choice of name, step 9).
  const LEFTOVER = /^.+\.tachikoma-restore\.\d+\.[0-9a-f]{8}\.tmp$/;
  const leftovers = async (folder: string) => (await readdir(folder)).filter((n) => LEFTOVER.test(n));

  // A test project holding `tree`, a folder of the test's own for copies (`store`), and `at`, a project path's place.
  async function project(tree: Record<string, string | Buffer>) {
    const root = tempDir("tachi-bytes-");
    const store = tempDir("tachi-bytes-store-");
    const at = (p: string) => path.join(root, ...p.split("/"));
    for (const [p, body] of Object.entries(tree)) {
      await mkdir(path.dirname(at(p)), { recursive: true });
      await writeFile(at(p), body);
    }
    return { root, store, at, ws: new LocalWorkspace(root) };
  }

  // As tests/sandbox/helper.test.ts makes one: a junction on Windows, a symbolic link elsewhere, inside the test's own
  // folder; the test is skipped where none can be made.
  async function folderLink(ctx: TestContext, target: string, link: string): Promise<void> {
    const made = await symlink(target, link, "junction").then(
      () => true,
      (err: NodeJS.ErrnoException) => {
        if (err.code !== "EPERM" && err.code !== "EACCES") throw err;
        return false;
      },
    );
    if (!made) ctx.skip("this system cannot make a link here without more rights");
  }

  // A file `name` in `store` holding `body`, as the store keeps a copy, with what swapIn is told of it.
  async function copyOf(store: string, name: string, body: Buffer | string, mode = 0o644) {
    const from = path.join(store, name);
    await writeFile(from, body);
    return { from, sha256: sha(body), mode };
  }

  it("looks at a file following no link: its fingerprint, names, identities, real place and bits", async () => {
    const { root, at, ws } = await project({ "src/a.txt": "one\r\ntwo\r\n" });
    const real = realpathSync.native(root);
    const st = await stat(at("src/a.txt"));
    expect(await ws.look(at("src/a.txt"))).toEqual({
      kind: "file",
      real: path.join(real, "src", "a.txt"),
      folder: await idOf(at("src")),
      file: await idOf(at("src/a.txt")),
      names: 1,
      sha256: sha("one\r\ntwo\r\n"),
      mode: st.mode & 0o777,
    });
    expect(await ws.look(at("src/none.txt"))).toEqual({ kind: "absent", real: path.join(real, "src", "none.txt"), folder: await idOf(at("src")) });
    // No folder to name when the file's own folder is not there.
    expect(await ws.look(at("new/deeper/none.txt"))).toEqual({ kind: "absent", real: path.join(real, "new", "deeper", "none.txt") });
    expect(await ws.look(at("src"))).toEqual({ kind: "other", at: at("src") });
    expect(await ws.look(at("src/a.txt/below"))).toEqual({ kind: "other", at: at("src/a.txt") });
  });

  it("looks at a file outside the project, walked from the drive's root", async () => {
    const { ws } = await project({});
    // Its real place, as the store records one: Temp may be named by a short name (CI's RUNNER~1), which the walk does
    // not take for the folder it names.
    const outside = realpathSync.native(tempDir("tachi-bytes-outside-"));
    await writeFile(path.join(outside, "b.txt"), "far");
    expect(await ws.look(path.join(outside, "b.txt"))).toMatchObject({ kind: "file", sha256: sha("far"), names: 1 });
  });

  it("refuses a junction outside the project, on the walk from the drive's root", async (ctx) => {
    const { store, ws } = await project({});
    const outside = realpathSync.native(tempDir("tachi-bytes-outside-"));
    await mkdir(path.join(outside, "real"));
    await writeFile(path.join(outside, "real", "b.txt"), "far");
    await folderLink(ctx, path.join(outside, "real"), path.join(outside, "through"));
    const through = path.join(outside, "through");
    expect(await ws.look(path.join(through, "b.txt"))).toEqual({ kind: "link", at: through });
    const copy = path.join(store, "copy");
    expect(await ws.copyOut(path.join(through, "b.txt"), copy)).toEqual({ kind: "skipped", why: "link", at: through });
    expect(existsSync(copy)).toBe(false);
    expect(await ws.swapIn(path.join(through, "b.txt"), await copyOf(store, "new", "new"), {})).toEqual({ kind: "skipped", why: "link", at: through });
    expect(await readFile(path.join(outside, "real", "b.txt"), "utf8")).toBe("far");
    expect(await leftovers(path.join(outside, "real"))).toEqual([]);
  });

  it("tidies a path with .. in it once, and answers and acts on that one path", async (ctx) => {
    const { store, at, ws } = await project({ "src/a.txt": "x", "a.txt": "top" });
    await folderLink(ctx, at("src"), at("through"));
    const dotted = (p: string) => `${at("src")}${path.sep}..${path.sep}${p}`;
    // The link is named by its tidied path.
    expect(await ws.look(dotted("through"))).toEqual({ kind: "link", at: at("through") });
    expect(await ws.copyOut(dotted("through"), path.join(store, "c"))).toEqual({ kind: "skipped", why: "link", at: at("through") });
    expect(await ws.swapIn(dotted("through"), await copyOf(store, "n1", "new"), {})).toEqual({ kind: "skipped", why: "link", at: at("through") });
    const seen = await ws.look(dotted("a.txt"));
    expect(seen).toEqual(await ws.look(at("a.txt")));
    if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
    expect(await ws.swapIn(dotted("a.txt"), await copyOf(store, "n2", "back"), { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } })).toEqual({
      kind: "done",
    });
    expect(await readFile(at("a.txt"), "utf8")).toBe("back");
  });

  // On Linux and macOS the system takes `link/..` through the link, so a path checked by its text and opened as given
  // would reach another file. Windows takes `..` off by the text before it opens anything, so there it cannot differ.
  it.skipIf(windows)("checks and replaces the same file when a link comes before .. in the path", async () => {
    const { store, at, ws } = await project({ "a.txt": "top", "real/deep/x.txt": "x", "real/a.txt": "deep" });
    await symlink(at("real/deep"), at("through"));
    const dotted = `${at("through")}/../a.txt`;
    const seen = await ws.look(dotted);
    expect(seen).toMatchObject({ kind: "file", sha256: sha("top") });
    if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
    expect(await ws.swapIn(dotted, await copyOf(store, "new", "back"), { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } })).toEqual({ kind: "done" });
    expect(await readFile(at("a.txt"), "utf8")).toBe("back");
    expect(await readFile(at("real/a.txt"), "utf8")).toBe("deep");
  });

  it("removes what a copy out wrote when it fails part way", async () => {
    const { store, at, ws } = await project({});
    // More than one stream chunk, by Node's own chunk size, so the copy fails with some bytes written.
    const probe = createReadStream(__filename);
    const chunk = probe.readableHighWaterMark;
    probe.destroy();
    await writeFile(at("big.bin"), Buffer.alloc(chunk * 2 + 1, 7));
    // A stand-in disk that fills up after the first write.
    const h = await open(path.join(store, "probe"), "w");
    const proto = Object.getPrototypeOf(h) as { write: (...args: unknown[]) => Promise<unknown> };
    await h.close();
    const write = proto.write;
    let writes = 0;
    const spy = vi.spyOn(proto, "write").mockImplementation(function (this: unknown, ...args: unknown[]) {
      if (++writes > 1) return Promise.reject(Object.assign(new Error("no space left (stand-in)"), { code: "ENOSPC" }));
      return write.apply(this, args);
    });
    onTestFinished(() => spy.mockRestore());
    const copy = path.join(store, "copy");
    await expect(ws.copyOut(at("big.bin"), copy)).rejects.toMatchObject({ code: "ENOSPC" });
    spy.mockRestore();
    expect(writes).toBeGreaterThan(1);
    expect(existsSync(copy)).toBe(false);
  });

  it("copies out and swaps back a file that is not UTF-8 byte for byte, and keeps CRLF endings", async () => {
    const bytes = Buffer.concat([Buffer.from(Array.from({ length: 256 }, (_, i) => i)), Buffer.from("\r\nend\r\n")]);
    const crlf = "first\r\nsecond\r\n\r\n";
    const { store, at, ws } = await project({ "bin.dat": bytes, "text.txt": crlf });
    for (const [p, body] of [["bin.dat", bytes], ["text.txt", Buffer.from(crlf)]] as const) {
      const copy = path.join(store, `${p}.copy`);
      const out = await ws.copyOut(at(p), copy);
      expect(out).toMatchObject({ kind: "file", sha256: sha(body), names: 1 });
      expect(await readFile(copy)).toEqual(body);
      await writeFile(at(p), "the lead's edit");
      const seen = await ws.look(at(p));
      if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
      expect(await ws.swapIn(at(p), { from: copy, sha256: sha(body), mode: 0o644 }, { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } })).toEqual({
        kind: "done",
      });
      expect(await readFile(at(p))).toEqual(body);
    }
    expect(await leftovers(path.dirname(at("bin.dat")))).toEqual([]);
  });

  it("gives absent for a copy out of a file that is not there, and makes no copy", async () => {
    const { store, at, ws } = await project({ "src/a.txt": "x" });
    const copy = path.join(store, "copy");
    expect(await ws.copyOut(at("src/none.txt"), copy)).toEqual({ kind: "absent", real: path.join(realpathSync.native(path.dirname(at("src/a.txt"))), "none.txt"), folder: await idOf(at("src")) });
    expect(existsSync(copy)).toBe(false);
  });

  it("refuses a junction on the path and a junction as the file, also one leading inside the project", async (ctx) => {
    const { store, at, ws } = await project({ "real/a.txt": "kept" });
    await folderLink(ctx, at("real"), at("through"));
    expect(await ws.look(at("through/a.txt"))).toEqual({ kind: "link", at: at("through") });
    expect(await ws.look(at("through"))).toEqual({ kind: "link", at: at("through") });
    const copy = path.join(store, "copy");
    expect(await ws.copyOut(at("through/a.txt"), copy)).toEqual({ kind: "skipped", why: "link", at: at("through") });
    expect(existsSync(copy)).toBe(false);
    const seen = await ws.look(at("real/a.txt"));
    if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
    const bytes = await copyOf(store, "new", "new");
    const expect1 = { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } };
    expect(await ws.swapIn(at("through/a.txt"), bytes, expect1)).toEqual({ kind: "skipped", why: "link", at: at("through") });
    expect(await ws.swapIn(at("through"), bytes, {})).toEqual({ kind: "skipped", why: "link", at: at("through") });
    expect(await ws.swapIn(at("through/a.txt"), undefined, expect1)).toEqual({ kind: "skipped", why: "link", at: at("through") });
    expect(await readFile(at("real/a.txt"), "utf8")).toBe("kept");
    expect(await leftovers(at("real"))).toEqual([]);
    expect(await leftovers(path.dirname(at("real")))).toEqual([]);
  });

  it("skips a file with another name (a hard link) as 'names', leaving it untouched", async () => {
    const { store, at, ws } = await project({ "a.txt": "mine" });
    const seen = await ws.look(at("a.txt"));
    if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
    linkSync(at("a.txt"), at("b.txt"));
    expect(await ws.look(at("a.txt"))).toMatchObject({ kind: "file", names: 2 });
    const expected = { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } };
    expect(await ws.swapIn(at("a.txt"), await copyOf(store, "new", "new"), expected)).toEqual({ kind: "skipped", why: "names" });
    expect(await ws.swapIn(at("a.txt"), undefined, expected)).toEqual({ kind: "skipped", why: "names" });
    expect(await readFile(at("a.txt"), "utf8")).toBe("mine");
    expect(await leftovers(path.dirname(at("a.txt")))).toEqual([]);
  });

  it("skips a file whose fingerprint no longer matches, leaving it untouched", async () => {
    const { store, at, ws } = await project({ "a.txt": "the lead's" });
    const seen = await ws.look(at("a.txt"));
    if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
    await writeFile(at("a.txt"), "the user's");
    expect(await ws.swapIn(at("a.txt"), await copyOf(store, "new", "old"), { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } })).toEqual({
      kind: "skipped",
      why: "changed",
    });
    expect(await readFile(at("a.txt"), "utf8")).toBe("the user's");
    expect(await leftovers(path.dirname(at("a.txt")))).toEqual([]);
  });

  it("skips a file changed after the new file is staged and before the last check, and removes the new file", async () => {
    const { store, at, ws } = await project({ "src/a.txt": "the lead's" });
    const seen = await ws.look(at("src/a.txt"));
    if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
    const steps: string[] = [];
    const got = await ws.swapIn(at("src/a.txt"), await copyOf(store, "new", "old"), { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } }, { step: async (step) => {
      steps.push(step);
      if (step !== "staged") return;
      // The new file is there, named as Tachikoma's restore leftover, beside its target.
      const staged = await leftovers(at("src"));
      expect(staged).toHaveLength(1);
      expect(staged[0]!.startsWith("a.txt.tachikoma-restore.")).toBe(true);
      expect(await readFile(path.join(at("src"), staged[0]!), "utf8")).toBe("old");
      await writeFile(at("src/a.txt"), "the user's");
    } });
    expect(got).toEqual({ kind: "skipped", why: "changed" });
    expect(steps).toEqual(["staged"]);
    expect(await readFile(at("src/a.txt"), "utf8")).toBe("the user's");
    expect(await leftovers(at("src"))).toEqual([]);
  });

  it("calls the test hook after staging and after the last check, then renames", async () => {
    const { store, at, ws } = await project({ "a.txt": "the lead's" });
    const seen = await ws.look(at("a.txt"));
    if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
    const steps: string[] = [];
    const got = await ws.swapIn(at("a.txt"), await copyOf(store, "new", "old"), { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } }, { step: async (step) => {
      steps.push(step);
      // Not yet renamed at either step.
      expect(await readFile(at("a.txt"), "utf8")).toBe("the lead's");
    } });
    expect(got).toEqual({ kind: "done" });
    expect(steps).toEqual(["staged", "checked"]);
    expect(await readFile(at("a.txt"), "utf8")).toBe("old");
  });

  it("skips a swap when the parent folder is replaced, after staging, by another holding a file with the same bytes", async () => {
    const { store, at, ws } = await project({ "src/a.txt": "same" });
    const seen = await ws.look(at("src/a.txt"));
    if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
    const got = await ws.swapIn(at("src/a.txt"), await copyOf(store, "new", "old"), { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } }, { step: async (step) => {
      if (step !== "staged") return;
      await rename(at("src"), at("moved"));
      await mkdir(at("src"));
      await writeFile(at("src/a.txt"), "same");
    } });
    expect(got).toEqual({ kind: "skipped", why: "folder" });
    expect(await readFile(at("src/a.txt"), "utf8")).toBe("same");
    expect(await leftovers(at("src"))).toEqual([]);
  });

  it("given an earlier look's identities, skips a swap and refuses a copy out of a replaced folder or file", async () => {
    const { store, at, ws } = await project({ "src/a.txt": "same", "b.txt": "same" });
    const look = async (p: string) => {
      const seen = await ws.look(at(p));
      if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
      return seen;
    };
    const inFolder = await look("src/a.txt");
    const file = await look("b.txt");
    // The folder swapped for another holding a file with the very same bytes, before either job is called.
    await rename(at("src"), at("moved"));
    await mkdir(at("src"));
    await writeFile(at("src/a.txt"), "same");
    // The file swapped for another with the same bytes, made before the first goes, so it is another file.
    await writeFile(at("b.new"), "same");
    await rename(at("b.new"), at("b.txt"));
    const bytes = await copyOf(store, "new", "old");
    expect(await ws.swapIn(at("src/a.txt"), bytes, { folder: inFolder.folder, file: { id: inFolder.file, sha256: inFolder.sha256 } })).toEqual({
      kind: "skipped",
      why: "folder",
    });
    expect(await ws.swapIn(at("b.txt"), bytes, { folder: file.folder, file: { id: file.file, sha256: file.sha256 } })).toEqual({ kind: "skipped", why: "replaced" });
    const copy = path.join(store, "copy");
    expect(await ws.copyOut(at("src/a.txt"), copy, { folder: inFolder.folder, file: inFolder.file })).toEqual({ kind: "skipped", why: "folder" });
    expect(await ws.copyOut(at("b.txt"), copy, { folder: file.folder, file: file.file })).toEqual({ kind: "skipped", why: "replaced" });
    expect(existsSync(copy)).toBe(false);
    expect(await readFile(at("src/a.txt"), "utf8")).toBe("same");
    expect(await readFile(at("b.txt"), "utf8")).toBe("same");
    expect([...(await leftovers(at("src"))), ...(await leftovers(path.dirname(at("b.txt"))))]).toEqual([]);
    // The same identities, with nothing replaced, copy out as asked.
    const again = await look("b.txt");
    expect(await ws.copyOut(at("b.txt"), copy, { folder: again.folder, file: again.file })).toMatchObject({ kind: "file", file: again.file });
  });

  it("leaves the target whole and no new file when the source file is missing", async () => {
    const { store, at, ws } = await project({ "a.txt": "mine" });
    const seen = await ws.look(at("a.txt"));
    if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
    const missing = { from: path.join(store, "none"), sha256: sha("x"), mode: 0o644 };
    await expect(ws.swapIn(at("a.txt"), missing, { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } })).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(at("a.txt"), "utf8")).toBe("mine");
    expect(await leftovers(path.dirname(at("a.txt")))).toEqual([]);
  });

  it("deletes a file still as the look saw it, and skips a delete of a file already gone", async () => {
    const { at, ws } = await project({ "a.txt": "made by the lead", "b.txt": "made by the lead" });
    for (const p of ["a.txt", "b.txt"]) {
      const seen = await ws.look(at(p));
      if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
      if (p === "b.txt") await unlink(at(p));
      const got = await ws.swapIn(at(p), undefined, { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } });
      expect(got).toEqual(p === "a.txt" ? { kind: "done" } : { kind: "skipped", why: "changed" });
      expect(existsSync(at(p))).toBe(false);
    }
  });

  // The final review (the user's choice): a file that appears where none was expected is another file, "replaced".
  it("puts a file back where none is, making its folders, and skips one where a file has appeared", async () => {
    const { store, at, ws } = await project({});
    const seen = await ws.look(at("new/deeper/a.txt"));
    expect(seen).toMatchObject({ kind: "absent" });
    expect(await ws.swapIn(at("new/deeper/a.txt"), await copyOf(store, "a", "back"), {})).toEqual({ kind: "done" });
    expect(await readFile(at("new/deeper/a.txt"), "utf8")).toBe("back");
    // The folder there now is expected; a file in it where none was is not.
    const there = await ws.look(at("new/deeper/b.txt"));
    if (there.kind !== "absent") throw new Error(`expected absent, got ${there.kind}`);
    await writeFile(at("new/deeper/b.txt"), "the user's");
    expect(await ws.swapIn(at("new/deeper/b.txt"), await copyOf(store, "b", "back"), { folder: there.folder })).toEqual({ kind: "skipped", why: "replaced" });
    expect(await readFile(at("new/deeper/b.txt"), "utf8")).toBe("the user's");
    expect(await leftovers(at("new/deeper"))).toEqual([]);
  });

  it("removes the empty folders a skipped put-back made, newest first, and only those", async () => {
    const { store, at, ws } = await project({ "keep/old.txt": "kept" });
    const short = { ...(await copyOf(store, "new", "par")), sha256: sha("partial") };
    // The new file is staged in the folders the job makes, then found not to hold the bytes expected.
    expect(await ws.swapIn(at("keep/new/deeper/a.txt"), short, {})).toEqual({ kind: "skipped", why: "staged" });
    expect(existsSync(at("keep/new"))).toBe(false);
    expect(await readdir(at("keep"))).toEqual(["old.txt"]);
  });

  it("keeps a folder a skipped put-back made once something appears in it, and one put in its place", async () => {
    const { store, at, ws } = await project({});
    let seenMade = false;
    // A file appears where the put-back was to go, after its folders were made.
    const got = await ws.swapIn(at("new/deeper/a.txt"), await copyOf(store, "a", "back"), {}, { step: async (step) => {
      if (step !== "staged") return;
      seenMade = existsSync(at("new/deeper"));
      await writeFile(at("new/deeper/a.txt"), "the user's");
    } });
    expect(seenMade).toBe(true);
    expect(got).toEqual({ kind: "skipped", why: "replaced" });
    expect(await readFile(at("new/deeper/a.txt"), "utf8")).toBe("the user's");
    expect(await readdir(at("new/deeper"))).toEqual(["a.txt"]);
    // A made folder swapped for another, empty one of the same name: not the job's own, so kept.
    const again = await ws.swapIn(at("other/inner/a.txt"), await copyOf(store, "b", "back"), {}, { step: async (step) => {
      if (step !== "staged") return;
      await rename(at("other/inner"), at("moved"));
      await mkdir(at("other/inner"));
    } });
    expect(again).toEqual({ kind: "skipped", why: "folder" });
    expect(await readdir(at("other/inner"))).toEqual([]);
  });

  it("skips a new file whose bytes are not the ones it was told to expect, and removes it", async () => {
    const { store, at, ws } = await project({ "a.txt": "mine" });
    const seen = await ws.look(at("a.txt"));
    if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
    // A copy cut short: the store recorded the fingerprint of more than is there.
    const short = { ...(await copyOf(store, "new", "par")), sha256: sha("partial") };
    expect(await ws.swapIn(at("a.txt"), short, { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } })).toEqual({ kind: "skipped", why: "staged" });
    expect(await readFile(at("a.txt"), "utf8")).toBe("mine");
    expect(await leftovers(path.dirname(at("a.txt")))).toEqual([]);
  });

  it("throws when a copy out's new file cannot be written, and leaves nothing", async () => {
    const { store, at, ws } = await project({ "a.txt": "mine" });
    await expect(ws.copyOut(at("a.txt"), path.join(store, "missing", "copy"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(existsSync(path.join(store, "missing"))).toBe(false);
    // A copy is never written over a file already there.
    await writeFile(path.join(store, "taken"), "someone's");
    await expect(ws.copyOut(at("a.txt"), path.join(store, "taken"))).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(path.join(store, "taken"), "utf8")).toBe("someone's");
  });

  // Step 11's review, round 2 (the user's choice): a name its folder does not list exactly, where something is there
  // (another letter case, a short name), is the one listed entry that is that same thing, by its identity, named as the
  // folder lists it; never nothing, and still judged by the listed entry's type.
  describe("a name the folder lists another way", () => {
    it("finds a file named in another letter case, on the way and at the file, and copies, swaps and deletes it under its listed name", async (ctx) => {
      const { root, store, at, ws } = await project({ "src/a.txt": "one" });
      if (!existsSync(at("SRC/A.TXT"))) ctx.skip("this machine's temporary folder minds letter case, so the two names are two files");
      const real = realpathSync.native(root);
      const given = at("SRC/A.TXT");
      expect(await ws.look(given)).toMatchObject({ kind: "file", real: path.join(real, "src", "a.txt"), sha256: sha("one") });
      expect(await ws.look(at("SRC/none.txt"))).toMatchObject({ kind: "absent", real: path.join(real, "src", "none.txt") });
      expect(await ws.look(at("SRC/new/none.txt"))).toEqual({ kind: "absent", real: path.join(real, "src", "new", "none.txt") });
      const copy = path.join(store, "copy");
      expect(await ws.copyOut(given, copy)).toMatchObject({ kind: "file", real: path.join(real, "src", "a.txt") });
      expect(await readFile(copy, "utf8")).toBe("one");
      const seen = await ws.look(given);
      if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
      const expected = { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } };
      expect(await ws.swapIn(given, await copyOf(store, "new", "two"), expected)).toEqual({ kind: "done" });
      expect([await readdir(root), await readdir(at("src")), await readFile(at("src/a.txt"), "utf8")]).toEqual([["src"], ["a.txt"], "two"]);
      const now = await ws.look(given);
      if (now.kind !== "file") throw new Error(`expected a file, got ${now.kind}`);
      expect(await ws.swapIn(given, undefined, { folder: now.folder, file: { id: now.file, sha256: now.sha256 } })).toEqual({ kind: "done" });
      expect(await readdir(at("src"))).toEqual([]);
    });

    it("takes a name for something there, not nothing, when two listed names are that same file", async (ctx) => {
      const { store, at, ws } = await project({ "a.txt": "one" });
      linkSync(at("a.txt"), at("b.txt"));
      if (!existsSync(at("A.TXT"))) ctx.skip("this machine's temporary folder minds letter case, so the name is not there");
      expect(await ws.look(at("A.TXT"))).toEqual({ kind: "other", at: at("A.TXT") });
      expect(await ws.copyOut(at("A.TXT"), path.join(store, "copy"))).toEqual({ kind: "skipped", why: "other", at: at("A.TXT") });
      expect(await ws.swapIn(at("A.TXT"), await copyOf(store, "new", "two"), {})).toEqual({ kind: "skipped", why: "other", at: at("A.TXT") });
      expect([await readFile(at("a.txt"), "utf8"), existsSync(path.join(store, "copy"))]).toEqual(["one", false]);
    });

    it("judges a link named in another letter case as the link its folder lists, never following it", async (ctx) => {
      const { root, store, at, ws } = await project({ "real/b.txt": "far" });
      await folderLink(ctx, at("real"), at("through"));
      if (!existsSync(at("THROUGH"))) ctx.skip("this machine's temporary folder minds letter case, so the name is not there");
      expect(await ws.look(at("THROUGH/b.txt"))).toEqual({ kind: "link", at: path.join(root, "through") });
      expect(await ws.swapIn(at("THROUGH/b.txt"), await copyOf(store, "new", "new"), {})).toEqual({ kind: "skipped", why: "link", at: path.join(root, "through") });
      expect(await readFile(at("real/b.txt"), "utf8")).toBe("far");
    });

    it("finds a folder named by its short name as the folder it names", async (ctx) => {
      const { root, at, ws } = await project({ "a long folder name/a.txt": "one" });
      const short = shortName(root, "a long folder name");
      if (short === undefined) ctx.skip("this system or volume makes no short names");
      expect(await ws.look(path.join(root, short!, "a.txt"))).toMatchObject({
        kind: "file",
        real: path.join(realpathSync.native(root), "a long folder name", "a.txt"),
        file: await idOf(at("a long folder name/a.txt")),
      });
    });
  });

  // Permission bits mean nothing on Windows (release 9 plan, section 7): these run on Linux and macOS only.
  describe.skipIf(windows)("permission bits (Q11 (a))", () => {
    it("keeps an executable file's flag after a swap", async () => {
      const { store, at, ws } = await project({ "run.sh": "echo lead" });
      await chmod(at("run.sh"), 0o755);
      const seen = await ws.look(at("run.sh"));
      if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
      expect(seen.mode).toBe(0o755);
      expect(await ws.swapIn(at("run.sh"), await copyOf(store, "new", "echo old", 0o644), { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } })).toEqual({
        kind: "done",
      });
      expect((await stat(at("run.sh"))).mode & 0o777).toBe(0o755);
    });

    it("gives a file put back where none is the bits recorded with its copy", async () => {
      const { store, at, ws } = await project({});
      expect(await ws.swapIn(at("tool.sh"), await copyOf(store, "new", "echo", 0o750), {})).toEqual({ kind: "done" });
      expect((await stat(at("tool.sh"))).mode & 0o777).toBe(0o750);
    });

    it("sets exactly the bits even when the process's own mask would take one away", async (ctx) => {
      const { store, at, ws } = await project({ "shared.txt": "lead" });
      // The mask, read from a file made asking for every bit.
      const probe = await open(path.join(store, "probe"), "wx", 0o777);
      const given = (await probe.stat()).mode & 0o777;
      await probe.close();
      const mask = 0o777 & ~given;
      if (mask === 0) ctx.skip("this process's mask takes no bit away");
      const bit = mask & -mask;
      const wanted = 0o600 | bit;
      await chmod(at("shared.txt"), wanted);
      const seen = await ws.look(at("shared.txt"));
      if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
      expect(await ws.swapIn(at("shared.txt"), await copyOf(store, "new", "old"), { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } })).toEqual({
        kind: "done",
      });
      expect((await stat(at("shared.txt"))).mode & 0o777).toBe(wanted);
      // And a file put back where none is.
      expect(await ws.swapIn(at("fresh.txt"), await copyOf(store, "fresh", "fresh", wanted), {})).toEqual({ kind: "done" });
      expect((await stat(at("fresh.txt"))).mode & 0o777).toBe(wanted);
    });
  });
});
