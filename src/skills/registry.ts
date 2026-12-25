import { realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SETTINGS_DIR } from "../core/datadir.js";
import { visible } from "../core/permissions.js";
import { errorText } from "../core/types.js";
import { readPlace, type Skill, skipped } from "./load.js";
import { walk } from "./walk.js";

// The one registry of skills for the process (release 10 plan, step 5): it reads the three places (the design, "Where
// skills are read from") and answers every later question about them. Nothing else reads a skills folder.

// The superpowers copy's built-in skills, found from the package root as src/memory/paths.ts finds its shipped file.
export const SUPERPOWERS = fileURLToPath(new URL("../../skills/superpowers", import.meta.url));
// Tachikoma's own four (release 10 plan, step 21b), found the same way.
export const TACHIKOMA = fileURLToPath(new URL("../../skills/tachikoma", import.meta.url));

const SKILLS = "skills";
// superpowers' own hook and its skills name each other `superpowers:<name>`, so that spelling finds whatever is listed
// under the bare name (plan Q4, the user's answer on 2026-12-02), but only a name the superpowers copy itself has (the
// step 21b review, the user's choice).
const PREFIX = "superpowers:";
const NO_LINKS = "Tachikoma does not follow links in skills folders";

// `home` and `root` (the project folder on the host, never the box's /work) are the caller's, never read from the
// environment here. `commands`: the built-in commands as typed, such as `/clear` (Q18 (a)). `builtIn`: the folders of
// built-in skills, the superpowers copy's first.
export interface Places {
  home: string;
  root: string;
  commands: readonly string[];
  builtIn?: readonly string[];
}

// A skills folder's state, kept from launch (Q22 (a), made exact in revision 3). There: its real place and identity,
// nothing missing. Not there: its nearest existing parent's real place and identity, and the folders missing between
// them. Refused: the line that says why, and nothing is ever read from it.
export type Kept = { real: string; id: string; missing: string[] } | { refused: string };

export interface MenuEntry {
  name: string;
  description: string;
  hint?: string;
}

const unreadable = (shown: string, err: unknown) =>
  `Could not read the skills folder ${visible(shown)} (${visible(errorText(err))}).`;
const refused = (shown: string, at: string, entry: string) =>
  `Skipped the skills folder ${visible(shown)}: ${visible(at)} ` +
  `${entry === "link" ? `is a link, and ${NO_LINKS}` : "is not a folder"}.`;

// The state of `<base>/.tachikoma/skills` at launch. The base, and a `.tachikoma` there, are resolved; from the first
// missing folder down, and at the skills folder itself, a link is refused.
async function keep(base: string): Promise<Kept> {
  const shown = path.join(base, SETTINGS_DIR, SKILLS);
  try {
    const top = await walk(await realpath(base), SETTINGS_DIR);
    if (top.entry === "missing")
      return { real: top.passed[0]!.path, id: top.passed[0]!.id, missing: [SETTINGS_DIR, SKILLS] };
    if (top.entry !== "folder" && top.entry !== "link") return { refused: refused(shown, top.at, top.entry) };
    const dot = await walk(await realpath(top.at), SKILLS);
    if (dot.entry === "missing") return { real: dot.passed[0]!.path, id: dot.passed[0]!.id, missing: [SKILLS] };
    if (dot.entry !== "folder") return { refused: refused(shown, dot.at, dot.entry) };
    const there = dot.passed.at(-1)!;
    return { real: there.path, id: there.id, missing: [] };
  } catch (err) {
    return { refused: unreadable(shown, err) };
  }
}

// The skills in a kept folder, reached only by walking down from what was kept, never by resolving it afresh.
async function readKept(
  kept: Kept,
  shown: string,
  source: Skill["source"],
): ReturnType<typeof readPlace> {
  if ("refused" in kept) return { skills: [], lines: [kept.refused] };
  try {
    const w = await walk(kept.real, kept.missing.join("/"));
    if (w.passed[0]!.id !== kept.id)
      return {
        skills: [], lines: [`Skipped the skills folder ${visible(shown)}: it is not the folder found at launch.`],
      };
    if (w.entry === "missing") return { skills: [], lines: [] };
    if (w.entry !== "folder") return { skills: [], lines: [refused(shown, w.at, w.entry)] };
    return await readPlace(w.at, source);
  } catch (err) {
    return { skills: [], lines: [unreadable(shown, err)], unread: true };
  }
}

