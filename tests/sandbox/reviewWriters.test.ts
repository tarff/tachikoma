import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { projectFile } from "../../src/core/datadir.js";
import {
  discardNested,
  mergedInto,
  mergeNotUndone,
  mergeUndone,
  mergeUnderWay,
  NOTHING_DISCARDED,
  parentGone,
  reviewConflict,
  reviewQuestion,
  sessionCopyGone,
  writerRow,
} from "../../src/core/writerText.js";
import type { StagedStep } from "../../src/sandbox/apply.js";
import { type ReviewIo, reviewCommand } from "../../src/sandbox/copies.js";
import type { DockerRun } from "../../src/sandbox/docker.js";
import { backupsPlace, checkMerge, writeMerge } from "../../src/sandbox/merge.js";
import { addRow, startLog } from "../../src/sandbox/mergeLog.js";
import { mergeLockFile } from "../../src/sandbox/mergeLock.js";
import { removeCopy, snapshot } from "../../src/sandbox/snapshot.js";
import { keep, keptCopies, removeWriter, writerCopy } from "../../src/sandbox/writerCopy.js";
import type { ReviewEnd } from "../../src/tui/Review.js";
import { tempDir } from "../helpers.js";

// Release 12b plan, step 32 (A10; choices 10, 22, 26; A24; answer 115): `tachi review` for the copies writers kept: listed
// beside copy mode's, opened read-only and merged after one yes-or-no question, or discarded, each under the family's
// locks taken from the top down, the target's merge lock last.

// Every lock asked for, by its file, in order (A24's lock spy): withLock wrapped, the real one doing the work, so the
// merge lock (mergeLock.ts, which takes it through withLock) is seen too.
const locks = vi.hoisted(() => ({ asked: [] as string[] }));
vi.mock("../../src/auth/lock.js", async (original) => {
  const real = await original<typeof import("../../src/auth/lock.js")>();
  return {
    ...real,
    withLock: (file: string, ...rest: Parameters<typeof real.withLock> extends [string, ...infer R] ? R : never) => {
      locks.asked.push(file);
      return real.withLock(file, ...rest);
    },
  };
});

// Release 12d build (answers.md item 27): a file whose contents a test says cannot be read (`unreadable`), its hash read
// failing as a refused read does; every other hash read is the real one.
const hashes = vi.hoisted(() => ({ unreadable: undefined as string | undefined }));
vi.mock("../../src/sandbox/snapshot.js", async (original) => {
  const real = await original<typeof import("../../src/sandbox/snapshot.js")>();
  return {
    ...real,
    hashFile: async (file: string) => {
      if (file === hashes.unreadable) throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: "EACCES" });
      return real.hashFile(file);
    },
  };
});

const tick = () => new Promise((r) => setTimeout(r, 50));
const ok = (out = "") => ({ code: 0, out, err: "" });
const roomy = { free: async () => Number.MAX_SAFE_INTEGER };
const LISTED = "Copies waiting for review (tachi review <name> opens one):";
const ASKED = "Discard the copy and every change in it? [y/n]";
const DISCARDED = "The copy was discarded.";
const WAITING = "Another review of this copy is open; waiting for it to end...";
const BUSY = (name: string) => `The copy ${name} is still in use by a running Tachikoma session; review it after that session ends.`;
const UNKNOWN = (name: string) => `No copy named ${name} is waiting; tachi review lists them.`;
const KEPT = (name: string) => `The copy is kept; tachi review ${name} opens it again.`;
const removing = (n: number) => `Removing the copy (${n} file${n === 1 ? "" : "s"})...`;

