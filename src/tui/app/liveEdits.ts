import path from "node:path";
import { resolve } from "../../clilib.js";
import { BudgetRefusal } from "../../core/budget.js";
import { settingsHeld, settingStays, TIME_COUNTS_LIVE } from "../../core/budgetText.js";
import { localSettingStays } from "../../core/loopText.js";
import { visible } from "../../core/permissions.js";
import { errorText, type Provider } from "../../core/types.js";
import { KEYBINDINGS, type KeysLoaded } from "../../keybindings.js";
import { mergeServers } from "../../mcp/config.js";
import { serverLive } from "../../providers/localText.js";
import { switchFields } from "../../providers/switching.js";
import { NO_RULES } from "../../safety/rules.js";
import { rules } from "../../sandbox/sites.js";
import { SEARCH_WORDS } from "../../search/words.js";
import { hooksOf, type Loaded, SETTINGS, type Settings, settingsDir } from "../../settings.js";
import { WORKERS_LIVE } from "../../workers/claudeText.js";
import type { Fns } from "../App.js";
import { editorCommand } from "../external.js";
import { start as vimStart } from "../vim.js";
import { FROM, gray, LIVE, tokens } from "./constants.js";
import { freeUnderCostAlone, unpricedWith } from "./queue.js";
import type { UI } from "./state.js";

// Whether an entry's value is unchanged: a hook's matcher holds a RegExp, which JSON writes as {}, so it is compared by
// its text, or an edit of the expression alone would look like none (release 8b plan, Task 6's review).
const same = (a: unknown, b: unknown) => {
  const text = (v: unknown) => JSON.stringify(v, (_key, x: unknown) => (x instanceof RegExp ? { regex: x.source, flags: x.flags } : x));
  return text(a) === text(b);
};
// An entry's value as compared: the allowed sites as a set, so the same sites in another order are no change, and no
// list is the same as an empty one (8c-2b plan, Step 3's review). File copies as on or off, so no entry, which is on,
// is the same as true (release 9 plan, step 2's review, the user's choice). superpowers the same way (release 10 plan,
// step 7), and search (release 11 plan, step 16).
const compared = (s: Settings, key: (typeof LIVE)[number]) =>
  key === "allowedSites" ? (s.allowedSites ?? []).map(rules.siteText).sort()
  : key === "fileCheckpointingEnabled" ? s.fileCheckpointingEnabled !== false
  : key === "superpowers" ? s.superpowers !== false
  : key === "search" ? s.search !== false
  : s[key];
// What fixed an entry for this session, a flag or a variable, so an edit of it is left as that set it (onSettings).
// VISUAL and EDITOR come before the file's editor, as a flag comes before an entry (external.ts, editorCommand).
const fixedBy = (ui: UI, key: (typeof LIVE)[number]) =>
  key === "editor" ? (process.env.VISUAL ? "VISUAL" : process.env.EDITOR ? "EDITOR" : undefined) : ui.live?.given[key];
// The entries whose edit only says it takes effect at the next launch (applyEntry).
const NEXT_LAUNCH: readonly (typeof LIVE)[number][] = [
  "mode", "sandbox", "network", "judge", "allowedSites", "memory", "fileCheckpointingEnabled", "superpowers", "search",
  "theme", "timeLimitCounts", "workers", "llamaServer", "ollamaServer"];

