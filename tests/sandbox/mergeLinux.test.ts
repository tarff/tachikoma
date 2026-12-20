import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { Checkpoints } from "../../src/core/checkpoints.js";
import { type RestoreHooks, restoreCode } from "../../src/core/restore.js";
import { REWIND_WORDS } from "../../src/core/rewindWords.js";
import { LocalWorkspace } from "../../src/exec/local.js";
import type { StagedStep } from "../../src/sandbox/apply.js";
import { BoxWorkspace } from "../../src/sandbox/boxWorkspace.js";
import { type DockerRun, launch } from "../../src/sandbox/docker.js";
import { helper } from "../../src/sandbox/helper.js";
import { backupsPlace, checkMerge, recoverMerge, writeHostFile, writeMerge } from "../../src/sandbox/merge.js";
import { fingerprintOf, readLog, sameFingerprint, startLog } from "../../src/sandbox/mergeLog.js";
import { type Manifest, NOT_COPIED } from "../../src/sandbox/snapshot.js";
import { writerCopy } from "../../src/sandbox/writerCopy.js";
import { tempDir } from "../helpers.js";

// Release 12b plan, section 4: every Linux-only host test goes in this file and nowhere else, as the Linux CI job
// (`linux-mode` in .github/workflows/ci.yml) runs only the files it names. Each test is skipped off Linux, and its name
// says so: on Windows a file has no executable bit, nor the other permission bits these read, and these first run at
// the pull request.

const linux = process.platform === "linux";
const ONLY = "(Linux only)";

// A test's own folder: the target a merge writes into, and a writer's folder holding the log and the files to write.
async function world() {
  const dir = realpathSync.native(tempDir("tachi-merge-linux-"));
  const target = path.join(dir, "target");
  const writer = path.join(dir, "writer");
  for (const folder of [target, writer, path.join(writer, "work")]) mkdirSync(folder);
  const at = (rel: string) => path.join(target, ...rel.split("/"));
  const source = (name: string, text: string) => {
    const file = path.join(writer, "work", name);
    writeFileSync(file, text);
    return file;
  };
  const log = await startLog(writer, 1, { target, backups: path.join(writer, "backups-1") });
  return { dir, target, writer, at, source, log };
}
// A file's mode bits, and whether its owner may run it.
const bits = (file: string) => statSync(file).mode & 0o777;
const runs = (file: string) => (bits(file) & 0o100) !== 0;

// Release 12b plan, step 12.
describe("writing one file into a host folder, with the executable bit", () => {
  it.skipIf(!linux)(`lands an added executable file executable under a umask that clears owner execute, its after row read back ${ONLY}`, async () => {
    const w = await world();
    // The folder made first under the usual umask: one made under 0o177 could not be searched by its owner. Folders the
    // write makes are covered in merge.test.ts.
    mkdirSync(w.at("bin"));
    const file = { path: "bin/run.sh", expected: { kind: "none" as const }, source: { file: w.source("run.sh", "echo hi\n"), exec: true } };
    const was = process.umask(0o177);
    try {
      expect(await writeHostFile(w.log, w.target, file, false)).toEqual({ path: "bin/run.sh", result: "applied" });
    } finally {
      process.umask(was);
    }
    expect(runs(w.at("bin/run.sh"))).toBe(true);
    const [f] = (await readLog(w.log)).files;
    expect(f!.after).toMatchObject({ kind: "file", exec: true });
    expect(f!.after).toEqual(await fingerprintOf(w.at("bin/run.sh")));
  });

  it.skipIf(!linux)(`replaces a file whose only change is the executable bit, either way ${ONLY}`, async () => {
    const w = await world();
    for (const [i, exec] of [true, false].entries()) {
      writeFileSync(w.at("run.sh"), "echo hi\n");
      chmodSync(w.at("run.sh"), exec ? 0o644 : 0o755);
      const log = i === 0 ? w.log : await startLog(w.writer, i + 1, { target: w.target, backups: path.join(w.writer, `backups-${i + 1}`) });
      const expected = await fingerprintOf(w.at("run.sh"));
      const file = { path: "run.sh", expected, source: { file: w.source("run.sh", "echo hi\n"), exec } };
      expect(await writeHostFile(log, w.target, file, false)).toEqual({ path: "run.sh", result: "applied" });
      expect(runs(w.at("run.sh"))).toBe(exec);
      expect(readFileSync(w.at("run.sh"), "utf8")).toBe("echo hi\n");
      expect((await readLog(log)).files[0]!.after).toEqual({ kind: "file", sha256: (expected as { sha256: string }).sha256, exec });
    }
  });

  it.skipIf(!linux)(`stops the write when the target's executable bit alone changed after the check ${ONLY}`, async () => {
    const w = await world();
    writeFileSync(w.at("run.sh"), "echo hi\n");
    chmodSync(w.at("run.sh"), 0o644);
    const file = { path: "run.sh", expected: await fingerprintOf(w.at("run.sh")), source: { file: w.source("run.sh", "echo bye\n"), exec: false } };
    const someone = (at: StagedStep) => {
      if (at === "read") chmodSync(w.at("run.sh"), 0o755);
    };
    expect(await writeHostFile(w.log, w.target, file, false, someone)).toMatchObject({ path: "run.sh", result: "conflict" });
    expect(readFileSync(w.at("run.sh"), "utf8")).toBe("echo hi\n");
    expect(bits(w.at("run.sh"))).toBe(0o755);
  });
});

