import { unreadReason } from "../../clilib.js";
import { cannot } from "../../core/session.js";
import { CANCELLED, type Side } from "../../core/shorten.js";
import { readTranscript } from "../../core/transcript.js";
import { errorText, marker, type Part } from "../../core/types.js";
import type { Fns } from "../App.js";
import type { Span } from "../editor.js";
import { conversationLines } from "../fold.js";
import type { Choice, Offer } from "../PromptList.js";
import { FOLLOWING, textWidth } from "../view.js";
import { gray, REWIND_WORDS, SESSION_WORDS } from "./constants.js";
import type { UI } from "./state.js";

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
  // What a picked prompt offers: the two code choices are not offered yet (release 9 plan, step 18; step 19 offers
  // them, with the "not offered" line, when the store says code can be restored).
  const rewindOffer = (_n: number): Offer => ({
    choices: REWIND_WORDS.choices.filter((c) => c !== "Restore code and conversation" && c !== "Restore code"),
  });
  // A choice closes the list and does its work (release 9 plan, step 18); "Never mind" does nothing and says nothing.
  // Called without await, so nothing may escape: a refusal, Q14's line once said among them (Session.rewind,
  // summarize), is said in red, as perform says a command's.
  const rewindPick = (n: number, choice: Choice) => {
    ui.setRewindList(null);
    void (async () => {
      try {
        if (choice === "Restore conversation") conversationBack(n);
        else if (choice === "Summarize from here") await summarized(n, "from");
        else if (choice === "Summarize up to here") await summarized(n, "up to");
      } catch (err) {
        fns.say({ text: errorText(err), color: "error", block: true });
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
  // (Q18 (a)).
  const shown = (done: string) => {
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
      fns.say(...lines, line);
      ui.view.current = FOLLOWING;
    } else fns.say({ ...gray(REWIND_WORDS.divider), block: true }, ...lines, line);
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