// Local time, to the minute, as the list writes it.
function when(iso: string): string {
  const d = new Date(iso);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

// A test's own folder: a project holding a.txt and b.txt, and a data folder.
function world() {
  const dir = realpathSync.native(tempDir("tachi-review-writers-"));
  const root = path.join(dir, "project");
  const data = path.join(dir, "data");
  mkdirSync(root);
  mkdirSync(data);
  writeFileSync(path.join(root, "a.txt"), "made-up a\n");
  writeFileSync(path.join(root, "b.txt"), "made-up b\n");
  return { dir, root, data, at: (rel: string) => path.join(root, rel) };
}
type World = ReturnType<typeof world>;

// A writer's copy taken from `from` by writerCopy, `change` written into its work/ as the writer would, then kept (its
// manifest given its final name), unless `keep` is false.
async function writer(w: World, from: string, id: string, o: { parent?: string; change?: Record<string, string>; keep?: boolean } = {}) {
  const got = await writerCopy(from, { session: "s1", id, description: `the ${id}`, ...(o.parent ? { parent: o.parent } : {}) }, w.data, roomy);
  if ("refused" in got) throw new Error(got.refused);
  for (const [rel, text] of Object.entries(o.change ?? {})) writeFileSync(path.join(got.work, rel), text);
  if (o.keep ?? true) await keep(got.folder);
  return got;
}

// Copy mode's session copy of the project, kept (its manifest under its final name) unless `keep` is false; named
// `name`, the launch's id, which is the conversation's unless the conversation was resumed.
async function sessionCopy(w: World, keepIt = true, name = "s1") {
  await snapshot(w.root, name, w.data);
  const folder = path.join(w.data, "copies", name);
  if (keepIt) renameSync(path.join(folder, "manifest.pending.json"), path.join(folder, "manifest.json"));
  return { folder, work: realpathSync.native(path.join(folder, "work")) };
}

// Docker as a stand-in: a running box over each folder in `over`, by the folder label every box carries; or a listing
// that fails, with `fails`.
const folderLabel = (folder: string) => `label=tachikoma.folder=${path.basename(projectFile("", folder, ""), ".jsonl")}`;
function docker(over: () => string[], fails = () => false): DockerRun {
  return async (args) => {
    if (fails()) throw new Error("the listing failed");
    return over().some((f) => args.includes(folderLabel(f))) ? ok("abc123\n") : ok();
  };
}

// What the command said and opened. `answers`: each question's answer in turn (a function is awaited), none left a no.
// `opened`: each copy the read-only screen was drawn for; `onOpen` runs while it is drawn.
function io(w: World, o: { answers?: (boolean | (() => Promise<boolean>))[]; run?: DockerRun; onOpen?: () => void | Promise<void>; terminal?: boolean } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const opened: { name: string; readOnly: boolean }[] = [];
  const answers = [...(o.answers ?? [])];
  const given: ReviewIo = {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    data: w.data,
    run: o.run ?? (async () => ok()),
    gitSettings: async () => undefined,
    ...(o.terminal === false
      ? {}
      : {
          ask: async (q: string) => {
            asked.push(q);
            const a = answers.shift();
            return typeof a === "function" ? a() : (a ?? false);
          },
          open: async (copy, _protection, readOnly): Promise<ReviewEnd> => {
            opened.push({ name: copy.session, readOnly: readOnly === true });
            await o.onOpen?.();
            return { how: "later", outcomes: [], removed: false, lines: [] };
          },
        }),
  };
  return { io: given, out, err, asked, opened };
}
const listed = async (w: World) => {
  const r = io(w);
  await reviewCommand([], r.io);
  return r.out;
};
const read = (file: string) => readFileSync(file, "utf8");

// A stand-in for another process: a sleeping node the test kills at the end, whose pid a lock file can hold.
function liveProcess(): number {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: "ignore" });
  onTestFinished(() => void child.kill());
  return child.pid!;
}

// Settles once `check` holds, or fails the test after 10 s.
const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await tick();
  expect(check()).toBe(true);
};

describe("tachi review's list of writers' copies", () => {
  // Its own limit: 3.4 times, the rule in vitest.config.ts, of its usual 7,285 ms on CI's Windows machine (release
  // 12c's green main CI run).
  it("lists a copy-mode copy, a writer's copy, a nested one under its parent, and one alone whose parent is gone", async () => {
    const w = world();
    const cm = await sessionCopy(w);
    writeFileSync(path.join(cm.work, "a.txt"), "changed in the session's copy\n");
    const t1 = await writer(w, w.root, "t1", { change: { "a.txt": "t1's a\n" } });
    const t3 = await writer(w, t1.work, "t3", { parent: "t1", change: { "b.txt": "t3's b\n" } });
    const t4 = await writer(w, w.root, "t4", { keep: false });
    const t5 = await writer(w, t4.work, "t5", { parent: "t4", change: { "b.txt": "t5's b\n" } });
    await removeWriter(t4.folder);
    const at = (got: { manifest: { at: string } }) => when(got.manifest.at);
    const cmAt = JSON.parse(read(path.join(cm.folder, "manifest.json"))).at as string;
    expect(await listed(w)).toEqual([
      LISTED,
      `  s1  ${w.root}  ${when(cmAt)}  1 change`,
      writerRow("s1/t1", "the t1", w.root, at(t1), 1),
      writerRow("s1/t3", "the t3", t1.work, at(t3), 1, true),
      writerRow("s1/t5", "the t5", w.root, at(t5), 1),
    ]);
  }, 25_000);

  it("never lists, opens or discards a copy still under its holding name: running, merging, or left by an unconfirmed box", async () => {
    const w = world();
    await writer(w, w.root, "t1", { keep: false, change: { "a.txt": "running\n" } });
    const merging = await writer(w, w.root, "t2", { keep: false, change: { "a.txt": "merging\n" } });
    await startLog(merging.folder, 1, { target: w.root, backups: path.join(w.dir, "backups") });
    await writer(w, w.root, "t3", { keep: false, change: { "a.txt": "unconfirmed\n" } });
    expect(await listed(w)).toEqual(["No copies are waiting."]);
    for (const name of ["s1/t1", "s1/t2", "s1/t3"]) {
      for (const args of [[name], [name, "--discard"]]) {
        const r = io(w, { answers: [true, true] });
        expect(await reviewCommand(args, r.io)).toBe(1);
        expect(r.err).toEqual([UNKNOWN(name)]);
        expect([r.opened, r.asked]).toEqual([[], []]);
      }
    }
    expect(read(w.at("a.txt"))).toBe("made-up a\n");
  });
});

