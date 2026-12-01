// Rewinding's words (release 9 plan, section 3, approved by the user on 2026-11-29: Q9, and rev 3's two new lines), in
// core so the session, the file tools and clilib.ts can use them without the window's code; the window takes them from
// constants.ts (REWIND_WORDS). Counts say "1 file" and "2 files" (release 9 plan, step 1). The question has no "?": the
// window adds "? [y/n]" itself (App.tsx).

const files = (n: number) => `${n} file${n === 1 ? "" : "s"}`;
// Names as the lines list them: "a", "a and b", "a, b and c", as constants.ts's `listed` does for ids. At least one, by
// its type, as an empty list would print "undefined" (release 9 plan, step 1's review).
type Names = [string, ...string[]];
const listed = (names: Names) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]);
const TOO_BIG = "The summary and what it keeps do not fit the model's window; nothing was changed.";
// The places file copies are taken in, from the store's marks "off", "live" and "copy <launch id>", as the README names
// the sandbox's modes (release 9 plan, step 19: the user's words, Q-A (a)). A copy that is not this window's is an
// earlier launch's, as each launch makes its own; any other mark is said as it is.
const placeName = (mark: string) => (mark === "off" ? "your folder with no sandbox" : mark === "live" ? "live link (--sandbox live)" : mark);
const isCopy = (mark: string) => mark.startsWith("copy ");

