import { describe, expect, it } from "vitest";
import { REWIND_WORDS } from "../../src/core/rewindWords.js";
import { REWIND_WORDS as WINDOW_WORDS } from "../../src/tui/app/constants.js";

// Release 9 plan, step 1: the lines of the plan's section 3, approved by the user (Q9, and rev 3's two new lines).
describe("rewind words", () => {
  it("counts the files under a prompt as one file, and as more than one", () => {
    expect(REWIND_WORDS.changed(1)).toBe("1 file changed");
    expect(REWIND_WORDS.changed(2)).toBe("2 files changed");
  });

  it("offers the design's six choices in its order", () => {
    expect(REWIND_WORDS.choices).toEqual([
      "Restore code and conversation",
      "Restore conversation",
      "Restore code",
      "Summarize from here",
      "Summarize up to here",
      "Never mind",
    ]);
  });

  it("says what each of the five acting choices did", () => {
    expect(REWIND_WORDS.rewoundBoth(3, 7)).toBe("Rewound the conversation and 3 files to before prompt 7.");
    expect(REWIND_WORDS.rewoundBoth(1, 7)).toBe("Rewound the conversation and 1 file to before prompt 7.");
    expect(REWIND_WORDS.rewoundConversation(7)).toBe("Rewound the conversation to before prompt 7.");
    expect(REWIND_WORDS.putBack(3, 7)).toBe("Put 3 files back as they were before prompt 7.");
    expect(REWIND_WORDS.putBack(1, 7)).toBe("Put 1 file back as it was before prompt 7.");
    expect(REWIND_WORDS.summarizedFrom(7)).toBe("Summarized prompt 7 and everything after it (Ctrl+O shows the summary).");
    expect(REWIND_WORDS.summarizedUpTo(7)).toBe("Summarized everything before prompt 7 (Ctrl+O shows the summary).");
  });

  it("asks about files changed since the lead last wrote them without a question mark, which the window adds", () => {
    const q = REWIND_WORDS.changedSince(["a.txt", "src/b.ts"]);
    expect(q).toBe("These files changed since the lead last wrote them: a.txt and src/b.ts. Restore anyway");
    expect(q.endsWith("?")).toBe(false);
  });

  it("says why Restore code is not offered: another place, too old, and gaps", () => {
    expect(REWIND_WORDS.otherPlace("the sandbox's copy", "the folder")).toBe(
      "Restore code is not offered for this prompt: some of its file copies were taken in the sandbox's copy, and this window works in the folder.",
    );
    expect(REWIND_WORDS.tooOld).toBe(
      "Restore code is not offered for this prompt: file copies are kept for the 100 most recent prompts.",
    );
    expect(REWIND_WORDS.gaps).toBe("Restore code is not offered for this prompt: file copies were not being taken for all of it.");
  });

  it("holds the window's other lines as section 3 gives them", () => {
    const w = REWIND_WORDS;
    expect(w.note).toBe("Go back to an earlier prompt: the conversation, the files, or both");
    expect(w.heading).toBe("Prompts in this conversation, oldest first:");
    expect(w.nothing).toBe("Nothing to rewind yet: this session has no prompt.");
    expect(w.copyMode).toBe(
      "Only the sandbox's copy is changed. Changes already applied through the review stay in the folder; the review kept backups in .tachikoma\\backups.",
    );
    // The chosen prompt's number (release 9 plan, step 7's review: the user's wording), as the first listed prompt need
    // not be prompt 1.
    expect(w.nothingBefore(1)).toBe("There is nothing before prompt 1 to summarize.");
    expect(w.nothingBefore(4)).toBe("There is nothing before prompt 4 to summarize.");
    expect(w.safetyCopies("C:\\s\\restore")).toBe("The files as they were just now are kept in C:\\s\\restore.");
    expect(w.notPutBack("a.txt", "it is a link")).toBe("a.txt was not put back: it is a link.");
    expect(w.noFirstCopy("a.txt", 7)).toBe("a.txt cannot be put back to before prompt 7: its copy could not be kept.");
    expect(w.boxStopped).toBe(
      "Restore code changed nothing: the sandbox has stopped. Start Tachikoma again to restore code, or choose Restore conversation.",
    );
    expect(w.restoringUnsaved).toBe("Nothing was restored: this session is no longer being saved.");
    expect(w.rewoundUnsaved).toBe("The files were put back, but the conversation could not be rewound; it is as it was.");
    expect(w.tooBig).toBe("The summary and what it keeps do not fit the model's window; nothing was changed.");
    expect(w.tooBigSplit).toBe(
      "The summary and what it keeps do not fit the model's window; nothing was changed. /compact shortens the whole conversation.",
    );
    expect(w.unreadable("bad line")).toBe(
      "The rewind was saved, but the session could not be read back (bad line). This conversation takes no more prompts; start Tachikoma again with -c to carry on.",
    );
    expect(w.divider).toBe("The conversation as it now stands:");
    // Codex round 1's re-check, point A: in a system error's place when a write makes no progress (the user's words).
    expect(w.wroteNothing).toBe("the system wrote nothing");
  });

  it("holds the session's lines, the tool's refusal, the resume's line and the summaries' first lines", () => {
    const w = REWIND_WORDS;
    expect(w.copyNotKept("a.txt", "disk full")).toBe(
      "Rewinding cannot put a.txt back to before this prompt: its copy could not be kept (disk full).",
    );
    expect(w.listNotWritten("disk full")).toBe(
      "Rewinding cannot restore code to this prompt or any before it: the list of file copies could not be written (disk full).",
    );
    // A copies-incomplete marker written because saving had stopped (step 12's review: the user's words, for step 19).
    expect(w.notSaved("disk full")).toBe(
      "Rewinding cannot restore code to this prompt or any before it: the conversation could not be saved (disk full).",
    );
    // The same with no reason recorded (step 12's review, round 2: the user's words, for step 19).
    expect(w.notSavedNoReason).toBe("Rewinding cannot restore code to this prompt or any before it: the conversation could not be saved.");
    // A marker whose cause cannot be read (step 12's review, round 3: the user's words, for step 19).
    expect(w.recordDamaged).toBe("Rewinding cannot restore code to this prompt or any before it: the record of its file copies is damaged.");
    // A branch's copies-incomplete line (release 9 plan, step 8's review: the user's words, for step 11).
    expect(w.branchCopies).toBe(
      "Rewinding cannot restore code to this prompt or any before it: this session is a branch, and file copies are not copied into branches.",
    );
    expect(w.noRecord("a.txt", "disk full")).toBe(
      'Not written: Tachikoma could not record that a.txt has no copy for rewinding (disk full), so a later Restore code could put back the wrong contents. To edit without file copies, set "fileCheckpointingEnabled": false in settings.json and start Tachikoma again.',
    );
    expect(w.interrupted(7, ["a.txt", "b.txt"], "C:\\s\\restore")).toBe(
      "A restore to before prompt 7 was interrupted. These files may be partly put back: a.txt and b.txt. Their copies from just before are in C:\\s\\restore.",
    );
    // A restore Esc stopped part way: the files it left untouched (step 13's review, the user's words).
    expect([w.stoppedBefore(["a"]), w.stoppedBefore(["a", "b"]), w.stoppedBefore(["a", "b", "c"])]).toEqual([
      "Restore code was stopped before these files were put back: a.",
      "Restore code was stopped before these files were put back: a and b.",
      "Restore code was stopped before these files were put back: a, b and c.",
    ]);
    // A put-back whose box finish lost its answer (step 13's review, round 2: the user's words).
    expect(w.maybePutBack("a.txt", "the sandbox stopped")).toBe("a.txt may or may not have been put back: the sandbox stopped.");
    expect(w.summaryBefore).toBe("This conversation was shortened. A summary of everything before this point:");
    expect(w.summaryAfter).toBe("The later part of this conversation was summarized. A summary of everything after this point:");
  });

  it("gives the reasons a file is skipped", () => {
    const r = REWIND_WORDS.reasons;
    expect([r.link, r.notPlain, r.hardLink, r.elsewhere, r.folderReplaced, r.changedWhileAsked, r.changedWhileRestored, r.replaced]).toEqual([
      "it is a link",
      "it is not a plain file",
      "it has another name (a hard link)",
      "its path now leads somewhere else",
      "its folder was replaced",
      "it changed while the question was open",
      "it changed while it was being restored",
      "it was replaced by another file while the question was open",
    ]);
    expect(r.safetyCopy("EACCES")).toBe("its safety copy could not be saved (EACCES)");
    expect(r.notWhole("EPIPE")).toBe("the copy did not arrive whole (EPIPE)");
    // A put-back whose bytes are not its copy's recorded ones, with no error to name (step 13: the user's words).
    expect(r.notWholeNoError).toBe("the copy did not arrive whole");
    expect(REWIND_WORDS.notPutBack("a.txt", r.notWholeNoError)).toBe("a.txt was not put back: the copy did not arrive whole.");
  });

  // Release 9 plan, step 1's review: an empty list would print "undefined", so the types take at least one name.
  it("takes a list of names only with at least one name in it, against the types", () => {
    // @ts-expect-error: an empty list of names is refused.
    const question = () => REWIND_WORDS.changedSince([]);
    // @ts-expect-error: an empty list of names is refused.
    const resume = () => REWIND_WORDS.interrupted(7, [], "C:\\s\\restore");
    // @ts-expect-error: an empty list of names is refused.
    const stopped = () => REWIND_WORDS.stoppedBefore([]);
    expect([question, resume, stopped]).toHaveLength(3);
  });

  // Release 9 plan, step 19: the user's words at its questions (Q-A (a), Q-B (b), Q-C (b)) and step 11's review's
  // no-brackets list line.
  it("names the places file copies are taken in, as the README names the sandbox's modes", () => {
    const w = REWIND_WORDS;
    expect(w.placesTaken(["off"])).toBe("your folder with no sandbox");
    expect(w.placesTaken(["live"])).toBe("live link (--sandbox live)");
    expect(w.placesTaken(["copy L1"])).toBe("an earlier launch's copy (--sandbox copy)");
    expect(w.placesTaken(["copy L1", "copy L2"])).toBe("earlier launches' copies (--sandbox copy)");
    expect(w.placesTaken(["live", "copy L1", "off", "copy L2"])).toBe(
      "live link (--sandbox live), earlier launches' copies (--sandbox copy) and your folder with no sandbox",
    );
    expect([w.placeHere("off"), w.placeHere("live"), w.placeHere("copy L3")]).toEqual([
      "your folder with no sandbox",
      "live link (--sandbox live)",
      "this launch's copy (--sandbox copy)",
    ]);
    expect(w.otherPlace(w.placesTaken(["live"]), w.placeHere("copy L3"))).toBe(
      "Restore code is not offered for this prompt: some of its file copies were taken in live link (--sandbox live), and this window works in this launch's copy (--sandbox copy).",
    );
  });

  it("says the list line without a reason, a conversation file not read at Restore code, and a stop during its wait", () => {
    const w = REWIND_WORDS;
    expect(w.listNotWrittenNoReason).toBe(
      "Rewinding cannot restore code to this prompt or any before it: the list of file copies could not be written.",
    );
    expect(w.unread("bad line")).toBe("Restore code changed nothing: the conversation file could not be read (bad line).");
    expect(w.stoppedWaiting).toBe("Restore code was stopped; nothing was changed.");
  });

  it("is the same object in the window's constants", () => {
    expect(WINDOW_WORDS).toBe(REWIND_WORDS);
  });
});
