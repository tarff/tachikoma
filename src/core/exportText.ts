import { marker, type Message, type ToolCall } from "./types.js";

// A tool call with its full input as JSON, and its result under it, as /export writes it (release 8a plan, choice 27);
// Ctrl+O gives the input as name: value lines instead (tui/describe.ts, callLines; TUI design pass, Task 12). A call of a
// turn still running may have no result yet.
export const callText = (c: ToolCall, result: string | undefined) =>
  `● ${c.name} ${JSON.stringify(c.input, null, 2)}\n  ⎿ ${result ?? "(not finished)"}`;

// The conversation as text to read, for /export (choice 27): a heading line per message, "You:" or "Tachikoma (<lead>):",
// then its text, each picture as its marker and each call in full. A reply is headed with the lead that wrote
// it, and one saved before replies kept their lead with the lead leading now. The notes the session added for the lead
// (a background subagent's answer, failure or stop, and a crash's "answer was lost" line) go where they arrived, as the
// lead got them, under "Subagents:" (user, 2026-11-06), though the scrollback shows them only as "t3 finished"
// (describe.ts). The notes of a changed date or setup go where they arrived too, under "Notes:", as they changed what
// the model knew, though the scrollback leaves them out (system prompt plan, choice 3). Results have no heading of
// their own, being under their calls, each found in the message right after
// its reply, as a provider may give a call an earlier turn's id. Blocks are separated by a blank line, and every line
// ends with LF alone, a message's own CRLF or CR included.
export function exportText(messages: Message[], lead: string): string {
  const blocks: { heading: string; lines: string[] }[] = [];
  for (const [i, m] of messages.entries()) {
    const after = m.role === "assistant" && messages[i + 1]?.role === "user" ? messages[i + 1]!.parts : [];
    const results = new Map(after.flatMap((p) => (p.type === "tool_result" ? [[p.callId, p.output] as const] : [])));
    let block: (typeof blocks)[number] | undefined; // this message's latest
    let picture = false; // the last part put in it was a picture
    for (const p of m.parts) {
      // A tool's pictures are named by the line ending its answer, under its call (release 8c plan, choices 10 and 34). A
      // picked resource's text and a prompt command's messages are the server's, never the user's words (choice 34), and
      // are left out, as the scrollback leaves them out (describe.ts). So is the note from long-term memory in front
      // of a first message (8d plan, step 24; Q10).
      if (p.type === "tool_result" || ((p.type === "image" || p.type === "text") && p.from === "server")) continue;
      if (p.type === "text" && p.from === "memory") continue;
      // A typed skill's text, which follows its typed `/name args`, is left out as a prompt command's messages are
      // (release 10 plan, step 15).
      if (p.type === "text" && p.from === "skill") continue;
      // So are the model's limits, for the model alone (release 12a plan, step 25).
      if (p.type === "text" && p.from === "limits") continue;
      const note = p.type === "text" && p.from === "tasks";
      const told = p.type === "text" && p.from === "note";
      // A hook's text for the model is shown as those notes are, under its own first line, `<Event> hook:` (release 8b
      // plan, Task 8).
      const hook = p.type === "text" && p.from === "hooks" ? /^(.*)\n([^]*)$/.exec(p.text) : null;
      const heading = hook ? hook[1]! : note ? "Subagents:" : told ? "Notes:"
        : m.role === "user" ? "You:" : `Tachikoma (${m.lead ?? lead}):`;
      // A shortening's layout puts "\n\n" before a section, and after a note that text opens a new block, so its line
      // breaks there are dropped (the user's choice, Task 9's code review). Only after a note: the session puts notes
      // at a message's end, so text after one is the layout's, and other text that opens a block keeps its line breaks.
      const afterNote = block?.heading === "Notes:" && heading !== "Notes:";
      if (block?.heading !== heading) {
        blocks.push((block = { heading, lines: [] }));
        picture = false;
      }
      // The user's text and pictures are one prompt, as the scrollback shows it: two pictures next to each other get a
      // space between, as the blanks between them were left out of the message (describe.ts).
      if (p.type === "text" || p.type === "image") {
        const text = p.type === "image" ? `${picture ? " " : ""}${marker(p.id)}`
          : hook ? hook[2]! : afterNote ? p.text.replace(/^[\r\n]+/, "") : p.text;
        picture = p.type === "image";
        if (heading === "You:" && block.lines.length) block.lines[block.lines.length - 1] += text;
        else block.lines.push(text);
      } else block.lines.push(callText(p, results.get(p.id)));
    }
  }
  return blocks.map((b) => `${b.heading}\n${b.lines.join("\n")}\n`).join("\n").replace(/\r\n?/g, "\n");
}
