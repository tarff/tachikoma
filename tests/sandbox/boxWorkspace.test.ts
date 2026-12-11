import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, type TestContext } from "vitest";
import { LocalWorkspace } from "../../src/exec/local.js";
import { BoxWorkspace } from "../../src/sandbox/boxWorkspace.js";
import { changes } from "../../src/sandbox/changes.js";
import { docker, type DockerRun, dockerState } from "../../src/sandbox/docker.js";
import { boxLimits, boxUser, DockerExecutor, dockerRoom } from "../../src/sandbox/executor.js";
import { imageFor } from "../../src/sandbox/image.js";
import { writerCopy } from "../../src/sandbox/writerCopy.js";
import { tempDir, TREE } from "../helpers.js";
import { cleanUp } from "./cleanUp.js";

const TEST_LABEL = { "tachikoma.test": "1" }; // the plan's rule for every container a test starts

// A box from the sandbox's own image (choice 73: never pulled, network off, labelled, removed), on a test folder holding
// `tree`, or a skip with the reason on any Docker the box cannot use. At the end the links made in the box are removed
// there, as the host may not read them as links, then the box, then the folder.
async function realBox(ctx: TestContext, tree: Record<string, string>): Promise<{ box: DockerExecutor; folder: string }> {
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
  const opts = { image: info.tag, folder, limits: got.limits, user: boxUser(space), network: "off" } as const;
  const session = `test-${randomUUID()}`;
  const box = await cleanUp(session).launch(
    (run) => DockerExecutor.start({ ...opts, mounts: [], session, labels: TEST_LABEL }, run),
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
    const ws = new BoxWorkspace(box.id);
    // The box shows the file as executable.
    expect(await ws.look("/work/run.sh")).toMatchObject({ kind: "file", mode: 0o755 });
    const data = tempDir("tachi-boxws-data-");
    const got = await writerCopy(folder, { session: "s1", id: "t2", description: "a copy through the box" }, data, { box: ws });
    if ("refused" in got) throw new Error(got.refused);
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
});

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
    copy: async (text: string, mode: number) => {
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
