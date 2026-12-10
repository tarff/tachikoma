import { describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { Budget, BudgetRefusal } from "../../src/core/budget.js";
import { Bus, type Events } from "../../src/core/bus.js";
import { PermissionGate } from "../../src/core/permissions.js";
import { type Conversation, Session } from "../../src/core/session.js";
import type { CompletionRequest, Message, Provider, Turn } from "../../src/core/types.js";
import type { Hit, Palace, Scope } from "../../src/memory/client.js";
import { LESSONS } from "../../src/memory/paths.js";
import { OpenAIProvider } from "../../src/providers/openai.js";
import {
  AFTER_NEW_SKILL, AFTER_OFFER, checked, draftAfterCommand, draftAfterOffer, draftOf, draftRequest, NOTHING_TO_DRAFT,
  TOO_LONG_TO_DRAFT, TOOL_CALL_DRAFT,
} from "../../src/skills/draft.js";
import { keptOf, type Offer } from "../../src/skills/offer.js";
import { matchText } from "../../src/tools/memory.js";
import { defineTool, type ToolContext } from "../../src/tools/tool.js";
import { callTool, FakeProvider, reply, usage } from "../helpers.js";

// The draft of a skill (release 10 plan, step 23): the approved request (step 22a), how each of its two ways is sent,
// the lessons it draws on (Q12 (a)), the reply read, and the check made before any save is offered (Q20 (a)).

// The request as the user approved it word for word (step 22a, drafts/draft-request.md part 1): the opening, one of the
// two middles and the rest, each a paragraph of its own.
const OPENING =
  "Write a skill: instructions for one kind of task, to be loaded when that kind of task comes up again.";
const MIDDLE_A = "The message below says what it is for. It gives a tool call that failed in a turn of a session, " +
  "with its error, a later call doing the same job that worked when there was one, any stored lesson that was " +
  "attached to the error, and why the skill was judged worth writing. It may also give stored lessons that match; " +
  "use what fits.";
const MIDDLE_B = "What it is for comes from the conversation so far, when there is one, and from what the user asked " +
  "the skill to cover, when that is given after this text. Stored lessons that match may also be given after it; " +
  "use what fits.";
const REST = "Answer with the skill's SKILL.md file in Claude Code's format and nothing else: no tool call, no words " +
  "before or after it, and no code block around it. The file starts with this frontmatter, each part on a line of " +
  "its own:\n\n---\nname: \"<the skill's name>\"\ndescription: \"<when the skill applies>\"\n---\n\nGive no other " +
  "fields. The name is 1 to 64 characters: lowercase letters a to z, digits 0 to 9 and hyphens, with no hyphen at " +
  "the start or end and no two hyphens in a row. The description is one line saying when the skill applies, in " +
  "double quotes, with no double quote or backslash inside it; use single quotes inside it if you need quotes.\n\n" +
  "After the frontmatter come the steps, in Markdown: what to check first, what to do, and how to tell it worked. " +
  "Write them for the next time this kind of task comes up, not only for this case, and name only tools, commands " +
  "and files that you were shown or that you know exist. Leave out any key, password, token or private address " +
  "that you were shown. Do not use !`command` or a ```! block: in a skill, those mark a command to run when the " +
  "skill loads.";
const AFTER_AN_OFFER = `${OPENING}\n\n${MIDDLE_A}\n\n${REST}`;
const AFTER_THE_COMMAND = `${OPENING}\n\n${MIDDLE_B}\n\n${REST}`;

const GOOD = "---\nname: \"deploy-check\"\ndescription: \"Use when deploying\"\n---\n\n1. Check the branch.\n";
const GOOD_CHECKED = { name: "deploy-check", description: "Use when deploying" };
const PNG = Buffer.from("iVBORw0KGgo=", "base64"); // a picture's data, never read here

// A provider that keeps each request whole, but what cannot be copied, and answers each from `answers` in order, or
// holds it until the test answers it once `answers` runs out.
class Recording implements Provider {
  readonly id = "fake:a";
  readonly requests: Omit<CompletionRequest, "signal" | "shrunk" | "leftOut">[] = [];
  readonly held: { answer: (t: Turn) => void; stopped: () => boolean }[] = [];
  contextWindow?: () => Promise<number>;
  countTokens?: (req: CompletionRequest) => Promise<number>;
  tooLong?: (err: unknown) => boolean;
  constructor(private readonly answers: (Turn | Error)[] = []) {}
  complete(req: CompletionRequest): Promise<Turn> {
    const { signal: _signal, shrunk: _shrunk, leftOut: _leftOut, ...kept } = req;
    this.requests.push(structuredClone(kept));
    const next = this.answers.shift();
    if (next instanceof Error) return Promise.reject(next);
    if (next) return Promise.resolve(next);
    return new Promise((resolve) =>
      this.held.push({ answer: resolve, stopped: () => req.signal?.aborted === true }));
  }
}

// A lesson the search found at `distance`.
const hit = (text: string, distance: number): Hit =>
  ({ text, wing: "w", room: LESSONS, label: "lesson", distance, date: "2026-11-19T10:00:00" });

// The stand-in palace: each search kept, each answered with `hits`.
function palaceOf(hits: Hit[]) {
  const searched: { query: string; scope: Scope; limit: number; timeout: number }[] = [];
  const palace = {
    search: async (query: string, scope: Scope, limit: number, timeout: number) => {
      searched.push({ query, scope, limit, timeout });
      return { is: "found" as const, hits };
    },
  } as unknown as Palace;
  return { palace, searched };
}

const TOOL = defineTool("look", "Look at something", z.object({ at: z.string() }), async () => "seen");

// A window's session over `lead`, with memory on or off over `palace`, and the usage it reports.
function sessionOf(lead: Provider, memory?: { on: boolean; palace: Palace }) {
  const bus = new Bus();
  const used: Events["usage"][0][] = [];
  bus.on("usage", (u) => used.push(u));
  const ctx = { gate: new PermissionGate("never", async () => false) } as unknown as Omit<ToolContext, "signal">;
  const session = new Session({
    lead, tools: [TOOL], system: "the system prompt", ctx, bus,
    ...(memory && { lessons: { memory: { on: () => memory.on, palace: memory.palace }, timeout: 5_000 } }),
  });
  return { session, bus, used };
}

const offerOf = (lessons: string[] = [], live = () => true): Offer => ({
  reason: "pushing to a protected branch",
  kept: {
    failed: { name: "shell", input: { command: "git push" } },
    error: "exit code: 1",
    worked: { name: "shell", input: { command: "git push -u" } },
    lessons,
    turn: 2,
  },
  live,
});

const going = () => new AbortController().signal;
const textOf = (req: { messages: { parts: unknown[] }[] }, at = -1) =>
  (req.messages.at(at)!.parts.at(-1) as { text: string }).text;

describe("the draft request", () => {
  it("is the approved text, after an offer and after /new-skill", () => {
    expect(draftRequest(AFTER_OFFER)).toBe(AFTER_AN_OFFER);
    expect(draftRequest(AFTER_NEW_SKILL)).toBe(AFTER_THE_COMMAND);
  });

  it("gives the three approved lines word for word", () => {
    expect(NOTHING_TO_DRAFT).toBe("Nothing to draft a skill from yet: type /new-skill <what it should cover>, or " +
      "use it after some work in this conversation.");
    // Codex's third final review, the user's wording: /new-skill with words sends the conversation too, so it is no
    // way round a conversation too long.
    expect(TOO_LONG_TO_DRAFT).toBe("This conversation is too long to draft a skill from. Shorten it first (/compact).");
    expect(TOOL_CALL_DRAFT).toBe("The model answered with a tool call instead of a skill draft; nothing was run or " +
      "saved. Try /new-skill again.");
  });
});

describe("the draft after an offer", () => {
  it("is sent as the lesson ask's: the request its system prompt, the kept turn its one message, no tools",
    async () => {
      const lead = new Recording([reply(GOOD)]);
      const { session, bus, used } = sessionOf(lead);
      const got = await draftAfterOffer(session, offerOf(["an attached lesson"]), bus, going());
      expect(lead.requests).toEqual([{
        system: AFTER_AN_OFFER,
        messages: [{ role: "user", parts: [{ type: "text", text:
          'Failed call: shell {"command":"git push"}\nIts error: exit code: 1\n' +
          'The call that worked: shell {"command":"git push -u"}\n' +
          "Lesson attached to the error: an attached lesson\n" +
          "Why it is worth a skill: pushing to a protected branch" }] }],
        tools: [],
        cache: false,
      }]);
      expect(got).toEqual({ draft: GOOD.trim(), checked: GOOD_CHECKED });
      expect(used).toEqual([{ provider: "fake:a", usage, lesson: true }]);
      expect(session.messages).toEqual([]); // apart from the conversation
    });

  it("adds, with memory on, the lesson one search by the reason finds, as a failed call's search keeps it",
    async () => {
      const close = hit("Push with -u the first time.", 0.2);
      const further = hit("Run git pull first.", 0.3);
      const far = hit("Far away.", 0.9);
      const { palace, searched } = palaceOf([far, further, close]);
      const lead = new Recording([reply(GOOD)]);
      const { session, bus } = sessionOf(lead, { on: true, palace });
      await draftAfterOffer(session, offerOf(), bus, going());
      expect(searched).toEqual([{ query: "pushing to a protected branch", scope: { room: LESSONS }, limit: 100,
        timeout: 5_000 }]);
      expect(textOf(lead.requests[0]!).endsWith("Why it is worth a skill: pushing to a protected branch\n" +
        `Stored lesson that matches: ${matchText(close)}`)).toBe(true);
      expect(textOf(lead.requests[0]!)).not.toContain(further.text);
      expect(textOf(lead.requests[0]!)).not.toContain(far.text);
    });

  it("leaves out a lesson found that is already attached to the error", async () => {
    const attached = hit("Run git pull first.", 0.1);
    const lead = new Recording([reply(GOOD)]);
    const { session, bus } = sessionOf(lead, { on: true, palace: palaceOf([attached]).palace });
    await draftAfterOffer(session, offerOf([matchText(attached)]), bus, going());
    expect(textOf(lead.requests[0]!).endsWith("Why it is worth a skill: pushing to a protected branch")).toBe(true);
  });

  // The user's answer at step 23: an attached lesson is left out first, then the closest of the rest kept.
  it("sends the next closest lesson within the cut-off when the closest is the one already attached", async () => {
    const attached = hit("Run git pull first.", 0.1);
    const second = hit("Push with -u the first time.", 0.3);
    const far = hit("Far away.", 0.9);
    const lead = new Recording([reply(GOOD)]);
    const { session, bus } = sessionOf(lead, { on: true, palace: palaceOf([far, second, attached]).palace });
    await draftAfterOffer(session, offerOf([matchText(attached)]), bus, going());
    expect(textOf(lead.requests[0]!).endsWith("Why it is worth a skill: pushing to a protected branch\n" +
      `Stored lesson that matches: ${matchText(second)}`)).toBe(true);
    expect(textOf(lead.requests[0]!)).not.toContain(far.text);
  });

  // Step 23's review: the error is cut at 30,000 characters where the turn is kept, as the calls are.
  it("sends the error cut at 30,000 characters, as the offer request cuts it", async () => {
    const error = "e".repeat(30_010);
    const kept = keptOf([{ name: "shell", input: { command: "git push" }, outcome: "failed", error },
      { name: "shell", input: { command: "git push -u" }, outcome: "ok" }], ".")!;
    const lead = new Recording([reply(GOOD)]);
    const { session, bus } = sessionOf(lead);
    await draftAfterOffer(session, { reason: "pushing", kept, live: () => true }, bus, going());
    expect(textOf(lead.requests[0]!)).toContain(
      `Its error: ${"e".repeat(30_000)}\n[cut: 10 more characters]\nThe call that worked: `);
  });

  it("adds no lesson and searches nothing with memory off", async () => {
    const { palace, searched } = palaceOf([hit("Push with -u the first time.", 0.2)]);
    const lead = new Recording([reply(GOOD)]);
    const { session, bus } = sessionOf(lead, { on: false, palace });
    await draftAfterOffer(session, offerOf(), bus, going());
    expect(searched).toEqual([]);
    expect(textOf(lead.requests[0]!)).not.toContain("Stored lesson");
  });

  it("throws the answer away when the offer's conversation changed while it was on its way", async () => {
    let live = true;
    const lead = new Recording();
    const { session, bus } = sessionOf(lead);
    const got = draftAfterOffer(session, offerOf([], () => live), bus, going());
    await until(() => lead.held.length === 1);
    live = false;
    lead.held[0]!.answer(reply(GOOD));
    expect(await got).toBeUndefined();
  });
});

describe("the draft after /new-skill", () => {
  it("carries the conversation's system prompt, tools and messages, then the request and the words as the user's",
    async () => {
      const lesson = hit("Tag the release first.", 0.3);
      const { palace, searched } = palaceOf([lesson]);
      const lead = new Recording([reply("Hi."), reply(GOOD)]);
      const { session, used } = sessionOf(lead, { on: true, palace });
      await session.send("hello");
      const got = await draftAfterCommand(session, "deploys", going());
      expect(searched.map((s) => s.query)).toEqual(["deploys"]);
      expect(lead.requests[1]).toEqual({
        system: "the system prompt",
        messages: [
          { role: "user", parts: [{ type: "text", text: "hello" }] },
          { role: "assistant", parts: [{ type: "text", text: "Hi." }] },
          { role: "user", parts: [{ type: "text", text: `${AFTER_THE_COMMAND}\n\n` +
            `What the user asked the skill to cover: deploys\nStored lesson that matches: ${matchText(lesson)}` }] },
        ],
        tools: [TOOL.spec],
      });
      expect(got).toEqual({ draft: GOOD.trim(), checked: GOOD_CHECKED });
      expect(used.at(-1)).toEqual({ provider: "fake:a", usage, summary: true });
      expect(session.messages).toHaveLength(2); // the conversation is as it was
    });

  it("joins the request to the conversation's last message when that is the user's", async () => {
    const lead = new Recording([reply(GOOD)]);
    const { session } = sessionOf(lead);
    session.load({ id: "x", system: "t", prompts: ["go"], calls: [], nextPicture: 1, nextTask: 1, messages: [
      { role: "user", parts: [{ type: "text", text: "go" }] },
      { role: "assistant", parts: [{ type: "tool_call", id: "c1", name: "look", input: { at: "a" } }] },
      { role: "user", parts: [{ type: "tool_result", callId: "c1", output: "seen", isError: false }] },
    ] });
    await draftAfterCommand(session, "", going());
    expect(lead.requests[0]!.messages.at(-1)).toEqual({ role: "user", parts: [
      { type: "tool_result", callId: "c1", output: "seen", isError: false },
      { type: "text", text: AFTER_THE_COMMAND },
    ] });
  });

  it("makes no lesson search for a bare /new-skill, and sends only the request after the conversation", async () => {
    const { palace, searched } = palaceOf([hit("Tag the release first.", 0.3)]);
    const lead = new Recording([reply("Hi."), reply(GOOD)]);
    const { session } = sessionOf(lead, { on: true, palace });
    await session.send("hello");
    await draftAfterCommand(session, "", going());
    expect(searched).toEqual([]);
    expect(lead.requests[1]!.messages.at(-1)).toEqual(
      { role: "user", parts: [{ type: "text", text: AFTER_THE_COMMAND }] });
  });

  it("sends, with words and no conversation, the one user message holding the request and the words", async () => {
    const lead = new Recording([reply(GOOD)]);
    const { session } = sessionOf(lead, { on: false, palace: palaceOf([]).palace });
    await draftAfterCommand(session, "deploys", going());
    expect(lead.requests[0]!.messages).toEqual([{ role: "user", parts: [{ type: "text", text:
      `${AFTER_THE_COMMAND}\n\nWhat the user asked the skill to cover: deploys` }] }]);
  });

  it("sends nothing for a request too long for the lead's window, saying the approved line", async () => {
    const lead = new Recording([reply(GOOD)]);
    lead.contextWindow = async () => 10;
    lead.countTokens = async () => 5_000;
    const { session } = sessionOf(lead);
    expect(await draftAfterCommand(session, "deploys", going())).toEqual({ line: TOO_LONG_TO_DRAFT });
    expect(lead.requests).toEqual([]);
  });

  it("says the approved line when the lead says the request is too long", async () => {
    const lead = new Recording([new Error("prompt is too long")]);
    lead.tooLong = (err) => err instanceof Error && err.message === "prompt is too long";
    const { session } = sessionOf(lead);
    expect(await draftAfterCommand(session, "deploys", going())).toEqual({ line: TOO_LONG_TO_DRAFT });
  });

  it("says one grey line for a request that failed", async () => {
    const lead = new Recording([new Error("connection reset")]);
    const { session } = sessionOf(lead);
    expect(await draftAfterCommand(session, "deploys", going())).toEqual({
      line: "The skill could not be drafted (connection reset); nothing was saved.",
      grey: true,
    });
  });

  // Step 23's review: the provider's words are escaped as the draft's are, tabs kept.
  it("escapes the reason a request failed, keeping its tabs", async () => {
    const lead = new Recording([new Error("reset\u001b[31m\tnow")]);
    const { session } = sessionOf(lead);
    expect(await draftAfterCommand(session, "deploys", going())).toEqual({
      line: "The skill could not be drafted (reset\\u001b[31m\tnow); nothing was saved.",
      grey: true,
    });
  });

  // Step 23's review: the pictures go with the request as with the conversation's own (#req): the image in its
  // message, and the session's one store of shrunk copies.
  it("carries the conversation's pictures, with the session's shrunk copies", async () => {
    const shrunk: unknown[] = [];
    const lead = new Recording([reply("Seen."), reply(GOOD)]);
    const complete = lead.complete.bind(lead);
    lead.complete = (req) => (shrunk.push(req.shrunk), complete(req));
    const { session } = sessionOf(lead);
    const image = { type: "image" as const, id: 1, mediaType: "image/png" as const, data: PNG };
    await session.send([{ type: "text", text: "look at " }, image]);
    await draftAfterCommand(session, "", going());
    expect(lead.requests[1]!.messages[0]!.parts.map((p) => [p.type, "id" in p ? p.id : undefined]))
      .toEqual([["text", undefined], ["image", 1]]);
    expect(shrunk).toHaveLength(2);
    expect(shrunk[1]).toBeInstanceOf(Map);
    expect(shrunk[1]).toBe(shrunk[0]);
  });

  it("gives nothing once stopped, and an answer that comes after changes nothing", async () => {
    const lead = new Recording();
    const { session } = sessionOf(lead);
    const stopping = new AbortController();
    const got = draftAfterCommand(session, "deploys", stopping.signal);
    await until(() => lead.held.length === 1);
    stopping.abort();
    expect(lead.held[0]!.stopped()).toBe(true);
    lead.held[0]!.answer(reply(GOOD));
    expect(await got).toBeUndefined();
    expect(session.messages).toEqual([]);
  });

  it("throws the answer away after a change of conversation while it was on its way (Q29 (a))", async () => {
    const lead = new Recording();
    const { session } = sessionOf(lead);
    const got = draftAfterCommand(session, "deploys", going());
    await until(() => lead.held.length === 1);
    const empty: Conversation = { id: "y", messages: [], system: "t", prompts: [], calls: [], nextPicture: 1,
      nextTask: 1 };
    session.load(empty);
    lead.held[0]!.answer(reply(GOOD));
    expect(await got).toBeUndefined();
  });
});

// Release 12a plan, step 14: a draft whose request a limit refuses hands back the refusal, with no "could not be
// drafted" line, after an offer and after /new-skill alike (the window reports it, src/tui/app/queue.ts). The metered
// lead is an OpenAIProvider of kind ollama made after the global fetch is stubbed (the plan's Part D), the one request
// already used.
describe("a draft a limit refuses", () => {
  const refusing = () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("nothing is sent in this test");
    });
    onTestFinished(() => void vi.unstubAllGlobals());
    const budget = new Budget({ limits: { requests: 1 } });
    budget.takeRequest();
    return new OpenAIProvider("ollama", "m", budget);
  };

  it("hands back the refusal after an offer, with no line", async () => {
    const { session, bus } = sessionOf(refusing());
    const got = await draftAfterOffer(session, offerOf(), bus, going());
    expect(got).toBeInstanceOf(BudgetRefusal);
    expect(got).toMatchObject({ reason: "requests", refused: "request" });
  });

  it("hands back the refusal after /new-skill, with no line", async () => {
    const { session } = sessionOf(refusing());
    const got = await draftAfterCommand(session, "deploys", going());
    expect(got).toBeInstanceOf(BudgetRefusal);
    expect(got).toMatchObject({ reason: "requests", refused: "request" });
  });
});

