// A second Tachikoma process for tests/core/loopLock.test.ts, run as
// `node --import tsx tests/core/loopLock-child.ts <mode> <folder> <go> [<what>]`. It prints "ready", waits until the file
// <go> is there, tries the lock in <folder> once and prints "took", "busy" or "missing".
// - take: as a round does, which never makes the folder.
// - make: as every other holder does, making the folder first.
// Having taken it, it leaves the note naming it as <what>, if one is given, and holds the lock until an "exit" line comes
// in or it is killed. It never lets the lock go itself.
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { makeAndTake, take, writeHolder } from "../../src/core/loopLock.js";
import type { Holder } from "../../src/core/loopText.js";

const [mode, folder, go, what] = process.argv.slice(2) as ["take" | "make", string, string, Holder["what"] | undefined];

console.log("ready");
while (!existsSync(go)) await sleep(20);
const lock = mode === "take" ? take(folder) : makeAndTake(folder);
if (typeof lock === "string") {
  console.log(lock);
} else {
  if (what) writeHolder(folder, what);
  console.log("took");
  createInterface({ input: process.stdin }).on("line", (line) => {
    if (line === "exit") process.exit();
  });
}
