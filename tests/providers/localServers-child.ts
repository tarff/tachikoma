// A second Tachikoma process for tests/providers/localServers.test.ts, run as
// `node --import tsx tests/providers/localServers-child.ts <kind> <address> <command> <folder>`, with the environment
// the test gives it. It makes the server object for that one setting, asks it to make the address ready, prints what
// that gave (its error's words, or "ready"), ends the session and returns. The process must then end by itself, even
// while a program the command started still holds the start command's output open (answers.md item 62).
import { LocalServers } from "../../src/providers/localServers.js";
import type { ServerKind } from "../../src/providers/localText.js";

const [kind, address, command, cwd] = process.argv.slice(2) as [ServerKind, string, string, string];
const setting = { address, command };
const servers = new LocalServers({
  ...(kind === "llamacpp" ? { llamaServer: setting } : { ollamaServer: setting }),
  grey: () => {},
  cwd,
});
try {
  await servers.ready(kind, new AbortController().signal);
  console.log("ready");
} catch (e) {
  console.log((e as Error).message);
}
servers.stop();