// Release 12a plan, step 25 (A19): a draft's request gets no part of the model's limits of its own, with limits set:
// after an offer its one message is the kept turn's lines alone; after /new-skill the conversation's own part goes as
// it is, and the asking message has none.
describe("a draft and the model's limits", () => {
  const W55 = "Tachikoma's note, not the user's words.";
  const marked = (m: Message) => m.parts.filter((p) => p.type === "text" && p.from === "limits");
  class Recording extends FakeProvider {
    readonly asked: Message[][] = [];
    override async complete(req: CompletionRequest): Promise<Turn> {
      this.asked.push(structuredClone(req.messages));
      return super.complete(req);
    }
  }
  const limited = async (answers: Turn[]) => {
    const lead = new Recording("a", [reply("ok"), ...answers]);
    const ctx = { gate: new PermissionGate("never", async () => false) } as unknown as Omit<ToolContext, "signal">;
    const session = new Session({ lead, tools: [TOOL], system: "the system prompt", ctx, bus: new Bus(), budget: new Budget({ limits: { requests: 9 } }) });
    await session.send("hi");
    expect(lead.asked[0]!.flatMap(marked)).toHaveLength(1); // the conversation holds one
    return { lead, session };
  };

  it("adds none after an offer", async () => {
    const { lead, session } = await limited([reply("a draft")]);
    await draftAfterOffer(session, offerOf(), new Bus(), going());
    expect(lead.asked[1]!.flatMap(marked)).toEqual([]);
    expect(JSON.stringify(lead.asked[1])).not.toContain(W55);
  });

  it("adds none after /new-skill, the conversation's own part where it was", async () => {
    const { lead, session } = await limited([reply("a draft")]);
    await draftAfterCommand(session, "deploys", going());
    expect(lead.asked[1]!.map((m) => marked(m).length)).toEqual([1, 0, 0]);
    expect(JSON.stringify(lead.asked[1]!.at(-1))).not.toContain(W55);
  });
});

