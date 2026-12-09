import { BudgetRefusal } from "../core/budget.js";
import { skipped } from "../core/budgetText.js";
import type { Bus } from "../core/bus.js";
import { truncate } from "../core/session.js";
import type { Message, Provider, Turn } from "../core/types.js";
import { lessonIn, pairOf, type Ran } from "../memory/lessons.js";

// The offer of a skill (release 10 plan, step 22b; the design's "Skills from experience"): at a turn's end, when a tool
// call failed and a later call doing the same job worked, or a stored lesson was attached to an error, one request to
// the lead, apart from the conversation, sent as the lesson ask's is (memory/lessons.ts, askLesson). Its reply's first
// line is the reason the window's question gives.

// The request, sent as its system prompt, and its one message, one line per label, a line with nothing to give left
// out, a lesson line for each lesson attached (both approved word for word at step 22a, 2026-12-03).
export const OFFER_REQUEST = "In a turn of a session, a tool call failed. The message below gives the call and its " +
  "error, a later call doing the same job that worked when there was one, and any stored lesson that was attached " +
  "to the error. A skill is instructions for one kind of task, to be loaded when that kind of task comes up again. " +
  "If what this turn showed is worth a skill, write in one line why: the kind of task, and what its steps would get " +
  "right. Your line is meant for this question to the user: \"This could be a skill: <your line>. Draft it?\", so " +
  "write it to fit there: give only the reason, with no words before it and no full stop or question mark at the " +
  "end. If it is not worth a skill, answer: none.";
export const offerRequest = (failed: string, error: string, worked: string | undefined, lessons: readonly string[]) =>
  [
    `Failed call: ${failed}`,
    `Its error: ${error}`,
    ...(worked === undefined ? [] : [`The call that worked: ${worked}`]),
    ...lessons.map((l) => `Lesson attached to the error: ${l}`),
  ].join("\n");

// The question, handed to the window with no "?", as the window adds "? [y/n]" itself (the user's choice at step 22a).
export const offerQuestion = (reason: string) => `This could be a skill: ${reason}. Draft it`;

// A call of the turn as the offer sees it: the lesson ask's, with each lesson attached to its error, as it was attached
// (session.ts, withLessons).
export type Tried = Ran & { lessons?: string[] };

// What a turn keeps for its offer and the draft (step 23): the failed call and the later call that worked, each as it
// ran, the plain error, each lesson attached to the error, and the turn's prompt number, when it had one.
export interface Kept {
  failed: { name: string; input: unknown };
  error: string;
  worked?: { name: string; input: unknown };
  lessons: string[];
  turn?: number;
}

// An offer for the window: the lead's reason, the turn kept, and whether the conversation it was raised in is still the
// session's (Q29 (a)).
export interface Offer {
  reason: string;
  kept: Kept;
  live: () => boolean;
}

// The one call a turn offers about (the user's choice at step 22a): pairOf's pair, else the first failed call a lesson
// was attached to; none when neither.
export function keptOf(calls: Tried[], root: string, turn?: number): Kept | undefined {
  const pair = pairOf(calls, root);
  const failed: Tried | undefined = pair?.failed ?? calls.find((c) => c.outcome === "failed" && c.lessons?.length);
  if (!failed) return undefined;
  const ran = (c: Ran) => ({ name: c.name, input: c.input });
  return {
    failed: ran(failed),
    error: truncate(failed.error ?? ""), // cut at 30,000 characters, as the calls are (step 23's review)
    ...(pair && { worked: ran(pair.worked) }),
    lessons: failed.lessons ?? [],
    ...(turn !== undefined && { turn }),
  };
}

// One request to `lead`, made as askLesson makes its own: the approved request as its system prompt, `text`
// (offerRequest's) its one message, no tools; its spend marked as the lesson ask's, so it adds to the cost and not to
// the conversation's context. Its reply read as a lesson is read: nothing for a reply cut off, a blank one or "none". A
// failed or stopped request gives nothing and says nothing.
export async function askOffer(lead: Provider, text: string, signal: AbortSignal, bus: Bus):
  Promise<string | undefined> {
  if (signal.aborted) return undefined;
  let turn: Turn;
  try {
    const messages: Message[] = [{ role: "user", parts: [{ type: "text", text }] }];
    // Optional, so a limit's refusal of it never counts as hitting the limit (release 12a plan, step 14; A10).
    turn = await lead.complete({ system: OFFER_REQUEST, messages, tools: [], signal, cache: false, optional: true });
  } catch (err) {
    // Refused by a limit: W27 is said, and nothing is given (release 12a plan, step 14).
    if (err instanceof BudgetRefusal) bus.emit("note", skipped("offer", err.reason));
    return undefined;
  }
  for (const d of turn.declined ?? []) bus.emit("usage", { ...d, lesson: true });
  bus.emit("usage", { provider: turn.servedBy ?? lead.id, usage: turn.usage, cost: turn.cost, lesson: true });
  if (signal.aborted) return undefined;
  return lessonIn(turn);
}