describe("tachi review <session>/<tN>", () => {
  it("shows the changes read-only, applies nothing before the question is answered, and after a yes merges and removes the copy", async () => {
    const w = world();
    const t2 = await writer(w, w.root, "t2", { change: { "a.txt": "t2's a\n" } });
    const before: string[] = [];
    const r = io(w, { answers: [true], onOpen: () => void before.push(read(w.at("a.txt"))) });
    expect(await reviewCommand(["s1/t2"], r.io)).toBe(0);
    expect(r.opened).toEqual([{ name: "s1/t2", readOnly: true }]);
    expect(before).toEqual(["made-up a\n"]);
    expect(r.asked).toEqual([reviewQuestion(1, w.root)]);
    expect(r.asked).toEqual([`Merge this 1 change into ${w.root}? [y/n]`]);
    expect(r.out).toEqual([mergedInto(1, w.root), removing(2)]);
    expect(read(w.at("a.txt"))).toBe("t2's a\n");
    expect(existsSync(t2.folder)).toBe(false);
  });

  it("keeps the copy, merging nothing, after a no", async () => {
    const w = world();
    const t2 = await writer(w, w.root, "t2", { change: { "a.txt": "t2's a\n" } });
    const r = io(w, { answers: [false] });
    expect(await reviewCommand(["s1/t2"], r.io)).toBe(0);
    expect(r.out).toEqual([KEPT("s1/t2")]);
    expect(read(w.at("a.txt"))).toBe("made-up a\n");
    expect(existsSync(path.join(t2.folder, "manifest.json"))).toBe(true);
  });

  it("merges nothing and keeps the copy when a file was also changed in the folder (W85)", async () => {
    const w = world();
    const t2 = await writer(w, w.root, "t2", { change: { "a.txt": "t2's a\n" } });
    writeFileSync(w.at("a.txt"), "the user's a\n");
    const r = io(w, { answers: [true] });
    expect(await reviewCommand(["s1/t2"], r.io)).toBe(1);
    expect(r.err).toEqual([reviewConflict(w.root, ["a.txt"])]);
    expect(read(w.at("a.txt"))).toBe("the user's a\n");
    expect(existsSync(path.join(t2.folder, "manifest.json"))).toBe(true);
  });

  it("says W71's words and the kept line when the merge's write is refused, writing nothing (answer 115)", async () => {
    const w = world();
    const t2 = await writer(w, w.root, "t2", { change: { "a.txt": "t2's a\n" } });
    writeFileSync(w.at(".tachikoma"), "a file where the backups' folder goes\n");
    const r = io(w, { answers: [true] });
    expect(await reviewCommand(["s1/t2"], r.io)).toBe(1);
    expect(r.err).toHaveLength(2);
    expect(r.err[0]).toMatch(/^Nothing was merged from t2: writing failed and every change was undone \(.+\)\.$/);
    expect(r.err[1]).toBe(KEPT("s1/t2"));
    expect(read(w.at("a.txt"))).toBe("made-up a\n");
    expect(existsSync(path.join(t2.folder, "manifest.json"))).toBe(true);
  });

  it("discards a writer's copy after a yes, and keeps it after a no", async () => {
    const w = world();
    const t2 = await writer(w, w.root, "t2", { change: { "a.txt": "t2's a\n" } });
    const no = io(w, { answers: [false] });
    expect(await reviewCommand(["s1/t2", "--discard"], no.io)).toBe(0);
    expect([no.asked, no.out]).toEqual([[ASKED], [KEPT("s1/t2")]]);
    expect(existsSync(t2.folder)).toBe(true);
    const yes = io(w, { answers: [true] });
    expect(await reviewCommand(["s1/t2", "--discard"], yes.io)).toBe(0);
    expect([yes.asked, yes.out]).toEqual([[ASKED], [removing(2), DISCARDED]]);
    expect(existsSync(t2.folder)).toBe(false);
    expect(read(w.at("a.txt"))).toBe("made-up a\n");
  });

  it("matches a name with a slash against the list, never as a path", async () => {
    const w = world();
    const t2 = await writer(w, w.root, "t2", { change: { "a.txt": "t2's a\n" } });
    for (const name of ["s1/../s1/t2", "./s1/t2", "s1\\t2", "s1//t2", t2.folder, "writers/s1/t2"]) {
      const r = io(w, { answers: [true] });
      expect(await reviewCommand([name], r.io)).toBe(1);
      expect(r.err).toEqual([UNKNOWN(name)]);
      expect(r.opened).toEqual([]);
    }
    expect(read(w.at("a.txt"))).toBe("made-up a\n");
  });
});

