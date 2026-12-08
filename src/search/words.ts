import { SETTINGS } from "../core/datadir.js";
import type { InstallSet } from "./paths.js";

// Search by meaning's words (release 11 plan, step 9): every line search shows the user or the model, drafted from the
// design's own sentences (docs/plans/2026-12-06-tachikoma-release-11-design.md) and the plan's answers, approved by the
// user with eleven answers at step 9; no other file writes search's wording. No line holds a path from this machine: a
// path is a parameter.

const n = (x: number) => x.toLocaleString("en-US"); // as providers/pictures.ts writes a number
type Names = [string, ...string[]];
const listed = (names: Names) =>
  names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];

// The times in the questions (the design, "What the user sees" and "Measured" 2; plan 2b item 40): a whole build of
// this repo's tracked files on the RTX 4070 one piece at a time, as the build runs, 428.5 s on 2026-12-06 (the user's
// choice at step 9); on the CPU an estimate of about 2 hours 8 minutes from one 5-minute sample on 12 of the 24
// threads. Neither is a promise for the user's project.
const TIMES =
  "On Tachikoma's own code, a build took about 7 minutes on an RTX 4070 graphics card (measured on 2026-12-06) " +
  "and is estimated at about 2 hours on a processor using 12 threads (from a 5-minute sample). Your project's time " +
  "depends on its size, and a smaller machine takes longer.";
// What a first install downloads on this machine: the package set the installer picks, the system and the processor
// type, as Node names them (process.platform, process.arch).
export interface Download {
  set: InstallSet;
  system: NodeJS.Platform;
  arch: NodeJS.Architecture;
}
// Its size, model included (the user's choices at step 9 and its review): release 11 step 1's sums of the file sizes
// search/uv.lock records, with the design's measured PyTorch builds where the lock has none ("Measured" 1: Windows CPU
// 127 MB, CUDA 13.2 2,108 MB) and the model's 1,526 MB. Windows without a card 1,762 MB and a Mac 1,757 MB, Windows
// with one 3,743 MB, Linux with one 4,624 MB on x86_64 and 4,814 MB on ARM. No size on record (no figure): Linux's CPU
// build (PyTorch's server gives none), and Linux with a card on another processor. Python itself, when uv fetches
// it, is not counted: its 22 MB was seen on Windows only.
const size = ({ set, system, arch }: Download) =>
  system === "darwin" || (system === "win32" && set === "cpu") ? "about 1.8 GB"
  : system === "win32" ? "about 3.7 GB"
  : system === "linux" && set === "nvidia" && arch === "x64" ? "about 4.6 GB"
  : system === "linux" && set === "nvidia" && arch === "arm64" ? "about 4.8 GB"
  : undefined;
// Its space on disk once set up, only where it was measured (the user's choice, 2026-12-08): Windows with an NVIDIA
// card, 5,144,009,728 bytes allocated for search's whole folder, Python included and uv's cache removed. The lock
// records download sizes only, so the other sets have no figure.
const disk = ({ set, system }: Download) => system === "win32" && set === "nvidia" ? "about 5.1 GB" : undefined;
const download = (d: Download) => {
  const s = size(d);
  const k = disk(d);
  return "Search is not set up yet, so this first downloads its Python packages and the model" +
    `${s ? `, ${s}` : ""} (and Python itself if needed)${k ? `; once set up, search takes ${k} of disk space` : ""}.`;
};

// Why an index is not used: another model, revision or splitting rules; bfloat16 on a machine that cannot run it,
// which is handled as another encoder's (the design, "A fallback is stable"; plan 2b items 14 and 31); a record that
// cannot be read.
export type OtherWhy = "version" | "machine";
export type OffWhy = OtherWhy | "unreadable";
const built: Record<OffWhy, string> = {
  version: "was built by another version of search (a different model, or files split another way)",
  machine: "was built for a graphics card feature this machine does not have",
  unreadable: "could not be read",
};

// The time left as the status line gives it (the design, "What the user sees": "about 40 min left"), rounded up to
// whole minutes so it never says 0.
const left = (seconds: number) => {
  const mins = Math.max(1, Math.ceil(seconds / 60));
  if (mins < 60) return `about ${mins} min left`;
  const [h, m] = [Math.floor(mins / 60), mins % 60];
  return m ? `about ${h} h ${m} min left` : `about ${h} h left`;
};
const OFF = "Search by meaning is off";
// What a refresh in -p did not do, and why (plan Q14 (b)), less one final full stop of the reason, as the window's
// notRefreshed, so it never prints as ".)." (the second Codex review, the user's choice).
const printNotRefreshed = (why: string) =>
  `The index was not refreshed in this run (${why.endsWith(".") ? why.slice(0, -1) : why}). The next session in ` +
  "the window refreshes it.";