describe("the answer", () => {
  const turn = (parts: Turn["parts"], cutOff?: Turn["cutOff"]): Turn => ({ parts, usage, ...(cutOff && { cutOff }) });

  it("is the whole reply's text, its parts joined", () => {
    const parts: Turn["parts"] = [
      { type: "text", text: "---\nname: \"a-b\"\n" },
      { type: "text", text: "description: \"x\"\n---\n" },
    ];
    expect(draftOf(turn(parts)))
      .toEqual({ draft: "---\nname: \"a-b\"\ndescription: \"x\"\n---", checked: { name: "a-b", description: "x" } });
  });

  it("is the approved line for a reply with only a tool call, which is never run", () => {
    expect(draftOf(callTool("c1", "write_file", { path: "a", content: "b" }))).toEqual({ line: TOOL_CALL_DRAFT });
  });

  it("is one grey line for a reply cut off or empty", () => {
    const cut = { kind: "max_tokens" as const, detail: "The response hit the output limit" };
    expect(draftOf(turn([{ type: "text", text: GOOD }], cut))).toEqual(
      { line: "The skill could not be drafted (The response hit the output limit); nothing was saved.", grey: true });
    expect(draftOf(turn([{ type: "text", text: " \n" }])))
      .toEqual({ line: "The skill could not be drafted (the draft came back empty); nothing was saved.", grey: true });
  });
});