describe("where a nested or copy-mode writer's copy applies", () => {
  it("applies a nested copy into its kept parent's copy", async () => {
    const w = world();
    const t1 = await writer(w, w.root, "t1", { change: { "a.txt": "t1's a\n" } });
    const t3 = await writer(w, t1.work, "t3", { parent: "t1", change: { "b.txt": "t3's b\n" } });
    const r = io(w, { answers: [true] });
    expect(await reviewCommand(["s1/t3"], r.io)).toBe(0);
    expect(r.asked).toEqual([reviewQuestion(1, t1.work)]);
    expect(r.out).toEqual([mergedInto(1, t1.work), removing(2)]);
    expect([read(path.join(t1.work, "b.txt")), read(w.at("b.txt"))]).toEqual(["t3's b\n", "made-up b\n"]);
    expect(existsSync(t3.folder)).toBe(false);
    expect((await keptCopies("s1", w.data)).map((k) => k.record.id)).toEqual(["t1"]);
  });

  it("applies it to its parent's destination once the parent's copy is gone, saying so (W82)", async () => {
    const w = world();
    const t1 = await writer(w, w.root, "t1", { change: { "a.txt": "t1's a\n" } });
    await writer(w, t1.work, "t3", { parent: "t1", change: { "b.txt": "t3's b\n" } });
    await removeWriter(t1.folder);
    const r = io(w, { answers: [true] });
    expect(await reviewCommand(["s1/t3"], r.io)).toBe(0);
    expect(r.out).toEqual([parentGone("t3", "t1", w.root), mergedInto(1, w.root), removing(2)]);
    expect(read(w.at("b.txt"))).toBe("t3's b\n");
  });

  // The parent's merge done and the crash before its copy was removed: in the session (the parent's copy held), or in a
  // review of the parent (its copy kept, its newest log ended done; answer 116, finding 1).
  it("applies it to its parent's destination after a crash between the parent's done row and its removal", async () => {
    for (const kept of [true, false]) {
      const w = world();
      const t1 = await writer(w, w.root, "t1", { keep: kept, change: { "a.txt": "t1's a\n" } });
      await writer(w, t1.work, "t3", { parent: "t1", change: { "b.txt": "t3's b\n" } });
      const log = await startLog(t1.folder, 1, { target: w.root, backups: path.join(w.dir, "backups") });
      await addRow(log, { row: "done" });
      const r = io(w, { answers: [true] });
      expect(await reviewCommand(["s1/t3"], r.io)).toBe(0);
      expect(r.out[0]).toBe(parentGone("t3", "t1", w.root));
      expect([read(w.at("b.txt")), read(path.join(t1.work, "b.txt"))]).toEqual(["t3's b\n", "made-up b\n"]);
    }
  });

  it("applies a copy-mode writer's copy into the session's copy while that is kept, and to the real project after it is gone", async () => {
    const w = world();
    const cm = await sessionCopy(w);
    await writer(w, cm.work, "t2", { change: { "a.txt": "t2's a\n" } });
    await writer(w, cm.work, "t4", { change: { "b.txt": "t4's b\n" } });
    const before = io(w, { answers: [true] });
    expect(await reviewCommand(["s1/t2"], before.io)).toBe(0);
    expect(before.asked).toEqual([reviewQuestion(1, cm.work)]);
    expect([read(path.join(cm.work, "a.txt")), read(w.at("a.txt"))]).toEqual(["t2's a\n", "made-up a\n"]);
    await removeCopy(cm.folder); // as copy mode's own review does once applied or discarded
    const after = io(w, { answers: [true] });
    expect(await reviewCommand(["s1/t4"], after.io)).toBe(0);
    expect(after.asked).toEqual([reviewQuestion(1, w.root)]);
    expect(after.out).toEqual([sessionCopyGone("t4", w.root), mergedInto(1, w.root), removing(2)]);
    expect(read(w.at("b.txt"))).toBe("t4's b\n");
  });

  it("applies a copy-mode writer's copy to the real project while the session's copy is still under its holding name (answer 115)", async () => {
    const w = world();
    const cm = await sessionCopy(w, false);
    await writer(w, cm.work, "t2", { change: { "a.txt": "t2's a\n" } });
    const r = io(w, { answers: [true] });
    expect(await reviewCommand(["s1/t2"], r.io)).toBe(0);
    expect(r.out[0]).toBe(sessionCopyGone("t2", w.root));
    expect([read(w.at("a.txt")), read(path.join(cm.work, "a.txt"))]).toEqual(["t2's a\n", "made-up a\n"]);
  });

  // Codex's review of release 12b (answers.md, answer 130): a resumed conversation keeps its own id, s1, while its launch's
  // session copy is named by the launch's, L2; the writer's record names that copy, so its copy is found by it.
  it("applies a resumed copy-mode session's writer copy into the launch's session copy while kept, and to the real project after it is gone", async () => {
    const w = world();
    const cm = await sessionCopy(w, true, "L2");
    const take = async (id: string, change: Record<string, string>) => {
      const got = await writerCopy(cm.work, { session: "s1", id, description: `the ${id}`, copy: "L2" }, w.data, roomy);
      if ("refused" in got) throw new Error(got.refused);
      for (const [rel, text] of Object.entries(change)) writeFileSync(path.join(got.work, rel), text);
      await keep(got.folder);
      return got;
    };
    const t2 = await take("t2", { "a.txt": "t2's a\n" });
    expect(t2.record).toMatchObject({ to: cm.work, project: w.root, copy: "L2" });
    await take("t4", { "b.txt": "t4's b\n" });
    locks.asked.length = 0;
    const before = io(w, { answers: [true] });
    expect(await reviewCommand(["s1/t2"], before.io)).toBe(0);
    expect(before.asked).toEqual([reviewQuestion(1, cm.work)]);
    expect(locks.asked[0]).toBe(`${cm.folder}.lock`);
    expect([read(path.join(cm.work, "a.txt")), read(w.at("a.txt"))]).toEqual(["t2's a\n", "made-up a\n"]);
    // Its backups in that copy's own folder (the plan's A4), none in a folder named by the conversation's id.
    expect(existsSync(path.join(cm.folder, "backups", "t2"))).toBe(true);
    expect(existsSync(path.join(w.data, "copies", "s1"))).toBe(false);
    await removeCopy(cm.folder);
    const after = io(w, { answers: [true] });
    expect(await reviewCommand(["s1/t4"], after.io)).toBe(0);
    expect(after.out).toEqual([sessionCopyGone("t4", w.root), mergedInto(1, w.root), removing(2)]);
    expect(read(w.at("b.txt"))).toBe("t4's b\n");
  });

  it("records a nested writer's copy in a resumed copy-mode session with its parent's session copy and project", async () => {
    const w = world();
    const cm = await sessionCopy(w, true, "L2");
    const t1 = await writerCopy(cm.work, { session: "s1", id: "t1", description: "the t1", copy: "L2" }, w.data, roomy);
    if ("refused" in t1) throw new Error(t1.refused);
    const t3 = await writerCopy(t1.work, { session: "s1", id: "t3", description: "the t3", parent: "t1", copy: "L2" }, w.data, roomy);
    if ("refused" in t3) throw new Error(t3.refused);
    expect(t3.record).toMatchObject({ parent: "t1", project: w.root, copy: "L2" });
  });

  it("opens nothing of a copy-mode writer's copy recorded before step 32 once the session's copy is gone, and can still discard it", async () => {
    const w = world();
    const cm = await sessionCopy(w);
    const t2 = await writer(w, cm.work, "t2", { change: { "a.txt": "t2's a\n" } });
    const record = JSON.parse(read(path.join(t2.folder, "record.json")));
    delete record.project;
    writeFileSync(path.join(t2.folder, "record.json"), JSON.stringify(record));
    await removeCopy(cm.folder);
    const r = io(w, { answers: [true] });
    expect(await reviewCommand(["s1/t2"], r.io)).toBe(1);
    expect(r.err).toEqual(["Nothing was merged from t2: it failed.", KEPT("s1/t2")]);
    expect([r.opened, r.asked]).toEqual([[], []]);
    const d = io(w, { answers: [true] });
    expect(await reviewCommand(["s1/t2", "--discard"], d.io)).toBe(0);
    expect(existsSync(t2.folder)).toBe(false);
  });
});

