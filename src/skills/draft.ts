import { BudgetRefusal } from "../core/budget.js";
import type { Bus } from "../core/bus.js";
import { visible } from "../core/permissions.js";
import { type Session, truncate } from "../core/session.js";
import { errorText, type Message, type Turn } from "../core/types.js";
import { readFrontmatter } from "./frontmatter.js";
import { RESTRICTIONS } from "./load.js";
import { type Kept, type Offer, offerRequest } from "./offer.js";

// The draft of a skill (release 10 plan, step 23; the design's "The draft" and "/new-skill"): one request to the lead
// for a SKILL.md, made two ways. After a yes to an offer, apart from the conversation, as the lesson ask's is
// (memory/lessons.ts, askLesson), from the turn the offer kept; after `/new-skill [words]`, as a summary request is
// (core/shorten.ts, ask), carrying the conversation. With memory on, each draws on the lessons one search finds (Q12
// (a)). Its answer is checked before any save is offered (Q20 (a)); until step 25, a draft is only shown.

// The request, approved word for word at step 22a (drafts/draft-request.md part 1): the opening, one of two middles and
// the rest, each a paragraph of its own; the frontmatter's lines sent as lines.
export const DRAFT_OPENING =
  "Write a skill: instructions for one kind of task, to be loaded when that kind of task comes up again.";
export const AFTER_OFFER = "The message below says what it is for. It gives a tool call that failed in a turn of a " +
  "session, with its error, a later call doing the same job that worked when there was one, any stored lesson that " +
  "was attached to the error, and why the skill was judged worth writing. It may also give stored lessons that " +
  "match; use what fits.";
export const AFTER_NEW_SKILL = "What it is for comes from the conversation so far, when there is one, and from what " +
  "the user asked the skill to cover, when that is given after this text. Stored lessons that match may also be " +
  "given after it; use what fits.";
const DRAFT_REST = "Answer with the skill's SKILL.md file in Claude Code's format and nothing else: no tool call, no " +
  "words before or after it, and no code block around it. The file starts with this frontmatter, each part on a " +
  "line of its own:\n\n---\nname: \"<the skill's name>\"\ndescription: \"<when the skill applies>\"\n---\n\nGive no " +
  "other fields. The name is 1 to 64 characters: lowercase letters a to z, digits 0 to 9 and hyphens, with no " +
  "hyphen at the start or end and no two hyphens in a row. The description is one line saying when the skill " +
  "applies, in double quotes, with no double quote or backslash inside it; use single quotes inside it if you need " +
  "quotes.\n\nAfter the frontmatter come the steps, in Markdown: what to check first, what to do, and how to tell it " +
  "worked. Write them for the next time this kind of task comes up, not only for this case, and name only tools, " +
  "commands and files that you were shown or that you know exist. Leave out any key, password, token or private " +
  "address that you were shown. Do not use !`command` or a ```! block: in a skill, those mark a command to run when " +
  "the skill loads.";
export const draftRequest = (middle: string) => `${DRAFT_OPENING}\n\n${middle}\n\n${DRAFT_REST}`;

// What goes with it (step 22a, part 2), one line per label, a line with nothing to give left out. After an offer: the
// offer request's lines, from the same kept turn, then the lead's reason and each stored lesson found.
const shown = (c: { name: string; input: unknown }) => truncate(`${c.name} ${JSON.stringify(c.input)}`);
const matching = (lessons: readonly string[]) => lessons.map((l) => `Stored lesson that matches: ${l}`);
export const offerDraft = (kept: Kept, reason: string, lessons: readonly string[]) =>
  [
    offerRequest(shown(kept.failed), kept.error, kept.worked && shown(kept.worked), kept.lessons),
    `Why it is worth a skill: ${reason}`,
    ...matching(lessons),
  ].join("\n");
// After `/new-skill`: the words typed, when any, and each stored lesson found.
export const commandDraft = (words: string, lessons: readonly string[]) =>
  [...(words ? [`What the user asked the skill to cover: ${words}`] : []), ...matching(lessons)].join("\n");

// The three lines approved at step 22a: a bare `/new-skill` with no message in the conversation; a request that would
// not fit the lead's window, reworded by the user after Codex's third final review, as /new-skill with words sends
// the conversation too; a reply with only a tool call, which is never run.
export const NOTHING_TO_DRAFT = "Nothing to draft a skill from yet: type /new-skill <what it should cover>, or use " +
  "it after some work in this conversation.";
export const TOO_LONG_TO_DRAFT = "This conversation is too long to draft a skill from. Shorten it first (/compact).";
export const TOOL_CALL_DRAFT = "The model answered with a tool call instead of a skill draft; nothing was run or " +
  "saved. Try /new-skill again.";
// A request that failed, or a reply cut off or empty: grey, as approved; the reason, which can be a provider's words,
// escaped as the draft is, tabs kept (step 23's review).
export const notDrafted = (reason: string) => ({
  line: `The skill could not be drafted (${visible(reason, { tabs: true })}); nothing was saved.`,
  grey: true as const,
});
const EMPTY = "the draft came back empty";

// A name by the rules for saving (Q20 (a); before-build checks, section D, item 14, and the user's answer): 1 to 64
// characters, lowercase a to z, 0 to 9 and hyphens, with no hyphen at either end and no two in a row.
export const savable = (name: string) => name.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);