// ConfigChange before a read of the settings file applies (release 8e plan, step 16; design, "Notification,
// InstructionsLoaded, ConfigChange"), `fns` the latest drawing's (App.tsx). Its hooks in force decide, sent the source and
// the file's path; a block keeps the whole read out, with its line, so the settings in force, the warnings said, the
// left-out rows and what the next read is compared with stay as they were. A broken read fires nothing, and neither
// does the watcher's first read unless it changes something in force (Q27): an entry that takes effect in this session,
// a warning or a left-out row; every later good read fires (Q16). One read is decided at a time: one made meanwhile
// waits, a newer one taking its place, and is decided once the one before has applied or been kept out, against what is
// in force by then. `leave`, as the window starts to close (queue.ts, leave), ends the hooks still deciding, as a stop
// ends a hook, and throws away the read being decided and the one waiting, saying nothing; a read after it that a hook
// would decide fires none and applies nothing, its grey line saying so (round 3), and one no hook decides applies at
// once, as before (Codex review of 8e, round 2, the user's choice). `stop`, at the window's close, does that and takes
// no read after it.
export const configChanges = (ui: UI, fns: () => Pick<Fns, "note" | "onSettings">) => {
  const file = path.join(settingsDir(ui.home), SETTINGS);
  const stopped = new AbortController();
  let closed = false;
  let first = true;
  let deciding = false;
  let waiting: { read: Loaded; first: boolean } | undefined;
  // The dangerous-command check counts only where the read tightens the rules in force, a rule added or a kind switched
  // back on, as a loosening waits for the next launch (applyEntry; step 16's review, the user).
  const tightens = (s: Settings) => {
    const [r, after] = [ui.rules.current, s.dangerousCommands ?? NO_RULES];
    return after.add.some((rule) => !r.add.includes(rule)) || r.off.some((kind) => !after.off.includes(kind));
  };
  const inForce = (read: Exclude<Loaded, { problem: string }>) =>
    !same(read.warnings, ui.warned.current) ||
    !same(read.hooksLeftOut ?? [], ui.hooks?.config.leftOut ?? []) ||
    LIVE.some((key) => !NEXT_LAUNCH.includes(key) && !fixedBy(ui, key) &&
      (key === "dangerousCommands" ? tightens(read.settings) : !same(compared(ui.fileNow.current, key), compared(read.settings, key))));
  const decide = async (read: Loaded) => {
    const c = await ui.hooks!
      .fire("ConfigChange", { source: "user_settings", file_path: file }, { match: "user_settings", outside: true, signal: stopped.signal })
      .catch((err: unknown) => {
        if (err instanceof BudgetRefusal) return err;
        throw err;
      });
    if (stopped.signal.aborted) return;
    ui.newEdit.current = true; // its lines are its own edit's, as the watcher's begin makes them (App.tsx)
    // Held by the budget (release 12a plan, step 18; answer 16): not applied, as when a hook blocks it, W54 said grey
    // through the same note with the budget's reason, and nothing kept for later; the next save is decided afresh.
    if (c instanceof BudgetRefusal) return fns().note(gray(settingsHeld(c.reason)));
    if (c.block === undefined) return fns().onSettings(read);
    // W7: none given, none said. A full stop after it unless it ends in one, as the switch's line (queue.ts).
    const reason = c.block ? `: ${c.block}${/[.!?]$/.test(c.block) ? "" : "."}` : ".";
    fns().note(gray(visible(`A ConfigChange hook stopped this settings change${reason}`, { tabs: true })));
  };
  const take = (read: Loaded, isFirst: boolean) => {
    const fires = !("problem" in read) && (!isFirst || inForce(read)) && (ui.hooks?.has("ConfigChange", "user_settings") ?? false);
    if (!fires) return fns().onSettings(read);
    // Leaving (leave, below): a line of its own, as a blocked change's (Codex review of 8e, round 3, the user's choice).
    if (stopped.signal.aborted) return fns().note(gray("This settings change was not applied, as the window is closing."));
    deciding = true;
    void decide(read)
      .catch((err) => {
        if (!stopped.signal.aborted) fns().note({ text: errorText(err), color: "error" });
      })
      .finally(() => {
        deciding = false;
        const next = waiting;
        waiting = undefined;
        if (next && !stopped.signal.aborted) take(next.read, next.first);
      });
  };
  const deliver = (read: Loaded) => {
    const isFirst = first;
    first = false;
    if (closed) return;
    // A broken read applies nothing, so its red line is said at once, never held behind a decision nor replaced (step
    // 16's review, the user).
    if ("problem" in read) return fns().onSettings(read);
    // Once leaving has started, none waits behind a stopped decision still ending: take says or applies it now (Codex
    // review of 8e, round 4, the user's choice).
    if (deciding && !stopped.signal.aborted) waiting = { read, first: isFirst };
    else take(read, isFirst);
  };
  const leave = () => {
    stopped.abort();
    waiting = undefined;
  };
  const stop = () => {
    closed = true;
    leave();
  };
  return { deliver, leave, stop };
};

