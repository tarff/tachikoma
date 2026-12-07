// The stand-in uv, sfw and Python for tests/search/install.test.ts (release 11 plan, step 10). Memory's stand-in
// (tests/standin/uv.mjs) cannot be reused as it is: its Python answers `-c` with nothing, where search's installer asks
// the environment's Python what this machine can run, and its uv takes any arguments, where the real one refuses
// search's lock without `--exclude-newer "7 days"` (release 11 step 1). Nothing is fetched and nothing is installed.
//
// Run as `node standin-python.mjs <uv's arguments>` it acts as uv: it records its arguments and environment and makes
// the environment folder uv would make (UV_PROJECT_ENVIRONMENT), with a stand-in for the environment's own Python in
// it. That stand-in is a script at the Python's own path, which the test starts with Node; it loads this file again,
// which then acts as that Python, taking only `-I -B -c` (no bytecode written): `-I -B -c <code> <program>` (the
// installer's question) prints what PyTorch would report, and `-I -B -c <code> <program> <model folder>` (the
// installer's check, its code calling check()) prints what loading the model and encoding one question gave.
// Run as `node standin-python.mjs --sfw <program> <arguments>` it acts as sfw: it records the rest and runs it as a
// program, passing on its output and exit code.
//
// Told by the environment:
// - TACHI_TEST_UV_RECORD: a file that gets one JSON line per start, for uv, the Python, sfw and the orphan alike;
// - TACHI_TEST_UV_HOLD: a file whose existence releases uv; until it exists uv holds, having recorded its start;
// - TACHI_TEST_UV_FAIL: uv writes this to its error stream and exits 1, making nothing;
// - TACHI_TEST_UV_NO_PYTHON: uv makes the folder but no Python in it;
// - TACHI_TEST_UV_ORPHAN: a file whose existence ends the orphan: uv starts a process of its own that it does not wait
//   for (the orphan), which writes a file into uv's environment folder every 20 ms until that file exists, and then uv
//   fails, as a wrapper that exits while what it started goes on;
// - TACHI_TEST_SEARCH_MACHINE: the JSON the Python prints, {"device":"cpu","bfloat16":false} when not set;
// - TACHI_TEST_SEARCH_PROBE_FAIL: the Python writes this to its error stream and exits 1;
// - TACHI_TEST_SEARCH_CHECK: the JSON the check prints; when not set, the token ids <bos>, a word and <eos>, a vector
//   of the 768 numbers the model names, and the length 1;
// - TACHI_TEST_SEARCH_CHECK_FAIL: the check writes this to its error stream and exits 1.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const me = process.argv[1];
const python = path.basename(me).startsWith("python");
const role = python ? "python" : process.argv[2] === "--sfw" ? "sfw" : process.argv[2] === "--orphan" ? "orphan" : "uv";
const args = process.argv.slice(role === "sfw" || role === "orphan" ? 3 : 2);
const record = process.env.TACHI_TEST_UV_RECORD;
if (record) {
  const line = { as: role, file: me, args, cwd: process.cwd(), env: process.env, pid: process.pid, ppid: process.ppid };
  appendFileSync(record, `${JSON.stringify(line)}\n`);
}

// The real uv's refusal when the lock records a cooldown the command line does not give (release 11 step 1, runs A and
// E, under UV_NO_CONFIG=1).
const cooled = (a) => a.some((x, i) => x === "--exclude-newer" && a[i + 1] === "7 days");

if (role === "sfw") {
  const child = spawn(args[0], args.slice(1), { stdio: "inherit", windowsHide: true });
  child.on("close", (code) => {
    process.exitCode = code ?? 1;
  });
} else if (role === "orphan") {
  // args: the folder it writes into, and the file whose existence ends it. Its writes may fail once its folder is
  // gone; it goes on.
  const [folder, end] = args;
  for (let n = 0; !existsSync(end); n++) {
    try {
      mkdirSync(folder, { recursive: true });
      writeFileSync(path.join(folder, `late-${n}.txt`), "written after the wrapper ended\n");
    } catch {
      // its folder was taken away; it keeps trying, as a stray process would
    }
    await sleep(20);
  }
} else if (python) {
  const asked = args[0] === "-I" && args[1] === "-B" && args[2] === "-c";
  if (asked && args.length === 6 && args[3].includes(".check(")) {
    if (process.env.TACHI_TEST_SEARCH_CHECK_FAIL) {
      process.stderr.write(`${process.env.TACHI_TEST_SEARCH_CHECK_FAIL}\n`);
      process.exitCode = 1;
    } else {
      const fine = '{"ids": [2, 100, 1], "width": 768, "dimension": 768, "length": 1.0}';
      process.stdout.write(`${process.env.TACHI_TEST_SEARCH_CHECK ?? fine}\n`);
    }
  } else if (asked && args.length === 5) {
    if (process.env.TACHI_TEST_SEARCH_PROBE_FAIL) {
      process.stderr.write(`${process.env.TACHI_TEST_SEARCH_PROBE_FAIL}\n`);
      process.exitCode = 1;
    } else {
      process.stdout.write(`${process.env.TACHI_TEST_SEARCH_MACHINE ?? '{"device": "cpu", "bfloat16": false}'}\n`);
    }
  } else {
    process.stderr.write(`the stand-in Python was given ${JSON.stringify(args)}\n`);
    process.exitCode = 2;
  }
} else {
  const hold = process.env.TACHI_TEST_UV_HOLD;
  while (hold && !existsSync(hold)) await sleep(20);
  const env = process.env.UV_PROJECT_ENVIRONMENT;
  const bin = path.join(env, process.platform === "win32" ? "Scripts" : "bin");
  if (args.includes("--locked") && !cooled(args)) {
    process.stderr.write("Resolving despite existing lockfile due to removal of global exclude newer\n");
    process.stderr.write("error: The lockfile at `uv.lock` needs to be updated, but `--locked` was provided.\n");
    process.exitCode = 1;
  } else if (process.env.TACHI_TEST_UV_ORPHAN) {
    const orphan = spawn(process.execPath, [me, "--orphan", env, process.env.TACHI_TEST_UV_ORPHAN], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    orphan.unref();
    process.stderr.write("error: a made-up failure, with a process left running\n");
    process.exitCode = 1;
  } else if (process.env.TACHI_TEST_UV_FAIL) {
    process.stderr.write(`${process.env.TACHI_TEST_UV_FAIL}\n`);
    process.exitCode = 1;
  } else {
    mkdirSync(bin, { recursive: true });
    if (!process.env.TACHI_TEST_UV_NO_PYTHON) {
      const file = path.join(bin, process.platform === "win32" ? "python.exe" : "python");
      // Node reads a file of any other ending as CommonJS; the import brings in this file as the Python.
      writeFileSync(file, `import(${JSON.stringify(pathToFileURL(import.meta.filename).href)});\n`);
    }
  }
}
