import { visible } from "../core/permissions.js";
import { isMcp, isTachikoma, tachikomaName } from "../hooks/tools.js";

// A skill's `disallowed-tools` turned into the names of the Tachikoma tools it takes away (release 10 plan, step 11; the
// design, "disallowed-tools"): Tachikoma's own names as they are, Claude Code's through the table the hooks use (`Bash`
// is `shell`), and an MCP tool's full name as it is. A pattern such as `Bash(rm *)` takes the whole tool, which is
// stricter than the skill meant and never looser, and a line says so; a name Tachikoma does not know gets a line and
// takes nothing. `lines` are for the user.
export function toolsTaken(skill: string, given: readonly string[]): { names: string[]; lines: string[] } {
  const names = new Set<string>();
  const lines: string[] = [];
  for (const entry of given) {
    const open = entry.indexOf("(");
    const pattern = open > 0 && entry.endsWith(")");
    const name = tachikomaName(pattern ? entry.slice(0, open) : entry);
    if (!isTachikoma(name) && !isMcp(name)) {
      lines.push(`/${visible(skill)} names "${visible(entry)}" in disallowed-tools, which is not a tool Tachikoma knows; nothing is taken away for it.`);
      continue;
    }
    if (pattern) lines.push(`/${visible(skill)} takes the whole ${visible(name)} tool away for "${visible(entry)}": Tachikoma cannot take away part of a tool.`);
    names.add(name);
  }
  return { names: [...names], lines };
}
