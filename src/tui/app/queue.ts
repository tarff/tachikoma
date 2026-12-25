import { lstat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Prompt } from "@modelcontextprotocol/client";
import { withLock } from "../../auth/lock.js";
import { leadGone, type Opened, tidyOpened } from "../../clilib.js";
import { BudgetRefusal, type KeyBreak } from "../../core/budget.js";
import {
  BUDGET_NAMES, BUDGET_USAGE, budgetLines, costCapMissing, costNeedsTime, costNotChanged, costNotSet, limitRemoved, limitSet,
  notLead, notRemoved, parseCost, parseRequests, parseTime, requestsNeedTime, timeStays,
} from "../../core/budgetText.js";
import type { ErrorEvent } from "../../core/bus.js";
import { summarize } from "../../core/errorlog.js";
import { exportText } from "../../core/exportText.js";
import { outsideLoop } from "../../core/loopContext.js";
import { costLeftAlone, lastLimit, localNotLead, NOT_RUNNING } from "../../core/loopText.js";
import { type Protection, visible } from "../../core/permissions.js";
import { cannot, type Ended, type Expanding, truncate } from "../../core/session.js";
import { listSessions } from "../../core/sessions.js";
import { CANCELLED } from "../../core/shorten.js";
import type { CommandTask, Task } from "../../core/tasks.js";
import { errorText, type Part, type Picture, type Provider } from "../../core/types.js";
import { droppedNote } from "../../exec/log.js";
import { type Combined, hookName } from "../../hooks/answer.js";
import { limitOf } from "../../hooks/hooks.js";
import { KEYBINDINGS } from "../../keybindings.js";
import { NotReached, type Server } from "../../mcp/server.js";
import { until } from "../../mcp/tools.js";
import { type MemoryState, NO_UV } from "../../memory/memory.js";
import { LESSONS } from "../../memory/paths.js";
import { LONGEST_ENTRY } from "../../memory/saver.js";
import { local } from "../../providers/pricing.js";
import { canonicalName, switchFields, type SwitchSource } from "../../providers/switching.js";
import { appliedSomething, dropIfNothing } from "../../sandbox/copies.js";
import { copyLock } from "../../sandbox/snapshot.js";
import { isInstalled } from "../../search/install.js";
import { leftovers, removeLeftovers } from "../../search/leftovers.js";
import { searchPaths } from "../../search/paths.js";
import { published } from "../../search/published.js";
import type { SearchState } from "../../search/search.js";
import { SEARCH_WORDS } from "../../search/words.js";
import { SETTINGS, shownFile } from "../../settings.js";
import { draftAfterCommand, draftAfterOffer, type Drafted, NOTHING_TO_DRAFT } from "../../skills/draft.js";
import { type Offer, offerQuestion } from "../../skills/offer.js";
import { firstLine } from "../../tools/commands.js";
import { failed, HELD, late, LESSON_TOO_LONG, lessonLabel, NOT_READY, OFF, refused } from "../../tools/memory.js";
import { workerName } from "../../workers/claudeText.js";
import { readWorker } from "../../workers/names.js";
import type { Fns, WindowMemory } from "../App.js";
import { typeOf, unquoted } from "../clipboard.js";
import { asBlock, callLines, type Line, stepLines } from "../describe.js";
import { conversationLines } from "../fold.js";
import { loopArgs } from "../loopArgs.js";
import { markdownLines } from "../markdown.js";
import { offers } from "../menus.js";
import type { Now } from "../phase.js";
import { type Draft, joined, trimmed } from "../pictures.js";
import { type Action, stateText } from "../McpList.js";
import type { ReviewEnd } from "../Review.js";
import { kept } from "../reviewWords.js";
import { taskRow } from "../TaskPanel.js";
import type { Palette } from "../theme.js";
import { FOLLOWING, textWidth } from "../view.js";
import {
  characters, COMMANDS, EXPORT_WORDS, FROM, gray, isCommand, listed, MEMORY_WORDS, names, NOT_GONE, reviewUnopened,
  SESSION_WORDS, SHORTEN_WORDS,
} from "./constants.js";
import { turnSent } from "./foreground.js";
import type { GoesNext, TurnSent } from "./loop.js";
import type { UI } from "./state.js";

// How long the window waits after the lead's turn ends before Notification's idle_prompt: the design's figure, Claude
// Code's, not measured for Tachikoma (release 8e plan, step 18).
const IDLE_MS = 60_000;

// Everyone taking part now, by their `provider:model` ids (release 12a plan, A18): the lead, its fallback, the worker,
// the launch's judge, and each running or waiting subagent's model and fallback.
export const takingPart = (ui: UI) =>
  [ui.session.lead.id, ui.session.fallback?.id, ui.tasks.worker.id, ui.budget?.judge, ...ui.tasks.takingPart()]
    .flatMap((id) => (id === undefined ? [] : [id]));
// The dollar-limit check before `id` takes part (release 12a plan, step 21): the first model with no price among it and
// everyone taking part now, when a dollar limit would stand alone; undefined otherwise, and with no budget. `id` comes
// first, so a refusal names it. One the change replaces is still counted, which refuses nothing: it passed this check
// when it began to take part, and no limit can be removed past it since (budgetCommand).
export const unpricedWith = (ui: UI, id: string) => ui.budget?.controller.unpriced([id, ...takingPart(ui)]);
// Whether `id` may not take part while a loop runs (release 13a plan, part 2c, its D15): it runs on this computer and costs
// nothing, and the loop would have no limit left without the cost limit, which so is its only one and would never run out.
export const freeUnderCostAlone = (ui: UI, id: string) => local(id) && ui.loops.current?.leavesNoLimit("cost", undefined) === "none";
// W110 (release 12c plan, step 10): the line of a /budget change that would break a running key task's rules, naming
// the task and its worker as W91 shows it. The budget holds key tasks only; the model, if any, is read from the task's
// `model` (step 9).
const keyTaskBroken = (ui: UI, b: KeyBreak) => {
  const t = ui.tasks.get(b.id);
  const worker = workerName("key", readWorker(t?.kind === "subagent" ? t.model : "")?.model);
  if (b.rule === "lower") return costNotChanged(b.id, worker, b.aside, b.least, b.spent, b.allAside);
  if (b.rule === "uncapped") return costCapMissing(b.id, worker);
  if (b.rule === "costTime") return costNeedsTime(b.id, worker);
  return b.rule === "time" ? timeStays(b.id, worker) : requestsNeedTime(b.id, worker);
};

// How a turn, or a command, sent through the window went, for a loop (release 13a plan, part 2c, piece 3a): exactly one of
// these. `list`: it opened a list, and the queue must hold until that closes. `ended`: it was sent and has ended, `ended`
// how, as the session says it, if a hook, a limit or the like ended it, and `stopped` whether its own stop was used, as Esc
// uses it, which a limit's never is; for a command, that it is done. `threw`: something threw, so it did not complete, its
// error said already.
export type Sent =
  | { is: "list" }
  | { is: "ended"; ended: Ended | void; stopped: boolean }
  | { is: "threw"; error: unknown };

// What the window hands a loop (App.tsx, bindLoop). The first two run in the loop's context the caller is in, or in none,
// and start nothing after them: the caller says what goes next, and sends one at a time, as nothing here checks that none
// runs. The rest is the foreground's owner (foreground.ts).
export interface LoopWindow {
  sendParts: (parts: Part[]) => Promise<Sent>; // a turn from parts already made (sendParts, below)
  perform: (d: Draft, answers?: boolean) => Promise<Sent>; // what is typed, as the queue sends it (perform, below)
  // Holds the foreground while `work` goes on: what is typed waits for the holder, and the window starts nothing by itself.
  // Given back however the work ends, or when it refuses to start (undefined), and then the ordinary queue goes on.
  hold: <T>(work: () => Promise<T> | undefined) => Promise<T | undefined>;
  next: () => GoesNext; // what goes next, for the holder: a look (goesNext, below)
  // Has `wake` called whenever what goes next, a task or the conversation's changing may have changed, held or not, until
  // the function it gives is called. Not at the end of a queued /clear or /branch the holder itself sent: the holder looks
  // again by itself.
  listen: (wake: () => void) => () => void;
  changing: () => boolean; // whether the conversation is being changed, as by /clear, so that no round may start
  atWork: (on: boolean) => void; // the holder's own check or wait, which the keys take for work, as a turn's
}