describe("discarding a parent's kept copy that has kept nested work (W86)", () => {
  it("asks about the children, discards nothing after a no, and the parent and children after a yes", async () => {
    const w = world();
    const t1 = await writer(w, w.root, "t1", { change: { "a.txt": "t1's a\n" } });
    const t3 = await writer(w, t1.work, "t3", { parent: "t1", change: { "b.txt": "t3's b\n" } });
    const t4 = await writer(w, t1.work, "t4", { parent: "t1", change: { "a.txt": "t4's a\n" } });
    const question = discardNested("t1", [{ id: "t3", description: "the t3" }, { id: "t4", description: "the t4" }]);
    const no = io(w, { answers: [false] });
    expect(await reviewCommand(["s1/t1", "--discard"], no.io)).toBe(0);
    expect([no.asked, no.out]).toEqual([[question], [NOTHING_DISCARDED]]);
    expect([t1, t3, t4].map((t) => existsSync(t.folder))).toEqual([true, true, true]);
    const yes = io(w, { answers: [true] });
    expect(await reviewCommand(["s1/t1", "--discard"], yes.io)).toBe(0);
    expect(yes.asked).toEqual([question]);
    expect(yes.out.at(-1)).toBe(DISCARDED);
    expect([t1, t3, t4].map((t) => existsSync(t.folder))).toEqual([false, false, false]);
  });
});

// Answer 116, finding 5: each kept child's merge a crash cut short is undone before W86's yes removes its log with it.
describe("discarding a parent whose kept child's merge was cut short", () => {
  it("undoes the child's merge into the project, saying W79, before the question and the removal", async () => {
    const w = world();
    const t1 = await writer(w, w.root, "t1");
    const t3 = await writer(w, t1.work, "t3", { parent: "t1", change: { "a.txt": "t3's a\n", "b.txt": "t3's b\n" } });
    await removeWriter(t1.folder);
    await cut(w, t3); // into its parent's destination, the project, while the parent's copy was gone
    expect(read(w.at("a.txt"))).toBe("t3's a\n");
    // The parent's copy back, kept, as it was before (a stand-in for a parent kept again, made by hand).
    const again = await writer(w, w.root, "t1");
    expect(again.folder).toBe(t1.folder);
    let seen = "";
    const r = io(w, { answers: [async () => ((seen = read(w.at("a.txt"))), true)] });
    expect(await reviewCommand(["s1/t1", "--discard"], r.io)).toBe(0);
    expect(r.out[0]).toBe(mergeUndone("t3", w.root));
    expect(r.asked).toEqual([discardNested("t1", [{ id: "t3", description: "the t3" }])]);
    expect(seen).toBe("made-up a\n");
    expect([existsSync(t1.folder), existsSync(t3.folder), read(w.at("a.txt"))]).toEqual([false, false, "made-up a\n"]);
  });
});