describe("the check before any save is offered", () => {
  const problem = (draft: string) => (checked(draft) as { problem?: string }).problem;
  const front = (lines: string) => `---\n${lines}\n---\n\nThe steps.\n`;
  const SAID = "This draft cannot be saved:";
  const E = String.fromCharCode(0xe9); // a letter outside a to z

  it("passes a draft with frontmatter, a name by the saving rules and a description", () => {
    expect(checked(GOOD)).toEqual(GOOD_CHECKED);
    const long = "a".repeat(64);
    expect(checked(front(`name: "${long}"\ndescription: "x"`))).toEqual({ name: long, description: "x" });
    expect(checked(front('name: "a1-2b-c"\ndescription: "x"'))).toEqual({ name: "a1-2b-c", description: "x" });
  });

  it("says what is wrong with frontmatter that is missing, broken or not fields", () => {
    expect(problem("```markdown\n" + GOOD + "```")).toBe(
      `${SAID} it does not start with frontmatter (a --- line, its fields, then another --- line).`);
    expect(problem(front('name: "a"\ndescription: Use when: deploying'))).toMatch(
      /^This draft cannot be saved: its frontmatter is not valid YAML\. The YAML reader said: Nested mappings/);
    expect(problem(front("- a list"))).toBe(`${SAID} its frontmatter is not a set of fields.`);
  });

  it("says what is wrong with a name that is missing, not text, or breaks the saving rules", () => {
    expect(problem(front('description: "x"'))).toBe(`${SAID} its frontmatter has no "name" field.`);
    expect(problem(front('name: 2024\ndescription: "x"'))).toBe(`${SAID} its "name" field is not text.`);
    const bad = (name: string) =>
      `${SAID} its name "${name}" is not 1 to 64 characters of lowercase letters a to z, digits 0 to 9 and ` +
      "hyphens, with no hyphen at the start or end and no two hyphens in a row.";
    for (const name of ["", "a".repeat(65), "Deploy", "-a", "a-", "a--b", "a_b", "a b", `${E}t${E}`]) {
      expect(problem(front(`name: "${name}"\ndescription: "x"`))).toBe(bad(name));
    }
    expect(problem(front('name: "a\\u001bb"\ndescription: "x"'))).toBe(bad("a\\u001bb"));
  });

  it("says what is wrong with a description that is missing, not text or empty", () => {
    expect(problem(front('name: "a"'))).toBe(`${SAID} its frontmatter has no "description" field.`);
    expect(problem(front('name: "a"\ndescription: [x]'))).toBe(`${SAID} its "description" field is not text.`);
    expect(problem(front('name: "a"\ndescription: " "'))).toBe(`${SAID} its "description" field is empty.`);
  });

  // Step 25's review (the user's choice): a restriction of the wrong kind, for which the loader would skip the skill.
  it("says what is wrong with a restriction of the wrong kind, and passes one of the right kind", () => {
    const restricted = (field: string, want: string) =>
      `${SAID} its "${field}" field is not ${want}, and a skill is not loaded without its restrictions.`;
    expect(problem(front('name: "a"\ndescription: "x"\ndisable-model-invocation: "maybe"'))).toBe(
      restricted("disable-model-invocation", "true or false"));
    expect(problem(front('name: "a"\ndescription: "x"\ndisallowed-tools: 3'))).toBe(
      restricted("disallowed-tools", "text or a list of text"));
    expect(checked(front('name: "a"\ndescription: "x"\ndisable-model-invocation: "true"\ndisallowed-tools: [Bash]')))
      .toEqual({ name: "a", description: "x" });
    expect(checked(front('name: "a"\ndescription: "x"\nuser-invocable: "maybe"')))
      .toEqual({ name: "a", description: "x" });
  });
});

// Wait until `check` holds.
async function until(check: () => boolean) {
  for (let i = 0; i < 40 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
}