export const liveEdits = (ui: UI, fns: Fns) => {
  // A live edit of the settings file (release 6 design, "Live edits"): a broken file keeps the last good settings
  // and says what is wrong; a warning is said once, while its entry stays; each entry the edit changed applies by the
  // design's table, or, given by a flag or variable at launch, stays as given. Removing an entry is a change to what
  // applies without it, the default, as resolve gives it with no flag nor variable.
  const onSettings = (read: Loaded) => {
    if ("problem" in read) return fns.note({ text: `${read.problem}; the last good settings still apply`, color: "error" });
    for (const w of read.warnings) if (!ui.warned.current.includes(w)) fns.note(gray(w));
    ui.warned.current = read.warnings;
    // /hooks's left-out rows follow the file, an edit of a left-out hook alone among them (release 8b plan, Task 12).
    if (ui.hooks) ui.hooks.set({ ...ui.hooks.config, leftOut: read.hooksLeftOut ?? [] });
    const before = ui.fileNow.current;
    ui.fileNow.current = read.settings;
    const now = resolve({}, {}, read.settings);
    for (const key of LIVE) {
      if (same(compared(before, key), compared(read.settings, key))) continue;
      const flag = fixedBy(ui, key);
      if (flag) fns.note(gray(`${SETTINGS}'s "${key}" was left as ${flag} set it for this session`));
      else fns.applyEntry(key, read.settings, now, before);
    }
    fns.next();
  };
  // The keys file, at launch and at each edit (release 6 plan, Task 11): its keys apply at once, `?` and the hints
  // following them. A broken file keeps the keys before it, the default ones until a good file is read, and says so;
  // each problem in an entry is said once, while it stays, as a settings warning is (choice 21).
  const onKeys = (read: KeysLoaded) => {
    if ("problem" in read) {
      return fns.note({ text: `${read.problem}; ${ui.keysRead.current ? "the last good keys still apply" : "the default keys apply"}`, color: "error" });
    }
    ui.keysRead.current = true;
    // After the launch, a question reads the launch's keys, whole (lookUp), so a shell command that rewrites the file
    // cannot make a key answer it (choice 32, which replaced choice 30's keepAnswers); a line says so when the edit
    // differs from them where they still apply, said as a problem is.
    let problems = read.problems;
    if (!ui.launched.current) ui.launchKeys.current = read.table;
    else if (read.table.heldBack(ui.launchKeys.current)) {
      problems = [...problems, `${KEYBINDINGS}: at a permission question the keys stay as at launch, and a key newly bound to switch the mode does nothing, until the next launch; the rest apply now`];
    }
    for (const p of problems) if (!ui.keysWarned.current.includes(p)) fns.note(gray(p));
    ui.keysWarned.current = problems;
    ui.setTable(read.table);
  };
  // A model the file names for `entry` that a dollar limit standing alone could not count (release 12a plan, step 21):
  // W24, red as the line for one that cannot be made, `was` the one kept; or a free one during a loop with that limit
  // alone, W57 (release 13a plan, part 2c, piece 13). True when it is refused.
  const priceless = (entry: "lead" | "worker" | "fallback", p: Provider, was: string) => {
    const unpriced = unpricedWith(ui, p.id);
    const free = unpriced === undefined && freeUnderCostAlone(ui, p.id);
    if (unpriced !== undefined) fns.note({ text: settingStays(entry, unpriced, was), color: "error" });
    if (free) fns.note({ text: localSettingStays(entry, visible(p.id), visible(was)), color: "error" });
    return unpriced !== undefined || free;
  };
  // One entry's new value, `s` the file's, `now` what applies (above) and `was` the file's before the edit, with its line.
  // A lead or a screen waits for next() (queue.ts). A model the file names that cannot be made is said, as at launch
  // (cli.tsx), and the one before is kept; so is one a dollar limit standing alone could not count (priceless).
  const applyEntry = (key: (typeof LIVE)[number], s: Settings, now: ReturnType<typeof resolve>, was: Settings) => {
    const line = (value: string) => fns.note(gray(`${key} is now ${value}${FROM}`));
    const model = (spec: string | undefined) => {
      if (!spec) return undefined; // an empty --fallback or --worker is none at launch too (cli.tsx)
      try {
        return fns.make(spec);
      } catch (err) {
        fns.note({ text: `${SETTINGS}: "${key}": ${errorText(err)}`, color: "error" });
        return null;
      }
    };
    if (key === "lead") {
      ui.waiting.current.lead = s.lead;
      // A session cannot be without a lead, so removing the entry keeps the one it has (the design's table).
      if (s.lead === undefined) fns.note(gray(`"lead" was removed from ${SETTINGS}; the lead stays ${ui.session.lead.id}`));
    } else if (key === "mode") {
      // A live edit never changes the mode, so a shell command the user allowed cannot rewrite the file to put the
      // session in project mode; Shift+Tab still does (plan, choice 32, the user's: "Pin at launch").
      fns.note(gray(`"mode" changes in ${SETTINGS} take effect at the next launch; the mode stays ${ui.perm.current}`));
    } else if (key === "sandbox" || key === "network" || key === "judge") {
      // These wait for the next launch too, with the same kind of line (release 7 design, "The modes"; plan, Task 7), so a
      // shell command the user allowed cannot rewrite the file to change where commands run or who judges them. A flag
      // that gave one at launch was said above, so the session's value is what the launch read in the file. Only the judge
      // is ever unset, and then the lead's model judges.
      const launched = resolve({}, {}, ui.live?.loaded.settings ?? {})[key] || "the lead's model";
      fns.note(gray(`"${key}" changes in ${SETTINGS} take effect at the next launch; it stays ${launched}`));
    } else if (key === "allowedSites") {
      // Read at the launch only, as network is (8c-2b plan, Step 3 and question 9; W3).
      fns.note(gray(`"allowedSites" changes in ${SETTINGS} take effect at the next launch`));
    } else if (key === "memory") {
      // Read at the launch only, with the same line (8d plan, step 15 and question Q20).
      fns.note(gray(`"memory" changes in ${SETTINGS} take effect at the next launch`));
    } else if (key === "timeLimitCounts") {
      // Read at the launch only, with W40 (release 12a plan, step 8; the plan's A11).
      fns.note(gray(TIME_COUNTS_LIVE));
    } else if (key === "workers") {
      // Read at the launch only, with W115 (release 12c plan, step 2).
      fns.note(gray(WORKERS_LIVE));
    } else if (key === "llamaServer" || key === "ollamaServer") {
      // Read at the launch only, with W115 (release 12c plan, step 20).
      fns.note(gray(serverLive(key === "llamaServer" ? "llamacpp" : "ollama")));
    } else if (key === "fileCheckpointingEnabled") {
      // Read at the launch only, with the same line (release 9 plan, step 2 and question Q3).
      fns.note(gray(`"fileCheckpointingEnabled" changes in ${SETTINGS} take effect at the next launch`));
    } else if (key === "superpowers") {
      // Read at the launch only, with the same line (release 10 plan, step 7 and question Q13).
      fns.note(gray(`"superpowers" changes in ${SETTINGS} take effect at the next launch`));
    } else if (key === "search") {
      // Read at the launch only, with the same line (release 11 plan, step 16).
      fns.note(gray(SEARCH_WORDS.nextLaunch));
    } else if (key === "theme") {
      // Read at the launch only (TUI design pass, Task 1), with the same line; auto unless the launch's file set it.
      fns.note(gray(`"theme" changes in ${SETTINGS} take effect at the next launch; it stays ${ui.live?.loaded.settings.theme ?? "auto"}`));
    } else if (key === "effort") {
      ui.effortNow.current = { effort: now.effort };
      ui.session.lead.setEffort?.(now.effort);
      // As at launch (cli.tsx, makeProvider), the fallback and the subagents' worker take it too.
      ui.session.fallback?.setEffort?.(now.effort);
      ui.tasks.worker.setEffort?.(now.effort);
      // And a skill's turn on an Anthropic model whose skill named no effort (release 10 plan, step 16's review).
      ui.session.effortChanged(now.effort);
      line(now.effort ?? "the model's default");
    } else if (key === "fallback") {
      const p = model(now.fallback);
      if (p === null || (p && priceless("fallback", p, ui.session.fallback?.id ?? "off"))) return;
      ui.session.setFallback(p);
      ui.tasks.setFallback(p); // subagents get the lead's fallback, as at launch (cli.tsx)
      line(p?.id ?? "off");
    } else if (key === "worker") {
      const p = model(now.worker);
      // The worker kept, for W24: the model leading when none is set (below), said as its line says it.
      const kept = ui.tasks.worker === ui.session.lead ? "the lead's model" : ui.tasks.worker.id;
      if (p === null || (p && priceless("worker", p, kept))) return;
      ui.tasks.setWorker(() => p ?? ui.session.lead); // without one, a subagent uses the model leading when it starts (cli.tsx)
      line(p?.id ?? "the lead's model");
    } else if (key === "maxTasks") {
      ui.tasks.setMax(now.maxTasks);
      line(String(now.maxTasks));
    } else if (key === "status") {
      ui.setSegments(now.segments);
      line(now.segments.join(", "));
    } else if (key === "screen") ui.waiting.current.screen = s.screen ?? "full"; // full unless asked for classic (clilib.ts, screenMode)
    else if (key === "editor") line(editorCommand(process.env, s.editor, process.platform)); // read again at each use (away)
    else if (key === "editorMode") fns.setVim(s.editorMode === "vim", FROM); // at once, as /vim (design's table)
    else if (key === "vimInsertModeRemaps") line(Object.keys(s.vimInsertModeRemaps ?? {}).join(", ") || "none");
    else if (key === "autoCompactWindow") {
      // As /autocompact sets it, for this window; removing the entry turns it off (queue.ts).
      ui.session.autoCompact = s.autoCompactWindow ?? null;
      line(s.autoCompactWindow === undefined ? "off" : tokens(s.autoCompactWindow));
    } else if (key === "dangerousCommands") {
      // Release 7 design, "Configurable": what the edit loosens, a kind switched off or a rule removed, gets a red warning
      // and waits for the next launch, so a command the user allowed cannot loosen the check by rewriting the file; what
      // it tightens, a rule added or a kind switched back on, gets a grey notice and applies at once.
      const [before, after] = [was.dangerousCommands ?? NO_RULES, s.dangerousCommands ?? NO_RULES];
      const check = `${SETTINGS}: dangerous-command check:`;
      const loosened = (what: string) =>
        fns.note({ text: `${check} ${what}; in auto and never, those commands will run without the check. Takes effect at the next launch.`, color: "error" });
      for (const kind of after.off) if (!before.off.includes(kind)) loosened(`"${kind}" switched off`);
      for (const rule of before.add) if (!after.add.includes(rule)) loosened(`your rule "${rule}" removed`);
      const r = ui.rules.current;
      for (const rule of after.add) if (!before.add.includes(rule)) fns.note(gray(`${check} rule "${rule}" added; it applies now.`));
      // A kind switched off in this session was still checked, as that waited, so switching it back on says nothing.
      for (const kind of r.off) if (!after.off.includes(kind)) fns.note(gray(`${check} "${kind}" switched back on; it applies now.`));
      ui.rules.current = { add: [...new Set([...r.add, ...after.add])], off: r.off.filter((kind) => after.off.includes(kind)) };
      ui.onRules(ui.rules.current);
    } else if (key === "hooks" || key === "disableAllHooks") {
      // From the next event, a hook already running finishing as it started (release 8b design, "What the user sees":
      // "Live, with a line"). The two entries make one set of hooks, so an edit of both says its line once: the second
      // finds the hooks already set. The left-out rows are the edit's, set in onSettings before this.
      const h = ui.hooks;
      if (!h) return;
      const next = hooksOf(s, h.config.leftOut);
      if (same(h.config.hooks, next.hooks) && h.config.off === next.off) return;
      h.set(next);
      const events = new Set(next.hooks.map((x) => x.event)).size;
      const n = next.hooks.length;
      fns.note(
        gray(
          next.off
            ? "Hooks changed: all off (disableAllHooks)."
            : n
              ? `Hooks changed: ${n} hook${n === 1 ? "" : "s"} at ${events} event${events === 1 ? "" : "s"}.`
              : "Hooks changed: none in force.",
        ),
      );
    } else if (key === "mcpServers") {
      // Release 8c plan, Task 10: only the servers whose entries the edit changed restart, the user's entry winning a
      // name .mcp.json gives too, as at launch (cli.tsx); .mcp.json is read at the launch only (Task 2). Trust and
      // alwaysLoad apply from the next call, restarting nothing (choice 16), so their edit has no line.
      const m = ui.mcp;
      if (!m) return;
      const { restarted, added, removed } = m.servers.set(mergeServers(s.mcpServers ?? [], m.project));
      const parts = [...restarted.map((n) => `${visible(n)} restarted`), ...added.map((n) => `${visible(n)} added`), ...removed.map((n) => `${visible(n)} removed`)];
      if (parts.length) fns.note(gray(`MCP servers changed: ${parts.join(", ")}.`));
    } else {
      // scrollSpeed. The wheel's carried fraction is in the old speed's units, so the new one starts with none (review
      // fixes plan, fix 6).
      ui.setSpeed(now.speed);
      ui.wheel.current = 0;
      line(String(now.speed));
    }
  };
  // The lead the file names, as /lead sets it, its line saying where it came from (onLead, App.tsx). When PreModelSwitch's
  // hooks decide it (queue.ts, switchHooked), they do first, between turns as /lead's shortening runs, the queue held
  // meanwhile, and the lead is set before that ends; true then, and next() runs again once it is decided, sending what
  // waited (release 8e plan, step 13). A switch they stop is not tried again until the file's lead changes again; one
  // they allow is made only while the file still names it, so a lead line removed or changed meanwhile wins, its own
  // line said already (step 13's review, the user).
  const fileLead = (spec: string): boolean => {
    let provider: Provider;
    try {
      provider = fns.make(spec);
    } catch (err) {
      fns.note({ text: `${SETTINGS}: "lead": ${errorText(err)}`, color: "error" });
      return false;
    }
    if (priceless("lead", provider, ui.session.lead.id)) return false; // before any hook, as /lead (queue.ts, leadTo)
    // With PostModelSwitch's fields, worked out as it is made, "command" and the file's value (release 8e plan, step 14),
    // none when the model named leads already (Q31, told by the ids as queue.ts's switched tells it), so nothing fires.
    const set = () => {
      const lead = ui.session.lead;
      const fields = provider.id === lead.id ? undefined : switchFields({
        from: lead.id, to: provider.id, source: "command", requested: spec, contextTokens: ui.stats.context, lastReply: ui.session.lastReply,
      });
      // An effort saved while the hooks decided is the new lead's too, as make gives it (output.ts; Codex review 5 of 8e,
      // point 2).
      if (ui.effortNow.current) provider.setEffort?.(ui.effortNow.current.effort);
      ui.leadFromFile.current = true; // read by onLead while setLead runs: the bus calls its handlers at once
      ui.session.setLead(provider, fields);
      ui.leadFromFile.current = false;
    };
    if (!fns.switchHooked(provider)) {
      set();
      return false;
    }
    void fns
      .between(async (signal) => {
        if ((await fns.switchAllowed(provider, "command", spec, signal, true)) && !signal.aborted && ui.fileNow.current.lead === spec) set();
      })
      // A hook the budget refused is taken as /lead's is: reported as the user's, the lead staying (release 12a plan,
      // step 18).
      .catch((err) => (err instanceof BudgetRefusal ? void ui.session.budget?.userRefused(err) : fns.note({ text: errorText(err), color: "error" })))
      .finally(fns.next);
    return true;
  };
  // Vim mode on, from INSERT, or off, leaving the text and cursor as they are (release 6 design's table), with its
  // line; `from` says the settings file asked. Asked to be what it is, it stays as it is.
  const setVim = (on: boolean, from = "") => {
    if (on !== (ui.vim.current !== null)) ui.vim.current = on ? vimStart : null;
    (from ? fns.note : fns.say)(gray(`editorMode is now ${on ? "vim" : "normal"}${from}`));
  };
  return { onSettings, onKeys, applyEntry, fileLead, setVim };
};
