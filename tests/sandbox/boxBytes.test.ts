import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, existsSync, linkSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { chmod, mkdir, open, readdir, readFile, readlink, rename, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { describe, expect, it, onTestFinished, type TestContext, vi } from "vitest";
import { LocalWorkspace, type Looked, type Seen, type Skipped } from "../../src/exec/local.js";
import type { Flight, Made, ManyKnown, ManyPoints, Unknown } from "../../src/exec/workspace.js";
import { BoxWorkspace, LOADER, type PutAnswer, PutReader, PutSender, type PutSource, RAW, TAKE, TakeReader, TALK } from "../../src/sandbox/boxWorkspace.js";
import { type DockerRun, HostFileError, launch } from "../../src/sandbox/docker.js";
import { BoxState, DockerExecutor } from "../../src/sandbox/executor.js";
import { helper, type Request } from "../../src/sandbox/helper.js";
import { RETRY_LIMIT_MS, RETRY_PAUSE_MS, tempDir } from "../helpers.js";

// Release 9 plan, step 10: the three exact-byte jobs through the box's workspace, with the host's Node standing in for
// Docker (choice 69): no Docker is run, no program is written, PATH is not changed. What these cannot show is that the
// real `docker exec` passes raw bytes on a real box (the user's checklist, plan section 7).

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
// The new file a swap stages beside its target (step 9, the user's choice of name).
const LEFTOVER = /^.+\.tachikoma-restore\.\d+\.[0-9a-f]{8}\.tmp$/;
const leftovers = async (folder: string) => (await readdir(folder)).filter((n) => LEFTOVER.test(n));
const stopped = (words: string) => `The sandbox stopped working: ${words}. Shell and file tools are off until Tachikoma is launched again.`;

// One call into the box, as the stand-in saw it: its arguments, the bytes given for its input pipe, the bytes that came
// down that pipe into a raw run's program (empty when nothing came), and the bytes its output pipe wrote into a host
// file, or handed to the batched take's reader (release 12b plan, step 25b).
type Call = { args: string[]; input?: Buffer; sent?: Buffer; got?: Buffer };

// The host's Node in Docker's place. A call into the box (`exec -i`) runs what follows the wrapper's "_" as `node -e`
// (the helper's loader, the raw-byte program and its arguments, or the batched take's program), through the runner's own
// pipes (docker.ts, launch), and is recorded. `raw` is told each raw run's arguments, or the batched take's (none),
// with the program, before it starts, and may give another program to run in its place. Such a run's program first
// gets a line of the stand-in's own that writes every piece reaching its stdin into a file of the test's, so `sent` is
// what really came down the pipe, not the host file it was read from. `answer` may change what the helper answered. Any
// other docker command (Esc's kill) is answered with exit 0, and the box is said to run.
function standIn(
  opts: {
    raw?: (args: string[], program: string) => Promise<string | void> | string | void;
    answer?: (request: { op: string; paths?: string[] }, out: string) => string;
  } = {},
) {
  const calls: Call[] = [];
  const pipes = tempDir("tachi-boxbytes-pipe-");
  const run: DockerRun = async (args, o = {}) => {
    const call: Call = { args, input: o.input };
    calls.push(call);
    if (args.includes("{{.State.Running}}")) return { code: 0, out: "true\n", err: "" };
    if (args[0] !== "exec" || args[1] !== "-i") return { code: 0, out: "", err: "" };
    const rest = args.slice(args.indexOf("_") + 1);
    const tee = path.join(pipes, `${calls.length}.bin`);
    if (rest[0] === RAW || rest[0] === TAKE) {
      const program = (await opts.raw?.(rest.slice(1), rest[0])) || rest[0];
      rest[0] = `process.stdin.on("data",(d)=>require("node:fs").appendFileSync(${JSON.stringify(tee)},d));${program}`;
    }
    const stream: Buffer[] = [];
    const read = o.read;
    const got = await launch(process.execPath, ["-e", ...rest], read ? { ...o, read: (p) => (stream.push(Buffer.from(p)), read(p)) } : o);
    if (args.includes(RAW)) call.sent = existsSync(tee) ? readFileSync(tee) : Buffer.alloc(0);
    if (o.to !== undefined) call.got = readFileSync(o.to);
    if (read) call.got = Buffer.concat(stream);
    if (opts.answer && rest[0] === LOADER) return { ...got, out: opts.answer((JSON.parse(o.input!.toString("utf8")) as { request: { op: string } }).request, got.out) };
    return got;
  };
  return { run, calls, raws: () => calls.filter((c) => c.args.includes(RAW)), takes: () => calls.filter((c) => c.args.includes(TAKE)) };
}

// A test project holding `tree`, a folder of the test's own for copies (`store`), and `at`, a project path's place.
async function project(tree: Record<string, string | Buffer>) {
  const root = tempDir("tachi-boxbytes-");
  const store = tempDir("tachi-boxbytes-store-");
  const at = (p: string) => path.join(root, ...p.split("/"));
  for (const [p, body] of Object.entries(tree)) {
    await mkdir(path.dirname(at(p)), { recursive: true });
    await writeFile(at(p), body);
  }
  return { root, store, at };
}
type Project = Awaited<ReturnType<typeof project>>;

// A file `name` in `store` holding `body`, as the store keeps a copy, with what swapIn is told of it.
async function copyOf(store: string, name: string, body: Buffer | string, mode = 0o644) {
  const from = path.join(store, name);
  await writeFile(from, body);
  return { from, sha256: sha(body), mode };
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

type Expect = { folder?: string; file?: { id: string; sha256: string } };
// The three jobs, as each workspace takes them; the host's test hook passed on only at "staged", the one step the box's
// can stop at (between the raw write and the finish); a swap's record of what it may leave (step 13), and the clean-up
// of what such a record holds.
interface Jobs {
  look(abs: string): Promise<Looked>;
  copyOut(abs: string, to: string, expect?: { folder: string; file: string }): Promise<Seen | Skipped>;
  swapIn(
    abs: string,
    bytes: { from: string; sha256: string; mode: number } | undefined,
    expect: Expect,
    step?: () => Promise<void>,
    flight?: Flight,
  ): Promise<{ kind: "done" } | Skipped | Unknown>;
  unstage(left: { staged?: string; file?: string; made: Made[] }): Promise<void>;
}
function jobs(ws: LocalWorkspace | BoxWorkspace): Jobs {
  if (ws instanceof LocalWorkspace) {
    return {
      look: (abs) => ws.look(abs),
      copyOut: (abs, to, expect) => ws.copyOut(abs, to, expect),
      swapIn: (abs, bytes, expect, step, flight) =>
        ws.swapIn(abs, bytes, expect, { ...(step && { step: async (at: "staged" | "checked") => (at === "staged" ? step() : undefined) }), flight }),
      unstage: (left) => ws.unstage(left),
    };
  }
  return {
    look: (abs) => ws.look(abs),
    copyOut: (abs, to, expect) => ws.copyOut(abs, to, expect),
    swapIn: (abs, bytes, expect, step, flight) => ws.swapIn(abs, bytes, expect, { step, flight }),
    unstage: (left) => ws.unstage(left),
  };
}

// What a promise gave, or the code of what it rejected with.
const settled = (p: Promise<unknown>) => p.then((ok) => ok, (err: NodeJS.ErrnoException) => ({ rejected: err.code ?? err.message }));

// `value` with the project's own folders put as <root> and <store>, and each identity as id1, id2, ... by first
// appearance, so what two projects with the same files saw can be compared.
function named(value: unknown, p: Project): unknown {
  const ids = new Map<string, string>();
  const places = [realpathSync.native(p.root), p.root, realpathSync.native(p.store), p.store];
  const names = ["<root>", "<root>", "<store>", "<store>"];
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      if (/^\d+:\d+$/.test(v)) return ids.get(v) ?? (ids.set(v, `id${ids.size + 1}`), ids.get(v));
      return places.reduce((s, place, i) => s.split(place).join(names[i]!), v);
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value);
}

// `scenario` run on a project holding `tree` through LocalWorkspace, and on another holding the same through the box's
// workspace: what each saw must be the same. Gives what the box's saw.
async function same(tree: Record<string, string | Buffer>, scenario: (p: Project, ws: Jobs) => Promise<unknown>): Promise<unknown> {
  const seen: unknown[] = [];
  for (const box of [false, true]) {
    const p = await project(tree);
    const ws = jobs(box ? new BoxWorkspace("box1", standIn().run, p.root) : new LocalWorkspace(p.root));
    seen.push(named(await scenario(p, ws), p));
  }
  expect(seen[1]).toEqual(seen[0]);
  return seen[1];
}

// A look that must find a file, and what a swap is told to expect of it.
async function lookFile(ws: Jobs, abs: string) {
  const seen = await ws.look(abs);
  if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
  return { seen, expect: { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } } };
}

describe("the box's exact-byte jobs give the host's answers (release 9 plan, step 10)", () => {
  it("looks at a file, a file not there, a folder not there, a folder and a path through a file", async () => {
    const got = await same({ "src/a.txt": "one\r\ntwo\r\n" }, async ({ at }, ws) => [
      await ws.look(at("src/a.txt")),
      await ws.look(at("src/none.txt")),
      await ws.look(at("new/deeper/none.txt")),
      await ws.look(at("src")),
      await ws.look(at("src/a.txt/below")),
    ]);
    expect(got).toMatchObject([{ kind: "file", names: 1, sha256: sha("one\r\ntwo\r\n") }, { kind: "absent" }, { kind: "absent" }, { kind: "other" }, { kind: "other" }]);
  });

  it("copies out and swaps back a file that is not UTF-8 byte for byte, and keeps CRLF endings", async () => {
    const bytes = Buffer.concat([Buffer.from(Array.from({ length: 256 }, (_, i) => i)), Buffer.from("\r\nend\r\n")]);
    const crlf = Buffer.from("first\r\nsecond\r\n\r\n");
    await same({ "bin.dat": bytes, "text.txt": crlf }, async ({ store, at }, ws) => {
      const out: unknown[] = [];
      for (const [p, body] of [["bin.dat", bytes], ["text.txt", crlf]] as const) {
        const copy = path.join(store, `${p}.copy`);
        out.push(await ws.copyOut(at(p), copy));
        out.push((await readFile(copy)).equals(body));
        await writeFile(at(p), "the lead's edit");
        const { expect: was } = await lookFile(ws, at(p));
        out.push(await ws.swapIn(at(p), { from: copy, sha256: sha(body), mode: 0o644 }, was));
        out.push((await readFile(at(p))).equals(body));
      }
      out.push(await leftovers(path.dirname(at("bin.dat"))));
      return out;
    });
  });

  it("gives absent for a copy out of a file that is not there, and makes no copy", async () => {
    await same({ "src/a.txt": "x" }, async ({ store, at }, ws) => [await ws.copyOut(at("src/none.txt"), path.join(store, "copy")), existsSync(path.join(store, "copy"))]);
  });

  it("refuses a junction on the path and a junction as the file, one leading inside the project", async (ctx) => {
    const got = await same({ "real/a.txt": "kept" }, async ({ store, at }, ws) => {
      await folderLink(ctx, at("real"), at("through"));
      const { expect: was } = await lookFile(ws, at("real/a.txt"));
      const bytes = await copyOf(store, "new", "new");
      return [
        await ws.look(at("through/a.txt")),
        await ws.look(at("through")),
        await ws.copyOut(at("through/a.txt"), path.join(store, "copy")),
        existsSync(path.join(store, "copy")),
        await ws.swapIn(at("through/a.txt"), bytes, was),
        await ws.swapIn(at("through"), bytes, {}),
        await ws.swapIn(at("through/a.txt"), undefined, was),
        await readFile(at("real/a.txt"), "utf8"),
        await leftovers(at("real")),
      ];
    });
    expect((got as unknown[])[0]).toEqual({ kind: "link", at: path.join("<root>", "through") });
  });

  it("tidies a path with .. in it once, and answers and acts on that one path", async (ctx) => {
    await same({ "src/a.txt": "x", "a.txt": "top" }, async ({ store, at }, ws) => {
      await folderLink(ctx, at("src"), at("through"));
      const dotted = (p: string) => `${at("src")}${path.sep}..${path.sep}${p}`;
      const { expect: was } = await lookFile(ws, dotted("a.txt"));
      return [
        await ws.look(dotted("through")),
        await ws.copyOut(dotted("through"), path.join(store, "c")),
        await ws.swapIn(dotted("through"), await copyOf(store, "n1", "new"), {}),
        await ws.swapIn(dotted("a.txt"), await copyOf(store, "n2", "back"), was),
        await readFile(at("a.txt"), "utf8"),
      ];
    });
  });

  it("skips a file with another name (a hard link) as 'names', leaving it untouched", async () => {
    await same({ "a.txt": "mine" }, async ({ store, at }, ws) => {
      const { expect: was } = await lookFile(ws, at("a.txt"));
      linkSync(at("a.txt"), at("b.txt"));
      return [
        await ws.look(at("a.txt")),
        await ws.swapIn(at("a.txt"), await copyOf(store, "new", "new"), was),
        await ws.swapIn(at("a.txt"), undefined, was),
        await readFile(at("a.txt"), "utf8"),
        await leftovers(path.dirname(at("a.txt"))),
      ];
    });
  });

  it("skips a file whose fingerprint no longer matches, leaving it untouched", async () => {
    await same({ "a.txt": "the lead's" }, async ({ store, at }, ws) => {
      const { expect: was } = await lookFile(ws, at("a.txt"));
      await writeFile(at("a.txt"), "the user's");
      return [await ws.swapIn(at("a.txt"), await copyOf(store, "new", "old"), was), await readFile(at("a.txt"), "utf8"), await leftovers(path.dirname(at("a.txt")))];
    });
  });

  it("skips a file changed after the new file is staged and before the last check, and removes the new file", async () => {
    await same({ "src/a.txt": "the lead's" }, async ({ store, at }, ws) => {
      const { expect: was } = await lookFile(ws, at("src/a.txt"));
      let staged: unknown;
      const got = await ws.swapIn(at("src/a.txt"), await copyOf(store, "new", "old"), was, async () => {
        const names = await leftovers(at("src"));
        staged = [names.length, names[0]!.startsWith("a.txt.tachikoma-restore."), await readFile(path.join(at("src"), names[0]!), "utf8")];
        await writeFile(at("src/a.txt"), "the user's");
      });
      return [got, staged, await readFile(at("src/a.txt"), "utf8"), await leftovers(at("src"))];
    });
  });

  // Codex round 1, point 5 (the user's choice): the new file is checked again before the rename, its identity and its
  // bytes, on the host as in the box.
  it("skips a swap whose new file is changed after staging, leaving the target whole, and removes the new file", async () => {
    const got = await same({ "src/a.txt": "the lead's" }, async ({ store, at }, ws) => {
      const { expect: was } = await lookFile(ws, at("src/a.txt"));
      const got = await ws.swapIn(at("src/a.txt"), await copyOf(store, "new", "old"), was, async () => {
        await writeFile(path.join(at("src"), (await leftovers(at("src")))[0]!), "not the copy");
      });
      return [got, await readFile(at("src/a.txt"), "utf8"), await leftovers(at("src"))];
    });
    expect(got).toEqual([{ kind: "skipped", why: "staged" }, "the lead's", []]);
  });

  // Codex round 1, points 5 and 6 (the user's choices): another file put at the new file's name, even with the very
  // bytes expected, is not renamed into place, and a failed swap leaves it, as it is not the file the swap made.
  it("skips a swap whose new file is replaced after staging by another with the same bytes, and leaves that other file", async () => {
    const got = await same({ "src/a.txt": "the lead's" }, async ({ store, at }, ws) => {
      const { expect: was } = await lookFile(ws, at("src/a.txt"));
      const got = await ws.swapIn(at("src/a.txt"), await copyOf(store, "new", "old"), was, async () => {
        await writeFile(at("other.tmp"), "old");
        await rename(at("other.tmp"), path.join(at("src"), (await leftovers(at("src")))[0]!));
      });
      const left = await leftovers(at("src"));
      return [got, await readFile(at("src/a.txt"), "utf8"), left.length, await Promise.all(left.map((n) => readFile(path.join(at("src"), n), "utf8")))];
    });
    expect(got).toEqual([{ kind: "skipped", why: "staged" }, "the lead's", 1, ["old"]]);
  });

  it("skips a swap when the parent folder is replaced, after staging, by another holding a file with the same bytes", async () => {
    await same({ "src/a.txt": "same" }, async ({ store, at }, ws) => {
      const { expect: was } = await lookFile(ws, at("src/a.txt"));
      const got = await ws.swapIn(at("src/a.txt"), await copyOf(store, "new", "old"), was, async () => {
        await rename(at("src"), at("moved"));
        await mkdir(at("src"));
        await writeFile(at("src/a.txt"), "same");
      });
      return [got, await readFile(at("src/a.txt"), "utf8"), await leftovers(at("src"))];
    });
  });

  it("given an earlier look's identities, skips a swap and refuses a copy out of a replaced folder or file", async () => {
    await same({ "src/a.txt": "same", "b.txt": "same" }, async ({ store, at }, ws) => {
      const inFolder = await lookFile(ws, at("src/a.txt"));
      const file = await lookFile(ws, at("b.txt"));
      await rename(at("src"), at("moved"));
      await mkdir(at("src"));
      await writeFile(at("src/a.txt"), "same");
      await writeFile(at("b.new"), "same");
      await rename(at("b.new"), at("b.txt"));
      const bytes = await copyOf(store, "new", "old");
      const copy = path.join(store, "copy");
      const out = [
        await ws.swapIn(at("src/a.txt"), bytes, inFolder.expect),
        await ws.swapIn(at("b.txt"), bytes, file.expect),
        await ws.copyOut(at("src/a.txt"), copy, { folder: inFolder.seen.folder, file: inFolder.seen.file }),
        await ws.copyOut(at("b.txt"), copy, { folder: file.seen.folder, file: file.seen.file }),
        existsSync(copy),
        await readFile(at("src/a.txt"), "utf8"),
        await readFile(at("b.txt"), "utf8"),
        [...(await leftovers(at("src"))), ...(await leftovers(path.dirname(at("b.txt"))))],
      ];
      const again = await lookFile(ws, at("b.txt"));
      out.push(await ws.copyOut(at("b.txt"), copy, { folder: again.seen.folder, file: again.seen.file }));
      return out;
    });
  });

  it("leaves the target whole and no new file when the source file is missing", async () => {
    await same({ "a.txt": "mine" }, async ({ store, at }, ws) => {
      const { expect: was } = await lookFile(ws, at("a.txt"));
      const missing = { from: path.join(store, "none"), sha256: sha("x"), mode: 0o644 };
      return [await settled(ws.swapIn(at("a.txt"), missing, was)), await readFile(at("a.txt"), "utf8"), await leftovers(path.dirname(at("a.txt")))];
    });
  });

  it("makes no folders for a put-back where none is whose source file is missing", async () => {
    await same({ "keep/old.txt": "kept" }, async ({ store, at }, ws) => {
      const missing = { from: path.join(store, "none"), sha256: sha("x"), mode: 0o644 };
      return [await settled(ws.swapIn(at("keep/new/deeper/a.txt"), missing, {})), await readdir(at("keep"))];
    });
  });

  it("deletes a file still as the look saw it, and skips a delete of a file already gone", async () => {
    await same({ "a.txt": "made by the lead", "b.txt": "made by the lead" }, async ({ at }, ws) => {
      const out: unknown[] = [];
      for (const p of ["a.txt", "b.txt"]) {
        const { expect: was } = await lookFile(ws, at(p));
        if (p === "b.txt") await unlink(at(p));
        out.push(await ws.swapIn(at(p), undefined, was), existsSync(at(p)));
      }
      return out;
    });
  });

  // The final review (the user's choice): a file that appears where none was expected is another file, "replaced".
  it("puts a file back where none is, making its folders, and skips one where a file has appeared", async () => {
    const got = await same({}, async ({ store, at }, ws) => {
      const out: unknown[] = [await ws.look(at("new/deeper/a.txt"))];
      out.push(await ws.swapIn(at("new/deeper/a.txt"), await copyOf(store, "a", "back"), {}), await readFile(at("new/deeper/a.txt"), "utf8"));
      const there = await ws.look(at("new/deeper/b.txt"));
      if (there.kind !== "absent") throw new Error(`expected absent, got ${there.kind}`);
      await writeFile(at("new/deeper/b.txt"), "the user's");
      out.push(await ws.swapIn(at("new/deeper/b.txt"), await copyOf(store, "b", "back"), { folder: there.folder }));
      out.push(await readFile(at("new/deeper/b.txt"), "utf8"), await leftovers(at("new/deeper")));
      return out;
    });
    expect(got).toMatchObject([{ kind: "absent" }, { kind: "done" }, "back", { kind: "skipped", why: "replaced" }, "the user's", []]);
  });

  it("removes the empty folders a skipped put-back made, and only those", async () => {
    await same({ "keep/old.txt": "kept" }, async ({ store, at }, ws) => {
      const short = { ...(await copyOf(store, "new", "par")), sha256: sha("partial") };
      return [await ws.swapIn(at("keep/new/deeper/a.txt"), short, {}), existsSync(at("keep/new")), await readdir(at("keep"))];
    });
  });

  it("keeps a folder a skipped put-back made once something appears in it, and one put in its place", async () => {
    const got = await same({}, async ({ store, at }, ws) => {
      const first = await ws.swapIn(at("new/deeper/a.txt"), await copyOf(store, "a", "back"), {}, async () => {
        await writeFile(at("new/deeper/a.txt"), "the user's");
      });
      const second = await ws.swapIn(at("other/inner/a.txt"), await copyOf(store, "b", "back"), {}, async () => {
        await rename(at("other/inner"), at("moved"));
        await mkdir(at("other/inner"));
      });
      return [first, await readFile(at("new/deeper/a.txt"), "utf8"), await readdir(at("new/deeper")), second, await readdir(at("other/inner"))];
    });
    expect(got).toMatchObject([{ kind: "skipped", why: "replaced" }, "the user's", ["a.txt"], { kind: "skipped", why: "folder" }, []]);
  });

  // Release 9 plan, step 13, with step 10's proposal (a), the user's choice: what a swap tells the restore's record of
  // it in flight, and the clean-up of what such a record holds.
  it("tells a swap's record the new file and the folders it may leave, the new file's identity once written, and that it ended", async () => {
    // A record that keeps what it is told: the new file as its folder and whether its name is a leftover's.
    const told = () => {
      const seen: unknown[] = [];
      const flight: Flight = {
        started: (staged, made) => seen.push(["started", staged && [path.dirname(staged), LEFTOVER.test(path.basename(staged))], made.map((m) => m.folder)]),
        wrote: (file) => seen.push(["wrote", file]),
        ended: () => seen.push(["ended"]),
      };
      return { seen, flight };
    };
    const got = await same({ "a.txt": "x" }, async ({ store, at }, ws) => {
      const out: unknown[] = [];
      const { expect: was } = await lookFile(ws, at("a.txt"));
      for (const [p, expect] of [["a.txt", was], ["new/deeper/b.txt", {}]] as const) {
        const t = told();
        out.push(await ws.swapIn(at(p), await copyOf(store, p.replaceAll("/", "-"), "back"), expect, undefined, t.flight), t.seen);
      }
      // A delete leaves nothing behind, so nothing is recorded.
      const { expect: now } = await lookFile(ws, at("a.txt"));
      const t = told();
      out.push(await ws.swapIn(at("a.txt"), undefined, now, undefined, t.flight), t.seen);
      return out;
    });
    const id = expect.stringMatching(/^id\d+$/);
    expect(got).toEqual([
      { kind: "done" },
      [["started", ["<root>", true], []], ["wrote", id], ["ended"]],
      { kind: "done" },
      [["started", [path.join("<root>", "new", "deeper"), true], [path.join("<root>", "new"), path.join("<root>", "new", "deeper")]], ["wrote", id], ["ended"]],
      { kind: "done" },
      [],
    ]);
  });

  it("removes a recorded leftover only by its exact name, no link on the way, and its identity, and the empty folders made", async (ctx) => {
    const name = "a.txt.tachikoma-restore.4120.9f3c01ab.tmp";
    const idOf = async (p: string) => {
      const st = await stat(p, { bigint: true });
      return `${st.dev}:${st.ino}`;
    };
    const got = await same({ "real/x": "" }, async ({ at }, ws) => {
      const made = async (p: string): Promise<Made> => (await mkdir(at(p)), { folder: at(p), id: await idOf(at(p)) });
      const out: unknown[] = [];
      // Its identity recorded: removed, and the folders made, now empty, with it.
      const m = [await made("one"), await made("one/deeper")];
      await writeFile(at(`one/deeper/${name}`), "staged");
      await ws.unstage({ staged: at(`one/deeper/${name}`), file: await idOf(at(`one/deeper/${name}`)), made: m });
      out.push(existsSync(at("one")));
      // Another file at that name than the one recorded: kept, and so is the folder holding it.
      const two = [await made("two")];
      await writeFile(at(`two/${name}`), "not the one");
      await ws.unstage({ staged: at(`two/${name}`), file: "1:1", made: two });
      out.push(await readdir(at("two")));
      // No identity recorded (Docker stopped before the raw program answered): the exact name alone; a made folder the
      // user has put a file in stays.
      const three = [await made("three")];
      await writeFile(at(`three/${name}`), "staged");
      await writeFile(at("three/mine.txt"), "the user's");
      await ws.unstage({ staged: at(`three/${name}`), made: three });
      out.push(await readdir(at("three")));
      // A name that is not a leftover's, and a leftover's in another letter case than the one recorded: kept.
      await mkdir(at("four"));
      await writeFile(at("four/a.txt"), "the user's");
      await writeFile(at(`four/${name.toUpperCase()}`), "staged");
      await ws.unstage({ staged: at("four/a.txt"), made: [] });
      await ws.unstage({ staged: at(`four/${name}`), made: [] });
      out.push((await readdir(at("four"))).sort());
      return out;
    });
    expect(got).toEqual([false, [name], ["mine.txt"], [name.toUpperCase(), "a.txt"].sort()]);
    // A link on the way: nothing behind it is removed.
    const { root, at } = await project({ [`real/${name}`]: "staged" });
    await folderLink(ctx, at("real"), at("through"));
    for (const ws of [new LocalWorkspace(root), new BoxWorkspace("box1", standIn().run, root)]) {
      await ws.unstage({ staged: at(`through/${name}`), made: [] });
      expect(await readdir(at("real"))).toEqual([name]);
    }
  });

  it("skips a new file whose bytes are not the ones it was told to expect, and removes it", async () => {
    await same({ "a.txt": "mine" }, async ({ store, at }, ws) => {
      const { expect: was } = await lookFile(ws, at("a.txt"));
      const short = { ...(await copyOf(store, "new", "par")), sha256: sha("partial") };
      return [await ws.swapIn(at("a.txt"), short, was), await readFile(at("a.txt"), "utf8"), await leftovers(path.dirname(at("a.txt")))];
    });
  });

  // Permission bits mean nothing on Windows (release 9 plan, section 7): this runs on Linux and macOS only. Bits that
  // deny the owner reading must not stop the box's finish from checking the new file it reads back (the step's review).
  it.skipIf(process.platform === "win32")("puts a file back with recorded bits that deny the owner reading, giving it exactly those bits", async () => {
    await same({}, async ({ store, at }, ws) => {
      const out: unknown[] = [];
      for (const mode of [0o200, 0o000]) {
        const p = at(`bits-${mode}.txt`);
        out.push(await settled(ws.swapIn(p, await copyOf(store, `copy-${mode}`, "back", mode), {})), (await stat(p)).mode & 0o777);
      }
      return out;
    });
  });

  it("rejects a copy out whose new file cannot be written, and never writes over a file already there", async () => {
    await same({ "a.txt": "mine" }, async ({ store, at }, ws) => {
      await writeFile(path.join(store, "taken"), "someone's");
      return [
        await settled(ws.copyOut(at("a.txt"), path.join(store, "missing", "copy"))),
        existsSync(path.join(store, "missing")),
        await settled(ws.copyOut(at("a.txt"), path.join(store, "taken"))),
        await readFile(path.join(store, "taken"), "utf8"),
      ];
    });
  });

  // Step 11's review, round 2 (the user's choice): a name in another letter case is the file its folder lists, found by
  // its identity, in the box as on the host.
  it("finds a file named in another letter case as the one its folder lists, and copies, swaps and deletes it under that name", async (ctx) => {
    const probe = await project({ "a.txt": "x" });
    if (!existsSync(probe.at("A.TXT"))) ctx.skip("this machine's temporary folder minds letter case, so the two names are two files");
    const got = await same({ "src/a.txt": "one", "two/b.txt": "b" }, async ({ store, at }, ws) => {
      const given = at("SRC/A.TXT");
      const looked = await ws.look(given);
      const copy = path.join(store, "copy");
      const copied = await ws.copyOut(given, copy);
      const { expect: e } = await lookFile(ws, given);
      const swapped = await ws.swapIn(given, await copyOf(store, "new", "two"), e);
      const after = [await readdir(at("src")), await readFile(at("src/a.txt"), "utf8")];
      const { expect: e2 } = await lookFile(ws, given);
      const deleted = await ws.swapIn(given, undefined, e2);
      // Two names of one file: no one listed entry is it, so the other spelling is something, never nothing.
      linkSync(at("two/b.txt"), at("two/c.txt"));
      return [looked, copied, await readFile(copy, "utf8"), swapped, after, deleted, await readdir(at("src")), await ws.look(at("two/B.TXT"))];
    });
    expect(got).toMatchObject([
      { kind: "file", real: path.join("<root>", "src", "a.txt") },
      { kind: "file", real: path.join("<root>", "src", "a.txt") },
      "one",
      { kind: "done" },
      [["a.txt"], "two"],
      { kind: "done" },
      [],
      { kind: "other", at: path.join("<root>", "two", "B.TXT") },
    ]);
  });
});