describe("the locks an open and a discard take (A24)", () => {
  // Its own limit: 3.4 times, the rule in vitest.config.ts, of its usual 7,204 ms on CI's Windows machine (release
  // 12c's green main CI run).
  it("asks for the session's copy's, the parent's, the copy's own, then its kept children's by id, and the target's merge lock last", async () => {
    const w = world();
    const cm = await sessionCopy(w);
    const t1 = await writer(w, cm.work, "t1", { change: { "a.txt": "t1's a\n" } });
    const t10 = await writer(w, t1.work, "t10", { parent: "t1", change: { "b.txt": "t10's b\n" } });
    const t3 = await writer(w, t1.work, "t3", { parent: "t1", change: { "b.txt": "t3's b\n" } });
    const t4 = await writer(w, t1.work, "t4", { parent: "t1", change: { "a.txt": "t4's a\n" } });
    const lock = (folder: string) => `${folder}.lock`;
    locks.asked.length = 0;
    expect(await reviewCommand(["s1/t3"], io(w, { answers: [true] }).io)).toBe(0);
    expect(locks.asked).toEqual([lock(cm.folder), lock(t1.folder), lock(t3.folder), mergeLockFile(t1.work, w.data)]);
    locks.asked.length = 0;
    expect(await reviewCommand(["s1/t1", "--discard"], io(w, { answers: [false] }).io)).toBe(0);
    expect(locks.asked).toEqual([lock(cm.folder), lock(t1.folder), lock(t4.folder), lock(t10.folder)]);
    locks.asked.length = 0;
    expect(await reviewCommand(["s1/t1"], io(w, { answers: [false] }).io)).toBe(0);
    expect(locks.asked).toEqual([lock(cm.folder), lock(t1.folder), lock(t4.folder), lock(t10.folder)]);
  }, 25_000);
});

describe("the busy check before opening", () => {
  it("refuses a kept copy with no log whose target has a running box, before any screen", async () => {
    const w = world();
    await writer(w, w.root, "t2", { change: { "a.txt": "t2's a\n" } });
    const r = io(w, { answers: [true], run: docker(() => [w.root]) });
    expect(await reviewCommand(["s1/t2"], r.io)).toBe(1);
    expect(r.err).toEqual([BUSY("s1/t2")]);
    expect([r.opened, r.asked]).toEqual([[], []]);
  });

  it("refuses it the same when the listing fails", async () => {
    const w = world();
    await writer(w, w.root, "t2", { change: { "a.txt": "t2's a\n" } });
    const r = io(w, { answers: [true], run: docker(() => [], () => true) });
    expect(await reviewCommand(["s1/t2"], r.io)).toBe(1);
    expect(r.err).toEqual([BUSY("s1/t2")]);
    expect([r.opened, r.asked]).toEqual([[], []]);
  });

  it("checks a nested copy's target as worked out now, its parent's destination, not the folder it was taken from", async () => {
    const w = world();
    const t1 = await writer(w, w.root, "t1", { change: { "a.txt": "t1's a\n" } });
    await writer(w, t1.work, "t3", { parent: "t1", change: { "b.txt": "t3's b\n" } });
    await removeWriter(t1.folder);
    const busy = io(w, { answers: [true], run: docker(() => [w.root]) });
    expect(await reviewCommand(["s1/t3"], busy.io)).toBe(1);
    expect(busy.err).toEqual([BUSY("s1/t3")]);
    expect(busy.opened).toEqual([]);
    const free = io(w, { answers: [false], run: docker(() => [t1.work]) });
    expect(await reviewCommand(["s1/t3"], free.io)).toBe(0);
    expect(free.opened).toEqual([{ name: "s1/t3", readOnly: true }]);
  });
});

describe("the check after the yes", () => {
  it("refuses the merge when a box over the target starts while the question waits, writing nothing", async () => {
    const w = world();
    const t2 = await writer(w, w.root, "t2", { change: { "a.txt": "t2's a\n" } });
    let started = false;
    const r = io(w, { answers: [async () => ((started = true), true)], run: docker(() => (started ? [w.root] : [])) });
    expect(await reviewCommand(["s1/t2"], r.io)).toBe(1);
    expect(r.err).toEqual([BUSY("s1/t2")]);
    expect(read(w.at("a.txt"))).toBe("made-up a\n");
    expect(existsSync(path.join(w.root, ".tachikoma"))).toBe(false);
    expect(existsSync(path.join(t2.folder, "manifest.json"))).toBe(true);
  });

  it("waits while a second process holds the target's merge lock, saying W78", async () => {
    const w = world();
    await writer(w, w.root, "t2", { change: { "a.txt": "t2's a\n" } });
    const file = mergeLockFile(w.root, w.data);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, String(liveProcess()));
    const r = io(w, { answers: [true] });
    const done = reviewCommand(["s1/t2"], r.io);
    await until(() => r.out.includes(mergeUnderWay(w.root)));
    expect(read(w.at("a.txt"))).toBe("made-up a\n");
    unlinkSync(file);
    expect(await done).toBe(0);
    expect(read(w.at("a.txt"))).toBe("t2's a\n");
  });
});

