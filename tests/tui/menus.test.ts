import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LOOP_MENU } from "../../src/core/loopText.js";
import { commandMenu, listFolder, offers, pathMenu } from "../../src/tui/menus.js";
import { tempContext } from "../helpers.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

const labels = (m: ReturnType<typeof commandMenu>) => m?.entries.map((e) => e.label);

describe("commandMenu", () => {
  it("lists every command for a slash at the start of the prompt, each saying what it does", () => {
    const m = commandMenu("/", 1);
    expect(labels(m)).toEqual([
      ...["/lead <provider:model>", "/model", "/login chatgpt", "/logout chatgpt"],
      ...["/clear", "/resume", "/branch [name]", "/rename <name>", "/export [file]", "/compact [words]", "/autocompact <tokens>"],
      "/rewind",
      ...["/tasks", "/budget", "/loop", "/hooks", "/mcp", "/memory", "/lesson <text>", "/index", "/new-skill [words]", "/errors"],
      ...["/screen", "/settings", "/keybindings", "/vim", "/exit"],
    ]);
    expect(m!.entries[0]).toMatchObject({ note: "Switch the lead model; alone, pick it from a list", fill: "/lead ", run: "/lead" });
    expect(m!.entries[23]).toMatchObject({
      note: "Open the settings file in your editor", fill: "/settings ", run: "/settings",
    });
    expect(m!.entries[24]).toMatchObject({
      note: "Open the keys file in your editor", fill: "/keybindings ", run: "/keybindings",
    });
  });

  // 8d plan, step 28: the notes approved by the user on 2026-11-20 (constants.ts, MEMORY_WORDS).
  it("lists /memory and /lesson before /errors, each saying what it does", () => {
    expect(commandMenu("/", 1)!.entries.slice(17, 19)).toEqual([
      { label: "/memory", note: "Show long-term memory's state", fill: "/memory ", run: "/memory" },
      { label: "/lesson <text>", note: "Record a lesson for next time", fill: "/lesson ", run: "/lesson" },
    ]);
  });

  // Release 11 plan, step 19: /index after /lesson, in the note the user approved (the answer to W1).
  it("lists /index after /lesson, saying what it does", () => {
    expect(commandMenu("/", 1)!.entries[19]).toEqual({
      label: "/index", note: "Build or refresh this project's search index", fill: "/index ", run: "/index",
    });
    expect(labels(commandMenu("/in", 3))).toEqual(["/index"]);
  });

  // Release 10 plan, step 23: /new-skill after /lesson.
  it("lists /new-skill after /lesson, saying what it does", () => {
    expect(commandMenu("/", 1)!.entries[20]).toEqual({
      label: "/new-skill [words]",
      note: "Draft a skill from this conversation, or from what you say it should cover",
      fill: "/new-skill ",
      run: "/new-skill",
    });
    expect(labels(commandMenu("/new", 4))).toEqual(["/new-skill [words]"]);
  });

  // Release 8a plan, Task 13 (choice 25; constants.ts, SHORTEN_WORDS).
  it("lists /compact and /autocompact, each saying what it does", () => {
    expect(commandMenu("/", 1)!.entries.slice(9, 11)).toEqual([
      {
        label: "/compact [words]",
        note: "Shorten the conversation into a summary now; words after it say what to focus on",
        fill: "/compact ",
        run: "/compact",
      },
      {
        label: "/autocompact <tokens>",
        note: "Shorten once the conversation passes a number of tokens, such as 200k; off, only when it would not fit",
        fill: "/autocompact ",
        run: "/autocompact",
      },
    ]);
  });

  // Release 9 plan, step 17: one entry, after /autocompact (the user's choice), with step 1's note; /undo and
  // /checkpoint, its other names, are not listed.
  it("lists /rewind after /autocompact, saying what it does, and not its other names", () => {
    expect(commandMenu("/", 1)!.entries[11]).toEqual({
      label: "/rewind",
      note: "Go back to an earlier prompt: the conversation, the files, or both",
      fill: "/rewind ",
      run: "/rewind",
    });
    expect(commandMenu("/u", 2)).toBeNull();
    expect(commandMenu("/ch", 3)).toBeNull();
  });

  // Release 8a plan, Task 7 (choice 25); the notes approved by the user on 2026-11-06 (constants.ts, SESSION_WORDS).
  it("lists /clear, /resume, /branch and /rename, each saying what it does", () => {
    expect(commandMenu("/", 1)!.entries.slice(4, 8)).toEqual([
      { label: "/clear", note: "Start a new session in this window; the last one stays saved", fill: "/clear ", run: "/clear" },
      { label: "/resume", note: "Pick a saved session and switch this window to it", fill: "/resume ", run: "/resume" },
      { label: "/branch [name]", note: "Carry on in a copy of this session, named after its first prompt unless named", fill: "/branch ", run: "/branch" },
      { label: "/rename <name>", note: "Name this session, as /resume and tachi --resume list it", fill: "/rename ", run: "/rename" },
    ]);
  });

  // Release 8a plan, Task 8 (choice 25); the note approved by the user on 2026-11-06 (constants.ts, EXPORT_WORDS).
  it("lists /export, saying what it does", () => {
    expect(commandMenu("/", 1)!.entries[8]).toEqual({
      label: "/export [file]", note: "Write the conversation to a file as text; alone, copy it", fill: "/export ", run: "/export",
    });
  });

  // Release 12a plan, step 20: /budget after /tasks, as the commands list has it (W36), with W37's label and note,
  // approved by the user 2026-12-09.
  it("lists /budget after /tasks, saying what it does", () => {
    expect(commandMenu("/", 1)!.entries.slice(12, 14)).toEqual([
      {
        label: "/tasks",
        note: "List subagents and background commands; /tasks t1 shows one, /tasks stop stops them",
        fill: "/tasks ",
        run: "/tasks",
      },
      {
        label: "/budget",
        note: "Show the limits and what is used; /budget cost 3 sets one, /budget cost off removes it",
        fill: "/budget ",
        run: "/budget",
      },
    ]);
    expect(labels(commandMenu("/bu", 3))).toEqual(["/budget"]);
  });

  // Release 13a plan, part 2c, piece 8: /loop after /budget, with W59's label and note.
  it("lists /loop after /budget, saying what it does", () => {
    expect(commandMenu("/", 1)!.entries[14]).toEqual({ ...LOOP_MENU, fill: "/loop ", run: "/loop" });
    expect(labels(commandMenu("/loo", 4))).toEqual(["/loop"]);
  });

  // Release 8b plan, Task 12; the note in the user's words, 2026-11-10. /budget and /loop come between it and /tasks
  // (release 12a plan, step 20; release 13a plan, part 2c, piece 8).
  it("lists /hooks after /loop, saying what it does", () => {
    expect(commandMenu("/", 1)!.entries[15]).toEqual({ label: "/hooks", note: "List the hooks in force", fill: "/hooks ", run: "/hooks" });
  });

  // Release 8c plan, Task 10 ("Lines this plan adds": the / menu's note).
  it("lists /mcp after /hooks, saying what it does", () => {
    expect(commandMenu("/", 1)!.entries[16]).toEqual({ label: "/mcp", note: "List the MCP servers", fill: "/mcp ", run: "/mcp" });
  });

  it("narrows as the command is typed, in any case", () => {
    expect(labels(commandMenu("/lo", 3))).toEqual(["/login chatgpt", "/logout chatgpt", "/loop"]);
    expect(labels(commandMenu("/LOGO", 5))).toEqual(["/logout chatgpt"]);
  });

  it("is closed for a message, after a space, away from the start, or with the cursor before the end", () => {
    expect(commandMenu("/tmp", 4)).toBeNull();
    expect(commandMenu("/lead x", 7)).toBeNull();
    expect(commandMenu("x /l", 4)).toBeNull();
    expect(commandMenu("/le", 1)).toBeNull();
    expect(commandMenu("", 0)).toBeNull();
  });

  // Release 10 plan, step 15 and its review (the user's choice): the skills the user may type follow the built-in
  // commands, before the MCP servers' prompts, as the built-ins are: the label `/name` and the first line of its
  // argument-hint, when it has one; the note the first line of its description, cleaned as the model's list cleans it,
  // then escaped. They narrow by the name as the commands do.
  it("lists the skills after the commands and before the servers' prompts, each as the built-ins are", () => {
    const skills = () => [
      { name: "fix-issue", description: "Fixes one issue\nat length", hint: "[issue-number]\nsecond line" },
      { name: "brainstorming", description: "Explores ideas before building" },
      { name: "Odd", description: "a\u0007b <c> d\u202ee", hint: "x\u001by" },
      { name: "bare", description: "" },
    ];
    const prompts = () => [{ server: "fake", prompt: { name: "greet" }, command: "/fake:greet" }];
    const m = commandMenu("/", 1, prompts, skills)!;
    expect(m.entries.slice(-5)).toEqual([
      { label: "/fix-issue [issue-number]", note: "Fixes one issue", fill: "/fix-issue ", run: "/fix-issue" },
      {
        label: "/brainstorming", note: "Explores ideas before building", fill: "/brainstorming ", run: "/brainstorming",
      },
      { label: "/Odd xy", note: "ab <c> d\\u202ee", fill: "/Odd ", run: "/Odd" },
      { label: "/bare", fill: "/bare ", run: "/bare" },
      { label: "/fake:greet", fill: "/fake:greet ", run: "/fake:greet" },
    ]);
    expect(labels(commandMenu("/F", 2, prompts, skills))).toEqual(["/fix-issue [issue-number]", "/fake:greet"]);
    expect(labels(commandMenu("/o", 2, prompts, skills))).toEqual(["/Odd xy"]);
    expect(commandMenu("/b x", 4, prompts, skills)).toBeNull();
  });

  // Codex's second final review: a server's prompt whose `/server:prompt` a skill the user may type takes, by the
  // spelling and letter-case rule the prompt's dispatch uses (Registry.find, Q4 (a)), is left out, so no row runs
  // another than it says. A hidden skill takes nothing.
  it("leaves out a server's prompt a skill the user may type takes, in any letter case", () => {
    const skills = () => [{ name: "project:greet", description: "The project's greeting" }];
    const prompts = () => ["greet", "GREET", "other", "hidden"].map((name) => (
      { server: "project", prompt: { name }, command: `/project:${name}` }));
    const found: Record<string, { name: string }> = { "project:greet": { name: "project:greet" } };
    const find = (spelling: string) =>
      spelling.toLowerCase() === "project:hidden" ? { name: "project:hidden" } : found[spelling.toLowerCase()];
    expect(commandMenu("/project", 8, prompts, skills, find)!.entries).toEqual([
      { label: "/project:greet", note: "The project's greeting", fill: "/project:greet ", run: "/project:greet" },
      { label: "/project:other", fill: "/project:other ", run: "/project:other" },
      { label: "/project:hidden", fill: "/project:hidden ", run: "/project:hidden" },
    ]);
  });
});