describe("the box's exact-byte jobs alone", () => {
  it("refuses a path leaving the root, and a link that stays inside it", async (ctx) => {
    const { root, store, at } = await project({ "real/a.txt": "kept" });
    const box = new BoxWorkspace("box1", standIn().run, root);
    const outside = path.resolve(root, "..", "other.txt");
    const refused = `${outside} is outside the project, which the sandbox never opens`;
    await expect(box.look(outside)).rejects.toThrow(refused);
    await expect(box.copyOut(outside, path.join(store, "c"))).rejects.toThrow(refused);
    await expect(box.swapIn(outside, await copyOf(store, "n", "x"), {})).rejects.toThrow(refused);
    expect(existsSync(outside)).toBe(false);
    expect(existsSync(path.join(store, "c"))).toBe(false);
    await folderLink(ctx, at("real"), at("through"));
    expect(await box.look(at("through/a.txt"))).toEqual({ kind: "link", at: at("through") });
  });

  it("throws the stopped error for each job once the box has stopped, without Docker", async () => {
    const { root, store, at } = await project({ "a.txt": "x" });
    const fake = standIn();
    const state = new BoxState("box1", fake.run);
    state.fail("the box stopped");
    const box = new BoxWorkspace("box1", fake.run, root, state);
    await expect(box.look(at("a.txt"))).rejects.toThrow(stopped("the box stopped"));
    await expect(box.copyOut(at("a.txt"), path.join(store, "c"))).rejects.toThrow(stopped("the box stopped"));
    await expect(box.swapIn(at("a.txt"), await copyOf(store, "n", "y"), {})).rejects.toThrow(stopped("the box stopped"));
    expect(fake.calls).toEqual([]);
  });

  it("fails only a copy out whose host file cannot be written, and the box stays on", async () => {
    const { root, store, at } = await project({ "a.txt": "x" });
    const box = new BoxWorkspace("box1", standIn().run, root);
    await expect(box.copyOut(at("a.txt"), path.join(store, "missing", "copy"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await box.readText(at("a.txt"))).toBe("x");
  });

  it("fails only a swap in whose host source cannot be read, and the box stays on", async () => {
    const { root, store, at } = await project({ "a.txt": "x" });
    const box = new BoxWorkspace("box1", standIn().run, root);
    const seen = await box.look(at("a.txt"));
    if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
    const missing = { from: path.join(store, "none"), sha256: sha("y"), mode: 0o644 };
    await expect(box.swapIn(at("a.txt"), missing, { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } })).rejects.toMatchObject({ code: "ENOENT" });
    expect(await box.readText(at("a.txt"))).toBe("x");
    expect(await leftovers(root)).toEqual([]);
  });

  // Stand-ins for a transfer that ends early: the raw program's own, cut. `out` sends half the file but reports the
  // whole one's fingerprint; `in` writes half of what it is sent into the new file and reports what it wrote; `quit`
  // writes half and ends with no result.
  const CUT = {
    out:
      'const fs=require("node:fs"),[,file]=process.argv.slice(1),b=fs.readFileSync(file),s=fs.statSync(file,{bigint:true});' +
      'process.stdout.write(b.subarray(0,b.length>>1));process.stderr.write(JSON.stringify({file:s.dev+":"+s.ino,sha256:require("node:crypto").createHash("sha256").update(b).digest("hex")})+"\\n")',
    in:
      'const fs=require("node:fs"),[,file]=process.argv.slice(1),parts=[];process.stdin.on("data",(d)=>parts.push(d)).on("end",()=>{' +
      'const b=Buffer.concat(parts),half=b.subarray(0,b.length>>1);fs.writeFileSync(file,half,{flag:"wx"});const s=fs.statSync(file,{bigint:true});' +
      'process.stderr.write(JSON.stringify({file:s.dev+":"+s.ino,sha256:require("node:crypto").createHash("sha256").update(half).digest("hex")})+"\\n")})',
    quit:
      'const fs=require("node:fs"),[way,file]=process.argv.slice(1);if(way==="out")process.stdout.write(fs.readFileSync(file).subarray(0,1));' +
      'else fs.writeFileSync(file,"x",{flag:"wx"});process.exitCode=1',
  };

  it("does not accept a transfer cut short: no host file is left, and no file is swapped", async () => {
    const { root, store, at } = await project({ "a.txt": "the lead's bytes", "b.txt": "the lead's" });
    const cut = (program: string) => new BoxWorkspace("box1", standIn({ raw: () => program }).run, root);
    await expect(cut(CUT.out).copyOut(at("a.txt"), path.join(store, "c1"))).rejects.toThrow("the copy did not arrive whole");
    await expect(cut(CUT.quit).copyOut(at("a.txt"), path.join(store, "c2"))).rejects.toThrow("The file tool stopped in the box before it answered: exit code 1.");
    expect(await readdir(store)).toEqual([]);
    const seen = await new BoxWorkspace("box1", standIn().run, root).look(at("b.txt"));
    if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
    const was = { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } };
    const bytes = await copyOf(store, "new", "the earlier bytes");
    expect(await cut(CUT.in).swapIn(at("b.txt"), bytes, was)).toEqual({ kind: "skipped", why: "staged" });
    await expect(cut(CUT.quit).swapIn(at("b.txt"), bytes, was)).rejects.toThrow("The file tool stopped in the box before it answered: exit code 1.");
    expect(await readFile(at("b.txt"), "utf8")).toBe("the lead's");
    expect(await leftovers(root)).toEqual([]);
  });

  it("answers a stop during a transfer with Cancelled, sends the group kill, and leaves nothing", async () => {
    const { root, store, at } = await project({ "a.txt": "x" });
    let begin!: () => void;
    const begun = new Promise<void>((resolve) => (begin = resolve));
    // A raw program that never ends.
    const fake = standIn({ raw: () => (begin(), "setInterval(() => {})") });
    const box = new BoxWorkspace("box1", fake.run, root);
    const stop = new AbortController();
    // The stand-in's programs never end by themselves: each is stopped when the test ends, whatever happened.
    onTestFinished(() => stop.abort());
    const copying = box.copyOut(at("a.txt"), path.join(store, "c"), undefined, stop.signal);
    await begun;
    stop.abort();
    await expect(copying).rejects.toThrow("Cancelled");
    expect(fake.calls.some((c) => c.args[1] !== "-i" && c.args.at(-1)!.startsWith("touch /tmp/tachikoma-"))).toBe(true);
    expect(await readdir(store)).toEqual([]);
    // The swap: a raw program that makes the new file, as the real one does, then never ends. The stop comes once the
    // new file is there, so the stopped write's clean-up is what removes it.
    const seen = await box.look(at("a.txt"));
    if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
    const making = new BoxWorkspace(
      "box1",
      standIn({ raw: () => 'require("node:fs").writeFileSync(process.argv[2],"part",{flag:"wx"});setInterval(() => {})' }).run,
      root,
    );
    const again = new AbortController();
    onTestFinished(() => again.abort());
    const swapping = making.swapIn(at("a.txt"), await copyOf(store, "new", "y"), { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } }, { signal: again.signal });
    // Waits for the new file with the suite's own retry figures (tests/helpers.ts, RETRY_PAUSE_MS and RETRY_LIMIT_MS).
    const until = Date.now() + RETRY_LIMIT_MS;
    while ((await leftovers(root)).length === 0) {
      if (Date.now() > until) throw new Error("the stand-in's raw program made no new file");
      await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
    }
    again.abort();
    await expect(swapping).rejects.toThrow("Cancelled");
    expect(await readFile(at("a.txt"), "utf8")).toBe("x");
    expect(await leftovers(root)).toEqual([]);
  });

  // Step 10's review, round 2 (the user's choice): a host file failing part way stops the program in the box too, with
  // the stop's own group kill, and only that job fails.
  describe("a host file failing during a transfer", () => {
    const enospc = () => Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    // The group a raw call's wrapper names, and whether a call is the kill of that group (executor.ts, killLine).
    const groupOf = (args: string[]) => /> (\/tmp\/tachikoma-[0-9a-f-]+);/.exec(args[5]!)![1]!;
    const kills = (calls: Call[], group: string) => calls.filter((c) => c.args[1] !== "-i" && c.args.at(-1)!.startsWith(`touch ${group}.stop;`));

    it("sends the group kill for that run into the box, fails only that job with the host's error, and leaves the box on", async () => {
      const { root, store, at } = await project({ "a.txt": "x" });
      const inner = standIn();
      const run: DockerRun = async (args, o) => {
        if (args.includes(RAW)) {
          inner.calls.push({ args });
          throw new HostFileError(enospc());
        }
        return inner.run(args, o);
      };
      const state = new BoxState("box1", run);
      const box = new BoxWorkspace("box1", run, root, state);
      await expect(box.copyOut(at("a.txt"), path.join(store, "c"))).rejects.toMatchObject({ code: "ENOSPC", message: "ENOSPC: no space left on device, write" });
      const group = groupOf(inner.raws()[0]!.args);
      expect(kills(inner.calls, group)).toHaveLength(1);
      expect(kills(inner.calls, group)[0]!.args).toEqual(["exec", "box1", "bash", "-c", `touch ${group}.stop; kill -KILL -- -"$(cat ${group} 2>/dev/null)" 2>/dev/null; exit 0`]);
      expect(state.broken).toBeUndefined();
      expect(await box.readText(at("a.txt"))).toBe("x");
    });

    // Step 10's review, round 3: a host file that cannot even be opened starts no program in the box, so no kill is
    // sent, and no stop file of the kill's is left in the box with no wrapper ever to remove it.
    it("sends no kill when the host file fails before the program in the box has started", async () => {
      const { root, store, at } = await project({ "a.txt": "x" });
      const fake = standIn();
      const box = new BoxWorkspace("box1", fake.run, root);
      await expect(box.copyOut(at("a.txt"), path.join(store, "missing", "copy"))).rejects.toMatchObject({ code: "ENOENT" });
      const seen = await box.look(at("a.txt"));
      if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
      const missing = { from: path.join(store, "none"), sha256: sha("y"), mode: 0o644 };
      await expect(box.swapIn(at("a.txt"), missing, { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } })).rejects.toMatchObject({ code: "ENOENT" });
      expect(fake.raws()).toHaveLength(2);
      expect(fake.calls.filter((c) => c.args[1] !== "-i" && c.args.at(-1)!.startsWith("touch /tmp/tachikoma-"))).toEqual([]);
    });

    it("says in the job's error when that kill could not reach the box, and still leaves the box on", async () => {
      const { root, store, at } = await project({ "a.txt": "x" });
      const inner = standIn();
      const run: DockerRun = async (args, o) => {
        if (args.includes(RAW)) throw new HostFileError(enospc());
        if (args[0] === "exec" && args.at(-1)!.startsWith("touch /tmp/tachikoma-")) return { code: 1, out: "", err: "Error response from daemon: container box1 is not running\n" };
        return inner.run(args, o);
      };
      const state = new BoxState("box1", run);
      const box = new BoxWorkspace("box1", run, root, state);
      await expect(box.copyOut(at("a.txt"), path.join(store, "c"))).rejects.toMatchObject({
        code: "ENOSPC",
        message: "ENOSPC: no space left on device, write. The stop could not reach the box (Error response from daemon: container box1 is not running)",
      });
      expect(state.broken).toBeUndefined();
      expect(await box.readText(at("a.txt"))).toBe("x");
    });

    it("stops a copy out whose host file fails part way while the raw program is still sending, through the runner itself", async () => {
      const { root, store, at } = await project({});
      // More than one stream chunk, by Node's own chunk size, so the raw program is still sending when the host fails.
      const probe = createReadStream(import.meta.filename);
      const chunk = probe.readableHighWaterMark;
      probe.destroy();
      await writeFile(at("big.bin"), Buffer.alloc(chunk * 4 + 1, 7));
      // A stand-in disk that fills up after the copy's first write, as tests/exec/local.test.ts makes one.
      const h = await open(path.join(store, "probe"), "w");
      const proto = Object.getPrototypeOf(h) as { write: (...args: unknown[]) => Promise<unknown>; writev: (...args: unknown[]) => Promise<unknown> };
      await h.close();
      await unlink(path.join(store, "probe"));
      const { write, writev } = proto;
      let writes = 0;
      const full = (real: (...args: unknown[]) => Promise<unknown>) =>
        function (this: unknown, ...args: unknown[]) {
          return ++writes > 1 ? Promise.reject(enospc()) : real.apply(this, args);
        };
      const spies = [vi.spyOn(proto, "write").mockImplementation(full(write)), vi.spyOn(proto, "writev").mockImplementation(full(writev))];
      onTestFinished(() => spies.forEach((s) => s.mockRestore()));
      const fake = standIn();
      const box = new BoxWorkspace("box1", fake.run, root);
      await expect(box.copyOut(at("big.bin"), path.join(store, "copy"))).rejects.toMatchObject({ code: "ENOSPC" });
      spies.forEach((s) => s.mockRestore());
      expect(writes).toBeGreaterThan(1);
      expect(kills(fake.calls, groupOf(fake.raws()[0]!.args))).toHaveLength(1);
      expect(await readdir(store)).toEqual([]);
      expect(await box.readText(at("big.bin"))).toHaveLength(chunk * 4 + 1);
    });
  });

  it("switches the box off when the runner says Docker failed, as today", async () => {
    const { root, store, at } = await project({ "a.txt": "x" });
    const inner = standIn();
    const run: DockerRun = async (args, o) => (args.includes(RAW) ? "missing" : inner.run(args, o));
    const box = new BoxWorkspace("box1", run, root);
    await expect(box.copyOut(at("a.txt"), path.join(store, "c"))).rejects.toThrow(stopped("no docker program is on PATH any more"));
    await expect(box.readText(at("a.txt"))).rejects.toThrow(stopped("no docker program is on PATH any more"));
    expect(existsSync(path.join(store, "c"))).toBe(false);
  });

  it("copies out and swaps in a file whose bytes are themselves an instruction, byte for byte, never acting on it", async () => {
    const { root, store, at } = await project({});
    const pwned = at("pwned.txt");
    // The text of a helper request (LOADER's input), then the text of a raw program's result line.
    const request = JSON.stringify({ code: `require("node:fs").writeFileSync(${JSON.stringify(pwned)}, "x"); return 1;`, request: { op: "writeText", root, path: pwned, content: "x" } });
    const body = Buffer.from(`${request}\n${JSON.stringify({ file: "1:1", sha256: sha("") })}\n`);
    await writeFile(at("a.txt"), body);
    const fake = standIn();
    const box = new BoxWorkspace("box1", fake.run, root);
    const copy = path.join(store, "copy");
    expect(await box.copyOut(at("a.txt"), copy)).toMatchObject({ kind: "file", sha256: sha(body) });
    expect(await readFile(copy)).toEqual(body);
    await writeFile(at("a.txt"), "the lead's edit");
    const seen = await box.look(at("a.txt"));
    if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
    expect(await box.swapIn(at("a.txt"), { from: copy, sha256: sha(body), mode: 0o644 }, { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } })).toEqual({ kind: "done" });
    expect(await readFile(at("a.txt"))).toEqual(body);
    expect(existsSync(pwned)).toBe(false);
  });

  it("sends only the file's bytes down each pipe, the instructions only among the arguments", async () => {
    const { root, store, at } = await project({ "a.txt": "the lead's" });
    const body = Buffer.from("caf\xe9\r\n\x00bytes");
    await writeFile(at("a.txt"), body);
    const fake = standIn();
    const box = new BoxWorkspace("box1", fake.run, root);
    const copy = path.join(store, "copy");
    await box.copyOut(at("a.txt"), copy);
    const seen = await box.look(at("a.txt"));
    if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
    const back = await copyOf(store, "back", "the earlier bytes");
    const swapped = await box.swapIn(at("a.txt"), back, { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } });
    const [out, into] = fake.raws();
    // The copy out: nothing in, exactly the file's bytes out; which way and which file only among its arguments.
    expect(out!.input).toBeUndefined();
    expect(out!.sent).toEqual(Buffer.alloc(0));
    expect(out!.got).toEqual(body);
    expect(out!.args.slice(out!.args.indexOf(RAW) + 1)).toEqual(["out", at("a.txt")]);
    // The swap in: exactly the copy's bytes came down the pipe, sent from the host file, never as a buffer of its own.
    expect(into!.input).toBeUndefined();
    expect(into!.sent).toEqual(Buffer.from("the earlier bytes"));
    expect(into!.got).toBeUndefined();
    expect(swapped).toEqual({ kind: "done" });
    const [way, staged, mode] = into!.args.slice(into!.args.indexOf(RAW) + 1);
    expect([way, path.dirname(staged!), LEFTOVER.test(path.basename(staged!)), mode]).toEqual(["in", root, true, String(seen.mode)]);
  });

  it("does not accept a copy out when the raw program opened another file than the one the check saw", async () => {
    const { root, store, at } = await project({ "a.txt": "same" });
    // The file swapped for another with the very same bytes, between the check and the raw program's open.
    const fake = standIn({
      raw: async () => {
        await writeFile(at("a.new"), "same");
        await rename(at("a.new"), at("a.txt"));
      },
    });
    const box = new BoxWorkspace("box1", fake.run, root);
    expect(await box.copyOut(at("a.txt"), path.join(store, "copy"))).toEqual({ kind: "skipped", why: "replaced" });
    expect(await readdir(store)).toEqual([]);
  });

  it("still gives a shell command its exit code after a failed raw job, through the same stand-in", async () => {
    const { root, store, at } = await project({ "a.txt": "x" });
    // The real raw program runs and fails: the file is made a folder between the check and its open.
    const inner = standIn({
      raw: async () => {
        await unlink(at("a.txt"));
        await mkdir(at("a.txt"));
      },
    });
    const run: DockerRun = async (args, o) => {
      if (args[0] === "run") return { code: 0, out: "box1\n", err: "" };
      if (args[0] === "exec" && args[1] === "-w") return { code: 3, out: "", err: "" };
      return inner.run(args, o);
    };
    const shell = await DockerExecutor.start(
      { image: "tachikoma-sandbox:0123456789ab", folder: root, network: "off", limits: { memory: 512 * 2 ** 20, cpus: 1, pids: 64 }, mounts: [], session: "s1", user: "1000:1000" },
      run,
    );
    // Removed through the stand-in at once, so a failed assertion cannot leave the exit handler a real `docker rm -f`.
    onTestFinished(async () => void (await shell.stop()));
    const box = new BoxWorkspace(shell.id, run, root, shell.state);
    await expect(box.copyOut(at("a.txt"), path.join(store, "copy"))).rejects.toMatchObject({ code: "EISDIR" });
    expect(inner.raws()).toHaveLength(1);
    expect(inner.raws()[0]!.args.slice(-2)).toEqual(["out", at("a.txt")]);
    expect(await readdir(store)).toEqual([]);
    expect(shell.state.broken).toBeUndefined();
    expect(await shell.exec("exit 3", "/work")).toMatchObject({ code: 3 });
  });
});