// Release 12b plan, step 32 (answer 116, finding 2): the other command is a real second process (review-child.ts, run with
// tsx as tests/memory/oslock.test.ts runs its child), running the same reviewCommand on the same data folder. What keeps
// the two apart is then the lock files alone, never this process's queue for withLock. While the second process holds a
// lock at its question, the lock file names its pid and this process waits there, before any question of its own.
const CHILD = path.resolve("tests/sandbox/review-child.ts");
function secondProcess(w: World, args: string[]) {
  const child = spawn(process.execPath, ["--import", "tsx", CHILD, w.data, ...args], { stdio: ["pipe", "pipe", "inherit"] });
  onTestFinished(() => void child.kill());
  const said: { kind: string; text: string }[] = [];
  let rest = "";
  child.stdout.setEncoding("utf8").on("data", (d: string) => {
    const lines = (rest + d).split("\n");
    rest = lines.pop()!;
    for (const line of lines) if (line.trim()) said.push(JSON.parse(line) as { kind: string; text: string });
  });
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  const lines = (kind: string) => said.filter((s) => s.kind === kind).map((s) => s.text);
  return { pid: child.pid!, said, lines, exited, answer: (yes: boolean) => void child.stdin.write(yes ? "y\n" : "n\n") };
}
const pidIn = (lock: string) => (existsSync(lock) ? read(lock) : "");

describe("two commands on one family at once", { timeout: 60_000 }, () => {
  it("lets one of an apply and a discard of the same copy in two processes happen, the other saying the unknown line, whichever is first", async () => {
    for (const first of ["apply", "discard"] as const) {
      const w = world();
      const t2 = await writer(w, w.root, "t2", { change: { "a.txt": "t2's a\n" } });
      const other = secondProcess(w, first === "apply" ? ["s1/t2"] : ["s1/t2", "--discard"]);
      await until(() => other.lines("ask").length === 1);
      const r = io(w, { answers: [true] });
      const here = reviewCommand(first === "apply" ? ["s1/t2", "--discard"] : ["s1/t2"], r.io);
      await until(() => r.out.includes(WAITING));
      expect(pidIn(`${t2.folder}.lock`)).toBe(String(other.pid));
      expect([r.asked, r.opened]).toEqual([[], []]);
      other.answer(true);
      expect(await other.exited).toBe(0);
      expect(await here).toBe(1);
      expect(r.err).toEqual([UNKNOWN("s1/t2")]);
      expect([r.asked, r.opened]).toEqual([[], []]);
      expect(existsSync(t2.folder)).toBe(false);
      expect(read(w.at("a.txt"))).toBe(first === "apply" ? "t2's a\n" : "made-up a\n");
    }
  });

  it("finds the copy gone after waiting for a second process that discarded it", async () => {
    const w = world();
    const t2 = await writer(w, w.root, "t2", { change: { "a.txt": "t2's a\n" } });
    const lock = `${t2.folder}.lock`;
    writeFileSync(lock, String(liveProcess()));
    const r = io(w, { answers: [true] });
    const done = reviewCommand(["s1/t2"], r.io);
    await until(() => r.out.includes(WAITING));
    await removeWriter(t2.folder);
    unlinkSync(lock);
    expect(await done).toBe(1);
    expect(r.err).toEqual([UNKNOWN("s1/t2")]);
    expect(read(w.at("a.txt"))).toBe("made-up a\n");
  });

  // A parent t1 and its kept child t3. The side in the second process is started first and holds the family's locks at
  // its question while this process's side is started. Both commands end in every case, and the child is never half
  // applied.
  const family = async () => {
    const w = world();
    const t1 = await writer(w, w.root, "t1", { change: { "a.txt": "t1's a\n" } });
    const t3 = await writer(w, t1.work, "t3", { parent: "t1", change: { "a.txt": "t1's a, and t3's\n", "b.txt": "t3's b\n" } });
    return { w, t1, t3 };
  };

  it("with the child's apply first: the child applies whole to the parent's copy, then the parent's discard goes on without it", async () => {
    const { w, t1, t3 } = await family();
    const child = secondProcess(w, ["s1/t3"]);
    await until(() => child.lines("ask").length === 1);
    const parent = io(w, { answers: [true] });
    const p = reviewCommand(["s1/t1", "--discard"], parent.io);
    await until(() => parent.out.includes(WAITING));
    expect([pidIn(`${t1.folder}.lock`), pidIn(`${t3.folder}.lock`)]).toEqual([String(child.pid), String(child.pid)]);
    expect(parent.asked).toEqual([]);
    child.answer(true);
    expect(await child.exited).toBe(0);
    expect(await p).toBe(0);
    expect(child.lines("out")[0]).toBe(mergedInto(2, t1.work));
    expect(parent.asked).toEqual([ASKED]);
    expect([existsSync(t1.folder), existsSync(t3.folder)]).toEqual([false, false]);
  });

  it("with the parent's discard first and a yes: both are removed, and the child's command says the unknown line", async () => {
    const { w, t1, t3 } = await family();
    const parent = secondProcess(w, ["s1/t1", "--discard"]);
    await until(() => parent.lines("ask").length === 1);
    const child = io(w, { answers: [true] });
    const c = reviewCommand(["s1/t3"], child.io);
    await tick();
    await tick();
    expect(pidIn(`${t1.folder}.lock`)).toBe(String(parent.pid));
    expect([child.opened, child.asked]).toEqual([[], []]);
    parent.answer(true);
    expect(await parent.exited).toBe(0);
    expect(await c).toBe(1);
    expect(child.err).toEqual([UNKNOWN("s1/t3")]);
    expect([existsSync(t1.folder), existsSync(t3.folder)]).toEqual([false, false]);
    expect(read(w.at("b.txt"))).toBe("made-up b\n");
  });

  it("with the parent's discard first and a no: nothing is discarded, then the child's apply goes ahead whole", async () => {
    const { w, t1, t3 } = await family();
    const parent = secondProcess(w, ["s1/t1", "--discard"]);
    await until(() => parent.lines("ask").length === 1);
    const child = io(w, { answers: [true] });
    const c = reviewCommand(["s1/t3"], child.io);
    await tick();
    await tick();
    expect(pidIn(`${t1.folder}.lock`)).toBe(String(parent.pid));
    expect([child.opened, child.asked]).toEqual([[], []]);
    parent.answer(false);
    expect(await parent.exited).toBe(0);
    expect(await c).toBe(0);
    expect(parent.lines("out")).toEqual([NOTHING_DISCARDED]);
    expect([read(path.join(t1.work, "a.txt")), read(path.join(t1.work, "b.txt"))]).toEqual(["t1's a, and t3's\n", "t3's b\n"]);
    expect([existsSync(t1.folder), existsSync(t3.folder)]).toEqual([true, false]);
  });
});

