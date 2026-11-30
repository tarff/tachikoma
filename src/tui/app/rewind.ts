import type { Fns } from "../App.js";
import type { Choice, Offer } from "../PromptList.js";
import { gray, REWIND_WORDS, SESSION_WORDS } from "./constants.js";
import type { UI } from "./state.js";

// /rewind's flow in the window (release 9 plan, step 17): /rewind, /undo or /checkpoint, or Esc Esc on an empty prompt,
// opens the list of the conversation's prompts (PromptList.tsx). The live rewinding state is set the moment the list
// opens and cleared once, when the flow ends: it holds the queue, and sends a paste nowhere, whatever is drawn
// (phase.ts; rev 3). In this step every choice, "Never mind" among them, only ends the flow, nothing said; steps 18 and
// 19 give the others their work.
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
  // What a picked prompt offers: in this step every choice (steps 18 and 19 work out which, and the "not offered" line).
  const rewindOffer = (_n: number): Offer => ({ choices: REWIND_WORDS.choices });
  // A choice ends the flow; in this step none does anything more (steps 18 and 19).
  const rewindPick = (_n: number, _choice: Choice) => rewindEnd();
  const rewindEnd = () => {
    ui.rewinding.current = false;
    ui.setRewindList(null);
    fns.next();
  };
  return { rewindOpen, rewindOffer, rewindPick, rewindEnd };
};