// Release 12b plan, step 8: the helper's walk of the box's folder (design, "No host access to a running box's folder"),
// through the stand-in: the calls made and the answer's shape. That the executable bit and links in a real box come
// back as they are there is shown in real Docker (tests/sandbox/boxWorkspace.test.ts).
describe("the box's tree walk", () => {
  // The request each call into the box sent.
  const requests = (calls: Call[]) => calls.map((c) => (JSON.parse(c.input!.toString("utf8")) as { request: unknown }).request);

  it("gives every entry in one call, each link with its target as written and none followed, .git and ignored folders listed", async (ctx) => {
    const { root, at } = await project({
      ".gitignore": "build/\n",
      "a.txt": "aaa",
      "build/out.js": "out",
      ".git/HEAD": "ref: refs/heads/main\n",
      "sub/b.txt": "b",
    });
    const outside = tempDir("tachi-boxbytes-out-");
    await writeFile(path.join(outside, "far.txt"), "far");
    await folderLink(ctx, at("sub"), at("in"));
    await folderLink(ctx, outside, at("out"));
    const fake = standIn();
    const got = await new BoxWorkspace("box1", fake.run, root).tree();
    expect(requests(fake.calls)).toEqual([{ op: "tree", root }]);
    expect(got).toEqual([
      { path: at(".git"), kind: "folder" },
      { path: at(".git/HEAD"), kind: "file", size: 21, exec: false },
      { path: at(".gitignore"), kind: "file", size: 7, exec: false },
      { path: at("a.txt"), kind: "file", size: 3, exec: false },
      { path: at("build"), kind: "folder" },
      { path: at("build/out.js"), kind: "file", size: 3, exec: false },
      { path: at("in"), kind: "link", target: await readlink(at("in")) },
      { path: at("out"), kind: "link", target: await readlink(at("out")) },
      { path: at("sub"), kind: "folder" },
      { path: at("sub/b.txt"), kind: "file", size: 1, exec: false },
    ]);
    expect(await new LocalWorkspace(root).tree()).toEqual(got);
  });

  it("gives a link to a file inside as a link, its target as written", async (ctx) => {
    const { root, at } = await project({ "a.txt": "a" });
    const made = await symlink("a.txt", at("to-a"), "file").then(
      () => true,
      (err: NodeJS.ErrnoException) => {
        if (err.code !== "EPERM" && err.code !== "EACCES") throw err;
        return false;
      },
    );
    if (!made) ctx.skip("this system cannot make a link to a file without more rights");
    const got = await new BoxWorkspace("box1", standIn().run, root).tree();
    expect(got).toEqual([
      { path: at("a.txt"), kind: "file", size: 1, exec: false },
      { path: at("to-a"), kind: "link", target: "a.txt" },
    ]);
    expect(await new LocalWorkspace(root).tree()).toEqual(got);
  });

  it("gives a tree of several thousand entries back whole, as the host workspace does", async () => {
    const { root } = await project({});
    // 40 folders of 99 files each: 4,000 entries.
    for (let f = 0; f < 40; f++) {
      await mkdir(path.join(root, `folder${f}`));
      await Promise.all(Array.from({ length: 99 }, (_, i) => writeFile(path.join(root, `folder${f}`, `file${i}.txt`), `${f}-${i}`)));
    }
    const fake = standIn();
    const got = await new BoxWorkspace("box1", fake.run, root).tree();
    expect(fake.calls).toHaveLength(1);
    expect(got).toHaveLength(4000);
    expect(got).toEqual(await new LocalWorkspace(root).tree());
  });

  it("does not start once stopped", async () => {
    const fake = standIn();
    await expect(new BoxWorkspace("box1", fake.run, "/work").tree(AbortSignal.abort())).rejects.toThrow("Cancelled");
    expect(fake.calls).toEqual([]);
  });
});

// Release 12b plan, step 13: the box's swap split in two (design, "Writing"), for a merge's log. The start answers with
// the new file's name and the folders it made before any byte is sent, and the caller is given that point (`named`);
// the finish is two requests, the first setting the bits, checking the bytes and giving the new file's fingerprint, the
// caller given that point (`read`), the second checking the target and the new file again and renaming. Through the
// stand-in, which proves the requests and their order; the bits themselves are shown in real Docker
// (tests/sandbox/boxWorkspace.test.ts) and on a Linux host (tests/sandbox/mergeLinux.test.ts).
describe("the box's swap in two halves", () => {
  // The helper request each call into the box sent, and "raw <way>" for each raw run.
  const requests = (calls: Call[]) =>
    calls
      .filter((c) => c.args[0] === "exec" && c.args[1] === "-i")
      .map((c) => (c.args.includes(RAW) ? `raw ${c.args[c.args.indexOf(RAW) + 1]}` : (JSON.parse(c.input!.toString("utf8")) as { request: Record<string, unknown> }).request));
  const ops = (calls: Call[]) => requests(calls).map((r) => (typeof r === "string" ? r : (r as { op: string }).op));
  // A record that keeps what it is told, as tests above keep one.
  const told = () => {
    const seen: unknown[][] = [];
    const flight: Flight = {
      started: (staged, made) => seen.push(["started", staged, made.map((m) => m.folder)]),
      wrote: (file) => seen.push(["wrote", file]),
      ended: () => seen.push(["ended"]),
    };
    return { seen, flight };
  };

  it("sends its requests in order, the new file's name back before any byte is sent, its fingerprint back before any rename", async () => {
    const { root, store, at } = await project({ "a.txt": "the lead's" });
    const fake = standIn();
    const box = new BoxWorkspace("box1", fake.run, root);
    const seen = await box.look(at("a.txt"));
    if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
    const t = told();
    const points: unknown[] = [];
    const got = await box.swapIn(
      at("a.txt"),
      await copyOf(store, "new", "merged"),
      { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } },
      {
        flight: t.flight,
        named: async (staged, made) => {
          points.push(["named", path.dirname(staged!) === root && LEFTOVER.test(path.basename(staged!)), made, ops(fake.calls), existsSync(staged!)]);
        },
        read: async (after) => {
          points.push(["read", after, ops(fake.calls), await readFile(at("a.txt"), "utf8"), t.seen.map((s) => s[0])]);
        },
      },
    );
    expect(got).toEqual({ kind: "done" });
    const wrote = t.seen.find((s) => s[0] === "wrote")![1];
    expect(points).toEqual([
      ["named", true, [], ["look", "swapStart"], false],
      ["read", { file: wrote, sha256: sha("merged"), mode: expect.any(Number) }, ["look", "swapStart", "raw in", "swapCheck"], "the lead's", ["started", "wrote"]],
    ]);
    expect(ops(fake.calls)).toEqual(["look", "swapStart", "raw in", "swapCheck", "swapEnd"]);
    expect(await readFile(at("a.txt"), "utf8")).toBe("merged");
    expect(t.seen.map((s) => s[0])).toEqual(["started", "wrote", "ended"]);
    // The second request carries the fingerprint the first gave, for its check that the new file is still that one.
    const end = requests(fake.calls).at(-1) as Record<string, unknown>;
    expect(end.staged).toMatchObject({ file: wrote, sha256: sha("merged") });
  });

  it("gives the folders it made at the first point, and a delete its points with no new file", async () => {
    const { root, store, at } = await project({ "b.txt": "to go" });
    const fake = standIn();
    const box = new BoxWorkspace("box1", fake.run, root);
    const points: unknown[] = [];
    const named = async (staged: string | undefined, made: Made[]) => {
      points.push(["named", staged === undefined ? undefined : path.dirname(staged), made.map((m) => [m.folder, existsSync(m.folder)])]);
    };
    const read = async (after: unknown) => {
      points.push(["read", after]);
    };
    expect(await box.swapIn(at("new/deeper/a.txt"), await copyOf(store, "a", "added"), {}, { named, read })).toEqual({ kind: "done" });
    const seen = await box.look(at("b.txt"));
    if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
    const before = fake.calls.length;
    expect(await box.swapIn(at("b.txt"), undefined, { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } }, { named, read })).toEqual({ kind: "done" });
    expect(points).toEqual([
      ["named", at("new/deeper"), [[at("new"), true], [at("new/deeper"), true]]],
      ["read", { file: expect.any(String), sha256: sha("added"), mode: expect.any(Number) }],
      ["named", undefined, []],
      ["read", undefined],
    ]);
    // A delete has no bytes and no new file: its start, then its finish's second request alone.
    expect(ops(fake.calls.slice(before))).toEqual(["swapStart", "swapEnd"]);
    expect(existsSync(at("b.txt"))).toBe(false);
  });

  // A stop at either point: by the caller's own failure there (its log row not written), or by its stop.
  for (const point of ["named", "read"] as const) {
    for (const how of ["fails", "is stopped"] as const) {
      it(`leaves the target untouched, the new file and the folders made named in the record, when the caller ${how} at "${point}"`, async () => {
        const { root, store, at } = await project({ "keep.txt": "kept" });
        const fake = standIn();
        const box = new BoxWorkspace("box1", fake.run, root);
        const t = told();
        const stop = new AbortController();
        let there: unknown;
        const stopHere = async () => {
          const [, staged, made] = t.seen[0] as [string, string, string[]];
          there = [
            t.seen.map((s) => s[0]),
            path.dirname(staged),
            existsSync(staged),
            made,
            made.map((m) => existsSync(m)),
            existsSync(at("new/deeper/a.txt")),
            ops(fake.calls).includes("swapEnd"),
          ];
          if (how === "fails") throw new Error("the log row could not be written");
          stop.abort();
        };
        const swapping = box.swapIn(at("new/deeper/a.txt"), await copyOf(store, "a", "added"), {}, {
          flight: t.flight,
          signal: stop.signal,
          ...(point === "named" ? { named: stopHere } : { read: stopHere }),
        });
        await expect(swapping).rejects.toThrow(how === "fails" ? "the log row could not be written" : "Cancelled");
        expect(there).toEqual([
          point === "named" ? ["started"] : ["started", "wrote"],
          at("new/deeper"),
          point === "read",
          [at("new"), at("new/deeper")],
          [true, true],
          false,
          false,
        ]);
        // Then the swap's own clean-up: no new file, no folder it made, the record closed.
        expect([existsSync(at("new")), await readdir(root), t.seen.at(-1)]).toEqual([false, ["keep.txt"], ["ended"]]);
      });
    }
  }

  it("sends the bit to set and the bit expected in its requests, and neither when it is given none", async () => {
    const { root, store, at } = await project({ "run.sh": "echo old", "plain.txt": "old" });
    const fake = standIn();
    const box = new BoxWorkspace("box1", fake.run, root);
    const look = async (p: string) => {
      const seen = await box.look(at(p));
      if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
      return seen;
    };
    const run = await look("run.sh");
    const before = fake.calls.length;
    const bytes = { ...(await copyOf(store, "new", "echo new", 0o644)), exec: true };
    // The bit the target is expected to have is the box's to compare; this PC has no bit, so the stand-in's helper
    // does not compare it.
    expect(await box.swapIn(at("run.sh"), bytes, { folder: run.folder, file: { id: run.file, sha256: run.sha256, exec: false } })).toEqual({ kind: "done" });
    const [start, , check, end] = requests(fake.calls.slice(before)) as Record<string, unknown>[];
    expect(start).toMatchObject({ op: "swapStart", bytes: { mode: 0o644, exec: true }, expect: { file: { exec: false } } });
    expect(check).toMatchObject({ op: "swapCheck" });
    // The mode the new file is given: the replaced file's, with the bit set as Tachikoma's merge sets it (apply.ts,
    // modeFor): the owner's, and the group's and others' where they may read.
    const plain = run.mode & ~0o111;
    expect(check!.mode).toBe(plain | 0o100 | ((plain & 0o044) >> 2));
    expect(end).toMatchObject({ op: "swapEnd", expect: { file: { exec: false } } });
    const txt = await look("plain.txt");
    const from = fake.calls.length;
    expect(await box.swapIn(at("plain.txt"), await copyOf(store, "new2", "new"), { folder: txt.folder, file: { id: txt.file, sha256: txt.sha256 } })).toEqual({ kind: "done" });
    const [start2, , check2] = requests(fake.calls.slice(from)) as Record<string, { exec?: unknown; file?: { exec?: unknown } }>[];
    expect([start2!.bytes!.exec, start2!.expect!.file!.exec, check2!.mode]).toEqual([undefined, undefined, txt.mode]);
  });

  // The design's "a swap whose answer was lost": the second request ran, so whether its rename was done is not known;
  // the first request changes nothing in the target, so a lost answer to it is a failure.
  it("gives a lost answer to its second request as not known, and to its first as a failure with the target untouched", async () => {
    const { root, store, at } = await project({ "a.txt": "the lead's", "b.txt": "the lead's" });
    const loses = (op: string) => {
      const inner = standIn();
      const run: DockerRun = async (args, o = {}) => {
        const got = await inner.run(args, o);
        const asked = o.input ? (JSON.parse(o.input.toString("utf8")) as { request: { op: string } }).request.op : undefined;
        return asked === op ? { code: 1, out: "", err: "Error response from daemon: container box1 is not running" } : got;
      };
      return new BoxWorkspace("box1", run, root);
    };
    const expectOf = async (p: string) => {
      const seen = await new BoxWorkspace("box1", standIn().run, root).look(at(p));
      if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
      return { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } };
    };
    expect(await loses("swapEnd").swapIn(at("a.txt"), await copyOf(store, "a", "merged"), await expectOf("a.txt"))).toEqual({
      kind: "unknown",
      error: "The file tool stopped in the box before it answered: Error response from daemon: container box1 is not running.",
    });
    expect(await readFile(at("a.txt"), "utf8")).toBe("merged");
    await expect(loses("swapCheck").swapIn(at("b.txt"), await copyOf(store, "b", "merged"), await expectOf("b.txt"))).rejects.toThrow(
      "The file tool stopped in the box before it answered: Error response from daemon: container box1 is not running.",
    );
    expect([await readFile(at("b.txt"), "utf8"), await leftovers(root)]).toEqual(["the lead's", []]);
  });

  // Step 13's review: the second request moves in only the new file the first gave back, its bytes and bits as read
  // then. A change to either in place, at the "read" point, is refused, the target left whole.
  for (const change of ["bits", "bytes, at the same size,"] as const) {
    it(`refuses a new file whose ${change} changed in place between the finish's two requests`, async () => {
      const { root, store, at } = await project({ "a.txt": "the lead's" });
      const box = new BoxWorkspace("box1", standIn().run, root);
      const seen = await box.look(at("a.txt"));
      if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
      let staged = "";
      const named = async (name: string | undefined) => void (staged = name!);
      // On Windows a mode change is the read-only flag (0o444); it is set back after, so the test's folder can go.
      const read = async () => (change === "bits" ? chmod(staged, 0o444) : writeFile(staged, "MERGED", { flag: "r+" }));
      onTestFinished(() => chmod(staged, 0o644).catch(() => undefined));
      const got = await box.swapIn(at("a.txt"), await copyOf(store, "new", "merged"), { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } }, { named, read });
      expect([got, await readFile(at("a.txt"), "utf8")]).toEqual([{ kind: "skipped", why: "staged" }, "the lead's"]);
    });
  }

  // Step 13's review: once the first request has given back the new file's identity, a stop or failure at the "read"
  // point removes that file only while it is still that one, as every other clean-up does; another put at its name is
  // left.
  it("leaves another file put at the new file's name when the caller fails at \"read\"", async () => {
    const { root, store, at } = await project({ "a.txt": "the lead's" });
    const box = new BoxWorkspace("box1", standIn().run, root);
    const seen = await box.look(at("a.txt"));
    if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
    let staged = "";
    const named = async (name: string | undefined) => void (staged = name!);
    const read = async () => {
      await writeFile(at("other.tmp"), "someone else's");
      await rename(at("other.tmp"), staged);
      throw new Error("the log row could not be written");
    };
    const swapping = box.swapIn(at("a.txt"), await copyOf(store, "new", "merged"), { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } }, { named, read });
    await expect(swapping).rejects.toThrow("the log row could not be written");
    expect([await readFile(at("a.txt"), "utf8"), await readFile(staged, "utf8")]).toEqual(["the lead's", "someone else's"]);
  });
});

// The fast-merge plan, step 2b (its section 3.2's table): the swap's own clean-up names its new file only by the
// identity the raw program's answer gave, or by its exact name, under unstage's rules, when that answer was lost; with
// no byte sent, or the name found taken, it names no file and removes only the folders it made.
describe("the box's swap's own clean-up, by what it knows of its new file", () => {
  // What the stand-in does with a call: "fail", answer an error and never run it; else run it, then `after`, then lose
  // its answer when `lose` says so.
  type Meddle = void | "fail" | { after?: () => Promise<void>; lose?: true };
  // The stand-in, told each call into the box before it runs: a helper request, or a raw run's arguments.
  function meddled(at: (call: { request?: Record<string, unknown>; raw?: string[] }) => Meddle | Promise<Meddle>) {
    const inner = standIn();
    const run: DockerRun = async (args, o = {}) => {
      if (args[0] !== "exec" || args[1] !== "-i") return inner.run(args, o);
      const rest = args.slice(args.indexOf("_") + 1);
      const call = rest[0] === RAW ? { raw: rest.slice(1) } : rest[0] === LOADER ? { request: (JSON.parse(o.input!.toString("utf8")) as { request: Record<string, unknown> }).request } : {};
      const what = await at(call);
      if (what === "fail") return { code: 1, out: "", err: NOT_RUNNING };
      const got = await inner.run(args, o);
      if (got === "missing") return got;
      await what?.after?.();
      return what?.lose ? { ...got, code: 1, out: "", err: NOT_RUNNING } : got;
    };
    return run;
  }
  const expectOf = async (box: BoxWorkspace, file: string) => {
    const seen = await box.look(file);
    if (seen.kind !== "file") throw new Error(`expected a file, got ${seen.kind}`);
    return { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } };
  };

  it("leaves a file put at the new file's name, and the folder it made that holds it, when the caller fails before any byte is sent", async () => {
    const { root, store, at } = await project({ "keep.txt": "kept" });
    const box = new BoxWorkspace("box1", standIn().run, root);
    let staged = "";
    const named = async (name: string | undefined) => {
      staged = name!;
      await writeFile(staged, "someone else's");
      throw new Error("the log row could not be written");
    };
    await expect(box.swapIn(at("new/a.txt"), await copyOf(store, "a", "added"), {}, { named })).rejects.toThrow("the log row could not be written");
    expect([path.dirname(staged), await readFile(staged, "utf8"), statSync(at("new")).isDirectory()]).toEqual([at("new"), "someone else's", true]);
  });

  it("removes the empty folder it made when the caller fails before any byte is sent", async () => {
    const { root, store, at } = await project({ "keep.txt": "kept" });
    const box = new BoxWorkspace("box1", standIn().run, root);
    const named = async () => {
      throw new Error("the log row could not be written");
    };
    await expect(box.swapIn(at("new/a.txt"), await copyOf(store, "a", "added"), {}, { named })).rejects.toThrow("the log row could not be written");
    expect([existsSync(at("new")), await readdir(root)]).toEqual([false, ["keep.txt"]]);
  });

  it("leaves a file put at the new file's name between the write's answer and a read-back that failed", async () => {
    const { root, store, at } = await project({ "a.txt": "the lead's" });
    let staged = "";
    const run = meddled(async ({ request }) => {
      if (request?.op !== "swapCheck") return;
      await writeFile(at("other.tmp"), "someone else's");
      await rename(at("other.tmp"), staged);
      return "fail";
    });
    const box = new BoxWorkspace("box1", run, root);
    const named = async (name: string | undefined) => void (staged = name!);
    await expect(box.swapIn(at("a.txt"), await copyOf(store, "new", "merged"), await expectOf(box, at("a.txt")), { named })).rejects.toThrow(NOT_RUNNING);
    expect([await readFile(at("a.txt"), "utf8"), await readFile(staged, "utf8")]).toEqual(["the lead's", "someone else's"]);
  });

  it("tells its caller the new file's identity is still known after a skip whose own removal did not work", async () => {
    const { root, store, at } = await project({ "a.txt": "the lead's" });
    const keep = path.join(store, "second-name");
    let staged = "";
    // The new bytes altered in place, so the read-back skips; a second name keeps the file through the helper's removal,
    // and is put back at the new file's name, as a removal that failed would leave it.
    const run = meddled(async ({ request }) => {
      if (request?.op !== "swapCheck") return;
      await writeFile(staged, "MERGED", { flag: "r+" });
      linkSync(staged, keep);
      return { after: () => rename(keep, staged) };
    });
    const box = new BoxWorkspace("box1", run, root);
    const known: unknown[] = [];
    const opts = { named: async (name: string | undefined) => void (staged = name!), known: (what: unknown) => void known.push(what) };
    const got = await box.swapIn(at("a.txt"), await copyOf(store, "new", "merged"), await expectOf(box, at("a.txt")), opts);
    expect([got, await readFile(at("a.txt"), "utf8"), known.at(-1)]).toEqual([{ kind: "skipped", why: "staged" }, "the lead's", { kind: "file", file: idOf(staged) }]);
  });

  it("removes the new file by its exact name when the write's answer was lost", async () => {
    const { root, store, at } = await project({ "a.txt": "the lead's" });
    const box = new BoxWorkspace("box1", meddled(({ raw }) => (raw?.[0] === "in" ? { lose: true } : undefined)), root);
    await expect(box.swapIn(at("a.txt"), await copyOf(store, "new", "merged"), await expectOf(box, at("a.txt")))).rejects.toThrow(NOT_RUNNING);
    expect([await readFile(at("a.txt"), "utf8"), await leftovers(root)]).toEqual(["the lead's", []]);
  });

  it("removes nothing through a link put on the way to the new file when the write's answer was lost", async (ctx) => {
    const { root, store, at } = await project({ "sub/a.txt": "the lead's" });
    const away = tempDir("tachi-boxbytes-away-");
    await folderLink(ctx, away, path.join(store, "probe"));
    let name = "";
    // The raw program writes the new file; then its folder is moved away and a link to another folder, holding a file of
    // the same name, put in its place; then the answer is lost.
    const run = meddled(({ raw }) => {
      if (raw?.[0] !== "in") return;
      name = path.basename(raw[1]!);
      return {
        lose: true,
        after: async () => {
          await writeFile(path.join(away, name), "someone else's");
          await rename(at("sub"), at("moved"));
          await symlink(away, at("sub"), "junction");
        },
      };
    });
    const box = new BoxWorkspace("box1", run, root);
    await expect(box.swapIn(at("sub/a.txt"), await copyOf(store, "new", "merged"), await expectOf(box, at("sub/a.txt")))).rejects.toThrow(NOT_RUNNING);
    expect([await readFile(path.join(away, name), "utf8"), await readFile(at(`moved/${name}`), "utf8")]).toEqual(["someone else's", "merged"]);
  });

  it("removes nothing when a folder is at the new file's name and the write's answer was lost", async () => {
    const { root, store, at } = await project({ "a.txt": "the lead's" });
    let staged = "";
    const run = meddled(({ raw }) => {
      if (raw?.[0] !== "in") return;
      staged = raw[1]!;
      return {
        lose: true,
        after: async () => {
          await unlink(staged);
          await mkdir(staged);
        },
      };
    });
    const box = new BoxWorkspace("box1", run, root);
    await expect(box.swapIn(at("a.txt"), await copyOf(store, "new", "merged"), await expectOf(box, at("a.txt")))).rejects.toThrow(NOT_RUNNING);
    expect([await readFile(at("a.txt"), "utf8"), statSync(staged).isDirectory()]).toEqual(["the lead's", true]);
  });

  it("leaves a file it found at the new file's name", async () => {
    const { root, store, at } = await project({ "a.txt": "the lead's" });
    let staged = "";
    const run = meddled(async ({ raw }) => {
      if (raw?.[0] !== "in") return;
      staged = raw[1]!;
      await writeFile(staged, "someone else's");
    });
    const box = new BoxWorkspace("box1", run, root);
    await expect(box.swapIn(at("a.txt"), await copyOf(store, "new", "merged"), await expectOf(box, at("a.txt")))).rejects.toMatchObject({ code: "EEXIST" });
    expect([await readFile(at("a.txt"), "utf8"), await readFile(staged, "utf8")]).toEqual(["the lead's", "someone else's"]);
  });
});

