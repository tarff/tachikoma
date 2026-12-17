import { readlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { DockerRun } from "../../src/sandbox/docker.js";
import { type BoxOptions, DockerExecutor } from "../../src/sandbox/executor.js";
import { mergeLockFile } from "../../src/sandbox/mergeLock.js";

// Release 12c plan, step 12: the box's folder mounted read-only, and (QG answer 1) its hidden places read-only too, for
// a Claude Code reader's box. Every call goes to a stand-in for Docker (release 7 plan, choice 69): it records each
// call's arguments and answers by them. No file is written or run, and PATH is not changed.
type Answer = Awaited<ReturnType<DockerRun>>;
const ok = (out = ""): Answer => ({ code: 0, out, err: "" });
function fakeDocker() {
  const calls: string[][] = [];
  const run: DockerRun = async (args) => {
    calls.push(args);
    if (args[0] === "run") return ok("b0x\n");
    if (args[0] === "exec") return ok("oom_kill 0\n");
    return ok();
  };
  return { run, calls };
}

const GB = 2 ** 30;
const HOST = [os.hostname(), process.platform, ...(process.platform === "linux" ? [readlinkSync("/proc/self/ns/pid")] : [])].join("/");
const lockHash = (folder: string) => path.basename(mergeLockFile(folder, "data"), ".lock");
const OPTS: BoxOptions = {
  image: "tachikoma-sandbox:0123456789ab",
  folder: path.join(os.tmpdir(), "project"),
  network: "off",
  limits: { memory: 4 * GB, cpus: 4, pids: 1024 },
  mounts: [
    { host: path.join(os.tmpdir(), "project", "web"), box: "/work/web", readOnly: true },
    { box: "/work/.tachikoma", hidden: true },
  ],
  session: "s1",
  user: "1000:1000",
};
// The `docker run` a box is started with, the box then removed, so nothing is left for the exit handler.
async function runArgs(opts: BoxOptions): Promise<string[]> {
  const fake = fakeDocker();
  await (await DockerExecutor.start(opts, fake.run)).stop();
  return fake.calls[0]!;
}

describe("a box over a read-only folder (release 12c plan, step 12)", () => {
  it("mounts the folder at /work read-only, exactly once, and never writable", async () => {
    const run = await runArgs({ ...OPTS, readOnly: true });
    expect(run.filter((a) => a === `${OPTS.folder}:/work:ro`)).toHaveLength(1);
    expect(run).not.toContain(`${OPTS.folder}:/work`);
    expect(run.filter((a) => a.endsWith(":/work"))).toEqual([]);
    expect(run.slice(run.indexOf(`${OPTS.folder}:/work:ro`) - 1, run.indexOf(`${OPTS.folder}:/work:ro`) + 1)).toEqual(["-v", `${OPTS.folder}:/work:ro`]);
  });

  // Answer 35: fail closed. A visible mount given as writable (live mode's, mounts.ts) is read-only too in a read-only box.
  it("mounts every visible place read-only in a read-only box, even one given as writable", async () => {
    const writable = { host: path.join(OPTS.folder, "pinned"), box: "/work/pinned", readOnly: false };
    const run = await runArgs({ ...OPTS, mounts: [...OPTS.mounts, writable], readOnly: true });
    const binds = run.filter((_, i) => run[i - 1] === "-v");
    expect(binds).toEqual([`${OPTS.folder}:/work:ro`, `${path.join(OPTS.folder, "web")}:/work/web:ro`, `${path.join(OPTS.folder, "pinned")}:/work/pinned:ro`]);
  });

  it("keeps a writable visible place writable without the read-only option, as today", async () => {
    const writable = { host: path.join(OPTS.folder, "pinned"), box: "/work/pinned", readOnly: false };
    const run = await runArgs({ ...OPTS, mounts: [writable] });
    expect(run.filter((_, i) => run[i - 1] === "-v")).toEqual([`${OPTS.folder}:/work`, `${path.join(OPTS.folder, "pinned")}:/work/pinned`]);
  });

  // Answer 34: a reader's read-only box counts as a box over its folder, so it keeps the folder's label (boxOver).
  it("keeps the folder's label on a read-only box", async () => {
    const run = await runArgs({ ...OPTS, readOnly: true });
    expect(run).toContain(`tachikoma.folder=${lockHash(OPTS.folder)}`);
  });

  it("asks Docker for each hidden place read-only when asked to (QG answer 1)", async () => {
    const run = await runArgs({ ...OPTS, readOnly: true, hiddenReadOnly: true });
    expect(run.slice(run.indexOf("--tmpfs"), run.indexOf("--tmpfs") + 2)).toEqual(["--tmpfs", "/work/.tachikoma:ro"]);
    expect(run.filter((a) => a === "--tmpfs")).toHaveLength(1);
    expect(run).not.toContain("/work/.tachikoma");
  });

  it("leaves the hidden places writable in memory, as today, when only the folder is read-only", async () => {
    const run = await runArgs({ ...OPTS, readOnly: true });
    expect(run.slice(run.indexOf("--tmpfs"), run.indexOf("--tmpfs") + 2)).toEqual(["--tmpfs", "/work/.tachikoma"]);
  });

  it("starts the box byte for byte as before without the new options", async () => {
    const run = await runArgs(OPTS);
    expect(run).toEqual([
      "run", "-d", "--pull", "never", "--init", "--user", "1000:1000", "-e", "HOME=/tmp", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--network", "none", "--memory", String(4 * GB), "--memory-swap", String(4 * GB), "--cpus", "4", "--pids-limit", "1024",
      "-v", `${OPTS.folder}:/work`, "-v", `${path.join(OPTS.folder, "web")}:/work/web:ro`, "--tmpfs", "/work/.tachikoma", "-w", "/work",
      "--label", "tachikoma.session=s1", "--label", `tachikoma.host=${HOST}`, "--label", `tachikoma.pid=${process.pid}`,
      "--label", `tachikoma.folder=${lockHash(OPTS.folder)}`,
      OPTS.image, "sleep", "infinity",
    ]);
  });
});
