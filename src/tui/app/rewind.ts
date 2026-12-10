import { realpathSync } from "node:fs";
import path from "node:path";
import { unreadReason } from "../../clilib.js";
import { BudgetRefusal } from "../../core/budget.js";
import type { Refusal } from "../../core/checkpoints.js";
import type { Outcome, Restored } from "../../core/restore.js";
import { type Both, cannot } from "../../core/session.js";
import { CANCELLED, type Side } from "../../core/shorten.js";
import { readTranscript } from "../../core/transcript.js";
import { errorText, marker, type Part } from "../../core/types.js";
import type { Fns } from "../App.js";
import { asBlock, fileShown, type Line } from "../describe.js";
import type { Span } from "../editor.js";
import { conversationLines } from "../fold.js";
import type { Choice, Offer } from "../PromptList.js";
import { FOLLOWING, textWidth } from "../view.js";
import { gray, REWIND_WORDS, SESSION_WORDS } from "./constants.js";
import type { UI } from "./state.js";

type Names = [string, ...string[]]; // at least one, as rewindWords.ts's lists take

// /rewind's flow in the window (release 9 plan, step 17): /rewind, /undo or /checkpoint, or Esc Esc on an empty prompt,
// opens the list of the conversation's prompts (PromptList.tsx). The live rewinding state is set the moment the list
// opens and cleared once, when the flow ends: it holds the queue, and sends a paste nowhere, whatever is drawn
// (phase.ts; rev 3). A choice's flow ends once its work and its lines are done (step 18), so a prompt typed meanwhile
// waits in the queue and goes after them.
export const rewind = (ui: UI, fns: Fns) => {
  // Refused, as /branch is (queue.ts): while a subagent or background command runs or waits, the "waits until" line
  // (Q4 (a)); with no prompt, the nothing-to-rewind line; in a session not saved, or whose saving stopped, the unsaved
  // line (assumption 7). A conversation file that cannot be read says why in red, as /resume's pick says it. True when
  // the list opened, holding the queue until the flow ends, as /resume's does.
  const rewindOpen = (command: string): boolean | void => {
    const refused = fns.stillRunning(command);
    if (refused) return fns.say(refused);
    if (!ui.session.prompts.length) return fns.say(gray(REWIND_WORDS.nothing));
    const t = ui.session.transcript;
    if (!t || t.failed !== null) return fns.say({ text: SESSION_WORDS.unsaved(command), color: "error" });
    const listed = ui.session.rewindList();
    if ("problem" in listed) return fns.say({ text: listed.problem, color: "error" });
    if (!listed.prompts.length) return fns.say(gray(REWIND_WORDS.nothing));
    ui.rewinding.current = true;
    ui.setRewindList({ prompts: listed.prompts });
    return true;
  };
  // What a picked prompt offers, worked out as it is picked, on the conversation file read afresh (release 9 plan, step
  // 19; rev 3): the two code choices when the store says code can be restored to it here and the lead changed a file
  // from it on. The store's refusal comes first, its line said above the other choices whether or not the prompt
  // changed a file; one allowed that changed none gets neither (Q-D (a): the user's choice). A file that cannot be read
  // gives the reader's sentence in that line's place (Q-B (b)). Kept for the frame's rows (Q-H (b)).
  const rewindOffer = (n: number): Offer => {
    const listed = ui.session.rewindList();
    const others = REWIND_WORDS.choices.filter((c) => c !== "Restore code and conversation" && c !== "Restore code");
    let offer: Offer = { choices: others };
    if ("problem" in listed) offer = { choices: others, note: listed.problem };
    else if (listed.kept) {
      const refused = listed.kept.refused(n);
      if (refused) offer = { choices: others, note: refusalLine(refused, listed.place ?? "") };
      else if (listed.kept.count(n) > 0) offer = { choices: REWIND_WORDS.choices };
    }
    ui.setRewindList((l) => l && { ...l, offer });
    return offer;
  };
  // Why code cannot be restored to a prompt, in the user's words: release 9 plan, section 3's three lines, the places
  // named as the README names the sandbox's modes, `place` this window's (Q-A (a)); a missing copy's by
  // build-step-12.md round 4's table, a blank reason as none (steps 11 and 12's reviews).
  const refusalLine = (r: Refusal, place: string): string => {
    if (r.why === "old") return REWIND_WORDS.tooOld;
    if (r.why === "gaps") return REWIND_WORDS.gaps;
    if (r.why === "place") return REWIND_WORDS.otherPlace(REWIND_WORDS.placesTaken(r.places as [string, ...string[]]), REWIND_WORDS.placeHere(place));
    if (r.cause === "damaged") return REWIND_WORDS.recordDamaged;
    if (r.branch) return REWIND_WORDS.branchCopies;
    if (r.cause === "unsaved") return r.reason ? REWIND_WORDS.notSaved(r.reason) : REWIND_WORDS.notSavedNoReason;
    return r.reason ? REWIND_WORDS.listNotWritten(r.reason) : REWIND_WORDS.listNotWrittenNoReason;
  };
  // A choice closes the list and does its work (release 9 plan, step 18); "Never mind" does nothing and says nothing.
  // Called without await, so nothing may escape: a refusal, Q14's line once said among them (Session.rewind,
  // summarize), is said in red, as perform says a command's.
  const rewindPick = (n: number, choice: Choice) => {
    ui.setRewindList(null);
    void (async () => {
      try {
        if (choice === "Restore conversation") conversationBack(n);
        else if (choice === "Restore code") await codeBack(n, false);
        else if (choice === "Restore code and conversation") await codeBack(n, true);
        else if (choice === "Summarize from here") await summarized(n, "from");
        else if (choice === "Summarize up to here") await summarized(n, "up to");
      } catch (err) {
        // A summary request the budget refused, taken as /compact's is: no line of its own, reported to the controller
        // as the user's (A9), the conversation as it was (release 12a step 14's review fix; answers.md item 33).
        if (err instanceof BudgetRefusal) ui.session.budget?.userRefused(err);
        else fns.say({ text: errorText(err), color: "error", block: true });
      } finally {
        rewindEnd();
      }
    })();
  };
  const rewindEnd = () => {
    ui.rewinding.current = false;
    ui.setRewindList(null);
    fns.next();
  };

  // Restore conversation (step 5's rewind): "unsaved" leaves the session's saving line, and "unreadable" Q14's, said on
  // the bus, as all there is to say.
  const conversationBack = (n: number) => {
    const typed = typedOf(n); // read before the rewind, which takes the prompt off the list
    if (ui.session.rewind(n) !== "done") return;
    shown(REWIND_WORDS.rewoundConversation(n));
    if (typed) back(typed);
  };
  // Restore code, and Restore code and conversation (release 9 plan, step 19; steps 13 to 15), run as Summarize is
  // (between): the working line, what is typed waiting in the queue, and Esc or Ctrl-C stopping it. In copy mode its
  // line goes first, before any file is touched (step 14's answer B). The question is the window's own plain yes/no
  // question, its files named as the conversation names them (Q-G (a)), the window adding "? [y/n]". A no says
  // nothing; a stop before any file is touched, as while waiting for an earlier clean-up, says so (Q-C (b)). Problems
  // are said in red, the rest grey (Q-F (a)).
  const codeBack = async (n: number, both: boolean) => {
    const typed = both ? typedOf(n) : undefined;
    if (ui.copy) fns.say({ ...gray(REWIND_WORDS.copyMode), block: true });
    const ask = (names: [string, ...string[]]) =>
      ui.asking.current?.(REWIND_WORDS.changedSince(names.map(named) as Names), undefined, undefined, true) ?? Promise.resolve(false);
    const { got, signal } = await fns.between<Both | Outcome | { kind: "unread"; problem: string }>((signal) =>
      both ? ui.session.restoreBoth(n, ask, signal) : ui.session.restoreCode(n, ask, signal),
    );
    const red = (text: string) => fns.say({ text, color: "error", block: true });
    if (got.kind === "declined") return signal.aborted ? fns.say({ ...gray(REWIND_WORDS.stoppedWaiting), block: true }) : undefined;
    if (got.kind === "unread") return red(REWIND_WORDS.unread(unreadReason(got.problem)));
    if (got.kind === "refused") {
      // The store changed since the pick. Another place's line names this window's, read again with the file; when the
      // file cannot be read then, the Q-B line is said instead (step 19's review, the user's choice).
      const now = ui.session.rewindList();
      if ("problem" in now && got.refusal.why === "place") return red(REWIND_WORDS.unread(unreadReason(now.problem)));
      return red(refusalLine(got.refusal, "problem" in now ? "" : (now.place ?? "")));
    }
    if (got.kind === "boxStopped") return red(REWIND_WORDS.boxStopped);
    if (got.kind === "unsaved") return red(REWIND_WORDS.restoringUnsaved);
    // Files put back are files Tachikoma changed: the session is told (release 11 plan, step 15; Q10 (ii)).
    if (got.put > 0) ui.session.filesMayHaveChanged();
    const files = filesSaid(n, got);
    // Q-E (the user's choices): no count when no file was put back; the combined choice's conversation rewound then
    // says choice 2's line; not saved, its line only when a file was put back; not read back (Q14, said by the
    // session), Restore code's count.
    if (!("conversation" in got) || got.conversation === "unreadable") {
      return say([...(got.put > 0 ? [gray(REWIND_WORDS.putBack(got.put, n))] : []), ...files]);
    }
    if (got.conversation === "unsaved") return say([...(got.put > 0 ? [{ text: REWIND_WORDS.rewoundUnsaved, color: "error" as const }] : []), ...files]);
    shown(got.put > 0 ? REWIND_WORDS.rewoundBoth(got.put, n) : REWIND_WORDS.rewoundConversation(n), files);
    if (typed) back(typed);
  };
  // Lines said together, the first marking the block.
  const say = (lines: Line[]) => {
    if (lines.length) fns.say(...asBlock(lines));
  };
  // After a restore (Q-E 5, Q-F (a)): the safety folder, when a file was put back or may have been; then, in red, each
  // file not put back with its reason, a link named by its place (step 9's review), each whose copy could not be kept,
  // each that may or may not have been put back, and last those a stop left untouched.
  const filesSaid = (n: number, r: Restored): Line[] => {
    const error = (text: string): Line => ({ text, color: "error" });
    return [
      ...(r.put > 0 || r.unknown?.length ? [gray(REWIND_WORDS.safetyCopies(r.folder))] : []),
      ...r.notPut.map((f) => error(REWIND_WORDS.notPutBack(named(f.at ?? f.path), f.reason))),
      ...r.cannot.map((f) => error(REWIND_WORDS.noFirstCopy(named(f), n))),
      ...(r.unknown ?? []).map((f) => error(REWIND_WORDS.maybePutBack(named(f.path), f.error))),
      ...(r.stopped?.length ? [error(REWIND_WORDS.stoppedBefore(r.stopped.map(named) as Names))] : []),
    ];
  };
  // A file as the conversation names it (Q-G (a); describe.ts, fileShown): relative to the project when inside it, else
  // in full. The store keys each file by its real place, so a project reached by another spelling (a short name, a
  // link) is also tried by its real one.
  const named = (file: string): string => {
    const root = ui.workspace.root;
    const shown = fileShown(root, file);
    if (!path.isAbsolute(shown)) return shown;
    try {
      return fileShown(realpathSync.native(root), file);
    } catch {
      return shown;
    }
  };

  // Summarize from here, Summarize up to here (step 7's method), run as /compact is (queue.ts, between): the working
  // line, what is typed waiting in the queue, and Esc or Ctrl-C stopping the request, which changes nothing. Ctrl+O
  // shows the new summary, set after the clearing (Q6 (b)).
  const summarized = async (n: number, side: Side) => {
    const typed = side === "from" ? typedOf(n) : undefined;
    const { got } = await fns.between((signal) => ui.session.summarize(n, side, signal));
    if (got === "unsaved" || got === "unreadable") return;
    if ("problem" in got) return problemSaid(n, got);
    shown(side === "from" ? REWIND_WORDS.summarizedFrom(n) : REWIND_WORDS.summarizedUpTo(n));
    ui.summary.current = got.summary;
    if (typed) back(typed);
  };
  // Why a Summarize choice changed nothing, in red (step 18): step 1's words when the summary does not fit, with
  // /compact's sentence when the split went through an earlier summary, and the nothing-before line; any other reason
  // in /compact's line as /compact says it (queue.ts, compact), a file that cannot be read with the reader's short
  // reason only (release 9 plan, step 7's review: the user's choices). A stop's line is said here, as /compact's is;
  // any other failure goes on the bus as the session sends /compact's (Session, #say), so the error log has it and the
  // status line counts it, its line drawn as onError draws one (App.tsx; step 18's question A: the user's choice (b)).
  const problemSaid = (n: number, { problem, through }: { problem: string; through: boolean }) => {
    const red = (text: string) => fns.say({ text, color: "error", block: true });
    if (problem === REWIND_WORDS.tooBig) return red(through ? REWIND_WORDS.tooBigSplit : REWIND_WORDS.tooBig);
    if (problem === REWIND_WORDS.nothingBefore(n)) return red(problem);
    if (problem === CANCELLED) return red(`✗ ${cannot(CANCELLED)}`);
    const lead = ui.session.lead.id;
    ui.bus.emit("error", { kind: "shortening", attempted: `request to ${lead}`, message: cannot(unreadReason(problem)), lead });
  };

  // The screen after a choice (Q6 (b)): the shown calls, the to-do list, the answered marks, the gauge's context (0
  // until the next request) and Ctrl+O's summary cleared, as a switch clears them (queue.ts, switchTo); then the
  // conversation as it now stands and the one completion line, `done`, with no shortening notice. In full screen what
  // is shown is replaced, the view following the bottom; in classic the divider goes first, below what is printed
  // (Q18 (a)). `after`: lines said under the completion line (step 19).
  const shown = (done: string, after: Line[] = []) => {
    ui.calls.current = [];
    ui.todos.current = { items: [], hidden: false };
    ui.answered.current.clear();
    ui.stats.context = 0;
    ui.summary.current = null;
    const lines = conversationLines(ui.session.messages, ui.run.options, textWidth(ui.frame.current.columns, ui.fullNow.current));
    const line = { ...gray(done), block: true as const };
    if (ui.fullNow.current) {
      ui.kept.replace(0, ui.kept.lines.length, []);
      ui.setLines([]);
      ui.lastSaid.current = null;
      fns.unselect(); // a selection's places were in the lines replaced
      fns.say(...lines, line, ...after);
      ui.view.current = FOLLOWING;
    } else fns.say({ ...gray(REWIND_WORDS.divider), block: true }, ...lines, line, ...after);
    ui.rerender((r) => r + 1);
  };

  // The picked prompt's typed parts, its text and own pictures as the file holds them (step 4's rule, Read.typedOf),
  // none of a server's or a hook's; none when the file cannot be read.
  const typedOf = (n: number): Part[] | undefined => {
    const t = ui.session.transcript;
    const read = t && readTranscript(t.file, t.pictures);
    return read && !("problem" in read) ? read.typedOf(n) : undefined;
  };
  // Those parts back in the prompt box after Restore conversation and Summarize from here, saying nothing (step 18):
  // each picture put into the window's picture store under a new number with its data, its marker in the text carrying
  // that number, so it is sent again as a picture (pictures.ts, messageParts).
  const back = (parts: Part[]) => {
    let text = "";
    const spans: Span[] = [];
    for (const p of parts) {
      if (p.type === "text") text += p.text;
      else if (p.type === "image") {
        const id = ui.pictures.next();
        ui.pictures.set(id, { mediaType: p.mediaType, data: p.data });
        spans.push({ id, from: text.length, to: text.length + marker(id).length });
        text += marker(id);
      }
    }
    fns.putBack([{ text, spans }], false);
  };
  return { rewindOpen, rewindOffer, rewindPick, rewindEnd };
};