// A review's merge of a kept copy into the project, cut for good once its a.txt is written, as a crash cuts it.
async function cut(w: World, t: { folder: string }) {
  const kept = (await keptCopies("s1", w.data)).find((k) => k.folder === t.folder);
  const copy = { folder: t.folder, manifest: kept!.manifest };
  const plan = await checkMerge(copy, { host: w.root }, { protectedOf: () => undefined });
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const step = (s: StagedStep, p: string) => {
    if (s !== "read" || p !== "b.txt") return;
    reach();
    return new Promise<void>(() => {});
  };
  const id = path.basename(t.folder);
  void writeMerge(copy, { host: w.root }, w.root, plan, { backups: backupsPlace({ kind: "project", project: w.root }, "s1", id), step });
  await reached;
}

describe("a merge of the copy that a crash cut short", () => {
  it("is undone before the screen opens, saying W79", async () => {
    const w = world();
    const t2 = await writer(w, w.root, "t2", { change: { "a.txt": "t2's a\n", "b.txt": "t2's b\n" } });
    await cut(w, t2);
    expect(read(w.at("a.txt"))).toBe("t2's a\n");
    const seen: string[] = [];
    const r = io(w, { answers: [false], onOpen: () => void seen.push(read(w.at("a.txt"))) });
    expect(await reviewCommand(["s1/t2"], r.io)).toBe(0);
    expect(r.out).toEqual([mergeUndone("t2", w.root), KEPT("s1/t2")]);
    expect(seen).toEqual(["made-up a\n"]);
  });

  it("is undone before a discard's question too, saying W79 (answer 115)", async () => {
    const w = world();
    const t2 = await writer(w, w.root, "t2", { change: { "a.txt": "t2's a\n", "b.txt": "t2's b\n" } });
    await cut(w, t2);
    const r = io(w, { answers: [true] });
    expect(await reviewCommand(["s1/t2", "--discard"], r.io)).toBe(0);
    expect(r.out[0]).toBe(mergeUndone("t2", w.root));
    expect(r.out.at(-1)).toBe(DISCARDED);
    expect(read(w.at("a.txt"))).toBe("made-up a\n");
    expect(existsSync(t2.folder)).toBe(false);
  });
});

// Release 12d build (answers.md item 27): a streamed merge of the copy cut short, its log written by hand as its write
// leaves it (release 12d plan, step 9's rows): a.txt's file made at its temporary name, whose contents the undo cannot
// read at first.
describe("a streamed merge of the copy cut short, its made file unreadable", () => {
  it("says W80 naming the temporary file and opens nothing; once the file can be read, the next open undoes the merge, saying W79", async () => {
    const w = world();
    const t2 = await writer(w, w.root, "t2", { change: { "a.txt": "t2's a\n" } });
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    const temp = "a.txt.1.00000000.tmp";
    const rows = [
      { row: "merge", target: w.root, backups: path.join(w.data, "backups") },
      { row: "file", path: "a.txt", before: { kind: "file", sha256: sha("made-up a\n") } },
      { row: "stream" },
      { row: "staged", path: "a.txt", staged: temp },
      { row: "answer", path: "a.txt", answer: "made", sha256: sha("t2's a\n") },
    ];
    writeFileSync(path.join(t2.folder, "merge-1.jsonl"), rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
    writeFileSync(w.at(temp), "t2's a\n");
    onTestFinished(() => void (hashes.unreadable = undefined));
    hashes.unreadable = w.at(temp);
    const r = io(w, { answers: [false] });
    expect(await reviewCommand(["s1/t2"], r.io)).toBe(1);
    expect(r.err).toEqual([mergeNotUndone("t2", w.root, [{ path: temp, unread: true }]), KEPT("s1/t2")]);
    expect([r.opened, existsSync(w.at(temp)), read(w.at("a.txt"))]).toEqual([[], true, "made-up a\n"]);
    hashes.unreadable = undefined;
    const again = io(w, { answers: [false] });
    expect(await reviewCommand(["s1/t2"], again.io)).toBe(0);
    expect(again.out[0]).toBe(mergeUndone("t2", w.root));
    expect([again.opened.length, existsSync(w.at(temp)), read(w.at("a.txt"))]).toEqual([1, false, "made-up a\n"]);
  });
});
