import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import { visible } from "../core/permissions.js";
import { errorText } from "../core/types.js";
import { agentNotRead } from "../core/writerText.js";
import { readFrontmatter, RESTRICTIONS } from "./frontmatter.js";
import { walk, type Walked } from "./walk.js";

// One skill file made into a skill, and one skills folder read (release 10 plan, step 5). With no `name` the folder's
// name is used, with no `description` the body's first non-empty line, and the folder's name also finds a skill whose
// `name` differs (Claude Code's skills page; the before-build checks, section D, items 1 to 3).
// Names are read leniently
// (plan Q20 (a)): any name that can be typed loads. Links are never followed (Q22 (a)).

// Where a skill came from, as Claude Code's hooks name it in `command_source` (the before-build checks, the user's
// answer 3).
export type Source = "builtin" | "userSettings" | "projectSettings";

export interface Skill {
  name: string; // as listed: `project:name` for a project skill whose name is taken (registry.ts)
  alias?: string; // the folder's name, when the frontmatter sets another name
  description: string;
  whenToUse?: string;
  arguments: string[];
  argumentHint?: string;
  disableModelInvocation: boolean;
  userInvocable: boolean;
  disallowedTools: string[];
  shell?: string;
  context?: string;
  agent?: string;
  model?: string;
  effort?: string;
  paths: string[];
  background: boolean; // on unless the skill says otherwise; acted on for a fork skill only
  notActedOn: string[];
  body: string;
  source: Source;
  folder: string;
  folderId: string; // the folder's identity on disk (walk.ts), by which files.ts knows it again
}

export interface Loaded {
  skill?: Skill;
  lines: string[];
}

const NO_LINKS = "Tachikoma does not follow links in skills folders";

// A name that can be typed as `/name`: no space, no `/` and no `:` (plan Q20 (a)), and not empty.
const typeable = (name: string) => name !== "" && !/[\s/:]/.test(name);
// A name with a control character, "<" or ">" is refused (the user's choice after step 8's review):
// the name reaches the
// model's list as written, and the list's text is cleaned of these as Claude Code's skills page says.
const plain = (name: string) => !/[\p{Cc}<>]/u.test(name);

