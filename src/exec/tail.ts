import type { Readable } from "node:stream";
import { MAX_TOOL_OUTPUT } from "./executor.js";

// Keeps the last `limit` characters of a stream, the twin of collect (local.ts), which keeps the first (release 12c
// plan, step 6): what a program printed last says why it ended. The newest are kept from a line start where one
// leaves any; with none, the newest characters as they are. The rest is read and dropped, so the program never blocks
// on a full pipe and a flood of output cannot exhaust memory. Claude Code's error output and a local server's log
// (step 22) are kept this way.
export function tail(stream: Readable, limit = MAX_TOOL_OUTPUT): () => string {
  let text = "";
  stream.setEncoding("utf8"); // decodes characters split across chunks
  stream.on("data", (d: string) => {
    text += d;
    if (text.length <= limit) return;
    const from = text.length - limit;
    const line = text[from - 1] === "\n" ? from : text.indexOf("\n", from) + 1;
    text = line > 0 && line < text.length ? text.slice(line) : text.slice(from);
  });
  return () => text;
}
