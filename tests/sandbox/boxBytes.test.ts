import { createHash } from "node:crypto";
import { createReadStream, existsSync, linkSync, readFileSync, realpathSync } from "node:fs";
import { chmod, mkdir, open, readdir, readFile, readlink, rename, stat, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, onTestFinished, type TestContext, vi } from "vitest";
import { LocalWorkspace, type Looked, type Seen, type Skipped } from "../../src/exec/local.js";
import type { Flight, Made, Unknown } from "../../src/exec/workspace.js";
import { BoxWorkspace, RAW } from "../../src/sandbox/boxWorkspace.js";
import { type DockerRun, HostFileError, launch } from "../../src/sandbox/docker.js";
import { BoxState, DockerExecutor } from "../../src/sandbox/executor.js";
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
// file.
type Call = { args: string[]; input?: Buffer; sent?: Buffer; got?: Buffer };

// The host's Node in Docker's place. A call into the box (`exec -i`) runs what follows the wrapper's "_" as `node -e`
// (the helper's loader, or the raw-byte program and its arguments), through the runner's own pipes (docker.ts, launch),
// and is recorded. `raw` is told each raw run's arguments before it starts, and may give another program to run in its
// place. A raw run's program first gets a line of the stand-in's own that writes every piece reaching its stdin into a
// file of the test's, so `sent` is what really came down the pipe, not the host file it was read from. Any other docker
// command (Esc's kill) is answered with exit 0, and the box is said to run.
function standIn(opts: { raw?: (args: string[]) => Promise<string | void> | string | void } = {}) {
  const calls: Call[] = [];
  const pipes = tempDir("tachi-boxbytes-pipe-");
  const run: DockerRun = async (args, o = {}) => {
    const call: Call = { args, input: o.input };
    calls.push(call);
    if (args.includes("{{.State.Running}}")) return { code: 0, out: "true\n", err: "" };
    if (args[0] !== "exec" || args[1] !== "-i") return { code: 0, out: "", err: "" };
    const rest = args.slice(args.indexOf("_") + 1);
    const tee = path.join(pipes, `${calls.length}.bin`);
    if (rest[0] === RAW) {
      const program = (await opts.raw?.(rest.slice(1))) || RAW;
      rest[0] = `process.stdin.on("data",(d)=>require("node:fs").appendFileSync(${JSON.stringify(tee)},d));${program}`;
    }
    const got = await launch(process.execPath, ["-e", ...rest], o);
    if (args.includes(RAW)) call.sent = existsSync(tee) ? readFileSync(tee) : Buffer.alloc(0);
    if (o.to !== undefined) call.got = readFileSync(o.to);
    return got;
  };
  return { run, calls, raws: () => calls.filter((c) => c.args.includes(RAW)) };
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
