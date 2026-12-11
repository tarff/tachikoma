import { chmodSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { StagedStep } from "../../src/sandbox/apply.js";
import { BoxWorkspace } from "../../src/sandbox/boxWorkspace.js";
import { type DockerRun, launch } from "../../src/sandbox/docker.js";
import { writeHostFile } from "../../src/sandbox/merge.js";
import { fingerprintOf, readLog, sameFingerprint, startLog } from "../../src/sandbox/mergeLog.js";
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

// The box's docker calls, run with this machine's Node as writerCopy.test.ts's stand-in runs them; a look at `file`
// answers with `mode`, as a box holding the file with those bits would.
function standIn(file: string, mode: number): DockerRun {
  return async (args, o = {}) => {
    if (args.includes("{{.State.Running}}")) return { code: 0, out: "true\n", err: "" };
    if (args[0] !== "exec" || args[1] !== "-i") return { code: 0, out: "", err: "" };
    const rest = args.slice(args.indexOf("_") + 1);
    const got = await launch(process.execPath, ["-e", ...rest], o);
    const r = o.input ? (JSON.parse(o.input.toString("utf8")) as { request: { op: string; path?: string } }).request : undefined;
    if (r?.op !== "look" || r.path !== file) return got;
    const answer = JSON.parse(got.out) as { ok: { mode: number } };
    answer.ok.mode = mode;
    return { ...got, out: JSON.stringify(answer) };
  };
}
