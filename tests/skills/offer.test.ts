import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { Budget } from "../../src/core/budget.js";
import { skipped } from "../../src/core/budgetText.js";
import { Bus, type Events } from "../../src/core/bus.js";
import type { CompletionRequest, Turn } from "../../src/core/types.js";
import { OpenAIProvider } from "../../src/providers/openai.js";
import { askOffer, keptOf, OFFER_REQUEST, offerQuestion, offerRequest } from "../../src/skills/offer.js";
import { FakeProvider, reply, usage } from "../helpers.js";

// The offer of a skill (release 10 plan, step 22b): the approved request and its message (step 22a), the one call a
// turn offers about, the reply read as the lesson ask reads one, and the question the window asks.

const ROOT = path.resolve("made-up-project");

// The request as the user approved it word for word (step 22a, drafts/offer-request.md part 1).
const APPROVED = "In a turn of a session, a tool call failed. The message below gives the call and its error, a " +
  "later call doing the same job that worked when there was one, and any stored lesson that was attached to the " +
  "error. A skill is instructions for one kind of task, to be loaded when that kind of task comes up again. If what " +
  "this turn showed is worth a skill, write in one line why: the kind of task, and what its steps would get right. " +
  "Your line is meant for this question to the user: \"This could be a skill: <your line>. Draft it?\", so write it " +
  "to fit there: give only the reason, with no words before it and no full stop or question mark at the end. If it " +
  "is not worth a skill, answer: none.";

// A FakeProvider that keeps each request whole, but what cannot be copied.
class Recording extends FakeProvider {
  readonly requests: Omit<CompletionRequest, "signal" | "shrunk" | "leftOut">[] = [];
  override async complete(req: CompletionRequest): Promise<Turn> {
    const { signal: _signal, shrunk: _shrunk, leftOut: _leftOut, ...kept } = req;
    this.requests.push(structuredClone(kept));
    return super.complete(req);
  }
}

describe("the offer request", () => {
  it("is the approved text", () => {
    expect(OFFER_REQUEST).toBe(APPROVED);
  });

  it("gives one line per label, the call that worked and each lesson only when there are any", () => {
    expect(offerRequest('shell {"command":"git push"}', "exit code: 1", 'shell {"command":"git push -u"}', []))
      .toBe('Failed call: shell {"command":"git push"}\nIts error: exit code: 1\n' +
        'The call that worked: shell {"command":"git push -u"}');
    expect(offerRequest("read_file {}", "ENOENT", undefined, ["lesson one", "lesson two"]))
      .toBe("Failed call: read_file {}\nIts error: ENOENT\nLesson attached to the error: lesson one\n" +
        "Lesson attached to the error: lesson two");
  });

  it("asks the question in the window's form, with no question mark", () => {
    expect(offerQuestion("pushing to a protected branch")).toBe(
      "This could be a skill: pushing to a protected branch. Draft it");
  });
});

describe("the call a turn offers about", () => {
  const failed = (name: string, input: object, lessons?: string[]) =>
    ({ name, input, outcome: "failed" as const, error: `${name} failed`, ...(lessons && { lessons }) });
  const ok = (name: string, input: object) => ({ name, input, outcome: "ok" as const });

  it("is the lesson ask's pair, with the lessons attached to its failed call", () => {
    const calls = [failed("read_file", { path: "a" }, ["L1"]), failed("shell", { command: "git push" }),
      ok("read_file", { path: "b" })];
    expect(keptOf(calls, ROOT, 3)).toEqual({ failed: { name: "read_file", input: { path: "a" } },
      error: "read_file failed", worked: { name: "read_file", input: { path: "b" } }, lessons: ["L1"], turn: 3 });
  });

  it("is, with no pair, the first failed call a lesson was attached to", () => {
    const calls = [failed("shell", { command: "npm test" }), failed("read_file", { path: "a" }, ["L1", "L2"]),
      failed("edit_file", { path: "b" }, ["L3"])];
    expect(keptOf(calls, ROOT)).toEqual({ failed: { name: "read_file", input: { path: "a" } },
      error: "read_file failed", lessons: ["L1", "L2"] });
  });

  // Step 23's review: the error cut at 30,000 characters, as the calls are, so the offer request and the draft's both
  // send it cut.
  it("keeps the error cut at 30,000 characters", () => {
    const long = { ...failed("shell", { command: "npm test" }), error: "e".repeat(30_010) };
    expect(keptOf([long, ok("shell", { command: "npm test -w" })], ROOT)!.error)
      .toBe(`${"e".repeat(30_000)}\n[cut: 10 more characters]`);
  });

  it("is none when no call was fixed and none had a lesson", () => {
    expect(keptOf([failed("shell", { command: "npm test" }), ok("read_file", { path: "a" })], ROOT)).toBeUndefined();
    expect(keptOf([failed("shell", { command: "npm test" }, [])], ROOT)).toBeUndefined();
    expect(keptOf([], ROOT)).toBeUndefined();
  });
});