describe("pathMenu", () => {
  const list = (folder: string) =>
    folder === "src/" ? { entries: [{ name: "x.ts", folder: false }] } : folder === "" ? { entries: [{ name: "src", folder: true }, { name: "a.txt", folder: false }, { name: "Sub", folder: true }] } : { error: `ENOENT ${folder}` };

  it("lists the project folder for @ at the start or after a space, folders ending in /", () => {
    for (const text of ["@", "read @"]) {
      const m = pathMenu(text, text.length, list);
      expect(labels(m)).toEqual(["src/", "a.txt", "Sub/"]);
      expect(m!.from).toBe(text.length - 1);
    }
    expect(pathMenu("a@", 2, list)).toBeNull();
  });

  it("narrows by the name being typed, in any case, and lists the folder typed so far", () => {
    expect(labels(pathMenu("@s", 2, list))).toEqual(["src/", "Sub/"]);
    expect(pathMenu("@s", 2, list)!.entries[1]!.fill).toBe("@Sub/");
    const m = pathMenu("@src/", 5, list);
    expect(labels(m)).toEqual(["src/x.ts"]);
    expect(m!.entries[0]!.fill).toBe("@src/x.ts ");
    expect(pathMenu("@zz", 3, list)).toBeNull();
  });

  it("says why a folder cannot be listed", () => {
    expect(pathMenu("@nope/", 6, list)!.entries).toEqual([{ label: "Cannot list nope/: ENOENT nope/", fill: "", error: true }]);
  });
});