export class Registry {
  // What the last read found: the skills as listed, and the lines to show for what it skipped or warns of.
  skills: Skill[] = [];
  lines: string[] = [];
  private by = new Map<string, Skill>();
  private commandNamed = new Set<Skill>();
  // The names and folder names the superpowers copy has: the only ones `superpowers:` takes.
  private superpowers = new Set<string>();
  // The built-in and personal skills' names and folder names, lowercased: a project skill named one is listed as
  // `project:name` (read).
  private reserved = new Set<string>();
  // The last reading started, done or failed.
  private last: Promise<unknown> = Promise.resolve();
  // The lines said already: the last taken reading's, and those of readings since that were not taken. A reading that
  // could not read a skills folder adds its own too, as it says nothing of what was there (the review of piece 2c-16).
  private told = new Set<string>();

  private constructor(
    private readonly places: Places,
    readonly kept: { user: Kept; project: Kept },
  ) {}

  static async open(places: Places): Promise<Registry> {
    const r = new Registry(places, { user: await keep(places.home), project: await keep(places.root) });
    await r.read();
    return r;
  }

  // Reads the three places again, so a skill saved since is seen everywhere at once. One reading after another, so an
  // older one never replaces what a newer one found (release 13a plan-stage2c, piece 15a-2). `sought`: the skill whose
  // folder was refused as another one, for which the skills are read again. Its folder may be only half copied back, or no
  // folder be read for a moment, which throws nothing and finds fewer skills, so the reading is then taken only if it finds
  // a skill in that folder, whatever its name, the folder's letter case ignored; else what was found before stays.
  // Gives the reading's lines not said before, for whoever asked for it to say (piece 2c-16): those at the opening are
  // said at launch, and one the last reading did not have is said again, as after /new-skill saved.
  read(sought?: Skill): Promise<string[]> {
    const reading = this.last.then(() => this.readPlaces(sought));
    this.last = reading.catch(() => {});
    return reading;
  }

  private async readPlaces(sought?: Skill): Promise<string[]> {
    const lines: string[] = [];
    const builtIn: Skill[] = [];
    const ours = new Set<string>();
    let unread = false;
    for (const [i, dir] of (this.places.builtIn ?? [SUPERPOWERS, TACHIKOMA]).entries()) {
      const r = await readPlace(dir, "builtin");
      builtIn.push(...r.skills);
      lines.push(...r.lines);
      if (r.unread) unread = true;
      if (i === 0) for (const s of r.skills) for (const n of [s.name, s.alias]) if (n !== undefined) ours.add(n);
    }
    const user = await readKept(this.kept.user, path.join(this.places.home, SETTINGS_DIR, SKILLS), "userSettings");
    const project = await readKept(
      this.kept.project, path.join(this.places.root, SETTINGS_DIR, SKILLS), "projectSettings");
    const folder = sought?.folder.toLowerCase();
    const found = [...builtIn, ...user.skills, ...project.skills];
    lines.push(...user.lines, ...project.lines);
    const fresh = () => lines.filter((l) => !this.told.has(l));
    if (folder !== undefined && !found.some((s) => s.folder.toLowerCase() === folder)) {
      const said = fresh();
      for (const l of said) this.told.add(l);
      return said;
    }
    // One skill per name from each place: the first in folder order, the rest skipped with one line each.
    const once = (skills: Skill[]) => {
      const seen = new Map<string, Skill>();
      for (const s of skills) {
        const first = seen.get(s.name);
        if (first) lines.push(skipped(s.folder, `the name "${visible(s.name)}" is already used by the skill in ` +
          `${visible(first.folder)}`));
        else seen.set(s.name, s);
      }
      return [...seen.values()];
    };
    // The user's skill replaces a built-in one; a project skill replaces nothing, and is listed as `project:name` when
    // its name is taken (the design, "Two skills with one name"): by a built-in or personal skill's name or folder's
    // name, in any letter case, as a typed name ignores case (Codex's final review).
    const users = once(user.skills);
    const listed = [...once(builtIn).filter((b) => !users.some((u) => u.name === b.name)), ...users];
    const taken = new Set(listed.flatMap((s) => [s.name, s.alias ?? s.name]).map((n) => n.toLowerCase()));
    for (const s of once(project.skills))
      listed.push(taken.has(s.name.toLowerCase()) ? { ...s, name: `project:${s.name}` } : s);
    // A skill named like a built-in command: the command wins when typed, the model still has the skill (Q18 (a)).
    const commands = new Set(this.places.commands.map((c) => c.toLowerCase()));
    this.commandNamed = new Set(listed.filter((s) => commands.has(`/${s.name.toLowerCase()}`)));
    for (const s of this.commandNamed) {
      const name = visible(s.name);
      lines.push(
        `The skill "${name}" in ${visible(s.folder)} has the name of the built-in command /${name}: ` +
          `typing /${name} in the window runs the command, and the model can still use the skill.`,
      );
    }
    // Every listed name first, then each folder's name that no listed name has taken; a project skill's folder name
    // also not when a built-in or personal skill has it in any letter case.
    this.by = new Map(listed.map((s) => [s.name, s]));
    for (const s of listed) {
      if (s.alias === undefined || this.by.has(s.alias)) continue;
      if (!(s.source === "projectSettings" && taken.has(s.alias.toLowerCase()))) this.by.set(s.alias, s);
    }
    this.skills = listed;
    this.lines = lines;
    this.superpowers = ours;
    this.reserved = taken;
    const said = fresh();
    this.told = new Set(unread || user.unread || project.unread ? [...this.told, ...lines] : lines);
    return said;
  }

