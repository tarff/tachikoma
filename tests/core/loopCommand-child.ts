// A second Tachikoma process for tests/core/loopCommand.test.ts that has a loop in use, run as
// `node --import tsx tests/core/loopCommand-child.ts <folder> <what>`. It takes the lock in <folder>, leaves the note naming
// it as <what>, prints "holds" (or "busy") and does nothing more until it is killed or its input closes, so none is left
// running when the test run is killed.
import { makeAndTake, writeHolder } from "../../src/core/loopLock.js";
import type { Holder } from "../../src/core/loopText.js";

const [folder, what] = process.argv.slice(2) as [string, Holder["what"]];
const lock = makeAndTake(folder);
if (lock !== "busy") writeHolder(folder, what);
process.stdin.on("end", () => process.exit()).resume();
console.log(lock === "busy" ? lock : "holds");