describe("the request to the lead", () => {
  const asked = async (answer: Turn | Error, signal = new AbortController().signal) => {
    const bus = new Bus();
    const spent: Events["usage"][0][] = [];
    bus.on("usage", (u) => spent.push(u));
    const lead = new Recording("a", [answer]);
    const reason = await askOffer(lead, "Failed call: x\nIts error: y", signal, bus);
    return { reason, lead, spent };
  };

  it("sends the approved text as its system prompt and the message alone, with no tools, its spend marked apart from " +
    "the conversation", async () => {
    const s = await asked(reply("pushing to a protected branch"));
    expect(s.reason).toBe("pushing to a protected branch");
    // Marked optional (release 12a plan, step 14), so a limit's refusal of it never counts as hitting the limit (A10).
    expect(s.lead.requests).toEqual([{ system: APPROVED, tools: [], cache: false, optional: true,
      messages: [{ role: "user", parts: [{ type: "text", text: "Failed call: x\nIts error: y" }] }] }]);
    expect(s.spent).toEqual([{ provider: "fake:a", usage, lesson: true }]);
  });

  it("takes the reply's first line", async () => {
    expect((await asked(reply("  first line  \nmore words"))).reason).toBe("first line");
  });

  it.each([["none"], ["None."], ["NONE"], [""], ["   "]])("gives nothing for the reply %j", async (text) => {
    expect((await asked(reply(text))).reason).toBeUndefined();
  });

  it("gives nothing for a reply cut off, a request that fails, or one stopped", async () => {
    expect((await asked({ ...reply("half a rea"), cutOff: { kind: "max_tokens", detail: "" } })).reason)
      .toBeUndefined();
    expect((await asked(new Error("overloaded"))).reason).toBeUndefined();
    const stop = new AbortController();
    stop.abort();
    const s = await asked(reply("a reason"), stop.signal);
    expect([s.reason, s.lead.requests]).toEqual([undefined, []]);
  });

  // Release 12a plan, step 14 (A10): refused by a limit, the offer says W27 on the note event and gives nothing; its
  // request is optional, so the refusal reports no hit. The metered lead is an OpenAIProvider of kind ollama made after
  // the global fetch is stubbed (the plan's Part D), the one request already used.
  it("says the skipped line and gives nothing when a limit refuses its request, reporting no hit", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("nothing is sent in this test");
    });
    onTestFinished(() => void vi.unstubAllGlobals());
    const budget = new Budget({ limits: { requests: 1 } });
    budget.takeRequest();
    const hits: string[] = [];
    budget.onHit((r) => hits.push(r));
    const bus = new Bus();
    const notes: string[] = [];
    bus.on("note", (line) => notes.push(line));
    const reason = await askOffer(new OpenAIProvider("ollama", "m", budget), "Failed call: x\nIts error: y", new AbortController().signal, bus);
    expect([reason, notes, hits]).toEqual([undefined, ["Skipped the skill offer: the request limit ran out."], []]);
    expect(notes).toEqual([skipped("offer", "requests")]);
  });

  // Release 12a plan, step 25 (A19): the skill offer gets no part of the model's limits, with limits set; its one
  // message is its text alone.
  it("adds none of the model's limits to its request, with limits set", async () => {
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (_url: string | URL, init?: RequestInit) => {
      sent.push(String(init?.body));
      const message = { role: "assistant", refusal: null, content: "pushing to a protected branch" };
      const body = { id: "c1", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, finish_reason: "stop", logprobs: null, message }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    });
    onTestFinished(() => void vi.unstubAllGlobals());
    const lead = new OpenAIProvider("ollama", "m", new Budget({ limits: { requests: 9 } }));
    const text = "Failed call: x\nIts error: y";
    expect(await askOffer(lead, text, new AbortController().signal, new Bus())).toBe("pushing to a protected branch");
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!).messages).toEqual([{ role: "system", content: OFFER_REQUEST }, { role: "user", content: text }]);
    expect(sent[0]).not.toContain("Tachikoma's note, not the user's words.");
  });
});
