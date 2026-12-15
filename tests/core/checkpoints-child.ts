// A process for tests/core/checkpoints.test.ts (the fast-merge plan, step 10c), run as
// `node --import tsx tests/core/checkpoints-child.ts <folder> <k>`. It records <folder>/project's a.txt to e.txt for
// Restore code under prompt 1, in a real store in <folder>/session, through a box stand-in with the batched look and
// take: the host's Node in Docker's place, as the tests' own stand-ins. Inside `each`, at file <k>, the list held open,
// one JSON line says so, and this process waits there until the test kills it. One that gets past says so and exits.
import { writeSync } from "node:fs";
import path from "node:path";
import { Checkpoints } from "../../src/core/checkpoints.js";
import { BoxWorkspace } from "../../src/sandbox/boxWorkspace.js";
import { type DockerRun, launch } from "../../src/sandbox/docker.js";

const [folder, at] = process.argv.slice(2) as [string, string];
const project = path.join(folder, "project");
// Written whole before anything more runs, as the wait below lets nothing else run.
const say = (line: Record<string, unknown>) => writeSync(1, `${JSON.stringify(line)}\n`);
// Anything thrown, said in one line before this process exits, so the test fails at once with it.
const failed = (err: unknown) => {
  say({ kind: "failed", text: err instanceof Error ? (err.stack ?? err.message) : String(err) });
  process.exit(1);
};
process.on("uncaughtException", failed);
process.on("unhandledRejection", failed);

const ok = { code: 0, out: "", err: "" };
const run: DockerRun = async (args, o = {}) => {
  if (args.includes("{{.State.Running}}")) return { ...ok, out: "true\n" };
  if (args[0] !== "exec" || args[1] !== "-i") return ok;
  const rest = args.slice(args.indexOf("_") + 1);
  return launch(process.execPath, ["-e", ...rest], o);
};

const store = new Checkpoints(new BoxWorkspace("box1", run, project), "live");
const given = ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"].map((n) => path.join(project, n));
await store.beforeMany(path.join(folder, "session"), 1, given, (_a, k) => {
  if (k !== Number(at)) return true;
  say({ kind: "held" });
  // `each` is not awaited, so this holds the batch here, its list open, until the process is killed.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  return true;
});
say({ kind: "ended" });
process.exit(1);