// Release 12b plan, step 13: the host workspace's swap given the executable bit to set and the one to expect, as a
// merge's undo and Restore code give them (steps 16 and 22). That a swap given no bit keeps the replaced file's mode is
// shown on every system (tests/exec/workspace.test.ts); the same through a real box, in
// tests/sandbox/boxWorkspace.test.ts.
describe("the host workspace's swap, with the executable bit", () => {
  // A test folder for the target, one for the copies swapped in, and what a swap is told to expect of a file there.
  async function place() {
    const root = realpathSync.native(tempDir("tachi-swap-linux-"));
    const store = tempDir("tachi-swap-linux-store-");
    const ws = new LocalWorkspace(root);
    const copy = (name: string, text: string, mode: number) => {
      const from = path.join(store, name);
      writeFileSync(from, text);
      return { from, sha256: createHash("sha256").update(text).digest("hex"), mode };
    };
    const expectOf = async (file: string, exec?: boolean) => {
      const seen = await ws.look(file);
      if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
      return { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256, ...(exec !== undefined && { exec }) } };
    };
    return { root, ws, copy, expectOf };
  }

  it.skipIf(!linux)(`sets the bit it is passed over the replaced file's mode, either way ${ONLY}`, async () => {
    const { root, ws, copy, expectOf } = await place();
    const target = path.join(root, "run.sh");
    // The replaced file's mode, the bit passed, and the mode the new file gets: the bit set as apply.ts's modeFor sets
    // it (the owner's, and the group's and others' where they may read), or every execute bit cleared.
    for (const [was, exec, now] of [[0o644, true, 0o755], [0o755, false, 0o644], [0o640, true, 0o750]] as const) {
      writeFileSync(target, "echo hi\n");
      chmodSync(target, was);
      expect(await ws.swapIn(target, { ...copy(`copy-${was}`, "echo hi\n", 0o600), exec }, await expectOf(target))).toEqual({ kind: "done" });
      expect([bits(target), readFileSync(target, "utf8")]).toEqual([now, "echo hi\n"]);
    }
  });

  it.skipIf(!linux)(`refuses a target whose executable bit alone differs from the one expected ${ONLY}`, async () => {
    const { root, ws, copy, expectOf } = await place();
    const target = path.join(root, "run.sh");
    writeFileSync(target, "echo hi\n");
    chmodSync(target, 0o755);
    expect(await ws.swapIn(target, copy("new", "echo bye\n", 0o644), await expectOf(target, false))).toEqual({ kind: "skipped", why: "changed" });
    expect(await ws.swapIn(target, undefined, await expectOf(target, false))).toEqual({ kind: "skipped", why: "changed" });
    expect([bits(target), readFileSync(target, "utf8"), readdirSync(root)]).toEqual([0o755, "echo hi\n", ["run.sh"]]);
    // The bit it has, expected: the swap goes ahead.
    expect(await ws.swapIn(target, copy("new2", "echo bye\n", 0o644), await expectOf(target, true))).toEqual({ kind: "done" });
    expect(readFileSync(target, "utf8")).toBe("echo bye\n");
  });
});