export const queue = (ui: UI, fns: Fns) => {
  // Called without await, so nothing may escape: an unhandled rejection ends the program. The queue
  // goes on after a turn, however it ended, and after `/model` once the list is closed. `answers`: a
  // turn with nothing typed, to read the background answers waiting. Outside any loop's context, as next is (below).
  const submit = (raw: Draft, answers = false) =>
    outsideLoop(async () => {
      if ((await fns.perform(raw, answers)).is !== "list") fns.next();
    });
  // Notification's idle_prompt (release 8e plan, step 18; Q18), from the end of a turn handed to the lead (perform),
  // however it ended: 60 s on, unless a key (state.ts, keyed), a new turn (perform) or the window's closing (leave,
  // App.tsx) ended the wait first, and unless a background subagent is running or waiting then; a background command
  // holds nothing back. Once for the wait, the lead's hooks running it, not waited for, as a run outside a turn.
  // While a loop holds the foreground the window waits for no input, whatever turn has ended: its end starts the wait (hold).
  const idle = () => {
    clearTimeout(ui.idleWait.current);
    const hooks = ui.hooks;
    if (!hooks || ui.leaving.current || ui.foreground.held) return; // none once the window is closing (leave, below)
    ui.idleWait.current = setTimeout(() => {
      if (ui.tasks.all.some((t) => t.kind === "subagent" && (t.state === "running" || t.state === "waiting"))) return;
      const fields = { message: "Tachikoma is waiting for your input", title: "Tachikoma", notification_type: "idle_prompt" };
      void hooks.fireAndLeave("Notification", fields, { match: "idle_prompt", outside: true });
    }, IDLE_MS);
  };

  // Background answers waiting go first, in a turn of their own (release 4 design, "Background
  // subagents"). Then the queue's entries, taken from the front: a command alone, as if typed then;
  // prompts next to each other as one message, separated by blank lines. Not while something runs (a
  // command that finished after a turn started, both typed in one read of the terminal, leaves the
  // queue to that turn), nor while a question or the model list is open. While the detail view is printed out, a
  // subagent's record waits for it to come back, and what is queued after it, as it would take the printed view's place
  // unseen; the model list waits in perform, below (the user's choices, release 5). So does /screen, which would change
  // the screen under the printed view, and could not suspend Ink, suspended already. Messages and other commands go on.
  // Nothing starts once Ink has ended, a turn going on paying with no screen to show it. While the terminal is handed
  // over (owner.ts, busy), to an editor too, /screen, /settings and /keybindings wait, as each would hand it over
  // again; messages and other commands go on (release 6 plan, Task 12).
  // A lead or screen the settings file set waits here as `/lead` and `/screen` would in the queue, the screen also
  // while the terminal is handed over (release 6 design, "When a live change applies"). A lead its PreModelSwitch hooks
  // decide first is taken, and sends nothing until they have: this runs again then (release 8e plan, step 13).
  // Whatever it starts is started outside any loop's context: a task's change, a budget's or an offer calls it on the
  // stack of whoever caused it, which may be a loop's own work, and what the window starts by itself is never the loop's
  // (release 13a plan, part 2c, its D17).
  // While a loop holds the foreground nothing is started here: it is woken, and asks what goes next itself (goesNext).
  const next = () =>
    outsideLoop(() => {
      ui.foreground.wake();
      if (!ui.foreground.held) dispatch();
    });
  const dispatch = () => {
    const h = ui.happening();
    if (h.phase.kind === "ended" || h.phase.kind === "review" || h.working || h.waiting) return;
    if (offerNow()) return; // an offer of a skill first, as it waited for the turn that raised it, or the next, to end
    const w = ui.waiting.current;
    const lead = w.lead;
    w.lead = undefined;
    if (lead !== undefined && fns.fileLead(lead)) return;
    if (w.screen && !ui.owner.busy) {
      const to = w.screen;
      w.screen = undefined;
      if (to === "full" && !ui.fullNow.current && !ui.fullPossible) fns.note(gray("Full screen needs a terminal (the output is not one, or CI is set)"));
      else if ((to === "full") === ui.fullNow.current) fns.note(gray(`screen is now ${to}${FROM}`));
      else {
        // As perform runs /screen: what goes wrong is said, and the queue goes on after.
        void fns.switchScreen(true)
          .catch((err) => fns.say({ text: errorText(err), color: "error" }))
          .then(fns.next);
        return;
      }
    }
    const waits = front(h);
    if (typeof waits === "object") void fns.submit(waits.take(), !waits.users);
  };
  // What goes first of what waits, for the ordinary queue and for a loop alike: the background answers, or the queue's
  // front, `users`, taken out of it by `take` as it is then; "held" while a command first in it must wait.
  const front = (h: Now): { users: boolean; take: () => Draft } | "held" | undefined => {
    // Not while a new turn would be refused (release 12a plan, step 20): the answers wait, nothing said, and the queue
    // goes on, so a /budget queued can lift the limit; the pass after it delivers them in one turn.
    if (ui.tasks.wakes() && ui.budget?.controller.turnRefusal() === undefined) return { users: false, take: () => ({ text: "", spans: [] }) };
    const q = ui.queue.current;
    const commandAt = () => ui.queue.current.findIndex((d) => isCommand(d.text, (first) => typable(first) !== undefined));
    const command = commandAt();
    if (!h.queued) return undefined;
    // /resume's list too, which would open under the printed view (release 8a plan, Task 7), /mcp's (release 8c plan,
    // Task 10), and /rewind's under any of its names (release 9 plan, step 17's review, the user's choice).
    if (h.phase.kind === "printed" && command === 0 && (fns.recordToOpen(q[0]!.text) || /^\/(screen|resume|mcp|rewind|undo|checkpoint)$/i.test(q[0]!.text))) return "held";
    if (ui.owner.busy && command === 0 && /^\/(screen|settings|keybindings)$/i.test(q[0]!.text)) return "held";
    const take = () => {
      ui.view.current = FOLLOWING; // sending a prompt goes to the bottom (release 5 design, "Scrolling")
      const at = commandAt();
      return joined(ui.queue.current.splice(0, at === 0 ? 1 : at === -1 ? ui.queue.current.length : at), "\n\n");
    };
    return { users: true, take };
  };
  // What goes next, asked by the loop that holds the foreground (release 13a plan, part 2c, its D18): a look, which changes
  // nothing and wakes nobody. The loop's own work does not hold it, but anything else at work does, as a model pick's
  // shortening. An offer of a skill, and a lead or a screen the settings file set, wait for dispatch, after the loop, and
  // hold nothing: nobody would end that wait. `send` runs outside the loop's context, whoever calls it, and its `stop` is
  // the stop of whatever then runs, a command's own among them.
  const goesNext = (): GoesNext => {
    if (ui.foreground.closing) return "closing";
    const h = ui.happening();
    if (h.phase.kind === "review" || h.waiting || ui.working.current) return "held";
    const waits = front(h);
    if (typeof waits !== "object") return waits ?? "nothing";
    return { users: waits.users, send: (stop) => stoppable(stop, () => outsideLoop(() => fns.perform(waits.take(), !waits.users))) };
  };
  // Sends something for the loop, whose `stop` is the stop of whatever then runs, until it has ended.
  const stoppable = async (stop: AbortSignal, send: () => Promise<Sent>): Promise<TurnSent> => {
    const cut = () => ui.abort.current?.abort();
    stop.addEventListener("abort", cut);
    try {
      return turnSent(await send());
    } finally {
      stop.removeEventListener("abort", cut);
    }
  };
  // A turn of the loop's own (loop.ts, send), in its context, which the caller is in: its first prompt as typed, or a later
  // round's note.
  const sendRound = (what: string | Part[], stop: AbortSignal): Promise<TurnSent> => {
    const line = ui.loopLine.current;
    ui.loopLine.current = null;
    return stoppable(stop, () => (typeof what === "string" ? fns.perform({ text: what, spans: [] }, false, line) : fns.sendParts(what)));
  };
  // The working line while the loop itself is at work, its check or its wait for commands (loop.ts, doing), with a stop of
  // its own, which ends the loop as any does (state.ts, abort). Taken away it leaves what something else works at alone, as
  // a model pick's shortening.
  const loopDoing = (label: string | undefined) => {
    ui.foreground.atWork = label !== undefined;
    if (label === undefined) {
      if (!ui.working.current) ui.setBusy(false);
      return;
    }
    ui.abort.current = new AbortController();
    ui.doing.current = { label, at: Date.now(), from: null };
    ui.setNow(ui.doing.current.at);
    ui.setBusy(true);
  };
  // Holds the foreground for a loop (foreground.ts, hold), what goes on after it called through the latest drawing, as a
  // loop can outlive many. One that ran ends the idle wait, which starts again at its end (idle, above).
  const hold = <T>(work: () => Promise<T> | undefined): Promise<T | undefined> => {
    let ran = false;
    const holding = () => {
      const over = work();
      if (over) clearTimeout(ui.idleWait.current);
      ran = over !== undefined;
      return over;
    };
    return ui.foreground.hold(holding, () => {
      if (ran && !ui.foreground.closing) idle();
      ui.late.latest.current.next();
    });
  };
  // /loop (release 13a plan, part 2c): alone, the running loop's line (W52); `stop`; or a loop to start, which goes on once
  // this has given way. True when it must wait, in the queue: for an open list, a question, or a change of the conversation,
  // each read with it in one read of the terminal, whose end goes on with the queue. Only an until-done loop holds the
  // foreground: a timer loop's rounds run beside what the user does (piece 11).
  const loopCommand = (typed: Draft): boolean | void => {
    const loops = ui.loops.current!;
    const red = (text: string) => fns.say({ text: visible(text), color: "error" });
    const asked = loopArgs(typed.text);
    if (asked === "show") return fns.say(gray(loops.state() ?? NOT_RUNNING));
    if (asked === "stop") return loops.running ? loops.stop("stopped") : fns.say(gray(NOT_RUNNING));
    if ("refused" in asked) return red(asked.refused);
    const { start } = asked;
    if (loops.running) return void loops.start(start); // it says that one runs
    if (ui.happening().waiting || ui.foreground.changing) {
      ui.queue.current.push(typed);
      return true;
    }
    const broke = (err: unknown) => fns.say({ text: errorText(err), color: "error", block: true });
    if ("every" in start.repeat) return void loops.start(start)?.catch(broke);
    const run = () => {
      ui.loopLine.current = typed;
      const over = loops.start(start);
      if (!over) ui.loopLine.current = null; // refused
      // Over before its first prompt was sent at all, as with a limit used up already.
      return over?.then(() => {
        if (ui.loopLine.current) loopLineBack(ui.loopLine.current);
        ui.loopLine.current = null;
      });
    };
    void hold(run).catch(broke);
  };
  // Whether what is typed while something works is read at once all the same, not from the queue, by the reading perform
  // uses: any /loop line while a loop runs, or is still being stopped; and while one holds the foreground, /exit, and what
  // is refused until it has ended (stillRunning, below).
  const readAtOnce = (text: string): boolean => {
    const [first = "", ...words] = text.trim().split(/\s+/);
    const command = first.toLowerCase();
    if (command === "/loop") return ui.loops.current?.running !== undefined;
    if (!ui.foreground.held) return false;
    return command === "/branch" || (!words.length && ["/exit", "/clear", "/resume", "/rewind", "/undo", "/checkpoint"].includes(command));
  };
  // The whole /loop line back in the prompt box, its first prompt not sent, and only that: what waits in the queue goes as
  // ordinary messages after the loop (the user's choices, 2026-12-25; answers.md items 378 and 387).
  const loopLineBack = (line: Draft, said = true) => {
    if (ui.editingBack.current) ui.editingBack.current.push(line);
    else fns.putBack([line], said);
  };
  // The offers of a skill the session said (release 10 plan, step 22b), once the window is free: the first whose
  // conversation is still the session's is asked, those before it dropped (Q29 (a)). True when one is asked.
  const offerNow = () => {
    const offers = ui.offers.current;
    let o = offers.shift();
    while (o && !o.live()) o = offers.shift();
    if (!o) return false;
    void offerAsked(o);
    return true;
  };
  // An offer, as the window's own yes or no, in every mode the user's to answer, never the judge's; the lead's reason
  // escaped as a hook's words are. Its own stop, as a turn's, so one the last turn left stopped refuses nothing; the
  // queue waits for it, as for /memory's question. A yes asks for the draft, from the turn the offer kept (step 23).
  const offerAsked = async (o: Offer) => {
    ui.working.current = true;
    ui.abort.current = new AbortController();
    try {
      const question = visible(offerQuestion(o.reason), { tabs: true });
      if (await (ui.asking.current?.(question, undefined, undefined, true) ?? false))
        await drafting((signal) => draftAfterOffer(ui.session, o, ui.bus, signal));
    } finally {
      ui.working.current = false;
      fns.next();
    }
  };
  // The skill a first word types, when it is one the user may type, as the `/` menu lists them (release 10 plan, step
  // 15): by its name as listed or any other spelling the registry knows, `project:name` and `superpowers:name` among
  // them, in any letter case (step 15's review), so it wins over an MCP server's prompt spelled the same (Q4 (a)).
  const typable = (first: string) => {
    const s = first.startsWith("/") ? ui.skills?.find(first.slice(1)) : undefined;
    return s && ui.skills!.menu().some((m) => m.name === s.name) ? s : undefined;
  };
  // The subagent or command whose record `text` opens in the detail view: in full screen, `/tasks t3` with a task of that
  // id (perform, below; background commands plan, Task 9).
  const recordToOpen = (text: string) => {
    const [first = "", ...words] = text.split(/\s+/);
    return ui.fullNow.current && first.toLowerCase() === "/tasks" && words.length === 1 ? ui.tasks.get(words[0]!) : undefined;
  };

  // Something threw while it was sent: its error said, once, here.
  const threw = (error: unknown): Sent => {
    fns.say({ text: errorText(error), color: "error" });
    return { is: "threw", error };
  };
  // What a turn, a sign-in and the model lists' read share: a stop of its own, given to `work`, and the working line until
  // it ends, however it does. `turn`: of the lead's, whose totals the line counts from. `users`: the user's own turn.
  const atWork = async (label: string, turn: boolean, users: boolean, work: (signal: AbortSignal) => Promise<Sent>): Promise<Sent> => {
    const { signal } = (ui.abort.current = new AbortController());
    if (turn) ui.command.current = false;
    ui.doing.current = { label, at: Date.now(), from: turn ? { output: ui.stats.output, cost: ui.stats.cost, unpriced: ui.stats.unpriced } : null };
    if (turn) {
      ui.calls.current = [];
      ui.summary.current = null; // Ctrl+O shows this turn's calls (App.tsx, onShortened)
      clearTimeout(ui.idleWait.current); // a new turn ends the idle wait (idle, above)
    }
    ui.setNow(ui.doing.current.at);
    ui.setBusy(true);
    ui.working.current = true;
    // Finished subagents and commands leave the panel at the user's next turn; after `working`, since the change
    // it reports would otherwise start the queue.
    if (users) ui.tasks.clearFinished();
    try {
      return await work(signal);
    } finally {
      fns.endRun(); // the turn's end, Esc's among them, says the open run of quiet calls (release 8c plan, choice 65)
      ui.setBusy(false);
      ui.working.current = false;
      // The model may have switched branches. Through the Workspace, so it lands just after the turn ends (release 7
      // plan, Task 14).
      void ui.workspace.branch().then(ui.setBranch, (err) => fns.say({ text: errorText(err), color: "error" }));
    }
  };
  // A turn from parts already made, as an until-done loop's note is (W41; release 13a plan, part 2c, piece 3a): never read
  // as a command, nothing fetched from an MCP server, no picture marked, and nothing put back into the prompt box when it
  // is refused. The caller says what goes next; the queue is left as it is.
  const sendParts = async (parts: Part[]): Promise<Sent> => {
    try {
      return await atWork("Working", true, false, async (signal) => {
        const ended = await ui.session.send(parts, signal).finally(idle);
        return { is: "ended", ended, stopped: signal.aborted };
      });
    } catch (err) {
      return threw(err);
    }
  };

  // What is typed, or a turn of the background answers waiting (`answers`), and how it went (Sent). `line`: the /loop line
  // whose first prompt this is, which comes back into the prompt box in its place.
  const perform = async (raw: Draft, answers = false, line: Draft | null = null): Promise<Sent> => {
    const did = await performed(raw, answers, line);
    return typeof did === "object" ? did : did ? { is: "list" } : { is: "ended", ended: undefined, stopped: false };
  };
  // Its work: a command gives true when it opened a list.
  const performed = async (raw: Draft, answers: boolean, line: Draft | null): Promise<Sent | boolean | void> => {
    const message = trimmed(raw);
    const { text } = message;
    if (!text && !answers) return;
    // Commands ignore case; a message is sent as typed.
    const [first = "", ...words] = text.split(/\s+/);
    const command = first.toLowerCase();
    const alone = (name: string) => command === name && !words.length;
    // `/lead` alone opens the model list, as `/model` does, in every respect (release 6 plan, choice 34, the user's:
    // "can we have lead list the models?"); `/lead <provider:model>` switches as before.
    const listing = alone("/model") || alone("/lead");
    // A slash command's output is one block, from its first line said (the user's choice at TUI design pass Task 3's review;
    // output.ts, say); a turn's lines are blocks of their own, so a prompt command's or a "/tmp is full" turn drops it.
    ui.command.current = command.startsWith("/");
    try {
      if (alone("/exit")) {
        ui.queue.current = [];
        return fns.leave();
      }
      if (alone("/errors")) return fns.say(...summarize(ui.errorFile).map((row) => ({ text: row, oneLine: true })));
      if (alone("/hooks")) return fns.say(...hooksList());
      if (alone("/mcp")) return mcpOpen();
      // Not to full screen where it can't draw: classic, as at the start (clilib.ts, screenMode).
      if (alone("/screen") && !ui.fullNow.current && !ui.fullPossible)
        return fns.say({ text: "Full screen needs a terminal (the output is not one, or CI is set)", color: "muted" });
      if (alone("/screen")) return await fns.switchScreen();
      if (alone("/settings")) return await fns.openFile(SETTINGS, {});
      if (alone("/keybindings")) return await fns.openFile(KEYBINDINGS, { bindings: [] });
      // /vim switches vim mode, /vim on and /vim off set it (choice 6), this window only, saving nothing (choice 26).
      if (command === "/vim") {
        const [word = "", ...rest] = words.map((w) => w.toLowerCase());
        const on = word ? word === "on" : ui.vim.current === null;
        if (!rest.length && ["", "on", "off"].includes(word)) return fns.setVim(on);
        return fns.say({ text: "Usage: /vim, /vim on, /vim off", color: "error" });
      }
      // In full screen a subagent's or command's record opens in the detail view (release 5 plan, Task 12; background
      // commands plan, Task 9); the list, stopping and mistakes print.
      if (command === "/tasks") {
        const t = fns.recordToOpen(text);
        return t ? fns.openDetail(fns.recordOf(t), recordPrinted(t), t) : fns.say(...fns.tasksCommand(words));
      }
      if (command === "/budget" && ui.budget) return budgetCommand(ui.budget, words);
      if (command === "/loop") return loopCommand(message);
      if (command === "/lead" && !listing) return await leadTo(words.join(" "));
      // The window's saved sessions (release 8a plan, Task 7). A name is the rest of the first line as typed, and so is
      // /export's file, so none holds a line break.
      const rest = text.slice(first.length).trim().split(/\r?\n/)[0]!.trim();
      if (command === "/rename") return fns.rename(rest);
      // /export's write may be slow, as to a network share: what is typed meanwhile waits in the queue, as during a turn.
      if (command === "/export") {
        ui.working.current = true;
        try {
          return await fns.exportTo(rest);
        } finally {
          ui.working.current = false;
        }
      }
      // Release 8a plan, Task 13: /compact's words are all that follows it, line breaks and all.
      if (command === "/compact") return await compact(text.slice(first.length).trim());
      if (command === "/autocompact") return autoCompact(words);
      // Release 10 plan, step 23: /new-skill's words are all that follows it, line breaks and all, as /compact's.
      if (command === "/new-skill") return await newSkill(text.slice(first.length).trim());
      // Long-term memory (8d plan, step 28): /memory, /memory setup and /lesson <text>, whose words are all that
      // follows it, line breaks and all. Each may wait on the palace or a question: what is typed meanwhile waits in
      // the queue, as during /export.
      if (command === "/memory" || command === "/lesson") {
        ui.working.current = true;
        try {
          if (command === "/lesson") return await lesson(text.slice(first.length).trim());
          if (!words.length) return await memoryShown();
          if (words.length === 1 && words[0]!.toLowerCase() === "setup") return await memorySetup();
          return fns.say({ text: MEMORY_WORDS.usage, color: "error" });
        } finally {
          ui.working.current = false;
        }
      }
      // Search by meaning (release 11 plan, step 19): /index, which may wait on what is published and on its question,
      // so what is typed meanwhile waits in the queue, as during /memory setup.
      if (command === "/index") {
        ui.working.current = true;
        try {
          return await index(words);
        } finally {
          ui.working.current = false;
        }
      }
      // Release 9 plan, step 17: /rewind and its other names open the list of the conversation's prompts, holding the
      // queue until its flow ends (rewind.ts); during a turn they wait in the queue, as /clear and /resume do (Q4 (a)).
      if (alone("/rewind") || alone("/undo") || alone("/checkpoint")) return fns.rewindOpen(command);
      if (alone("/clear") || alone("/resume") || command === "/branch") {
        const refused = fns.stillRunning(command);
        if (refused) return fns.say(refused);
        if (command === "/resume") return fns.resume();
        // The instruction files are read again meanwhile (/clear), and SessionEnd's hooks run (both; release 8b plan, Task
        // 10): what is typed waits in the queue, as during a turn.
        ui.working.current = true;
        ui.foreground.changes.add(command);
        try {
          return await (command === "/branch" ? fns.branch(rest) : fns.startFresh());
        } finally {
          ui.foreground.changes.delete(command);
          ui.working.current = false;
        }
      }
      const account = command === "/login" ? "login" : command === "/logout" ? "logout" : undefined;
      // A skill the user may type, `/name args`, a turn of its own (release 10 plan, step 15).
      const skill = typable(first);
      // A mistyped command must not become a paid turn.
      // A slash and a bare word on its own is a command; "/tmp is full" is a message, "/exit now" is not. The `/` menu
      // lists the skills, which the line points to when there are any.
      if (!skill && !account && !listing && /^\/[a-z]+$/i.test(text)) {
        const skills = ui.skills?.menu().length ? ". Type / to see the skills as well." : "";
        return fns.say({ text: `Unknown command: ${text}. Commands: ${COMMANDS}${skills}`, color: "error" });
      }
      if (words.length && ["/exit", "/errors", "/model", "/screen", "/settings", "/keybindings", "/clear", "/resume", "/hooks", "/mcp", "/rewind", "/undo", "/checkpoint"].includes(command))
        return fns.say({ text: `${command} takes nothing after it.`, color: "error" });
      const turn = !account && !listing;
      const label =
        account === "login"
          ? "Waiting for the browser"
          : account
            ? "Signing out"
            : answers
              ? `Reading ${names(ui.tasks.answering())}`
              : turn
                ? "Working"
                : "Reading the model lists";
      return await atWork(label, turn, turn && !answers, async (signal) => {
        let ended: Ended | void = undefined;
        // Signing in waits on the browser; Ctrl-C stops it, as it stops a turn.
        if (account) await ui.login(account, words, (line) => fns.say({ text: line, color: "accent" }), signal, "/");
        else if (listing) {
          const groups = await ui.listModels(signal, (line) => fns.say({ text: line, color: "accent" }));
          if (!signal.aborted) {
            ui.listOpen.current = true;
            // A list read while the detail view is printed out, sent before `[` or from the queue, waits for it to come back
            // (the user's choice, release 5): opening, it would end the paste hook (usePaste, App.tsx), and Ink would
            // turn bracketed paste off at once, suspended or not, so a paste would come as keys. listOpen holds the
            // queue meanwhile.
            if (ui.printed.current) ui.waitingList.current = groups;
            else ui.setPicker(groups);
            return { is: "list" };
          }
        } else {
          // When the prompt starts being sent, as it leaves the queue for one that waited there, from which its first
          // request waits up to 5 s for PostModelSwitch's text (release 8e plan, step 14; Q23).
          const sent = Date.now();
          // The message's pictures sent before it, which a blocked prompt's words do not take back (promptKeys.ts, giveBack).
          const before = new Set(message.spans.flatMap((s) => (ui.pictures.sent(s.id) ? [s.id] : [])));
          const read = await fns.readsEnded(message, signal);
          const giveBack = (said = true) => (line ? loopLineBack(line, said) : fns.giveBack(read.draft, before, said));
          // What the MCP servers supply goes after the typed words, marked the server's (choice 34), got by the session once
          // the first prompt's wait and UserPromptSubmit are done (Task 13's fix round). One that cannot be got stops the
          // send, its line said; a stop meanwhile says nothing. Either way the words and their pictures come back into the
          // prompt box (choices 30, 31).
          let refused: Refused | undefined;
          // A typed skill's first word is the skill's, never a server's prompt (Q4 (a)), so none is fetched for it.
          const got = async (_: AbortSignal | undefined, expanding?: Expanding): Promise<Part[] | null> => {
            const supplied = await supply(read.draft.text, signal, skill ? undefined : expanding);
            if (Array.isArray(supplied)) return supplied;
            if (!signal.aborted) refused = supplied;
            return null;
          };
          // A typed skill, its arguments the rest of the line, run by the session once UserPromptSubmit and
          // UserPromptExpansion have let it through (release 10 plan, step 15), the window's question its way to ask
          // before its model of another provider is sent the conversation (step 16).
          const ask = (question: string) =>
            ui.asking.current?.(question, undefined, undefined, true) ?? Promise.resolve(false);
          const typed = skill && ui.skills!.typed(skill, text.slice(first.length).trim(), ask);
          const prompts = ui.session.prompts.length;
          // The turn's end, whatever came back, starts the idle wait (idle, above).
          ended = await ui.session.send(read.parts, signal, ui.mcp ? got : undefined, sent, typed).finally(idle);
          if (ended && "unsupplied" in ended) {
            if (refused) fns.say({ text: refused.line, color: "error", block: true }); // the words-back line goes under it
            giveBack(refused?.said ?? false);
          }
          // A typed skill that did not run: its one line, then the words back, as a prompt's missing argument's; grey
          // for a refusal (the user's no, the gate, a hook's continue: false), red for a failure (step 15's review).
          else if (ended && "unexpanded" in ended) {
            fns.say({ text: ended.unexpanded, color: ended.declined ? "muted" : "error", block: true });
            giveBack();
          }
          // The user's stop before anything was sent, the words back alone, as at one while a server's prompt is got
          // (step 15's review, the user's choices).
          else if (ended && "cancelled" in ended) giveBack(false);
          // A prompt a UserPromptSubmit hook blocked or stopped was not sent (approved by the user, 2026-11-09).
          else if (ended && ("blocked" in ended || "unsent" in ended)) giveBack();
          // A loop's first prompt stopped in the wait for SessionStart's hooks or the MCP servers, whose ending has no name:
          // nothing was sent while the session counts no new prompt (session.ts, #turn). An ordinary message is not given back there.
          else if (line && !ended && signal.aborted && ui.session.prompts.length === prompts) giveBack(false);
        }
        return { is: "ended", ended, stopped: signal.aborted };
      });
    } catch (err) {
      return threw(err);
    } finally {
      ui.command.current = false; // a command that said nothing leaves no mark for what comes after
    }
  };

  // The MCP servers' parts for a prompt being sent (release 8c plan, Task 13), each marked the server's (choice 34): a
  // prompt command's messages, each text and picture, an assistant's headed `(assistant)` (choice 31); then each resource
  // picked in the words, `@<name>:<uri>` as `@` completes it, once, in the order picked: its text headed `Resource
  // @<name>:<uri>:` and cut as a tool's answer is (choice 30; "Numbers in this plan"), then its pictures, numbered as
  // pasted ones are once every one has been got, so a send that stops takes no numbers. A picture's type is read from its
  // first bytes, as a tool answer's is; any other content is left out. A name and what follows it match in their letter
  // case first, then in any, as the menus narrow in any (the fix round).
  // The server named is made ready if it can be: a remote one whose connection dropped is connected again first, and a
  // request that never reached it connects again and goes once more, as a tool call's does (choices 13, 33); it is safe,
  // as reading changes nothing. A configured server that is still not ready stops the send, saying so in /mcp's words
  // for its state (the user's words, the fix round). A ready one whose list lacks what was typed leaves it plain words.
  // The red line instead, for the first that cannot be got, the reason escaped; `said`: whether the grey line saying the
  // words are back is said after it, as the missing argument's line does not say so. Whatever else goes wrong meanwhile,
  // as a server a live edit removed, gives the red line of the read or prompt being got, so the words always come back.
  // The servers named are readied first, then the offers built once, as building them reads every server's lists.
  // A prompt command is got only once `expanding`, the session's UserPromptExpansion, has let it through, after its
  // arguments are checked; a block or a stop there gets nothing more, the session saying why (release 10 plan, step
  // 15). Without `expanding`, as for a typed skill, the first word is no server's prompt.
  const supply = async (text: string, signal: AbortSignal, expanding?: Expanding): Promise<Part[] | Refused> => {
    const servers = ui.mcp!.servers;
    const why = (err: unknown) => visible(errorText(err), { tabs: true });
    const back = "Your words are back in the prompt box.";
    // A server gone from the settings has no state to say, so it is said as Server says one it has no connection to.
    const notReady = (name: string) => {
      const s = servers.list().find((x) => x.name === name);
      if (!s) throw new Error("Not connected");
      return `${visible(name)} is not ready (${visible(stateText(s.state), { tabs: true })})`;
    };
    // The configured server `typed` names, ready if it can be made so; each name once.
    const ready = new Map<string, string | undefined>();
    const readied = async (typed: string): Promise<string | undefined> => {
      if (ready.has(typed)) return ready.get(typed);
      const s = named(servers.list(), typed, (x) => x.name);
      ready.set(typed, s?.name);
      if (!s) return undefined;
      if (s.state.is === "stopped" && s.state.retry) await reconnect(s.name, signal);
      const server = servers.server(s.name);
      if (server?.state.is === "ready") await until(server.listed, signal);
      return s.name;
    };
    const ask = async <T>(name: string, send: (server: Server) => Promise<T>): Promise<T> => {
      const ready = () => {
        const server = servers.server(name);
        if (server?.state.is !== "ready") throw new Error(notReady(name));
        return server;
      };
      try {
        return await send(ready());
      } catch (err) {
        if (!(err instanceof NotReached) || signal.aborted || !(await reconnect(name, signal))) throw err;
        return await send(ready());
      }
    };
    const pending: (Part | Picture)[] = [];
    const pictured = (base64: string): Picture[] => {
      const data = Buffer.from(base64, "base64");
      const mediaType = typeOf(data);
      return mediaType ? [{ mediaType, data }] : [];
    };
    const [first = ""] = text.split(/\s+/);
    // The red line for what is being got now, given its reason, set at each step.
    let fail = (reason: string): Refused => ({ line: `Could not get the prompt ${visible(first)}: ${reason}. ${back}`, said: false });
    try {
      const command = expanding && /^\/([^\s/:]+):\S/.exec(first);
      const typedKeys = [...new Set([...text.matchAll(/(?:^|\s)@(\S+)/g)].map((m) => m[1]!))];
      const server = command && (await readied(command[1]!));
      const picks: { typed: string; server: string }[] = [];
      for (const typed of typedKeys) {
        const colon = typed.indexOf(":");
        fail = (reason) => ({ line: `Could not read @${visible(typed)}: ${reason}. ${back}`, said: false });
        const owner = colon > 0 ? await readied(typed.slice(0, colon)) : undefined;
        if (owner) picks.push({ typed, server: owner });
      }
      const o = offers(servers);
      if (server) {
        fail = (reason) => ({ line: `Could not get the prompt ${visible(first)}: ${reason}. ${back}`, said: false });
        const p = named(o.prompts, first, (x) => x.command);
        if (!p && servers.server(server)?.state.is !== "ready") return fail(notReady(server));
        if (p) {
          const filled = argumentsOf(p.prompt, text.slice(first.length));
          if ("missing" in filled) {
            const usage = [p.command, ...(p.prompt.arguments ?? []).map((a) => a.name)].map((w) => visible(w)).join(" ");
            return { line: `${visible(p.command)} needs ${visible(filled.missing)}: ${usage}`, said: true };
          }
          fail = (reason) => ({ line: `Could not get the prompt ${visible(p.command)}: ${reason}. ${back}`, said: false });
          const fields = {
            expansion_type: "mcp_prompt",
            command_name: p.command.slice(1),
            command_args: text.slice(first.length).trim(),
            command_source: "mcp",
          } as const;
          if (!(await expanding!(fields))) return { line: "", said: false };
          const got = await ask(p.server, (s) => s.getPrompt(p.prompt.name, filled.args, { signal }));
          for (const m of got.messages) {
            const head = m.role === "assistant" ? "(assistant)" : undefined;
            const c = m.content;
            if (c.type === "text") pending.push({ type: "text", text: head ? `${head}\n${c.text}` : c.text, from: "server" });
            else if (c.type === "image") {
              const picture = pictured(c.data);
              if (head && picture.length) pending.push({ type: "text", text: head, from: "server" });
              pending.push(...picture);
            }
          }
        }
      }
      const done = new Set<string>();
      for (const { typed, server } of picks) {
        fail = (reason) => ({ line: `Could not read @${visible(typed)}: ${reason}. ${back}`, said: false });
        const r = named(o.resources, typed, (x) => x.key);
        if (!r && servers.server(server)?.state.is !== "ready") return fail(notReady(server));
        if (!r || done.has(r.key)) continue;
        done.add(r.key);
        fail = (reason) => ({ line: `Could not read @${visible(r.key)}: ${reason}. ${back}`, said: false });
        const got = await ask(r.server, (s) => s.readResource(r.uri, { signal }));
        const texts = got.contents.flatMap((c) => ("text" in c ? [c.text] : []));
        const head = `Resource @${r.key}:`;
        pending.push({ type: "text", text: texts.length ? `${head}\n${truncate(texts.join("\n\n"))}` : head, from: "server" });
        for (const c of got.contents) if ("blob" in c) pending.push(...pictured(c.blob));
      }
    } catch (err) {
      if (signal.aborted) return { line: "", said: false }; // the caller says nothing for a stop
      return fail(why(err));
    }
    return pending.map((p): Part => {
      if ("type" in p) return p;
      const id = ui.pictures.next();
      ui.pictures.set(id, p);
      return { type: "image", id, ...p, from: "server" };
    });
  };
  // A dropped remote server's one new connection (choices 13, 33), with the grey line a tool call's says, once for each new
  // connection; false when it did not connect, or a stop ended the wait.
  const reconnected = new WeakSet<Promise<boolean>>();
  const reconnect = async (name: string, signal: AbortSignal): Promise<boolean> => {
    const trying = ui.mcp!.servers.reconnect(name);
    if (!(await until(trying, signal))) return false;
    if (!reconnected.has(trying)) {
      reconnected.add(trying);
      ui.bus.emit("mcp-note", `MCP server ${visible(name)} was connected again.`);
    }
    return true;
  };

  // `/tasks` lists the session's subagents and background commands, `/tasks t3` prints one's tool calls and answer, or
  // a command's output, in full, and `/tasks stop` stops all of them, or with a number one (release 4 design,
  // "Background subagents"; background commands plan, choice 18). A command stopped here is told to the model at its next
  // turn (tasks.ts, stop).
  const tasksCommand = (words: string[]): Line[] => {
    const none = (id: string): Line => ({ text: `No task ${id}. /tasks lists them.`, color: "error" });
    const [verb, id, ...rest] = words;
    if (verb === undefined) {
      const all = ui.tasks.all;
      if (!all.length) return [gray("No subagents or commands yet.")];
      const now = Date.now();
      return [
        gray(`Tasks: ${all.length}`),
        ...all.flatMap((t) => taskRow(t, now, ui.run.options.names, ui.workspace.root)).map((r) => ({ ...gray(`${r.mark} ${r.text}`), oneLine: true })),
      ];
    }
    if (verb === "stop" && !rest.length) {
      if (id === undefined) {
        const any = ui.tasks.stop();
        // Box stops still on their way after it: a bulk stop says it is stopping (user choice 41), and one that stopped
        // nothing new names them, as /tasks stop t1 names one (user choice 40).
        const pending = ui.tasks.all.filter((t) => t.kind === "command" && t.stopping !== undefined && t.state === "running").map((t) => t.id);
        if (any) return [gray(`${pending.length ? "Stopping" : "Stopped"} every subagent and command.`)];
        return [gray(pending.length ? `Stopping ${listed(pending)}.` : "No subagent or command is running.")];
      }
      const t = ui.tasks.get(id);
      if (!t) return [none(id)];
      // A command in the box is still running until its kill has run there, and a stop already on its way says so again
      // (user choice 38, PR #18 fixes' review).
      const pending = t.kind === "command" && t.stopping !== undefined && t.state === "running";
      if (!pending && !ui.tasks.stop(id)) return [gray(`${id} is not running.`)];
      return [gray(t.kind === "command" && t.state === "running" ? `Stopping ${id}.` : `Stopped ${id}.`)];
    }
    if (id !== undefined) return [{ text: "Usage: /tasks, /tasks <number>, /tasks stop [<number>]", color: "error" }];
    const t = ui.tasks.get(verb);
    return t ? fns.recordOf(t) : [none(verb)];
  };
  // `/hooks`: the hooks in force, read-only, by event in the file's order, each by its name (answer.ts, hookName), then
  // its matcher when not every value, its own timeout when it sets one and `async` for an async one (the user's choice,
  // 2026-11-10, terminal checklist), then the ones left out, in the approved words, each hook in them by its name too
  // (settings.ts, hooksOf; release 8b plan, choice 25 and "Lines this plan adds"). Hook text is escaped as the question
  // escapes a command; the file is named as the launch names it (settings.ts, shownFile).
  const hooksList = (): Line[] => {
    const { hooks, off, leftOut } = ui.hooks?.config ?? { hooks: [], off: false, leftOut: [] };
    if (off) return [gray(`Hooks are off: "disableAllHooks" is true in ${shownFile()}.`)];
    const events = new Map<string, string[]>();
    for (const h of hooks) {
      const matcher = "all" in h.matcher ? "" : ` · ${visible("names" in h.matcher ? h.matcher.names.join("|") : h.matcher.regex.source)}`;
      const row = `  ${visible(hookName(h))}${matcher}${h.timeout === undefined ? "" : ` · ${limitOf(h)} s`}${h.async ? " · async" : ""}`;
      events.set(h.event, [...(events.get(h.event) ?? []), row]);
    }
    const listed = hooks.length
      ? [`Hooks in force, from ${shownFile()}:`, ...[...events].flatMap(([event, rows]) => [event, ...rows])]
      : [`No hooks in force. They go in "hooks" in ${shownFile()}.`];
    return [...listed, ...(leftOut.length ? ["Left out:", ...leftOut.map((w) => `  ${visible(w)}`)] : [])].map(gray);
  };
  // `/mcp` (release 8c plan, Task 10; choice 27): the servers' list (McpList.tsx), holding the queue until it closes, as
  // /resume's does; with none, where they go, the file named as the launch names it (settings.ts, shownFile). True when
  // it opened.
  const mcpOpen = (): boolean | void => {
    if (!ui.mcp?.servers.list().length) return fns.say(gray(`No MCP servers. They go in "mcpServers" in ${shownFile()}, or in a project's .mcp.json.`));
    ui.listOpen.current = true;
    ui.setMcpList(true);
    return true;
  };
  const closeMcp = () => {
    ui.listOpen.current = false;
    ui.setMcpList(false);
    fns.next();
  };
  // A server's action, picked in /mcp's list. Reconnect keeps the list open, which redraws as the server starts, then as
  // its start ends (McpList.tsx); Show tools prints the server's tools into the conversation, as /hooks prints its list,
  // then the ones left out, in their lines' words (Servers, tools); Reset my answer writes the reset (choice 24) and says
  // so, or, when it cannot be written, that the answer still holds (choice 52). What is said is asked for, shown at the
  // bottom, as the model list's pick says (pick, below).
  // Its output one block, as a command's is (asCommand, below), a sign-in's through to its last line.
  const mcpAction = (name: string, action: Action) => void asCommand(() => runAction(name, action));
  const runAction = (name: string, action: Action) => {
    const servers = ui.mcp!.servers;
    if (action === "Reconnect") return void servers.restart(name);
    ui.view.current = FOLLOWING;
    if (action === "Sign in" || action === "Sign out") return account(name, action);
    const shown = visible(name);
    if (action === "Show tools") {
      const { names, leftOut } = servers.tools(name); // each tool's own name (release 8c plan, Task 16; choice 66)
      fns.say(...[`${shown}'s tools:`, ...names.map((n) => `  ${visible(n)}`), ...(leftOut.length ? ["Left out:", ...leftOut.map((w) => `  ${visible(w)}`)] : [])].map(gray));
    } else {
      try {
        servers.reset(name);
        fns.say(gray(`Your answer for ${shown} was reset; Tachikoma asks again at the next launch.`));
      } catch (err) {
        fns.say({ text: `Your answer for ${shown} could not be reset (${visible(errorText(err), { tabs: true })}); the next launch still uses it.`, color: "error" });
      }
    }
    closeMcp();
  };
  // /mcp's Sign in and Sign out (Task 11), run as /login and /logout are: their working line, what is typed waiting in the
  // queue, Esc stopping a sign-in through its own signal, which also cancels its question, the window's own yes/no. The
  // lines are the plan's; Esc says nothing more, as the user stopped it; a sign-out that cannot be written says so, and the
  // sign-in stays (choice 56).
  const account = async (name: string, action: "Sign in" | "Sign out") => {
    const servers = ui.mcp!.servers;
    const shown = visible(name);
    const { signal } = (ui.abort.current = new AbortController());
    ui.doing.current = { label: action === "Sign in" ? "Waiting for the browser" : "Signing out", at: Date.now(), from: null };
    ui.setNow(ui.doing.current.at);
    ui.setBusy(true);
    ui.working.current = true;
    closeMcp(); // the queue waits for this, as it works
    try {
      if (action === "Sign out") {
        await servers.signOut(name);
        fns.say(gray(`Signed out of ${shown}.`));
      } else {
        const ask = (question: string) => ui.asking.current?.(question, undefined, undefined, true) ?? Promise.resolve(false);
        if (await servers.signIn(name, { ask, say: (line) => fns.say(gray(line)), signal })) fns.say(gray(`Signed in to ${shown}.`));
      }
    } catch (err) {
      const why = visible(errorText(err), { tabs: true });
      if (action === "Sign out") fns.say({ text: `Sign-out of ${shown} failed: ${why}`, color: "error" });
      else if (!signal.aborted) fns.say({ text: `Sign-in to ${shown} failed: ${why}`, color: "error" });
    } finally {
      ui.setBusy(false);
      ui.working.current = false;
      fns.next();
    }
  };
  // `/tasks t3`'s record: the subagent's tool calls and answer in full. A finished one's answer is drawn as markdown, as
  // a reply's text is, under its grey heading, in the text's own colours, laid out for the columns its text has now, as
  // it has no lead of its own (TUI design pass, Task 16's spec review, the user's choice: "Draw it as markdown"), an
  // empty line between them (Task 17's captures, the user's choice: "Add an empty line"). `palette`: the colours the
  // answer is laid out for, `[`'s print-out's having no accent or band (recordPrinted).
  const recordOf = (t: Task, palette: Palette = ui.palette): Line[] => {
    if (t.kind === "command") return commandRecord(t);
    const calls = callLines(t.messages, ui.run.options.names);
    // A Claude Code task's steps, its own text between its calls (release 12c plan, step 19); a subagent's calls alone.
    const steps = t.claude ? stepLines(t.messages, ui.run.options.names) : calls;
    const width = textWidth(ui.frame.current.columns, ui.fullNow.current);
    const end =
      t.state === "done"
        ? [gray("Answer:"), { text: "" }, ...markdownLines(t.answer ?? "", width, palette)]
        : [gray(t.state === "failed" ? `Failed: ${t.answer}` : t.answer ?? "(still running)")];
    // A writer waiting in line for a container is `running` to show W76's words (Tasks, #shown), but has not started:
    // `waiting`, as one waiting for a place (release 12b plan, step 27's review).
    const state = t.stage === "container" ? "waiting" : t.state;
    return [gray(`${t.id} (${t.description}), ${state}: ${calls.length} tool call${calls.length === 1 ? "" : "s"}`), ...steps, ...end];
  };
  // The record as `[` prints it (handover.tsx, printOut), which draws each line's text and colour only: its answer laid
  // out as with no colour, inline code keeping its backticks and a code block its fence lines, at the same width (the
  // whole PR's review, the user's choice, 2026-11-16: "Keep the marks").
  const recordPrinted = (t: Task): Line[] => recordOf(t, { ...ui.palette, accent: undefined, band: undefined });
  // A command's record (background commands plan, Task 9): once it ended, how, in shell_output's first line; the dropped
  // note when its log took in more than it keeps; then the output kept, read with kept(), which leaves the model's place,
  // so shell_output still gives it all (choice 31, the user's).
  const commandRecord = (t: CommandTask): Line[] => {
    const { log } = t.run;
    const kept = log.kept();
    const dropped = log.total - kept.length;
    return [
      gray(`${t.id} (${visible(t.command)}), ${t.state}: shell command`),
      ...(t.state === "running" ? [] : [gray(firstLine(t))]),
      ...(dropped ? [gray(droppedNote(dropped))] : []),
      gray(kept || (t.state === "running" ? "(no output yet)" : "(no output)")),
    ];
  };

  // Picking does what `/lead <provider:model>` does. What it says ("lead is now ...", from the bus, or why not) is asked-for
  // output, shown at the bottom (release 5 design, "Scrolling"), as the wheel can scroll the view while the list is open.
  const pick = (spec: string) => {
    ui.listOpen.current = false;
    ui.setPicker(null);
    ui.view.current = FOLLOWING;
    // The pick comes after any edit of the file's lead made while the list was open, so it wins, as a /lead typed
    // then would.
    ui.waiting.current.lead = undefined;
    void asCommand(() => leadTo(spec, "picker").catch((err) => fns.say({ text: errorText(err), color: "error" }))).finally(fns.next);
  };
  // A list's pick says its output as a command does, one block from its first line said (TUI design pass, Task 3's code
  // review; output.ts, say), the mark gone once it ends, as perform's is.
  const asCommand = async (run: () => unknown) => {
    ui.command.current = true;
    try {
      await run();
    } finally {
      ui.command.current = false;
    }
  };
  // A shortening between turns, for /lead and /compact, run as a turn is: the working line and its spinner, what is typed
  // waiting in the queue, and Ctrl-C stopping it through its own signal, handed back with what it gave.
  const between = async <T>(run: (signal: AbortSignal) => Promise<T>) => {
    const { signal } = (ui.abort.current = new AbortController());
    ui.doing.current = { label: "Working", at: Date.now(), from: { output: ui.stats.output, cost: ui.stats.cost, unpriced: ui.stats.unpriced } };
    ui.setNow(ui.doing.current.at);
    ui.setBusy(true);
    ui.working.current = true;
    try {
      return { got: await run(signal), signal };
    } finally {
      ui.setBusy(false);
      ui.working.current = false;
    }
  };
  // `/lead <provider:model>` and the model list's pick, this window only, saving nothing (choice 26, the user's). A
  // conversation that will not fit the new lead's smaller window is shortened first, by the lead leading now, and the
  // switch is refused if it cannot be (release 8a design, "When to shorten"). Meanwhile it works as a turn does: what is
  // typed waits in the queue, and Ctrl-C stops it, quietly, the lead staying as it was, as a stopped turn says nothing.
  // PreModelSwitch's hooks decide it before the shortening, in the same state, `source` saying which of the two asked
  // (release 8e plan, step 13); one they stop shortens nothing. Before both, a model a dollar limit standing alone
  // could not count is refused with W23, red, as the switch refused below (release 12a plan, step 21); then a free one that
  // would leave a running loop with no limit that runs out, with W56 (release 13a plan, part 2c, piece 13).
  const leadTo = async (spec: string, source: "command" | "picker" = "command") => {
    const provider = fns.make(spec);
    const unpriced = unpricedWith(ui, provider.id);
    if (unpriced !== undefined) return fns.say({ text: notLead(unpriced), color: "error" });
    if (freeUnderCostAlone(ui, provider.id)) return fns.say({ text: localNotLead(visible(provider.id)), color: "error" });
    const hooked = switchHooked(provider);
    // With nothing to shorten, or no window to look up, no check can be needed: the switch is made at once, so a prompt
    // typed straight after /lead waits for it in the queue as one of its own (Task 13's spec review); with hooks to
    // decide it, it waits for them.
    const room = ui.session.messages.length > 0 && !!provider.contextWindow;
    if (!hooked && !room) return ui.session.setLead(provider, switched(provider, source, spec));
    const { got: problem, signal } = await between(async (signal) => {
      if (hooked) {
        // A PreModelSwitch hook the budget refused is taken as a refused shortening is (release 12a plan, step 18).
        const allowed = await switchAllowed(provider, source, spec, signal).catch((err: unknown) => {
          if (err instanceof BudgetRefusal) return err;
          throw err;
        });
        if (allowed instanceof BudgetRefusal) return allowed;
        if (!allowed) return null;
      }
      return room ? ui.session.makeRoom(provider, signal) : undefined;
    });
    // A shortening, or a switch's hook, the budget refused: reported, the lead staying as it was (release 12a plan, steps
    // 14 and 18).
    if (problem instanceof BudgetRefusal) return limitRefused(problem);
    if (signal.aborted || problem === null) return;
    if (problem === undefined) {
      // After a cut the status line's number is 0 until the next reply: the kept request's size instead, null with no
      // rate to work it out by (release 8e plan, step 14's review; the user's choice).
      const kept = room ? ui.session.keptSize : undefined;
      // An effort saved meanwhile is the new lead's too, as make gives it (output.ts; Codex review 5 of 8e, point 2).
      if (ui.effortNow.current) provider.setEffort?.(ui.effortNow.current.effort);
      return ui.session.setLead(provider, switched(provider, source, spec, kept === undefined ? ui.stats.context : kept));
    }
    fns.say({ text: `${spec} was not made the lead: the conversation does not fit its window and could not be shortened (${problem}).`, color: "error" });
  };
  // Whether PreModelSwitch's hooks decide a switch to `to` (release 8e plan, step 13): it is another model than the one
  // leading, told by the ids alone, so a dated and an undated name are two (Q31), and a hook would run for it, as fire
  // picks them (switchAllowed): matched on the canonical name, or every hook of the event for a model with none (Q12;
  // has() takes no `every`, so it is asked only with a name).
  const switchHooked = (to: Provider) => {
    const hooks = ui.hooks;
    if (to.id === ui.session.lead.id || !hooks || hooks.config.off) return false;
    const match = canonicalName(to.id);
    return match === undefined ? hooks.config.hooks.some((h) => h.event === "PreModelSwitch") : hooks.has("PreModelSwitch", match);
  };
  // PostModelSwitch's fields for the switch to `to` about to be made, worked out now with step 12's functions, the status
  // line's context number among them, for the session to fire it with (release 8e plan, step 14); none when `to` is the
  // model leading already, told by the ids as switchHooked tells it (Q31), so nothing fires. `size`: the conversation's,
  // when the status line's number is not it, as after a cut (leadTo).
  const switched = (to: Provider, source: SwitchSource, requested: string | null, size: number | null = ui.stats.context) =>
    to.id === ui.session.lead.id
      ? undefined
      : switchFields({ from: ui.session.lead.id, to: to.id, source, requested, contextTokens: size, lastReply: ui.session.lastReply });
  // PreModelSwitch before a switch the user asked for (release 8e plan, step 13; design, "Switching the lead model"): sent
  // step 12's fields, the status line's context number now among them (Q10), and matched on the new model's canonical name,
  // every hook running for a model with none (Q12). True when the switch goes ahead. A deny, a time-out's and an
  // onFailure "block" failure's among them (Q13, Q28), says the design's line, the file's adding that it still names the
  // model; so does an ask there, a deny for the file. For /lead and the list an ask is the design's question, the window's
  // own yes or no, which is no tool's. A stop says nothing. The model is named as "lead is now" names it.
  const switchAllowed = async (to: Provider, source: "command" | "picker", requested: string, signal: AbortSignal, file = false) => {
    const match = canonicalName(to.id);
    const fields = switchFields({
      from: ui.session.lead.id, to: to.id, source, requested, contextTokens: ui.stats.context, lastReply: ui.session.lastReply,
    });
    let c: Combined;
    try {
      c = await ui.hooks!.fire("PreModelSwitch", fields, { ...(match === undefined ? { every: true } : { match }), signal });
    } catch (err) {
      if (signal.aborted) return false;
      throw err;
    }
    if (signal.aborted) return false;
    // W6: none given, none said. A full stop after it unless it ends in one, or in ! or ? (step 13's review, the user).
    const reason = c.reason ? `: ${c.reason}${/[.!?]$/.test(c.reason) ? "" : "."}` : ".";
    if (c.decision === "deny" || (c.decision === "ask" && file)) {
      const line = gray(visible(`The switch to ${to.id} was stopped by a hook${reason}${file ? ` ${SETTINGS} still names it.` : ""}`, { tabs: true }));
      if (file) fns.note(line);
      else fns.say(line);
      return false;
    }
    if (c.decision !== "ask") return true;
    return (await ui.asking.current?.(visible(`A hook asks${reason} Switch to ${to.id}`, { tabs: true }), undefined, undefined, true)) ?? false;
  };
  // /compact [words]: the whole conversation shortened now, the words its summary's focus (release 8a plan, Task 13). It
  // works as leadTo does: what is typed waits in the queue, and Ctrl-C stops it. A failure's red line comes from the
  // session (session.ts, compact); a stop's is said here, as the user asked for the shortening, drawn as onError draws
  // the session's (App.tsx).
  const compact = async (focus: string) => {
    if (!ui.session.messages.length) return fns.say(gray(SHORTEN_WORDS.nothing));
    const { got: problem } = await between((signal) => ui.session.compact(focus, signal));
    if (problem instanceof BudgetRefusal) return limitRefused(problem); // release 12a plan, step 14
    if (problem === CANCELLED) fns.say({ text: `✗ ${cannot(CANCELLED)}`, color: "error" });
  };
  // Something the user asked for between turns that the budget refused, taken quietly: no line of its own, reported to
  // the controller as the user's (A9), so the limit's line is said once more by the `limit` event (release 12a plan,
  // step 14).
  const limitRefused = (r: BudgetRefusal) => void ui.session.budget?.userRefused(r);
  // A draft of a skill (release 10 plan, step 23), asked for as /compact asks for its summary (between): what is typed
  // waits in the queue, and Esc or Ctrl-C stops it, saying nothing, an answer that comes after changing nothing. The
  // draft goes to the user's review (review.ts, step 25), which shows it whole.
  const drafting = async (make: (signal: AbortSignal) => Promise<Drafted | BudgetRefusal | undefined>) => {
    const { got, signal } = await between(make);
    if (got instanceof BudgetRefusal) return limitRefused(got); // release 12a plan, step 14
    if (signal.aborted || !got) return;
    // A failed request's line grey, as approved; too long and a tool call red (step 23's review).
    if ("line" in got) return fns.say(got.grey ? gray(got.line) : { text: got.line, color: "error" });
    await fns.reviewDraft(got.draft);
  };
  // /new-skill [what it should cover] (release 10 plan, step 23): straight to the draft, never a prompt, so neither
  // UserPromptSubmit nor UserPromptExpansion fires. With no words and no message in the conversation (a launch, /clear,
  // a rewind to before the first prompt) there is nothing to draft from.
  const newSkill = async (words: string) => {
    if (!words && !ui.session.messages.length) return fns.say(gray(NOTHING_TO_DRAFT));
    await drafting((signal) => draftAfterCommand(ui.session, words, signal));
  };
  // /autocompact <tokens> or off (choice 26): digits with an optional k or m, k 1,000 and m 1,000,000 as Claude Code's
  // `/autocompact 500k` (plan, "Numbers in this plan"); this window only, saving nothing, as /vim.
  const autoCompact = (words: string[]) => {
    const [word = "", ...more] = words.map((w) => w.toLowerCase());
    const m = /^(\d+)([km]?)$/.exec(word);
    const n = m ? Number(m[1]) * (m[2] === "k" ? 1_000 : m[2] === "m" ? 1_000_000 : 1) : NaN;
    if (more.length || (word !== "off" && !(Number.isSafeInteger(n) && n >= 1))) return fns.say({ text: SHORTEN_WORDS.usage, color: "error" });
    ui.session.autoCompact = word === "off" ? null : n;
    fns.say(gray(word === "off" ? SHORTEN_WORDS.off : SHORTEN_WORDS.passes(n)));
  };
  // /budget (release 12a plan, step 20): alone, the three lines (W10 to W13), grey; `time`, `requests` or `cost` with a
  // value or `off` (in any letter case, as the command's name; the value as typed, as the flags take it), the change,
  // after the dollar-limit check with everyone taking part now (A18: the lead, its fallback, the worker, the launch's
  // judge, and each running or waiting subagent's model and fallback), which refuses it with W21 or W22, red, nothing
  // changed. The change's line (W14 to W17) is said grey before the change is made, so a limit set at or below what is
  // used says its limit's line after it (App.tsx, onLimit; the plan's 3.4). A bad value says W19, anything else W18.
  // After the dollar-limit check, a change that would break a running key task's rules is refused with W110, red,
  // nothing changed (release 12c plan, step 10); a plan task never blocks one (QE's answer 1, answers.md item 8).
  // After both, a removal that would leave a running loop, of either kind, with no limit at all, or with the cost limit
  // alone and a model on this computer, is refused with W54 or W55, red, nothing changed (release 13a plan, part 2c, piece 12).
  const budgetCommand = (b: NonNullable<UI["budget"]>, words: string[]) => {
    const { controller } = b;
    if (!words.length) return fns.say(...budgetLines(controller.snapshot(), controller.counts).map(gray));
    const [kind = "", value = "", ...more] = [words[0]!.toLowerCase(), ...words.slice(1)];
    if (more.length || !value || (kind !== "time" && kind !== "requests" && kind !== "cost")) return fns.say({ text: BUDGET_USAGE, color: "error" });
    let limit: number | undefined;
    if (value.toLowerCase() !== "off") {
      try {
        limit = (kind === "time" ? parseTime : kind === "requests" ? parseRequests : parseCost)(value, BUDGET_NAMES[kind]);
      } catch (err) {
        return fns.say({ text: errorText(err), color: "error" });
      }
    }
    const model = controller.unpriced(takingPart(ui), { kind, value: limit });
    if (model !== undefined) return fns.say({ text: kind === "cost" ? costNotSet(model) : notRemoved(kind, model), color: "error" });
    const broken = controller.keyTaskBreaks(kind, limit);
    if (broken) return fns.say({ text: keyTaskBroken(ui, broken), color: "error" });
    const left = ui.loops.current?.leavesNoLimit(kind, limit);
    if (left) return fns.say({ text: left === "none" || kind === "cost" ? lastLimit(kind) : costLeftAlone(kind, visible(left.local)), color: "error" });
    fns.say(gray(limit === undefined ? limitRemoved(kind) : limitSet(kind, limit, controller.counts)));
    controller.set(kind, limit);
  };
  // Long-term memory in the window (8d plan, step 28), in the user's words (constants.ts, MEMORY_WORDS); with none
  // given, as with --no-memory. Why memory is off, as /memory's brackets and /lesson's line say it: the user's choice
  // by its name (--no-memory wins, as at the launch); not set up; or the reason of this run, memory's own line
  // (memory.ts) without its opening "Memory is off: " or "Memory is failing: " and its last full stop. None while
  // memory is setting up or on, nor while it closes, which it does only as the window is left.
  const offReason = (m: WindowMemory | undefined): string | undefined => {
    const s: MemoryState = m?.service.state ?? { is: "switched off" };
    if (s.is === "switched off") return m?.off === "settings" ? MEMORY_WORDS.settings : MEMORY_WORDS.flag;
    if (s.is === "not set up" && s.reason === undefined) return MEMORY_WORDS.notSetUp;
    if (s.is === "not set up" || s.is === "off" || s.is === "failing")
      return s.reason!.replace(/^Memory is (off|failing): /, "").replace(/\.$/, "");
    return undefined;
  };
  // /memory: whether memory is on and which palace, the hub's state (Tachikoma's own palace only: starting while its
  // ready environment joins, running, not answering while it fails), the counts, or why it is off; then the unsaved
  // turns, when there are any. The counts are entries, by step 18's count (mempalace_list_drawers' total, not the
  // pieces mempalace_list_rooms counts), this project's room and the lessons'; a turn saved in parts counts as that
  // many (Q26), so they are not saved turns (step 14). A palace that cannot count, or a count that fails, leaves the
  // line out. Unsaved turns are turns, from the saver's queue (step 22), a turn with some of its parts in counting as
  // one.
  const memoryShown = async () => {
    const m = ui.memory;
    const s = m?.service.state;
    const own = m?.choice === "own";
    const lines: string[] = [];
    if (m && s && (s.is === "on" || s.is === "failing" || (s.is === "setting up" && own && m.ready()))) {
      const which = typeof m.choice === "object" ? MEMORY_WORDS.use(m.choice.use) : MEMORY_WORDS.own(m.palace);
      lines.push(visible(which, { tabs: true }));
      const hub = s.is === "on" ? "running" : s.is === "failing" ? "not answering" : "starting";
      if (own) lines.push(MEMORY_WORDS.hub(hub));
      if (s.is === "on") lines.push(...(await counts(m)));
    } else if (s?.is === "setting up") lines.push(MEMORY_WORDS.settingUp);
    else {
      const reason = offReason(m);
      if (reason !== undefined) lines.push(MEMORY_WORDS.off(visible(reason, { tabs: true })));
    }
    if (m?.saver?.unsaved) lines.push(MEMORY_WORDS.unsaved(m.saver.unsaved));
    fns.say(...lines.map(gray));
  };
  const counts = async (m: WindowMemory): Promise<string[]> => {
    const palace = m.service.palace;
    if (!palace?.offers.counts) return [];
    const count = (room: string) => palace.entries(room, m.limits.count);
    const [here, lessons] = await Promise.all([count(m.room), count(LESSONS)]);
    if (here.is !== "counted" || lessons.is !== "counted") return [];
    return [MEMORY_WORDS.counts(here.entries, lessons.entries)];
  };
  // /memory setup: the first-use question again, as the window's own yes or no, once "Don't ask again" is cleared, and
  // on yes the set-up in the background, as the launch's Yes; so too after an install that failed in this launch, its
  // environment not ready (the user's choice at step 28, "Try again now"). Without uv, the design's line in its place.
  // Nothing to set up when switched off, with the user's own MemPalace, or on; otherwise, as while an install runs or
  // once a set-up memory's hub failed, it says what /memory says (the user's choice at step 28's review).
  const memorySetup = async () => {
    const m = ui.memory;
    if (!m || m.choice === "off") return fns.say(gray(MEMORY_WORDS.switchedOff(offReason(m)!)));
    if (typeof m.choice === "object") return fns.say(gray(MEMORY_WORDS.nothingToSetUp(visible(m.choice.use))));
    const s = m.service.state;
    if (s.is === "on") return fns.say(gray(MEMORY_WORDS.already));
    if (s.is !== "not set up" && !(s.is === "off" && !m.ready())) return memoryShown();
    try {
      m.clearDontAsk();
    } catch {
      // kept: the next launch does not ask, as before
    }
    if (!m.uv()) return fns.say({ text: NO_UV, color: "error" });
    const question = MEMORY_WORDS.question.replace(/\?$/, ""); // the window's question puts its own after it
    if (!(await (ui.asking.current?.(question, undefined, undefined, true) ?? false))) return;
    fns.say(gray(MEMORY_WORDS.settingUpNow));
    m.setUp();
  };
  // /index (release 11 plan, step 19; the design, "What the user sees" and "Where the index lives"), in search's
  // words (words.ts): records a yes for the installed encoder, installs if needed and builds, or refreshes a matching
  // index as session start does (the user's Q8); after a saved no, a failed install or a model that could not be
  // loaded too. Its first line names what starts, from what is published and installed as it is typed; once the index
  // is ready it says so, and the session offers SearchCode from its next request (step 15). A missing uv, which the
  // service says without an error row, it says. Then the indexes whose project folder is gone are listed and, on the
  // window's own yes, removed (leftovers.ts), each one kept said with its reason.
  const index = async (words: string[]) => {
    if (words.length) return fns.say({ text: SEARCH_WORDS.usage, color: "error" });
    const s = ui.searchService;
    const data = ui.searchData;
    if (!s || data === undefined || s.state.is === "switched off") return fns.say(gray(SEARCH_WORDS.switchedOff));
    const ready = isInstalled(searchPaths(data));
    // The service's own index folder, named as the session started (the user's choice after the CI failures).
    const { record } = await published(s.index, ready);
    const kind = record.state === "matches" ? "refresh" : record.state === "nothing" ? "build" : "rebuild";
    const working = (state: SearchState) =>
      state.is === "installing" || state.is === "starting" || state.is === "building";
    const started = s.approve();
    if (started === "already") fns.say(gray(SEARCH_WORDS.already));
    if (started === "started") fns.say(gray(SEARCH_WORDS.started(kind, ready === null)));
    // Once what it started, or a build it found running (step 19's review, the user's choice), ends.
    if (started === "started" || (started === "already" && working(s.state))) {
      const done = (state: SearchState) => {
        if (working(state)) return;
        ui.bus.off("search", done);
        if (state.is === "ready") ui.bus.emit("note", SEARCH_WORDS.ready);
        else if (state.is === "off" && state.reason === SEARCH_WORDS.noUv) ui.bus.emit("note", SEARCH_WORDS.noUv);
      };
      ui.bus.on("search", done);
    }
    if (started === "closed") return;
    const gone = await leftovers(data);
    if (!gone.length) return;
    fns.say(...[SEARCH_WORDS.goneHeading, ...gone.map((l) => visible(l.project, { tabs: true }))].map(gray));
    // The window's question puts its own after it.
    const question = SEARCH_WORDS.removeGone(gone.length).replace(/\?$/, "");
    if (!(await (ui.asking.current?.(question, undefined, undefined, true) ?? false))) return;
    const outcomes = await removeLeftovers(gone, { data });
    const removed = outcomes.filter((o) => o.is === "removed").length;
    const kept = outcomes.flatMap(({ leftover, is }) => {
      const project = visible(leftover.project, { tabs: true });
      if (is === "in use") return [SEARCH_WORDS.keptInUse(project)];
      if (is === "cannot tell") return [SEARCH_WORDS.keptUnsure(project)]; // the user's answer to step 19's Q3
      return is === "back" ? [SEARCH_WORDS.keptBack(project)] : [];
    });
    const lines = [...(removed ? [SEARCH_WORDS.removed(removed)] : []), ...kept];
    if (lines.length) fns.say(...lines.map(gray));
  };
  // /lesson <text>: stored as record_lesson stores it (step 23), in the lessons' room under its label, a repeat of a
  // lesson already held not added and a text over MemPalace's longest entry refused, in the tool's lines. Not while
  // memory is not on, saying why; a request the palace did not answer, refused or failed says so in the tool's words.
  const lesson = async (text: string) => {
    if (!text) return fns.say({ text: MEMORY_WORDS.lessonUsage, color: "error" });
    if ([...text].length > LONGEST_ENTRY) return fns.say({ text: LESSON_TOO_LONG, color: "error" });
    const m = ui.memory;
    const palace = m?.service.on() ? m.service.palace : undefined;
    const notRecorded = (why: string) =>
      fns.say({ text: MEMORY_WORDS.notRecorded(visible(why, { tabs: true })), color: "error" });
    const off = offReason(m);
    if (!m || !palace) return notRecorded(off === undefined ? NOT_READY : `${off}.`);
    const r = await palace.add(LESSONS, lessonLabel(m.room), text, m.limits.add);
    if (r.is === "added") return fns.say(gray(MEMORY_WORDS.recorded));
    if (r.is === "already there") return fns.say(gray(HELD));
    const now = offReason(m); // memory may have changed meanwhile
    if (now !== undefined) return notRecorded(`${now}.`);
    notRecorded(
      r.is === "timed out" ? late(m.limits.add)
      : r.is === "refused" ? refused(r.reason)
      : r.is === "failed" ? failed(r.reason)
      : OFF,
    );
  };
  const closePicker = () => {
    ui.listOpen.current = false;
    ui.setPicker(null);
    fns.next();
  };
  // Leaving the session (/exit, and Ctrl-C or Ctrl-D twice): Ink ends, as ever. No turn runs then, as /exit waits for it in
  // the queue and the exit keys do nothing during one (keyRouting.ts), so only the subagents and commands are stopped, first, in every
  // mode. In copy mode the box is stopped next, and once Docker reports it gone the review (Review.tsx) opens in the App's
  // place, Ink still mounted, under the lock beside the copy's folder, so two reviews of one copy take turns; its lines are
  // handed back, to print once Ink has ended (release 7 plan, Task 21). From the first step the App's own keys, pastes
  // and mouse are off (phase.ts, review), and nothing more starts. A view printed out comes back first, so the review
  // can draw. A copy with nothing to review is removed instead, its line printed (choice 121; copies.ts, dropIfNothing).
  // Then, in every mode, SessionEnd fires (endSession, below) before Ink ends (release 8b plan, Task 10). Then, in copy
  // mode after a review that applied something, search's index is refreshed and waited for (refreshed, below; release
  // 11 plan, step 17). Then long-term memory closes, its lesson requests cancelled, the saver's last chance given and
  // the hub left (8d plan, step 27; Q16); a failure there ends nothing more. Then search closes, its process stopped
  // (the design, "Quitting"), in every mode.
  // The budget's stop of the tasks not yet settled, a kill in the box among them, is waited for before all of it, the
  // window already leaving so its keys are off, and nothing said (release 12a plan, step 20): only then are the tasks
  // closed and the box stopped, so the stop's records stand and no kill races the box's removal. A stop that went wrong
  // has said so (W44, App.tsx), and the close goes on. A second close meanwhile, Ctrl-C, the one key read while the
  // window is leaving, closes without waiting, saying nothing more, so a kill that never settles cannot hold the window
  // open (step 20's review, answers.md item 45; keyRouting.ts, onInput).
  // A writer's merge (release 12b plan, step 21): a spending stop cancels none, so the budget's stop waits for each; the
  // close cancels every merge still deciding, waiting for its lock or checking before it waits for that stop, so an open
  // merge question cannot hold the window open. Once the tasks are closed, every writer still ending is waited for, one
  // writing its merge said with W77 (Tasks, finishing), before copy mode's review or the exit. A second close meanwhile,
  // Ctrl-C, cuts that wait too, through the same cut as the budget's (step 21's review; answers.md, answer 60): the
  // window leaves as -p's second Ctrl-C does, and a write cut off so is found and undone at the next launch, before its
  // sandbox is set up, as a crash's is (release 12b plan, step 31; writerCopy.ts, recoverWriters). The writers' copies
  // left are settled once the window has ended and every writer with it (cli.tsx, endWriters).
  // While a loop holds the foreground /exit is read at once (readAtOnce), so its turn, its check or what it lets go first may
  // run: that is stopped first of all, and the loop waited for with the writers, so that its last line is said and no box
  // goes while a check's kill runs (release 13a plan, part 2c, piece 7). A timer loop ends with its round, a writer, or at
  // once in its wait (piece 11).
  const leave = () => {
    if (ui.leaving.current) return;
    ui.leaving.current = true;
    const loop = ui.loops.current?.running !== undefined;
    ui.loops.current?.stop("closing");
    if (ui.foreground.held) ui.abort.current?.abort(); // a model pick's work too, which the loop only waits for
    ui.foreground.wake(); // a loop asleep in the foreground hears of it
    clearTimeout(ui.idleWait.current); // the window is closing: no idle_prompt (idle, above)
    ui.settingsStop.current?.(); // nor a settings change a ConfigChange hook decides, under way or later (liveEdits.ts)
    const stopping = ui.budget?.stopping();
    if (!stopping) return closeAll(loop);
    ui.tasks.cancelMerges();
    ui.rerender((n) => n + 1);
    const cut = new Promise<void>((resolve) => (ui.budgetWait.current = resolve));
    void Promise.race([stopping.then(() => true, () => true), cut]).then((ended) => {
      ui.budgetWait.current = null;
      closeAll(loop && ended === true);
    });
  };
  // `loop`: whether it waits for the loop that ran as the window began to leave, not once a second close has cut the wait
  // before this one.
  const closeAll = (loop: boolean) => {
    ui.tasks.close(); // commands too, unrecorded, so a resume reports them (background commands plan, choice 29, the user's)
    ui.rerender((n) => n + 1);
    const c = ui.copy;
    const cut = new Promise<void>((resolve) => (ui.budgetWait.current = resolve));
    // Its last line drawn before Ink ends, as SessionEnd's are (endSession, below).
    const finishing = ui.tasks.finishing();
    const looped = loop && Promise.all([finishing, ui.foreground.over]).then(() => new Promise((resolve) => setTimeout(resolve, 0)));
    void Promise.race([Promise.all([finishing, looped]), cut])
      .then(() => {
        ui.budgetWait.current = null;
        return c ? review(c) : false;
      })
      .then(async (applied) => {
        await endSession();
        if (applied) await refreshed();
      })
      .then(() => ui.closeMemory?.().catch(() => {}))
      .then(() => ui.searchService?.close().catch(() => {}))
      .finally(() => ui.exit());
  };
  // Copy mode's refresh as the user leaves (release 11 plan, step 17; 2b items 16 and 38): the index follows the real
  // folder, so after a review that applied something to it search is asked for a refresh, after the session's end, so
  // it sees what SessionEnd's hooks wrote, and the window waits for it (Search, settle), saying so with the review gone
  // from the screen. Ctrl-C, the one key read then, cuts the wait (keyRouting.ts, onInput; the user's Q9 (i)); a
  // refresh that waits for another window's build lock is not waited for (Q9 (ii)). Whether it waits is read from
  // settle() itself, done at once when it has nothing to wait for, as at the end of -p (cli.tsx). During this window's
  // own build nothing is asked or waited for: the close stops it, as before, and it indexes the change when it next
  // runs (the step 17 review, the user's choice).
  const refreshed = async () => {
    const s = ui.searchService;
    if (!s || s.buildRunning()) return;
    s.refresh();
    ui.refreshWait.current = new AbortController();
    const settling = s.settle(ui.refreshWait.current.signal);
    if ((await Promise.race([settling, Promise.resolve("waiting")])) !== "waiting") return;
    ui.leavingLine.current = SEARCH_WORDS.exitWait;
    ui.setReviewing(null);
    ui.rerender((n) => n + 1);
    await settling;
  };
  // SessionEnd as the user leaves, once copy mode's review is done: the screen stays as it is meanwhile, its keys off
  // (phase.ts, review), and its hooks have 1.5 s, or a hook's own longer timeout up to 60 s (hooks.ts). Its lines are said
  // in the window as any hook's are. Where the window cannot show them, in full screen, which takes them away with the
  // second screen, and in copy mode, whose review or leaving line is drawn in place of everything, they are handed back
  // too, the same words escaped as hook lines are, to print once Ink has ended, so none is lost (approved by the user,
  // 2026-11-09; Task 10's spec review).
  const endSession = async () => {
    const said: string[] = [];
    // As App.tsx's onError draws a hook's failure, the line alone; the window shows a hook's note so too (Task 12).
    const onError = (e: ErrorEvent) => void (e.kind === "hook" && e.attempted === "SessionEnd hook" && said.push(`✗ ${e.message}`));
    const onNote = (line: string) => void (line.startsWith("SessionEnd hook: ") && said.push(line));
    ui.bus.on("error", onError);
    ui.bus.on("hook-note", onNote);
    try {
      await ui.session.end("prompt_input_exit");
    } catch {
      // Only a listener of its lines that throws gets here; the window closes all the same.
    } finally {
      ui.bus.off("error", onError);
      ui.bus.off("hook-note", onNote);
    }
    if (!said.length) return;
    if (ui.fullNow.current || ui.copy) ui.leftLines?.(said.map((l) => visible(l, { tabs: true })));
    // In plain classic mode they stay in the terminal: React commits them before Ink ends, as /screen waits for it
    // (handover.tsx).
    else await new Promise((resolve) => setTimeout(resolve, 0));
  };
  // Copy mode's part of leaving (leave, above), true when the review applied something (copies.ts, appliedSomething;
  // release 11 plan, step 17, part A). Its failures are its own lines, so it never rejects.
  const review = (c: NonNullable<UI["copy"]>) =>
    (async () => {
      await fns.comeBack();
      if (!(await c.stop())) return c.ended([NOT_GONE, kept(c.copy.session)]);
      return withLock(copyLock(c.copy.folder), async () => {
        // Nothing to review: no review, and the copy is removed (choice 121), before git's settings are read, as they
        // only matter to a review.
        const read = await dropIfNothing(c.copy, (line) => {
          ui.leavingLine.current = line;
          ui.rerender((n) => n + 1);
        }, c.remove);
        if (typeof read === "string") return c.ended([read]);
        // Without git's settings a hooks folder they name is not marked protected, so a file in it could be applied
        // unseen: no review, and the copy is kept (Task 21's review).
        let protection: Protection;
        try {
          protection = await c.protection();
        } catch (err) {
          return c.ended([visible(reviewUnopened(errorText(err))), kept(c.copy.session)]);
        }
        const end = await new Promise<ReviewEnd>((onEnd) => ui.setReviewing({ protection, onEnd, read }));
        c.ended(end.lines);
        return appliedSomething(end.outcomes);
      });
    })()
      .catch((err) => c.ended([visible(errorText(err)), kept(c.copy.session)]))
      .then((applied) => applied === true);
  // /clear, /resume and /branch are refused while a subagent or a background command runs, so no answer or ending can
  // arrive in the wrong session (release 8a design, "Resuming"; background commands design, confirmed); during a turn
  // they wait in the queue, as every command does. Null when none runs. While a loop holds the foreground they are refused
  // until it has ended, as its conversation is this one (N10; the user's choice, 2026-12-25; answers.md item 347).
  const stillRunning = (command: string): Line | null => {
    if (ui.foreground.held) return { text: `${command} waits until the loop has ended; /loop stop ends it.`, color: "error" };
    const ids = ui.tasks.all.filter((t) => t.state === "running" || t.state === "waiting").map((t) => t.id).join(", ");
    return ids ? { text: `${command} waits until no subagent or command is running: ${ids} still running. /tasks stop stops them.`, color: "error" } : null;
  };
  // The window takes another session (release 8a plan, choice 15): the last one's shown calls, to-do list, answers and
  // tool line go, and the gauge's context, 0 until the next request. The tasks' waiting text is dropped: an answer
  // that wakes the lead was read in a turn of its own before this command ran (next), so what is left is a stopped
  // task's note, which belongs to the last conversation. The conversation is loaded first: a load refused, as one is
  // while a turn runs (a prompt read with /resume in one read of the terminal starts its turn under the list), lets the
  // next session go and leaves the turn's state as it was. Then the last session is let go, and the conversation drawn
  // as the launch draws a resumed one, and its lines said, so a saving failure the load reports comes first (Task 7). The
  // window's sandbox carries on: a copy-mode box is not started afresh, so its review at exit covers both sessions'
  // changes (Task 7). Another conversation's finished subagents leave /tasks and the panel. A branch is the same
  // conversation, so it keeps them, its waiting text, shown calls, to-do list, answers and gauge, and is not drawn again
  // (release 8a final review, user, 2026-11-07: "Clear them", "Drop the reprint", "Keep them too"). The session left ends
  // first, with SessionEnd's `end` reason, and the one opened starts last, with SessionStart's `start` source, once its saved
  // lead leads (release 8b plan, Task 10 and choice 18). Meanwhile what is typed waits in the queue (`working`, set by the
  // callers), as during a turn.
  // While SessionEnd's hooks run the working line shows, and Esc, or Ctrl-C, stops them through its own signal, as it stops
  // a turn, and the switch goes ahead (the user's choice, 2026-11-09: "Esc stops it").
  const switchTo = async (next: Opened, lines: Line[], how: { end: "clear" | "resume" | "other"; start: "clear" | "resume" | "fork"; lead?: Provider }) => {
    const branched = how.start === "fork";
    const shown = ui.session.ends(how.end);
    let signal: AbortSignal | undefined;
    if (shown) {
      signal = (ui.abort.current = new AbortController()).signal;
      ui.doing.current = { label: "Working", at: Date.now(), from: null };
      ui.setNow(ui.doing.current.at);
      ui.setBusy(true);
    }
    try {
      await ui.session.end(how.end, signal);
      ui.session.load(next.conversation, { keepRuns: branched }); // a branch keeps its hook runs too (the user, 2026-11-10)
    } catch (err) {
      next.release();
      throw err;
    } finally {
      if (shown) ui.setBusy(false);
    }
    ui.saved.switched(next);
    if (!branched) {
      ui.tasks.take();
      ui.tasks.forgetFinished();
      ui.calls.current = [];
      ui.summary.current = null;
      ui.todos.current = { items: [], hidden: false };
      ui.answered.current.clear();
      ui.stats.context = 0;
    }
    // Folded by the window's rules, the session's asked calls now the loaded conversation's (release 8c plan, Task 15),
    // its replies' markdown laid out for the columns their text has now, as a live reply's (TUI design pass, Task 16).
    const width = textWidth(ui.frame.current.columns, ui.fullNow.current);
    fns.say(...(branched ? [] : conversationLines(next.conversation.messages, ui.run.options, width)), ...lines);
    ui.rerender((n) => n + 1);
    if (how.lead) {
      ui.waiting.current.lead = undefined; // it wins over a lead the settings file set meanwhile, as a /lead typed then would
      // PostModelSwitch as "resume", worked out once the conversation is loaded and the status line's number set to 0
      // ("Resume size"), so its text is the resumed conversation's (release 8e plan, step 14).
      ui.session.setLead(how.lead, switched(how.lead, "resume", null));
    }
    ui.session.start(how.start);
  };
  // /clear: a new session, with the same lead and mode, its system prompt built afresh (design, "Resuming"). Its files fire
  // InstructionsLoaded as session_start once the new conversation is loaded (release 8e plan, step 15).
  const startFresh = async () => {
    const fresh = await ui.session.freshSystem();
    await switchTo(
      ui.saved.fresh(ui.session.lead.id, fresh),
      [gray("Started a new session; the last one is kept (tachi --resume lists it).")],
      { end: "clear", start: "clear" },
    );
    ui.session.instructionsLoaded(fresh.files, "session_start");
  };
  // /resume: the folder's other saved sessions, in the list `tachi -r` shows (choice 14). True when it opened, holding the
  // queue until a pick or Esc, as the model list does.
  const resume = (): boolean | void => {
    const rows = listSessions(ui.saved.dir, { print: false }).filter((r) => r.id !== ui.session.id);
    if (!rows.length) return fns.say(gray(SESSION_WORDS.noOther));
    ui.listOpen.current = true;
    ui.foreground.changes.add("/resume"); // until the pick's work is over (pickSession), or the list closes
    ui.setSessions({ rows, now: Date.now() });
    return true;
  };
  // A pick opens the session as the launch opens it, a copy when another window holds it (Task 6); one that cannot be
  // read or copied is said in red, and the window stays in its session (design, "When something goes wrong"). It leads
  // with its saved lead, switched to as /lead switches, once its conversation is loaded; one that cannot be made leaves
  // the window's leading, with the launch's line (user, 2026-11-06: "The session's saved lead"); so does one a dollar
  // limit standing alone could not count, with W23 in that line's place (release 12a plan, step 21), and a free one during
  // a loop with that limit alone, with W56 there (release 13a plan, part 2c, piece 13).
  const pickSession = async (id: string) => {
    ui.listOpen.current = false;
    ui.setSessions(null);
    ui.view.current = FOLLOWING; // what it says is asked for, as the model list's pick says (pick, above)
    // While SessionEnd's hooks run (switchTo), what is typed waits in the queue. A turn started under the list holds it
    // already, and is left alone: the switch is refused (Session.end).
    const hold = !ui.working.current;
    if (hold) ui.working.current = true;
    try {
      const now = ui.session.lead.id;
      let made: Provider | undefined;
      let gone: string | undefined;
      const next = ui.saved.resume(id, (saved) => {
        if (saved === now) return now;
        let lead: Provider;
        try {
          lead = fns.make(saved);
        } catch (err) {
          gone = leadGone(saved, err, now);
          return now;
        }
        const unpriced = unpricedWith(ui, lead.id);
        if (unpriced !== undefined) {
          gone = notLead(unpriced);
          return now;
        }
        if (freeUnderCostAlone(ui, lead.id)) {
          gone = localNotLead(visible(lead.id));
          return now;
        }
        made = lead;
        return saved;
      });
      // Its red line a block of its own, as a command's output is (TUI design pass, Task 3's code review); a conversation
      // opened brings its own blocks, and its resume lines are one under it, as after -c or -r (the whole PR's review). A
      // pick runs with no command's mark on (perform's ended with the list's opening), so the gap is not doubled.
      if ("problem" in next) fns.say({ text: next.problem, color: "error", block: true });
      else {
        // Its interrupted restores after its lines, as the launch says them (release 9 plan, step 18; Q17 (a)).
        const interrupted = next.interrupted.map((text) => ({ text }));
        const lines = asBlock([...next.lines, ...interrupted, ...(gone ? [{ text: gone }] : [])].map((l) => ({ ...l, color: "muted" as const })));
        await switchTo(next, lines, { end: "resume", start: "resume", ...(made ? { lead: made } : {}) });
        opened(next);
      }
    } catch (err) {
      fns.say({ text: errorText(err), color: "error", block: true });
    } finally {
      ui.foreground.changes.delete("/resume");
      if (hold) ui.working.current = false;
    }
    fns.next();
  };
  const closeSessions = () => {
    ui.listOpen.current = false;
    ui.foreground.changes.delete("/resume");
    ui.setSessions(null);
    fns.next();
  };
  // /branch [name]: a copy of this session, named, which the window carries on in (design, "Names, branches and export").
  // Without a name it takes the first prompt's first line, as the resume line names a session. A session with no
  // prompt has nothing to copy, and one whose saving stopped would leave out what came after.
  const branch = async (name: string) => {
    const first = ui.session.prompts[0]?.split(/\r?\n/)[0];
    if (!first) return fns.say(gray(SESSION_WORDS.nothingToBranch));
    if (!ui.session.transcript || ui.session.transcript.failed !== null) return fns.say({ text: SESSION_WORDS.unsaved("/branch"), color: "error" });
    const original = ui.session.id;
    const named = name || first;
    const next = ui.saved.branch(original, ui.session.lead.id, named);
    if ("problem" in next) return fns.say({ text: next.problem, color: "error" });
    // An interrupted restore the copy carries is said under the "Branched" line (release 9 plan, step 18; Q17 (a)).
    const branched = gray(`Branched: this window is now ${named}; the original is kept as ${original}.`);
    await switchTo(next, [branched, ...next.interrupted.map(gray)], { end: "other", start: "fork" });
    opened(next, original);
  };
  // After /resume or /branch has switched to `next` (release 9 plan, step 18): its interrupted restores, said with its
  // lines, are marked said at once in its own file (Q17 (a)). When it has one, the leftovers of its swaps still in
  // flight in this window's place are cleared through the workspace, as the launch clears them (cli.tsx), and the
  // session is handed the clean-up, which Restore code waits for and Esc can stop (the user's answer to step 18's open
  // question), beside any still running (step 18's review, the user's choice). /branch's copy holds no restores of its
  // own, so it is given the `original`, whose leftovers here are cleared too (the same review; clilib.ts, tidyOpened);
  // it is this window's own session, so no lock is taken for it. A folder already being tidied in this window reuses
  // that clean-up (step 18's round 3 re-check, the user's choice).
  const opened = (next: Opened, original?: string) => {
    next.shown();
    const place = ui.saved.place;
    if (place === undefined) return;
    const { dir, tidying: running, locked } = ui.saved;
    const tidy = tidyOpened(next, { dir, place, workspace: ui.workspace, running, ...(original !== undefined && { original }), ...(locked && { locked }) });
    if (tidy) ui.session.addLeftovers(tidy);
  };
  // /rename <name> names this session in its transcript, as the lists then show it (design, "Names, branches and export").
  const rename = (name: string) => {
    if (!name) return fns.say({ text: "Usage: /rename <name>", color: "error" });
    const t = ui.session.transcript;
    t?.write({ t: "name", name });
    fns.say(!t || t.failed !== null ? { text: SESSION_WORDS.unsaved("/rename"), color: "error" } : gray(`Session named ${name}.`));
  };
  // /export [file]: the conversation as text (core/exportText.ts), a reply saved without its lead headed by the one leading
  // now. To a file, from the project folder, made with `wx` so one already there is never written over (release 8a plan,
  // choice 27); alone, to the clipboard, whose own failure line follows in the hint row as a selection's copy's does
  // (clipboard.ts).
  const exportTo = async (file: string) => {
    const text = exportText(ui.session.messages, ui.session.lead.id);
    if (!file) {
      ui.board.current!.copy(text);
      return fns.say(gray(`Copied the conversation (${characters(text)} characters).`));
    }
    // A name in matching quotes, as a dropped path comes, is taken out of them: on Windows only ", as an apostrophe is
    // part of a name there (clipboard.ts, unquoted).
    const to = path.resolve(ui.root, unquoted(file, process.platform === "win32"));
    const there = () => fns.say({ text: `${to} already exists; nothing was written.`, color: "error" });
    try {
      // A link at the name counts as a file there: on Windows `wx` follows one, a junction to a missing folder making
      // that folder (Task 8's quality review). Links in the folders above are a known limit. Not sync, so a share that
      // does not answer holds no key.
      const taken = await lstat(to).catch((e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") return undefined;
        throw e;
      });
      if (taken) return there();
      await writeFile(to, text, { flag: "wx" });
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === "EEXIST") return there();
      // Node's code and words, without the path they end with, as the line names the file already.
      const why = e.syscall && e.path ? e.message.replace(`, ${e.syscall} '${e.path}'`, "") : errorText(err);
      return fns.say({ text: EXPORT_WORDS.unwritten(to, why), color: "error" });
    }
    fns.say(gray(`Exported to ${to}.`));
  };
  return {
    submit, next, recordToOpen, perform, tasksCommand, recordOf, pick, closePicker, leave, stillRunning, startFresh, resume, readAtOnce,
    pickSession, closeSessions, branch, rename, exportTo, mcpAction, closeMcp, between, switchHooked, switchAllowed,
    recordPrinted, sendParts, goesNext, sendRound, loopDoing, hold, typable,
  };
};

// Why what the MCP servers supply for a prompt was not got: its red line, and whether the grey line saying the words are
// back follows it (supply, above).
type Refused = { line: string; said: boolean };

// The item `typed` names: by its key in the same letter case first, then in any (Task 13's fix round).
const named = <T>(items: T[], typed: string, key: (t: T) => string): T | undefined =>
  items.find((t) => key(t) === typed) ?? items.find((t) => key(t).toLowerCase() === typed.toLowerCase());

// A prompt command's words as its arguments (release 8c plan, choice 31): split at blanks, each word the next argument's,
// the last argument taking the rest as typed, line breaks and all; or the first needed one that is not given.
function argumentsOf(prompt: Prompt, words: string): { args: Record<string, string> } | { missing: string } {
  const list = prompt.arguments ?? [];
  const args: Record<string, string> = {};
  let rest = words.trim();
  for (const [i, a] of list.entries()) {
    if (!rest) break;
    const word = i === list.length - 1 ? rest : /^\S+/.exec(rest)![0];
    args[a.name] = word;
    rest = rest.slice(word.length).trimStart();
  }
  const missing = list.find((a) => a.required && !Object.hasOwn(args, a.name));
  return missing ? { missing: missing.name } : { args };
}