// Release 12b plan, step 25b: the batched take's stream (helper.ts, takeMany), as the tests below write one: each file
// a record in the list's order, its position first; a mark is one byte, some with a four-byte length after it.
const mark = (m: string) => Buffer.from(m, "latin1");
const sized = (m: string, n: number) => {
  const b = Buffer.alloc(5);
  b.write(m, 0, "latin1");
  b.writeUInt32BE(n, 1);
  return b;
};
const footer = (m: "F" | "X" | "E", value: unknown) => {
  const text = Buffer.from(JSON.stringify(value), "utf8");
  return Buffer.concat([sized(m, text.length), text]);
};
const piecesOf = (body: Buffer, size: number) => {
  const out: Buffer[] = [];
  for (let o = 0; o < body.length; o += size) out.push(sized("P", Math.min(size, body.length - o)), body.subarray(o, o + size));
  return out;
};
// A file's record, its bytes in pieces of `size`, and its footer (by default a made-up identity and the bytes' hash).
const fileRecord = (at: number, body: Buffer | string, foot: object = { file: `1:${at + 1}`, sha256: sha(body) }, size = 128) =>
  Buffer.concat([sized("R", at), ...piecesOf(Buffer.from(body), size), mark("Z"), footer("F", foot)]);
const skipRecord = (at: number) => Buffer.concat([sized("R", at), mark("S")]);
const END = mark("Q");
// The pieces each record of a stream holds, by position, read back from the stream.
function piecesIn(stream: Buffer): Map<number, number[]> {
  const out = new Map<number, number[]>();
  let i = 0;
  let at = -1;
  while (i < stream.length) {
    const m = String.fromCharCode(stream[i]!);
    i += 1;
    if (m === "Q" || m === "S" || m === "Z") continue;
    const n = stream.readUInt32BE(i);
    i += 4;
    if (m === "R") out.set((at = n), []);
    else if (m === "P") out.get(at)!.push(n);
    if (m !== "R") i += n;
  }
  return out;
}
// A take program of the test's own in the real one's place: it reads its input to the end, writes `stream`, then its
// answer when given one, and ends with `code`; with `hang` it is left running after the stream, as one the box never
// ended, until it is killed.
const fakeTake = (stream: Buffer, answer: object | undefined, code: number, hang = false) =>
  `process.stdin.resume().on("end",()=>process.stdout.write(Buffer.from(${JSON.stringify(stream.toString("base64"))},"base64"),()=>{` +
  (answer ? `process.stderr.write(${JSON.stringify(`${JSON.stringify(answer)}\n`)});` : "") +
  `process.exitCode=${code};${hang ? "setInterval(()=>{},1000);" : ""}}))`;
const idOf = (file: string) => {
  const st = statSync(file, { bigint: true });
  return `${st.dev}:${st.ino}`;
};
// Node's own size for a file read stream's pieces, as the host reads it for the take's limit (boxWorkspace.ts).
const ownSize = (() => {
  const probe = createReadStream(import.meta.filename);
  const n = probe.readableHighWaterMark;
  probe.destroy();
  return n;
})();
const NOT_WHOLE = "the copy did not arrive whole";
const NOT_RUNNING = "Error response from daemon: container box1 is not running";
// Whether a call is the group kill (executor.ts, killLine).
const isKill = (args: string[]) => args[0] === "exec" && args[1] !== "-i" && args.at(-1)!.startsWith("touch /tmp/tachikoma-");
// Waits, within the suite's own retry figures (tests/helpers.ts), until `ready` holds.
async function until(ready: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const limit = Date.now() + RETRY_LIMIT_MS;
  while (!(await ready())) {
    if (Date.now() > limit) throw new Error(`${what} did not happen`);
    await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
  }
}

// The host's reader of that stream, fed directly: what it finds, and what it leaves in the folder it writes into.
describe("the batched take's stream reader (release 12b plan, step 25b)", () => {
  const LIMIT = 128;
  async function feed(parts: Buffer[], count = 3) {
    const dir = tempDir("tachi-boxbytes-take-");
    const to = Array.from({ length: count }, (_, i) => path.join(dir, `f${i}`));
    const reader = new TakeReader(to, LIMIT);
    const said: string[] = [];
    for (const p of parts) said.push(await reader.add(p));
    const found = await reader.end();
    return { found, said, left: (await readdir(dir)).sort(), to };
  }
  const body = "x".repeat(LIMIT + 3); // two pieces
  const whole = Buffer.concat([fileRecord(0, ""), skipRecord(1), fileRecord(2, body), END]);

  // Its own limit: 3.4 times, the rule in vitest.config.ts, of its usual 5,056 ms on CI's Windows machine (release
  // 12c's green main CI run).
  it("gives the same files however the stream is cut, one byte at a time included", async () => {
    const want = { kind: "whole", taken: [{ kind: "file", file: "1:1", sha256: sha("") }, { kind: "skipped" }, { kind: "file", file: "1:3", sha256: sha(body) }] };
    const cuts = Array.from({ length: whole.length - 1 }, (_, k) => [whole.subarray(0, k + 1), whole.subarray(k + 1)]);
    cuts.push(Array.from(whole, (b) => Buffer.from([b])));
    for (const parts of cuts) {
      const got = await feed(parts);
      expect(got.found).toEqual(want);
      expect(got.left).toEqual(["f0", "f2"]);
      expect([await readFile(got.to[0]!, "utf8"), await readFile(got.to[2]!, "utf8")]).toEqual(["", body]);
    }
  }, 18_000);

  const broken: [string, Buffer[]][] = [
    ["one whole record left out though the end marker is there", [fileRecord(0, "a"), fileRecord(2, "c"), END]],
    ["a record sent twice", [fileRecord(0, "a"), fileRecord(0, "a"), fileRecord(1, "b"), fileRecord(2, "c"), END]],
    ["two records swapped", [fileRecord(1, "b"), fileRecord(0, "a"), fileRecord(2, "c"), END]],
    ["a footer whose hash differs from the bytes", [fileRecord(0, "a", { file: "1:1", sha256: sha("b") })]],
    ["a normal footer with no identity", [fileRecord(0, "a", { sha256: sha("a") })]],
    ["a normal footer with no hash", [fileRecord(0, "a", { file: "1:1" })]],
    ["a normal footer with a hash of the wrong form", [fileRecord(0, "a", { file: "1:1", sha256: sha("a").toUpperCase() })]],
    ["a byte after the end marker", [fileRecord(0, "a"), fileRecord(1, "b"), fileRecord(2, "c"), END, mark("Q")]],
    // Step 25b's review: a code that is not text never makes an error record a skip or a retake.
    ["an error footer in place of the pieces whose code is a number", [fileRecord(0, "a"), sized("R", 1), footer("E", { error: "ENOENT: made up", code: 2 })]],
    [
      "an error footer after the pieces whose code is a number",
      [fileRecord(0, "a"), sized("R", 1), ...piecesOf(Buffer.from("b"), 128), mark("Z"), footer("X", { error: "ENOENT: made up", code: 2 })],
    ],
    ["a record whose position is past the end of the list", [fileRecord(0, "a"), fileRecord(1, "b"), fileRecord(2, "c"), fileRecord(3, "d"), END]],
  ];
  for (const [what, parts] of broken) {
    it(`reports ${what} as a broken stream, and leaves no file of the call`, async () => {
      const got = await feed([Buffer.concat(parts)]);
      expect(got.found).toEqual({ kind: "broken" });
      expect(got.said).toEqual(["stop"]);
      expect(got.left).toEqual([]);
    });
  }

  // Each is only the head of its part: the bytes it declares never come, so the reader must refuse it from the head.
  const tooLong: [string, Buffer][] = [
    ["a piece", Buffer.concat([sized("R", 0), sized("P", LIMIT + 1)])],
    ["a footer", Buffer.concat([sized("R", 0), mark("Z"), sized("F", LIMIT + 1)])],
    ["an error footer after the pieces", Buffer.concat([sized("R", 0), mark("Z"), sized("X", LIMIT + 1)])],
    ["an error footer in place of the pieces", Buffer.concat([sized("R", 0), sized("E", LIMIT + 1)])],
  ];
  for (const [what, head] of tooLong) {
    it(`refuses ${what} declared longer than the limit before reading that many bytes`, async () => {
      const got = await feed([head]);
      expect(got.said).toEqual(["stop"]);
      expect(got.found).toEqual({ kind: "broken" });
      expect(got.left).toEqual([]);
    });
  }

  it("reports a stream that stops in the middle of a record, and one that stops between records, as short", async () => {
    const two = Buffer.concat([fileRecord(0, "a"), fileRecord(1, body)]);
    for (const parts of [[two.subarray(0, two.length - 10)], [fileRecord(0, "a")]]) {
      const got = await feed(parts);
      expect(got.found).toEqual({ kind: "short" });
      expect(got.said).toEqual(["more"]);
      expect(got.left).toEqual([]);
    }
  });

  it("removes a record's part-written file as soon as its error footer arrives", async () => {
    const dir = tempDir("tachi-boxbytes-take-");
    const to = [path.join(dir, "f0"), path.join(dir, "f1")];
    const reader = new TakeReader(to, LIMIT);
    expect(await reader.add(Buffer.concat([sized("R", 0), ...piecesOf(Buffer.from("part"), LIMIT), mark("Z")]))).toBe("more");
    expect(existsSync(to[0]!)).toBe(true);
    expect(await reader.add(footer("X", { error: "EIO: made up", code: "EIO" }))).toBe("more");
    expect(existsSync(to[0]!)).toBe(false);
    expect(await reader.end()).toEqual({ kind: "short" });
    expect(await readdir(dir)).toEqual([]);
  });

  // Step 25b's review: a file whose flush to disk fails (a full disk, say) is still closed, and then removed.
  it("closes and removes a file whose flush to disk fails, and gives that failure as the host's own", async () => {
    const dir = tempDir("tachi-boxbytes-take-");
    const to = [path.join(dir, "f0")];
    // The file handles' own sync, from one opened on a file of the test's own.
    const probe = await open(path.join(tempDir("tachi-boxbytes-probe-"), "probe"), "w");
    const handles = Object.getPrototypeOf(probe) as { sync: () => Promise<void> };
    await probe.close();
    const full = Object.assign(new Error("ENOSPC: no space left on device, fsync"), { code: "ENOSPC" });
    const closed: unknown[] = [];
    const synced: unknown[] = [];
    // Each handle's close is its own: the one whose sync fails is watched from then on.
    const sync = vi.spyOn(handles, "sync").mockImplementation(async function (this: { close: () => Promise<void> }) {
      synced.push(this);
      const close = this.close;
      this.close = () => (closed.push(this), close());
      throw full;
    });
    onTestFinished(() => sync.mockRestore());
    const reader = new TakeReader(to, LIMIT);
    await expect(reader.add(Buffer.concat([fileRecord(0, "a"), END]))).rejects.toBe(full);
    expect(await reader.end()).toEqual({ kind: "failed" });
    expect(synced).toHaveLength(1);
    expect(closed).toEqual(synced);
    expect(await readdir(dir)).toEqual([]);
  });
});

// Release 12b plan, step 25b: the batched take and look through the stand-in. What the stand-in cannot show: it answers
// the kill command without running it, so these prove the kill is sent, to the right group, and waited for, not that a
// program in a box died. That is proved by launch's test (tests/sandbox/docker.test.ts: the local program really ends)
// and the real-Docker stop test (tests/sandbox/boxWorkspace.test.ts: the program in the box really ends). A host file
// failure and a broken stream use that very same kill, so they get no real-Docker test of their own.
describe("the box's batched take and look (release 12b plan, step 25b)", () => {
  const LIMITS = { memory: 512 * 2 ** 20, cpus: 1, pids: 64 };
  const stopped = (words: string) => `The sandbox stopped working: ${words}. Shell and file tools are off until Tachikoma is launched again.`;
  // Three small files and where the take is to put them.
  async function three() {
    const p = await project({ "a.txt": "aa", "b.txt": "bb", "c.txt": "cc" });
    const names = ["a.txt", "b.txt", "c.txt"];
    return { ...p, paths: names.map(p.at), to: names.map((n) => path.join(p.store, n)) };
  }
  // A run whose kill commands wait until `release` is called, or fail when `fails`; every other call goes to `inner`.
  function heldKills(inner: DockerRun, fails = false) {
    const kills: string[][] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const run: DockerRun = async (args, o) => {
      if (!isKill(args)) return inner(args, o);
      kills.push(args);
      if (fails) return { code: 1, out: "", err: `${NOT_RUNNING}\n` };
      await held;
      return { code: 0, out: "", err: "" };
    };
    return { run, kills, release };
  }
  const settledFlag = (p: Promise<unknown>) => {
    const s = { done: false };
    p.then(
      () => (s.done = true),
      () => (s.done = true),
    );
    return s;
  };

  it("writes N files with one call into the box, each byte for byte, one of them in more than one piece", async () => {
    const bodies: Record<string, Buffer | string> = {
      "empty.txt": "",
      "endings.txt": "one\r\ntwo\nthree\r\n",
      "every.bin": Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
      "big.bin": Buffer.alloc(ownSize * 2 + 7, 5),
    };
    const { root, store, at } = await project(bodies);
    const fake = standIn();
    const names = Object.keys(bodies);
    const to = names.map((n) => path.join(store, n));
    const taken = await new BoxWorkspace("box1", fake.run, root).takeMany(names.map(at), to);
    expect(taken).toEqual(names.map((n) => ({ kind: "file", file: idOf(at(n)), sha256: sha(bodies[n]!) })));
    for (const [i, n] of names.entries()) expect(await readFile(to[i]!)).toEqual(Buffer.from(bodies[n]!));
    expect(fake.calls.filter((c) => c.args[1] === "-i")).toHaveLength(1);
    expect(fake.takes()).toHaveLength(1);
    expect(piecesIn(fake.takes()[0]!.got!).get(3)!.length).toBeGreaterThan(1);
  });

  it("gives today's words for a program that stops part way with no answer, and leaves none of the call's files", async () => {
    const { root, store, paths, to } = await three();
    const part = Buffer.concat([fileRecord(0, "aa"), sized("R", 1), ...piecesOf(Buffer.from("b"), 128)]);
    const box = new BoxWorkspace("box1", standIn({ raw: () => fakeTake(part, undefined, 1) }).run, root);
    await expect(box.takeMany(paths, to)).rejects.toThrow(/^The file tool stopped in the box before it answered: exit code 1\.$/);
    expect(await readdir(store)).toEqual([]);
  });

  it("gives the sandbox-off words for a program that stops part way when the box is gone", async () => {
    const { root, store, paths, to } = await three();
    const inner = standIn({ raw: () => fakeTake(fileRecord(0, "aa"), undefined, 1) });
    const run: DockerRun = async (args, o) => (args.includes("{{.State.Running}}") ? { code: 0, out: "false\n", err: "" } : inner.run(args, o));
    const state = new BoxState("box1", run);
    const err = (await new BoxWorkspace("box1", run, root, state).takeMany(paths, to).catch((e: Error) => e)) as Error;
    expect(err.message).toBe(stopped("the box stopped"));
    expect(state.broken).toBeDefined();
    expect(await readdir(store)).toEqual([]);
  });

  it("names the memory limit for a program that stops part way when the box's memory-kill count rose", async () => {
    const { root, store, paths, to } = await three();
    const inner = standIn({ raw: () => fakeTake(fileRecord(0, "aa"), undefined, 137) });
    const run: DockerRun = async (args, o) => (args.includes("/sys/fs/cgroup/memory.events") ? { code: 0, out: "oom_kill 1\n", err: "" } : inner.run(args, o));
    const state = new BoxState("box1", run, LIMITS);
    state.oomKills = 0;
    const err = (await new BoxWorkspace("box1", run, root, state).takeMany(paths, to).catch((e: Error) => e)) as Error;
    expect(err.message).toBe(
      'The file tool stopped in the box before it answered: it used more than the box\'s memory limit of 512m. "sandboxLimits" in settings.json changes it.',
    );
    expect(err.message).not.toContain(NOT_WHOLE);
    expect(state.broken).toBeUndefined();
    expect(await readdir(store)).toEqual([]);
  });

  it("gives the not-whole words for a program that says done after a short stream, or with a record left out", async () => {
    const { root, store, paths, to } = await three();
    const short = Buffer.concat([fileRecord(0, "aa"), fileRecord(1, "bb")]);
    const leftOut = Buffer.concat([fileRecord(0, "aa"), fileRecord(1, "bb"), END]);
    for (const stream of [short, leftOut]) {
      const box = new BoxWorkspace("box1", standIn({ raw: () => fakeTake(stream, { done: true }, 0) }).run, root);
      await expect(box.takeMany(paths, to)).rejects.toThrow(/^the copy did not arrive whole$/);
      expect(await readdir(store)).toEqual([]);
    }
  });

  it("gives the not-whole words for a broken stream though the program was then killed and never answered", async () => {
    const { root, store, paths, to } = await three();
    const fake = standIn({ raw: () => fakeTake(Buffer.concat([fileRecord(1, "bb"), fileRecord(0, "aa")]), undefined, 0, true) });
    await expect(new BoxWorkspace("box1", fake.run, root).takeMany(paths, to)).rejects.toThrow(/^the copy did not arrive whole$/);
    expect(fake.calls.filter((c) => isKill(c.args))).toHaveLength(1);
    expect(await readdir(store)).toEqual([]);
  });

  it("gives a read error the program reported, before any byte and after some, with its code", async () => {
    const { root, store, paths, to } = await three();
    const failure = { error: "EIO: i/o error, read", code: "EIO" };
    const before = Buffer.concat([fileRecord(0, "aa"), sized("R", 1), footer("E", failure)]);
    const after = Buffer.concat([fileRecord(0, "aa"), sized("R", 1), ...piecesOf(Buffer.from("b"), 128), mark("Z"), footer("X", failure)]);
    for (const stream of [before, after]) {
      const box = new BoxWorkspace("box1", standIn({ raw: () => fakeTake(stream, failure, 1) }).run, root);
      await expect(box.takeMany(paths, to)).rejects.toMatchObject({ message: failure.error, code: "EIO" });
      expect(await readdir(store)).toEqual([]);
    }
  });

  it("waits for the kill after a host file fails part way, gives the host's error, removes what it wrote, and leaves the box on", async () => {
    const { root, store, paths, to } = await three();
    await writeFile(to[2]!, "already here");
    const kill = heldKills(standIn().run);
    const state = new BoxState("box1", kill.run);
    const taking = new BoxWorkspace("box1", kill.run, root, state).takeMany(paths, to);
    const flag = settledFlag(taking);
    await until(() => kill.kills.length === 1, "the kill");
    expect(flag.done).toBe(false);
    kill.release();
    await expect(taking).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readdir(store)).toEqual(["c.txt"]);
    expect(await readFile(to[2]!, "utf8")).toBe("already here");
    expect(state.broken).toBeUndefined();
  });

  describe("when the kill cannot reach the box", () => {
    it("after a stop, says the stop could not reach the box and turns the sandbox off", async () => {
      const { root, store, paths, to } = await three();
      let begin!: () => void;
      const begun = new Promise<void>((resolve) => (begin = resolve));
      const kill = heldKills(standIn({ raw: () => (begin(), fakeTake(fileRecord(0, "aa"), undefined, 0, true)) }).run, true);
      const state = new BoxState("box1", kill.run);
      const stop = new AbortController();
      onTestFinished(() => stop.abort());
      const taking = new BoxWorkspace("box1", kill.run, root, state).takeMany(paths, to, stop.signal);
      await begun;
      stop.abort();
      await expect(taking).rejects.toThrow(stopped(`The stop could not reach the box (${NOT_RUNNING})`));
      expect(state.broken).toBeDefined();
      expect(await readdir(store)).toEqual([]);
    });

    it("after a host file failure, adds that to the host's error and leaves the box on", async () => {
      const { root, store, paths, to } = await three();
      await writeFile(to[2]!, "already here");
      const kill = heldKills(standIn().run, true);
      const state = new BoxState("box1", kill.run);
      const err = (await new BoxWorkspace("box1", kill.run, root, state).takeMany(paths, to).catch((e: NodeJS.ErrnoException) => e)) as NodeJS.ErrnoException;
      expect(err.code).toBe("EEXIST");
      expect(err.message).toMatch(new RegExp(`^EEXIST: .*\\. The stop could not reach the box \\(${NOT_RUNNING}\\)$`));
      expect(state.broken).toBeUndefined();
      expect(await readdir(store)).toEqual(["c.txt"]);
    });

    it("after a broken stream, adds that to the not-whole words and leaves the box on", async () => {
      const { root, store, paths, to } = await three();
      const kill = heldKills(standIn({ raw: () => fakeTake(Buffer.concat([fileRecord(1, "bb")]), undefined, 0, true) }).run, true);
      const state = new BoxState("box1", kill.run);
      await expect(new BoxWorkspace("box1", kill.run, root, state).takeMany(paths, to)).rejects.toThrow(
        new RegExp(`^the copy did not arrive whole\\. The stop could not reach the box \\(${NOT_RUNNING}\\)$`),
      );
      expect(state.broken).toBeUndefined();
      expect(await readdir(store)).toEqual([]);
    });
  });

  it("ends as Cancelled on a stop during the stream, the kill sent, and leaves none of the call's files", async () => {
    const { root, store, paths, to } = await three();
    const fake = standIn({ raw: () => fakeTake(fileRecord(0, "aa"), undefined, 0, true) });
    const stop = new AbortController();
    onTestFinished(() => stop.abort());
    const taking = new BoxWorkspace("box1", fake.run, root).takeMany(paths, to, stop.signal);
    await until(() => existsSync(to[0]!), "the first file");
    stop.abort();
    await expect(taking).rejects.toThrow(/^Cancelled$/);
    expect(fake.calls.filter((c) => isKill(c.args))).toHaveLength(1);
    expect(await readdir(store)).toEqual([]);
  });

  it("waits for the kill of a stop that comes as the program ends, and ends as Cancelled with none of the call's files", async () => {
    const { root, store, paths, to } = await three();
    const stop = new AbortController();
    const inner = standIn();
    // The stop comes once the program has ended, before its result is handed back.
    const atEnd: DockerRun = async (args, o) => {
      const got = await inner.run(args, o);
      if (args.includes(TAKE)) stop.abort();
      return got;
    };
    const kill = heldKills(atEnd);
    const taking = new BoxWorkspace("box1", kill.run, root).takeMany(paths, to, stop.signal);
    const flag = settledFlag(taking);
    await until(() => kill.kills.length === 1, "the kill");
    expect(flag.done).toBe(false);
    kill.release();
    await expect(taking).rejects.toThrow(/^Cancelled$/);
    expect(await readdir(store)).toEqual([]);
  });

  describe("the batched look's reply", () => {
    // A reply changed by `change`, the box otherwise as the stand-in runs it.
    const changed = (change: (answers: Record<string, unknown>[]) => unknown) =>
      standIn({ answer: (r, out) => (r.op === "lookMany" ? JSON.stringify({ ok: change((JSON.parse(out) as { ok: Record<string, unknown>[] }).ok) }) : out) });
    const replies: [string, (a: Record<string, unknown>[]) => unknown][] = [
      ["not a list", (a) => ({ ...a })],
      ["one answer short", (a) => a.slice(0, -1)],
      ["positions that do not match the request", (a) => a.map((x, i) => ({ ...x, position: a.length - 1 - i }))],
      ["a file with no hash", (a) => a.map((x, i) => (i === 0 ? { ...x, sha256: undefined } : x))],
      ["a file whose permission bits are not a whole number", (a) => a.map((x, i) => (i === 0 ? { ...x, mode: 1.5 } : x))],
      ["a file whose permission bits are out of range", (a) => a.map((x, i) => (i === 0 ? { ...x, mode: 0o1000 } : x))],
      ["an error whose code is a number", (a) => a.map((x, i) => (i === 0 ? { position: 0, kind: "error", error: "ENOENT: made up", code: 2 } : x))],
    ];
    for (const [what, change] of replies) {
      it(`takes a reply with ${what} as no answer, using nothing of it`, async () => {
        const { root, paths } = await three();
        await expect(new BoxWorkspace("box1", changed(change).run, root).lookMany(paths.slice(0, 2))).rejects.toThrow(
          /^The file tool stopped in the box before it answered: exit code 0\.$/,
        );
      });
    }

    it("gives a well-formed error for its path only, the others their answers", async () => {
      const { root, paths } = await three();
      for (const code of ["ENOENT", "EACCES"]) {
        const failed = { position: 1, kind: "error", error: `${code}: made up`, code };
        const got = await new BoxWorkspace("box1", changed((a) => a.map((x, i) => (i === 1 ? failed : x))).run, root).lookMany(paths);
        expect(got).toEqual([
          { kind: "file", real: expect.any(String), folder: expect.any(String), file: idOf(paths[0]!), names: 1, sha256: sha("aa"), mode: expect.any(Number) },
          { kind: "error", error: `${code}: made up`, code },
          { kind: "file", real: expect.any(String), folder: expect.any(String), file: idOf(paths[2]!), names: 1, sha256: sha("cc"), mode: expect.any(Number) },
        ]);
      }
    });

    it("gives for each path what the single look gives it, in one call", async () => {
      const { root, at } = await project({ "a.txt": "aa", "sub/b.txt": "b" });
      const fake = standIn();
      const box = new BoxWorkspace("box1", fake.run, root);
      const paths = [at("a.txt"), at("none.txt"), at("sub"), at("sub/b.txt")];
      const got = await box.lookMany(paths);
      expect(fake.calls).toHaveLength(1);
      expect(got).toEqual(await Promise.all(paths.map((p) => box.look(p))));
    });
  });
});

