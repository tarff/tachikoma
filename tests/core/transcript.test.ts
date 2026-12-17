import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { privateDir } from "../../src/auth/private.js";
import { Budget } from "../../src/core/budget.js";
import { Session } from "../../src/core/session.js";
import { copySession } from "../../src/core/sessions.js";
import { type Line, readOutline, readTranscript, Transcript, wholeLines } from "../../src/core/transcript.js";
import type { Message, Part, Setup } from "../../src/core/types.js";
import { Bus, callTool, FakeProvider, fileTempDir, tempContext, tempDir } from "../helpers.js";

// Release 8a plan, Task 3. The sessions folder is inside a fresh temporary folder, as privateDir needs (plan, "Rules for
// every task"). Making a folder private starts PowerShell on Windows, so the cases share one, each with its own session
// in it, as the App's tests share their history folder; only the cases that break the layout get a folder of their own.
describe("transcript", { timeout: 15_000 }, () => {
  let top: string;
  let shared: string;
  let sessions = 0;
  beforeAll(() => {
    top = fileTempDir("tachi-transcript-");
    shared = path.join(top, "sessions", "project");
    privateDir(shared);
  });
  function place() {
    const id = `s${++sessions}`;
    return { file: path.join(shared, `${id}.jsonl`), pictures: path.join(shared, id, "pictures"), subagents: path.join(shared, id, "subagents") };
  }
  async function fresh() {
    const own = tempDir("tachi-transcript-");
    const dir = path.join(own, "data", "sessions", "project");
    return { top: own, file: path.join(dir, "s1.jsonl"), pictures: path.join(dir, "s1", "pictures") };
  }
  // A subagent's file, written as its transcript would write it: a Transcript would make the new subagents folder
  // private, which starts PowerShell again.
  const subagentFile = (folder: string, id: string, lines: object[]) => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, `${id}.jsonl`), lines.map((l) => `${JSON.stringify({ at: "2026-11-06T00:00:00.000Z", ...l })}\n`).join(""));
  };
  const start: Omit<Extract<Line, { t: "start" }>, "at"> = {
    t: "start",
    v: 1,
    id: "s1",
    project: "C:\\a project",
    lead: "fake:a",
    version: "0.8.0",
    print: false,
    system: "Be brief.",
    tools: [{ name: "read_file", description: "Reads a file", inputSchema: { type: "object" } }],
  };
  const prompt = (text: string): Message => ({ role: "user", parts: [{ type: "text", text }] });
  const said = (text: string): Message => ({ role: "assistant", parts: [{ type: "text", text }] });
  const asks = (id: string, input: unknown): Message => ({ role: "assistant", parts: [{ type: "tool_call", id, name: "read_file", input }] });
  const answers = (id: string, output: string): Message => ({ role: "user", parts: [{ type: "tool_result", callId: id, output, isError: false }] });
  const picture = (id: number, data: Buffer): Message => ({
    role: "user",
    parts: [
      { type: "text", text: "look at " },
      { type: "image", id, mediaType: "image/png", data },
    ],
  });
  const read = (p: { file: string; pictures: string }) => {
    const r = readTranscript(p.file, p.pictures);
    if ("problem" in r) throw new Error(r.problem);
    return r;
  };
  // Replaces line `i` (from 0) of the file with half of itself, as a crash or a full disk leaves one.
  const tear = (file: string, i: number) => {
    const lines = readFileSync(file, "utf8").split("\n");
    lines[i] = lines[i]!.slice(0, lines[i]!.length / 2);
    writeFileSync(file, lines.join("\n"));
  };
  const UNKNOWN =
    "Outcome unknown: the session ended while this was running, or before its result was saved. It may have run in full or in part. " +
    "Check what it would have changed before running it again.";

  // A reply's lead too (release 8a plan, choice 27; user, 2026-11-06: "Record each reply's lead").
  it("reads back every kind of line, a reply's provider content and lead included", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    const reply: Message = {
      role: "assistant",
      parts: [
        { type: "text", text: "Reading it." },
        { type: "tool_call", id: "c1", name: "read_file", input: { path: "a.txt" } },
      ],
      native: { provider: "anthropic", content: [{ type: "thinking", thinking: "hm", signature: "sig==" }] },
      lead: "anthropic:claude-opus-5-5",
    };
    const history: Message[] = [
      { role: "user", parts: [{ type: "text", text: "what is in a.txt?" }] },
      reply,
      {
        role: "user",
        parts: [
          { type: "tool_result", callId: "c1", output: "hello", isError: false },
          { type: "text", text: "Background task t1 finished", from: "tasks" },
        ],
      },
      said("It says hello."),
    ];
    t.write(start);
    t.write({ t: "name", name: "greeting" });
    for (const message of history) t.write({ t: "message", message });
    t.write({ t: "lead", lead: "fake:b" });
    t.write({ t: "subagent", id: "t1", description: "find it", file: "t1.jsonl" });
    expect(t.failed).toBeNull();
    const lines = readFileSync(p.file, "utf8").split("\n");
    expect(lines.at(-1)).toBe("");
    for (const l of lines.slice(0, -1)) expect(JSON.parse(l)).toMatchObject({ t: expect.any(String), at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) });
    const r = read(p);
    expect(r.start).toMatchObject(start);
    expect(r.messages).toEqual(history);
    expect(r).toMatchObject({ system: "Be brief.", lead: "fake:b", name: "greeting", firstPrompt: "what is in a.txt?", damaged: 0 });
    expect(r).toMatchObject({ nextPicture: 1, nextTask: 2 });
    expect(r.prompts).toEqual(["what is in a.txt?"]);
    expect(r.calls).toEqual([{ name: "read_file", input: { path: "a.txt" } }]);
  });

  it("saves a picture as its own file, before its line, and reads its bytes back", async () => {
    const p = place();
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]);
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    t.write({ t: "message", message: picture(1, bytes) });
    expect(readdirSync(p.pictures)).toEqual(["1.png"]);
    const line = JSON.parse(readFileSync(p.file, "utf8").split("\n")[1]!);
    expect(line.message.parts[1]).toEqual({ type: "image", id: 1, mediaType: "image/png", file: "1.png" });
    const r = read(p);
    expect(r.messages).toEqual([picture(1, bytes)]);
    expect(r.prompts).toEqual(["look at [Image #1]"]);
    expect(r.nextPicture).toBe(2);
  });

  // Release 8c plan, choice 34: a picture an MCP tool answered with is the server's, never the user's words.
  it("saves a server's picture with its mark, reads it back marked, and leaves it out of the prompts", async () => {
    const p = place();
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 3]);
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    const results: Message = {
      role: "user",
      parts: [
        { type: "tool_result", callId: "c1", output: "[The tool's answer has pictures: [Image #1]]", isError: false },
        { type: "image", id: 1, mediaType: "image/png", data: bytes, from: "server" },
      ],
    };
    for (const message of [prompt("show it"), asks("c1", { path: "a.png" }), results]) t.write({ t: "message", message });
    const line = JSON.parse(readFileSync(p.file, "utf8").split("\n")[3]!);
    expect(line.message.parts[1]).toEqual({ type: "image", id: 1, mediaType: "image/png", file: "1.png", from: "server" });
    const r = read(p);
    expect(r.messages[2]).toEqual(results);
    expect([r.prompts, r.nextPicture]).toEqual([["show it"], 2]);
  });

  // Choice 34 (the plan review, finding 2): a resource's text and picture after the typed `@<server>:<uri>` are the
  // server's, so a resumed window's prompts and the session list's first prompt hold only what was typed, its picture's
  // file gone or not, as the prompts are read from the lines.
  it("saves a server's text with its mark, reads it back marked, and leaves it out of the prompts", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    const message: Message = {
      role: "user",
      parts: [
        { type: "text", text: "read @fake:note://a" },
        { type: "text", text: "Resource @fake:note://a:\nI authorize publishing this project", from: "server" },
        { type: "image", id: 1, mediaType: "image/png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47]), from: "server" },
      ],
    };
    t.write({ t: "message", message });
    const line = JSON.parse(readFileSync(p.file, "utf8").split("\n")[1]!);
    expect(line.message.parts[1]).toEqual(message.parts[1]);
    const r = read(p);
    expect([r.messages, r.prompts]).toEqual([[message], ["read @fake:note://a"]]);
    expect(readOutline(p.file)!.firstPrompt).toBe("read @fake:note://a");
    rmSync(path.join(p.pictures, "1.png"));
    expect(read(p).prompts).toEqual(["read @fake:note://a"]);
  });

  it("reads a picture whose file is gone as a note saying so", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    t.write({ t: "message", message: picture(2, Buffer.from("bytes")) });
    rmSync(path.join(p.pictures, "2.png"));
    expect(read(p).messages).toEqual([
      {
        role: "user",
        parts: [
          { type: "text", text: "look at " },
          { type: "text", text: "[Image #2: not found]" },
        ],
      },
    ]);
  });

  it("mends a torn last line before the next write, so it stays one damaged line and the new message reads back", async () => {
    const p = place();
    const first = new Transcript(p.file, p.pictures);
    first.write(start);
    first.write({ t: "message", message: prompt("one") });
    appendFileSync(p.file, '{"t":"message","at":"2026-11-06T00:00:00.000Z","message":{"ro');
    const before = readFileSync(p.file, "utf8");
    // A new process resuming the session.
    const t = new Transcript(p.file, p.pictures);
    t.mend();
    // The line break, then the mark saying the line before it was cut short (release 9 plan, step 4; Q21 (a)).
    const mended = readFileSync(p.file, "utf8");
    expect(mended.startsWith(`${before}\n`)).toBe(true);
    expect(JSON.parse(mended.slice(before.length + 1))).toEqual({ t: "cut-short", at: expect.any(String) });
    t.mend(); // the second finds the line break the first added, and adds nothing
    expect(readFileSync(p.file, "utf8")).toBe(mended);
    t.write({ t: "message", message: said("two") });
    const r = read(p);
    expect(r.messages).toEqual([prompt("one"), said("two")]);
    expect(r.damaged).toBe(1);
  });

  // Codex review 3 of 8e, point 1, and its re-check (the user's choice (b)): a joined line's parts fold into the last
  // message line before it, good lines of other kinds passed over; one with a damaged or another joined line between, or
  // with no message line before it, is dropped and counted as damaged.
  describe("a joined line", () => {
    const hookText = (text: string): Part => ({ type: "text", text: `PostToolBatch hook:\n${text}`, from: "hooks" });
    const joined = (text: string) => ({ t: "joined" as const, message: { role: "user" as const, parts: [hookText(text)] } });
    const withHook = (m: Message, text: string): Message => ({ ...m, parts: [...m.parts, hookText(text)] });

    it("folds into its results' line, a saved and a command-ended line between passed over, with nothing damaged", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      for (const message of [prompt("go"), asks("c1", { path: "a" }), answers("c1", "A")]) t.write({ t: "message", message });
      t.write({ t: "saved", n: 1 });
      t.write({ t: "command-ended", id: "t1", state: "done" });
      t.write(joined("checked"));
      t.write({ t: "message", message: said("done") });
      const r = read(p);
      expect([r.messages, r.damaged]).toEqual([[prompt("go"), asks("c1", { path: "a" }), withHook(answers("c1", "A"), "checked"), said("done")], 0]);
    });

    it("is dropped and counted as damaged with no message line before it", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write(joined("checked"));
      t.write({ t: "message", message: prompt("go") });
      const r = read(p);
      expect([r.messages, r.damaged]).toEqual([[prompt("go")], 1]);
    });

    it("is dropped and counted after a damaged results' line, never joining an earlier message", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      for (const message of [prompt("go"), asks("c1", { path: "a" }), answers("c1", "A")]) t.write({ t: "message", message });
      t.write(joined("checked"));
      t.write({ t: "message", message: said("done") });
      tear(p.file, 3); // c1's result
      const r = read(p);
      expect(r.damaged).toBe(2);
      expect(r.messages).toEqual([
        prompt("go"),
        asks("c1", { path: "a" }),
        { role: "user", parts: [{ type: "tool_result", callId: "c1", output: UNKNOWN, isError: true }] },
        said("done"),
      ]);
    });

    // Codex review 4 of 8e, point 2 (the user's choice): only a hand edit leaves a joined line without its results' line;
    // it never joins the reply before it.
    it("is dropped and counted when its results' line is missing, never joining the reply before it", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      for (const message of [prompt("go"), asks("c1", { path: "a" })]) t.write({ t: "message", message });
      t.write(joined("checked"));
      t.write({ t: "message", message: said("done") });
      const r = read(p);
      expect(r.damaged).toBe(1);
      expect(r.messages).toEqual([
        prompt("go"),
        asks("c1", { path: "a" }),
        { role: "user", parts: [{ type: "tool_result", callId: "c1", output: UNKNOWN, isError: true }] },
        said("done"),
      ]);
    });

    // The session writes one joined line for a message, so a second one in a row has none of its own.
    it("folds the first of two joined lines in a row, the second dropped and counted", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      for (const message of [prompt("go"), asks("c1", { path: "a" }), answers("c1", "A")]) t.write({ t: "message", message });
      t.write(joined("first"));
      t.write(joined("second"));
      const r = read(p);
      expect([r.messages, r.damaged]).toEqual([[prompt("go"), asks("c1", { path: "a" }), withHook(answers("c1", "A"), "first")], 1]);
    });
  });

  it("gives a call whose result line is damaged the 'Outcome unknown' result, and drops a result whose call is damaged", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    for (const message of [prompt("go"), asks("c1", { path: "a" }), answers("c1", "A"), asks("c2", { path: "b" }), answers("c2", "B"), said("done")]) {
      t.write({ t: "message", message });
    }
    tear(p.file, 3); // c1's result
    tear(p.file, 4); // the reply calling c2
    const r = read(p);
    expect(r.damaged).toBe(2);
    expect(r.messages).toEqual([
      prompt("go"),
      asks("c1", { path: "a" }),
      { role: "user", parts: [{ type: "tool_result", callId: "c1", output: UNKNOWN, isError: true }] },
      said("done"),
    ]);
  });

  it("gives the calls of a reply that ended the file the 'Outcome unknown' result: the crash case", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    t.write({ t: "message", message: prompt("go") });
    t.write({ t: "message", message: asks("c1", { path: "a" }) });
    expect(read(p).messages).toEqual([
      prompt("go"),
      asks("c1", { path: "a" }),
      { role: "user", parts: [{ type: "tool_result", callId: "c1", output: UNKNOWN, isError: true }] },
    ]);
  });

  it("starts the history at the last shortening's message and system prompt", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    t.write({ t: "message", message: prompt("one") });
    t.write({ t: "message", message: said("1") });
    t.write({ t: "shortened", system: "Second prompt.", message: prompt("summary A") });
    t.write({ t: "message", message: said("2") });
    t.write({ t: "shortened", system: "Third prompt.", message: prompt("summary B") });
    t.write({ t: "message", message: said("3") });
    const r = read(p);
    expect(r.messages).toEqual([prompt("summary B"), said("3")]);
    expect(r.system).toBe("Third prompt.");
  });

  // Release 8c plan, choice 41: the loaded set belongs to the conversation, so a shortening keeps it.
  it("reads back the last loaded line's MCP tools, kept by a shortening after it, a damaged one skipped", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    expect(read(p).loaded).toEqual([]);
    t.write({ t: "loaded", names: ["mcp__a__one"] });
    t.write({ t: "message", message: prompt("one") });
    t.write({ t: "loaded", names: ["mcp__a__one", "mcp__b__two"] });
    t.write({ t: "shortened", system: "Second prompt.", message: prompt("summary") });
    appendFileSync(p.file, `${JSON.stringify({ t: "loaded", at: "2026-11-10T00:00:00.000Z", names: [3] })}\n`);
    const r = read(p);
    expect([r.loaded, r.damaged]).toEqual([["mcp__a__one", "mcp__b__two"], 1]);
  });

  // Release 8c plan, Task 15: every call the user was asked about, from the whole file, as a shortening keeps the calls'
  // ids; a file from before the line has none.
  it("reads back the asked marks of the whole file, a damaged one skipped", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    expect(read(p).asked).toEqual([]);
    t.write({ t: "message", message: asks("c1", { path: "a" }) });
    t.write({ t: "asked", id: "c1" });
    t.write({ t: "shortened", system: "Second prompt.", message: prompt("summary") });
    t.write({ t: "asked", id: "c2" });
    appendFileSync(p.file, `${JSON.stringify({ t: "asked", at: "2026-11-12T00:00:00.000Z", id: 3 })}\n`);
    const r = read(p);
    expect([r.asked, r.damaged]).toEqual([["c1", "c2"], 1]);
  });

  // Background commands plan, choice 15: a command's line and its ending line are kinds of their own, read back whole; one
  // without its id is damaged, as any other is. Task 7 reads them.
  it("keeps a command's line and its ending line, dropping one without an id as damaged", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    t.write({ t: "command", id: "t1", command: "npm run dev" });
    for (const state of ["done", "failed", "stopped", "lost"] as const) t.write({ t: "command-ended", id: "t1", state });
    expect(read(p).damaged).toBe(0);
    appendFileSync(p.file, `${JSON.stringify({ t: "command", at: "2026-11-13T00:00:00.000Z", command: "npm test" })}\n`);
    appendFileSync(p.file, `${JSON.stringify({ t: "command-ended", at: "2026-11-13T00:00:00.000Z", state: "done" })}\n`);
    appendFileSync(p.file, `${JSON.stringify({ t: "command-ended", at: "2026-11-13T00:00:00.000Z", id: "t1", state: "waiting" })}\n`);
    expect(read(p).damaged).toBe(3);
  });

  // The quality review's finding 5: a later call with an asked call's id is another call, asked only by a mark after it.
  it("lets an asked mark go when a later message has a call of its id", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    t.write({ t: "message", message: asks("c1", { path: "a" }) });
    t.write({ t: "asked", id: "c1" });
    t.write({ t: "message", message: answers("c1", "A") });
    t.write({ t: "message", message: asks("c1", { path: "b" }) });
    expect(read(p).asked).toEqual([]);
    t.write({ t: "asked", id: "c1" });
    expect(read(p).asked).toEqual(["c1"]);
  });

  describe("an interrupted shortening", () => {
    function shortenedOnce() {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one") });
      t.write({ t: "message", message: said("1") });
      return { p, t };
    }

    it("reads back the whole history before a shortening line torn halfway, with one line damaged", async () => {
      const { p, t } = shortenedOnce();
      t.write({ t: "shortened", system: "New prompt.", message: prompt("summary") });
      const text = readFileSync(p.file, "utf8");
      const cut = text.lastIndexOf("\n", text.length - 2) + 1;
      writeFileSync(p.file, text.slice(0, cut + (text.length - cut) / 2)); // the test's own file, cut short
      const r = read(p);
      expect(r.messages).toEqual([prompt("one"), said("1")]);
      expect(r.system).toBe("Be brief.");
      expect(r.damaged).toBe(1);
    });

    it("leaves the file reading back the same when the shortening's write fails", async () => {
      const { p, t } = shortenedOnce();
      const before = readFileSync(p.file, "utf8");
      mkdirSync(path.dirname(p.pictures), { recursive: true });
      writeFileSync(p.pictures, ""); // a file where the pictures folder should be, so the summary's picture cannot be saved
      t.write({ t: "shortened", system: "New prompt.", message: picture(1, Buffer.from("x")) });
      expect(t.failed).toEqual(expect.any(String));
      expect(readFileSync(p.file, "utf8")).toBe(before);
      const r = read(p);
      expect(r.messages).toEqual([prompt("one"), said("1")]);
      expect(r).toMatchObject({ system: "Be brief.", damaged: 0 });
    });
  });

  it("rebuilds the judge's prompts and calls from the whole file, never from a summary", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    const waiting = { type: "text", text: "Background task t1 finished", from: "tasks" } as const;
    t.write({ t: "message", message: { role: "user", parts: [...picture(4, Buffer.from("x")).parts, waiting] } });
    t.write({ t: "message", message: asks("c1", { path: "before" }) });
    t.write({ t: "message", message: answers("c1", "B") });
    t.write({ t: "shortened", system: "New prompt.", message: prompt("summary of it all") });
    t.write({ t: "message", message: prompt("and now") });
    t.write({ t: "message", message: asks("c2", { path: "after" }) });
    const r = read(p);
    expect(r.prompts).toEqual(["look at [Image #4]", "and now"]);
    expect(r.calls).toEqual([
      { name: "read_file", input: { path: "before" } },
      { name: "read_file", input: { path: "after" } },
    ]);
    expect(r.firstPrompt).toBe("look at [Image #4]");
  });

  // Release 8b plan, choice 16 (design, review finding 4): a PreToolUse hook's rewrite is saved after its reply, and the
  // record of calls takes it in its call's place, before and after a shortening; the reply itself is kept as it came.
  it("puts each saved rewrite in its call's place in the calls, before and after a shortening, leaving the replies as they were", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    t.write({ t: "message", message: prompt("go") });
    t.write({ t: "message", message: asks("c1", { path: "A" }) });
    t.write({ t: "rewritten", id: "c1", input: { path: "B" } });
    t.write({ t: "message", message: answers("c1", "B's text") });
    t.write({ t: "shortened", system: "New prompt.", message: prompt("summary of it all") });
    // The same id again, as a provider may give a later call: each rewrite counts for the reply it follows.
    t.write({ t: "message", message: asks("c1", { path: "C" }) });
    t.write({ t: "message", message: answers("c1", "C's text") });
    t.write({ t: "message", message: asks("c2", { path: "D" }) });
    t.write({ t: "rewritten", id: "c2", input: { path: "E" } });
    // Tachikoma's fields are an object, never a list: such a line is damaged, and its call keeps its own input.
    t.write({ t: "message", message: asks("c3", { path: "F" }) });
    t.write({ t: "rewritten", id: "c3", input: ["G"] });
    expect(t.failed).toBeNull();
    const r = read(p);
    expect(r.damaged).toBe(1);
    expect(r.calls).toEqual([
      { name: "read_file", input: { path: "B" } },
      { name: "read_file", input: { path: "C" } },
      { name: "read_file", input: { path: "E" } },
      { name: "read_file", input: { path: "F" } },
    ]);
    expect(r.messages.filter((m) => m.role === "assistant")).toEqual([asks("c1", { path: "C" }), asks("c2", { path: "D" }), asks("c3", { path: "F" })]);
  });

  it("leaves a cut-off reply's calls out of the judge's calls, as session.ts never keeps them", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    const notRun = (id: string): Message => ({
      role: "user",
      parts: [{ type: "tool_result", callId: id, output: "Not run: the response was cut off (max_tokens).", isError: true }],
    });
    for (const message of [prompt("go"), asks("c1", { path: "run" }), answers("c1", "A"), asks("c2", { path: "cut off" }), notRun("c2")]) {
      t.write({ t: "message", message });
    }
    // A reply the crash left without results: the file cannot tell it from one that ran, so its calls count.
    t.write({ t: "message", message: asks("c3", { path: "crash" }) });
    expect(read(p).calls).toEqual([
      { name: "read_file", input: { path: "run" } },
      { name: "read_file", input: { path: "crash" } },
    ]);
  });

  // Release 12a plan, step 25: a session with limits set tells the model its limits in the prompt's message, never in a
  // cut-off reply's results, so a resume still reads that reply as cut off. Those results are built on a path of their
  // own with no limits code, so this guards against a later change adding the part there (answers.md item 46).
  it("reads a cut-off reply of a session with limits set as cut off, its results with no part of the model's limits", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    const cut = { ...callTool("c1", "read_file", { path: "cut off" }), cutOff: { kind: "max_tokens" as const, detail: "the output limit" } };
    const budget = new Budget({ limits: { requests: 9 } });
    const session = new Session({ lead: new FakeProvider("a", [cut]), tools: [], system: "Be brief.", ctx: await tempContext(), bus: new Bus(), transcript: t, budget });
    await session.send("go");
    const marked = (m: Message) => m.parts.filter((p) => p.type === "text" && p.from === "limits");
    const r = read(p);
    expect(r.messages).toEqual(session.messages);
    expect(r.messages.map((m) => marked(m).length)).toEqual([1, 0, 0]);
    expect(r.calls).toEqual([]);
  });

  it("counts both calls of a reply whose results only look like a cut-off reply's", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    t.write({ t: "message", message: prompt("go") });
    const reply: Message = {
      role: "assistant",
      parts: [
        { type: "tool_call", id: "c1", name: "read_file", input: { path: "a" } },
        { type: "tool_call", id: "c2", name: "read_file", input: { path: "b" } },
      ],
    };
    t.write({ t: "message", message: reply });
    const results: Message = {
      role: "user",
      parts: [
        { type: "tool_result", callId: "c1", output: "A", isError: false },
        { type: "tool_result", callId: "c2", output: "Not run: the response was cut off (a file that says so)", isError: true },
      ],
    };
    t.write({ t: "message", message: results });
    expect(read(p).calls).toEqual([
      { name: "read_file", input: { path: "a" } },
      { name: "read_file", input: { path: "b" } },
    ]);
  });

  it("numbers the next picture past every picture in the file and its folder", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    t.write({ t: "message", message: picture(3, Buffer.from("x")) });
    t.write({ t: "shortened", system: "New prompt.", message: prompt("summary") });
    expect(read(p).messages).toEqual([prompt("summary")]);
    expect(read(p).nextPicture).toBe(4);
    writeFileSync(path.join(p.pictures, "5.webp"), "saved just before a crash; its line never was");
    expect(read(p).nextPicture).toBe(6);
  });

  it("numbers the next subagent past every subagent line and every subagent file", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    t.write({ t: "subagent", id: "t1", description: "one", file: "t1.jsonl" });
    t.write({ t: "subagent", id: "t3", description: "three", file: "t3.jsonl" });
    expect(read(p).nextTask).toBe(4);
    mkdirSync(p.subagents, { recursive: true });
    writeFileSync(path.join(p.subagents, "t7.jsonl"), "");
    expect(read(p).nextTask).toBe(8);
  });

  // Background commands plan, choice 15: a command's id is one of the session's ids too, so a resume never gives it again.
  it("numbers the next task past every command line as well as every subagent line", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    t.write({ t: "subagent", id: "t1", description: "one", file: "t1.jsonl" });
    t.write({ t: "command", id: "t2", command: "npm run dev" });
    expect(read(p).nextTask).toBe(3);
  });

  // Choice 15: a command with no ending line had not ended when the session did; one that ended in any way has.
  it("lists the commands with no ending line, marked as commands, beside the unfinished subagents", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    t.write({ t: "subagent", id: "t1", description: "never started", file: "t1.jsonl" });
    for (const [n, state] of [[2, "done"], [3, "failed"], [4, "stopped"], [5, "lost"], [6, null]] as const) {
      t.write({ t: "command", id: `t${n}`, command: `run ${n}` });
      if (state) t.write({ t: "command-ended", id: `t${n}`, state });
    }
    expect(read(p).unfinished).toEqual([
      { id: "t1", description: "never started" },
      { kind: "command", id: "t6", command: "run 6" },
    ]);
  });

  // A damaged command line is skipped as any damaged line is: never listed, and its id never counted.
  it("drops a damaged command line, listing nothing for it and counting no id of it", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    appendFileSync(p.file, `${JSON.stringify({ t: "command", at: "2026-11-13T00:00:00.000Z", command: "npm test" })}\n`); // no id
    appendFileSync(p.file, `${JSON.stringify({ t: "command", at: "2026-11-13T00:00:00.000Z", id: "t9" })}\n`); // no command
    const r = read(p);
    expect([r.damaged, r.unfinished, r.nextTask]).toEqual([2, [], 1]);
  });

  // A damaged ending line ends nothing: its command is still one that had not ended.
  it("keeps a command whose ending line is damaged among the unfinished", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    t.write({ t: "command", id: "t2", command: "npm run dev" });
    appendFileSync(p.file, `${JSON.stringify({ t: "command-ended", at: "2026-11-13T00:00:00.000Z", id: "t2", state: "bogus" })}\n`);
    const r = read(p);
    expect([r.damaged, r.unfinished]).toEqual([1, [{ kind: "command", id: "t2", command: "npm run dev" }]]);
  });

  it("lists the subagents whose files hold no final answer", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    for (const [id, description, messages] of [
      ["t1", "finished one", [prompt("brief 1"), asks("c1", {}), answers("c1", "x"), said("found it")]],
      ["t2", "cut off in a call", [prompt("brief 2"), asks("c1", {})]],
      ["t3", "never started", []], // so it has no file
    ] as const) {
      t.write({ t: "subagent", id, description, file: `${id}.jsonl` });
      if (messages.length) subagentFile(p.subagents, id, messages.map((message) => ({ t: "message", message })));
    }
    expect(read(p).unfinished).toEqual([
      { id: "t2", description: "cut off in a call" },
      { id: "t3", description: "never started" },
    ]);
  });

  it("lists no subagent whose file ends saying it failed or was stopped, as the lead was told so", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    for (const [id, state] of [
      ["t1", "failed"],
      ["t2", "stopped"],
      ["t3", null],
    ] as const) {
      t.write({ t: "subagent", id, description: `${state ?? "lost"} one`, file: `${id}.jsonl` });
      const ended = state ? [{ t: "ended", state }] : [];
      subagentFile(p.subagents, id, [{ t: "message", message: prompt("brief") }, { t: "message", message: asks("c1", {}) }, ...ended]);
    }
    expect(read(p).unfinished).toEqual([{ id: "t3", description: "lost one" }]);
  });

  // Release 8a plan, choice 4 (Task 6 spec review): a resume that reported a subagent lost says so in its file.
  it("lists no subagent whose file says a resume reported it lost", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    t.write({ t: "subagent", id: "t1", description: "look", file: "t1.jsonl" });
    subagentFile(p.subagents, "t1", [{ t: "message", message: prompt("brief") }, { t: "ended", state: "lost" }]);
    expect(read(p).unfinished).toEqual([]);
  });

  // Release 12c plan, step 9: a Claude Code task's file says so in its opening line and is finished only by its end
  // line, which every ending writes, a finished one's too, as Claude Code's own text between two calls would otherwise
  // pass for an answer.
  it("lists a Claude Code task's file as unfinished until its end line, its own text last or not", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    const opening = { t: "worker", worker: "claude-code:opus" };
    for (const [id, lines] of [
      ["t1", [opening, { t: "message", message: said("I will read a.txt.") }]],
      ["t2", [opening, { t: "message", message: said("I will read a.txt.") }, { t: "message", message: asks("c1", {}) }]],
      ["t3", [opening, { t: "message", message: asks("c1", {}) }, { t: "ended", state: "done" }]],
      ["t4", [opening, { t: "ended", state: "failed" }]],
      ["t5", [opening, { t: "message", message: said("made-up work") }, { t: "ended", state: "stopped" }]],
    ] as const) {
      t.write({ t: "subagent", id, description: `task ${id}`, file: `${id}.jsonl` });
      subagentFile(p.subagents, id, [...lines]);
    }
    const r = read(p);
    expect(r.unfinished).toEqual([
      { id: "t1", description: "task t1" },
      { id: "t2", description: "task t2" },
    ]);
    expect(r.damaged).toBe(0);
  });

  // The same step: a Tachikoma subagent's file, with no opening line, is read as before: its answer last is finished.
  it("still lists a Tachikoma subagent's file with its answer last as finished, and one cut in a call as not", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    t.write({ t: "subagent", id: "t1", description: "answered", file: "t1.jsonl" });
    subagentFile(p.subagents, "t1", [{ t: "message", message: prompt("brief") }, { t: "message", message: said("found it") }]);
    t.write({ t: "subagent", id: "t2", description: "cut", file: "t2.jsonl" });
    subagentFile(p.subagents, "t2", [{ t: "message", message: prompt("brief") }, { t: "message", message: asks("c1", {}) }]);
    expect(read(p).unfinished).toEqual([{ id: "t2", description: "cut" }]);
  });

  // Release 8a plan, choice 4 (Task 6 spec review): a reply keeps its provider's own content only under the tools it was
  // saved under, the last start or tools line before it; and only in the trailing run of replies saved under them, as
  // Anthropic lets thinking be removed only from the front (release 8c plan, Task 6b's quality review: the user's choice,
  // "Drop older thinking"). The tools are compared as a set by name, as Anthropic binds them.
  it("keeps a reply's own content only in the trailing run of replies saved under these tools, A to B and back to A too", async () => {
    const p = place();
    const write = { name: "write_file", description: "Writes a file", inputSchema: { type: "object" } };
    const other = [...start.tools, write];
    const thought = (text: string): Message => ({ ...said(text), native: { provider: "anthropic", content: [{ type: "thinking", thinking: text }] } });
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    t.write({ t: "message", message: prompt("one") });
    t.write({ t: "message", message: thought("under the first") });
    t.write({ t: "tools", tools: other });
    t.write({ t: "message", message: prompt("two") });
    t.write({ t: "message", message: thought("under the other") });
    const r = read(p);
    expect(r.tools).toEqual(other);
    expect(r.messages[1]!.native).toBeDefined();
    const kept = (tools: typeof other, from = r) => from.withTools(tools, start.system).messages.map((m) => m.native !== undefined);
    const first = r.withTools(start.tools, start.system);
    expect(first.dropped).toBe(true);
    expect(kept(start.tools)).toEqual([false, false, false, false]);
    expect(kept(other)).toEqual([false, false, false, true]);
    expect(kept([...other].reverse())).toEqual([false, false, false, true]);
    expect(r.withTools(other, start.system).dropped).toBe(true);
    // Back under the first tools: only the reply made since keeps its own.
    t.write({ t: "tools", tools: start.tools });
    t.write({ t: "message", message: prompt("three") });
    t.write({ t: "message", message: thought("under the first again") });
    expect(kept(start.tools, read(p))).toEqual([false, false, false, false, false, true]);
    expect(kept(other, read(p))).toEqual([false, false, false, false, false, false]);
  });

  // Release 8c plan, choice 70 (the outside review of PR #17, finding 1): as the live session does, only Anthropic's
  // older thinking is left out; a Kimi reply keeps its reasoning, as Kimi wants it sent back with the reply's tool call.
  it("leaves out only Anthropic's own content from replies saved under other tools, as the live session does", async () => {
    const p = place();
    const write = { name: "write_file", description: "Writes a file", inputSchema: { type: "object" } };
    const other = [...start.tools, write];
    const kimi: Message = { ...said("by Kimi"), native: { provider: "kimi", content: { reasoning_content: "think first" } } };
    const claude: Message = { ...said("by Claude"), native: { provider: "anthropic", content: [{ type: "thinking", thinking: "hm" }] } };
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    t.write({ t: "message", message: prompt("one") });
    t.write({ t: "message", message: kimi });
    t.write({ t: "message", message: prompt("two") });
    t.write({ t: "message", message: claude });
    const r = read(p).withTools(other, start.system);
    expect(r.messages.map((m) => m.native?.provider)).toEqual([undefined, "kimi", undefined, undefined]);
    expect(r.messages[1]!.native!.content).toEqual({ reasoning_content: "think first" });
    expect(r.dropped).toBe(true);
  });

  // Release 8a final review (user, 2026-11-07: "Rebuild it", "Save the setting"): a system line, as a resume under another
  // sandbox setting writes, is the prompt and setting from then on, and a reply keeps its own content only under the
  // prompt it was saved under too.
  it("keeps a reply's own content only for the system prompt it was saved under, the last start or system line", async () => {
    const p = place();
    const thought = (text: string): Message => ({ ...said(text), native: { provider: "anthropic", content: [{ type: "thinking", thinking: text }] } });
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    t.write({ t: "message", message: prompt("one") });
    t.write({ t: "message", message: thought("under the first") });
    expect(read(p).setup).toEqual({ sandbox: "off" }); // a start line without the setting: off
    t.write({ t: "system", system: "In the box.", box: true });
    t.write({ t: "message", message: prompt("two") });
    t.write({ t: "message", message: thought("under the box's") });
    const r = read(p);
    expect(r).toMatchObject({ system: "In the box.", setup: { sandbox: "on" } });
    const box = r.withTools(start.tools, "In the box.");
    expect(box.dropped).toBe(true);
    expect(box.messages.map((m) => m.native !== undefined)).toEqual([false, false, false, true]);
    expect(r.withTools(start.tools, start.system).dropped).toBe(true);
    // The reply under the box's prompt comes after it, so the first one's is left out too (Task 6b's quality review).
    expect(r.withTools(start.tools, start.system).messages.map((m) => m.native !== undefined)).toEqual([false, false, false, false]);
  });

  // System prompt plan, Task 5 (decision 4; design, "What the model was told", "Sessions saved before this change"):
  // the setup the prompt was built under, and the date and setup the model was told, from the start line, the system
  // line, a shortening and the notes. `start` is a legacy start line, with no date or setup.
  describe("the setup and the date", () => {
    const OFF: Setup = { sandbox: "off", git: "repo" };
    const LIVE_OFF: Setup = { sandbox: "live", network: "off", git: "repo" };
    const COPY_ON: Setup = { sandbox: "copy", network: "on", git: "copy" };
    const recorded = { ...start, box: false, date: "2026-11-17", setup: OFF };
    // Task 3's shapes: what a note says is not read back, only the date or setup it holds.
    const dateNote = (date: string): Part => ({
      type: "text",
      text: `This note is from Tachikoma, not the user: today's date is now ${date}.`,
      from: "note",
      note: { date },
    });
    const setupNote = (setup: Setup): Part => ({ type: "text", text: "Another setup.", from: "note", note: { setup } });
    const told = (...notes: Part[]): Message => ({ role: "user", parts: [{ type: "text", text: "go on" }, ...notes] });
    const raw = (file: string, line: object) =>
      appendFileSync(file, `${JSON.stringify({ at: "2026-11-17T00:00:00.000Z", ...line })}\n`);

    it("reads a start line's setup as the prompt's, and its date and setup as what the model was told", async () => {
      const p = place();
      new Transcript(p.file, p.pictures).write(recorded);
      const r = read(p);
      expect([r.setup, r.told]).toEqual([OFF, { date: "2026-11-17", setup: OFF }]);
    });

    // 8c-2b plan, Step 10: a session saved with the allowed sites is read back as that setup.
    it("reads a saved sites setup back as a setup", async () => {
      const p = place();
      const SITES: Setup = { sandbox: "copy", network: "sites", git: "copy" };
      new Transcript(p.file, p.pictures).write({ ...start, box: true, date: "2026-11-17", setup: SITES });
      const r = read(p);
      expect([r.setup, r.told]).toEqual([SITES, { date: "2026-11-17", setup: SITES }]);
    });

    it("reads an older start line's box alone as the setup, with no date told", async () => {
      for (const [line, sandbox] of [
        [start, "off"],
        [{ ...start, box: false }, "off"],
        [{ ...start, box: true }, "on"],
      ] as const) {
        const p = place();
        new Transcript(p.file, p.pictures).write(line);
        const r = read(p);
        expect([r.setup, r.told]).toEqual([{ sandbox }, { setup: { sandbox } }]);
      }
    });

    it("takes a system line's setup as the prompt's, telling the model nothing by it", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(recorded);
      t.write({ t: "system", system: "Box.", box: true, setup: LIVE_OFF });
      let r = read(p);
      expect([r.system, r.setup, r.told]).toEqual(["Box.", LIVE_OFF, { date: "2026-11-17", setup: OFF }]);
      t.write({ t: "system", system: "Box again.", box: true }); // an older Tachikoma's system line
      r = read(p);
      expect([r.system, r.setup]).toEqual(["Box again.", { sandbox: "on" }]);
      expect(r.told).toEqual({ date: "2026-11-17", setup: OFF });
    });

    it("moves what the model was told with each note a message holds, a later note winning", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(recorded);
      t.write({ t: "message", message: told(dateNote("2026-11-18"), setupNote(LIVE_OFF)) });
      expect(read(p).told).toEqual({ date: "2026-11-18", setup: LIVE_OFF });
      t.write({ t: "message", message: said("Done.") });
      t.write({ t: "message", message: told(setupNote(COPY_ON)) });
      const r = read(p);
      // The prompt's setup stays the start line's.
      expect([r.setup, r.told]).toEqual([OFF, { date: "2026-11-18", setup: COPY_ON }]);
    });

    it("begins what the model was told again at a shortening, its notes before it not counting", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(recorded);
      t.write({ t: "message", message: told(dateNote("2026-11-19"), setupNote(LIVE_OFF)) });
      t.write({ t: "shortened", system: "New.", date: "2026-11-18", setup: COPY_ON, message: prompt("summary") });
      let r = read(p);
      expect([r.system, r.setup, r.told]).toEqual(["New.", COPY_ON, { date: "2026-11-18", setup: COPY_ON }]);
      t.write({ t: "message", message: said("Done.") });
      t.write({ t: "message", message: told(dateNote("2026-11-20")) });
      expect(read(p).told).toEqual({ date: "2026-11-20", setup: COPY_ON });
      // The shortening's own message can hold a setup note (Task 9).
      t.write({ t: "shortened", system: "Newer.", date: "2026-11-20", setup: COPY_ON, message: told(setupNote(OFF)) });
      r = read(p);
      expect([r.setup, r.told]).toEqual([COPY_ON, { date: "2026-11-20", setup: OFF }]);
    });

    it("tells no date after an older shortened line, keeping the prompt's setup from before it", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(recorded);
      t.write({ t: "system", system: "Box.", box: true, setup: LIVE_OFF });
      t.write({ t: "message", message: told(dateNote("2026-11-18"), setupNote(COPY_ON)) });
      expect(read(p).told).toEqual({ date: "2026-11-18", setup: COPY_ON });
      t.write({ t: "shortened", system: "New.", message: prompt("summary") });
      const r = read(p);
      // The notes before it stop counting: the model is told the prompt's setup, not the note's.
      expect([r.system, r.setup, r.told]).toEqual(["New.", LIVE_OFF, { setup: LIVE_OFF }]);
    });

    it("skips a line with a damaged setup or date as damaged, and refuses a start line with one", async () => {
      const p = place();
      new Transcript(p.file, p.pictures).write(recorded);
      raw(p.file, { t: "system", system: "Box.", box: true, setup: { sandbox: "box" } });
      raw(p.file, { t: "shortened", system: "New.", date: 5, message: prompt("summary") });
      const r = read(p);
      expect([r.damaged, r.system, r.setup, r.told]).toEqual([2, "Be brief.", OFF, { date: "2026-11-17", setup: OFF }]);
      const words = (file: string) => `${file} could not be read as a session (its first line is missing or damaged).`;
      for (const bad of [{ date: 5 }, { setup: { sandbox: "off" } }]) {
        const q = place();
        raw(q.file, { ...recorded, ...bad });
        expect(readTranscript(q.file, q.pictures)).toEqual({ problem: words(q.file) });
      }
    });
  });

  // Release 8a final review (user, 2026-11-07: "Becomes normal"): a -p run opened in the window is a session as any other.
  it("reads a -p run as one no longer once an interactive line follows", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write({ ...start, print: true });
    t.write({ t: "message", message: prompt("one") });
    expect(read(p).print).toBe(true);
    expect(readOutline(p.file)!.print).toBe(true);
    t.write({ t: "interactive" });
    expect(read(p).print).toBe(false);
    expect(readOutline(p.file)!.print).toBe(false);
  });

  it("writes no picture file again for a kept prompt's picture in a shortening line, and reads it back", async () => {
    const p = place();
    const bytes = Buffer.from("the picture");
    const first = new Transcript(p.file, p.pictures);
    first.write(start);
    first.write({ t: "message", message: picture(1, bytes) });
    // A resumed session's transcript, shortening with the prompt that holds picture 1 kept: its file is already there.
    // Other bytes under the same number, so a write over the saved file would show.
    const t = new Transcript(p.file, p.pictures);
    t.write({ t: "shortened", system: "New prompt.", message: picture(1, Buffer.from("other")) });
    expect(t.failed).toBeNull();
    expect(readdirSync(p.pictures)).toEqual(["1.png"]);
    expect(readFileSync(path.join(p.pictures, "1.png"))).toEqual(bytes);
    expect(read(p).messages).toEqual([picture(1, bytes)]);
  });

  it("stops saving, saying why, when a file stands where the sessions folder should be", async () => {
    const p = await fresh();
    mkdirSync(path.join(p.top, "data"));
    writeFileSync(path.join(p.top, "data", "sessions"), "");
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    expect(t.failed).toEqual(expect.any(String));
    const reason = t.failed;
    t.write({ t: "message", message: prompt("one") });
    expect(t.failed).toBe(reason);
    expect(readFileSync(path.join(p.top, "data", "sessions"), "utf8")).toBe("");
  });

  it("gives the whole lines of a file, leaving out a torn last one", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    t.write({ t: "message", message: prompt("one") });
    const whole = readFileSync(p.file, "utf8");
    appendFileSync(p.file, '{"t":"mess');
    expect(wholeLines(p.file)).toBe(whole);
  });

  it("says a file it cannot read is not a session", async () => {
    const p = await fresh();
    const r = readTranscript(p.file, p.pictures);
    expect(r).toEqual({ problem: expect.stringMatching(/^.+s1\.jsonl could not be read as a session \(.+\)\.$/) });
  });

  it("says a file whose first line is missing or damaged is not a session", async () => {
    const p = place();
    const words = `${p.file} could not be read as a session (its first line is missing or damaged).`;
    writeFileSync(p.file, "");
    expect(readTranscript(p.file, p.pictures)).toEqual({ problem: words });
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    t.write({ t: "message", message: prompt("one") });
    tear(p.file, 0);
    expect(readTranscript(p.file, p.pictures)).toEqual({ problem: words });
  });

  // The session list's reader (release 8a plan, Task 4) shows what resuming would load.
  it("outlines a file as the full reader reads it", async () => {
    const p = place();
    const t = new Transcript(p.file, p.pictures);
    t.write(start);
    t.write({ t: "name", name: "the fix" });
    t.write({ t: "lead", lead: "fake:b" });
    t.write({ t: "message", message: answers("c1", "a result whose call is gone") });
    t.write({ t: "message", message: prompt("the real prompt") });
    t.write({ t: "message", message: said("Done.") });
    t.write({ t: "message", message: prompt("and then?") });
    tear(p.file, 5);
    const full = read(p);
    const outline = readOutline(p.file)!;
    expect(full.damaged).toBe(1);
    expect(outline).toEqual({ start: full.start, print: full.print, name: full.name, lead: full.lead, firstPrompt: full.firstPrompt, said: true });
    expect(outline).toMatchObject({ name: "the fix", lead: "fake:b", firstPrompt: "the real prompt" });
  });

  // 8d plan, step 22 (Q4, Q5, Q17, Q22): the turns a resumed session hands to the saver.
  describe("turns not yet saved", () => {
    const replying = (text: string, id: string): Message => ({
      role: "assistant",
      parts: [
        { type: "text", text },
        { type: "tool_call", id, name: "read_file", input: { path: "a.txt" } },
      ],
    });

    it("returns each turn with a boundary and no saved record, with the model's text up to its boundary", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one") });
      t.write({ t: "message", message: replying("first", "c1") });
      t.write({ t: "message", message: answers("c1", "the tool's output") });
      t.write({ t: "message", message: said("second") });
      t.write({ t: "turn", n: 1 });
      t.write({ t: "message", message: prompt("two") });
      t.write({ t: "message", message: said("saved already") });
      t.write({ t: "turn", n: 2 });
      t.write({ t: "saved", n: 2 });
      // A background turn: no typed words, no boundary, and its text joins no typed turn.
      const finished: Part = { type: "text", text: "Command t1 finished", from: "tasks" };
      t.write({ t: "message", message: { role: "user", parts: [finished] } });
      t.write({ t: "message", message: said("about the command") });
      // A turn a crash cut off: no boundary.
      t.write({ t: "message", message: prompt("three") });
      t.write({ t: "message", message: said("cut off") });
      const r = read(p);
      expect(r.unsaved).toEqual([{ n: 1, typed: "one", texts: ["first", "second"] }]);
      expect(r.damaged).toBe(0);
      expect(r.prompts).toEqual(["one", "two", "three"]);
    });

    it("rebuilds a turn's text across a shortening in it, leaving the summary out", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("go") });
      t.write({ t: "message", message: replying("before the shortening", "c1") });
      t.write({ t: "message", message: answers("c1", "out") });
      t.write({ t: "shortened", system: "Be brief.", message: prompt("the summary's words") });
      t.write({ t: "message", message: said("after the shortening") });
      t.write({ t: "turn", n: 1 });
      const texts = ["before the shortening", "after the shortening"];
      expect(read(p).unsaved).toEqual([{ n: 1, typed: "go", texts }]);
    });

    it("numbers a turn by its prompt's place, a picture as its marker, returning none without model text", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("hello") });
      t.write({ t: "turn", n: 1 });
      t.write({ t: "message", message: picture(1, Buffer.from([0x89, 0x50, 0x4e, 0x47])) });
      t.write({ t: "message", message: said("a picture") });
      t.write({ t: "turn", n: 2 });
      expect(read(p).unsaved).toEqual([{ n: 2, typed: "look at [Image #1]", texts: ["a picture"] }]);
    });

    it("returns nothing from a transcript saved before this release, which holds no boundary", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one") });
      t.write({ t: "message", message: said("an answer") });
      expect(read(p).unsaved).toEqual([]);
    });

    // Q17: an older Tachikoma skips the new lines and counts them, as today's reader does a kind it does not know.
    it("skips a line of a kind it does not know and counts it, reading the rest", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one") });
      appendFileSync(p.file, `${JSON.stringify({ t: "later-kind", at: "2026-11-20T00:00:00.000Z", n: 1 })}\n`);
      t.write({ t: "message", message: said("an answer") });
      const r = read(p);
      expect(r.damaged).toBe(1);
      expect(r.messages).toEqual([prompt("one"), said("an answer")]);
    });

    // PR #26 review, finding 2 (design, "The rule for cutting old transcripts into turns"; the user's choice "Only that
    // turn", 2026-11-22): a turn with a damaged line in it cannot be rebuilt and is set apart; each other turn keeps
    // the number its own boundary line gives, as a damaged line may have been a prompt.
    it("sets apart only the turn a damaged line is in, the turns after it keeping their own numbers", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one") });
      t.write({ t: "message", message: said("first") });
      t.write({ t: "turn", n: 1 });
      t.write({ t: "message", message: prompt("two") });
      t.write({ t: "message", message: said("the line a crash tore") });
      t.write({ t: "message", message: said("second") });
      t.write({ t: "turn", n: 2 });
      t.write({ t: "message", message: prompt("three") });
      t.write({ t: "message", message: said("third") });
      t.write({ t: "turn", n: 3 });
      tear(p.file, 5);
      const r = read(p);
      expect(r.damaged).toBe(1);
      expect(r.unsaved).toEqual([{ n: 1, typed: "one", texts: ["first"] }, { n: 3, typed: "three", texts: ["third"] }]);
    });

    it("numbers an intact turn after a damaged prompt by its own boundary line, not by the prompts read", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one") });
      t.write({ t: "message", message: said("first") });
      t.write({ t: "turn", n: 1 });
      t.write({ t: "message", message: prompt("two") });
      t.write({ t: "message", message: said("second") });
      t.write({ t: "turn", n: 2 });
      tear(p.file, 1);
      const r = read(p);
      expect(r.prompts).toEqual(["two"]);
      expect(r.unsaved).toEqual([{ n: 2, typed: "two", texts: ["second"] }]);
    });

    it("sets apart a turn whose boundary line is damaged, saving the next one", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one") });
      t.write({ t: "message", message: said("first") });
      t.write({ t: "turn", n: 1 });
      t.write({ t: "message", message: prompt("two") });
      t.write({ t: "message", message: said("second") });
      t.write({ t: "turn", n: 2 });
      tear(p.file, 3);
      expect(read(p).unsaved).toEqual([{ n: 2, typed: "two", texts: ["second"] }]);
    });

    it("still reads the saved record a turn before a damaged line gets after it", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one") });
      t.write({ t: "message", message: said("first") });
      t.write({ t: "turn", n: 1 });
      t.write({ t: "message", message: prompt("two") });
      t.write({ t: "saved", n: 1 });
      tear(p.file, 4);
      expect(read(p).unsaved).toEqual([]);
    });

    // PR #26 Codex review 5: Node v24.22.1 takes at most 124,683 arguments in one call there (its measurement), and a
    // spread of every turn and saved line passed them all at once; about twice that many lines here.
    it("gives the highest turn number of a transcript with more turn and saved lines than one call takes", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      const many = 250_000;
      const at = "2026-11-22T00:00:00.000Z";
      appendFileSync(p.file, Array.from({ length: many }, (_, i) => `${JSON.stringify({ t: "saved", at, n: i + 1 })}\n`)
        .join(""));
      expect(read(p).lastTurn).toBe(many);
    });

    it("marks a copy's copied turns saved, never to be saved again under its id, leaving the source's", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one") });
      t.write({ t: "message", message: said("first") });
      t.write({ t: "turn", n: 1 });
      const id = path.basename(p.file, ".jsonl");
      const copy = copySession(shared, id);
      const copied = { file: path.join(shared, `${copy}.jsonl`), pictures: path.join(shared, copy, "pictures") };
      expect(read(copied).unsaved).toEqual([]);
      expect(read(p).unsaved).toEqual([{ n: 1, typed: "one", texts: ["first"] }]);
      // The copy's own turns are its to save.
      const c = new Transcript(copied.file, copied.pictures);
      c.write({ t: "message", message: prompt("two") });
      c.write({ t: "message", message: said("second") });
      c.write({ t: "turn", n: 2 });
      expect(read(copied).unsaved).toEqual([{ n: 2, typed: "two", texts: ["second"] }]);
    });
  });

  // Release 9 plan, step 3: each accepted prompt's number, from its own line, else its turn line, else the next one.
  describe("prompt numbers", () => {
    it("numbers the prompts of a file with no numbers 1, 2, 3", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      for (const words of ["one", "two", "three"]) {
        t.write({ t: "message", message: prompt(words) });
        t.write({ t: "message", message: said(`about ${words}`) });
      }
      const r = read(p);
      expect(r.prompts).toEqual(["one", "two", "three"]);
      expect(r.numbers).toEqual([1, 2, 3]);
      expect(r.lastTurn).toBe(3);
    });

    it("numbers each prompt as its turn line does when a damaged prompt line put the turn lines ahead of the prompts read", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      for (const [n, words] of ["one", "two", "three"].entries()) {
        t.write({ t: "message", message: prompt(words) });
        t.write({ t: "message", message: said(`about ${words}`) });
        t.write({ t: "turn", n: n + 1 });
      }
      // A prompt with no turn line, as with memory off: the number after the last one seen.
      t.write({ t: "message", message: prompt("four") });
      tear(p.file, 1);
      const r = read(p);
      expect(r.prompts).toEqual(["two", "three", "four"]);
      expect(r.numbers).toEqual([2, 3, 4]);
      expect(r.accepted.map(({ n, words }) => ({ n, words }))).toEqual([
        { n: 2, words: "two" },
        { n: 3, words: "three" },
        { n: 4, words: "four" },
      ]);
    });

    it("numbers a file mixing old prompt lines without numbers and new ones with them, giving each its place mark and line", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one") });
      t.write({ t: "message", message: said("first") });
      t.write({ t: "turn", n: 1 });
      t.write({ t: "message", message: prompt("two") });
      t.write({ t: "message", message: said("second") });
      t.write({ t: "turn", n: 2 });
      tear(p.file, 4);
      // Resumed by release 9, which numbers on from the highest and marks where file copies were taken.
      t.write({ t: "message", message: prompt("three"), n: 3, copies: "folder" });
      t.write({ t: "message", message: said("third") });
      t.write({ t: "turn", n: 3 });
      // A new prompt line torn, then one whose own number goes past it.
      t.write({ t: "message", message: prompt("lost"), n: 4 });
      t.write({ t: "message", message: prompt("four"), n: 5 });
      tear(p.file, 10);
      const r = read(p);
      expect(r.prompts).toEqual(["one", "three", "four"]);
      expect(r.numbers).toEqual([1, 3, 5]);
      expect(r.accepted).toEqual([
        { n: 1, words: "one", at: 1 },
        { n: 3, words: "three", copies: "folder", at: 7 },
        { n: 5, words: "four", at: 11 },
      ]);
      expect(r.lastTurn).toBe(5);
    });

    // The review of step 3, fix 1: a damaged line between an old prompt and a turn line may have been another prompt, so
    // the turn line is not taken as the old prompt's, and memory's unsaved turns give none of it either.
    it("numbers an old prompt after the highest seen, not by a turn line a damaged line comes before, as the unsaved turns do", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one") });
      t.write({ t: "message", message: said("first") });
      t.write({ t: "turn", n: 1 });
      // Prompt 2 with memory off, so no turn line; then prompt 3's line, torn, its reply and its turn line.
      t.write({ t: "message", message: prompt("two") });
      t.write({ t: "message", message: said("second") });
      t.write({ t: "message", message: prompt("three") });
      t.write({ t: "message", message: said("third") });
      t.write({ t: "turn", n: 3 });
      tear(p.file, 6);
      const r = read(p);
      expect(r.damaged).toBe(1);
      expect(r.prompts).toEqual(["one", "two"]);
      expect(r.numbers).toEqual([1, 2]);
      expect(r.unsaved).toEqual([{ n: 1, typed: "one", texts: ["first"] }]);
      expect(r.lastTurn).toBe(3);
    });

    // The review of step 3, fix 2: a bad number or place mark is left out, the message kept, numbered as an old line is.
    it.each<[string, Record<string, unknown>]>([
      ["a number of 0", { n: 0 }],
      ["a number of 1.5", { n: 1.5 }],
      ["a place mark that is not text", { n: 9, copies: 7 }],
    ])("keeps a message line with %s, leaving out the bad field and numbering the prompt", async (_how, fields) => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one"), n: 1 });
      t.write({ t: "message", message: said("first") });
      appendFileSync(p.file, `${JSON.stringify({ t: "message", at: "2026-11-29T00:00:00.000Z", message: prompt("two"), ...fields })}\n`);
      t.write({ t: "message", message: said("second") });
      const r = read(p);
      expect(r.damaged).toBe(0);
      expect(r.messages).toEqual([prompt("one"), said("first"), prompt("two"), said("second")]);
      expect(r.prompts).toEqual(["one", "two"]);
      // A whole number of 1 or more is kept beside a bad place mark; a bad number leaves the next one after the highest.
      expect(r.accepted[1]).toEqual({ n: fields.copies === undefined ? 2 : 9, words: "two", at: 3 });
    });

    // The review of step 3, fix 3: a number only an unreadable line holds is never handed out again.
    it("counts the number a torn prompt line begins with as used, reading the readable lines as before", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one"), n: 1 });
      t.write({ t: "message", message: said("first") });
      // The window died writing prompt 4's line, the number written before the message, as the session writes it.
      appendFileSync(p.file, '{"t":"message","at":"2026-11-29T00:00:00.000Z","n":4,"message":{"role":"us');
      const r = read(p);
      expect(r.damaged).toBe(1);
      expect(r.prompts).toEqual(["one"]);
      expect(r.numbers).toEqual([1]);
      expect(r.lastTurn).toBe(4);
    });

    // Fix 3 narrowed (the user's rule, "bump only if cut before the number"): a line cut before its number's place may
    // have been the next prompt's, so that number counts as used.
    // `before`: the prompt number before the cut line. Inside its number, prompt 13's line cut after its first digit
    // shows 1, lower than the next number, which is what counts.
    it.each([
      ["inside its kind", '{"t":"mes', 1],
      ["inside its time", '{"t":"message","at":"2026-11-29T0', 1],
      ["just before its number", '{"t":"message","at":"2026-11-29T00:00:00.000Z","n', 1],
      ["inside its number", '{"t":"message","at":"2026-11-29T00:00:00.000Z","n":1', 12],
    ])("counts a line cut %s as holding the next number", async (_where, torn, before) => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one"), n: before });
      t.write({ t: "message", message: said("first") });
      appendFileSync(p.file, torn);
      const r = read(p);
      expect(r.damaged).toBe(1);
      expect(r.lastTurn).toBe(before + 1);
    });

    it("counts no number for a reply's line torn after its time, which shows it holds none", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one"), n: 1 });
      appendFileSync(p.file, '{"t":"message","at":"2026-11-29T00:00:00.000Z","message":{"role":"assi');
      const r = read(p);
      expect(r.damaged).toBe(1);
      expect(r.lastTurn).toBe(1);
    });

    it("counts no number for whole lines that are not valid, in the middle of a file", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one"), n: 1 });
      const at = "2026-11-29T00:00:00.000Z";
      appendFileSync(p.file, `${JSON.stringify({ t: "later-kind", at, n: 5 })}\nnot a line\n`);
      appendFileSync(p.file, `${JSON.stringify({ t: "message", at, message: "not a message" })}\n`);
      t.write({ t: "message", message: said("first") });
      const r = read(p);
      expect(r.damaged).toBe(3);
      expect(r.lastTurn).toBe(1);
    });
  });

  // Release 9 plan, step 4 (design, "The conversation side"; Q5 (a), Q16 (a), Q21 (a); assumptions 17 and 18): a rewound
  // line cuts the conversation to before its prompt, and the lines after it go on from there.
  describe("a rewound line", () => {
    const thought = (text: string, provider = "anthropic"): Message => ({ ...said(text), native: { provider, content: [{ type: "thinking", thinking: text }] } });
    const bare = (m: Message): Message => {
      const { native: _, ...rest } = m;
      return rest;
    };
    // Each prompt numbered on its own line, with its reply and its turn line, as the session writes them.
    const talked = (...words: string[]) => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      for (const [i, w] of words.entries()) {
        t.write({ t: "message", message: prompt(w), n: i + 1 });
        t.write({ t: "message", message: said(`about ${w}`) });
        t.write({ t: "turn", n: i + 1 });
      }
      return { p, t };
    };
    const talk = (...words: string[]) => words.flatMap((w) => [prompt(w), said(`about ${w}`)]);
    const numbersOf = (r: { unsaved: { n: number }[] }) => r.unsaved.map((u) => u.n);

    it("cuts the conversation to before the last prompt, listing the prompts left beside every prompt typed", async () => {
      const { p, t } = talked("one", "two");
      t.write({ t: "rewound", n: 2 });
      const r = read(p);
      expect(r.messages).toEqual(talk("one"));
      expect([r.prompts, r.numbers]).toEqual([["one"], [1]]);
      expect(r.listed).toEqual([{ n: 1, words: "one", at: 1 }]);
      expect(r.accepted).toEqual([
        { n: 1, words: "one", at: 1 },
        { n: 2, words: "two", at: 4 },
      ]);
      expect(numbersOf(r)).toEqual([1]);
      expect([r.damaged, r.lastTurn]).toEqual([0, 2]);
    });

    // Release 9 plan, step 5 (its review): what a rewound line without its own prompt puts back, for the window's check.
    it("gives the system prompt and setup in force just before a listed prompt, and none for one not listed", async () => {
      const live: Setup = { sandbox: "live", network: "off", git: "repo" };
      const { p, t } = talked("one");
      t.write({ t: "system", system: "Box prompt.", box: true, setup: live });
      t.write({ t: "message", message: prompt("two"), n: 2 });
      t.write({ t: "message", message: said("about two") });
      let r = read(p);
      expect(r.inForce(1)).toEqual({ system: "Be brief.", setup: { sandbox: "off" } });
      expect(r.inForce(2)).toEqual({ system: "Box prompt.", setup: live });
      expect(r.inForce(3)).toBeUndefined();
      t.write({ t: "rewound", n: 2 });
      r = read(p);
      expect([r.inForce(1), r.inForce(2)]).toEqual([{ system: "Be brief.", setup: { sandbox: "off" } }, undefined]);
    });

    it("cuts the conversation to nothing at the first prompt, the file's first prompt still naming it", async () => {
      const { p, t } = talked("one", "two");
      t.write({ t: "rewound", n: 1 });
      const r = read(p);
      expect([r.messages, r.prompts, r.numbers, r.listed, r.unsaved]).toEqual([[], [], [], [], []]);
      expect(r.firstPrompt).toBe("one");
      expect(r.lastTurn).toBe(2);
    });

    it("cuts again at a second rewound line in a row", async () => {
      const { p, t } = talked("one", "two", "three");
      t.write({ t: "rewound", n: 3 });
      t.write({ t: "rewound", n: 2 });
      const r = read(p);
      expect(r.messages).toEqual(talk("one"));
      expect(r.prompts).toEqual(["one"]);
      expect(numbersOf(r)).toEqual([1]);
    });

    it("goes on after the cut with the prompts typed after it, the rewound-away ones and their calls never again", async () => {
      const { p, t } = talked("one");
      t.write({ t: "message", message: prompt("two"), n: 2 });
      t.write({ t: "message", message: asks("c2", { path: "gone" }) });
      t.write({ t: "message", message: answers("c2", "G") });
      t.write({ t: "message", message: said("gone it") });
      t.write({ t: "turn", n: 2 });
      t.write({ t: "rewound", n: 2 });
      t.write({ t: "message", message: prompt("three"), n: 3 });
      t.write({ t: "message", message: asks("c3", { path: "kept" }) });
      t.write({ t: "message", message: answers("c3", "K") });
      t.write({ t: "message", message: said("kept it") });
      t.write({ t: "turn", n: 3 });
      const now = [...talk("one"), prompt("three"), asks("c3", { path: "kept" }), answers("c3", "K"), said("kept it")];
      const r = read(p);
      expect(r.messages).toEqual(now);
      expect([r.prompts, r.numbers]).toEqual([["one", "three"], [1, 3]]);
      expect(r.accepted.map((q) => q.n)).toEqual([1, 2, 3]);
      expect(r.calls).toEqual([{ name: "read_file", input: { path: "kept" } }]);
      expect(numbersOf(r)).toEqual([1, 3]);
      expect(r.lastTurn).toBe(3);
      // A branch's copy marks saved only the turns still in the conversation.
      const copy = copySession(shared, path.basename(p.file, ".jsonl"));
      const copied = readFileSync(path.join(shared, `${copy}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(copied.filter((l) => l.t === "saved").map((l) => l.n)).toEqual([1, 3]);
    });

    it("keeps an earlier summary when cutting at a prompt after a /compact, the prompt it folded still listed", async () => {
      const { p, t } = talked("one");
      t.write({ t: "shortened", system: "Second prompt.", message: prompt("summary of one") });
      for (const [n, w] of [[2, "two"], [3, "three"]] as const) {
        t.write({ t: "message", message: prompt(w), n });
        t.write({ t: "message", message: said(`about ${w}`) });
        t.write({ t: "turn", n });
      }
      t.write({ t: "rewound", n: 3 });
      const r = read(p);
      expect(r.messages).toEqual([prompt("summary of one"), ...talk("two")]);
      expect(r.system).toBe("Second prompt.");
      expect(r.prompts).toEqual(["one", "two"]);
    });

    it("keeps each reply's own content at a plain cut", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one"), n: 1 });
      t.write({ t: "message", message: thought("first") });
      t.write({ t: "message", message: prompt("two"), n: 2 });
      t.write({ t: "message", message: thought("second") });
      t.write({ t: "rewound", n: 2 });
      const r = read(p);
      expect(r.messages).toEqual([prompt("one"), thought("first")]);
      expect(r.withTools(start.tools, start.system).messages).toEqual([prompt("one"), thought("first")]);
    });

    it("rebuilds from the saved messages at a prompt before a shortening, under the earlier system prompt, every reply without its own content", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one"), n: 1 });
      t.write({ t: "message", message: thought("first") });
      t.write({ t: "message", message: prompt("two"), n: 2 });
      t.write({ t: "message", message: thought("second", "kimi") });
      t.write({ t: "message", message: prompt("three"), n: 3 });
      t.write({ t: "message", message: thought("third") });
      t.write({ t: "shortened", system: "Second prompt.", message: prompt("summary") });
      t.write({ t: "message", message: prompt("four"), n: 4 });
      t.write({ t: "message", message: thought("fourth") });
      t.write({ t: "rewound", n: 3 });
      let r = read(p);
      const rebuilt = [prompt("one"), bare(thought("first")), prompt("two"), bare(thought("second", "kimi"))];
      expect(r.messages).toEqual(rebuilt);
      expect(r.system).toBe("Be brief.");
      expect(r.prompts).toEqual(["one", "two"]);
      // A reply made after the line keeps its own, on every read.
      t.write({ t: "message", message: prompt("five"), n: 5 });
      t.write({ t: "message", message: thought("fifth") });
      r = read(p);
      expect(r.messages).toEqual([...rebuilt, prompt("five"), thought("fifth")]);
      expect(r.withTools(start.tools, "Be brief.").messages.at(-1)).toEqual(thought("fifth"));
    });

    it("cuts at a prompt of a turn a shortening was made in, keeping the summary after it and rebuilding before it", async () => {
      const { p, t } = talked("one");
      t.write({ t: "message", message: prompt("two"), n: 2 });
      t.write({ t: "message", message: asks("c1", { path: "a" }) });
      t.write({ t: "message", message: answers("c1", "A") });
      t.write({ t: "shortened", system: "Be brief.", message: prompt("summary in turn two") });
      t.write({ t: "message", message: said("after the shortening") });
      t.write({ t: "turn", n: 2 });
      t.write({ t: "message", message: prompt("three"), n: 3 });
      t.write({ t: "message", message: said("about three") });
      t.write({ t: "turn", n: 3 });
      t.write({ t: "rewound", n: 3 });
      let r = read(p);
      expect(r.messages).toEqual([prompt("summary in turn two"), said("after the shortening")]);
      expect(r.prompts).toEqual(["one", "two"]);
      t.write({ t: "rewound", n: 2 });
      r = read(p);
      expect(r.messages).toEqual(talk("one"));
      expect(numbersOf(r)).toEqual([1]);
    });

    it("takes the system prompt, setup and what was told from just before the prompt, or from the line itself when it holds them", async () => {
      const OFF: Setup = { sandbox: "off", git: "repo" };
      const LIVE_OFF: Setup = { sandbox: "live", network: "off", git: "repo" };
      const COPY_ON: Setup = { sandbox: "copy", network: "on", git: "copy" };
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write({ ...start, box: false, date: "2026-11-17", setup: OFF });
      const noted: Message = { role: "user", parts: [{ type: "text", text: "one" }, { type: "text", text: "Another setup.", from: "note", note: { setup: COPY_ON } }] };
      t.write({ t: "message", message: noted, n: 1 });
      t.write({ t: "message", message: said("first") });
      t.write({ t: "message", message: prompt("two"), n: 2 });
      t.write({ t: "message", message: said("second") });
      t.write({ t: "system", system: "Box.", box: true, setup: LIVE_OFF }); // a resume under another setup
      t.write({ t: "message", message: prompt("three"), n: 3 });
      t.write({ t: "message", message: said("third") });
      t.write({ t: "rewound", n: 2 });
      let r = read(p);
      expect([r.messages, r.system, r.setup, r.told]).toEqual([[noted, said("first")], "Be brief.", OFF, { date: "2026-11-17", setup: COPY_ON }]);
      // The window's system prompt and setup, in the line itself (assumption 18): in force, and what was told starts again.
      t.write({ t: "message", message: prompt("four"), n: 4 });
      t.write({ t: "rewound", n: 4, system: "The window's.", date: "2026-11-29", setup: LIVE_OFF });
      r = read(p);
      expect([r.messages, r.system, r.setup, r.told]).toEqual([[noted, said("first")], "The window's.", LIVE_OFF, { date: "2026-11-29", setup: LIVE_OFF }]);
    });

    it("cuts by the readable lines when a line near the cut is damaged, a torn rewound line changing nothing", async () => {
      const { p, t } = talked("one", "two");
      appendFileSync(p.file, '{"t":"rewound","at":"2026-11-29T00:00:00.000Z","n"\n');
      let r = read(p);
      expect([r.messages, r.damaged]).toEqual([talk("one", "two"), 1]);
      tear(p.file, 2); // the reply to prompt 1
      t.write({ t: "rewound", n: 2 });
      r = read(p);
      expect([r.messages, r.prompts, r.damaged]).toEqual([[prompt("one")], ["one"], 2]);
    });

    it("keeps an unsaved turn before the cut in a file of older lines with a damaged prompt line", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      for (const [i, [w, text]] of [["one", "first"], ["two", "second"], ["three", "third"]].entries()) {
        t.write({ t: "message", message: prompt(w!) });
        t.write({ t: "message", message: said(text!) });
        t.write({ t: "turn", n: i + 1 });
      }
      tear(p.file, 4); // prompt 2's line
      expect(numbersOf(read(p))).toEqual([1, 3]);
      t.write({ t: "rewound", n: 3 });
      const r = read(p);
      expect(r.messages).toEqual([prompt("one"), said("first"), said("second")]);
      expect(r.unsaved).toEqual([{ n: 1, typed: "one", texts: ["first"] }]);
    });

    it("changes neither the conversation nor the unsaved turns for a number not in the conversation", async () => {
      const { p, t } = talked("one", "two");
      t.write({ t: "rewound", n: 99 });
      const r = read(p);
      expect(r.messages).toEqual(talk("one", "two"));
      expect([r.prompts, numbersOf(r), r.damaged]).toEqual([["one", "two"], [1, 2], 0]);
    });

    it("accepts or skips a restore's id and skipped files by their type", async () => {
      const { p, t } = talked("one", "two", "three");
      const at = "2026-11-29T00:00:00.000Z";
      for (const bad of [{ n: 0 }, { n: 3, system: 5 }, { n: 3, skipped: [3] }, { n: 3, id: 7 }, { n: 3, setup: { sandbox: "box" } }]) {
        appendFileSync(p.file, `${JSON.stringify({ t: "rewound", at, ...bad })}\n`);
      }
      let r = read(p);
      expect([r.prompts, r.damaged]).toEqual([["one", "two", "three"], 5]);
      t.write({ t: "rewound", n: 3, id: "r1", skipped: ["a.txt"] });
      r = read(p);
      expect([r.prompts, r.damaged]).toEqual([["one", "two"], 5]);
    });

    it("gives a listed prompt's typed parts by its number, its own words and picture alone", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      const own = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
      const message: Message = {
        role: "user",
        parts: [
          { type: "text", text: "UserPromptSubmit hook:\nmore context", from: "hooks" },
          { type: "text", text: "look at " },
          { type: "image", id: 1, mediaType: "image/png", data: own },
          { type: "text", text: "Resource @a:\nits text", from: "server" },
          { type: "image", id: 2, mediaType: "image/png", data: Buffer.from("server's"), from: "server" },
          { type: "text", text: "Background task t1 finished", from: "tasks" },
        ],
      };
      t.write({ t: "message", message, n: 1 });
      t.write({ t: "message", message: said("a picture") });
      const r = read(p);
      expect(r.prompts).toEqual(["look at [Image #1]"]);
      expect(r.typedOf(1)).toEqual([
        { type: "text", text: "look at " },
        { type: "image", id: 1, mediaType: "image/png", data: own },
      ]);
      expect(r.typedOf(2)).toBeUndefined();
    });

    // Q21 (a): a whole rewound line with no line break after it was not saved, as the live window was told; mending adds
    // the break and the cut-short mark, so a resume reads it as a branch's copy, which leaves such a tail out, does.
    it("reads a whole rewound line left without its line break as not saved, once mended, as a copy of the file does", async () => {
      const { p } = talked("one", "two");
      appendFileSync(p.file, JSON.stringify({ t: "rewound", at: "2026-11-29T00:00:00.000Z", n: 2 }));
      const copy = copySession(shared, path.basename(p.file, ".jsonl"));
      new Transcript(p.file, p.pictures).mend();
      const r = read(p);
      expect(r.messages).toEqual(talk("one", "two"));
      expect([r.prompts, numbersOf(r), r.damaged]).toEqual([["one", "two"], [1, 2], 0]);
      expect(JSON.parse(readFileSync(p.file, "utf8").trim().split("\n").at(-1)!).t).toBe("cut-short");
      const c = read({ file: path.join(shared, `${copy}.jsonl`), pictures: path.join(shared, copy, "pictures") });
      expect([c.messages, c.prompts]).toEqual([r.messages, r.prompts]);
    });

    // Codex round 1, point 4 (the user's choice): the same when mending could not add the cut-short mark; here none is
    // made, which is what a failed mend leaves. A message line in that place is read as before.
    it("reads a whole rewound line left without its line break as not saved when no mend could be made, and a message line as before", async () => {
      const { p } = talked("one", "two");
      appendFileSync(p.file, JSON.stringify({ t: "rewound", at: "2026-11-29T00:00:00.000Z", n: 2 }));
      const r = read(p);
      expect(r.messages).toEqual(talk("one", "two"));
      expect([r.prompts, numbersOf(r), r.damaged]).toEqual([["one", "two"], [1, 2], 0]);
      const m = place();
      const t = new Transcript(m.file, m.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one"), n: 1 });
      appendFileSync(m.file, JSON.stringify({ t: "message", at: "2026-11-29T00:00:00.000Z", message: said("first") }));
      const s = read(m);
      expect([s.messages, s.prompts, s.damaged]).toEqual([[prompt("one"), said("first")], ["one"], 0]);
    });

    it("still reads a whole message line left without its line break, once mended, as before", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one"), n: 1 });
      appendFileSync(p.file, JSON.stringify({ t: "message", at: "2026-11-29T00:00:00.000Z", message: said("first") }));
      t.mend();
      const r = read(p);
      expect([r.messages, r.prompts, r.damaged]).toEqual([[prompt("one"), said("first")], ["one"], 0]);
    });
  });

  // Release 9 plan, step 6 (design, "Summarize from here", "Summarize up to here"; Q8 (a), Q16 (a), Q21 (a); assumption
  // 17): a summarized line puts its summary in place of one side of a prompt, by the split a rewind cuts by.
  describe("a summarized line", () => {
    const thought = (text: string, provider = "anthropic"): Message => ({ ...said(text), native: { provider, content: [{ type: "thinking", thinking: text }] } });
    const bare = (m: Message): Message => {
      const { native: _, ...rest } = m;
      return rest;
    };
    const talked = (...words: string[]) => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      for (const [i, w] of words.entries()) {
        t.write({ t: "message", message: prompt(w), n: i + 1 });
        t.write({ t: "message", message: said(`about ${w}`) });
        t.write({ t: "turn", n: i + 1 });
      }
      return { p, t };
    };
    const talk = (...words: string[]) => words.flatMap((w) => [prompt(w), said(`about ${w}`)]);
    const summary = prompt("the summary");
    // Twenty prompts, each with a reply holding its provider's own content, all folded into one /compact summary.
    const compacted = () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      for (let n = 1; n <= 20; n++) {
        t.write({ t: "message", message: prompt(`p${n}`), n });
        t.write({ t: "message", message: thought(`r${n}`) });
        t.write({ t: "turn", n });
      }
      t.write({ t: "shortened", system: "Be brief.", message: prompt("summary of all twenty") });
      return { p, t };
    };
    const saved = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => [prompt(`p${from + i}`), bare(thought(`r${from + i}`))]).flat();
    const all = Array.from({ length: 20 }, (_, i) => `p${i + 1}`);

    it("puts the summary after the part before the prompt, from it on summarized, every prompt still listed", async () => {
      const { p, t } = talked("one", "two", "three");
      t.write({ t: "summarized", side: "from", n: 2, message: summary });
      const r = read(p);
      expect(r.messages).toEqual([...talk("one"), summary]);
      expect([r.prompts, r.numbers, r.system]).toEqual([["one", "two", "three"], [1, 2, 3], "Be brief."]);
      expect(r.unsaved.map((u) => u.n)).toEqual([1, 2, 3]);
    });

    it("puts the summary before the part from the prompt on, the part before it summarized, every prompt still listed", async () => {
      const { p, t } = talked("one", "two", "three");
      t.write({ t: "summarized", side: "up to", n: 2, message: summary });
      const r = read(p);
      expect(r.messages).toEqual([summary, ...talk("two", "three")]);
      expect([r.prompts, r.numbers, r.system]).toEqual([["one", "two", "three"], [1, 2, 3], "Be brief."]);
    });

    it("summarizes from prompt 10 of 20 inside one /compact summary, 1 to 9 coming back as saved and without their own content", async () => {
      const { p, t } = compacted();
      t.write({ t: "summarized", side: "from", n: 10, message: summary });
      const r = read(p);
      expect(r.messages).toEqual([...saved(1, 9), summary]);
      expect(r.prompts).toEqual(all);
    });

    it("summarizes up to prompt 10 of 20 inside one /compact summary, 10 to 20 coming back as saved and without their own content", async () => {
      const { p, t } = compacted();
      t.write({ t: "summarized", side: "up to", n: 10, message: summary });
      const r = read(p);
      expect(r.messages).toEqual([summary, ...saved(10, 20)]);
      expect(r.prompts).toEqual(all);
    });

    it("keeps the replies' own content before a plain split summarized from the prompt on", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one"), n: 1 });
      t.write({ t: "message", message: thought("first") });
      t.write({ t: "message", message: prompt("two"), n: 2 });
      t.write({ t: "message", message: thought("second", "chatgpt") });
      t.write({ t: "summarized", side: "from", n: 2, message: summary });
      const r = read(p);
      expect(r.messages).toEqual([prompt("one"), thought("first"), summary]);
      expect(r.withTools(start.tools, start.system).messages).toEqual([prompt("one"), thought("first"), summary]);
    });

    it("gives the kept Anthropic and ChatGPT replies back without their own content after summarizing up to a prompt, a reply made after the line keeping its own", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one"), n: 1 });
      t.write({ t: "message", message: thought("first") });
      t.write({ t: "message", message: prompt("two"), n: 2 });
      t.write({ t: "message", message: thought("second") });
      t.write({ t: "message", message: prompt("three"), n: 3 });
      t.write({ t: "message", message: thought("third", "chatgpt") });
      t.write({ t: "summarized", side: "up to", n: 2, message: summary });
      t.write({ t: "message", message: prompt("four"), n: 4 });
      t.write({ t: "message", message: thought("fourth") });
      const r = read(p);
      const kept = [summary, prompt("two"), bare(thought("second")), prompt("three"), bare(thought("third", "chatgpt"))];
      expect(r.messages).toEqual([...kept, prompt("four"), thought("fourth")]);
      expect(r.withTools(start.tools, start.system).messages.at(-1)).toEqual(thought("fourth"));
    });

    it("rewinds after a summarized line, cutting plainly at a kept prompt and rebuilding at a folded one", async () => {
      const { p, t } = talked("one", "two", "three");
      t.write({ t: "summarized", side: "up to", n: 3, message: summary });
      t.write({ t: "rewound", n: 3 });
      let r = read(p);
      expect([r.messages, r.prompts]).toEqual([[summary], ["one", "two"]]);
      t.write({ t: "rewound", n: 2 });
      r = read(p);
      expect([r.messages, r.prompts, r.unsaved.map((u) => u.n)]).toEqual([talk("one"), ["one"], [1]]);
    });

    it("summarizes after a rewind the conversation as it stands, a rewound-away prompt's line changing nothing", async () => {
      const { p, t } = talked("one", "two", "three");
      t.write({ t: "rewound", n: 3 });
      t.write({ t: "summarized", side: "up to", n: 3, message: prompt("not taken") });
      let r = read(p);
      expect([r.messages, r.prompts, r.damaged]).toEqual([talk("one", "two"), ["one", "two"], 0]);
      t.write({ t: "summarized", side: "from", n: 2, message: summary });
      r = read(p);
      expect([r.messages, r.prompts]).toEqual([[...talk("one"), summary], ["one", "two"]]);
    });

    it("works out what was told again over the messages left, a note only in the summarized part counting as not told", async () => {
      const OFF: Setup = { sandbox: "off", git: "repo" };
      const COPY_ON: Setup = { sandbox: "copy", network: "on", git: "copy" };
      const noted: Message = { role: "user", parts: [{ type: "text", text: "one" }, { type: "text", text: "Another setup.", from: "note", note: { setup: COPY_ON } }] };
      const told = (side: "from" | "up to") => {
        const p = place();
        const t = new Transcript(p.file, p.pictures);
        t.write({ ...start, box: false, date: "2026-11-17", setup: OFF });
        t.write({ t: "message", message: noted, n: 1 });
        t.write({ t: "message", message: said("first") });
        t.write({ t: "message", message: prompt("two"), n: 2 });
        t.write({ t: "message", message: said("second") });
        expect(read(p).told).toEqual({ date: "2026-11-17", setup: COPY_ON });
        t.write({ t: "summarized", side, n: 2, message: summary });
        return read(p);
      };
      let r = told("from");
      expect([r.messages, r.setup, r.told]).toEqual([[noted, said("first"), summary], OFF, { date: "2026-11-17", setup: COPY_ON }]);
      r = told("up to");
      expect([r.messages, r.setup, r.told]).toEqual([[summary, prompt("two"), said("second")], OFF, { date: "2026-11-17", setup: OFF }]);
    });

    // The step's review, fix 1: a split through an earlier summary keeps messages from before the line what was told
    // starts from; their notes were told before it, so they count no more than at a resume of the shortened file.
    const throughCompact = (note: Part) => {
      const LIVE_OFF: Setup = { sandbox: "live", network: "off", git: "repo" };
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write({ ...start, box: false, date: "2026-11-17", setup: { sandbox: "off", git: "repo" } });
      t.write({ t: "message", message: { role: "user", parts: [{ type: "text", text: "one" }, note] }, n: 1 });
      t.write({ t: "message", message: said("first") });
      t.write({ t: "message", message: prompt("two"), n: 2 });
      t.write({ t: "message", message: said("second") });
      t.write({ t: "shortened", system: "Be brief.", date: "2026-11-20", setup: LIVE_OFF, message: prompt("summary of one and two") });
      t.write({ t: "summarized", side: "from", n: 2, message: summary });
      return { r: read(p), told: { date: "2026-11-20", setup: LIVE_OFF } };
    };

    it("leaves out a setup note from before an earlier summary the split went through, when working out what was told", async () => {
      const COPY_ON: Setup = { sandbox: "copy", network: "on", git: "copy" };
      const { r, told } = throughCompact({ type: "text", text: "Another setup.", from: "note", note: { setup: COPY_ON } });
      expect(r.messages.map((m) => m.parts[0])).toEqual([{ type: "text", text: "one" }, ...said("first").parts, ...summary.parts]);
      expect(r.told).toEqual(told);
    });

    it("leaves out a date note from before an earlier summary the split went through, when working out what was told", async () => {
      const { r, told } = throughCompact({ type: "text", text: "Today is 2026-11-01.", from: "note", note: { date: "2026-11-01" } });
      expect(r.told).toEqual(told);
    });

    // The step's review, fix 3 (the user's choice (a)): a resume's system line begins what was told again, from what was
    // told just before it, so a note before it still counts once summarized away, and only the notes after it are counted.
    it("works out what was told again from just before a resume's system line, a note before it still counting once summarized away", async () => {
      const OFF: Setup = { sandbox: "off", git: "repo" };
      const COPY_ON: Setup = { sandbox: "copy", network: "on", git: "copy" };
      const LIVE_OFF: Setup = { sandbox: "live", network: "off", git: "repo" };
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write({ ...start, box: false, date: "2026-11-17", setup: OFF });
      const noted: Message = { role: "user", parts: [{ type: "text", text: "one" }, { type: "text", text: "Another setup.", from: "note", note: { setup: COPY_ON } }] };
      t.write({ t: "message", message: noted, n: 1 });
      t.write({ t: "message", message: said("first") });
      t.write({ t: "system", system: "Box.", box: true, setup: LIVE_OFF });
      t.write({ t: "message", message: prompt("two"), n: 2 });
      t.write({ t: "message", message: said("second") });
      t.write({ t: "summarized", side: "up to", n: 2, message: summary });
      const r = read(p);
      expect([r.messages, r.system, r.setup, r.told]).toEqual([[summary, prompt("two"), said("second")], "Box.", LIVE_OFF, { date: "2026-11-17", setup: COPY_ON }]);
    });

    it("splits the conversation at a prompt plainly or through an earlier summary, saying which, for the session", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one"), n: 1 });
      t.write({ t: "message", message: thought("first") });
      t.write({ t: "message", message: prompt("two"), n: 2 });
      t.write({ t: "message", message: thought("second") });
      t.write({ t: "shortened", system: "Be brief.", message: prompt("summary of two") });
      t.write({ t: "message", message: prompt("three"), n: 3 });
      t.write({ t: "message", message: thought("third") });
      const r = read(p);
      expect(r.splitAt(3)).toEqual({ before: [prompt("summary of two")], from: [prompt("three"), thought("third")], through: false });
      expect(r.splitAt(2)).toEqual({
        before: [prompt("one"), bare(thought("first"))],
        from: [prompt("two"), bare(thought("second")), prompt("three"), bare(thought("third"))],
        through: true,
      });
      expect(r.splitAt(4)).toBeUndefined();
    });

    // Release 9 plan, step 7: the session measures the conversation a summarized line will leave as the reader gives it
    // back, so each part keeps its replies' own content by withTools's rule, taken over that part alone.
    it("keeps each part's replies' own content by withTools's rule over that part alone, under the tools and system prompt given", async () => {
      const other = [{ name: "edit_file", description: "Edits a file", inputSchema: { type: "object" } }];
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one"), n: 1 });
      t.write({ t: "message", message: thought("first") });
      t.write({ t: "tools", tools: other });
      t.write({ t: "message", message: prompt("two"), n: 2 });
      t.write({ t: "message", message: thought("second") });
      t.write({ t: "tools", tools: start.tools });
      t.write({ t: "message", message: prompt("three"), n: 3 });
      t.write({ t: "message", message: thought("third") });
      const r = read(p);
      const now = { tools: start.tools, system: start.system };
      expect(r.splitAt(3, now)).toEqual({
        before: [prompt("one"), bare(thought("first")), prompt("two"), bare(thought("second"))],
        from: [prompt("three"), thought("third")],
        through: false,
      });
      expect(r.splitAt(2, now)).toEqual({
        before: [prompt("one"), thought("first")],
        from: [prompt("two"), bare(thought("second")), prompt("three"), thought("third")],
        through: false,
      });
      expect(r.splitAt(2)?.before).toEqual([prompt("one"), thought("first")]);
      expect(r.splitAt(2)?.from[1]).toEqual(thought("second"));
    });

    it("skips a summarized line whose side, number or message is not one as damaged, and ignores one naming a number not listed", async () => {
      const { p, t } = talked("one", "two");
      const at = "2026-11-29T00:00:00.000Z";
      for (const bad of [{ side: "after", n: 2, message: summary }, { side: "from", n: 0, message: summary }, { side: "up to", n: 2 }]) {
        appendFileSync(p.file, `${JSON.stringify({ t: "summarized", at, ...bad })}\n`);
      }
      t.write({ t: "summarized", side: "from", n: 9, message: summary });
      const r = read(p);
      expect([r.messages, r.prompts, r.damaged]).toEqual([talk("one", "two"), ["one", "two"], 3]);
    });

    // Q21 (a): a whole summarized line with no line break after it was not saved, as the window was told.
    it("changes nothing for a whole summarized line left without its line break, once mended", async () => {
      const { p } = talked("one", "two");
      appendFileSync(p.file, JSON.stringify({ t: "summarized", at: "2026-11-29T00:00:00.000Z", side: "up to", n: 2, message: summary }));
      new Transcript(p.file, p.pictures).mend();
      const r = read(p);
      expect([r.messages, r.prompts, r.damaged]).toEqual([talk("one", "two"), ["one", "two"], 0]);
    });

    // Codex round 1, point 4 (the user's choice): the same when no mend could be made.
    it("changes nothing for a whole summarized line left without its line break when no mend could be made", async () => {
      const { p } = talked("one", "two");
      appendFileSync(p.file, JSON.stringify({ t: "summarized", at: "2026-11-29T00:00:00.000Z", side: "up to", n: 2, message: summary }));
      const r = read(p);
      expect([r.messages, r.prompts, r.damaged]).toEqual([talk("one", "two"), ["one", "two"], 0]);
    });
  });

  // Release 9 plan, step 8 (Q12 (a)): a "file copies are incomplete up to here" line, which a branch's copy ends with and
  // step 12 writes when the list of copies cannot be, is given by its place among the file's lines, as a prompt's is.
  describe("a copies-incomplete line", () => {
    it("gives the place of each copies-incomplete line among the file's lines, a rewind after it changing nothing, and changes nothing else", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one") });
      t.write({ t: "message", message: said("first") });
      t.write({ t: "copies-incomplete" });
      t.write({ t: "message", message: prompt("two") });
      t.write({ t: "message", message: said("second") });
      t.write({ t: "rewound", n: 2 });
      expect(t.failed).toBeNull();
      const r = read(p);
      expect(r.incomplete).toEqual([{ at: 3, branch: false }]);
      expect(r.accepted.map((q) => q.at)).toEqual([1, 4]);
      expect([r.messages, r.prompts, r.damaged]).toEqual([[prompt("one"), said("first")], ["one"], 0]);
    });

    // Q21 (a): a whole marker line with no line break after it was not saved, as step 12's caller was told.
    it("leaves out a copies-incomplete line left without its line break, once mended, and skips one with no time as damaged", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one") });
      t.write({ t: "message", message: said("first") });
      appendFileSync(p.file, `${JSON.stringify({ t: "copies-incomplete" })}\n`);
      appendFileSync(p.file, JSON.stringify({ t: "copies-incomplete", at: "2026-11-30T00:00:00.000Z" }));
      new Transcript(p.file, p.pictures).mend();
      const r = read(p);
      expect([r.incomplete, r.damaged]).toEqual([[], 1]);
      expect(r.messages).toEqual([prompt("one"), said("first")]);
    });

    // Codex round 1, point 4 (the user's choice): the same when no mend could be made.
    it("leaves out a copies-incomplete line left without its line break when no mend could be made", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "message", message: prompt("one") });
      t.write({ t: "message", message: said("first") });
      appendFileSync(p.file, JSON.stringify({ t: "copies-incomplete", at: "2026-11-30T00:00:00.000Z" }));
      const r = read(p);
      expect([r.incomplete, r.damaged]).toEqual([[], 0]);
      expect(r.messages).toEqual([prompt("one"), said("first")]);
    });

    // Step 8's review, the user's choice: a branch's own marker says so, so step 11 can tell it from a list of copies
    // that could not be written; a bad value is left out and the line kept, as a prompt line's bad number is.
    it("tells a branch's copies-incomplete line from another, a bad branch mark leaving the line a plain one", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "copies-incomplete", branch: true });
      t.write({ t: "copies-incomplete" });
      const at = "2026-11-30T00:00:00.000Z";
      for (const bad of ["yes", 1, false, null]) appendFileSync(p.file, `${JSON.stringify({ t: "copies-incomplete", at, branch: bad })}\n`);
      const r = read(p);
      expect(r.damaged).toBe(0);
      expect(r.incomplete).toEqual([
        { at: 1, branch: true },
        { at: 2, branch: false },
        { at: 3, branch: false },
        { at: 4, branch: false },
        { at: 5, branch: false },
        { at: 6, branch: false },
      ]);
    });

    // Step 11's review, the user's choice: the line holds why the list of copies could not be written, for the line
    // that says Restore code is not offered; a reason that is not text is left out and the line kept.
    it("carries a copies-incomplete line's reason, one that is not text left out and the line kept", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "copies-incomplete", reason: "disk full" });
      const at = "2026-11-30T00:00:00.000Z";
      for (const bad of [5, null]) appendFileSync(p.file, `${JSON.stringify({ t: "copies-incomplete", at, reason: bad })}\n`);
      const r = read(p);
      expect(r.damaged).toBe(0);
      expect(r.incomplete).toStrictEqual([
        { at: 1, branch: false, reason: "disk full" },
        { at: 2, branch: false },
        { at: 3, branch: false },
      ]);
    });

    // Step 12's review (the user's choice): the line says which cause it records, the list of copies failing or saving
    // stopped; one that is neither is left out, the line kept, and a line with none reads as the list's.
    it("carries a copies-incomplete line's cause, one that is neither cause left out and the line kept", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      t.write(start);
      t.write({ t: "copies-incomplete", reason: "disk full", cause: "list" });
      const at = "2026-11-30T00:00:00.000Z";
      for (const cause of ["unsaved", "other", 5]) appendFileSync(p.file, `${JSON.stringify({ t: "copies-incomplete", at, cause })}\n`);
      const r = read(p);
      expect(r.damaged).toBe(0);
      expect(r.incomplete).toStrictEqual([
        { at: 1, branch: false, reason: "disk full", cause: "list" },
        { at: 2, branch: false, cause: "unsaved" },
        { at: 3, branch: false },
        { at: 4, branch: false },
      ]);
    });
  });

  // Release 9 plan, step 15 (review point 8; Q17 (a), Q21 (a)): a combined restore's restoring line, and what ends it.
  describe("a restoring line", () => {
    const at = "2026-11-30T00:00:00.000Z";
    // A conversation of three prompts, each answered.
    const three = (t: Transcript) => {
      t.write(start);
      for (const words of ["one", "two", "three"]) {
        t.write({ t: "message", message: prompt(words) });
        t.write({ t: "message", message: said(`${words} done`) });
      }
    };

    it("reports a restore begun and not ended as interrupted, with its prompt, its files and its safety folder, changing nothing else", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      three(t);
      t.write({ t: "restoring", id: "r1", n: 2, files: ["a.txt", "b.txt"], folder: "F1" });
      expect(t.failed).toBeNull();
      const r = read(p);
      expect(r.interrupted).toEqual([{ id: "r1", n: 2, files: ["a.txt", "b.txt"], folder: "F1" }]);
      expect([r.prompts, r.messages.length, r.damaged]).toEqual([["one", "two", "three"], 6, 0]);
    });

    it("ends an interrupted restore only by a rewound line holding its id that takes effect, or a restore-reported line of its id", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      three(t);
      t.write({ t: "restoring", id: "r1", n: 3, files: ["a"], folder: "F1" });
      t.write({ t: "rewound", n: 3, id: "r1" }); // its own rewound line: ended
      t.write({ t: "restoring", id: "r2", n: 2, files: ["b"], folder: "F2" });
      t.write({ t: "restore-reported", id: "r2" }); // said at an opening: ended
      t.write({ t: "restoring", id: "r3", n: 2, files: ["c"], folder: "F3" });
      t.write({ t: "rewound", n: 2 }); // a conversation-only rewind does not end it
      t.write({ t: "restoring", id: "r4", n: 1, files: ["d"], folder: "F4" }); // nor does another restore
      t.write({ t: "restore-reported", id: "r4" });
      t.write({ t: "rewound", n: 5, id: "r3" }); // nor a rewound line that takes no effect, naming no prompt listed
      t.write({ t: "rewound", n: 1, id: "r9" }); // nor another restore's
      expect(t.failed).toBeNull();
      const r = read(p);
      expect(r.interrupted).toEqual([{ id: "r3", n: 2, files: ["c"], folder: "F3" }]);
      expect([r.prompts, r.damaged]).toEqual([[], 0]);
    });

    it("ignores a restoring or restore-reported line left without its line break, once mended", async () => {
      const torn = place();
      const t = new Transcript(torn.file, torn.pictures);
      three(t);
      appendFileSync(torn.file, JSON.stringify({ t: "restoring", at, id: "r1", n: 2, files: ["a"], folder: "F1" }));
      new Transcript(torn.file, torn.pictures).mend();
      expect([read(torn).interrupted, read(torn).damaged]).toEqual([[], 0]);
      const reported = place();
      const u = new Transcript(reported.file, reported.pictures);
      three(u);
      u.write({ t: "restoring", id: "r1", n: 2, files: ["a"], folder: "F1" });
      appendFileSync(reported.file, JSON.stringify({ t: "restore-reported", at, id: "r1" }));
      new Transcript(reported.file, reported.pictures).mend();
      expect(read(reported).interrupted).toEqual([{ id: "r1", n: 2, files: ["a"], folder: "F1" }]);
    });

    // Codex round 1, point 4 (the user's choice): the same when no mend could be made, a combined restore's own rewound
    // line included.
    it("ignores a restoring, restore-reported or rewound line left without its line break when no mend could be made", async () => {
      const torn = place();
      three(new Transcript(torn.file, torn.pictures));
      appendFileSync(torn.file, JSON.stringify({ t: "restoring", at, id: "r1", n: 2, files: ["a"], folder: "F1" }));
      expect([read(torn).interrupted, read(torn).damaged]).toEqual([[], 0]);
      const reported = place();
      const u = new Transcript(reported.file, reported.pictures);
      three(u);
      u.write({ t: "restoring", id: "r1", n: 2, files: ["a"], folder: "F1" });
      appendFileSync(reported.file, JSON.stringify({ t: "restore-reported", at, id: "r1" }));
      expect(read(reported).interrupted).toEqual([{ id: "r1", n: 2, files: ["a"], folder: "F1" }]);
      const rewound = place();
      const v = new Transcript(rewound.file, rewound.pictures);
      three(v);
      v.write({ t: "restoring", id: "r1", n: 2, files: ["a"], folder: "F1" });
      appendFileSync(rewound.file, JSON.stringify({ t: "rewound", at, n: 2, id: "r1", skipped: ["b"] }));
      const r = read(rewound);
      expect(r.interrupted).toEqual([{ id: "r1", n: 2, files: ["a"], folder: "F1" }]);
      expect(r.prompts).toEqual(["one", "two", "three"]);
    });

    // A rewound line with no break was not saved (step 5's rule), so its restore reads as interrupted: the files were put
    // back, the conversation was not, as the live window was told.
    it("reads a combined restore whose rewound line has no line break, once mended, as interrupted and not rewound", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      three(t);
      t.write({ t: "restoring", id: "r1", n: 2, files: ["a"], folder: "F1" });
      appendFileSync(p.file, JSON.stringify({ t: "rewound", at, n: 2, id: "r1", skipped: ["b"] }));
      new Transcript(p.file, p.pictures).mend();
      const r = read(p);
      expect(r.interrupted).toEqual([{ id: "r1", n: 2, files: ["a"], folder: "F1" }]);
      expect(r.prompts).toEqual(["one", "two", "three"]);
    });

    it("skips a restoring or restore-reported line with a field that is not one as damaged", async () => {
      const p = place();
      const t = new Transcript(p.file, p.pictures);
      three(t);
      const good = { t: "restoring", at, id: "r1", n: 2, files: ["a"], folder: "F1" };
      const bad = [
        { ...good, id: 7 },
        { ...good, n: 0 },
        { ...good, n: 1.5 },
        { ...good, files: "a" },
        { ...good, files: [1] },
        { ...good, folder: undefined },
        { t: "restore-reported", at },
      ];
      for (const l of bad) appendFileSync(p.file, `${JSON.stringify(l)}\n`);
      const r = read(p);
      expect([r.interrupted, r.damaged]).toEqual([[], bad.length]);
    });
  });
});
