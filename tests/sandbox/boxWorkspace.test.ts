import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, onTestFinished, type TestContext, vi } from "vitest";
import { Checkpoints } from "../../src/core/checkpoints.js";
import { PermissionGate } from "../../src/core/permissions.js";
import { restoreCode } from "../../src/core/restore.js";
import { REWIND_WORDS } from "../../src/core/rewindWords.js";
import { outsideCopy } from "../../src/core/writerText.js";
import { LocalWorkspace } from "../../src/exec/local.js";
import type { ManyKnown } from "../../src/exec/workspace.js";
import { pathsFor } from "../../src/hooks/tools.js";
import type { StagedStep } from "../../src/sandbox/apply.js";
import { BoxWorkspace, LOADER, TAKE, TALK } from "../../src/sandbox/boxWorkspace.js";
import { changes } from "../../src/sandbox/changes.js";
import { docker, type DockerRun, dockerState } from "../../src/sandbox/docker.js";
import { boxLimits, boxUser, DockerExecutor, dockerRoom } from "../../src/sandbox/executor.js";
import { imageFor } from "../../src/sandbox/image.js";
import { backupsPlace, checkMerge, type MergePlan, recoverMerge, writeMerge } from "../../src/sandbox/merge.js";
import { fromLook, readLog } from "../../src/sandbox/mergeLog.js";
import { CASE_REFUSED, ignoresCase, liveMounts, type Mount, sessionSettings } from "../../src/sandbox/mounts.js";
import type { Manifest } from "../../src/sandbox/snapshot.js";
import { startWriterBox } from "../../src/sandbox/writerBox.js";
import { writerCopy } from "../../src/sandbox/writerCopy.js";
import { readFileTool, writeFileTool } from "../../src/tools/files.js";
import { Bus, RETRY_LIMIT_MS, RETRY_PAUSE_MS, tempDir, TREE } from "../helpers.js";
import { cleanUp } from "./cleanUp.js";

// The fast-merge plan, step 10b: each handle node:fs/promises opens while `kept.list` is a list, with its path, so a
// test that stands in for a crash can close what the cut-off write still holds, as the system closes what an ended
// process held. Every call is the real one.
const kept = vi.hoisted(() => ({ list: undefined as { file: unknown; h: { fd: number; close(): Promise<void> } }[] | undefined }));
vi.mock("node:fs/promises", async (original) => {
  const mod = await original<Record<string, unknown>>();
  const open = mod.open as (...a: unknown[]) => Promise<{ fd: number; close(): Promise<void> }>;
  return {
    ...mod,
    open: async (...a: unknown[]) => {
      const h = await open(...a);
      kept.list?.push({ file: a[0], h });
      return h;
    },
  };
});

const TEST_LABEL = { "tachikoma.test": "1" }; // the plan's rule for every container a test starts

// A box from the sandbox's own image (choice 73: never pulled, network off, labelled, removed), on a test folder holding
// `tree`, or a skip with the reason on any Docker the box cannot use. At the end the links made in the box are removed
// there, as the host may not read them as links, then the box, then the folder. `mounts`: the box's, as a launch gives
// them; a hidden one's folder is made first, as live mode makes `.tachikoma` (mounts.ts), since Docker would make it.
async function realBox(ctx: TestContext, tree: Record<string, string>, mounts: Mount[] = []): Promise<{ box: DockerExecutor; folder: string }> {
  const state = await dockerState();
  if (state === "missing") ctx.skip("no docker program on PATH");
  if (state === "stopped") ctx.skip("Docker is not running");
  if (state !== "ready") ctx.skip(state === "denied" ? "this user is not allowed to use Docker" : "Docker is set to Windows containers");
  const folder = tempDir("tachi-boxws-");
  const info = await imageFor(folder);
  if (!info.built) ctx.skip(`the sandbox's image (${info.tag}) is not built`);
  const space = await dockerRoom();
  const got = boxLimits(undefined, space);
  if (!("limits" in got)) ctx.skip(got.problem);
  for (const [p, text] of Object.entries(tree)) {
    await mkdir(path.dirname(path.join(folder, p)), { recursive: true });
    await writeFile(path.join(folder, p), text);
  }
  for (const m of mounts) if ("hidden" in m) await mkdir(path.join(folder, ...path.posix.relative("/work", m.box).split("/")), { recursive: true });
  const opts = { image: info.tag, folder, limits: got.limits, user: boxUser(space), network: "off" } as const;
  const session = `test-${randomUUID()}`;
  const box = await cleanUp(session).launch(
    (run) => DockerExecutor.start({ ...opts, mounts, session, labels: TEST_LABEL }, run),
    async (box) => {
      await box.exec("find /work -type l -delete", "/").catch(() => {});
      await box.stop();
    },
  );
  return { box, folder };
}

// The box's processes, as `<pid> <command line>` lines, read from /proc: the image has no ps.
const processes = async (box: DockerExecutor) =>
  (await box.exec('for p in /proc/[0-9]*; do echo "${p#/proc/} $(tr "\\0" " " < $p/cmdline)"; done', "/")).stdout;
// A call's node, not a wrapper's command line that names it.
const HELPER = /^\d+ node -e /m;