  // Whether a project skill named `name` is listed as `project:name`, by the rule read uses (the draft review's note,
  // the user's choice after Codex's final review).
  projectTaken(name: string): boolean {
    return this.reserved.has(name.toLowerCase());
  }

  // The skill a spelling names: its listed name, its folder's name, or `superpowers:` and either when the superpowers
  // copy has that name.
  lookup(spelling: string): Skill | undefined {
    const bare = spelling.startsWith(PREFIX) ? spelling.slice(PREFIX.length) : undefined;
    return this.by.get(spelling) ?? (bare !== undefined && this.superpowers.has(bare) ? this.by.get(bare) : undefined);
  }

  // The skill a typed `/word` names, its letter case ignored (release 10 plan, step 15's review, the user's choice):
  // its exact spelling first, as lookup; otherwise the first listed name, in list order, then the first folder's name,
  // that matches it in any case, `superpowers:` in any case too. The model's `skill` tool keeps exact names (lookup).
  // Only skills the user may type count, so a hidden one never shadows another (step 15's review round 2).
  find(spelling: string): Skill | undefined {
    const exact = this.lookup(spelling);
    if (exact && this.typable(exact)) return exact;
    const any = (word: string) =>
      [...this.by].find(([name, s]) => this.typable(s) && name.toLowerCase() === word)?.[1];
    const lower = spelling.toLowerCase();
    const bare = lower.startsWith(PREFIX) ? lower.slice(PREFIX.length) : undefined;
    const ours = bare !== undefined && [...this.superpowers].some((n) => n.toLowerCase() === bare);
    return any(lower) ?? (bare !== undefined && ours ? any(bare) : undefined);
  }

  // A skill the user may type: one they may run whose name no built-in command has.
  private typable(s: Skill): boolean {
    return s.userInvocable && !this.commandNamed.has(s);
  }

  // The `/` menu's skills: those the user may type.
  menu(): MenuEntry[] {
    return this.skills
      .filter((s) => this.typable(s))
      .map((s) => ({ name: s.name, description: s.description, hint: s.argumentHint }));
  }

  // The skills the model may use; the list's limits and `paths` are the listing's (step 8).
  model(): Skill[] {
    return this.skills.filter((s) => !s.disableModelInvocation);
  }
}
