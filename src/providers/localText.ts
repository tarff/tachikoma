// The words of the local model servers (release 12c plan, step 1): W115 for the two server entries and W119 to W126 of
// the plan's section 5, approved by the user with the plan on 2026-12-17, copied as written. `file` is the settings
// file as messages show it. W116, W118 and W128 come with the settings and the provider in later steps.

// Each server's name in the words, its settings entry, and the article W122 puts before its name (answers.md item 13,
// the user's fix at step 1's review).
export const SERVERS = {
  llamacpp: { name: "llama.cpp", entry: "llamaServer", a: "a" },
  ollama: { name: "Ollama", entry: "ollamaServer", a: "an" },
} as const;
export type ServerKind = keyof typeof SERVERS;

// W115.
export const serverLive = (kind: ServerKind) => `"${SERVERS[kind].entry}" changes in settings.json take effect at the next launch`;

// W119: llamacpp with no setting.
export const noServerSetting = (file: string) =>
  `llamacpp: needs "llamaServer" in ${file}, such as {"llamaServer": {"address": "http://127.0.0.1:<port>", ` +
  '"command": "<your llama-server start command>"}}';

// llamacpp alone with no model name to read (release 12c plan, step 23; approved by the user at answers.md item 65):
// the reason is the model list's own words (src/providers/models.ts).
export const noModelName = (reason: string) => `llamacpp: could not read the name of the model the server is serving (${reason})`;

// W120, W121: grey, when a start begins and when it answers ready.
export const starting = (kind: ServerKind, address: string) => `Starting the ${SERVERS[kind].name} server at ${address}...`;
export const ready = (kind: ServerKind) => `The ${SERVERS[kind].name} server is ready.`;

// W122: error, something else answers.
export const notThatServer = (kind: ServerKind, address: string, file: string) =>
  `${address} answers, but not as ${SERVERS[kind].a} ${SERVERS[kind].name} server, so it is not used. Check "${SERVERS[kind].entry}" in ${file}.`;

// W123: error, nothing answers at an address on this PC and there is no command.
export const nothingAnswers = (kind: ServerKind, address: string, file: string) =>
  `Nothing answers at ${address}, and "${SERVERS[kind].entry}" in ${file} has no "command" to start a server with. ` +
  'Start it yourself, or add "command".';

// W124: error, the start command ended first; its last lines below, one to a line, when it printed any.
export const startEnded = (kind: ServerKind, code: number | string, lines: string[]) =>
  `The ${SERVERS[kind].name} server's start command ended before the server was ready (exit code ${code}).` +
  (lines.length ? ` Its last lines:\n${lines.join("\n")}` : "");

// W125: error, the wait was stopped; W126: grey, at session end.
export const stoppedWaiting = (kind: ServerKind) => `Stopped waiting for the ${SERVERS[kind].name} server; it is still starting.`;
export const stoppedServer = (kind: ServerKind) => `Stopped the ${SERVERS[kind].name} server Tachikoma started.`;