// The fields that take something away from a skill: one of the wrong kind skips the whole skill, so a restriction is
// never lost without a word (the user's choice after step 5's review). Any other field of the wrong kind is not used.
// The list itself is frontmatter.ts's, which takes an empty or null one as of the wrong kind.
export { RESTRICTIONS };
// Frontmatter that cannot be read but names a restriction as a key skips the skill too (the user's choice in step 5's
// second review): a line that starts, after any spaces or tabs, with one of those names, bare or in quotes, then any
// spaces or tabs and a colon. Frontmatter never closed counts as not read, its text after the opening line looked
// through (Codex's final review).
const NAMED_RESTRICTION = /^[ \t]*(["']?)(disable-model-invocation|disallowed-tools)\1[ \t]*:/m;

export const skipped = (folder: string, why: string) => `Skipped the skill in ${visible(folder)}: ${why}.`;

// A fork skill's `agent` (release 12b plan, step 30; choice 8): left out or `general-purpose`, the skill writes;
// `Explore` and `Plan` read, and so does any other name, as Tachikoma does not read agent files, which its load line
// says (W89). Names are matched as Claude Code writes them (answers.md, answer 107).
const READERS = ["Explore", "Plan"];
export const writes = (skill: Pick<Skill, "agent">) => skill.agent === undefined || skill.agent === "general-purpose";

// The skill in `folder` whose SKILL.md holds `text`. `folderId`: the folder's identity as the walk found it; left out,
// it is no folder's, so none of the skill's files is read (files.ts).
export function skillFrom(text: string, folder: string, source: Source, folderId = ""): Loaded {
  const f = readFrontmatter(text);
  const dir = path.basename(folder);
  const name = f.fields.name ?? dir;
  if (name === "") return { lines: [skipped(folder, "its name is empty, so it cannot be typed as a command")] };
  if (!typeable(name))
    return { lines: [skipped(folder, `its name "${visible(name)}" cannot be typed as a command ` +
      `(it has a space, "/" or ":")`)] };
  if (!plain(name))
    return { lines: [skipped(folder, `its name "${visible(name)}" has a control character, "<" or ">", ` +
      `which a skill name may not have`)] };
  const restriction = f.ignored.find((i) => RESTRICTIONS.includes(i.field));
  if (restriction)
    return { lines: [skipped(folder, `its "${restriction.field}" field is not ${restriction.want}, ` +
      `and a skill is not loaded without its restrictions`)] };
  const named = f.broken !== undefined || f.notFields
    ? NAMED_RESTRICTION.exec(f.yaml ?? "")
    : f.unclosed !== undefined ? NAMED_RESTRICTION.exec(f.unclosed) : null;
  if (named)
    return { lines: [skipped(folder, `its frontmatter cannot be read and names the restriction "${named[2]}", ` +
      `and a skill is not loaded without its restrictions`)] };
  const lines: string[] = [];
  if (f.broken !== undefined)
    lines.push(
      `The skill in ${visible(folder)} has frontmatter that is not valid YAML, so it loads with no settings. ` +
        `The YAML reader said: ${visible(f.broken)}.`,
    );
  if (f.notFields) lines.push(`The skill in ${visible(folder)} has frontmatter that is not a set of fields, ` +
    `so it loads with no settings.`);
  // Approved by the user, 2026-12-04 (Codex's final review): a file never closed loads as all body.
  if (f.unclosed !== undefined)
    lines.push(`The skill in ${visible(folder)} starts with a --- line but has no closing ---, ` +
      "so it loads with no settings, the whole file as its steps.");
  for (const i of f.ignored)
    lines.push(`The skill in ${visible(folder)}: its "${i.field}" field is not ${i.want}, so it is not used.`);
  // W89, only for a skill that forks, the only kind `agent` decides anything for (answer 107).
  const { agent } = f.fields;
  if (f.fields.context === "fork" && !writes(f.fields) && !READERS.includes(agent!))
    lines.push(`The skill in ${visible(folder)}: ${agentNotRead(visible(agent!))}.`);
  const { name: _, ...fields } = f.fields;
  const skill: Skill = {
    name,
    ...(dir !== name && typeable(dir) && plain(dir) ? { alias: dir } : {}),
    ...fields,
    description: f.fields.description ?? f.body.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== "") ?? "",
    arguments: f.fields.arguments ?? [],
    disableModelInvocation: f.fields.disableModelInvocation ?? false,
    userInvocable: f.fields.userInvocable ?? true,
    disallowedTools: f.fields.disallowedTools ?? [],
    paths: f.fields.paths ?? [],
    background: f.fields.background ?? true,
    notActedOn: f.notActedOn,
    body: f.body,
    source,
    folder,
    folderId,
  };
  return { skill, lines };
}

// The whole text of the SKILL.md at `below` in the skills folder `dir`, which the walk found as `w`, or why its skill
// is skipped (release 13a, piece 15a-0b). It is read from the opened file: one known to have a second name (a hard
// link) is not read, and once it is read the skill's folder and the file there must still be the ones found and opened,
// so the text belongs to the folder whose identity the skill keeps.
async function mainText(dir: string, below: string, w: Walked): Promise<{ text: string } | { why: string }> {
  const handle = await open(w.at, "r");
  try {
    const st = await handle.stat({ bigint: true });
    if (st.isFile() && st.nlink > 1n) return { why: "its SKILL.md has other names (hard links)" };
    const text = await handle.readFile("utf8");
    const again = await walk(dir, below);
    const same = again.entry === "file" && again.passed.at(-1)!.id === w.passed.at(-1)!.id;
    const now = same ? await lstat(again.at, { bigint: true }) : undefined;
    if (now?.dev !== st.dev || now.ino !== st.ino) return { why: "its SKILL.md changed as it was read" };
    return { text };
  } finally {
    await handle.close();
  }
}

// Every skill in the skills folder `dir`, in its folders' name order.
// A plain file there is passed over; a folder with no
// SKILL.md, or one that cannot be read, and a link, are skipped with one line each. `unread`: `dir` itself could not be read.
export async function readPlace(dir: string, source: Source): Promise<{ skills: Skill[]; lines: string[]; unread?: true }> {
  const out = { skills: [] as Skill[], lines: [] as string[] };
  let names: { name: string; link: boolean }[];
  try {
    names = (await readdir(dir, { withFileTypes: true }))
      .filter((e) => e.isSymbolicLink() || e.isDirectory())
      .map((e) => ({ name: e.name, link: e.isSymbolicLink() }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch (err) {
    out.lines.push(`Could not read the skills folder ${visible(dir)} (${visible(errorText(err))}).`);
    return { ...out, unread: true };
  }
  for (const { name, link } of names) {
    const folder = path.join(dir, name);
    if (link) {
      out.lines.push(skipped(folder, `it is a link, and ${NO_LINKS}`));
      continue;
    }
    try {
      const below = path.join(name, "SKILL.md");
      const w = await walk(dir, below);
      if (w.entry === "missing") out.lines.push(skipped(folder, "it has no SKILL.md"));
      else if (w.entry === "link") out.lines.push(skipped(folder, `its SKILL.md is a link, and ${NO_LINKS}`));
      else if (w.entry !== "file" || w.rest.length > 0) out.lines.push(skipped(folder, "its SKILL.md is not a file"));
      else {
        const main = await mainText(dir, below, w);
        if ("why" in main) {
          out.lines.push(skipped(folder, main.why));
          continue;
        }
        const loaded = skillFrom(main.text, folder, source, w.passed.at(-1)!.id);
        if (loaded.skill) out.skills.push(loaded.skill);
        out.lines.push(...loaded.lines);
      }
    } catch (err) {
      out.lines.push(skipped(folder, `its SKILL.md could not be read (${visible(errorText(err))})`));
    }
  }
  return out;
}