// The fast-merge plan, step 4: the box's batched swap, one call for every file's start, one call for every file's check,
// and one finish, a conversation in one call, the caller's "go" sent for each file once the caller has had its
// fingerprint; since release 12d (plan, step 7) the bytes in one call too, a stream, each file's record sent once the
// box has answered the one before. Through the host's Node, as above, with a kill that ends the call's own program;
// `boxed`'s hooks hold a job's program, cut its run, lose an answer, or change one.
describe("the box's batched swap", () => {
  type Before = void | { lose?: true; after?: () => Promise<void> };
  type Hooks = {
    // Told each call into the box before it runs, by its job (a helper request's op, "raw in", a framed call's job by
    // its header, "finish" for the finish's): `lose` runs it and loses its answer, after running `after`; `after` alone
    // runs once it has ended.
    before?: (job: string, args: string[]) => Before | Promise<Before>;
    // That job's program held before its `nth` such file call until the test's "go" file is there; the runner ends the
    // call once it is held, as a client gone with its program still alive.
    hold?: { job: string; call: "rename" | "mkdir" | "rmdir"; nth: number };
    // The finish's run ended at file `at`'s answer: after handing it on, or keeping it back (its rename already made).
    cut?: { at: number; answer: boolean };
    // A helper job's answer, or a finish answer line, changed.
    answer?: (job: string, out: string) => string;
    line?: (line: string) => string;
    // The kill waits for `releaseKill`; or fails, as an unreachable box's does.
    killHeld?: true;
    killFails?: true;
    // The box's own state, as `docker inspect` gives it: not running once this says so.
    running?: () => boolean;
    // The bytes call (putMany): `record`, told each file's position as its record starts on its way in, before the
    // program gets it, and given `say`, which hands the host a line as if from the program; `answer`, each answer line
    // from the program before the host gets it, changed (more lines may follow it), or kept back (undefined), the call
    // then ended as a client gone.
    put?: { record?: (position: number, say: (line: string) => Promise<unknown>) => void | Promise<void>; answer?: (line: string) => string | undefined };
    // Code run in a job's program before the program's own.
    program?: (job: string) => string | undefined;
  };
  // A framed call's job (TALK), the request's op in its header, which is its first piece, read before the call runs;
  // its pieces then given on as they come, the header first, a stop handed straight to the caller's own (release 12d
  // plan, step 7: the finish and the bytes call are both framed calls).
  async function talking(feed: AsyncIterable<Buffer>): Promise<{ op: string; feed: AsyncIterable<Buffer> }> {
    const pieces = feed[Symbol.asyncIterator]();
    const first = await pieces.next();
    const header = first.done ? undefined : first.value;
    const op = header ? String((JSON.parse(header.subarray(4).toString("utf8")) as { request: { op: string } }).request.op) : "";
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
    return { op, feed: { [Symbol.asyncIterator]: () => rest } };
  }
  function boxed(hooks: Hooks = {}) {
    const inner = standIn();
    const events: string[] = [];
    const children = new Map<string, AbortController>();
    const flags = tempDir("tachi-boxbytes-hold-");
    const held = path.join(flags, "held");
    const go = path.join(flags, "go");
    let releaseKill!: () => void;
    const killGate = new Promise<void>((resolve) => (releaseKill = resolve));
    // The P pieces of each bytes call's records, by position.
    const pieces = new Map<number, number>();
    // Once the box is gone (`vanish`): it is said not to run, every program it started is ended, a call so ended answers
    // as Docker does for a box that is gone, and a kill cannot reach it.
    let gone = false;
    // A held program the test did not end is ended with it, never let go.
    onTestFinished(() => {
      for (const c of children.values()) c.abort();
    });
    const holding = (h: NonNullable<Hooks["hold"]>) =>
      `{const f=require("node:fs"),p=f.promises,real=p.${h.call};let n=0;p.${h.call}=async(...a)=>{if(++n===${h.nth}){f.writeFileSync(${JSON.stringify(held)},"");` +
      `while(!f.existsSync(${JSON.stringify(go)}))await new Promise((r)=>setTimeout(r,${RETRY_PAUSE_MS}))}return real.apply(p,a)}}`;
    const run: DockerRun = async (args, o = {}) => {
      if (args.includes("{{.State.Running}}") && (gone || hooks.running?.() === false)) return { code: 0, out: "false\n", err: "" };
      if (args[0] !== "exec") return inner.run(args, o);
      if (args[1] !== "-i") {
        events.push("kill");
        if (hooks.killHeld) await killGate;
        if (hooks.killFails || gone) {
          events.push("kill failed");
          return { code: 1, out: "", err: `${NOT_RUNNING}\n` };
        }
        const group = /touch (\S+)\.stop/.exec(args.at(-1)!)?.[1];
        if (group) children.get(group)?.abort();
        events.push("killed");
        return { code: 0, out: "", err: "" };
      }
      const at = args.indexOf("_") + 1;
      const rest = args.slice(at);
      // A framed call's place in the events kept from its start, named once its header is read.
      const slot = rest[0] === TALK && o.feed ? events.push("talk") - 1 : -1;
      const talk = rest[0] === TALK && o.feed ? await talking(o.feed) : undefined;
      const job = rest[0] === RAW
        ? `raw ${rest[1]}`
        : talk
          ? talk.op === "finishMany"
            ? "finish"
            : talk.op
          : rest[0] === LOADER
            ? (JSON.parse(o.input!.toString("utf8")) as { request: { op: string } }).request.op
            : "other";
      if (slot >= 0) events[slot] = job;
      else events.push(job);
      const what = await hooks.before?.(job, rest.slice(1));
      const group = /> (\/tmp\/tachikoma-[0-9a-f-]+);/.exec(args[5] ?? "")?.[1];
      const own = new AbortController();
      if (group) children.set(group, own);
      const signal = o.signal ? AbortSignal.any([o.signal, own.signal]) : own.signal;
      const hold = hooks.hold?.job === job ? hooks.hold : undefined;
      let ending!: (err: Error) => void;
      const ended = new Promise<never>((_resolve, reject) => (ending = reject));
      ended.catch(() => undefined);
      let cut = false;
      const end = () => {
        cut = true;
        ending(new Error("the client went away"));
      };
      // The finish's input: each "go" noted as it reaches the program; nothing more once the run is cut.
      const goes =
        talk &&
        job === "finish" &&
        (async function* (pieces: AsyncIterable<Buffer>) {
          for await (const piece of pieces) {
            if (cut) return;
            if (piece[0] === 0x7b) events.push(`go ${(JSON.parse(piece.toString("utf8")) as { go: number }).go}`);
            yield piece;
          }
        })(talk.feed);
      // The bytes call's input: each record's start noted, and told to `put.record`, as it reaches the program, and its
      // pieces counted; nothing more once the run is cut. A stop before the input's end is noted ("fed stopped"), and
      // handed straight on.
      const say = (line: string) => o.read!(Buffer.from(`${line}\n`));
      const records = (from: AsyncIterable<Buffer>): AsyncIterable<Buffer> => {
        const it = from[Symbol.asyncIterator]();
        let header = true;
        let record = -1;
        let over = false;
        const next = async (): Promise<IteratorResult<Buffer, undefined>> => {
          const n = await it.next();
          over ||= !!n.done;
          if (n.done || cut) return { value: undefined, done: true };
          if (!header && n.value.length === 5 && n.value[0] === 0x52) {
            record = n.value.readUInt32BE(1);
            events.push(`record ${record}`);
            await hooks.put?.record?.(record, say);
          } else if (!header && n.value[0] === 0x50) pieces.set(record, (pieces.get(record) ?? 0) + 1);
          header = false;
          return n;
        };
        return {
          [Symbol.asyncIterator]: () => ({
            next,
            return: async () => {
              if (!over) events.push("fed stopped");
              await it.return?.();
              return { value: undefined, done: true };
            },
          }),
        };
      };
      const feed = goes || (talk && records(talk.feed));
      // The bytes call's answers, line by line, handed on, changed or kept back.
      let said = "";
      const answers =
        o.read &&
        job === "putMany" &&
        (async (piece: Buffer) => {
          said += piece.toString("utf8");
          for (let nl = said.indexOf("\n"); nl >= 0 && !cut; nl = said.indexOf("\n")) {
            const line = said.slice(0, nl);
            said = said.slice(nl + 1);
            const given = hooks.put?.answer ? hooks.put.answer(line) : line;
            if (given === undefined) end();
            else if ((await o.read!(Buffer.from(`${given}\n`))) === "stop") return "stop" as const;
          }
          return "more" as const;
        });
      // The finish's answers, line by line, handed on, changed or kept back.
      let lines = "";
      const finishing =
        o.read &&
        job === "finish" &&
        (async (piece: Buffer) => {
          lines += piece.toString("utf8");
          for (let nl = lines.indexOf("\n"); nl >= 0 && !cut; nl = lines.indexOf("\n")) {
            const line = hooks.line ? hooks.line(lines.slice(0, nl)) : lines.slice(0, nl);
            lines = lines.slice(nl + 1);
            const cutHere = hooks.cut !== undefined && (JSON.parse(line) as { position?: number }).position === hooks.cut.at;
            if (!cutHere || hooks.cut!.answer) await o.read!(Buffer.from(`${line}\n`));
            if (cutHere) end();
          }
          return "more" as const;
        });
      const read = answers || finishing;
      const program = (hold ? holding(hold) : "") + (hooks.program?.(job) ?? "") + rest[0]!;
      const running = inner.run([...args.slice(0, at), program, ...rest.slice(1)], { ...o, signal, ...(feed && { feed }), ...(read && { read }) });
      running.catch(() => undefined);
      if (hold) {
        void until(() => existsSync(held), "the hold").then(
          () => {
            events.push("held");
            end();
          },
          () => undefined,
        );
      }
      const got = await Promise.race([running, ended]).catch((err: unknown) => {
        if (gone) return "gone" as const;
        throw err;
      });
      if (got === "gone") return { code: 1, out: "", err: NOT_RUNNING };
      if (got === "missing") return got;
      await what?.after?.();
      if (what?.lose) return { ...got, code: 1, out: "", err: NOT_RUNNING };
      return hooks.answer && rest[0] === LOADER ? { ...got, out: hooks.answer(job, got.out) } : got;
    };
    const vanish = () => {
      gone = true;
      for (const c of children.values()) c.abort();
    };
    return {
      run,
      events,
      pieces,
      vanish,
      releaseKill,
      letGo: () => writeFile(go, ""),
      jobs: () => events.filter((e) => !/^(raw|go|kill|held|named|known|read|moved|unknown|record|fed)/.test(e)),
    };
  }
  // What a merge's look gives a swap to expect, as merge.ts's expectOf (the bit aside).
  const expectOf = async (box: BoxWorkspace, abs: string) => {
    const seen = await box.look(abs);
    return seen.kind === "file" ? { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256 } } : seen.kind === "absent" && seen.folder !== undefined ? { folder: seen.folder } : {};
  };
  // The caller's points, each noted in `events`, what each told kept; `also` runs after the note.
  function points(events: string[], also: Partial<ManyPoints> = {}) {
    const said = { started: undefined as { staged?: string; made: Made[] }[] | undefined, known: new Map<number, ManyKnown[]>(), read: new Map<number, unknown>() };
    const p: ManyPoints = {
      named: async (started) => {
        events.push("named");
        said.started = started;
        await also.named?.(started);
      },
      known: async (k, what) => {
        events.push(`known ${k} ${what.kind}`);
        said.known.set(k, [...(said.known.get(k) ?? []), what]);
        await also.known?.(k, what);
      },
      read: async (k, staged) => {
        events.push(`read ${k}`);
        said.read.set(k, staged);
        await also.read?.(k, staged);
      },
      moved: async (k) => {
        events.push(`moved ${k}`);
        await also.moved?.(k);
      },
      ...(also.unknown && {
        unknown: async (k: number, error: string) => {
          events.push(`unknown ${k}`);
          return also.unknown!(k, error);
        },
      }),
    };
    return { p, said };
  }
  // Files already there, each to be replaced by new bytes (`body`).
  async function replacing(hooks: Hooks = {}, names = ["a.txt", "b.txt", "c.txt"], body: (name: string) => string | Buffer = (n) => `new ${n}`) {
    const proj = await project(Object.fromEntries(names.map((n) => [n, `old ${n}`])));
    const b = boxed(hooks);
    const box = new BoxWorkspace("box1", b.run, proj.root);
    const files = [];
    for (const n of names) files.push({ abs: proj.at(n), bytes: await copyOf(proj.store, n.replaceAll("/", "-"), body(n)), expect: await expectOf(box, proj.at(n)) });
    b.events.length = 0;
    const now = async () => Promise.all(names.map((n) => readFile(proj.at(n), "utf8")));
    return { ...proj, b, box, files, now };
  }
  const settledFlag = (p: Promise<unknown>) => {
    const s = { done: false };
    p.then(
      () => (s.done = true),
      () => (s.done = true),
    );
    return s;
  };
  const NO_ANSWER = "The file tool stopped in the box before it answered";
  const offWords = stopped(`The stop could not reach the box (${NOT_RUNNING})`);
  const pause = () => new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
  // Release 12d plan, step 7: the bytes call's sources opened for real, each through a handle of its own, by its name in
  // the store; each step noted in `log` ("open b.txt", "opened b.txt", "read b.txt", "close b.txt", "closed b.txt") and
  // the bytes read counted; `shut`, whether every source opened is closed. `hold` may make a step wait, told the step
  // and how many of that step there have been, this one included. Given to the swap as its test hook in place of opening
  // each source file.
  function sourcesOf(hold: (step: string, count: number) => Promise<void> | undefined = () => undefined) {
    const log: string[] = [];
    const bytes = new Map<string, number>();
    const step = async (what: string) => {
      log.push(what);
      await hold(what, log.filter((l) => l === what).length);
    };
    const opener = async (from: string): Promise<PutSource> => {
      const name = path.basename(from);
      await step(`open ${name}`);
      const handle = await open(from, "r");
      log.push(`opened ${name}`);
      return {
        read: async (buffer, offset, length, position) => {
          await step(`read ${name}`);
          const got = await handle.read(buffer, offset, length, position);
          bytes.set(name, (bytes.get(name) ?? 0) + got.bytesRead);
          return got;
        },
        close: async () => {
          await step(`close ${name}`);
          await handle.close();
          log.push(`closed ${name}`);
        },
      };
    };
    const count = (what: string) => log.filter((l) => l === what).length;
    // Whether every source opened has been closed.
    const shut = () => log.every((l) => !l.startsWith("opened ") || count(`closed ${l.slice(7)}`) === count(l));
    return { open: opener, log, read: (name: string) => bytes.get(name) ?? 0, count, shut };
  }
  // Something the test lets go of when it chooses.
  function gate() {
    let open!: () => void;
    const held = new Promise<void>((resolve) => (open = resolve));
    return { held, open };
  }
  // Code put before the bytes call's program (`program`, for the job "putMany"). `exitAt`: it ends with `code`, writing
  // nothing, once `flag` is there, looked for every RETRY_PAUSE_MS, never keeping the program alive itself. `afterMade`:
  // once its first made answer is written (or, with `drop`, in its place), `err` on its error output, then its end with
  // `code`. `heldAt`: it reads
  // nothing until `flag` is there, sleeping RETRY_PAUSE_MS between looks. `fault`: node:fs's promise open patched for
  // the new file whose name holds `match`: "create" fails its create (EACCES), "write" its second write (ENOSPC), and
  // "write, no identity" that write and its stat too (EIO).
  const exitAt = (flag: string, code = 1) =>
    `{const f=require("node:fs");setInterval(()=>{if(f.existsSync(${JSON.stringify(flag)}))process.exit(${code})},${RETRY_PAUSE_MS}).unref()}`;
  const afterMade = (code: number, err = "", drop = false) => {
    const then = err ? `process.stderr.write(${JSON.stringify(err)},end)` : "end()";
    return (
      `{const w=process.stdout.write.bind(process.stdout),end=()=>process.exit(${code});process.stdout.write=(d,...r)=>String(d).includes('"kind":"made"')?` +
      `${drop ? then : `w(d,()=>${then})`}:w(d,...r)}`
    );
  };
  const heldAt = (flag: string) =>
    `{const f=require("node:fs"),s=new Int32Array(new SharedArrayBuffer(4));while(!f.existsSync(${JSON.stringify(flag)}))Atomics.wait(s,0,0,${RETRY_PAUSE_MS})}`;
  const fault = (match: string, how: "create" | "write" | "write, no identity") =>
    `{const p=require("node:fs").promises,real=p.open,m=${JSON.stringify(match)},no=(m,code)=>Object.assign(new Error(m),{code});p.open=async(...a)=>{` +
    `if(!String(a[0]).includes(m))return real.apply(p,a);` +
    (how === "create"
      ? `throw no("EACCES: permission denied, open '"+a[0]+"'","EACCES")}}`
      : `const h=await real.apply(p,a),w=h.write.bind(h);let n=0;h.write=async(...b)=>{if(++n>1)throw no("ENOSPC: no space left on device, write","ENOSPC");return w(...b)};` +
        (how === "write, no identity" ? `h.stat=async()=>{throw no("EIO: i/o error, fstat","EIO")};` : "") +
        "return h}}");
  const forPut = (code: string) => (job: string) => (job === "putMany" ? code : undefined);

  it("sends start many, one bytes call, check many and the finish in order, every name back before any byte", async () => {
    const { root, store, at } = await project({ "keep.txt": "old", "gone.txt": "bye" });
    const b = boxed();
    const box = new BoxWorkspace("box1", b.run, root);
    const files = [
      { abs: at("new/a.txt"), bytes: await copyOf(store, "a", "added a"), expect: {} },
      { abs: at("keep.txt"), bytes: await copyOf(store, "k", "kept, new"), expect: await expectOf(box, at("keep.txt")) },
      { abs: at("gone.txt"), expect: await expectOf(box, at("gone.txt")) },
      { abs: at("new/b.txt"), bytes: await copyOf(store, "b", "added b"), expect: {} },
    ];
    b.events.length = 0;
    const { p, said } = points(b.events);
    expect(await box.swapMany(files, p)).toEqual({ kind: "done" });
    // The bytes call's records by their own positions, the files with bytes alone: 0, 1 and 2 for files 0, 1 and 3.
    expect(b.events).toEqual([
      "startMany",
      "named",
      "putMany",
      ...[
        [0, 0],
        [1, 1],
        [3, 2],
      ].flatMap(([k, w]) => [`known ${k} lost`, `record ${w}`, `known ${k} file`]),
      "checkMany",
      "finish",
      ...[0, 1, 2, 3].flatMap((k) => [`read ${k}`, `go ${k}`, `moved ${k}`]),
    ]);
    expect([0, 1, 2, 3].map((k) => (said.read.get(k) as { sha256?: string } | undefined)?.sha256)).toEqual([sha("added a"), sha("kept, new"), undefined, sha("added b")]);
    expect(said.started!.map((s) => [s.staged === undefined ? undefined : path.dirname(s.staged), s.made.map((m) => m.folder)])).toEqual([
      [at("new"), [at("new")]],
      [root, []],
      [undefined, []],
      [at("new"), []],
    ]);
    expect([await readFile(at("new/a.txt"), "utf8"), await readFile(at("keep.txt"), "utf8"), existsSync(at("gone.txt")), await readFile(at("new/b.txt"), "utf8")]).toEqual([
      "added a",
      "kept, new",
      false,
      "added b",
    ]);
    expect([await leftovers(root), await leftovers(at("new"))]).toEqual([[], []]);
  });

  it("sends a list of deletes as start many and the finish alone", async () => {
    const { root, at } = await project({ "a.txt": "a", "b.txt": "b" });
    const b = boxed();
    const box = new BoxWorkspace("box1", b.run, root);
    const files = [
      { abs: at("a.txt"), expect: await expectOf(box, at("a.txt")) },
      { abs: at("b.txt"), expect: await expectOf(box, at("b.txt")) },
    ];
    b.events.length = 0;
    expect(await box.swapMany(files, {})).toEqual({ kind: "done" });
    expect(b.jobs()).toEqual(["startMany", "finish"]);
    expect([existsSync(at("a.txt")), existsSync(at("b.txt"))]).toEqual([false, false]);
  });

  it("makes the same calls for a short list and a longer one, the bytes included", async () => {
    const short = await replacing({}, ["a.txt", "b.txt"]);
    expect(await short.box.swapMany(short.files, {})).toEqual({ kind: "done" });
    const long = await replacing({}, ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt", "f.txt"]);
    expect(await long.box.swapMany(long.files, {})).toEqual({ kind: "done" });
    expect(long.b.jobs()).toEqual(short.b.jobs());
    expect(short.b.jobs()).toEqual(["startMany", "putMany", "checkMany", "finish"]);
    // No raw run at all; each file one record in the one bytes call.
    expect([short.b.events, long.b.events].map((e) => e.filter((x) => x.startsWith("raw")).length)).toEqual([0, 0]);
    expect([short.b.events, long.b.events].map((e) => e.filter((x) => x.startsWith("record")).length)).toEqual([2, 6]);
  });

  it("lands an empty file, CRLF and LF text, every byte value, a file in more than one piece and a file whose pieces start with the byte {, byte for byte, deletes in between", async () => {
    const { root, store, at } = await project({ "gone1.txt": "bye", "gone2.txt": "bye too" });
    const b = boxed();
    const box = new BoxWorkspace("box1", b.run, root);
    // More than one piece each: the pieces are at most the take's size (boxWorkspace.ts, takeLimit), Node's own.
    const bodies: [string, Buffer | undefined][] = [
      ["empty.txt", Buffer.alloc(0)],
      ["gone1.txt", undefined],
      ["endings.txt", Buffer.from("one\r\ntwo\nthree\r\n")],
      ["every.bin", Buffer.from(Array.from({ length: 256 }, (_, i) => i))],
      ["gone2.txt", undefined],
      ["big.bin", Buffer.from(Array.from({ length: ownSize * 2 + 7 }, (_, i) => (i * 7) % 256))],
      ["brace.bin", Buffer.alloc(ownSize * 2 + 3, 0x7b)],
    ];
    const files = [];
    for (const [n, body] of bodies) files.push({ abs: at(n), ...(body && { bytes: await copyOf(store, n, body) }), expect: await expectOf(box, at(n)) });
    b.events.length = 0;
    const { p, said } = points(b.events);
    expect(await box.swapMany(files, p)).toEqual({ kind: "done" });
    for (const [n, body] of bodies) expect(body ? await readFile(at(n)) : existsSync(at(n)), n).toEqual(body ?? false);
    // Each file with bytes told by its own position, its wire position counting only those.
    const withBytes = [0, 2, 3, 5, 6];
    expect([...said.known.keys()]).toEqual(withBytes);
    for (const k of withBytes) expect(said.known.get(k)!.at(-1), String(k)).toEqual({ kind: "file", file: expect.any(String), sha256: sha(bodies[k]![1]!) });
    expect(b.events.filter((e) => e.startsWith("record"))).toEqual([0, 1, 2, 3, 4].map((w) => `record ${w}`));
    expect([b.pieces.get(3)! > 1, b.pieces.get(4)! > 1]).toEqual([true, true]);
    expect(await leftovers(root)).toEqual([]);
  });

  it("awaits the caller's point for each answer before the next file's record is sent", async () => {
    const r = await replacing();
    const held = gate();
    const { p } = points(r.b.events, {
      known: async (k, what) => {
        if (k !== 0 || what.kind !== "file") return;
        await held.held;
        r.b.events.push("known 0 returned");
      },
    });
    const swapping = r.box.swapMany(r.files, p);
    await until(() => r.b.events.includes("known 0 file"), "file 0's answer");
    await pause();
    expect(r.b.events.some((e) => e === "record 1" || e === "known 1 lost")).toBe(false);
    held.open();
    expect(await swapping).toEqual({ kind: "done" });
    expect(r.b.events.indexOf("known 0 returned")).toBeLessThan(r.b.events.indexOf("known 1 lost"));
    expect(r.b.events.indexOf("known 1 lost")).toBeLessThan(r.b.events.indexOf("record 1"));
  });

  it("skips at its position a target replaced before start many, moving nothing, the caller told every name", async () => {
    const r = await replacing();
    await writeFile(r.at("other.tmp"), "old b.txt");
    await rename(r.at("other.tmp"), r.at("b.txt"));
    const { p, said } = points(r.b.events);
    expect(await r.box.swapMany(r.files, p)).toEqual({ kind: "skipped", position: 1, why: "replaced" });
    expect(r.b.jobs()).toEqual(["startMany"]);
    expect(said.started!.map((s) => LEFTOVER.test(path.basename(s.staged!)))).toEqual([true]);
    expect([await r.now(), said.known.size]).toEqual([["old a.txt", "old b.txt", "old c.txt"], 0]);
  });

  it("skips at its position a new file whose bytes were altered before check many, moving nothing", async () => {
    const r = await replacing();
    const { p, said } = points(r.b.events, {
      known: (k, what) => {
        if (k === 1 && what.kind === "file") writeFileSync(said.started![1]!.staged!, "NEW b.txt", { flag: "r+" });
      },
    });
    expect(await r.box.swapMany(r.files, p)).toEqual({ kind: "skipped", position: 1, why: "staged" });
    expect(r.b.jobs()).toEqual(["startMany", "putMany", "checkMany"]);
    expect(await r.now()).toEqual(["old a.txt", "old b.txt", "old c.txt"]);
    expect([0, 1, 2].map((k) => said.known.get(k)!.map((w) => w.kind))).toEqual([
      ["lost", "file"],
      ["lost", "file"],
      ["lost", "file"],
    ]);
  });

  it("a source changed after the check ends the swap at that file with today's skip, its identity told first, nothing moved, no later file sent", async () => {
    const r = await replacing();
    await writeFile(r.files[1]!.bytes.from, "the writer changed it");
    const { p, said } = points(r.b.events);
    expect(await r.box.swapMany(r.files, p)).toEqual({ kind: "skipped", position: 1, why: "staged" });
    expect(r.b.jobs()).toEqual(["startMany", "putMany"]);
    expect(said.known.get(1)).toEqual([{ kind: "lost" }, { kind: "file", file: idOf(said.started![1]!.staged!), sha256: sha("the writer changed it"), failed: true }]);
    expect([said.known.get(2), r.b.events.includes("record 2")]).toEqual([undefined, false]);
    expect(await r.now()).toEqual(["old a.txt", "old b.txt", "old c.txt"]);
  });

  it("moves the files before a target changed between check many and its own go, and not it or those after it", async () => {
    const r = await replacing();
    const { p } = points(r.b.events, {
      read: async (k) => {
        if (k === 1) await writeFile(r.at("b.txt"), "the user's");
      },
    });
    expect(await r.box.swapMany(r.files, p)).toEqual({ kind: "skipped", position: 1, why: "changed" });
    expect(await r.now()).toEqual(["new a.txt", "the user's", "old c.txt"]);
    expect(r.b.events.filter((e) => e.startsWith("moved"))).toEqual(["moved 0"]);
  });

  const meddles: [string, (staged: string, at: (p: string) => string) => Promise<void> | void, string][] = [
    [
      "a new file replaced by another with the same bytes",
      async (staged, at) => {
        await writeFile(at("other.tmp"), "new src/a.txt");
        await rename(at("other.tmp"), staged);
      },
      "staged",
    ],
    [
      "a parent folder replaced",
      async (_staged, at) => {
        await rename(at("src"), at("moved"));
        await mkdir(at("src"));
        await writeFile(at("src/a.txt"), "old src/a.txt");
      },
      "folder",
    ],
    ["a target given a second name", (_staged, at) => linkSync(at("src/a.txt"), at("second.txt")), "names"],
  ];
  for (const [what, meddle, why] of meddles) {
    it(`skips ${what} at its go, as the one-file swap does`, async () => {
      const r = await replacing({}, ["src/a.txt"]);
      const { p, said } = points(r.b.events, { read: async () => meddle(said.started![0]!.staged!, r.at) });
      expect(await r.box.swapMany(r.files, p)).toEqual({ kind: "skipped", position: 0, why });
      expect(await readFile(r.at("src/a.txt"), "utf8")).toBe("old src/a.txt");
    });
  }

  for (const answer of [true, false]) {
    it(`leaves only the files answered done moved when the runner cuts the finish ${answer ? "after a file's answer" : "after a file's rename, before its answer"}`, async () => {
      const r = await replacing({ cut: { at: 1, answer }, killHeld: true });
      const { p } = points(r.b.events);
      const swapping = r.box.swapMany(r.files, p);
      const flag = settledFlag(swapping);
      await until(() => r.b.events.includes("kill"), "the kill");
      expect(flag.done).toBe(false);
      r.b.releaseKill();
      expect(await swapping).toEqual({ kind: "unknown", position: answer ? 2 : 1, error: expect.stringContaining(NO_ANSWER) });
      expect(r.b.events.filter((e) => e.startsWith("moved"))).toEqual(answer ? ["moved 0", "moved 1"] : ["moved 0"]);
      expect(await r.now()).toEqual(["new a.txt", "new b.txt", "old c.txt"]);
      expect(r.b.events.slice(-2)).toEqual(["kill", "killed"]);
    });
  }

  // The fast-merge plan, answer 18: a finish whose answer for a file was lost asks the caller, once the kill has run,
  // whether that file moved; if it did, one more finish call writes the files after it.
  describe("a finish whose answer for a file was lost, the caller asked whether it moved", () => {
    const finishOn = (events: string[]) => events.slice(events.indexOf("finish")).filter((e) => e !== "kill");

    it("opens one more finish call for the files after it when the caller says it moved, their names, bytes and read-backs reused", async () => {
      const r = await replacing({ cut: { at: 1, answer: false } });
      const asked: [number, string][] = [];
      const { p, said } = points(r.b.events, {
        unknown: async (k, error) => {
          asked.push([k, error]);
          return true;
        },
      });
      expect(await r.box.swapMany(r.files, p)).toEqual({ kind: "done" });
      expect(asked).toEqual([[1, expect.stringContaining(NO_ANSWER)]]);
      expect(finishOn(r.b.events)).toEqual(["finish", "read 0", "go 0", "moved 0", "read 1", "go 1", "killed", "unknown 1", "moved 1", "finish", "read 2", "go 0", "moved 2"]);
      expect(r.b.jobs()).toEqual(["startMany", "putMany", "checkMany", "finish", "finish"]);
      expect(r.b.events.filter((e) => e.startsWith("record")).length).toBe(3);
      expect((said.read.get(2) as { sha256: string }).sha256).toBe(sha("new c.txt"));
      // What is known of each name is what the bytes told, nothing more after the first finish.
      expect([0, 1, 2].map((k) => said.known.get(k)!.map((w) => w.kind))).toEqual([
        ["lost", "file"],
        ["lost", "file"],
        ["lost", "file"],
      ]);
      expect(r.b.events.slice(r.b.events.indexOf("finish")).filter((e) => e.startsWith("known"))).toEqual([]);
      expect([await r.now(), await leftovers(r.root)]).toEqual([["new a.txt", "new b.txt", "new c.txt"], []]);
    });

    it("gives the finish not known at that file when the caller says it did not move, with no more finish call", async () => {
      const r = await replacing({ hold: { job: "finish", call: "rename", nth: 2 } });
      const { p } = points(r.b.events, { unknown: async () => false });
      expect(await r.box.swapMany(r.files, p)).toMatchObject({ kind: "unknown", position: 1, error: expect.stringContaining(NO_ANSWER) });
      expect(r.b.events.filter((e) => /^(moved|unknown)/.test(e))).toEqual(["moved 0", "unknown 1"]);
      expect(r.b.jobs()).toEqual(["startMany", "putMany", "checkMany", "finish"]);
      expect(await r.now()).toEqual(["new a.txt", "old b.txt", "old c.txt"]);
    });

    it("asks again when the second finish call's own answer for a file is lost", async () => {
      const r = await replacing({ cut: { at: 1, answer: false } }, ["a.txt", "b.txt", "c.txt", "d.txt"]);
      const asked: number[] = [];
      const { p } = points(r.b.events, {
        unknown: async (k) => {
          asked.push(k);
          return k === 1;
        },
      });
      // The second call holds c.txt and d.txt, at its own positions 0 and 1, so the cut at 1 falls on d.txt.
      expect(await r.box.swapMany(r.files, p)).toMatchObject({ kind: "unknown", position: 3, error: expect.stringContaining(NO_ANSWER) });
      expect(asked).toEqual([1, 3]);
      expect(r.b.events.filter((e) => e.startsWith("moved"))).toEqual(["moved 0", "moved 1", "moved 2"]);
      expect(r.b.jobs()).toEqual(["startMany", "putMany", "checkMany", "finish", "finish"]);
      expect(r.b.events.slice(-2)).toEqual(["killed", "unknown 3"]);
    });

    it("asks the caller only once the kill has run, and never when the kill fails, the sandbox then off", async () => {
      const r = await replacing({ cut: { at: 1, answer: false }, killHeld: true });
      const { p } = points(r.b.events, { unknown: async () => true });
      const swapping = r.box.swapMany(r.files, p);
      const flag = settledFlag(swapping);
      await until(() => r.b.events.includes("kill"), "the kill");
      await pause();
      expect([flag.done, r.b.events.some((e) => e.startsWith("unknown"))]).toEqual([false, false]);
      r.b.releaseKill();
      expect(await swapping).toEqual({ kind: "done" });
      expect(r.b.events.indexOf("killed")).toBeLessThan(r.b.events.indexOf("unknown 1"));

      const off = await replacing({ cut: { at: 1, answer: false }, killFails: true });
      const two = points(off.b.events, { unknown: async () => true });
      await expect(off.box.swapMany(off.files, two.p)).rejects.toThrow(offWords);
      expect(off.b.events.some((e) => e.startsWith("unknown"))).toBe(false);
      expect(off.b.events.slice(off.b.events.indexOf("kill failed") + 1)).toEqual([]);
      const before = off.b.events.length;
      await expect(off.box.look(off.at("a.txt"))).rejects.toThrow(offWords);
      expect([off.b.events.length, off.box.stopped]).toEqual([before, true]);
    });
  });

  describe("with the client gone and its program still alive", () => {
    it("gives the finish not known at that file only once the kill has answered, and the file is never renamed", async () => {
      const r = await replacing({ hold: { job: "finish", call: "rename", nth: 2 }, killHeld: true });
      const { p } = points(r.b.events);
      const swapping = r.box.swapMany(r.files, p);
      const flag = settledFlag(swapping);
      await until(() => r.b.events.includes("kill"), "the kill");
      expect(r.b.events).toContain("held");
      expect(flag.done).toBe(false);
      r.b.releaseKill();
      expect(await swapping).toMatchObject({ kind: "unknown", position: 1 });
      await r.b.letGo();
      await pause();
      expect(await r.now()).toEqual(["new a.txt", "old b.txt", "old c.txt"]);
    });

    it("turns the sandbox off when the finish's kill fails, looking at nothing after it", async () => {
      const r = await replacing({ hold: { job: "finish", call: "rename", nth: 2 }, killFails: true });
      const { p } = points(r.b.events);
      await expect(r.box.swapMany(r.files, p)).rejects.toThrow(offWords);
      expect(r.b.events.slice(r.b.events.indexOf("kill failed") + 1)).toEqual([]);
      const before = r.b.events.length;
      await expect(r.box.look(r.at("a.txt"))).rejects.toThrow(offWords);
      expect([r.b.events.length, r.box.stopped]).toEqual([before, true]);
    });

    it("gives start many lost only once the kill has answered, and the held start makes nothing more", async () => {
      const { root, store, at } = await project({ "keep.txt": "k" });
      const b = boxed({ hold: { job: "startMany", call: "mkdir", nth: 2 }, killHeld: true });
      const box = new BoxWorkspace("box1", b.run, root);
      const files = [
        { abs: at("one/a.txt"), bytes: await copyOf(store, "a", "a"), expect: {} },
        { abs: at("two/b.txt"), bytes: await copyOf(store, "b", "b"), expect: {} },
      ];
      const { p, said } = points(b.events);
      const swapping = box.swapMany(files, p);
      const flag = settledFlag(swapping);
      await until(() => b.events.includes("kill"), "the kill");
      expect(flag.done).toBe(false);
      b.releaseKill();
      expect(await swapping).toMatchObject({ kind: "startLost", error: expect.stringContaining(NO_ANSWER) });
      expect(said.started).toBeUndefined();
      await b.letGo();
      await pause();
      expect([existsSync(at("one")), existsSync(at("two"))]).toEqual([true, false]);
    });

    it("turns the sandbox off when start many's kill fails, sending nothing after it", async () => {
      const { root, store, at } = await project({ "keep.txt": "k" });
      const b = boxed({ hold: { job: "startMany", call: "mkdir", nth: 2 }, killFails: true });
      const box = new BoxWorkspace("box1", b.run, root);
      const files = [
        { abs: at("one/a.txt"), bytes: await copyOf(store, "a", "a"), expect: {} },
        { abs: at("two/b.txt"), bytes: await copyOf(store, "b", "b"), expect: {} },
      ];
      await expect(box.swapMany(files, {})).rejects.toThrow(offWords);
      const before = b.events.length;
      await expect(box.look(at("keep.txt"))).rejects.toThrow(offWords);
      expect(b.events.length).toBe(before);
    });

    it("fails the removal of folders by path only once the kill has answered, and the held removal removes nothing", async () => {
      const { root, at } = await project({ "keep.txt": "k" });
      await mkdir(at("made/deeper"), { recursive: true });
      const b = boxed({ hold: { job: "unmakeMany", call: "rmdir", nth: 1 }, killHeld: true });
      const box = new BoxWorkspace("box1", b.run, root);
      const removing = box.unmakeMany([{ path: at("made/deeper/a.txt"), missing: at("made") }]);
      const flag = settledFlag(removing);
      await until(() => b.events.includes("kill"), "the kill");
      expect(flag.done).toBe(false);
      b.releaseKill();
      await expect(removing).rejects.toThrow(NO_ANSWER);
      await b.letGo();
      await pause();
      expect(existsSync(at("made/deeper"))).toBe(true);
    });

    it("turns the sandbox off when the removal's kill fails, sending nothing after it", async () => {
      const { root, at } = await project({ "keep.txt": "k" });
      await mkdir(at("made/deeper"), { recursive: true });
      const b = boxed({ hold: { job: "unmakeMany", call: "rmdir", nth: 1 }, killFails: true });
      const box = new BoxWorkspace("box1", b.run, root);
      await expect(box.unmakeMany([{ path: at("made/deeper/a.txt"), missing: at("made") }])).rejects.toThrow(offWords);
      const before = b.events.length;
      await expect(box.look(at("keep.txt"))).rejects.toThrow(offWords);
      expect(b.events.length).toBe(before);
    });
  });

  it("removes folders by path through the box, deepest first, an empty folder only", async () => {
    const { root, at } = await project({ "full/f/other.txt": "o" });
    await mkdir(at("made/deeper"), { recursive: true });
    const box = new BoxWorkspace("box1", boxed().run, root);
    await box.unmakeMany([
      { path: at("made/deeper/a.txt"), missing: at("made") },
      { path: at("full/f/b.txt"), missing: at("full") },
    ]);
    expect([existsSync(at("made")), existsSync(at("full/f/other.txt"))]).toEqual([false, true]);
  });

  it("a name the box refuses at once, with a large file still to send: told sent and then taken, taken the last state told, the swap failing with the box's answer and not the no-answer words, the file there untouched, later names never sent, the source closed", async () => {
    // Large enough that the host has much of it left once the box stops reading: 64 of this Node's read pieces.
    const big = Buffer.alloc(ownSize * 64, 0x61);
    const r = await replacing({}, undefined, (n) => (n === "b.txt" ? big : `new ${n}`));
    const src = sourcesOf();
    let names: { staged?: string }[] = [];
    const { p, said } = points(r.b.events, {
      named: async (started) => {
        names = started;
        await writeFile(started[1]!.staged!, "someone's 1");
        await writeFile(started[2]!.staged!, "someone's 2");
      },
    });
    expect(await r.box.swapMany(r.files, p, { open: src.open })).toEqual({ kind: "failed", position: 1, error: `EEXIST: file already exists, open '${names[1]!.staged}'` });
    expect([0, 1, 2].map((k) => said.known.get(k))).toEqual([
      [{ kind: "lost" }, { kind: "file", file: idOf(names[0]!.staged!), sha256: sha("new a.txt") }],
      [{ kind: "lost" }, { kind: "taken" }],
      undefined,
    ]);
    expect(await Promise.all([1, 2].map((k) => readFile(names[k]!.staged!, "utf8")))).toEqual(["someone's 1", "someone's 2"]);
    expect([src.count("closed b.txt"), src.read("b.txt") < big.length, src.count("open c.txt"), r.b.events.includes("record 2")]).toEqual([1, true, 0, false]);
    expect(r.b.jobs()).toEqual(["startMany", "putMany"]);
    expect(await r.now()).toEqual(["old a.txt", "old b.txt", "old c.txt"]);
  });

  it("a write failing in the box with much of the file still to send: told as failed with its identity, the swap failed there, the source closed", async () => {
    const big = Buffer.alloc(ownSize * 64, 0x62);
    const r = await replacing({ program: forPut(fault("b.txt.tachikoma-restore", "write")) }, undefined, (n) => (n === "b.txt" ? big : `new ${n}`));
    const src = sourcesOf();
    const { p, said } = points(r.b.events);
    expect(await r.box.swapMany(r.files, p, { open: src.open })).toEqual({ kind: "failed", position: 1, error: "ENOSPC: no space left on device, write" });
    expect(said.known.get(1)).toEqual([{ kind: "lost" }, { kind: "file", file: idOf(said.started![1]!.staged!), failed: true }]);
    expect([said.known.get(2), src.count("closed b.txt"), src.read("b.txt") < big.length]).toEqual([undefined, 1, true]);
    expect(await r.now()).toEqual(["old a.txt", "old b.txt", "old c.txt"]);
  });

  it("a write failing in the box that gives no identity: told sent, then failed with no identity; no file is named by identity; the swap failed there; later names never sent", async () => {
    const big = Buffer.alloc(ownSize * 64, 0x63);
    const r = await replacing({ program: forPut(fault("b.txt.tachikoma-restore", "write, no identity")) }, undefined, (n) => (n === "b.txt" ? big : `new ${n}`));
    const { p, said } = points(r.b.events);
    expect(await r.box.swapMany(r.files, p)).toEqual({ kind: "failed", position: 1, error: "ENOSPC: no space left on device, write" });
    expect(said.known.get(1)).toEqual([{ kind: "lost" }, { kind: "lost", failed: true }]);
    expect([said.known.get(2), r.b.events.includes("record 2")]).toEqual([undefined, false]);
    expect(await r.now()).toEqual(["old a.txt", "old b.txt", "old c.txt"]);
  });

  it("a create failing for another reason: the name stays sent, the swap fails with the box's error, later names never sent", async () => {
    const r = await replacing({ program: forPut(fault("b.txt.tachikoma-restore", "create")) });
    const { p, said } = points(r.b.events);
    const out = await r.box.swapMany(r.files, p);
    expect(out).toEqual({ kind: "failed", position: 1, error: `EACCES: permission denied, open '${said.started![1]!.staged}'` });
    expect([said.known.get(1), said.known.get(2), existsSync(said.started![1]!.staged!)]).toEqual([[{ kind: "lost" }], undefined, false]);
    expect(await r.now()).toEqual(["old a.txt", "old b.txt", "old c.txt"]);
  });

  it("a call that ends cleanly after the first of several files, the program saying done, is not done: the swap fails, the later names never sent", async () => {
    const r = await replacing({ program: forPut(afterMade(0, '{"done":true}\n')) });
    const { p, said } = points(r.b.events);
    expect(await r.box.swapMany(r.files, p)).toEqual({ kind: "failed", position: 1, error: `${NO_ANSWER}: {"done":true} (exit code 0).` });
    // The second file's record may or may not have gone before the program's end was seen; never its answer.
    expect([undefined, [{ kind: "lost" }]]).toContainEqual(said.known.get(1));
    expect([said.known.get(2), r.b.jobs()]).toEqual([undefined, ["startMany", "putMany"]]);
    expect(await r.now()).toEqual(["old a.txt", "old b.txt", "old c.txt"]);
    // Nor is every file sent every file written: one file sent whole, its answer never given, the program saying done.
    const one = await replacing({ program: forPut(afterMade(0, '{"done":true}\n', true)) }, ["a.txt"]);
    const told = points(one.b.events);
    expect(await one.box.swapMany(one.files, told.p)).toEqual({ kind: "failed", position: 0, error: `${NO_ANSWER}: {"done":true} (exit code 0).` });
    expect([told.said.known.get(0), await one.now()]).toEqual([[{ kind: "lost" }], ["old a.txt"]]);
  });

  it("a source that fails part way: the call returns only once the kill is answered, the files made so far told by identity, later names never sent", async () => {
    const r = await replacing({ killHeld: true });
    // A folder opens for reading here, and its read fails (tried on the PC Tachikoma was built on, 2026-12-20).
    const folder = path.join(r.store, "a-folder");
    await mkdir(folder);
    r.files[1] = { ...r.files[1]!, bytes: { ...r.files[1]!.bytes, from: folder } };
    const { p, said } = points(r.b.events);
    const swapping = r.box.swapMany(r.files, p);
    const s = settledFlag(swapping);
    await until(() => r.b.events.includes("kill"), "the kill");
    await pause();
    expect(s.done).toBe(false);
    r.b.releaseKill();
    expect(await swapping).toEqual({ kind: "failed", position: 1, error: "EISDIR: illegal operation on a directory, read" });
    expect([0, 1, 2].map((k) => said.known.get(k))).toEqual([[{ kind: "lost" }, { kind: "file", file: idOf(said.started![0]!.staged!), sha256: sha("new a.txt") }], [{ kind: "lost" }], undefined]);
    expect(r.b.events.includes("record 2")).toBe(false);
  });

  it("the program ending early with its own error and a nonzero exit gives both the message and the exit code", async () => {
    const r = await replacing({ program: forPut(afterMade(3, '{"error":"made up","code":"EIO"}\n')) });
    const src = sourcesOf();
    const { p } = points(r.b.events);
    expect(await r.box.swapMany(r.files, p, { open: src.open })).toEqual({ kind: "failed", position: 1, error: "made up (exit code 3)" });
    expect(src.shut()).toBe(true);
  });

  it("the program ending with other error output and a nonzero exit gives both", async () => {
    const r = await replacing({ program: forPut(afterMade(2, "something else\n")) });
    const src = sourcesOf();
    const { p } = points(r.b.events);
    expect(await r.box.swapMany(r.files, p, { open: src.open })).toEqual({ kind: "failed", position: 1, error: `${NO_ANSWER}: something else (exit code 2).` });
    expect(src.shut()).toBe(true);
  });

  describe("stops the bytes call and closes its source", () => {
    // The program's end, from the test: once `flag` is there (exitAt).
    const ending = async () => {
      const flag = path.join(tempDir("tachi-boxbytes-exit-"), "exit");
      const r = await replacing({ program: forPut(exitAt(flag)) });
      return { r, exit: () => writeFile(flag, "") };
    };

    it("the program exits while a source open is pending", async () => {
      const { r, exit } = await ending();
      const g = gate();
      const src = sourcesOf((step) => (step === "open a.txt" ? g.held : undefined));
      const { p, said } = points(r.b.events);
      const swapping = r.box.swapMany(r.files, p, { open: src.open });
      const s = settledFlag(swapping);
      await until(() => src.log.includes("open a.txt"), "the first open");
      await exit();
      await until(() => r.b.events.includes("killed"), "the kill");
      await pause();
      expect(s.done).toBe(false);
      g.open();
      expect(await swapping).toEqual({ kind: "failed", position: 0, error: `${NO_ANSWER}: exit code 1.` });
      expect([src.log, said.known.size]).toEqual([["open a.txt", "opened a.txt", "close a.txt", "closed a.txt"], 0]);
    });

    it("the program exits while a source read is blocked", async () => {
      const { r, exit } = await ending();
      const g = gate();
      onTestFinished(() => g.open());
      const src = sourcesOf((step) => (step === "read b.txt" ? g.held : undefined));
      const { p, said } = points(r.b.events);
      const swapping = r.box.swapMany(r.files, p, { open: src.open });
      await until(() => src.log.includes("read b.txt"), "the blocked read");
      await exit();
      // The read is never let go: the stop does not wait for it.
      expect(await swapping).toEqual({ kind: "failed", position: 1, error: `${NO_ANSWER}: exit code 1.` });
      expect(src.log.slice(src.log.indexOf("read b.txt"))).toEqual(["read b.txt", "close b.txt", "closed b.txt"]);
      expect([said.known.get(1), said.known.get(2)]).toEqual([[{ kind: "lost" }], undefined]);
    });

    it("the program exits between files, while the next source is being made ready", async () => {
      const { r, exit } = await ending();
      const held = gate();
      const src = sourcesOf();
      const { p, said } = points(r.b.events, {
        known: async (k, what) => {
          if (k === 0 && what.kind === "file") await held.held;
        },
      });
      const swapping = r.box.swapMany(r.files, p, { open: src.open });
      await until(() => r.b.events.includes("known 0 file"), "the first file's answer");
      await exit();
      // The host has seen the program's end: its input is no longer asked for.
      await until(() => r.b.events.includes("fed stopped"), "the input's stop");
      held.open();
      expect(await swapping).toEqual({ kind: "failed", position: 1, error: `${NO_ANSWER}: exit code 1.` });
      expect([src.count("open b.txt"), said.known.get(1), src.shut()]).toEqual([0, undefined, true]);
    });

    it("a source whose close is delayed: the swap does not return before it has closed", async () => {
      const { r, exit } = await ending();
      const g = gate();
      const src = sourcesOf((step) => (step === "close b.txt" ? g.held : undefined));
      const { p } = points(r.b.events);
      const swapping = r.box.swapMany(r.files, p, { open: src.open });
      const s = settledFlag(swapping);
      await until(() => src.log.includes("close b.txt"), "the delayed close");
      await exit();
      await until(() => r.b.events.includes("killed"), "the kill");
      await pause();
      expect([s.done, src.count("closed b.txt")]).toEqual([false, 0]);
      g.open();
      expect(await swapping).toEqual({ kind: "failed", position: 1, error: `${NO_ANSWER}: exit code 1.` });
      expect(src.count("closed b.txt")).toBe(1);
    });
  });

  it("a program that stops part way gives today's words; the sandbox-off words when the box is gone; the memory limit when the memory-kill count rose", async () => {
    const today = await replacing({ program: forPut(afterMade(1)) });
    expect(await today.box.swapMany(today.files, points(today.b.events).p)).toEqual({ kind: "failed", position: 1, error: `${NO_ANSWER}: exit code 1.` });
    expect(today.box.stopped).toBe(false);

    let down = false;
    const gone = await replacing({
      before: (job) => {
        if (job !== "putMany") return;
        down = true;
        return { lose: true };
      },
      running: () => !down,
    });
    await expect(gone.box.swapMany(gone.files, points(gone.b.events).p)).rejects.toThrow(stopped(NOT_RUNNING));
    const before = gone.b.events.length;
    await expect(gone.box.look(gone.at("a.txt"))).rejects.toThrow(stopped(NOT_RUNNING));
    expect([gone.b.events.length, gone.box.stopped, await gone.now()]).toEqual([before, true, ["old a.txt", "old b.txt", "old c.txt"]]);

    // The box's memory-kill count read as 1 after 0 before (as the take's test does).
    const { root, store, at } = await project({ "a.txt": "old a.txt", "b.txt": "old b.txt" });
    const b = boxed({ program: forPut(afterMade(137)) });
    const run: DockerRun = async (args, o) => (args.includes("/sys/fs/cgroup/memory.events") ? { code: 0, out: "oom_kill 1\n", err: "" } : b.run(args, o));
    const state = new BoxState("box1", run, { memory: 512 * 2 ** 20, cpus: 1, pids: 64 });
    state.oomKills = 0;
    const box = new BoxWorkspace("box1", run, root, state);
    const files = [];
    for (const n of ["a.txt", "b.txt"]) files.push({ abs: at(n), bytes: await copyOf(store, n, `new ${n}`), expect: await expectOf(box, at(n)) });
    expect(await box.swapMany(files, points(b.events).p)).toEqual({
      kind: "failed",
      position: 1,
      error: 'The file tool stopped in the box before it answered: it used more than the box\'s memory limit of 512m. "sandboxLimits" in settings.json changes it.',
    });
    expect(state.broken).toBeUndefined();
  });

  it("a file whose answer was lost is told sent, and what is at its name is left by the swap", async () => {
    let names: { staged?: string }[] = [];
    const r = await replacing({
      put: {
        answer: (line) => {
          if (!line.includes('"position":0')) return line;
          writeFileSync(names[0]!.staged!, "someone's");
          return undefined;
        },
      },
    });
    const { p, said } = points(r.b.events, { named: async (started) => void (names = started) });
    expect(await r.box.swapMany(r.files, p)).toEqual({ kind: "failed", position: 0, error: `${NO_ANSWER}: the client went away.` });
    expect([0, 1, 2].map((k) => said.known.get(k))).toEqual([[{ kind: "lost" }], undefined, undefined]);
    expect(await readFile(names[0]!.staged!, "utf8")).toBe("someone's");
  });

  it("turns the sandbox off when the bytes call's kill fails, sending nothing after it", async () => {
    const r = await replacing({ killFails: true, put: { answer: (line) => (line.includes('"position":0') ? '{"position":0,"kind":"made"}' : line) } });
    const { p, said } = points(r.b.events);
    await expect(r.box.swapMany(r.files, p)).rejects.toThrow(offWords);
    expect([said.known.get(0), said.known.get(1), r.b.events.includes("record 1"), r.b.jobs()]).toEqual([[{ kind: "lost" }], undefined, false, ["startMany", "putMany"]]);
    const before = r.b.events.length;
    await expect(r.box.look(r.at("a.txt"))).rejects.toThrow(offWords);
    expect([r.b.events.length, r.box.stopped, await r.now()]).toEqual([before, true, ["old a.txt", "old b.txt", "old c.txt"]]);
  });

  it("a malformed or repeated answer, a made answer before the end mark, and an answer after the last are no answer", async () => {
    const at = (position: number) => (line: string) => line.includes(`"position":${position}`);
    const cases: [string, Hooks["put"], number | undefined][] = [
      ["malformed", { answer: (line) => (at(0)(line) ? line.replace(/"sha256":"[0-9a-f]+"/, '"sha256":"not a hash"') : line) }, 0],
      ["repeated", { answer: (line) => (at(0)(line) ? `${line}\n${line}` : line) }, 1],
      ["before the end mark", { record: async (k, say) => void (k === 0 && (await say(JSON.stringify({ position: 0, kind: "made", file: "1:2", sha256: sha("new a.txt") })))) }, 0],
      ["after the last", { answer: (line) => (at(2)(line) ? `${line}\n${line.replace('"position":2', '"position":3')}` : line) }, undefined],
    ];
    for (const [name, put, position] of cases) {
      const r = await replacing({ put });
      const out = await r.box.swapMany(r.files, points(r.b.events).p);
      expect(out, name).toEqual({ kind: "failed", ...(position !== undefined && { position }), error: expect.stringMatching(new RegExp(`^${NO_ANSWER}: `)) });
      expect([r.b.jobs(), await r.now()], name).toEqual([["startMany", "putMany"], ["old a.txt", "old b.txt", "old c.txt"]]);
    }
  });

  // Its own limit: 3.4 times, the rule in vitest.config.ts, of its usual 9.4 s on CI's Windows machine (PR #39's second
  // CI run, 16,154 ms, over that run's median slowdown of 1.72 times against release 12c's green run).
  it("holds while the box does not read and while a source read is blocked, sending nothing more, and goes on when released", async () => {
    const flag = path.join(tempDir("tachi-boxbytes-read-"), "read");
    // Far more than a pipe holds: 64 of this Node's read pieces.
    const big = Buffer.alloc(ownSize * 64, 0x64);
    const r = await replacing({ program: forPut(heldAt(flag)) }, undefined, (n) => (n === "a.txt" ? big : `new ${n}`));
    const g = gate();
    const src = sourcesOf((step) => (step === "read b.txt" ? g.held : undefined));
    const { p, said } = points(r.b.events);
    const swapping = r.box.swapMany(r.files, p, { open: src.open });
    const s = settledFlag(swapping);
    // The header alone may fill the pipe (it holds the helper's code), so the first record may not have gone yet.
    await until(() => r.b.events.includes("putMany"), "the bytes call");
    await pause();
    expect([src.read("a.txt") < big.length, r.b.events.includes("record 1"), s.done]).toEqual([true, false, false]);
    expect([undefined, [{ kind: "lost" }]]).toContainEqual(said.known.get(0));
    await writeFile(flag, "");
    await until(() => src.log.includes("read b.txt"), "the blocked read");
    await pause();
    expect([said.known.get(1), r.b.events.includes("record 2"), s.done]).toEqual([[{ kind: "lost" }], false, false]);
    g.open();
    expect(await swapping).toEqual({ kind: "done" });
    expect(await readFile(r.at("a.txt"))).toEqual(big);
    expect(await r.now().then((t) => t.slice(1))).toEqual(["new b.txt", "new c.txt"]);
  }, 32_000);

  it("the box gone under a blocked stream gives the sandbox-off words", async () => {
    const flag = path.join(tempDir("tachi-boxbytes-never-"), "never");
    const r = await replacing({ program: forPut(heldAt(flag)) });
    const { p } = points(r.b.events);
    const swapping = r.box.swapMany(r.files, p);
    await until(() => r.b.events.includes("putMany"), "the bytes call");
    await pause();
    r.b.vanish();
    await expect(swapping).rejects.toThrow(offWords);
    expect([r.box.stopped, r.b.events.includes("record 1")]).toEqual([true, false]);
  });

  it("tells the caller a file skipped in check many whose own removal did not work still has its identity known", async () => {
    const keep = path.join(tempDir("tachi-boxbytes-keep-"), "second-name");
    let names: { staged?: string }[] = [];
    const r = await replacing({
      before: (job) => {
        if (job !== "checkMany") return;
        // The new bytes altered in place, so the check skips; a second name keeps the file through the helper's removal,
        // and is put back at its name, as a removal that failed would leave it.
        const staged = names[0]!.staged!;
        writeFileSync(staged, "NEW a.txt", { flag: "r+" });
        linkSync(staged, keep);
        return { after: () => rename(keep, staged) };
      },
    });
    const { p, said } = points(r.b.events, { named: async (started) => void (names = started) });
    expect(await r.box.swapMany(r.files, p)).toEqual({ kind: "skipped", position: 0, why: "staged" });
    expect(said.known.get(0)!.at(-1)).toEqual({ kind: "file", file: idOf(names[0]!.staged!), sha256: sha("new a.txt") });
  });

  it("puts each folder the starts made in exactly one file's list, none that was there before, and no lists when start many's answer is lost", async () => {
    const { root, store, at } = await project({ "old/keep.txt": "k" });
    const b = boxed();
    const box = new BoxWorkspace("box1", b.run, root);
    const added = ["new/a.txt", "new/b.txt", "deep/x/y/c.txt", "deep/x/d.txt", "old/e.txt"];
    const files = [];
    for (const n of added) files.push({ abs: at(n), bytes: await copyOf(store, n.replaceAll("/", "-"), n), expect: await expectOf(box, at(n)) });
    const { p, said } = points(b.events);
    expect(await box.swapMany(files, p)).toEqual({ kind: "done" });
    expect(said.started!.map((s) => s.made.map((m) => m.folder))).toEqual([[at("new")], [], [at("deep"), at("deep/x"), at("deep/x/y")], [], []]);
    // A lost answer: no lists, and the outcome says so.
    const lost = await project({ "keep.txt": "k" });
    const b2 = boxed({ answer: (job, out) => (job === "startMany" ? "" : out) });
    const box2 = new BoxWorkspace("box1", b2.run, lost.root);
    const two = points(b2.events);
    expect(await box2.swapMany([{ abs: lost.at("n/a.txt"), bytes: await copyOf(lost.store, "a", "a"), expect: {} }], two.p)).toMatchObject({ kind: "startLost" });
    expect(two.said.started).toBeUndefined();
  });

  for (const point of ["named", "read 0", "read 1", "moved 0", "moved 1"] as const) {
    it(`stops at the caller's failure at "${point}": only the files answered done before it moved, the program ended first`, async () => {
      const r = await replacing({ killHeld: true });
      const thrown = new Error(`the log could not be written at ${point}`);
      const fail = (here: string) => {
        if (here === point) throw thrown;
      };
      const { p } = points(r.b.events, {
        named: async () => fail("named"),
        read: async (k) => fail(`read ${k}`),
        moved: async (k) => fail(`moved ${k}`),
      });
      const swapping = r.box.swapMany(r.files, p);
      const flag = settledFlag(swapping);
      if (point !== "named") {
        await until(() => r.b.events.includes("kill"), "the kill");
        expect(flag.done).toBe(false);
        r.b.releaseKill();
      }
      await expect(swapping).rejects.toBe(thrown);
      const moved = { named: 0, "read 0": 0, "read 1": 1, "moved 0": 1, "moved 1": 2 }[point];
      expect(await r.now()).toEqual(["a.txt", "b.txt", "c.txt"].map((n, i) => (i < moved ? `new ${n}` : `old ${n}`)));
      expect(r.b.events.includes("killed")).toBe(point !== "named");
      if (point === "named") expect(r.b.jobs()).toEqual(["startMany"]);
    });
  }

  it("takes a reply that is not whole as no answer: a run of successes cut short, a field not of its form, a finish answer out of place", async () => {
    const cutLast = (out: string) => JSON.stringify({ ok: (JSON.parse(out) as { ok: unknown[] }).ok.slice(0, -1) });
    const start = await replacing({ answer: (job, out) => (job === "startMany" ? cutLast(out) : out) });
    expect(await start.box.swapMany(start.files, {})).toMatchObject({ kind: "startLost", error: expect.stringContaining(NO_ANSWER) });
    const check = await replacing({ answer: (job, out) => (job === "checkMany" ? cutLast(out) : out) });
    expect(await check.box.swapMany(check.files, {})).toEqual({ kind: "failed", error: expect.stringContaining(NO_ANSWER) });
    const field = await replacing({
      answer: (job, out) => (job === "startMany" ? JSON.stringify({ ok: (JSON.parse(out) as { ok: object[] }).ok.map((a) => ({ ...a, made: "none" })) }) : out),
    });
    expect(await field.box.swapMany(field.files, {})).toMatchObject({ kind: "startLost" });
    const place = await replacing({ line: (line) => line.replace('"position":1', '"position":2') });
    expect(await place.box.swapMany(place.files, {})).toMatchObject({ kind: "unknown", position: 1 });
    expect(await place.now()).toEqual(["new a.txt", "new b.txt", "old c.txt"]);
    for (const r of [start, check, field]) expect(await r.now()).toEqual(["old a.txt", "old b.txt", "old c.txt"]);
  });

  it("passes a take's expectations to the helper, a file whose folder was replaced skipped", async () => {
    const { root, store, at } = await project({ "sub/a.txt": "a", "b.txt": "b" });
    const box = new BoxWorkspace("box1", standIn().run, root);
    const expected = [{ folder: idOf(at("sub")), file: idOf(at("sub/a.txt")) }, undefined];
    await rename(at("sub"), at("old"));
    await mkdir(at("sub"));
    await rename(at("old/a.txt"), at("sub/a.txt"));
    const got = await box.takeMany([at("sub/a.txt"), at("b.txt")], [path.join(store, "a"), path.join(store, "b")], undefined, expected);
    expect(got).toEqual([{ kind: "skipped" }, { kind: "file", file: idOf(at("b.txt")), sha256: sha("b") }]);
  });
});