describe("listFolder", () => {
  it("lists folders first, then files, each by name", async () => {
    const { root } = await tempContext();
    await mkdir(path.join(root, "b"));
    await mkdir(path.join(root, "a"));
    await writeFile(path.join(root, "c.txt"), "");
    await writeFile(path.join(root, "0.txt"), "");
    expect(listFolder(root, "")).toEqual({
      entries: [
        { name: "a", folder: true },
        { name: "b", folder: true },
        { name: "0.txt", folder: false },
        { name: "c.txt", folder: false },
      ],
    });
  });

  it("never lists Tachikoma's data folder or what is in it, as the file tools never touch it", async () => {
    const { root } = await tempContext();
    const data = path.join(root, "data");
    await mkdir(data);
    await writeFile(path.join(data, "chatgpt.json"), "{}");
    await writeFile(path.join(root, "kept.txt"), "");
    vi.stubEnv("TACHI_DATA_DIR", data);
    expect(listFolder(root, "")).toEqual({ entries: [{ name: "kept.txt", folder: false }] });
    expect(listFolder(root, "data/")).toEqual({ error: expect.stringContaining("Tachikoma's data folder") });
  });

  it("gives the reason a folder cannot be listed", async () => {
    const { root } = await tempContext();
    expect(listFolder(root, "nope/")).toEqual({ error: expect.stringContaining("ENOENT") });
  });
});

// Release 8c plan, Task 13's re-check: the offers of servers with thousands of resources, the keys two servers share in
// any letter case left out, in one pass; only the result is checked, never the time.
describe("offers", () => {
  it("leaves out the keys two servers share among thousands, keeping every other in order", () => {
    const notes = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => ({ uri: `note://${from + i}`, name: "n" }));
    const lists: Record<string, { resources: { uri: string; name: string }[]; prompts: { name: string }[] }> = {
      docs: { resources: notes(0, 1_500), prompts: [{ name: "sum" }] },
      Docs: { resources: notes(1_000, 2_500), prompts: [{ name: "SUM" }, { name: "other" }] },
    };
    const servers = { list: () => Object.keys(lists).map((name) => ({ name })), server: (name: string) => lists[name] };
    const o = offers(servers as unknown as Parameters<typeof offers>[0]);
    const keys = [...notes(0, 1_000).map((r) => `docs:${r.uri}`), ...notes(1_500, 2_500).map((r) => `Docs:${r.uri}`)];
    expect(o.resources.map((r) => r.key)).toEqual(keys);
    expect(o.prompts.map((p) => p.command)).toEqual(["/Docs:other"]);
  });
});