// The fast-merge plan, step 4: the box's batched swap given, per file, the executable bit to set and the one to expect,
// as the one-file swap is; the box's calls run with this machine's Node, as standIn below runs them.
describe("the box's batched swap, with the executable bit", () => {
  it.skipIf(!linux)(`sets each file's bit, and refuses at its start a target whose bit alone differs from the one expected, writing nothing ${ONLY}`, async () => {
    const root = realpathSync.native(tempDir("tachi-swapmany-linux-"));
    const store = tempDir("tachi-swapmany-linux-store-");
    const run: DockerRun = async (args, o = {}) => {
      if (args.includes("{{.State.Running}}")) return { code: 0, out: "true\n", err: "" };
      if (args[0] !== "exec" || args[1] !== "-i") return { code: 0, out: "", err: "" };
      return launch(process.execPath, ["-e", ...args.slice(args.indexOf("_") + 1)], o);
    };
    const box = new BoxWorkspace("box1", run, root);
    const at = (name: string) => path.join(root, name);
    const copy = (name: string, text: string) => {
      const from = path.join(store, name);
      writeFileSync(from, text);
      return { from, sha256: createHash("sha256").update(text).digest("hex"), mode: 0o600 };
    };
    const expectOf = async (file: string, exec: boolean) => {
      const seen = await box.look(file);
      if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
      return { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256, exec } };
    };
    for (const [name, was] of [["on.sh", 0o644], ["off.sh", 0o755], ["kept.sh", 0o640]] as const) {
      writeFileSync(at(name), "echo hi\n");
      chmodSync(at(name), was);
    }
    // Each file's own bit set over the replaced file's mode, or every execute bit cleared, as apply.ts's modeFor does.
    const files = [
      { abs: at("on.sh"), bytes: { ...copy("on", "echo on\n"), exec: true }, expect: await expectOf(at("on.sh"), false) },
      { abs: at("off.sh"), bytes: { ...copy("off", "echo off\n"), exec: false }, expect: await expectOf(at("off.sh"), true) },
      { abs: at("kept.sh"), bytes: { ...copy("kept", "echo kept\n"), exec: true }, expect: await expectOf(at("kept.sh"), false) },
    ];
    expect(await box.swapMany(files, {})).toEqual({ kind: "done" });
    expect([bits(at("on.sh")), bits(at("off.sh")), bits(at("kept.sh"))]).toEqual([0o755, 0o644, 0o750]);
    // A target whose bit alone differs from the one expected: skipped at its position by start many, so no byte is sent
    // and no file moved, the file before it as the first batch left it, and no new file made.
    writeFileSync(at("next.sh"), "echo hi\n");
    chmodSync(at("next.sh"), 0o755);
    const refused = [
      { abs: at("on.sh"), bytes: { ...copy("on2", "echo on2\n"), exec: true }, expect: await expectOf(at("on.sh"), true) },
      { abs: at("next.sh"), bytes: copy("next", "echo next\n"), expect: await expectOf(at("next.sh"), false) },
    ];
    expect(await box.swapMany(refused, {})).toEqual({ kind: "skipped", position: 1, why: "changed" });
    expect([readFileSync(at("on.sh"), "utf8"), bits(at("on.sh")), bits(at("next.sh")), readFileSync(at("next.sh"), "utf8")]).toEqual(["echo on\n", 0o755, 0o755, "echo hi\n"]);
    expect(readdirSync(root).sort()).toEqual(["kept.sh", "next.sh", "off.sh", "on.sh"]);
  });
});

// Release 12b plan, step 11's test, placed here (its plan text): the fingerprint holds the executable bit.
describe("the fingerprint, with the executable bit", () => {
  it.skipIf(!linux)(`tells two files with the same bytes and different executable bits apart ${ONLY}`, async () => {
    const w = await world();
    for (const [name, mode] of [["a.sh", 0o755], ["b.sh", 0o644]] as const) {
      writeFileSync(w.at(name), "echo hi\n");
      chmodSync(w.at(name), mode);
    }
    const [a, b] = [await fingerprintOf(w.at("a.sh")), await fingerprintOf(w.at("b.sh"))];
    expect(a).toMatchObject({ kind: "file", exec: true });
    expect(b).toMatchObject({ kind: "file", exec: false });
    expect(sameFingerprint(a, b)).toBe(false);
  });
});

// Release 12b plan, step 9's review fix (2c579af), carried here as carry-forward.md asks: a copy through a box of a file
// whose bits deny the owner reading it. base/ is copied from work/ before the box's bits are set, so the copy succeeds
// and both copies carry the box's bits. The box stand-in runs the helper with this machine's own Node, as
// tests/sandbox/writerCopy.test.ts's does, and gives the look the mode the box would report.
describe("a copy through a running box, with the box's permission bits", () => {
  it.skipIf(!linux)(`copies a file whose bits deny the owner reading it, both copies carrying the box's bits ${ONLY}`, async () => {
    for (const mode of [0o000, 0o200]) {
      const dir = realpathSync.native(tempDir("tachi-merge-linux-copy-"));
      const root = path.join(dir, "project");
      const data = path.join(dir, "data");
      mkdirSync(root);
      mkdirSync(data);
      writeFileSync(path.join(root, "locked.txt"), "locked\n");
      writeFileSync(path.join(root, "open.txt"), "open\n");
      const box = new BoxWorkspace("box1", standIn(path.join(root, "locked.txt"), mode), root);
      const got = await writerCopy(root, { session: "s1", id: "t2", description: "a copy" }, data, { free: async () => Number.MAX_SAFE_INTEGER, box });
      if ("refused" in got) throw new Error(`refused: ${got.refused}`);
      for (const copy of [got.work, got.base]) {
        expect(bits(path.join(copy, "locked.txt"))).toBe(mode & ~process.umask());
        expect(bits(path.join(copy, "open.txt"))).toBe(statSync(path.join(root, "open.txt")).mode & 0o777 & ~process.umask());
      }
      expect(got.manifest.entries["locked.txt"]).toMatchObject({ type: "file", exec: false });
    }
  });
});