export const REWIND_WORDS = {
  // The window.
  note: "Go back to an earlier prompt: the conversation, the files, or both",
  heading: "Prompts in this conversation, oldest first:",
  changed: (n: number) => `${files(n)} changed`,
  choices: [
    "Restore code and conversation",
    "Restore conversation",
    "Restore code",
    "Summarize from here",
    "Summarize up to here",
    "Never mind",
  ] as const,
  nothing: "Nothing to rewind yet: this session has no prompt.",
  otherPlace: (taken: string, here: string) =>
    `Restore code is not offered for this prompt: some of its file copies were taken in ${taken}, and this window works in ${here}.`,
  tooOld: "Restore code is not offered for this prompt: file copies are kept for the 100 most recent prompts.",
  // The places in otherPlace: those copies were taken in, each named once, joined as names are; this window's.
  placesTaken: (marks: Names) => {
    const copies = marks.filter(isCopy).length;
    const names = marks.map((m) =>
      isCopy(m) ? (copies > 1 ? "earlier launches' copies (--sandbox copy)" : "an earlier launch's copy (--sandbox copy)") : placeName(m),
    );
    return listed([...new Set(names)] as Names);
  },
  placeHere: (mark: string) => (isCopy(mark) ? "this launch's copy (--sandbox copy)" : placeName(mark)),
  gaps: "Restore code is not offered for this prompt: file copies were not being taken for all of it.",
  copyMode:
    "Only the sandbox's copy is changed. Changes already applied through the review stay in the folder; the review kept " +
    "backups in .tachikoma\\backups.",
  changedSince: (names: Names) => `These files changed since the lead last wrote them: ${listed(names)}. Restore anyway`,
  rewoundBoth: (n: number, prompt: number) => `Rewound the conversation and ${files(n)} to before prompt ${prompt}.`,
  rewoundConversation: (prompt: number) => `Rewound the conversation to before prompt ${prompt}.`,
  putBack: (n: number, prompt: number) => `Put ${files(n)} back as ${n === 1 ? "it was" : "they were"} before prompt ${prompt}.`,
  summarizedFrom: (prompt: number) => `Summarized prompt ${prompt} and everything after it (Ctrl+O shows the summary).`,
  summarizedUpTo: (prompt: number) => `Summarized everything before prompt ${prompt} (Ctrl+O shows the summary).`,
  // The chosen prompt's, which need not be prompt 1 (release 9 plan, step 7's review: the user's wording).
  nothingBefore: (prompt: number) => `There is nothing before prompt ${prompt} to summarize.`,
  safetyCopies: (folder: string) => `The files as they were just now are kept in ${folder}.`,
  notPutBack: (file: string, reason: string) => `${file} was not put back: ${reason}.`,
  noFirstCopy: (file: string, prompt: number) => `${file} cannot be put back to before prompt ${prompt}: its copy could not be kept.`,
  // A put-back whose box finish lost its answer, so whether it was done cannot be known (release 9 plan, step 13's
  // review, round 2: the user's words); `error` is the system's.
  maybePutBack: (file: string, error: string) => `${file} may or may not have been put back: ${error}.`,
  // A restore Esc stopped part way: the files it left untouched (release 9 plan, step 13's review: the user's words).
  stoppedBefore: (names: Names) => `Restore code was stopped before these files were put back: ${listed(names)}.`,
  boxStopped:
    "Restore code changed nothing: the sandbox has stopped. Start Tachikoma again to restore code, or choose Restore " +
    "conversation.",
  restoringUnsaved: "Nothing was restored: this session is no longer being saved.",
  rewoundUnsaved: "The files were put back, but the conversation could not be rewound; it is as it was.",
  // Restore code, or the combined choice, finding the conversation file unreadable as it starts, with the reader's
  // short reason; and Esc during its wait for an earlier clean-up (release 9 plan, step 19: the user's words, Q-B (b),
  // Q-C (b)).
  unread: (reason: string) => `Restore code changed nothing: the conversation file could not be read (${reason}).`,
  stoppedWaiting: "Restore code was stopped; nothing was changed.",
  tooBig: TOO_BIG,
  tooBigSplit: `${TOO_BIG} /compact shortens the whole conversation.`, // the split goes through an earlier summary
  unreadable: (reason: string) =>
    // "This conversation", not "This window": /clear or /resume opens another, which takes prompts (Codex round 1,
    // point 2; the user's words).
    `The rewind was saved, but the session could not be read back (${reason}). This conversation takes no more prompts; ` +
    "start Tachikoma again with -c to carry on.",
  divider: "The conversation as it now stands:", // the classic screen's (Q18 (a))
  // The session's, said through the bus; listNotWritten is also the marker file's (Q20 (a)).
  copyNotKept: (file: string, reason: string) =>
    `Rewinding cannot put ${file} back to before this prompt: its copy could not be kept (${reason}).`,
  listNotWritten: (reason: string) =>
    `Rewinding cannot restore code to this prompt or any before it: the list of file copies could not be written (${reason}).`,
  // The same when the marker holds no reason (step 11's review: the user's words, for step 19).
  listNotWrittenNoReason: "Rewinding cannot restore code to this prompt or any before it: the list of file copies could not be written.",
  // A copies-incomplete marker written because the conversation could not be saved, the list of copies being fine
  // (release 9 plan, step 12's review: the user's words, for step 19).
  notSaved: (reason: string) =>
    `Rewinding cannot restore code to this prompt or any before it: the conversation could not be saved (${reason}).`,
  // The same when the marker holds no reason (step 12's review, round 2: the user's words, for step 19).
  notSavedNoReason: "Rewinding cannot restore code to this prompt or any before it: the conversation could not be saved.",
  // A marker whose cause cannot be read, so neither of the two above can be said (step 12's review, round 3: the
  // user's words, for step 19).
  recordDamaged: "Rewinding cannot restore code to this prompt or any before it: the record of its file copies is damaged.",
  // A branch's copies-incomplete line, when every one after the prompt is a branch's (release 9 plan, step 8's review:
  // the user's words, for step 11).
  branchCopies:
    "Rewinding cannot restore code to this prompt or any before it: this session is a branch, and file copies are not " +
    "copied into branches.",
  // The file tool's answer to the lead when no record could be kept anywhere (Q20 (a)).
  noRecord: (file: string, reason: string) =>
    `Not written: Tachikoma could not record that ${file} has no copy for rewinding (${reason}), so a later Restore code ` +
    'could put back the wrong contents. To edit without file copies, set "fileCheckpointingEnabled": false in ' +
    "settings.json and start Tachikoma again.",
  // A resume's line after a restore was interrupted.
  interrupted: (prompt: number, names: Names, folder: string) =>
    `A restore to before prompt ${prompt} was interrupted. These files may be partly put back: ${listed(names)}. Their ` +
    `copies from just before are in ${folder}.`,
  // The summary message's first line, to the model: Summarize up to here's is shorten.ts's (newHistory).
  summaryBefore: "This conversation was shortened. A summary of everything before this point:",
  summaryAfter: "The later part of this conversation was summarized. A summary of everything after this point:",
  // In a system error's place when a write of a row makes no progress, with no error of its own (Codex round 1's
  // re-check, point A; the user's words).
  wroteNothing: "the system wrote nothing",
  // Why a file is skipped, inside notPutBack; any other is the system's own error.
  reasons: {
    link: "it is a link",
    notPlain: "it is not a plain file",
    hardLink: "it has another name (a hard link)",
    elsewhere: "its path now leads somewhere else",
    folderReplaced: "its folder was replaced",
    changedWhileAsked: "it changed while the question was open",
    changedWhileRestored: "it changed while it was being restored",
    safetyCopy: (error: string) => `its safety copy could not be saved (${error})`,
    notWhole: (error: string) => `the copy did not arrive whole (${error})`,
    // A put-back whose bytes are not the ones its copy was recorded with, where no error names why (release 9 plan,
    // step 13: the user's words).
    notWholeNoError: "the copy did not arrive whole",
    replaced: "it was replaced by another file while the question was open",
  },
};