// What is wrong with a draft that cannot be saved, one line each: the reason after "This draft cannot be saved: ".
const WRONG = {
  noFrontmatter: "it does not start with frontmatter (a --- line, its fields, then another --- line)",
  broken: (said: string) => `its frontmatter is not valid YAML. The YAML reader said: ${visible(said)}`,
  notFields: "its frontmatter is not a set of fields",
  missing: (field: string) => `its frontmatter has no "${field}" field`,
  notText: (field: string) => `its "${field}" field is not text`,
  name: (name: string) =>
    `its name "${visible(name)}" is not 1 to 64 characters of lowercase letters a to z, digits 0 to 9 and hyphens, ` +
    "with no hyphen at the start or end and no two hyphens in a row",
  emptyDescription: 'its "description" field is empty',
  restriction: (field: string, want: string) =>
    `its "${field}" field is not ${want}, and a skill is not loaded without its restrictions`,
};

export type Checked = { name: string; description: string } | { problem: string };

// The check before any save is offered: the draft read with step 5's reader, its frontmatter there and parsed, its
// name text that passes the rules for saving, its description text that is not blank, and no restriction of the wrong
// kind, for which the loader would skip the skill (load.ts, skillFrom; step 25's review, the user's choice); the first
// thing wrong, when one is.
export function checked(draft: string): Checked {
  const f = readFrontmatter(draft);
  const wrong = (why: string) => ({ problem: `This draft cannot be saved: ${why}.` });
  const absent = (field: string) =>
    wrong(f.ignored.some((i) => i.field === field) ? WRONG.notText(field) : WRONG.missing(field));
  if (f.yaml === undefined) return wrong(WRONG.noFrontmatter);
  if (f.broken !== undefined) return wrong(WRONG.broken(f.broken));
  if (f.notFields) return wrong(WRONG.notFields);
  const { name, description } = f.fields;
  if (name === undefined) return absent("name");
  if (!savable(name)) return wrong(WRONG.name(name));
  if (description === undefined) return absent("description");
  if (!description.trim()) return wrong(WRONG.emptyDescription);
  const restriction = f.ignored.find((i) => RESTRICTIONS.includes(i.field));
  if (restriction) return wrong(WRONG.restriction(restriction.field, restriction.want));
  return { name, description };
}

// A draft and its check, or one line saying why there is none.
export type Drafted = { draft: string; checked: Checked } | { line: string; grey?: true };

// The answer (step 22a, part 3): the whole reply's text, its parts joined, is the draft; a reply cut off, or with no
// text, has none, and one with only a tool call says so, the call never run.
export function draftOf(turn: Turn): Drafted {
  if (turn.cutOff) return notDrafted(turn.cutOff.detail);
  const draft = turn.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("").trim();
  if (draft) return { draft, checked: checked(draft) };
  return turn.parts.some((p) => p.type === "tool_call") ? { line: TOOL_CALL_DRAFT } : notDrafted(EMPTY);
}

type Drafting = Pick<Session, "lead" | "skillLessons" | "newSkill" | "live">;

// After a yes to an offer: one request to the lead, as askLesson makes its own: the request its system prompt, the
// kept turn's lines its one message, no tools; its spend marked as the lesson ask's, so it adds to the cost and not to
// the conversation's context. With memory on, one search of the lessons by the lead's reason, a lesson already attached
// to the error left out before the closest is kept (the user's answer at step 23). Undefined when stopped, or when the
// offer's conversation changed meanwhile (Q29 (a)). A request the budget refuses gives the refusal, with no line, for
// the window to report (release 12a plan, step 14).
export async function draftAfterOffer(s: Drafting, o: Offer, bus: Bus, signal: AbortSignal):
  Promise<Drafted | BudgetRefusal | undefined> {
  const found = await s.skillLessons(o.reason, signal, o.kept.lessons);
  if (signal.aborted) return undefined;
  const text = offerDraft(o.kept, o.reason, found);
  const lead = s.lead;
  let turn: Turn;
  try {
    const messages: Message[] = [{ role: "user", parts: [{ type: "text", text }] }];
    turn = await lead.complete({ system: draftRequest(AFTER_OFFER), messages, tools: [], signal, cache: false });
  } catch (err) {
    if (err instanceof BudgetRefusal) return err; // first (release 12a plan, step 14)
    return signal.aborted ? undefined : notDrafted(errorText(err));
  }
  for (const d of turn.declined ?? []) bus.emit("usage", { ...d, lesson: true });
  bus.emit("usage", { provider: turn.servedBy ?? lead.id, usage: turn.usage, cost: turn.cost, lesson: true });
  return signal.aborted || !o.live() ? undefined : draftOf(turn);
}

// After `/new-skill [words]`: the request, a blank line and the words, as the user's, after the conversation
// (Session.newSkill). With memory on and words typed, one search of the lessons by the words; none for a bare
// `/new-skill`. Undefined when stopped, or when the conversation changed meanwhile (Q29 (a)). The budget's refusal, as
// Session.newSkill gives it, with no line (release 12a plan, step 14).
export async function draftAfterCommand(s: Drafting, words: string, signal: AbortSignal):
  Promise<Drafted | BudgetRefusal | undefined> {
  const live = s.live();
  const found = words ? await s.skillLessons(words, signal) : [];
  const more = commandDraft(words, found);
  const text = more ? `${draftRequest(AFTER_NEW_SKILL)}\n\n${more}` : draftRequest(AFTER_NEW_SKILL);
  let turn: Awaited<ReturnType<Drafting["newSkill"]>>;
  try {
    turn = await s.newSkill(text, signal);
  } catch (err) {
    if (err instanceof BudgetRefusal) return err; // first (release 12a plan, step 14)
    return signal.aborted ? undefined : notDrafted(errorText(err));
  }
  if (turn instanceof BudgetRefusal) return turn;
  if (turn === undefined || signal.aborted || !live()) return undefined;
  return turn === "too long" ? { line: TOO_LONG_TO_DRAFT } : draftOf(turn);
}