export const SEARCH_WORDS = {
  // The questions (the design, "What the user sees" and "An index from an older version"); the window adds its keys.
  // `install`: what is downloaded first, when search is not installed yet.
  firstBuild: (install?: Download) =>
    "Search by meaning: Tachikoma can build an index of this project so the model can find files by what they do, " +
    `not only by the words in them. ${TIMES} ${install ? `${download(install)} ` : ""}Build it now?`,
  rebuild: (why: OtherWhy, install?: Download) =>
    `Search by meaning: this project's index ${built[why]}, so it cannot be searched. A rebuild reads every file ` +
    `again. ${TIMES} ${install ? `${download(install)} ` : ""}Rebuild it now?`,
  // After a yes, and when /index starts (plan Q8: a matching index is refreshed).
  started: (kind: "build" | "rebuild" | "refresh", install: boolean) => {
    const what = { build: "building", rebuild: "rebuilding", refresh: "refreshing" }[kind];
    const lead = install ? `Setting up search, then ${what}` : `${what[0]!.toUpperCase()}${what.slice(1)}`;
    return `${lead} this project's index in the background; you can keep working.`;
  },
  saidNo: "Search by meaning stays off for this project. /index builds the index at any time.",
  saidNoRebuild: "Search by meaning stays off for this project until you run /index, which rebuilds the index.",
  // A saved yes with no finished index (the design, "A yes is for one encoder").
  carryingOn: (install: boolean) =>
    install
      ? "Setting up search again, then carrying on with this project's index in the background: the last set-up or " +
        "build did not finish."
      : "Carrying on with this project's index in the background: the last build did not finish.",
  amd: "Search by meaning does not use AMD graphics cards yet, so it runs on the processor here.",

  // The tool (the design, "What the user sees"; plan 2b item 22). In copy mode the index follows the real folder, not
  // the box's copy (2b item 16), so the last sentence is said there only (the user's choice at step 9).
  description: (copy: boolean) =>
    "Find this project's files by meaning: ask in plain words, such as where something is done or decided. Returns " +
    "up to 10 best-matching files, best first, one per line as path:first-last  score, where first-last is the " +
    "file's best-matching part. Scores only rank the files against each other; they are not probabilities. The index " +
    "can be a little behind the latest edits." +
    (copy ? " In copy mode it shows the project as it was before this session's changes are applied." : ""),
  noIndex: "No index yet: this project's first index is still being built.",
  rebuilding: "This project's index is being rebuilt and cannot be searched until that is done.",
  // While search is set up again over an index that is there, after the model could not be loaded (plan 2b item 33;
  // the step 13 review, the user's choice).
  settingUpAgain:
    "Search by meaning is being set up again; this project's index cannot be searched until that is done.",
  noMatch: "No files match: this project has no files in the index.",
  unreadable: (why: string) =>
    `This project's index could not be read (${why}); carry on without SearchCode for now.`,
  noRoom: (why: string) =>
    `The graphics card has no room for this search (${why}). Nothing was changed, and the next search tries again.`,
  otherEncoderNow: (why: string) =>
    `This project's index was rebuilt by another version of Tachikoma and cannot be searched by this one (${why}).`,
  // A search that got no answer, the process having ended mid-search or its answer not being readable; the next
  // search starts it again (the design, "The process dies mid-session"; the user's answer at step 13).
  noAnswer: (reason: string) =>
    `Search by meaning got no answer this time (${reason}). The next search starts it again.`,
  // For a tool that can come back, unlike the session's "not available in this session".
  withheld: (name: string) => `Tool ${name} is not available right now.`,

  // Why search is off (the design, "Search is off rather than half-working").
  noUv: `${OFF}: it needs uv, which was not found on PATH. Install uv (https://docs.astral.sh/uv/) and start ` +
    "Tachikoma again.",
  setUpFailed: (said: string) =>
    `${OFF}: setting it up failed (${said}). /index, or the next launch in the window, tries again.`,
  modelHash: `${OFF}: the downloaded model did not match its expected hash. /index, or the next launch in the ` +
    "window, tries again.",
  // With no reason given, no empty brackets (the step 13 review).
  notLoaded: (why: string) =>
    `${OFF} for this session: the model could not be loaded${why ? ` (${why})` : ""}. /index in the window sets it ` +
    "up again.",
  // Search's own work failed in a way nothing else here names (the step 13 review, the user's choice).
  wentWrong: (error: string) => `${OFF} for this session: something went wrong (${error}).`,
  notStarted: (detail: string) => `${OFF} for this session: it could not be started (${detail}).`,
  notRestarted: (detail: string) =>
    `${OFF} for this session: it stopped and could not be started again (${detail}).`,
  noAnswerTwice: `${OFF} for this session: refreshing the index got no answer, twice in a row.`,
  projectRefused: (reason: string) => `${OFF}: this project's folder may not be read (${reason}).`,
  offSaidNo: (why: OffWhy) =>
    `${OFF} for this project: its index ${built[why]}, and you said no to rebuilding it. /index rebuilds it.`,
  offIndex: (why: OffWhy) =>
    `${OFF} for this session: this project's index ${built[why]}. /index in the window rebuilds it.`,
  // -p never encodes the whole project again (plan Q14 (b)).
  printDamaged: `${OFF} for this run: this project's index is damaged, and a run with -p does not rebuild it. The ` +
    "next session in the window rebuilds it.",
  printNotRefreshed,
  // What could not be read, in -p, named as unread names it (the step 13 review, the user's choice).
  printUnread: (paths: Names) => printNotRefreshed(`${listed(paths)} could not be read`),

  // A refresh's own lines (plan Q13 (i) (a) and (ii) (a)); a refresh's result notes (release 11 step 5).
  unread: (paths: Names) =>
    `The index was not refreshed: ${listed(paths)} could not be read. It is kept as it was, and the next refresh ` +
    "tries again.",
  // A refresh the writer failed, in the window (-p says printNotRefreshed): the writer's reason less one final full
  // stop, so it does not print as ".)." (the user's answer at step 13).
  notRefreshed: (why: string) =>
    `The index was not refreshed (${why.endsWith(".") ? why.slice(0, -1) : why}). It is kept as it was, and the ` +
    "next refresh tries again.",
  leftOut: (count: number) =>
    count === 1
      ? "1 file could not be opened and was left out of the index; a later refresh adds it once it can be."
      : `${n(count)} files could not be opened and were left out of the index; a later refresh adds them once ` +
        "they can be.",
  fallback: (why: string) =>
    `This project's index was built on the processor: the graphics card ran out of memory (${why}).`,
  note: (text: string) => `Search's index: ${text}.`,

  // The status line's part (the design, "What the user sees"); no time before the first piece (plan 2b item 18), nor
  // when the time left is not a finite number (step 9's review).
  status: (done: number, total: number, secondsLeft?: number) =>
    `index ${n(done)}/${n(total)}` +
    (secondsLeft !== undefined && Number.isFinite(secondsLeft) ? `, ${left(secondsLeft)}` : ""),

  // /index (the design, "What the user sees" and "Where the index lives").
  usage: "Usage: /index",
  already: "This project's index is already being built or refreshed.",
  ready: "This project's index is ready; the model can now use SearchCode.",
  switchedOff: `Search by meaning is switched off: "search": false in ${SETTINGS}.`,
  goneHeading: "These indexes belong to project folders that no longer exist:",
  removeGone: (count: number) => (count === 1 ? "Remove this index?" : `Remove these ${n(count)} indexes?`),
  removed: (count: number) => `Removed ${n(count)} ${count === 1 ? "index" : "indexes"}.`,
  keptInUse: (project: string) => `Kept the index of ${project}: a window is using it.`,
  keptBack: (project: string) => `Kept the index of ${project}: its project folder is there again.`,
  // The user's answers to step 19's questions: an index kept when its project folder cannot be told about (Q3), and
  // /index's note in the / menu (W1).
  keptUnsure: (project: string) =>
    `Kept the index of ${project}: whether its project folder is there could not be told.`,
  menuNote: "Build or refresh this project's search index",

  // An exit waiting for a refresh (plan Q9 (i)), and the settings' note, as the other entries' (liveEdits.ts).
  exitWait: "Refreshing this project's index before exiting (Ctrl-C skips the wait).",
  nextLaunch: `"search" changes in ${SETTINGS} take effect at the next launch`,
};
