import path from "node:path";
import { parseDocument } from "yaml";
import { SETTINGS_DIR } from "../../core/datadir.js";
import { visible } from "../../core/permissions.js";
import { errorText } from "../../core/types.js";
import type { Field } from "../../mcp/forms.js";
import { checked } from "../../skills/draft.js";
import { readFrontmatter } from "../../skills/frontmatter.js";
import type { Kept } from "../../skills/registry.js";
import { look, write } from "../../skills/save.js";
import type { Fns } from "../App.js";
import type { Line } from "../describe.js";
import { gray } from "./constants.js";
import type { UI } from "./state.js";

// The review of a skill's draft (release 10 plan, step 25; the design's "The user's review"): the draft shown whole,
// escaped as a hook's words are, with the line saying why when it cannot be saved, then its choices, asked in the
// prompt's place as a server's form asks a pick (Field.tsx, App.tsx): save to the user's skills folder or the
// project's on the host, both only for a draft that passes step 23's check; edit it in the editor, then back to the
// choices with the edited text shown and checked again; drop it. A save looks first (src/skills/save.ts), asks about a
// name already there (replace it, or give this one another name, the frontmatter's name changed to it), then writes;
// a place that changed meanwhile, a refusal and an error each say their line and come back to the choices. Nothing is
// saved without the user's pick, in every mode: no gate and no judge is asked. The queue waits meanwhile, as for a
// turn; Esc at the choices drops the draft, and at a later question goes back to the choices.

type Place = "user" | "project";
const SKILLS = "skills";
const FILE = "SKILL.md";

// The words, approved at step 25's review with their colours.
const REVIEW_WORDS = {
  question: "What to do with this draft: ",
  user: `Save to your skills folder, ${path.join("~", SETTINGS_DIR, SKILLS)}`,
  project: `Save to this project's skills folder, ${path.join(SETTINGS_DIR, SKILLS)}`,
  edit: "Edit it in the editor first",
  drop: "Drop it",
  listedAs: (name: string) =>
    `${name} is taken, so in this project's skills folder it would be listed as project:${name}.`,
  dropped: "The draft was dropped; nothing was saved.",
  there: (file: string) => `There is already a skill at ${file}: `,
  replace: "Replace it",
  rename: "Give this one another name",
  newName: "Another name: ",
  renamed: (name: string) => `The draft's name is now ${name}.`,
  saved: (file: string, typed?: string) => `Saved ${file}${typed === undefined ? "" : `; type /${typed} to run it`}.`,
  changed: (file: string) => `Nothing was saved: ${file} changed while you were asked.`,
  failed: (reason: string) => `The skill could not be saved (${reason}).`,
  name: "Nothing was saved: the draft's name is not one a skill can be saved under.",
  skipped: (folder: string) => `Nothing was saved: ${folder} was skipped at launch.`,
  notFound: (folder: string) => `Nothing was saved: ${folder} is not the folder found at launch.`,
  link: (file: string) =>
    `Nothing was saved: ${file}, or a folder on the way to it, is a link or junction, and Tachikoma does not follow ` +
    "links in skills folders.",
  other: (file: string) =>
    `Nothing was saved: something on the way to ${file} is not a folder, or the file there is not a plain file.`,
};
const W = REVIEW_WORDS;
const FOLDER: Record<Place, string> = { user: "your skills folder", project: "this project's skills folder" };
const red = (text: string): Line => ({ text, color: "error" });

// The draft with its frontmatter's name changed (step 22a's note: a rename rewrites the name the text is saved with),
// the rest of the frontmatter, its comments and the steps as they were.
export function renamed(draft: string, name: string): string {
  const { yaml, body } = readFrontmatter(draft);
  const doc = parseDocument(yaml ?? "");
  doc.set("name", name);
  return `---\n${doc.toString({ lineWidth: 0 })}---\n${body}`;
}