// No time limit, as in executor.test.ts (choice 81).
describe("BoxWorkspace in real Docker", { timeout: 0 }, () => {
  it("answers on /work as LocalWorkspace does on the host folder", async (ctx) => {
    const { box, folder } = await realBox(ctx, TREE);
    const ws = new BoxWorkspace(box.id);
    const local = new LocalWorkspace(folder);
    expect(ws.root).toBe("/work");
    for (const [start, pattern] of [[".", "**"], [".", "**/.gitignore"], ["src", "**/*.ts"]] as const) {
      expect(await ws.find(start, pattern)).toEqual(await local.find(start, pattern));
    }
    for (const [start, glob] of [[".", undefined], ["src", "*.ts"]] as const) {
      expect(await ws.search(start, "match", glob)).toEqual(await local.search(start, "match", glob));
    }
    expect(await ws.branch()).toBe("feature/x");
    expect(await ws.readText("/work/src/b.ts")).toBe("line one\r\nmatch here\r\n");
    expect(await ws.readText("/work/notes/caf\u00e9.txt")).toBe("caf\u00e9 match\n");
    expect(await ws.resolve("src/a.ts")).toEqual({ abs: "/work/src/a.ts", outside: false, shown: "/work/src/a.ts", real: "/work/src/a.ts", linked: false });
    const made = "/work/new/file.txt";
    expect(await ws.resolve("new/file.txt")).toEqual({ abs: made, outside: false, shown: made, real: made, linked: false });
  });

  it("refuses a link made in the box to /etc", async (ctx) => {
    const { box } = await realBox(ctx, { "a.txt": "a\n" });
    expect((await box.exec("ln -s /etc /work/etc-link", "/work")).code).toBe(0);
    const ws = new BoxWorkspace(box.id);
    const refused = "/work/etc-link/hostname is outside the project, which the sandbox never opens";
    await expect(ws.resolve("etc-link/hostname")).rejects.toThrow(refused);
    await expect(ws.readText("/work/etc-link/hostname")).rejects.toThrow(refused);
    await expect(ws.writeText("/work/etc-link/hostname", "x")).rejects.toThrow(refused);
  });

  it("writes through the box into the host folder, making its folders", async (ctx) => {
    const { box, folder } = await realBox(ctx, {});
    await new BoxWorkspace(box.id).writeText("/work/made/here/new.txt", "caf\u00e9\r\nnext\n");
    expect(await readFile(path.join(folder, "made/here/new.txt"), "utf8")).toBe("caf\u00e9\r\nnext\n");
  });

  it("stops a search on an abort, its node gone from the box", async (ctx) => {
    const { box } = await realBox(ctx, { "slow.txt": `${"a".repeat(40)}b\n` });
    const stop = new AbortController();
    // A pattern that takes practically forever on that line.
    const searching = new BoxWorkspace(box.id).search(".", "^(a+)+$", undefined, stop.signal);
    let settled = false;
    searching.catch(() => {}).finally(() => (settled = true));
    while (!settled && !HELPER.test(await processes(box))) {}
    stop.abort();
    await expect(searching).rejects.toThrow("Cancelled");
    expect(await processes(box)).not.toMatch(HELPER);
  });

  // Release 12b plan, step 8: the helper's tree walk (design, "No host access to a running box's folder"), on Linux
  // paths and links made in the box. The mounted host folder's executable bits are Docker Desktop's to show, so this one
  // takes no side on them; the next test tells the bit.
  it("walks /work as /work paths, each link's target as written, an absolute link and a chain of links not followed", async (ctx) => {
    const { box } = await realBox(ctx, { "a.txt": "aa\n", "sub/b.txt": "b\n" });
    const links = "ln -s a.txt rel && ln -s rel chain && ln -s /work/sub abs && ln -s /etc etc && ln -s ../a.txt sub/up";
    expect((await box.exec(links, "/work")).code).toBe(0);
    expect(await new BoxWorkspace(box.id).tree()).toEqual([
      { path: "/work/a.txt", kind: "file", size: 3, exec: expect.any(Boolean) },
      { path: "/work/abs", kind: "link", target: "/work/sub" },
      { path: "/work/chain", kind: "link", target: "rel" },
      { path: "/work/etc", kind: "link", target: "/etc" },
      { path: "/work/rel", kind: "link", target: "a.txt" },
      { path: "/work/sub", kind: "folder" },
      { path: "/work/sub/b.txt", kind: "file", size: 2, exec: expect.any(Boolean) },
      { path: "/work/sub/up", kind: "link", target: "../a.txt" },
    ]);
  });

  // The folder used must hold the bit at all: the bits are set and read back first, in /work, and where the mounted
  // host folder does not keep them, in a folder of the container's own, not a mount.
  it("tells an executable file from a plain one", async (ctx) => {
    const { box } = await realBox(ctx, {});
    const setBits = (folder: string) =>
      box.exec(`mkdir -p ${folder} && cd ${folder} && printf run > run.sh && printf plain > plain.txt && chmod 755 run.sh && chmod 644 plain.txt && stat -c %a run.sh plain.txt`, "/");
    let folder = "/work";
    let read = await setBits(folder);
    if (read.stdout !== "755\n644\n") {
      folder = `/tmp/tree-${randomUUID()}`;
      read = await setBits(folder);
    }
    expect(read).toMatchObject({ code: 0, stdout: "755\n644\n" });
    ctx.annotate(`the bits were set and read back in ${folder}`);
    expect(await new BoxWorkspace(box.id, docker, folder).tree()).toEqual([
      { path: `${folder}/plain.txt`, kind: "file", size: 5, exec: false },
      { path: `${folder}/run.sh`, kind: "file", size: 3, exec: true },
    ]);
  });

  // Release 12b plan, step 9: a writer's copy taken through the box, of a tree whose links and executable bit were made
  // in the box, so only the box's helper reads them. The link kept is an absolute one to a folder, which this PC makes
  // again as a junction; a relative one needs a link Windows makes only with Developer Mode (design, "Taking the copy").
  it("copies /work through the box, and the changes on the untouched copy find no change", async (ctx) => {
    const tree = { ".gitignore": "*.log\n", "a.txt": "aa\n", "sub/deeper/c.txt": "c\n", "x.log": "log\n" };
    const { box, folder } = await realBox(ctx, tree);
    const inBox = "printf 'run\\n' > run.sh && chmod 755 run.sh && ln -s /work/sub inlink && ln -s /etc outlink && stat -c %a run.sh";
    expect(await box.exec(inBox, "/work")).toMatchObject({ code: 0, stdout: "755\n" });
    // Each call into the box, by what it asks (release 12b plan, step 25b): the batched take, the single-file raw
    // program, or the helper's job.
    const asked: string[] = [];
    const counting: DockerRun = (args, o) => {
      if (args[0] === "exec" && args[1] === "-i") {
        asked.push(args.includes(TAKE) ? "take" : o?.input ? (JSON.parse(o.input.toString("utf8")) as { request: { op: string } }).request.op : "raw");
      }
      return docker(args, o);
    };
    const ws = new BoxWorkspace(box.id, counting);
    // The box shows the file as executable.
    expect(await ws.look("/work/run.sh")).toMatchObject({ kind: "file", mode: 0o755 });
    const data = tempDir("tachi-boxws-data-");
    asked.length = 0;
    const got = await writerCopy(folder, { session: "s1", id: "t2", description: "a copy through the box" }, data, { box: ws });
    if ("refused" in got) throw new Error(got.refused);
    // One take of every file and one batched look, no file taken or looked at alone.
    expect(asked.filter((a) => a === "take")).toHaveLength(1);
    expect(asked.filter((a) => a === "lookMany")).toHaveLength(1);
    expect(asked.filter((a) => a === "copyOut")).toHaveLength(0);
    ctx.annotate(`the copy's calls into the box: ${asked.join(", ")}`);
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    const file = (text: string, exec = false) => ({ type: "file", sha256: sha(text), exec, size: Buffer.byteLength(text), mtimeMs: expect.any(Number) });
    expect(got.manifest.entries).toEqual({
      ".gitignore": file(tree[".gitignore"]),
      "a.txt": file(tree["a.txt"]),
      inlink: { type: "link", target: "/work/sub", inCopy: expect.any(String) },
      // The bit the look saw, on a host that has one; this PC has none.
      "run.sh": file("run\n", process.platform !== "win32"),
      sub: { type: "folder" },
      "sub/deeper": { type: "folder" },
      "sub/deeper/c.txt": file(tree["sub/deeper/c.txt"]),
      "x.log": file(tree["x.log"]),
    });
    expect(got.manifest.leftOut).toEqual([{ path: "outlink", why: "a link that leads outside the project" }]);
    for (const copy of [got.work, got.base]) {
      expect(await readFile(path.join(copy, "inlink", "deeper", "c.txt"), "utf8")).toBe("c\n");
      expect(await readFile(path.join(copy, "run.sh"), "utf8")).toBe("run\n");
    }
    ctx.annotate(`the box's folder ignores letter case: ${got.manifest.ignoresCase}`);
    expect(await changes(got.manifest, got.work)).toEqual({ changes: [], leftOut: [] });
  });

  // Release 12b plan, step 25b: the batched take on a real box.
  it("takes a file holding every byte value and a CRLF text file out in one batch, with the hashes the box gives for them", async (ctx) => {
    const { box, folder } = await realBox(ctx, {});
    const every = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const crlf = "one\r\ntwo\r\n\r\nend";
    await writeFile(path.join(folder, "every.bin"), every);
    await writeFile(path.join(folder, "crlf.txt"), crlf);
    const sums = await box.exec("sha256sum every.bin crlf.txt", "/work");
    expect(sums.code).toBe(0);
    const inBox = sums.stdout.trim().split("\n").map((line) => line.split(/\s+/)[0]);
    const store = tempDir("tachi-boxws-take-");
    const to = [path.join(store, "every.bin"), path.join(store, "crlf.txt")];
    const taken = await new BoxWorkspace(box.id).takeMany(["/work/every.bin", "/work/crlf.txt"], to);
    expect(taken.map((t) => (t.kind === "file" ? t.sha256 : t.kind))).toEqual(inBox);
    expect(await readFile(to[0]!)).toEqual(every);
    expect(await readFile(to[1]!, "utf8")).toBe(crlf);
  });

  // Release 12d plan, step 7: a batched swap's bytes in one call held open (putMany), through a real box.
  it("a merge's bytes in one stream: a file of every byte value and a CRLF file land byte for byte, with the hashes the box gives", async (ctx) => {
    const { box } = await realBox(ctx, {});
    const root = `/tmp/put-${randomUUID()}`;
    expect((await box.exec(`mkdir ${root} && cd ${root} && printf 'old' > every.bin && printf 'old' > crlf.txt`, "/")).code).toBe(0);
    const counted = counting();
    const ws = new BoxWorkspace(box.id, counted.run, root);
    const copies = copiesIn();
    const every = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const crlf = "one\r\ntwo\r\n\r\nend";
    const files = [];
    for (const [name, body] of [["every.bin", every], ["crlf.txt", crlf]] as const) {
      files.push({ abs: `${root}/${name}`, bytes: await copies.copy(body, 0o644), expect: await expectOf(ws, `${root}/${name}`) });
    }
    const told = new Map<number, ManyKnown[]>();
    expect(await ws.swapMany(files, { known: (k, what) => void told.set(k, [...(told.get(k) ?? []), what]) })).toEqual({ kind: "done" });
    expect(counted.batched()).toEqual({ startMany: 1, putMany: 1, checkMany: 1, finish: 1 });
    const sums = await box.exec(`sha256sum ${root}/every.bin ${root}/crlf.txt`, "/");
    expect(sums.code).toBe(0);
    const inBox = sums.stdout.trim().split("\n").map((line) => line.split(/\s+/)[0]);
    expect(inBox).toEqual([every, crlf].map((b) => createHash("sha256").update(b).digest("hex")));
    expect([0, 1].map((k) => told.get(k)!.at(-1))).toEqual(inBox.map((sha256) => ({ kind: "file", file: expect.stringMatching(/^\d+:\d+$/), sha256 })));
  });

  // The take's own program, by the process number its own group file holds: the file's existing pattern for "a helper
  // is running" (HELPER) matches any Node helper, and the kill command says it worked even when it killed nothing
  // (executor.ts, killLine), so the process itself is looked at.
  it("stops a real take part way: its own program in the box ends, its group file goes, and the host keeps none of its files", async (ctx) => {
    const { box } = await realBox(ctx, {});
    // A file long enough to be still going when the stop comes, made in a folder of the container's own, not a mount.
    const root = `/tmp/take-${randomUUID()}`;
    expect((await box.exec(`mkdir ${root} && head -c 16777216 /dev/zero > ${root}/big.bin`, "/")).code).toBe(0);
    let group = "";
    let landed!: () => void;
    const firstPiece = new Promise<void>((resolve) => (landed = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const store = tempDir("tachi-boxws-stop-");
    const to = path.join(store, "big.bin");
    const stop = new AbortController();
    // Should the test fail part way, the take is not left held.
    onTestFinished(() => {
      stop.abort();
      release();
    });
    // The take's own group file, named in the call it makes; its reader held once the first of the file's bytes have
    // been written on the host.
    const wrapped: DockerRun = (args, o = {}) => {
      if (!args.includes(TAKE)) return docker(args, o);
      group = /> (\/tmp\/tachikoma-[0-9a-f-]+);/.exec(args[5]!)![1]!;
      const read = o.read!;
      let first = true;
      return docker(args, {
        ...o,
        read: async (p) => {
          const said = await read(p);
          if (first && existsSync(to) && statSync(to).size > 0) {
            first = false;
            landed();
            await held;
          }
          return said;
        },
      });
    };
    const taking = new BoxWorkspace(box.id, wrapped, root).takeMany([`${root}/big.bin`], [to], stop.signal);
    let finished = false;
    taking.then(
      () => (finished = true),
      () => (finished = true),
    );
    await firstPiece;
    const pid = (await box.exec(`cat ${group}`, "/")).stdout.trim();
    expect(pid).toMatch(/^\d+$/);
    expect((await box.exec(`tr "\\0" " " < /proc/${pid}/cmdline`, "/")).stdout).toMatch(/^node -e /);
    expect(statSync(to).size).toBeGreaterThan(0);
    expect(finished).toBe(false);
    stop.abort();
    release();
    await expect(taking).rejects.toThrow(/^Cancelled$/);
    // Within the suite's waiting limit, before the box is removed, that process and that group file are gone.
    const limit = Date.now() + RETRY_LIMIT_MS;
    let left = "";
    for (;;) {
      left = (await box.exec(`[ -e /proc/${pid} ] && echo process; [ -e ${group} ] && echo group; true`, "/")).stdout;
      if (left === "" || Date.now() > limit) break;
      await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
    }
    expect(left).toBe("");
    expect(existsSync(to)).toBe(false);
  });

  // The fast-merge plan, step 3: a merge's check through the box asks the box's batched look once, given the merge's
  // stop. The look reads a large file in a folder of the container's own; the check is stopped while that call's own
  // program is seen running, and that program ends. Nothing a look can be given waits forever: it opens only what its
  // folder lists as a plain file (helper.ts, entryOf and opened), and a plain file's read never blocks. So the file is
  // sized to outlast the test's wait: measured on 2026-12-15 on the PC Tachikoma was built on, in a container of the
  // sandbox's image (Node 24.22.2) with a test box's 4 CPUs and 4 GiB, Node's SHA-256 read a 1 GiB sparse file in 1.24 s,
  // about 824 MiB/s (the step 3 build report, build-step-3.md). The size is that rate for the suite's waiting limit,
  // times 10, a margin chosen with no data behind it, for a faster machine and for the kill. The file is sparse, and is
  // first made at 1 MiB: the test stops unless the box's /tmp holds it with no space taken, before it is made large.
  it("stops a check whose one batched look is still reading a large file: that call's own program in the box ends", async (ctx) => {
    const { box } = await realBox(ctx, {});
    const root = `/tmp/check-${randomUUID()}`;
    const size = Math.ceil(824 * 2 ** 20 * (RETRY_LIMIT_MS / 1000) * 10);
    const taken = async () => (await box.exec(`du -k ${root}/big.bin | cut -f1`, "/")).stdout.trim();
    expect((await box.exec(`mkdir ${root} && truncate -s ${2 ** 20} ${root}/big.bin`, "/")).code).toBe(0);
    expect(await taken()).toBe("0");
    expect((await box.exec(`truncate -s ${size} ${root}/big.bin`, "/")).code).toBe(0);
    expect(await taken()).toBe("0");
    // A writer's copy made by hand, as merge.test.ts makes one: big.bin as the copy found it (empty), and changed.
    const folder = tempDir("tachi-boxws-check-");
    for (const sub of ["base", "work"]) mkdirSync(path.join(folder, sub));
    writeFileSync(path.join(folder, "base", "big.bin"), "");
    writeFileSync(path.join(folder, "work", "big.bin"), "changed\n");
    const empty = createHash("sha256").update("").digest("hex");
    const manifest: Manifest = { session: "s1", pid: process.pid, root, at: new Date().toISOString(), entries: { "big.bin": { type: "file", sha256: empty, exec: false, size: 0, mtimeMs: 0 } }, leftOut: [] };
    // The batched look's own group file, named in the call it makes.
    let group = "";
    const wrapped: DockerRun = (args, o = {}) => {
      if (args.at(-1) === LOADER && (JSON.parse(o.input!.toString("utf8")) as { request: { op: string } }).request.op === "lookMany") group = /> (\/tmp\/tachikoma-[0-9a-f-]+);/.exec(args[5]!)![1]!;
      return docker(args, o);
    };
    const stop = new AbortController();
    // Should the test fail part way, the check is not left running.
    onTestFinished(() => stop.abort());
    const checking = checkMerge({ folder, manifest }, { box: new BoxWorkspace(box.id, wrapped, root) }, { protectedOf: () => undefined, signal: stop.signal });
    let finished = false;
    checking.then(
      () => (finished = true),
      () => (finished = true),
    );
    // That call's program, seen running within the suite's waiting limit: its group file names it, and it is a node.
    let pid = "";
    const seen = Date.now() + RETRY_LIMIT_MS;
    while (!finished && Date.now() <= seen) {
      if (group) pid = (await box.exec(`cat ${group} 2>/dev/null; true`, "/")).stdout.trim();
      if (pid) break;
      await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
    }
    expect(pid).toMatch(/^\d+$/);
    expect((await box.exec(`tr "\\0" " " < /proc/${pid}/cmdline`, "/")).stdout).toMatch(/^node -e /);
    expect(finished).toBe(false);
    stop.abort();
    await expect(checking).rejects.toThrow(/^Cancelled$/);
    // Within the suite's waiting limit, before the box is removed, that process and that group file are gone.
    const limit = Date.now() + RETRY_LIMIT_MS;
    let left = "";
    for (;;) {
      left = (await box.exec(`[ -e /proc/${pid} ] && echo process; [ -e ${group} ] && echo group; true`, "/")).stdout;
      if (left === "" || Date.now() > limit) break;
      await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
    }
    expect(left).toBe("");
  });

  // The fast-merge plan, step 4: a batched swap's finish, a conversation in one call, stopped by its caller failing at
  // the second file's point, just before that file's "go": the first file moved, the second and third not, and the
  // finish's own program, by the process number its own group file holds, gone from the box, as the take's above.
  it("stops a real batched swap's finish at the caller's failure: the files before it moved, its own program in the box ended", async (ctx) => {
    const { box } = await realBox(ctx, {});
    const root = `/tmp/swap-${randomUUID()}`;
    expect((await box.exec(`mkdir ${root} && cd ${root} && printf 'old a' > a.txt && printf 'old b' > b.txt && printf 'old c' > c.txt`, "/")).code).toBe(0);
    let group = "";
    const wrapped: DockerRun = (args, o = {}) => {
      if (o.feed) group = /> (\/tmp\/tachikoma-[0-9a-f-]+);/.exec(args[5]!)![1]!;
      return docker(args, o);
    };
    const ws = new BoxWorkspace(box.id, wrapped, root);
    const copies = copiesIn();
    const files = [];
    for (const n of ["a", "b", "c"]) files.push({ abs: `${root}/${n}.txt`, bytes: await copies.copy(`new ${n}`, 0o644), expect: await expectOf(ws, `${root}/${n}.txt`) });
    const thrown = new Error("the log could not be written");
    let pid = "";
    const read = async (k: number) => {
      if (k !== 1) return;
      pid = (await box.exec(`cat ${group}`, "/")).stdout.trim();
      throw thrown;
    };
    await expect(ws.swapMany(files, { read })).rejects.toBe(thrown);
    expect(pid).toMatch(/^\d+$/);
    expect((await box.exec(`cat ${root}/a.txt; echo; cat ${root}/b.txt; echo; cat ${root}/c.txt`, "/")).stdout).toBe("new a\nold b\nold c");
    // Within the suite's waiting limit, that process and that group file are gone.
    const limit = Date.now() + RETRY_LIMIT_MS;
    let left = "";
    for (;;) {
      left = (await box.exec(`[ -e /proc/${pid} ] && echo process; [ -e ${group} ] && echo group; true`, "/")).stdout;
      if (left === "" || Date.now() > limit) break;
      await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
    }
    expect(left).toBe("");
  });

  // Release 12b plan, step 13: the swap given the executable bit to set and the one to expect, for a merge through a
  // box, in a folder shown to hold the bit. The swap's calls go through a runner that sets, in the box, a umask that
  // clears the owner's execute bit (a write through it shows that umask in force), so the bit is seen set outright.
  it("sets the executable bit a swap is passed, under a umask that clears it, and keeps a replaced file's mode given none", async (ctx) => {
    const { box } = await realBox(ctx, {});
    const folder = await bitFolder(ctx, box);
    const umasked: DockerRun = (args, o) =>
      docker(args[0] === "exec" && args[1] === "-i" ? args.map((a, i) => (args[i - 1] === "-c" ? `umask 0177; ${a}` : a)) : args, o);
    const ws = new BoxWorkspace(box.id, umasked, folder);
    const modeOf = async (name: string) => (await box.exec(`stat -c %a ${name}`, folder)).stdout.trim();
    await ws.writeText(`${folder}/probe.txt`, "x");
    expect(await modeOf("probe.txt")).toBe("600");
    const copies = copiesIn();
    const run = `${folder}/run.sh`;
    // An added file, given the bit: executable, its copy's mode not.
    expect(await ws.swapIn(run, { ...(await copies.copy("echo hi\n", 0o644)), exec: true }, {})).toEqual({ kind: "done" });
    expect(await modeOf("run.sh")).toBe("755");
    // A replaced file whose only change is the bit, either way: the bit passed wins over the replaced file's mode.
    for (const [exec, mode] of [[false, "644"], [true, "755"]] as const) {
      expect(await ws.swapIn(run, { ...(await copies.copy("echo hi\n", 0o600)), exec }, await expectOf(ws, run))).toEqual({ kind: "done" });
      expect([await modeOf("run.sh"), await ws.readText(run)]).toEqual([mode, "echo hi\n"]);
    }
    // No bit passed: the replaced file keeps its mode, not the copy's.
    expect(await ws.swapIn(run, await copies.copy("echo new\n", 0o600), await expectOf(ws, run))).toEqual({ kind: "done" });
    expect([await modeOf("run.sh"), await ws.readText(run)]).toEqual(["755", "echo new\n"]);
  });

  it("refuses a target whose executable bit alone changed since the check, and a new file replaced between the finish's two requests", async (ctx) => {
    const { box } = await realBox(ctx, {});
    const folder = await bitFolder(ctx, box);
    const ws = new BoxWorkspace(box.id, docker, folder);
    const sh = async (command: string) => expect(await box.exec(command, folder)).toMatchObject({ code: 0 });
    const modeOf = async (name: string) => (await box.exec(`stat -c %a ${name}`, folder)).stdout.trim();
    await sh("printf 'echo hi\\n' > a.sh && printf 'echo hi\\n' > b.sh && chmod 644 a.sh b.sh");
    const copies = copiesIn();
    // Changed before the swap: its start refuses it.
    const a = `${folder}/a.sh`;
    const was = await expectOf(ws, a);
    await sh("chmod 755 a.sh");
    expect(await ws.swapIn(a, await copies.copy("echo bye\n", 0o644), was)).toEqual({ kind: "skipped", why: "changed" });
    // Changed between the finish's two requests: the second refuses it.
    const b = `${folder}/b.sh`;
    const read = async () => sh("chmod 755 b.sh");
    expect(await ws.swapIn(b, await copies.copy("echo bye\n", 0o644), await expectOf(ws, b), { read })).toEqual({ kind: "skipped", why: "changed" });
    expect([await modeOf("a.sh"), await ws.readText(a), await modeOf("b.sh"), await ws.readText(b)]).toEqual(["755", "echo hi\n", "755", "echo hi\n"]);
    // The new file replaced by another with the very same bytes between the finish's two requests: not moved in.
    let staged = "";
    const named = async (name: string | undefined) => void (staged = name!);
    const swap = async () => sh(`cp ${staged} ${staged}.x && mv -f ${staged}.x ${staged}`);
    expect(await ws.swapIn(b, await copies.copy("echo bye\n", 0o644), await expectOf(ws, b), { named, read: swap })).toEqual({ kind: "skipped", why: "staged" });
    expect(await ws.readText(b)).toBe("echo hi\n");
  });

  // Release 12b plan, step 22: Restore code through the box's swap after a merge whose record holds the executable bit it
  // wrote (writer.ts, recorded), in a folder shown to hold the bit: a merged change to the bit alone is put back, and a
  // merged file whose bit is changed after the question is refused, keeping the bit then set.
  it("puts a merged file's old executable bit back through the box's swap, and refuses one whose bit changed after the question", async (ctx) => {
    const { box } = await realBox(ctx, {});
    const folder = await bitFolder(ctx, box);
    const ws = new BoxWorkspace(box.id, docker, folder);
    const sh = async (command: string) => expect(await box.exec(command, folder)).toMatchObject({ code: 0 });
    const modeOf = async (name: string) => (await box.exec(`stat -c %a ${name}`, folder)).stdout.trim();
    const sessions = tempDir("tachi-boxws-session-");
    const store = new Checkpoints(ws, "live");
    // A merge's record under prompt 1, as the merge makes it: announced, written in the box with `mode`, its after recorded.
    const merged = async (name: string, body: string, mode: "644" | "755") => {
      const a = await store.before(sessions, 1, `${folder}/${name}`);
      await ws.writeText(`${folder}/${name}`, body);
      await sh(`chmod ${mode} ${name}`);
      store.ended(sessions, a.change, createHash("sha256").update(body).digest("hex"), mode === "755");
    };
    await ws.writeText(`${folder}/a.sh`, "echo hi\n");
    await ws.writeText(`${folder}/b.sh`, "echo hi\n");
    await sh("chmod 644 a.sh b.sh");
    await merged("a.sh", "echo hi\n", "755");
    await merged("b.sh", "echo bye\n", "755");
    const asked: string[][] = [];
    const got = await restoreCode({
      store,
      workspace: ws,
      folder: sessions,
      read: { accepted: [{ n: 1, words: "prompt 1", copies: "live", at: 1 }], incomplete: [] },
      n: 1,
      ask: async (names) => (asked.push(names), true),
      hooks: { begun: () => sh("chmod 644 b.sh") },
    });
    expect(asked).toEqual([]);
    expect(got).toMatchObject({ kind: "done", put: 1, notPut: [{ path: `${folder}/b.sh`, reason: REWIND_WORDS.reasons.changedWhileAsked }] });
    expect([await modeOf("a.sh"), await ws.readText(`${folder}/a.sh`), await modeOf("b.sh"), await ws.readText(`${folder}/b.sh`)]).toEqual(["644", "echo hi\n", "644", "echo bye\n"]);
  });

  // Release 12b plan, step 16: a writer's merge written through a real box, each copy taken through it (step 9), and one
  // merge undone after a failure part way.
  it("writes a merge through the box, and undoes one that fails part way", async (ctx) => {
    const { box, folder } = await realBox(ctx, { "a.txt": "a\n", "gone.txt": "bye\n", "z.txt": "z\n" });
    const counted = counting();
    const ws = new BoxWorkspace(box.id, counted.run);
    const merger = mergeThrough(ws, folder);
    const first = await merger.copy("t2");
    writeFileSync(path.join(first.work, "a.txt"), "a, changed\n");
    mkdirSync(path.join(first.work, "new"));
    writeFileSync(path.join(first.work, "new", "c.txt"), "c\n");
    unlinkSync(path.join(first.work, "gone.txt"));
    counted.jobs.length = 0;
    expect(await merger.merge(first, backupsPlace({ kind: "session", data: merger.data }, "s1", "t2"))).toMatchObject({ kind: "done" });
    // The fast-merge plan, step 5: the write went the batched way, its bytes in one call (release 12d plan, step 7).
    expect(counted.batched()).toEqual({ startMany: 1, putMany: 1, checkMany: 1, finish: 1 });
    expect([await ws.readText("/work/a.txt"), await ws.readText("/work/new/c.txt"), (await ws.look("/work/gone.txt")).kind]).toEqual(["a, changed\n", "c\n", "absent"]);
    // The added file has the writer's copy's own bits, as this machine reads them, with no executable bit (answers.md,
    // answer 32); /work holds the bits on this PC (the step 13 tests above).
    const own = (statSync(path.join(first.work, "new", "c.txt")).mode & 0o777 & ~0o111).toString(8);
    expect((await box.exec("stat -c %a /work/new/c.txt", "/work")).stdout.trim()).toBe(own);
    ctx.annotate(`the added file's bits in the box: ${own}`);
    const second = await merger.copy("t3");
    writeFileSync(path.join(second.work, "a.txt"), "a, again\n");
    mkdirSync(path.join(second.work, "more"));
    writeFileSync(path.join(second.work, "more", "d.txt"), "d\n");
    writeFileSync(path.join(second.work, "z.txt"), "z, changed\n");
    // At z.txt's "read" the files before it have moved and it has not: shown through the box before the failure.
    let prefix: unknown;
    const fail = async (at: StagedStep, rel: string) => {
      if (at !== "read" || rel !== "z.txt") return;
      prefix = [await ws.readText("/work/a.txt"), await ws.readText("/work/more/d.txt"), await ws.readText("/work/z.txt")];
      throw new Error("the disk is full");
    };
    expect(await merger.merge(second, backupsPlace({ kind: "session", data: merger.data }, "s1", "t3"), fail)).toMatchObject({ kind: "undone", changed: [] });
    expect(prefix).toEqual(["a, again\n", "d\n", "z\n"]);
    expect([await ws.readText("/work/a.txt"), (await ws.look("/work/more")).kind, await ws.readText("/work/z.txt")]).toEqual(["a, changed\n", "absent", "z\n"]);
    expect((await box.exec("ls -A /work", "/work")).stdout.split("\n").filter(Boolean).sort()).toEqual(["a.txt", "new", "z.txt"]);
  });

  // The plan's A4, live mode's case: the host writes a merge's backups into the project's real .tachikoma, over which the
  // box has an empty tmpfs, as live mode mounts it (mounts.ts). The box cannot see them there, nor rename, remove or
  // replace the folder, and they outlast the box. Another spelling of the folder reaches it on a folder that ignores
  // letter case, which live mode refuses (answers.md, answer 31).
  it("keeps a merge's backups in the real .tachikoma out of the box's sight and reach, as live mode mounts it", async (ctx) => {
    const { box, folder } = await realBox(ctx, { "a.txt": "a\n" }, [{ box: "/work/.tachikoma", hidden: true }]);
    const counted = counting();
    const ws = new BoxWorkspace(box.id, counted.run);
    const merger = mergeThrough(ws, folder);
    const copy = await merger.copy("t2");
    writeFileSync(path.join(copy.work, "a.txt"), "a, changed\n");
    expect(await merger.merge(copy, backupsPlace({ kind: "project", project: folder }, "s1", "t2"))).toMatchObject({ kind: "done" });
    expect(counted.batched()).toEqual({ startMany: 1, putMany: 1, checkMany: 1, finish: 1 });
    const backup = path.join(folder, ".tachikoma", "backups", "s1", "t2", "1", "a.txt");
    expect(readFileSync(backup, "utf8")).toBe("a\n");
    const sh = (command: string) => box.exec(command, "/work");
    expect(await sh("ls -A /work/.tachikoma")).toMatchObject({ code: 0, stdout: "" });
    expect((await sh("mv /work/.tachikoma /work/moved")).code).not.toBe(0);
    expect((await sh("rmdir /work/.tachikoma")).code).not.toBe(0);
    expect((await sh("mkdir /work/other && mv -T /work/other /work/.tachikoma")).code).not.toBe(0);
    // The control (step 16's review): the same rename, replace and removal of an ordinary folder in /work go through, so
    // the refusals above are the tmpfs's. Each folder made here is removed by its name.
    expect(await sh("rmdir /work/other && mkdir /work/free && mv /work/free /work/free2 && mkdir /work/free3 && mv -T /work/free3 /work/free2 && rmdir /work/free2")).toMatchObject({ code: 0 });
    expect(await sh("ls -A /work")).toMatchObject({ code: 0, stdout: ".tachikoma\na.txt\n" });
    if (ignoresCase(folder)) {
      expect(liveMounts(folder, undefined, { submodules: false })).toEqual({ refused: CASE_REFUSED });
      ctx.annotate("this folder ignores letter case, so live mode refuses it; another spelling of .tachikoma was not tried here");
    } else expect((await sh("test -e /work/.TACHIKOMA")).code).not.toBe(0);
    await box.stop();
    expect(readFileSync(backup, "utf8")).toBe("a\n");
  });

  it("refuses a merge whose .tachikoma/backups is a link into the folder the box can see, writing nothing (skipped where links cannot be made)", async (ctx) => {
    const { box, folder } = await realBox(ctx, { "a.txt": "a\n" }, [{ box: "/work/.tachikoma", hidden: true }]);
    const ws = new BoxWorkspace(box.id);
    const visible = path.join(folder, "visible");
    mkdirSync(visible);
    // A junction needs no special rights on Windows; elsewhere it is an ordinary symlink.
    try {
      symlinkSync(visible, path.join(folder, ".tachikoma", "backups"), "junction");
    } catch (err) {
      ctx.skip(`this PC cannot make a link: ${(err as Error).message}`);
    }
    expect(await box.exec("ls -A /work/visible", "/work")).toMatchObject({ code: 0 });
    const merger = mergeThrough(ws, folder);
    const copy = await merger.copy("t2");
    writeFileSync(path.join(copy.work, "a.txt"), "a, changed\n");
    expect(await merger.merge(copy, backupsPlace({ kind: "project", project: folder }, "s1", "t2"))).toMatchObject({ kind: "refused", why: expect.stringContaining("is a link") });
    expect([readdirSync(visible), await ws.readText("/work/a.txt")]).toEqual([[], "a\n"]);
    expect(readdirSync(copy.folder).filter((name) => name.startsWith("merge-"))).toEqual([]);
  });

  // Release 12b plan, step 17, part 1: what the box writes and logs up to a crash just after a file's move, with the
  // executable bit, in a folder shown to hold it, under a umask in the box that clears the owner's execute bit (as step
  // 13's test runs its swap). The host cannot open such a folder of the container's own, so nothing here recovers it;
  // part 2, below, recovers a folder both can open.
  it("logs, and writes with its bit, an added executable file and a replaced file whose only change is the bit, up to a crash after the move", async (ctx) => {
    const { box } = await realBox(ctx, {});
    const folder = await bitFolder(ctx, box);
    const umasked: DockerRun = (args, o) =>
      docker(args[0] === "exec" && args[1] === "-i" ? args.map((a, i) => (args[i - 1] === "-c" ? `umask 0177; ${a}` : a)) : args, o);
    const ws = new BoxWorkspace(box.id, umasked, folder);
    const modeOf = async (name: string) => (await box.exec(`stat -c %a ${name}`, folder)).stdout.trim();
    expect(await box.exec("printf 'echo hi\\n' > tool.sh && chmod 644 tool.sh", folder)).toMatchObject({ code: 0 });
    const copies = copiesIn();
    for (const [name, expected] of [["new.sh", { kind: "none" as const }], ["tool.sh", fromLook(await ws.look(`${folder}/tool.sh`))]] as const) {
      const { from, sha256 } = await copies.copy("echo hi\n", 0o644);
      const writer = tempDir("tachi-boxws-writer-");
      const manifest: Manifest = { session: "s1", pid: process.pid, root: folder, at: new Date().toISOString(), entries: {}, leftOut: [], ignoresCase: false };
      const plan: MergePlan = { write: [{ path: name, how: expected.kind === "none" ? "added" : "changed", expected, source: { file: from, sha256, exec: true } }], leftOut: [], conflicts: [], stamp: "" };
      const backups = { root: tempDir("tachi-boxws-data-"), rel: "copies/s1/backups/t2" };
      await crashAfterMove(writeMerge({ folder: writer, manifest }, { box: ws }, folder, plan, { backups, step: (at, rel) => (at === "moved" && rel === name ? cut() : undefined) }), path.join(writer, "merge-1.jsonl"));
      const log = await readLog(path.join(writer, "merge-1.jsonl"));
      expect(log.files).toEqual([{ path: name, before: expected, stage: "staged", staged: expect.any(String), answer: "made", sha256, after: { kind: "file", sha256, exec: true } }]);
      expect((Number.parseInt(await modeOf(name), 8) & 0o100) !== 0).toBe(true);
      expect(await ws.readText(`${folder}/${name}`)).toBe("echo hi\n");
    }
  });

  // Release 12b plan, step 17, part 2: a merge through the box into the fixture's mounted folder, cut just after a
  // file's move, the box then removed, and recovery run by the host on the same folder, for an added file and a
  // replaced file. Where the folder holds the executable bit on both sides, the two cases carry the bit, the merge's
  // swaps run under a umask that clears it; where it does not (Windows), they run without it, and the rows the box wrote
  // with a bit are recovered all the same (step 11).
  // The fast-merge plan, step 5: three files, cut after the second one's move, the first two shown merged and the third
  // not through the box before recovery.
  it("recovers on the host a merge through the box cut after a file's move, once the box is gone", async (ctx) => {
    for (const kind of ["added", "replaced"] as const) {
      const { box, folder } = await realBox(ctx, { "a.txt": "a\n", "tool.sh": "echo hi\n", "z.txt": "z\n" });
      const bit = await bitOnBothSides(box, folder);
      if (!bit) ctx.annotate(`${kind}: this folder does not hold the executable bit on both sides, so the bit was not covered here`);
      const data = tempDir("tachi-boxws-data-");
      const got = await writerCopy(folder, { session: "s1", id: "t2", description: "a merge cut short" }, data, { box: new BoxWorkspace(box.id) });
      if ("refused" in got) throw new Error(got.refused);
      const name = kind === "added" ? "new.sh" : "tool.sh";
      const file = path.join(got.work, name);
      if (kind === "added" || !bit) writeFileSync(file, kind === "added" ? "echo new\n" : "echo bye\n");
      if (bit) chmodSync(file, 0o755);
      writeFileSync(path.join(got.work, "a.txt"), "a, changed\n");
      writeFileSync(path.join(got.work, "z.txt"), "z, changed\n");
      const umasked: DockerRun = (args, o) =>
        docker(args[0] === "exec" && args[1] === "-i" ? args.map((a, i) => (args[i - 1] === "-c" ? `umask 0177; ${a}` : a)) : args, o);
      const ws = new BoxWorkspace(box.id, bit ? umasked : docker);
      const plan = await checkMerge(got, { box: ws }, { protectedOf: () => undefined });
      expect(plan.write.map((f) => [f.path, f.how])).toEqual([
        ["a.txt", "changed"],
        [name, kind === "added" ? "added" : "changed"],
        ["z.txt", "changed"],
      ]);
      const backups = backupsPlace({ kind: "session", data }, "s1", "t2");
      await crashAfterMove(writeMerge(got, { box: ws }, folder, plan, { backups, step: (at, rel) => (at === "moved" && rel === name ? cut() : undefined) }), path.join(got.folder, "merge-1.jsonl"));
      expect(fromLook(await ws.look(`/work/${name}`))).toMatchObject({ kind: "file", ...(bit && { exec: true }) });
      expect([await ws.readText("/work/a.txt"), await ws.readText(`/work/${name}`), await ws.readText("/work/z.txt")]).toEqual([
        "a, changed\n",
        kind === "added" ? "echo new\n" : bit ? "echo hi\n" : "echo bye\n",
        "z\n",
      ]);
      // While the box runs over the folder, Docker lists it by its folder label and nothing is touched.
      expect(await recoverMerge(got.folder, { data })).toEqual({ kind: "later", target: folder });
      expect(await box.stop()).toBe(true);
      expect(await recoverMerge(got.folder, { data })).toEqual({ kind: "undone", target: folder, changed: [] });
      expect(existsSync(path.join(folder, "new.sh"))).toBe(false);
      // As the test wrote it, with no executable bit.
      expect([readFileSync(path.join(folder, "tool.sh"), "utf8"), (statSync(path.join(folder, "tool.sh")).mode & 0o100) !== 0]).toEqual(["echo hi\n", false]);
      expect([readFileSync(path.join(folder, "a.txt"), "utf8"), readFileSync(path.join(folder, "z.txt"), "utf8")]).toEqual(["a\n", "z\n"]);
      // The third file's temporary file removed too.
      expect(readdirSync(folder).sort()).toEqual(["a.txt", "tool.sh", "z.txt"]);
    }
  });
});

// A test's hook's answer that never settles, so the merge it is given to stops there for good, as a crash stops it.
let reached: (() => void) | undefined;
const cut = () => {
  reached?.();
  return new Promise<void>(() => {});
};
// Waits until the merge reaches its cut; a merge that ends first fails the test with what it gave back. Then its log,
// `log`, which the cut-off write holds open (the fast-merge plan, step 10b), is closed, as the system closes it when the
// process ends; left to the garbage collector, Node warns that it closed it.
async function crashAfterMove(merging: Promise<unknown>, log: string): Promise<void> {
  kept.list = [];
  const there = new Promise<void>((resolve) => (reached = resolve));
  const ended = merging.then((got) => {
    throw new Error(`the merge ended before its cut: ${JSON.stringify(got)}`);
  });
  await Promise.race([there, ended]);
  const held = kept.list.filter(({ file, h }) => file === log && h.fd !== -1);
  kept.list = undefined;
  expect(held.length).toBe(1);
  for (const { h } of held) await h.close();
}

// Whether the mounted folder holds the executable bit both ways: set in the box and read on the host, and set on the
// host and read in the box. The two probe files are removed by their names.
async function bitOnBothSides(box: DockerExecutor, folder: string): Promise<boolean> {
  const set = await box.exec("printf x > bit-in-box.probe && chmod 755 bit-in-box.probe", "/work");
  const hostSees = set.code === 0 && (statSync(path.join(folder, "bit-in-box.probe")).mode & 0o100) !== 0;
  writeFileSync(path.join(folder, "bit-on-host.probe"), "x");
  chmodSync(path.join(folder, "bit-on-host.probe"), 0o755);
  const boxSees = (await box.exec("stat -c %a bit-on-host.probe", "/work")).stdout.trim() === "755";
  unlinkSync(path.join(folder, "bit-in-box.probe"));
  unlinkSync(path.join(folder, "bit-on-host.probe"));
  return hostSees && boxSees;
}

// The fast-merge plan, step 5: docker, each helper job and the finish noted by name, so a test shows a merge went the
// batched way: how many start many, bytes (release 12d plan, step 7), check many and finish calls it made. A framed
// call (TALK) is named by the job in its header, its first piece, read before the call runs and then given on first.
function counting() {
  const jobs: string[] = [];
  const run: DockerRun = async (args, o = {}) => {
    if (args[0] === "exec" && args[1] === "-i") {
      const program = args[args.indexOf("_") + 1];
      if (program === TALK && o.feed) {
        const pieces = o.feed[Symbol.asyncIterator]();
        const first = await pieces.next();
        const header = first.done ? undefined : first.value;
        const op = header ? (JSON.parse(header.subarray(4).toString("utf8")) as { request: { op: string } }).request.op : "";
        jobs.push(op === "finishMany" ? "finish" : op);
        let given = !header;
        const rest: AsyncIterator<Buffer, undefined> = {
          next: async () => {
            if (given) return pieces.next();
            given = true;
            return { value: header!, done: false };
          },
          return: async () => {
            await pieces.return?.();
            return { value: undefined, done: true };
          },
        };
        return docker(args, { ...o, feed: { [Symbol.asyncIterator]: () => rest } });
      }
      if (program === LOADER && o.input) jobs.push((JSON.parse(o.input.toString("utf8")) as { request: { op: string } }).request.op);
    }
    return docker(args, o);
  };
  const count = (job: string) => jobs.filter((j) => j === job).length;
  return { run, jobs, batched: () => ({ startMany: count("startMany"), putMany: count("putMany"), checkMany: count("checkMany"), finish: count("finish") }) };
}

// Release 12b plan, step 16: writers' copies of the folder a real box runs over, taken through it into a data folder of
// the test's own, and a copy's merge checked and written back through it.
function mergeThrough(ws: BoxWorkspace, folder: string) {
  const data = tempDir("tachi-boxws-data-");
  return {
    data,
    copy: async (id: string) => {
      const got = await writerCopy(folder, { session: "s1", id, description: "a merge through the box" }, data, { box: ws });
      if ("refused" in got) throw new Error(got.refused);
      return got;
    },
    merge: async (copy: { folder: string; manifest: Parameters<typeof checkMerge>[0]["manifest"] }, backups: { root: string; rel: string }, step?: (at: StagedStep, rel: string) => void | Promise<void>) => {
      const plan = await checkMerge(copy, { box: ws }, { protectedOf: () => undefined });
      expect(plan.conflicts).toEqual([]);
      return writeMerge(copy, { box: ws }, folder, plan, { backups, ...(step && { step }) });
    },
  };
}

// A folder in the box shown to hold the executable bit, as "tells an executable file from a plain one" finds one: /work
// where the mounted host folder keeps the bits, else a folder of the container's own (release 12b plan, step 13).
async function bitFolder(ctx: TestContext, box: DockerExecutor): Promise<string> {
  const setBits = (folder: string) =>
    box.exec(`mkdir -p ${folder} && cd ${folder} && printf x > bits.probe && chmod 755 bits.probe && stat -c %a bits.probe && chmod 644 bits.probe && stat -c %a bits.probe && rm bits.probe`, "/");
  let folder = "/work";
  let read = await setBits(folder);
  if (read.stdout !== "755\n644\n") {
    folder = `/tmp/bits-${randomUUID()}`;
    read = await setBits(folder);
  }
  expect(read).toMatchObject({ code: 0, stdout: "755\n644\n" });
  ctx.annotate(`the bits were set and read back in ${folder}`);
  return folder;
}

// Host files to swap in, each a new file in a test folder, with what a swap is told of it.
function copiesIn() {
  const store = tempDir("tachi-boxws-store-");
  let n = 0;
  return {
    copy: async (text: string | Buffer, mode: number) => {
      const from = path.join(store, `copy-${++n}`);
      await writeFile(from, text);
      return { from, sha256: createHash("sha256").update(text).digest("hex"), mode };
    },
  };
}

// What a swap is told to expect of the file at `abs`, as a look through `ws` finds it, with its executable bit.
async function expectOf(ws: BoxWorkspace, abs: string) {
  const seen = await ws.look(abs);
  if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
  return { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256, exec: (seen.mode & 0o100) !== 0 } };
}

// Release 12b plan, step 26 (answer 90): a writer's own box, started as a launch starts one (startWriterBox), over a
// writer's copy's work/ on the host. A path as the Windows host names it and the same file's /work path map to each
// other both ways (pathsFor's "writer" form): a file the host wrote into work/ before the box started is read in the box
// at the /work path the host path maps to; a file the box writes at a /work path is read on the host at the path under
// work/ that maps to it, only once the box is stopped and known gone, as nothing on the host opens a path in a folder a
// box runs over. And a path outside /work in the box is refused with W64 before the box is asked.
describe("a writer's box in real Docker", { timeout: 0 }, () => {
  it.runIf(process.platform === "win32")("maps a host path in the writer's copy and its /work path both ways, and refuses a path outside /work with W64", async (ctx) => {
    const state = await dockerState();
    if (state !== "ready") ctx.skip(`Docker is ${state}`);
    const work = path.join(tempDir("tachi-boxws-writer-"), "work");
    await mkdir(work, { recursive: true });
    const hostFile = path.join(work, "sub", "from-host.txt");
    await mkdir(path.dirname(hostFile), { recursive: true });
    await writeFile(hostFile, "written on the host\n");
    const info = await imageFor(work);
    if (!info.built) ctx.skip(`the sandbox's image (${info.tag}) is not built`);
    const room = await dockerRoom();
    const got = boxLimits(undefined, room);
    if (!("limits" in got)) return ctx.skip(got.problem);
    const { limits } = got;
    const session = `test-${randomUUID()}`;
    const wb = await cleanUp(session).launch(
      async (run) => {
        const started = await startWriterBox(
          { image: info.tag, limits, room, user: boxUser(room), env: sessionSettings({ "safe.directory": "/work" }), network: "off", labels: TEST_LABEL },
          { work },
          "t9",
          session,
          run,
        );
        if ("refused" in started) throw new Error(started.refused);
        return started;
      },
      (started) => started.stop(),
    );
    const paths = pathsFor(work, { mode: "writer" });
    const inBox = paths.fromHost(hostFile);
    expect(inBox).toBe("/work/sub/from-host.txt");
    expect(await wb.workspace.readText(inBox!)).toBe("written on the host\n");
    await wb.workspace.writeText("/work/sub/from-box.txt", "written in the box\n");
    const hostPlace = path.join(work, "sub", "from-box.txt");
    expect(paths.fromHost(hostPlace)).toBe("/work/sub/from-box.txt");
    // W64 for a path outside /work, through read_file and the writer's copy gate, asking nobody.
    const gate = new PermissionGate("ask", async () => {
      throw new Error("nobody is asked");
    }, undefined, { root: "/work" });
    const owner = { name: "t9 (test)", signal: new AbortController().signal, stop: () => {}, id: "t9" };
    const ctxOf = { root: "/work", executor: wb.executor, workspace: wb.workspace, gate: gate.for(owner, { calls: () => [], bus: new Bus() }, true) };
    await expect(readFileTool.run({ path: "/etc/hostname" }, ctxOf)).rejects.toThrow(outsideCopy("/etc/hostname"));
    // Step 26's review (answer 91, fix 1): a Windows path outside the copy, as a hook's rewrite into the user's project
    // gives one, is refused with W64 for a read and a write, never taken as a name in /work; one inside the copy, by
    // its Windows path, reaches the copy's own file.
    const elsewhere = path.join(path.dirname(work), "project", "a.txt");
    await expect(readFileTool.run({ path: elsewhere }, ctxOf)).rejects.toThrow(outsideCopy(elsewhere));
    await expect(writeFileTool.run({ path: elsewhere, content: "x" }, ctxOf)).rejects.toThrow(outsideCopy(elsewhere));
    expect(await readFileTool.run({ path: hostFile }, ctxOf)).toContain("written on the host");
    // The host reads the box's file only once the box is known gone.
    await expect(wb.stop()).resolves.toBe(true);
    expect(await readFile(hostPlace, "utf8")).toBe("written in the box\n");
    // Nothing named after the Windows path was made in the copy: only its folder and the box's own repository.
    expect(readdirSync(work).sort()).toEqual([".git", "sub"]);
  });
});
