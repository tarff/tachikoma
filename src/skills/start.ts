import { readFileSync } from "node:fs";
import path from "node:path";
import { visible } from "../core/permissions.js";
import { type Registry, SUPERPOWERS } from "./registry.js";

// The text given to the lead at session start (release 10 plan, step 20; the design, "At session start"), in
// superpowers' own form, its session-start hook's words with only the tool's name changed to Tachikoma's (the user's
// choice at step 19): the listed using-superpowers skill's text as written, its frontmatter removed, nothing filled in
// and no command run (step 19, Q3 (a)); then Tachikoma's tool map, always the built-in copy's, whoever's
// using-superpowers is listed (Q26 (a)); then, on a Windows host with the sandbox off where Git Bash is found, the line
// giving its path (Q28 part 1, narrowed at step 19). Both texts lose only their blank lines at either end, so one blank
// line parts each piece.

// The skill and the map, beside the other harnesses' maps (MANIFEST.json, addedByTachikoma).
const USING = "using-superpowers";
const MAP = path.join(SUPERPOWERS, USING, "references", "tachikoma-tools.md");
const BOLD =
  "**Below is the full content of your 'superpowers:using-superpowers' skill - your introduction to using skills. " +
  "For all other skills, use the 'skill' tool:**";

// `superpowers`: the setting, read at launch (Q13 (a)); false, no text, the skills still listed. `where`: "box" exactly
// when the sandbox is on (cli.tsx), as for a skill's folder line (invoke.ts). `gitBash`: the lookup hooks use
// (exec/env.ts), which a test gives.
export interface Starting {
  superpowers: boolean | undefined;
  registry: Pick<Registry, "lookup">;
  platform: NodeJS.Platform;
  where: "host" | "box";
  gitBash: () => string | null;
}

const blankEnds = (text: string) => text.replace(/^(\r?\n)+|(\r?\n)+$/g, "");

// The text as it is each time it is given, the registry's using-superpowers then (a user's own replaces the built-in);
// none when the setting is false, or when no using-superpowers is listed, or when the one listed is for the user only
// (`disable-model-invocation: true`), read from the registry's skill, not its text (Codex's second final review, the
// user's choice): still the user's to type.
export function sessionStart(s: Starting): (() => string | undefined) | undefined {
  if (s.superpowers === false) return undefined;
  return () => {
    const skill = s.registry.lookup(USING);
    if (!skill || skill.disableModelInvocation) return undefined;
    const map = blankEnds(readFileSync(MAP, "utf8"));
    const parts = ["<EXTREMELY_IMPORTANT>\nYou have superpowers.", BOLD, blankEnds(skill.body), map];
    const bash = s.platform === "win32" && s.where === "host" ? s.gitBash() : null;
    if (bash !== null) {
      const shown = visible(bash);
      parts.push(
        `On this Windows host Git Bash is at ${shown}. To run a skill's script with it from PowerShell: ` +
          `& '${shown.replaceAll("'", "''")}' '<the script's full path>' <arguments>`,
      );
    }
    return `${parts.join("\n\n")}\n</EXTREMELY_IMPORTANT>`;
  };
}