export const review = (ui: UI, fns: Fns) => {
  // The ids of the review's questions count down from -1, apart from a server's form's, which count up from 1.
  let asked = 0;
  // One question in the prompt's place, as App.tsx asks a server's form's field: what was typed or picked, or null for
  // Esc, Ctrl-C or the review's stop.
  const ask = (field: Field, signal: AbortSignal, given?: string) =>
    new Promise<string | string[] | null>((resolve) => {
      if (signal.aborted) return resolve(null);
      const id = -++asked;
      let open = true;
      const done = (answer: string | string[] | null) => {
        if (!open) return;
        open = false;
        signal.removeEventListener("abort", stop);
        ui.setForm((f) => (f?.id === id ? null : f));
        resolve(answer);
      };
      const stop = () => done(null);
      signal.addEventListener("abort", stop, { once: true });
      fns.closeDetail();
      ui.setForm({ id, field, ...(given !== undefined && { given }), done });
      void fns.comeBack();
    });
  const pick = async (signal: AbortSignal, question: string, choices: string[]) => {
    const options = choices.map((c) => ({ value: c, label: c }));
    const field: Field = { name: "choice", question, required: true, kind: "pick", multi: false, options, start: [] };
    const got = await ask(field, signal);
    return Array.isArray(got) ? got[0] : null;
  };

  // The draft shown whole, each line escaped, tabs kept, then the line saying why it cannot be saved, when it cannot.
  const show = (draft: string) => {
    const lines: Line[] = draft.split(/\r?\n/).map((text) => ({ text: visible(text, { tabs: true }) }));
    const c = checked(draft);
    if ("problem" in c) lines.push(red(c.problem));
    fns.say(...lines);
  };

  // Another name, asked until it passes the check with the frontmatter changed to it, the line saying why each time it
  // does not; none for Esc.
  const newName = async (signal: AbortSignal, draft: string) => {
    let given: string | undefined;
    for (;;) {
      const field: Field = { name: "name", question: W.newName, required: true, kind: "text", start: "" };
      const got = await ask(field, signal, given);
      if (got === null) return undefined;
      const name = (Array.isArray(got) ? got.join("") : got).trim();
      const next = renamed(draft, name);
      const c = checked(next);
      if ("name" in c) return { draft: next, name: c.name };
      fns.say(red(c.problem));
      given = name;
    }
  };

  // Why a look found no place to write, in words: the name; the skills folder skipped at launch, or not the one found
  // then; a link or something not a folder on the way, named by the file the save would write.
  const refusal = (why: "name" | "launch" | "link" | "other", kept: Kept, place: Place, name: string | undefined) => {
    if (why === "name" || name === undefined) return W.name;
    if ("refused" in kept) return W.skipped(FOLDER[place]);
    if (why === "launch") return W.notFound(FOLDER[place]);
    const file = visible(path.join(kept.real, ...kept.missing, name, FILE));
    return why === "link" ? W.link(file) : W.other(file);
  };

  // How the skill saved in `folder` is typed, as the read just made lists it: under its name, or `project:name`, when
  // that name is this very folder's skill and the user may type it; none otherwise, as for a skill named like a
  // built-in command or one the read skipped (step 25's second review, the user's choice).
  const typedAs = (folder: string, name: string) =>
    [name, `project:${name}`].find((n) => {
      const s = ui.skills!.lookup(n);
      return s !== undefined && s.name === n && s.folder === folder && ui.skills!.find(n) === s;
    });

  // A save to `place`: the look, then for a name already there the question, then the write. Undefined once saved:
  // the skills read again, so the `/` menu, a typed `/name` and the model's list have it, then the saved line, naming
  // `/name` only when that read lists the file under it, then any line that read gives that the last did not, grey
  // as at launch (step 25's review, the user's choice: "Show warnings"); a read that fails gives the plain saved line,
  // then its own red line. Otherwise the draft to come back to the choices with, renamed when it was. An error from
  // the look or the write (a folder removed meanwhile, one that cannot be written) says its line, as a refusal and a
  // change do.
  const save = async (signal: AbortSignal, place: Place, first: string): Promise<string | undefined> => {
    const skills = ui.skills!;
    const kept = skills.kept[place];
    let draft = first;
    // The line, then back to the choices with the draft as it is now.
    const stopped = (line: string) => {
      fns.say(red(line));
      return draft;
    };
    const failed = (err: unknown) => stopped(W.failed(visible(errorText(err))));
    for (;;) {
      const found = await look(kept, draft).catch((err: unknown) => ({ error: err }));
      if ("error" in found) return failed(found.error);
      if ("refused" in found) return stopped(refusal(found.refused, kept, place, readFrontmatter(draft).fields.name));
      const file = visible(path.join(found.passed[0]!.path, ...found.below));
      if (found.state === "taken") {
        const got = await pick(signal, W.there(file), [W.replace, W.rename]);
        if (got === null) return draft;
        if (got === W.rename) {
          const next = await newName(signal, draft);
          if (!next) return draft;
          draft = next.draft;
          fns.say(gray(W.renamed(next.name)));
          continue;
        }
      }
      const written = await write(found).catch((err: unknown) => ({ error: err }));
      if ("error" in written) return failed(written.error);
      if (written.kind === "changed") return stopped(W.changed(file));
      const before = new Set(skills.lines);
      try {
        await skills.read();
      } catch (err) {
        fns.say(gray(W.saved(file)), red(visible(errorText(err))));
        return undefined;
      }
      const folder = path.join(found.passed[0]!.path, ...found.below.slice(0, -1));
      const fresh = skills.lines.filter((l) => !before.has(l));
      fns.say(gray(W.saved(file, typedAs(folder, found.name))), ...fresh.map(gray));
      return undefined;
    }
  };

  // The review, from the draft as the lead gave it. Its own stop, as a turn's, which ends any question up; the queue
  // waits for it as for a turn. Anything else that goes wrong says its line, as perform's commands do, so nothing is
  // left waiting.
  const reviewDraft = async (first: string) => {
    const { signal } = (ui.abort.current = new AbortController());
    ui.working.current = true;
    let draft = first;
    // The grey line saying a project save would be listed as `project:name`, said once for each name it is said for,
    // above the choices, whole, as a one-row note would be cut at the screen's width.
    let noted: string | undefined;
    try {
      show(draft);
      for (;;) {
        const c = checked(draft);
        const name = "name" in c && ui.skills ? c.name : undefined;
        const choices = [...(name !== undefined ? [W.user, W.project] : []), W.edit, W.drop];
        // Said by the registry's own rule: a built-in or personal skill's name or folder's name, in any letter case
        // (the user's choice after Codex's final review).
        const note = name !== undefined && ui.skills!.projectTaken(name) ? W.listedAs(name) : undefined;
        if (note !== undefined && note !== noted) fns.say(gray(note));
        noted = note;
        const got = await pick(signal, W.question, choices);
        if (got === null || got === W.drop) return fns.say(gray(W.dropped));
        if (got === W.edit) {
          const edited = await fns.editDraft(draft);
          if (edited !== undefined) {
            draft = edited;
            show(draft);
          }
          continue;
        }
        const back = await save(signal, got === W.user ? "user" : "project", draft);
        if (back === undefined) return;
        draft = back;
      }
    } catch (err) {
      fns.say(red(visible(errorText(err))));
    } finally {
      ui.working.current = false;
    }
  };
  return { reviewDraft };
};
