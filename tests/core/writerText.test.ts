import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as T from "../../src/core/writerText.js";
import { MAX_TOOL_OUTPUT } from "../../src/exec/executor.js";
import { NEVER_APPLIED } from "../../src/sandbox/changes.js";
import { NOT_COPIED } from "../../src/sandbox/snapshot.js";

// Release 12b plan, step 3: every line of the plan's section 3.1 to 3.3 (W62 to W90), approved by the user with the
// plan (answers.md item 9), compared character for character with the plan for sample values; singular and plural; W70
// cut to the tool output limit with its last line kept; W71's last reason never followed by the kept-copy sentence;
// W72's sizes rounded as the plan's A14 says; and no raw escape character in the words or their file. Every id, path,
// size and count below is a test fixture.

const GB = 2 ** 30;

describe("writerText: what the model reads (W62 to W72, W75)", () => {
  it("gives the delegate tool's description (W62)", () => {
    expect(T.DELEGATE_DESCRIPTION).toBe(
      "Hand a task to a subagent. Without write it can only read: it has read_file, find_files and search_files and reports what it found with file paths and line numbers. With write: true it works in its own copy of the project, where it can write and edit files, and run shell commands only when the sandbox is on. When it finishes, its changes are merged back into the folder you work in, and the result says what merged. Nothing is merged if the merge is not approved, or if any file was also changed in your folder in a way that cannot be merged; the result says which. Files git ignores, links, and files changed to another kind are never merged. Give writing subagents separate pieces of work that do not touch the same files, and check a subagent's changes before you build on them. Write the task for someone who has not seen this conversation, and give a description of a few words naming it, which is shown on screen. Several delegate calls in one reply run at the same time. With background: true the call returns at once and the answer comes in a later message; otherwise it waits for the answer.",
    );
  });

  it("gives a writer's prompt one line each, the delegate line only with delegate (W63)", () => {
    const first = [
      "You are a Tachikoma subagent. The lead agent gave you one task, which may change files.",
      "You work in your own copy of the user's project, at /data/writers/s1/t2/work. File paths are relative to it. A path outside the copy is refused.",
    ];
    const merge =
      "When you finish, your changes are merged back into the folder your copy was taken from, unless the merge is not approved or a file conflicts; then nothing is merged. Files git ignores, links, and files changed to another kind are never merged.";
    const last =
      "When you are done, reply with what you changed, file by file, and anything left undone. Your last reply is all the lead sees, so put everything it needs there.";
    expect(T.writerPrompt("/data/writers/s1/t2/work", ["read_file", "write_file", "shell", "delegate"]).split("\n")).toEqual([
      ...first,
      "Your tools include read_file, write_file, shell and delegate. Call them directly.",
      merge,
      "You can hand parts of the task to subagents of your own with delegate; a writing one's changes merge into your copy.",
      last,
    ]);
    expect(T.writerPrompt("/data/writers/s1/t2/work", ["read_file", "edit_file"]).split("\n")).toEqual([
      ...first,
      "Your tools include read_file and edit_file. Call them directly.",
      merge,
      last,
    ]);
    expect(T.writerPrompt("/data/writers/s1/t2/work", ["read_file"]).split("\n")[2]).toBe("Your tools include read_file. Call them directly.");
    // A skill took every tool away: no line about tools, the others as they are.
    expect(T.writerPrompt("/data/writers/s1/t2/work", []).split("\n")).toEqual([...first, merge, last]);
  });

  it("refuses a path outside the copy, and a write into a kept copy (W64, W65)", () => {
    expect(T.outsideCopy("../other/a.ts")).toBe("../other/a.ts is outside the copy of the project this subagent works in, so it is refused.");
    expect(T.inKeptCopy("/data/writers/s1/t2/work/a.ts")).toBe(
      "/data/writers/s1/t2/work/a.ts is in a subagent's kept copy, which the file tools read but never write.",
    );
  });

  it("says what merged, singular and plural, added and deleted marked (W66)", () => {
    expect(T.merged("t2", [{ path: "src/a.ts", how: "changed" }])).toBe("Merged 1 file from t2: src/a.ts.");
    expect(
      T.merged("t2", [
        { path: "src/a.ts", how: "changed" },
        { path: "src/b.ts", how: "added" },
        { path: "src/c.ts", how: "deleted" },
      ]),
    ).toBe("Merged 3 files from t2: src/a.ts, src/b.ts (added), src/c.ts (deleted).");
  });

  it("says what was left out, with each why (W67)", () => {
    expect(T.notMerged([{ path: "dist/x.js", why: T.LEFT_OUT.ignored }])).toBe("Not merged: dist/x.js (git ignores it).");
    expect(
      T.notMerged([
        { path: "dist/x.js", why: T.LEFT_OUT.ignored },
        { path: "lib", why: T.LEFT_OUT.link },
      ]),
    ).toBe("Not merged: dist/x.js (git ignores it); lib (a link).");
    const why = (w: string) => T.notMerged([{ path: "p", why: w }]);
    expect(why(T.LEFT_OUT.retyped)).toBe("Not merged: p (changed to another kind of file).");
    expect(why(T.LEFT_OUT.userNo)).toBe("Not merged: p (protected, and the user said no).");
    expect(why(T.judgeRefused("it runs a script"))).toBe("Not merged: p (protected, and the judge refused it: it runs a script).");
    expect(why(T.LEFT_OUT.never)).toBe("Not merged: p (protected, and never mode leaves protected files out).");
    expect(why(T.LEFT_OUT.print)).toBe("Not merged: p (protected, and nobody can be asked in -p).");
    expect(T.LEFT_OUT.own).toBe(NEVER_APPLIED);
    expect(why(T.LEFT_OUT.own)).toBe("Not merged: p (Tachikoma's own and git's folders are never applied).");
    // A socket or pipe left in work/, in copy mode's words (answers.md, answer 30).
    expect(T.LEFT_OUT.notCopied).toBe(NOT_COPIED);
    expect(why(T.LEFT_OUT.notCopied)).toBe("Not merged: p (not a file, folder or link).");
    // Step 19's review (answers.md, answers 45 and 47): a protected file whose new text could not be read for the judge,
    // and the half of a case-only rename that was not itself refused.
    expect(why(T.notReadForJudge("EACCES: permission denied"))).toBe("Not merged: p (protected, and it could not be read for the judge: EACCES: permission denied).");
    expect(why(T.otherHalf("Foo.json"))).toBe("Not merged: p (left out with Foo.json, the other half of its rename).");
    // A binary protected file in auto mode, never shown to the judge (answers.md, answer 48).
    expect(why(T.LEFT_OUT.binary)).toBe("Not merged: p (protected, and binary, so the judge could not read it).");
  });

  it("says a writer changed nothing (W68)", () => {
    expect(T.nothingChanged("t2")).toBe("t2 changed no file, so there was nothing to merge.");
  });

  it("says a conflict with the sandbox off, with each mark (W69)", () => {
    const conflicts: T.Conflict[] = [
      { path: "src/a.ts" },
      { path: "img.png", mark: "binary" },
      { path: "src/b.ts", mark: "deleted" },
      { path: "src/c", mark: "notFile" },
      { path: "node_modules/x.js", mark: "otherName" },
    ];
    expect(T.conflictOff("t2", conflicts, "/data/writers/s1/t2/work", "/data/writers/s1/t2/conflicts", true)).toBe(
      "Nothing was merged from t2: these files were also changed in the folder since its copy was taken and could not be merged: src/a.ts, img.png (binary), src/b.ts (deleted on one side), src/c (not an ordinary file there), node_modules/x.js (has another name there). Its versions are kept in /data/writers/s1/t2/work, and each text conflict's markers in /data/writers/s1/t2/conflicts; you can read both, not write them. The copy is kept for the user's tachi review.",
    );
    // Step 20's review (F4): when keeping the copy failed.
    expect(T.conflictOff("t2", [{ path: "src/a.ts" }], "/w", "/c", false)).toBe(
      "Nothing was merged from t2: these files were also changed in the folder since its copy was taken and could not be merged: src/a.ts. Its versions are kept in /w, and each text conflict's markers in /c; you can read both, not write them. The copy could not be kept for the user's tachi review.",
    );
  });

  it("says a conflict with the sandbox on, markers as read_file shows them (W70)", () => {
    const markers = "<<<<<<< ours\nmine\n=======\ntheirs\n>>>>>>> t2\n";
    expect(T.conflictOn("t2", [{ path: "src/a.ts" }, { path: "img.png", mark: "binary" }], [{ path: "src/a.ts", markers }])).toBe(
      [
        "Nothing was merged from t2: these files were also changed in the folder since its copy was taken and could not be merged: src/a.ts, img.png (binary).",
        "src/a.ts, with both versions marked:",
        "     1\t<<<<<<< ours",
        "     2\tmine",
        "     3\t=======",
        "     4\ttheirs",
        "     5\t>>>>>>> t2",
        "The copy is kept for the user's tachi review.",
      ].join("\n"),
    );
    expect(T.conflictOn("t2", [{ path: "img.png", mark: "binary" }], [])).toBe(
      "Nothing was merged from t2: these files were also changed in the folder since its copy was taken and could not be merged: img.png (binary).\nThe copy is kept for the user's tachi review.",
    );
  });

  it("cuts W70 to the tool output limit and keeps its last line", () => {
    const markers = "x".repeat(MAX_TOOL_OUTPUT).split("").join("\n");
    const text = T.conflictOn("t2", [{ path: "big.txt" }], [{ path: "big.txt", markers }]);
    expect(text.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT);
    expect(text.startsWith("Nothing was merged from t2: ")).toBe(true);
    expect(text).toMatch(/\n\[cut: \d+ more characters\]\nThe copy is kept for the user's tachi review\.$/);
    // The cut fills the limit, by truncateLeaving's arithmetic (src/core/session.ts): the text before the last line is
    // given the limit less that line and its newline, less the marker as long as it would be for the whole text; what is
    // kept is the uncut text's start, and the marker's count is the rest of it.
    const last = "\nThe copy is kept for the user's tachi review.";
    const whole = [
      "Nothing was merged from t2: these files were also changed in the folder since its copy was taken and could not be merged: big.txt.",
      "big.txt, with both versions marked:",
      markers.split("\n").map((line, i) => `${String(i + 1).padStart(6)}\t${line}`).join("\n"),
    ].join("\n");
    const at = text.lastIndexOf("\n[cut: ");
    const kept = text.slice(0, at);
    const cut = Number(/^\n\[cut: (\d+) more characters\]/.exec(text.slice(at))![1]);
    expect(whole.startsWith(kept)).toBe(true);
    expect(kept.length + cut).toBe(whole.length);
    expect(kept.length).toBe(MAX_TOOL_OUTPUT - last.length - `\n[cut: ${whole.length} more characters]`.length);
  });

  it("says nothing merged for each other reason, the kept-copy sentence only when the copy holds changes (W71)", () => {
    const start = "Nothing was merged from t2: ";
    const kept = " Its copy is kept for the user's tachi review.";
    const whys: [string, string][] = [
      [T.NOT_MERGED.stopped, "it was stopped"],
      [T.NOT_MERGED.failed, "it failed"],
      [T.NOT_MERGED.userNo, "the user said no to the merge"],
      [T.NOT_MERGED.print, "the merge needs the user's yes, and nobody can be asked in -p"],
      [T.NOT_MERGED.cancelled, "the merge was cancelled before anything was written"],
      [T.undoneWhy("disk full"), "writing failed and every change was undone (disk full)"],
      [T.notUndoneWhy("disk full"), "writing failed, and not every change could be undone (disk full); the user was told which files"],
    ];
    for (const [why, text] of whys) {
      expect(T.nothingMerged("t2", why, false)).toBe(`${start}${text}.`);
      expect(T.nothingMerged("t2", why, true)).toBe(`${start}${text}.${kept}`);
    }
  });

  it("never follows W71's last reason with the kept-copy sentence", () => {
    const line =
      "Nothing was merged from t2: its container could not be confirmed stopped, so its copy was not read; it is kept and looked at again when Tachikoma next starts.";
    expect(T.nothingMerged("t2", T.NOT_MERGED.unconfirmed, true)).toBe(line);
    expect(T.nothingMerged("t2", T.NOT_MERGED.unconfirmed, false)).toBe(line);
  });

  it("says a writer could not start, for each reason (W72)", () => {
    expect(T.writerNotStarted("t2", T.diskWhy(Math.ceil(3.15 * GB), Math.floor(1.19 * GB)))).toBe(
      "t2 was not started: its copy of the project needs 3.2 GB of free disk space, and 1.1 GB is free.",
    );
    expect(T.writerNotStarted("t2", T.copyWhy("EPERM: operation not permitted"))).toBe(
      "t2 was not started: the project could not be copied: EPERM: operation not permitted.",
    );
    expect(T.writerNotStarted("t2", T.containerWhy("no such image"))).toBe("t2 was not started: its container could not start: no such image.");
    expect(T.writerNotStarted("t2", T.networkWhy("pool overlaps"))).toBe(
      "t2 was not started: its container's network could not be set up: pool overlaps.",
    );
  });

  it("writes W72's sizes in GB of 2^30 bytes, one decimal, need rounded up and free rounded down (A14)", () => {
    const sizes = (need: number, free: number) => T.diskWhy(need, free).replace(/^its copy of the project needs (.+) of free disk space, and (.+) is free$/, "$1|$2");
    expect(sizes(2 * GB, 2 * GB)).toBe("2.0 GB|2.0 GB");
    expect(sizes(2 * GB + 1, 2 * GB - 1)).toBe("2.1 GB|1.9 GB");
    expect(sizes(Math.floor(GB / 10) + 1, Math.floor(GB / 10))).toBe("0.2 GB|0.0 GB");
    expect(sizes(1, 0)).toBe("0.1 GB|0.0 GB");
    expect(sizes(12 * GB + GB / 2, 12 * GB + GB / 2)).toBe("12.5 GB|12.5 GB");
  });

  it("sums up a protected file of a merge for the judge (W75)", () => {
    expect(T.judgeSummary("t2", ".github/workflows/ci.yml", false)).toBe("merge t2's change to .github/workflows/ci.yml");
    expect(T.judgeSummary("t2", ".github/workflows/ci.yml", true)).toBe("merge t2's deletion of .github/workflows/ci.yml");
  });
});

describe("writerText: what the user reads in the window and with -p (W73, W74, W76 to W80, W88 to W90)", () => {
  const files: T.Merging[] = [
    { path: "src/b.ts", how: "added" },
    { path: "src/a.ts", how: "changed" },
    { path: ".github/workflows/ci.yml", how: "changed", part: ".github" },
    { path: "old.txt", how: "deleted" },
  ];
  const detail = ["added src/b.ts", "changed src/a.ts", "changed .github/workflows/ci.yml (protected: .github)", "deleted old.txt"].join("\n");

  // Step 20 (answers.md, answers 49 and 50): W73's "<key> shows the changes" is the window's line under either merge
  // question, naming the key bound there, so the question itself has no note.
  it("asks the merge question in ask mode, for each place (W73)", () => {
    expect(T.mergeQuestion("t2", "fix the parser", T.WHERE.project, files)).toEqual({
      summary: "merge t2 (fix the parser)'s changes into your project: 4 files",
      detail,
    });
    expect(T.mergeQuestion("t2", "fix the parser", T.WHERE.copy, files).summary).toBe(
      "merge t2 (fix the parser)'s changes into this session's copy of your project: 4 files",
    );
    expect(T.mergeQuestion("t3", "rename", T.parentCopy("t1"), [{ path: "a.ts", how: "changed" }]).summary).toBe(
      "merge t3 (rename)'s changes into t1's copy: 1 file",
    );
  });

  it("names the key that shows a merge's changes, under W73 and W74 alike", () => {
    expect(T.showsChanges("v")).toBe("v shows the changes");
    expect(T.showsChanges("Ctrl+D")).toBe("Ctrl+D shows the changes");
  });

  it("asks the question for protected files alone (W74)", () => {
    expect(T.protectedQuestion("t2", "fix the parser", T.WHERE.project, files)).toEqual({
      summary: "merge t2 (fix the parser)'s changes to protected files into your project: 4 files",
      detail,
      note: "A no leaves these out; its other changes merge either way.",
    });
    expect(T.protectedQuestion("t2", "fix the parser", T.WHERE.project, [files[2]!]).summary).toBe(
      "merge t2 (fix the parser)'s changes to protected files into your project: 1 file",
    );
  });

  it("names a writer's states (W76)", () => {
    expect(T.WRITER_STATES).toEqual({
      copying: "copying the project",
      container: "waiting for a container",
      starting: "starting its container",
      subagents: "waiting for its subagents",
      answer: "waiting for your answer to merge",
      toMerge: "waiting to merge",
      checking: "checking the merge",
      writing: "writing the merge",
    });
  });

  it("says the waits while the window closes and in tachi review (W77, W78)", () => {
    expect(T.finishingMerge("t2")).toBe("Waiting for t2 to finish writing its merge...");
    expect(T.mergeUnderWay("/home/me/project")).toBe("A merge into /home/me/project is under way; waiting for it to end...");
  });

  it("says a merge cut short was undone, and what changed since (W79)", () => {
    expect(T.mergeUndone("t2", "/home/me/project")).toBe("A merge of t2's changes into /home/me/project was cut short and has been undone.");
    expect(T.changedSince(["src/a.ts", "src/b.ts"])).toBe("Changed since it began, so left as they are: src/a.ts, src/b.ts.");
    expect(T.changedSince(["src/a.ts"])).toBe("Changed since it began, so left as they are: src/a.ts.");
  });

  it("says a merge cut short could not be fully undone (W80)", () => {
    expect(
      T.mergeNotUndone("t2", "/home/me/project", [
        { path: "src/a.ts", backup: "/home/me/project/.tachikoma/backups/s1/t2/1/src/a.ts" },
        { path: "src/b.ts", backup: "/home/me/project/.tachikoma/backups/s1/t2/1/src/b.ts" },
      ]),
    ).toBe(
      'A merge of t2\'s changes into /home/me/project was cut short and could not be fully undone. Not put back: src/a.ts (its backup: /home/me/project/.tachikoma/backups/s1/t2/1/src/a.ts); src/b.ts (its backup: /home/me/project/.tachikoma/backups/s1/t2/1/src/b.ts). The README\'s "If a merge cannot be undone" says how to put them back by hand.',
    );
  });

  // Step 20 (answers.md, answer 52): a file the merge added, which the failed undo could not remove, has no backup; it is
  // named in the same list with its own words.
  it("names in W80 a file the merge added that the undo could not remove, which has no backup", () => {
    expect(
      T.mergeNotUndone("t2", "/home/me/project", [
        { path: "src/a.ts", backup: "/home/me/project/.tachikoma/backups/s1/t2/1/src/a.ts" },
        { path: "src/new.ts" },
      ]),
    ).toBe(
      'A merge of t2\'s changes into /home/me/project was cut short and could not be fully undone. Not put back: src/a.ts (its backup: /home/me/project/.tachikoma/backups/s1/t2/1/src/a.ts); src/new.ts (added by the merge; the undo could not remove it). The README\'s "If a merge cannot be undone" says how to put them back by hand.',
    );
  });

  // Release 12d build (answers.md item 27): a streamed merge's temporary file whose contents the undo could not read is
  // left, and named in the same list by its own name, with its own words.
  it("names in W80 a temporary file of the merge whose contents could not be read, which the undo left", () => {
    expect(
      T.mergeNotUndone("t2", "/home/me/project", [
        { path: "src/b.ts.1.0a1b2c3d.tmp", unread: true },
        { path: "src/a.ts", backup: "/home/me/project/.tachikoma/backups/s1/t2/1/src/a.ts" },
      ]),
    ).toBe(
      'A merge of t2\'s changes into /home/me/project was cut short and could not be fully undone. Not put back: src/b.ts.1.0a1b2c3d.tmp (a temporary file of the merge whose contents could not be read; the undo left it); src/a.ts (its backup: /home/me/project/.tachikoma/backups/s1/t2/1/src/a.ts). The README\'s "If a merge cannot be undone" says how to put them back by hand.',
    );
  });

  it("says kept copies at the session's end, singular and plural (W88)", () => {
    expect(T.keptCopies(1)).toBe("Changes of 1 subagent are kept for review; tachi review lists them.");
    expect(T.keptCopies(3)).toBe("Changes of 3 subagents are kept for review; tachi review lists them.");
  });

  it("notes an agent name Tachikoma does not know, and the hooks rule (W89, W90)", () => {
    expect(T.agentNotRead("reviewer")).toBe("agent reviewer is not read; runs as a reader");
    expect(T.SUBAGENT_TYPES).toBe("Tachikoma's subagents are Explore or general-purpose");
    // The hook-rewrite refusal around W90, the name quoted as JSON writes it (answers.md, answer 64).
    expect(T.notSubagentType("Plan")).toBe('"subagent_type" cannot be "Plan": Tachikoma\'s subagents are Explore or general-purpose');
    expect(T.notSubagentType('a"b')).toBe('"subagent_type" cannot be "a\\"b": Tachikoma\'s subagents are Explore or general-purpose');
  });
});

describe("writerText: tachi review (W81 to W86)", () => {
  it("lists a writer's row, a nested one two more spaces in, singular and plural (W81)", () => {
    expect(T.writerRow("s1/t2", "fix the parser", "/home/me/project", "2026-12-11 10:04", 3)).toBe(
      "  s1/t2 (fix the parser)  /home/me/project  2026-12-11 10:04  3 changes",
    );
    expect(T.writerRow("s1/t3", "rename", "/data/writers/s1/t2/work", "2026-12-11 10:05", 1, true)).toBe(
      "    s1/t3 (rename)  /data/writers/s1/t2/work  2026-12-11 10:05  1 change",
    );
  });

  it("says where a copy applies when its first place is gone (W82)", () => {
    expect(T.parentGone("t3", "t2", "/home/me/project")).toBe("t3 was started by t2, whose copy is gone, so its changes apply to /home/me/project.");
    expect(T.sessionCopyGone("t2", "/home/me/project")).toBe("This session's copy is gone, so t2's changes apply to your project, /home/me/project.");
  });

  it("asks once whether to merge, singular (the user's answer of 2026-12-11) and plural (W83)", () => {
    expect(T.reviewQuestion(1, "/home/me/project")).toBe("Merge this 1 change into /home/me/project? [y/n]");
    expect(T.reviewQuestion(3, "/home/me/project")).toBe("Merge these 3 changes into /home/me/project? [y/n]");
  });

  it("says what a yes merged, singular and plural (W84)", () => {
    expect(T.mergedInto(1, "/home/me/project")).toBe("Merged 1 file into /home/me/project.");
    expect(T.mergedInto(4, "/home/me/project")).toBe("Merged 4 files into /home/me/project.");
  });

  it("says a yes met a conflict (W85)", () => {
    expect(T.reviewConflict("/home/me/project", ["src/a.ts", "src/b.ts"])).toBe(
      "Nothing was merged: these files were also changed in /home/me/project and could not be merged: src/a.ts, src/b.ts. The copy is kept.",
    );
  });

  it("asks before discarding a parent's kept copy with kept nested work, and says a no (W86)", () => {
    expect(
      T.discardNested("t2", [
        { id: "t3", description: "rename" },
        { id: "t4", description: "add tests" },
      ]),
    ).toBe("t2 has kept work of its own subagents: t3 (rename), t4 (add tests). Discard all of it? [y/n]");
    expect(T.discardNested("t2", [{ id: "t3", description: "rename" }])).toBe("t2 has kept work of its own subagents: t3 (rename). Discard all of it? [y/n]");
    expect(T.NOTHING_DISCARDED).toBe("Nothing was discarded.");
  });
});

describe("writerText: no raw escape character", () => {
  it("holds none in its file, and only newlines and read_file's tabs in its words", () => {
    const source = readFileSync(new URL("../../src/core/writerText.ts", import.meta.url), "utf8");
    expect(source.match(/[^\x20-\x7e\r\n]/g)).toBeNull();
    const words = [
      T.DELEGATE_DESCRIPTION,
      T.writerPrompt("/w", ["read_file", "delegate"]),
      T.conflictOff("t2", [{ path: "a" }], "/w", "/c", true),
      T.conflictOff("t2", [{ path: "a" }], "/w", "/c", false),
      T.conflictOn("t2", [{ path: "a" }], [{ path: "a", markers: "<<<<<<< x\n>>>>>>> y" }]),
      T.nothingMerged("t2", T.NOT_MERGED.stopped, true),
      T.mergeNotUndone("t2", "/f", [{ path: "a", backup: "/b" }, { path: "c" }, { path: "d.tmp", unread: true }]),
      ...Object.values(T.WRITER_STATES),
      ...Object.values(T.LEFT_OUT),
      ...Object.values(T.NOT_MERGED),
    ];
    for (const w of words) expect(w.match(/[^\x20-\x7e\n\t]/g)).toBeNull();
  });
});
