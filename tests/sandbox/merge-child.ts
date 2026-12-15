// A writer's process for tests/sandbox/mergeRecover.test.ts (the fast-merge plan, step 10b), run as
// `node --import tsx tests/sandbox/merge-child.ts <folder> <pause>`. In <folder> (project/, data/, session/ and flags/,
// made by the test) it takes writer t2's copy of project/ into data/, changes a.txt, b.txt and c.txt and adds new/d.txt,
// and merges the copy back through the real mergeCopy, so under the real merge lock, into project/ through a box
// stand-in: the host's Node in Docker's place, as the tests' own stand-ins. Each file is recorded for Restore code in a
// real store in session/. Each helper the stand-in starts first adds its process id to flags/pids. The finish's helper
// is held before its second rename, b.txt's, once b.txt's "go" has reached it, and never let go; once flags/held names
// it (looked at every <pause> ms), one JSON line says so, with its process id, and the merge waits there, its log held
// open, until the test kills this process. A merge that ends without that says how it ended, and this process exits.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Checkpoints } from "../../src/core/checkpoints.js";
import { PermissionGate } from "../../src/core/permissions.js";
import type { Recording } from "../../src/core/session.js";
import { mergeCopy } from "../../src/core/writer.js";
import { WHERE } from "../../src/core/writerText.js";
import { LocalWorkspace } from "../../src/exec/local.js";
import { BoxWorkspace, TALK } from "../../src/sandbox/boxWorkspace.js";
import { type DockerRun, launch } from "../../src/sandbox/docker.js";
import { writerCopy } from "../../src/sandbox/writerCopy.js";

const [folder, pause] = process.argv.slice(2) as [string, string];
const project = path.join(folder, "project");
const data = path.join(folder, "data");
const session = path.join(folder, "session");
const pids = path.join(folder, "flags", "pids");
const held = path.join(folder, "flags", "held");
const say = (line: Record<string, unknown>, then?: () => void) => process.stdout.write(`${JSON.stringify(line)}\n`, then);
// Anything thrown, said in one line before this process exits, so the test fails at once with it.
const failed = (err: unknown) => say({ kind: "failed", text: err instanceof Error ? (err.stack ?? err.message) : String(err) }, () => process.exit(1));
process.on("uncaughtException", failed);
process.on("unhandledRejection", failed);

const ok = { code: 0, out: "", err: "" };
const run: DockerRun = async (args, o = {}) => {
  if (args.includes("{{.State.Running}}")) return { ...ok, out: "true\n" };
  if (args[0] !== "exec" || args[1] !== "-i") return ok;
  const rest = args.slice(args.indexOf("_") + 1);
  const mine = `{require("node:fs").appendFileSync(${JSON.stringify(pids)},process.pid+"\\n")}`;
  const hold =
    rest[0] === TALK
      ? `{const f=require("node:fs"),p=f.promises,real=p.rename;let n=0;p.rename=async(...a)=>{if(++n===2){f.writeFileSync(${JSON.stringify(held)},String(process.pid));` +
        `for(;;)await new Promise((r)=>setTimeout(r,${Number(pause)}))}return real.apply(p,a)}}`
      : "";
  return launch(process.execPath, ["-e", mine + hold + rest[0], ...rest.slice(1)], o);
};

const copy = await writerCopy(project, { session: "s1", id: "t2", description: "changes three files" }, data, { free: async () => Number.MAX_SAFE_INTEGER });
if ("refused" in copy) throw new Error(copy.refused);
for (const rel of ["a.txt", "b.txt", "c.txt", "new/d.txt"]) {
  const file = path.join(copy.work, ...rel.split("/"));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${rel}, changed\n`);
}

// The session's recorder (Session.recordMergeMany) over a real store, under prompt 1.
const store = new Checkpoints(new LocalWorkspace(project), "off");
const record = () => async (abs: string[]) => {
  const told: Recording[] = [];
  await store.beforeMany(session, 1, abs, (a) => {
    told.push({
      change: { folder: session, place: store.place, ...a.change },
      ended: (how) => {
        if (how === "never") store.never(session, a.change);
        else if (how !== "threw") store.ended(session, a.change, how.sha256, how.exec);
      },
    });
    return true;
  });
  return told;
};

const watching = setInterval(() => {
  try {
    const helper = Number(readFileSync(held, "utf8"));
    if (!helper) return;
    clearInterval(watching);
    say({ kind: "held", helper });
  } catch {}
}, Number(pause));

const gate = new PermissionGate("never", async () => false, undefined, { root: project });
const got = await mergeCopy(copy, "done", { id: "t2", description: "changes three files", stage: () => {} }, {
  gate,
  folder: project,
  data,
  where: WHERE.project,
  filesChanged: () => {},
  say: () => {},
  record,
  backups: { kind: "session", data },
  box: new BoxWorkspace("box1", run, project),
});
clearInterval(watching);
// Exits once the line is written: a pipe on Windows may not be written whole before process.exit.
say({ kind: "ended", text: typeof got.text === "function" ? got.text(got.keep) : got.text }, () => process.exit(1));