// Release 12d plan, step 6: the host's two halves of the bytes stream (helper.ts, putMany), each driven alone. The sender
// is pulled piece by piece, as docker.ts's `feed` route pulls it, from sources the test holds in memory where one must be
// held part way; the answer reader is fed answer lines and told where a sender is by a stand-in of the test's own. One
// test runs the sender into the real helper job, its answers back through the reader. A check that something has not
// happened waits one turn of the event loop (`flush`): with no file or process to wait on, a piece the sender would give,
// or a stop it would act on, comes within that turn, whatever the machine's speed.
describe("the bytes stream's sender and answer reader (release 12d plan, step 6)", () => {
  // The putMany tests' limit (helper.test.ts), as the take's tests use 1,000: a made answer's line is well under it.
  const LIMIT = 1000;
  const HEADER = Buffer.from("the framed header");
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const localRequire = createRequire(import.meta.url);
  const noIgnore = (() => {
    throw new Error("the bytes stream reads no .gitignore file");
  }) as Parameters<typeof helper>[1];
  // Something the test lets go of when it chooses.
  function gate() {
    let open!: () => void;
    const held = new Promise<void>((resolve) => (open = resolve));
    return { held, open };
  }
  // Whether `p` has settled yet.
  function watch(p: Promise<unknown>) {
    const state = { settled: false };
    void p.then(
      () => (state.settled = true),
      () => (state.settled = true),
    );
    return state;
  }
  // Sources held in memory, by name. Each step is written to `log` ("open a", "opened a", "read a", "close a", "closed
  // a"), and `hold` may make it wait, told the step and how many of that step there have been, this one included. An
  // open of a name not given fails as a missing file's does.
  function sources(bodies: Record<string, Buffer>, hold: (step: string, count: number) => Promise<void> | undefined = () => undefined) {
    const log: string[] = [];
    const step = async (what: string) => {
      log.push(what);
      await hold(what, log.filter((l) => l === what).length);
    };
    const open = async (from: string): Promise<PutSource> => {
      await step(`open ${from}`);
      const body = bodies[from];
      if (body === undefined) throw Object.assign(new Error(`ENOENT: no such file or directory, open '${from}'`), { code: "ENOENT" });
      log.push(`opened ${from}`);
      return {
        read: async (buffer, offset, length, position) => {
          await step(`read ${from}`);
          const part = body.subarray(position, position + length);
          part.copy(buffer, offset);
          return { bytesRead: part.length };
        },
        close: async () => {
          await step(`close ${from}`);
          log.push(`closed ${from}`);
        },
      };
    };
    return { open, log };
  }
  // A piece as its mark and number: "header", "R0" (a record and its position), "P1000" (a piece and its length), "Z".
  const shown = (b: Buffer) => (b.equals(HEADER) ? "header" : b[0] === 0x52 ? `R${b.readUInt32BE(1)}` : b[0] === 0x50 ? `P${b.readUInt32BE(1)}` : b.toString("latin1"));
  // The sender's pieces, pulled one at a time: `take` gives the next one shown, or "done".
  function pulling(sender: PutSender) {
    const pieces = sender[Symbol.asyncIterator]();
    const take = async () => {
      const n = await pieces.next();
      return n.done ? "done" : shown(n.value);
    };
    return { pieces, take };
  }

  it("gives the header alone, then each file's record only after the made answer to the one before", async () => {
    const src = sources({ a: Buffer.from("aa"), b: Buffer.from("b") });
    const sender = new PutSender(HEADER, ["a", "b"], LIMIT, { open: src.open });
    const { pieces, take } = pulling(sender);
    expect((await pieces.next()).value).toEqual(HEADER);
    expect(src.log).toEqual([]);
    expect([await take(), await take(), await take()]).toEqual(["R0", "P2", "Z"]);
    const second = take();
    const waiting = watch(second);
    await flush();
    expect(waiting.settled).toBe(false);
    expect(src.log.filter((l) => l.startsWith("open "))).toEqual(["open a"]);
    sender.go();
    expect(await second).toBe("R1");
    expect([await take(), await take()]).toEqual(["P1", "Z"]);
    // The last file's made answer ends the input.
    const end = take();
    const ending = watch(end);
    await flush();
    expect(ending.settled).toBe(false);
    sender.go();
    expect(await end).toBe("done");
    await sender.closed;
  });

  it("reads a source in pieces no longer than the limit, a file of several pieces among them, never whole", async () => {
    const dir = tempDir("tachi-boxbytes-put-");
    const big = Buffer.from(Array.from({ length: LIMIT * 5 + 7 }, (_, i) => (i * 7) % 256));
    await writeFile(path.join(dir, "big"), big);
    // The real file read through a handle of its own, every byte read counted.
    let read = 0;
    const counted = async (from: string): Promise<PutSource> => {
      const handle = await open(from, "r");
      return {
        read: async (buffer, offset, length, position) => {
          const got = await handle.read(buffer, offset, length, position);
          read += got.bytesRead;
          return got;
        },
        close: () => handle.close(),
      };
    };
    const sender = new PutSender(HEADER, [path.join(dir, "big")], LIMIT, { open: counted });
    const given: Buffer[] = [];
    let taken = 0;
    for (const pieces = sender[Symbol.asyncIterator](); ; ) {
      const n = await pieces.next();
      if (n.done) break;
      if (shown(n.value) === "Z") sender.go();
      if (n.value[0] !== 0x50) continue;
      const size = n.value.readUInt32BE(1);
      expect(n.value.length).toBe(5 + size);
      given.push(n.value.subarray(5));
      taken += size;
      // Never more read than the pieces taken and the one being made.
      expect(read - taken).toBeLessThanOrEqual(LIMIT);
    }
    await sender.closed;
    expect(given.map((g) => g.length)).toEqual([LIMIT, LIMIT, LIMIT, LIMIT, LIMIT, 7]);
    expect(Buffer.concat(given)).toEqual(big);
  });

  it("leaves a file whose source cannot be opened never sent, and ends", async () => {
    const cases: [string[], string[]][] = [
      [["missing"], []],
      [["a", "missing"], ["R0", "P1", "Z"]],
    ];
    for (const [names, before] of cases) {
      const src = sources({ a: Buffer.from("a") });
      const sent: number[] = [];
      const sender = new PutSender(HEADER, names, LIMIT, { open: src.open, sent: (k) => sent.push(k) });
      const { take } = pulling(sender);
      expect(await take()).toBe("header");
      const first: string[] = [];
      for (const _ of before) first.push(await take());
      expect(first).toEqual(before);
      if (before.length) sender.go();
      await expect(take()).rejects.toMatchObject({ code: "ENOENT" });
      expect(sent).toEqual(before.length ? [0] : []);
      expect(sender.handed).toBe(before.length ? 1 : 0);
      expect(await take()).toBe("done");
      await sender.closed;
    }
  });

  it("marks a file sent only when its position is handed on, and it stays sent", async () => {
    const opening = gate();
    const src = sources({ a: Buffer.from("a") }, (step) => (step === "open a" ? opening.held : undefined));
    const told: { position: number; handed: number }[] = [];
    const sender: PutSender = new PutSender(HEADER, ["a"], LIMIT, { open: src.open, sent: (position) => told.push({ position, handed: sender.handed }) });
    const { take } = pulling(sender);
    expect(await take()).toBe("header");
    const record = take();
    await flush();
    expect(src.log).toEqual(["open a"]);
    expect(told).toEqual([]);
    opening.open();
    expect(await record).toBe("R0");
    // Told once, before its position was handed on.
    expect(told).toEqual([{ position: 0, handed: 0 }]);
    expect(sender.handed).toBe(1);
    expect(await take()).toBe("P1");
    sender.stop();
    expect(await take()).toBe("done");
    await sender.closed;
    expect(told).toEqual([{ position: 0, handed: 0 }]);
    expect(sender.handed).toBe(1);
  });

  it("stopped before a file's position is handed on (its source still opening) leaves it never sent and closes the source", async () => {
    const opening = gate();
    const src = sources({ a: Buffer.from("a") }, (step) => (step === "open a" ? opening.held : undefined));
    const sent: number[] = [];
    const sender = new PutSender(HEADER, ["a"], LIMIT, { open: src.open, sent: (k) => sent.push(k) });
    const { take } = pulling(sender);
    expect(await take()).toBe("header");
    const record = take();
    await flush();
    sender.stop();
    expect(await record).toBe("done");
    const closed = watch(sender.closed);
    await flush();
    expect(closed.settled).toBe(false);
    opening.open();
    await sender.closed;
    expect(src.log).toEqual(["open a", "opened a", "close a", "closed a"]);
    expect(sent).toEqual([]);
    expect(sender.handed).toBe(0);
  });

  it("stopped after the position was handed on leaves it sent", async () => {
    const src = sources({ a: Buffer.from("a") });
    const sent: number[] = [];
    const sender = new PutSender(HEADER, ["a"], LIMIT, { open: src.open, sent: (k) => sent.push(k) });
    const { take } = pulling(sender);
    expect([await take(), await take()]).toEqual(["header", "R0"]);
    sender.stop();
    expect(await take()).toBe("done");
    await sender.closed;
    expect(sent).toEqual([0]);
    expect(sender.handed).toBe(1);
    expect(src.log).toEqual(["open a", "opened a", "close a", "closed a"]);
  });

  it("stopped while waiting for an answer, while a read is blocked, and while an open is pending: each ends at once, and its closed promise holds only after the source is closed", async () => {
    const two = Buffer.alloc(LIMIT * 2, 0x61);
    // Waiting for file a's made answer, its source closed before its end mark was given.
    {
      const src = sources({ a: Buffer.from("a"), b: Buffer.from("b") });
      const sender = new PutSender(HEADER, ["a", "b"], LIMIT, { open: src.open });
      const { take } = pulling(sender);
      expect([await take(), await take(), await take(), await take()]).toEqual(["header", "R0", "P1", "Z"]);
      const next = take();
      const waiting = watch(next);
      await flush();
      expect(waiting.settled).toBe(false);
      sender.stop();
      await flush();
      expect(waiting.settled).toBe(true);
      expect(await next).toBe("done");
      await sender.closed;
      expect(src.log).toEqual(["open a", "opened a", "read a", "read a", "close a", "closed a"]);
    }
    // A second read that never ends, and a close the test holds.
    {
      const closing = gate();
      const src = sources({ a: two }, (step, count) => (step === "read a" && count === 2 ? new Promise<void>(() => {}) : step === "close a" ? closing.held : undefined));
      const sender = new PutSender(HEADER, ["a"], LIMIT, { open: src.open });
      const { take } = pulling(sender);
      expect([await take(), await take(), await take()]).toEqual(["header", "R0", `P${LIMIT}`]);
      const next = take();
      const waiting = watch(next);
      await flush();
      expect(src.log.at(-1)).toBe("read a");
      expect(waiting.settled).toBe(false);
      sender.stop();
      await flush();
      expect(waiting.settled).toBe(true);
      expect(await next).toBe("done");
      const closed = watch(sender.closed);
      await flush();
      expect(src.log.at(-1)).toBe("close a");
      expect(closed.settled).toBe(false);
      closing.open();
      await sender.closed;
      expect(src.log.at(-1)).toBe("closed a");
    }
    // An open the test holds, then a close it holds too.
    {
      const opening = gate();
      const closing = gate();
      const src = sources({ a: two }, (step) => (step === "open a" ? opening.held : step === "close a" ? closing.held : undefined));
      const sender = new PutSender(HEADER, ["a"], LIMIT, { open: src.open });
      const { take } = pulling(sender);
      expect(await take()).toBe("header");
      const next = take();
      const waiting = watch(next);
      await flush();
      expect(waiting.settled).toBe(false);
      sender.stop();
      await flush();
      expect(waiting.settled).toBe(true);
      expect(await next).toBe("done");
      const closed = watch(sender.closed);
      opening.open();
      await flush();
      expect(src.log).toEqual(["open a", "opened a", "close a"]);
      expect(closed.settled).toBe(false);
      closing.open();
      await sender.closed;
      expect(src.log.at(-1)).toBe("closed a");
    }
  });

  // Step 6's review: a stop that lands after a piece was asked for but before its read starts (the sender resuming from
  // its source's open) still has the read's failure handled, not left to crash the process.
  it("a stop just before a read starts, the read then failing, leaves no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const listen = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", listen);
    onTestFinished(() => void process.off("unhandledRejection", listen));
    const fault = Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
    const src = sources({ a: Buffer.from("a") }, (step) => (step === "read a" ? Promise.reject(fault) : undefined));
    const sender = new PutSender(HEADER, ["a"], LIMIT, { open: src.open });
    const { take } = pulling(sender);
    expect([await take(), await take()]).toEqual(["header", "R0"]);
    // Asked for the next piece: the sender waits on its source's open, already done, so the stop comes before the read.
    const next = take();
    sender.stop();
    expect(await next).toBe("done");
    await sender.closed;
    await flush();
    await flush();
    expect(src.log).toContain("read a");
    expect(unhandled).toEqual([]);
  });

  it("a taken answer in the middle of a large file stops the sending there and closes the source", async () => {
    const big = Buffer.alloc(LIMIT * 10, 0x62);
    const src = sources({ a: big });
    const sender = new PutSender(HEADER, ["a"], LIMIT, { open: src.open });
    const heard: PutAnswer[] = [];
    const reader = new PutReader(sender, [sha(big)], LIMIT, (a) => void heard.push(a));
    const { take } = pulling(sender);
    expect([await take(), await take(), await take(), await take()]).toEqual(["header", "R0", `P${LIMIT}`, `P${LIMIT}`]);
    expect(await reader.add(answerLine(TAKEN))).toBe("more");
    expect(heard).toEqual([TAKEN]);
    expect(await take()).toBe("done");
    await sender.closed;
    expect(src.log.filter((l) => l === "read a")).toHaveLength(2);
    expect(src.log.slice(-2)).toEqual(["close a", "closed a"]);
    expect(reader.found(true)).toEqual({ kind: "ended", answer: TAKEN });
  });

  it("the helper writes what the sender sends, byte for byte", async () => {
    // Every byte value, CRLF and LF text, an empty file, and a file of several pieces.
    const bodies = [
      Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
      Buffer.from("one\r\ntwo\nthree\r\n"),
      Buffer.alloc(0),
      Buffer.from(Array.from({ length: LIMIT * 2 + 7 }, (_, i) => (i * 13) % 256)),
    ];
    const from = tempDir("tachi-boxbytes-put-");
    const root = tempDir("tachi-boxbytes-put-");
    const froms = bodies.map((_, k) => path.join(from, `${k}.src`));
    for (const [k, b] of bodies.entries()) await writeFile(froms[k]!, b);
    const files = bodies.map((_, k) => ({ path: path.join(root, `${k}.tmp`), mode: 0o644 }));
    const sent: number[] = [];
    const sender = new PutSender(HEADER, froms, LIMIT, { sent: (k) => sent.push(k) });
    const heard: PutAnswer[] = [];
    const reader = new PutReader(sender, bodies.map((b) => sha(b)), LIMIT, (a) => void heard.push(a));
    const said: string[] = [];
    const input = new PassThrough();
    const out = new Writable({
      write(chunk: Buffer, _encoding, done) {
        reader.add(chunk).then((s) => {
          said.push(s);
          done();
        }, done);
      },
    });
    const job = helper({ op: "putMany", root, files, limit: LIMIT } as Request, noIgnore, localRequire, out, input) as Promise<unknown>;
    // Written as docker.ts's feed writes, each piece once the one before is taken. The header is the framed loader's
    // (TALK), so the job gets what follows it.
    const pieces = sender[Symbol.asyncIterator]();
    expect((await pieces.next()).value).toEqual(HEADER);
    for (let n = await pieces.next(); !n.done; n = await pieces.next()) if (!input.write(n.value)) await once(input, "drain");
    input.end();
    expect(await job).toBeNull();
    await sender.closed;
    expect(said.every((s) => s === "more")).toBe(true);
    expect(sent).toEqual([0, 1, 2, 3]);
    expect(heard).toEqual(bodies.map((b, k) => ({ position: k, kind: "made", file: idOf(files[k]!.path), sha256: sha(b) })));
    expect(reader.found(true)).toEqual({ kind: "whole" });
    for (const [k, b] of bodies.entries()) expect(await readFile(files[k]!.path)).toEqual(b);
  });

  const answerLine = (a: object) => Buffer.from(`${JSON.stringify(a)}\n`, "utf8");
  const ID = "2049:131";
  const PLANNED = [sha("a"), sha("b"), sha("c")];
  // Where a sender is, for the reader alone: `handed` files' positions handed on and `finished` end marks given, each
  // `go` and `stop` counted. With `moving`, each go hands on the next file whole, up to the three planned.
  function placed(handed: number, finished: number, moving = false) {
    const place = {
      handed,
      finished,
      goes: 0,
      stops: 0,
      go() {
        place.goes++;
        if (moving && place.handed < PLANNED.length) {
          place.handed++;
          place.finished++;
        }
      },
      stop() {
        place.stops++;
      },
    };
    return place;
  }
  function reading(place: ReturnType<typeof placed>) {
    const heard: PutAnswer[] = [];
    return { reader: new PutReader(place, PLANNED, LIMIT, (a) => void heard.push(a)), heard };
  }
  const made = (position: number) => ({ position, kind: "made", file: ID, sha256: PLANNED[position]! });
  // A taken answer, with the create's own error and code, as not made gives them (release 12d plan, step 7: the user's
  // choice (b)).
  const TAKEN = { position: 0, kind: "taken", error: "EEXIST: file already exists, open '/work/a.tmp'", code: "EEXIST" };
  // The answers that end the stream: taken, not made, and failed with and without the file's identity.
  const ending = [
    TAKEN,
    { position: 0, kind: "notMade", error: "EACCES: permission denied, open '/work/a.tmp'", code: "EACCES" },
    { position: 0, kind: "failed", error: "ENOSPC: no space left on device, write", code: "ENOSPC", file: ID },
    { position: 0, kind: "failed", error: "EIO: i/o error, write", code: "EIO" },
  ];

  it("takes a taken, a not-made and a failed answer that come before the file's end mark", async () => {
    for (const answer of ending.slice(0, 3)) {
      const place = placed(1, 0);
      const { reader, heard } = reading(place);
      expect(await reader.add(answerLine(answer)), answer.kind).toBe("more");
      expect(heard).toEqual([answer]);
      expect([place.goes, place.stops]).toEqual([0, 1]);
      expect(reader.found(true)).toEqual({ kind: "ended", answer });
    }
  });

  it("takes a failed answer that carries no identity", async () => {
    const answer = ending[3]!;
    for (const finished of [0, 1]) {
      const place = placed(1, finished);
      const { reader, heard } = reading(place);
      expect(await reader.add(answerLine(answer))).toBe("more");
      expect(heard).toEqual([answer]);
      expect(heard[0]).not.toHaveProperty("file");
      expect([place.goes, place.stops]).toEqual([0, 1]);
      expect(reader.found(true)).toEqual({ kind: "ended", answer });
    }
  });

  it("refuses a made answer before the end mark", async () => {
    const place = placed(1, 0);
    const { reader, heard } = reading(place);
    expect(await reader.add(answerLine(made(0)))).toBe("stop");
    expect(heard).toEqual([]);
    expect([place.goes, place.stops]).toEqual([0, 0]);
    expect(reader.found(true)).toEqual({ kind: "lost" });
    // The same answer once the end mark has been given.
    const after = placed(1, 1);
    expect(await reading(after).reader.add(answerLine(made(0)))).toBe("more");
    expect(after.goes).toBe(1);
  });

  it("refuses an answer for a file whose position was not yet sent", async () => {
    const none = reading(placed(0, 0));
    expect(await none.reader.add(answerLine(TAKEN))).toBe("stop");
    expect(none.heard).toEqual([]);
    expect(none.reader.found(true)).toEqual({ kind: "lost" });
    // File 0 made; file 1 not yet handed on, as the sender has not yet gone on.
    const one = reading(placed(1, 1));
    expect(await one.reader.add(answerLine(made(0)))).toBe("more");
    expect(await one.reader.add(answerLine({ ...TAKEN, position: 1 }))).toBe("stop");
    expect(one.heard).toEqual([made(0)]);
    expect(one.reader.found(true)).toEqual({ kind: "lost" });
  });

  it("refuses a malformed answer, a repeated one, one after the last", async () => {
    const malformed = [
      "not JSON",
      "[]",
      "null",
      '"made"',
      JSON.stringify({ position: 0 }),
      JSON.stringify({ position: 0, kind: "skipped" }),
      JSON.stringify({ ...TAKEN, position: "0" }),
      JSON.stringify({ position: 0, kind: "taken" }),
      JSON.stringify({ ...TAKEN, code: 17 }),
      JSON.stringify({ ...made(0), file: "not an identity" }),
      JSON.stringify({ ...made(0), sha256: PLANNED[0]!.toUpperCase() }),
      JSON.stringify({ position: 0, kind: "made", file: ID }),
      JSON.stringify({ position: 0, kind: "notMade" }),
      JSON.stringify({ position: 0, kind: "notMade", error: "EACCES: made up", code: 13 }),
      JSON.stringify({ position: 0, kind: "failed", error: 5 }),
      JSON.stringify({ position: 0, kind: "failed", error: "EIO: made up", file: "1-2" }),
    ];
    for (const text of malformed) {
      const place = placed(1, 1);
      const { reader, heard } = reading(place);
      expect(await reader.add(Buffer.from(`${text}\n`)), text).toBe("stop");
      expect(heard, text).toEqual([]);
      expect([place.goes, place.stops], text).toEqual([0, 0]);
      expect(reader.found(true), text).toEqual({ kind: "lost" });
    }
    // The same made answer twice.
    const twice = reading(placed(1, 1, true));
    expect(await twice.reader.add(answerLine(made(0)))).toBe("more");
    expect(await twice.reader.add(answerLine(made(0)))).toBe("stop");
    expect(twice.reader.found(true)).toEqual({ kind: "lost" });
    // One after the last planned file's.
    const all = reading(placed(1, 1, true));
    expect(await all.reader.add(Buffer.concat([made(0), made(1), made(2)].map(answerLine)))).toBe("more");
    expect(await all.reader.add(answerLine({ ...TAKEN, position: 3 }))).toBe("stop");
    expect(all.reader.found(true)).toEqual({ kind: "lost" });
    // One after an answer that ended the stream, for that file or the next.
    for (const after of [{ position: 0, kind: "failed", error: "EIO: made up" }, { ...TAKEN, position: 1 }]) {
      const ended = reading(placed(1, 0));
      expect(await ended.reader.add(answerLine(TAKEN))).toBe("more");
      expect(await ended.reader.add(answerLine(after))).toBe("stop");
      expect(ended.heard).toEqual([TAKEN]);
      expect(ended.reader.found(true)).toEqual({ kind: "lost" });
    }
  });

  it("refuses an unfinished line longer than the limit", async () => {
    // An answer line, its newline counted, is at most the limit: held without its newline, at most the limit less one.
    const fits = reading(placed(1, 1));
    expect(await fits.reader.add(Buffer.alloc(LIMIT / 2, 0x20))).toBe("more");
    expect(await fits.reader.add(Buffer.alloc(LIMIT / 2 - 1, 0x20))).toBe("more");
    const over = reading(placed(1, 1));
    expect(await over.reader.add(Buffer.alloc(LIMIT / 2, 0x20))).toBe("more");
    expect(await over.reader.add(Buffer.alloc(LIMIT / 2, 0x20))).toBe("stop");
    expect(over.reader.found(true)).toEqual({ kind: "lost" });
    // A whole line is held to the same bound: an answer padded past it is refused.
    const text = JSON.stringify(TAKEN);
    const padded = reading(placed(1, 1));
    expect(await padded.reader.add(Buffer.from(`${text.padEnd(LIMIT, " ")}\n`))).toBe("stop");
    expect(padded.heard).toEqual([]);
    const exact = reading(placed(1, 1));
    expect(await exact.reader.add(Buffer.from(`${text.padEnd(LIMIT - 1, " ")}\n`))).toBe("more");
    expect(exact.heard).toEqual([TAKEN]);
  });

  it("takes answers cut at any byte", async () => {
    const answers = [made(0), made(1), { position: 2, kind: "failed", error: "EIO: i/o error, close", code: "EIO", file: ID }];
    const wire = Buffer.concat(answers.map(answerLine));
    const cuts = Array.from({ length: wire.length - 1 }, (_, k) => [wire.subarray(0, k + 1), wire.subarray(k + 1)]);
    cuts.push(Array.from(wire, (b) => Buffer.from([b])));
    for (const parts of cuts) {
      const place = placed(1, 1, true);
      const { reader, heard } = reading(place);
      const said: string[] = [];
      for (const p of parts) said.push(await reader.add(p));
      expect(said.every((s) => s === "more")).toBe(true);
      expect(heard).toEqual(answers);
      expect([place.goes, place.stops]).toEqual([2, 1]);
      expect(reader.found(true)).toEqual({ kind: "ended", answer: answers[2] });
    }
  });

  it("every planned file made is whole", async () => {
    const place = placed(1, 1, true);
    const { reader } = reading(place);
    for (const k of [0, 1, 2]) expect(await reader.add(answerLine(made(k)))).toBe("more");
    expect(place.goes).toBe(3);
    expect(reader.found(true)).toEqual({ kind: "whole" });
    // Not while the program has not said it is done.
    expect(reader.found(false)).toEqual({ kind: "lost" });
  });

  it("a made answer for the first of three files and then a clean end is not whole", async () => {
    // The sender waits for that answer before it hands on the second file: one file sent, and it was made.
    const place = placed(1, 1);
    const { reader } = reading(place);
    expect(await reader.add(answerLine(made(0)))).toBe("more");
    expect(reader.found(true)).toEqual({ kind: "lost" });
  });

  it("answers ending in taken, not made or failed are a failure at that file, not a lost answer", async () => {
    for (const end of ending) {
      const answer = { ...end, position: 1 };
      const place = placed(1, 1, true);
      const { reader, heard } = reading(place);
      expect(await reader.add(Buffer.concat([answerLine(made(0)), answerLine(answer)]))).toBe("more");
      expect(heard).toEqual([made(0), answer]);
      expect([place.goes, place.stops]).toEqual([1, 1]);
      // Also when the program then failed with its own error, as it does after answering failed for garbled input.
      for (const done of [true, false]) expect(reader.found(done)).toEqual({ kind: "ended", answer });
    }
  });

  it("a made answer whose hash is not the planned one ends the stream there and is not whole", async () => {
    const place = placed(1, 1, true);
    const { reader, heard } = reading(place);
    const other = { position: 0, kind: "made", file: ID, sha256: sha("not a") };
    expect(await reader.add(answerLine(other))).toBe("more");
    expect(heard).toEqual([other]);
    expect([place.goes, place.stops]).toEqual([0, 1]);
    expect(reader.found(true)).toEqual({ kind: "ended", answer: other });
  });
});