// Release 12b plan, step 15: checking a merge into a host folder, with the executable bit. A writer's copy made by hand
// as the snapshot leaves one, of a target holding `tree`, as tests/sandbox/merge.test.ts makes its own; the manifest's
// executable bits read as the snapshot reads them.
function copyOf(tree: Record<string, string>) {
  const dir = realpathSync.native(tempDir("tachi-merge-linux-check-"));
  const target = path.join(dir, "target");
  const folder = path.join(dir, "writer");
  const work = path.join(folder, "work");
  const manifest: Manifest = { session: "s1", pid: process.pid, root: target, at: new Date().toISOString(), entries: Object.create(null), leftOut: [] };
  for (const [rel, text] of Object.entries(tree)) {
    for (const copy of [target, path.join(folder, "base"), work]) {
      mkdirSync(copy, { recursive: true });
      writeFileSync(path.join(copy, rel), text);
    }
    const st = statSync(path.join(work, rel));
    manifest.entries[rel] = { type: "file", sha256: sha(text), exec: (st.mode & 0o100) !== 0, size: st.size, mtimeMs: st.mtimeMs };
  }
  return { target, work, copy: { folder, manifest } };
}
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
// No file is protected in these tests.
const unprotected = { protectedOf: () => undefined };

describe("checking a merge, with the executable bit", () => {
  it.skipIf(!linux)(`gives another stamp when only a target file's executable bit changed, the bit in what is checked and written ${ONLY}`, async () => {
    const w = copyOf({ "a.txt": "one\ntwo\nthree\n" });
    writeFileSync(path.join(w.work, "a.txt"), "one\ntwo\nTHREE\n");
    const first = await checkMerge(w.copy, { host: w.target }, unprotected);
    expect(first.write).toMatchObject([{ path: "a.txt", expected: { kind: "file", exec: false }, source: { exec: false } }]);
    // The bytes as the copy found them; the bit alone changed, so git merges the writer's change in.
    chmodSync(path.join(w.target, "a.txt"), 0o755);
    const then = await checkMerge(w.copy, { host: w.target }, unprotected);
    expect(then.conflicts).toEqual([]);
    expect(then.write).toMatchObject([{ path: "a.txt", expected: { kind: "file", sha256: sha("one\ntwo\nthree\n"), exec: true }, source: { sha256: sha("one\ntwo\nTHREE\n"), exec: true } }]);
    expect(then.stamp).not.toBe(first.stamp);
  });

  it.skipIf(!linux)(`plans a writer's change to the executable bit alone as a change ${ONLY}`, async () => {
    const w = copyOf({ "run.sh": "echo hi\n" });
    chmodSync(path.join(w.work, "run.sh"), 0o755);
    const plan = await checkMerge(w.copy, { host: w.target }, unprotected);
    expect(plan.write).toEqual([
      {
        path: "run.sh",
        how: "changed",
        expected: { kind: "file", sha256: sha("echo hi\n"), exec: false },
        source: { file: path.join(w.work, "run.sh"), sha256: sha("echo hi\n"), exec: true },
      },
    ]);
    expect(plan.conflicts).toEqual([]);
  });

  // Codex's review of release 12b (answers.md, answer 130): a file a writer's box replaced with a socket or a pipe is
  // left out, never planned as a delete (tests/sandbox/mergeLeftOut.test.ts plans the same on every system).
  it.skipIf(!linux)(`plans no delete of a file replaced with a socket or a pipe, and lists each as left out ${ONLY}`, async () => {
    const w = copyOf({ "sock.txt": "s\n", "pipe.txt": "p\n", "keep.txt": "k\n" });
    for (const rel of ["sock.txt", "pipe.txt"]) nodeFs.unlinkSync(path.join(w.work, rel));
    execFileSync("mkfifo", [path.join(w.work, "pipe.txt")]);
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(path.join(w.work, "sock.txt"), resolve));
    try {
      const plan = await checkMerge(w.copy, { host: w.target }, unprotected);
      expect(plan.write).toEqual([]);
      expect(plan.leftOut).toEqual([
        { path: "pipe.txt", why: NOT_COPIED },
        { path: "sock.txt", why: NOT_COPIED },
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

// Release 12b plan, step 16: an undo puts a replaced file back with its executable bit, from the "before" its row logged.
describe("undoing a merge, with the executable bit", () => {
  it.skipIf(!linux)(`puts back the executable bit of a file whose only change was the bit, and removes an added executable file ${ONLY}`, async () => {
    const w = copyOf({ "run.sh": "echo hi\n", "z.txt": "z\n" });
    chmodSync(path.join(w.target, "run.sh"), 0o755);
    (w.copy.manifest.entries["run.sh"] as { exec: boolean }).exec = true;
    // The writer cleared the bit, changed z.txt and added an executable file.
    chmodSync(path.join(w.work, "run.sh"), 0o644);
    writeFileSync(path.join(w.work, "z.txt"), "z, changed\n");
    writeFileSync(path.join(w.work, "new.sh"), "echo new\n");
    chmodSync(path.join(w.work, "new.sh"), 0o755);
    const plan = await checkMerge(w.copy, { host: w.target }, unprotected);
    expect(plan.write.map((f) => [f.path, f.source?.exec])).toEqual([
      ["new.sh", true],
      ["run.sh", false],
      ["z.txt", false],
    ]);
    // Read in the hook, checked once the merge has returned: the merge catches what the hook throws (step 16's review).
    let written: boolean[] = [];
    const fail = (at: StagedStep, rel: string) => {
      if (at !== "announced" || rel !== "z.txt") return;
      written = [runs(path.join(w.target, "new.sh")), runs(path.join(w.target, "run.sh"))];
      throw new Error("the disk is full");
    };
    const backups = backupsPlace({ kind: "project", project: w.target }, "s1", "t2");
    expect(await writeMerge(w.copy, { host: w.target }, w.target, plan, { backups, step: fail })).toMatchObject({ kind: "undone", changed: [] });
    // Written before the failure: the added file executable, the replaced one without the bit.
    expect(written).toEqual([true, false]);
    expect([runs(path.join(w.target, "run.sh")), readFileSync(path.join(w.target, "run.sh"), "utf8")]).toEqual([true, "echo hi\n"]);
    expect(readdirSync(w.target).sort()).toEqual([".tachikoma", "run.sh", "z.txt"]);
  });

  // The fast-merge plan, step 2b: through the box stand-in, an undo's put-back whose last request ran with its answer
  // lost is settled by the backup's bytes and its executable bit, here a real file's bit changed after the rename. The
  // write fails at z.txt's read-back, a.txt moved, as the batched write reaches it (the fast-merge plan, step 5).
  for (const changed of [false, true]) {
    it.skipIf(!linux)(`settles a put-back through a box whose answer was lost by its bytes and bit, ${changed ? "stopping at a file whose bit changed after the rename" : "going on when both are as put back"} ${ONLY}`, async () => {
      const w = copyOf({ "a.txt": "a\n", "z.txt": "z\n" });
      writeFileSync(path.join(w.work, "a.txt"), "a, changed\n");
      writeFileSync(path.join(w.work, "z.txt"), "z, changed\n");
      const notRunning = "Error response from daemon: container box1 is not running";
      let undoing = false;
      let lost = false;
      const run: DockerRun = async (args, o = {}) => {
        if (args.includes("{{.State.Running}}")) return { code: 0, out: "true\n", err: "" };
        if (args[0] !== "exec" || args[1] !== "-i") return { code: 0, out: "", err: "" };
        const got = await launch(process.execPath, ["-e", ...args.slice(args.indexOf("_") + 1)], o);
        let op: string | undefined;
        try {
          op = o.input ? (JSON.parse(o.input.toString("utf8")) as { request: { op: string } }).request.op : undefined;
        } catch {}
        if (!undoing || lost || op !== "swapEnd") return got;
        lost = true;
        if (changed) chmodSync(path.join(w.target, "a.txt"), 0o755);
        return { code: 1, out: "", err: notRunning };
      };
      const box = new BoxWorkspace("box1", run, w.target);
      const plan = await checkMerge(w.copy, { box }, unprotected);
      const step = (at: StagedStep, rel: string) => {
        if (at !== "read" || rel !== "z.txt") return;
        undoing = true;
        throw new Error("the disk is full");
      };
      const backups = backupsPlace({ kind: "session", data: tempDir("tachi-merge-linux-data-") }, "s1", "t2");
      const got = await writeMerge(w.copy, { box }, w.target, plan, { backups, step });
      expect(lost).toBe(true);
      const log = "log" in got ? got.log : "";
      if (changed) {
        expect(got).toMatchObject({ kind: "notUndone", error: "the disk is full", undoError: `The file tool stopped in the box before it answered: ${notRunning}.`, notPut: [{ path: "a.txt" }] });
        expect((await readLog(log)).ended).toBeUndefined();
      } else {
        expect(got).toMatchObject({ kind: "undone", changed: [] });
        expect([readFileSync(path.join(w.target, "a.txt"), "utf8"), runs(path.join(w.target, "a.txt")), (await readLog(log)).ended]).toEqual(["a\n", false, "undone"]);
      }
    });
  }
});

// Release 12b plan, step 17: a merge cut short at a test hook just after a file's move, as a crash would cut it (the
// write never goes on), then recovered as a later launch would recover it, with no Docker to ask.
describe("recovering a merge cut short, with the executable bit", () => {
  // The check, then the write, cut for good once `rel` is moved in; backups in the target's .tachikoma.
  async function crashAfterMove(w: ReturnType<typeof copyOf>, rel: string): Promise<void> {
    const plan = await checkMerge(w.copy, { host: w.target }, unprotected);
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    const step = (at: StagedStep, p: string) => {
      if (at !== "moved" || p !== rel) return;
      reach();
      return new Promise<void>(() => {});
    };
    const backups = backupsPlace({ kind: "project", project: w.target }, "s1", "t2");
    const ended = writeMerge(w.copy, { host: w.target }, w.target, plan, { backups, step }).then((got) => {
      throw new Error(`the merge ended before ${rel} was moved: ${JSON.stringify(got)}`);
    });
    await Promise.race([reached, ended]);
  }
  const recover = (w: ReturnType<typeof copyOf>) => recoverMerge(w.copy.folder, { data: tempDir("tachi-merge-linux-data-"), run: async () => "missing" });

  it.skipIf(!linux)(`removes an added executable file moved in under a umask that clears owner execute ${ONLY}`, async () => {
    const w = copyOf({ "z.txt": "z\n" });
    writeFileSync(path.join(w.work, "new.sh"), "echo new\n");
    chmodSync(path.join(w.work, "new.sh"), 0o755);
    // The backups' folders made first under the usual umask: a folder made under 0o177 could not be searched by its
    // owner. The attempt's own folder is made by the merge, and an added file puts nothing in it.
    mkdirSync(path.join(w.target, ".tachikoma", "backups", "s1", "t2"), { recursive: true });
    const was = process.umask(0o177);
    try {
      await crashAfterMove(w, "new.sh");
    } finally {
      process.umask(was);
    }
    expect(runs(path.join(w.target, "new.sh"))).toBe(true);
    expect(await recover(w)).toEqual({ kind: "undone", target: w.target, changed: [] });
    expect(existsSync(path.join(w.target, "new.sh"))).toBe(false);
    expect(readdirSync(w.target).sort()).toEqual([".tachikoma", "z.txt"]);
  });

  it.skipIf(!linux)(`puts back a replaced file whose only change was the executable bit ${ONLY}`, async () => {
    const w = copyOf({ "run.sh": "echo hi\n" });
    chmodSync(path.join(w.target, "run.sh"), 0o644);
    chmodSync(path.join(w.work, "run.sh"), 0o755);
    await crashAfterMove(w, "run.sh");
    expect(runs(path.join(w.target, "run.sh"))).toBe(true);
    expect(await recover(w)).toEqual({ kind: "undone", target: w.target, changed: [] });
    expect([runs(path.join(w.target, "run.sh")), readFileSync(path.join(w.target, "run.sh"), "utf8")]).toEqual([false, "echo hi\n"]);
  });

  it.skipIf(!linux)(`leaves alone, and names, a file whose executable bit someone changed after the crash ${ONLY}`, async () => {
    const w = copyOf({ "run.sh": "echo hi\n" });
    chmodSync(path.join(w.target, "run.sh"), 0o644);
    writeFileSync(path.join(w.work, "run.sh"), "echo bye\n");
    chmodSync(path.join(w.work, "run.sh"), 0o755);
    await crashAfterMove(w, "run.sh");
    // Neither what the merge wrote (its bit set) nor what it found (other bytes).
    chmodSync(path.join(w.target, "run.sh"), 0o644);
    expect(await recover(w)).toEqual({ kind: "undone", target: w.target, changed: ["run.sh"] });
    expect([bits(path.join(w.target, "run.sh")), readFileSync(path.join(w.target, "run.sh"), "utf8")]).toEqual([0o644, "echo bye\n"]);
  });
});

// Release 12b plan, step 22: Restore code after a merge, whose record holds the executable bit it wrote (writer.ts,
// recorded), on the host workspace; the same through a real box is in tests/sandbox/boxWorkspace.test.ts.
describe("Restore code after a merge, with the executable bit", () => {
  // A project and a session's folder of the test's own, the store of copies over the project in "off", and one prompt.
  async function restoring() {
    const dir = realpathSync.native(tempDir("tachi-restore-linux-"));
    const root = path.join(dir, "project");
    mkdirSync(root);
    const folder = path.join(dir, "sessions", "s1");
    const workspace = new LocalWorkspace(root);
    const store = new Checkpoints(workspace, "off");
    const at = (rel: string) => path.join(root, rel);
    // A merge's record of `rel` under prompt 1, as the merge makes it: announced, written with `mode`, its after recorded.
    const merged = async (rel: string, body: string, mode: number) => {
      const a = await store.before(folder, 1, at(rel));
      writeFileSync(at(rel), body);
      chmodSync(at(rel), mode);
      store.ended(folder, a.change, sha(body), (mode & 0o100) !== 0);
    };
    const restore = async (o: { answer?: boolean; hooks?: RestoreHooks } = {}) => {
      const asked: string[][] = [];
      const got = await restoreCode({
        store,
        workspace,
        folder,
        read: { accepted: [{ n: 1, words: "prompt 1", copies: "off", at: 1 }], incomplete: [] },
        n: 1,
        ask: async (names) => (asked.push(names), o.answer ?? true),
        ...(o.hooks && { hooks: o.hooks }),
      });
      return { got, asked };
    };
    return { at, merged, restore };
  }

  it.skipIf(!linux)(`puts back a merged change to the executable bit alone ${ONLY}`, async () => {
    const r = await restoring();
    writeFileSync(r.at("run.sh"), "echo hi\n");
    chmodSync(r.at("run.sh"), 0o644);
    await r.merged("run.sh", "echo hi\n", 0o755);
    const { got, asked } = await r.restore();
    expect(got).toMatchObject({ kind: "done", put: 1, notPut: [] });
    expect(asked).toEqual([]);
    expect([bits(r.at("run.sh")), readFileSync(r.at("run.sh"), "utf8")]).toEqual([0o644, "echo hi\n"]);
  });

  it.skipIf(!linux)(`asks about a merged file whose executable bit was changed before the question, as about any file changed ${ONLY}`, async () => {
    const r = await restoring();
    writeFileSync(r.at("run.sh"), "echo hi\n");
    chmodSync(r.at("run.sh"), 0o644);
    await r.merged("run.sh", "echo bye\n", 0o755);
    chmodSync(r.at("run.sh"), 0o644);
    const { got, asked } = await r.restore({ answer: false });
    expect(asked).toEqual([[r.at("run.sh")]]);
    expect(got).toEqual({ kind: "declined" });
    expect([bits(r.at("run.sh")), readFileSync(r.at("run.sh"), "utf8")]).toEqual([0o644, "echo bye\n"]);
  });

  it.skipIf(!linux)(`leaves a merged file whose executable bit is changed after the question as it is, saying it changed while asked ${ONLY}`, async () => {
    const r = await restoring();
    writeFileSync(r.at("run.sh"), "echo hi\n");
    chmodSync(r.at("run.sh"), 0o644);
    await r.merged("run.sh", "echo bye\n", 0o755);
    const { got, asked } = await r.restore({ hooks: { begun: () => chmodSync(r.at("run.sh"), 0o644) } });
    expect(asked).toEqual([]);
    expect(got).toMatchObject({ kind: "done", put: 0, notPut: [{ path: r.at("run.sh"), reason: REWIND_WORDS.reasons.changedWhileAsked }] });
    expect([bits(r.at("run.sh")), readFileSync(r.at("run.sh"), "utf8")]).toEqual([0o644, "echo bye\n"]);
  });
});

// The box's docker calls, run with this machine's Node as writerCopy.test.ts's stand-in runs them; a look at `file`
// answers with `mode`, as a box holding the file with those bits would, alone or in the batched look (release 12b
// plan, step 25b).
function standIn(file: string, mode: number): DockerRun {
  return async (args, o = {}) => {
    if (args.includes("{{.State.Running}}")) return { code: 0, out: "true\n", err: "" };
    if (args[0] !== "exec" || args[1] !== "-i") return { code: 0, out: "", err: "" };
    const rest = args.slice(args.indexOf("_") + 1);
    const got = await launch(process.execPath, ["-e", ...rest], o);
    const r = o.input ? (JSON.parse(o.input.toString("utf8")) as { request: { op: string; path?: string; paths?: string[] } }).request : undefined;
    if (r?.op === "lookMany") {
      const answers = JSON.parse(got.out) as { ok: { mode: number }[] };
      r.paths!.forEach((p, i) => {
        if (p === file) answers.ok[i]!.mode = mode;
      });
      return { ...got, out: JSON.stringify(answers) };
    }
    if (r?.op !== "look" || r.path !== file) return got;
    const answer = JSON.parse(got.out) as { ok: { mode: number } };
    answer.ok.mode = mode;
    return { ...got, out: JSON.stringify(answer) };
  };
}

// Release 12b plan, step 25b: the batched take opens each file with no link followed at its own name. The flag exists
// only off Windows. The helper is run by this process, given a node:fs that records the flags each open asks for.
describe("the batched take's open, with no link followed", () => {
  it.skipIf(!linux)(`asks for the no-follow flag when it opens a file ${ONLY}`, async () => {
    const root = realpathSync.native(tempDir("tachi-merge-linux-take-"));
    const file = path.join(root, "a.txt");
    writeFileSync(file, "a\n");
    const flags: unknown[] = [];
    const promises = {
      ...nodeFs.promises,
      open: (at: string, flag: unknown, ...rest: unknown[]) => {
        if (at === file) flags.push(flag);
        return (nodeFs.promises.open as (...a: unknown[]) => Promise<unknown>)(at, flag, ...rest);
      },
    };
    const local = createRequire(import.meta.url);
    const require = Object.assign((id: string) => (id === "node:fs" ? { ...nodeFs, promises } : local(id)), local) as NodeJS.Require;
    const out = new Writable({
      write(_chunk, _encoding, done) {
        done();
      },
    });
    const noIgnore = (() => {
      throw new Error("the take reads no .gitignore file");
    }) as Parameters<typeof helper>[1];
    await helper({ op: "takeMany", root, paths: [file], limit: 65536 }, noIgnore, require, out);
    expect(flags).toHaveLength(1);
    expect(Number(flags[0]) & nodeFs.constants.O_NOFOLLOW).toBe(nodeFs.constants.O_NOFOLLOW);
  });
});

// Release 12d plan, step 5: the bytes stream's job makes each new file as the raw program does (boxWorkspace.ts, RAW):
// new names only, no link followed at the name, the bits asked for plus the owner's read and write. The no-follow flag
// and the bits exist only off Windows. The helper is run by this process, its input one record per file, each "R" and
// the file's position, one piece "P" with its length first, then "Z".
describe("the bytes stream's create in the box", () => {
  const local = createRequire(import.meta.url);
  const noIgnore = (() => {
    throw new Error("the bytes stream reads no .gitignore file");
  }) as Parameters<typeof helper>[1];
  const sized = (m: string, n: number) => {
    const b = Buffer.alloc(5);
    b.write(m, 0, "latin1");
    b.writeUInt32BE(n, 1);
    return b;
  };
  const record = (at: number, body: string) => Buffer.concat([sized("R", at), sized("P", Buffer.byteLength(body)), Buffer.from(body), Buffer.from("Z")]);
  // The job's answers, one per line.
  const put = async (root: string, files: { path: string; mode: number }[], require: NodeJS.Require = local) => {
    let text = "";
    const out = new Writable({
      write(chunk: Buffer, _encoding, done) {
        text += chunk.toString("utf8");
        done();
      },
    });
    const input = Readable.from([Buffer.concat(files.map((_, k) => record(k, `file ${k}\n`)))]);
    await helper({ op: "putMany", root, files, limit: 65536 }, noIgnore, require, out, input);
    return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as unknown);
  };

  it.skipIf(!linux)(`putMany's create asks for no-follow and new-only ${ONLY}`, async () => {
    const root = realpathSync.native(tempDir("tachi-merge-linux-put-"));
    const file = path.join(root, "a.tmp");
    const flags: unknown[] = [];
    const promises = {
      ...nodeFs.promises,
      open: (at: string, flag: unknown, ...rest: unknown[]) => {
        if (at === file) flags.push(flag);
        return (nodeFs.promises.open as (...a: unknown[]) => Promise<unknown>)(at, flag, ...rest);
      },
    };
    const require = Object.assign((id: string) => (id === "node:fs" ? { ...nodeFs, promises } : local(id)), local) as NodeJS.Require;
    await put(root, [{ path: file, mode: 0o644 }], require);
    expect(flags).toHaveLength(1);
    const { O_NOFOLLOW, O_CREAT, O_EXCL } = nodeFs.constants;
    expect(Number(flags[0]) & (O_NOFOLLOW | O_CREAT | O_EXCL)).toBe(O_NOFOLLOW | O_CREAT | O_EXCL);
    expect(readFileSync(file, "utf8")).toBe("file 0\n");
  });

  it.skipIf(!linux)(`gives the bits asked for plus the owner's read and write ${ONLY}`, async () => {
    const root = realpathSync.native(tempDir("tachi-merge-linux-put-"));
    const asked = [0o000, 0o751, 0o444];
    const files = asked.map((mode, k) => ({ path: path.join(root, `${k}.tmp`), mode }));
    // No umask, so the bits are the ones the create asks for.
    const was = process.umask(0);
    try {
      await put(root, files);
    } finally {
      process.umask(was);
    }
    expect(files.map((f) => bits(f.path))).toEqual([0o600, 0o751, 0o644]);
  });

  // Off Linux this does not hold: Windows has no no-follow flag for an open, and a new-only create there follows a
  // dangling junction and makes its target (tried on the PC Tachikoma was built on, 2026-12-20).
  it.skipIf(!linux)(`does not follow a dangling link at the name ${ONLY}`, async () => {
    const root = realpathSync.native(tempDir("tachi-merge-linux-put-"));
    const missing = path.join(root, "missing.txt");
    const file = path.join(root, "0.tmp");
    nodeFs.symlinkSync(missing, file);
    expect(await put(root, [{ path: file, mode: 0o644 }])).toEqual([{ position: 0, kind: "taken", error: `EEXIST: file already exists, open '${file}'`, code: "EEXIST" }]);
    expect([existsSync(missing), nodeFs.lstatSync(file).isSymbolicLink()]).toEqual([false, true]);
  });
});
