import { appendFileSync, lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { privateDir, readPrivate } from "../auth/private.js";
import { dataDir, projectFile } from "../core/datadir.js";

// The user's answers to whether a project's MCP server may start (release 8c plan, choice 24): yes, no, or none. Each
// answer holds the entry it was given for (ServerConfig.written), and counts only for that entry, so a git pull that
// changes a server's command cannot start it unasked: the changed entry is asked about again. An answer also holds the
// setup it was given for (8c-2a plan, Task 2, decision 11): `host`, one of the four box setups, `helper` or
// `no helper`, or none. It counts for that setup only, so a yes for the box never starts the server on this computer.
export interface Answers {
  get(name: string, entry: string, setup?: string): boolean | undefined;
  set(name: string, entry: string, yes: boolean, setup?: string): void;
  reset(name: string): void;
}

type Answer = { entry: string; yes: boolean };
type Line = ({ name: string; setup?: string } & Answer) | { name: string; reset: true };

// A killed process or a full disk can leave a half-written line; it is skipped, so the rest still count. Only a reset of
// true is a reset, so a line with a yes and a reset of false is that yes. An answer without its entry is damaged, as it
// cannot say which entry it was given for. A line gains its setup when that is text.
function parse(line: string): Line | undefined {
  try {
    const l = JSON.parse(line);
    if (typeof l?.name !== "string") return undefined;
    if (l.reset === true) return { name: l.name, reset: true };
    if (typeof l.entry === "string" && typeof l.yes === "boolean") {
      return { name: l.name, entry: l.entry, yes: l.yes, ...(typeof l.setup === "string" && { setup: l.setup }) };
    }
  } catch {}
  return undefined;
}

// Each name's answers by setup, "" for none, which is also what a line saved by 8c has. 8c ran every server on this
// computer, so a `host` lookup with no `host` answer takes the one for none; any `host` answer wins over it.
// Shared by answersFor and launchAnswers; a reset forgets every setup of a name (choice 2 (b)).
function keeper(): Answers {
  const answers = new Map<string, Map<string, Answer>>();
  return {
    get(name, entry, setup = "") {
      const kept = answers.get(name);
      const answer = kept?.get(setup) ?? (setup === "host" ? kept?.get("") : undefined);
      return answer?.entry === entry ? answer.yes : undefined;
    },
    set(name, entry, yes, setup = "") {
      const kept = answers.get(name) ?? new Map<string, Answer>();
      answers.set(name, kept.set(setup, { entry, yes }));
    },
    reset: (name) => void answers.delete(name),
  };
}

// The project's answers, in a private file in the data folder named after the project's real path, one line per answer,
// the last line for a name's setup winning. Read once here; each answer is one line appended, as the error log's rows
// are, so two windows in one project keep each other's. Nothing is written, nor its folder made (which starts
// PowerShell on Windows), until the user answers. `warn` gets readPrivate's note that it made the file private, as the
// prompt history's does.
export function answersFor(root: string, dir: string = dataDir(), warn: (message: string) => void = () => {}): Answers {
  const file = projectFile("mcp-answers", root, dir);
  const answers = keeper();
  const text = lstatSync(file, { throwIfNoEntry: false }) ? (readPrivate(file, warn) ?? "") : "";
  for (const l of text.split("\n").map(parse)) {
    if (!l) continue;
    if ("reset" in l) answers.reset(l.name);
    else answers.set(l.name, l.entry, l.yes, l.setup);
  }
  // A half-written last line is ended first, as the transcript's mend does, so the next answer is not joined to it and
  // lost: a lost reset would leave the old yes in force.
  let ended = text === "" || text.endsWith("\n");
  const append = (line: Line) => {
    privateDir(path.dirname(file));
    appendFileSync(file, `${ended ? "" : "\n"}${JSON.stringify(line)}\n`, { encoding: "utf8", mode: 0o600 });
    ended = true;
  };
  return {
    get: answers.get,
    // Kept here first, so an answer whose line cannot be written still holds for this launch; the write's failure is
    // thrown for the launch to say (release 8c plan, choice 50). A setup of none is left out of the line, as in 8c's.
    set(name, entry, yes, setup) {
      answers.set(name, entry, yes, setup);
      append({ name, entry, yes, ...(setup !== undefined && { setup }) });
    },
    // Forgotten only once its line is written, so a reset that cannot be written leaves the answer in force, here as in
    // the file, which the next launch reads (choice 52).
    reset(name) {
      append({ name, reset: true });
      answers.reset(name);
    },
  };
}

// The project's real path, as projectFile (src/core/datadir.ts) names the answers' file by it.
function realPath(root: string): string {
  try {
    return realpathSync.native(root);
  } catch {
    return path.resolve(root);
  }
}

// The project's answers for a launch (choice 24), read once, the first time a project's server needs one. A file that
// cannot be read throws, then and at every later call. The file is named by the project folder's real path as it is
// when this is made, at the launch, so a folder written another way (an 8.3 short name, a link) and gone by the time a
// server first needs its answers still finds them (the user's choice after the release 11 CI failures).
export function answersOnce(root: string, dir: string = dataDir(), warn: (message: string) => void = () => {}): () => Answers {
  const real = realPath(root);
  let answers: Answers | undefined;
  let unread: { err: unknown } | undefined;
  return () => {
    if (unread) throw unread.err;
    try {
      return (answers ??= answersFor(real, dir, warn));
    } catch (err) {
      unread = { err };
      throw err;
    }
  };
}

// Answers kept for this launch only, written nowhere: the window's, when the project's file could not be read, so each
// server asked about again starts or not as the user says, and is asked about at the next launch too (release 8c plan,
// Task 9).
export function launchAnswers(): Answers {
  return keeper();
}
