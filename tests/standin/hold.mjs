// For the tests of loops that run the real command (tests/loopHarness.ts; release 13a plan, step 16, R8): loaded with
// `--import` before the program, so before any of Tachikoma's code runs. A round is started with the loop's own Node
// options and environment (R5), so it is loaded there too.
// - TACHI_TEST_PIDS names a file that gets this process's id, one a line, so the test can end every process it caused.
//   The test makes it, and removes it at its end: a process that finds it gone, as it starts or at any moment after,
//   whatever it waits for here or in docker.mjs, ends at once, with none of the program's own exit work.
// - TACHI_TEST_CTRL_C names a file: once it is there, the process is sent SIGINT's event once, as memory.mjs sends one,
//   which Windows cannot send a child. As from a terminal, every process the test started then gets it. A process that
//   listens for no SIGINT at that moment does not end from it.
// - TACHI_TEST_HOLD names a file: a process that is a round (TACHI_LOOP_ROUND is set), or that has the word
//   TACHI_TEST_HOLD_WORD gives among its arguments, waits here until it is there, having written its id on a line of
//   <file>.waiting. Any other process goes on at once.
// - TACHI_TEST_MODEL gives the address of the test's model server: a request to OpenRouter, whose address cannot be set,
//   goes there, and one to anywhere but this machine fails, so no test's process reaches a real service.
import { appendFileSync, constants, existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const { TACHI_TEST_PIDS: pids, TACHI_TEST_CTRL_C: ctrlC, TACHI_TEST_HOLD: hold, TACHI_TEST_HOLD_WORD: word, TACHI_LOOP_ROUND: round, TACHI_TEST_MODEL: model } = process.env;

if (pids) {
  appendFileSync(pids, `${process.pid}\n`, { flag: constants.O_WRONLY | constants.O_APPEND }); // never makes it: throws
  setInterval(() => existsSync(pids) || process.kill(process.pid, "SIGKILL"), 20).unref();
}

if (ctrlC) {
  const timer = setInterval(() => {
    if (!existsSync(ctrlC)) return;
    clearInterval(timer);
    process.emit("SIGINT", "SIGINT");
  }, 20);
  timer.unref();
}

if (model) {
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const { hostname, pathname, search } = new URL(input.url ?? input);
    if (hostname === "openrouter.ai") return real(`${model}${pathname.replace("/api/v1", "")}${search}`, init);
    if (hostname === "127.0.0.1") return real(input, init);
    throw new Error(`tests/standin/hold.mjs: a test may not reach ${hostname}`);
  };
}

if (hold && (round || (word && process.argv.slice(2).includes(word)))) {
  appendFileSync(`${hold}.waiting`, `${process.pid}\n`);
  while (!existsSync(hold)) await sleep(20);
}
