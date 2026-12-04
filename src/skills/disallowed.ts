import { visible } from "../core/permissions.js";
import { isMcp, TACHIKOMA_TOOLS, tachikomaName } from "../hooks/tools.js";

// A skill's `disallowed-tools` turned into the names of the Tachikoma tools it takes away (release 10 plan, step 11;
// the design, "disallowed-tools"): Tachikoma's own names as they are, Claude Code's through the table the hooks use
// (`Bash` is `shell`), and an MCP tool's full name as it is. A pattern such as `Bash(rm *)` takes the whole tool (on a
// name ending in `*`, every tool it starts), which is stricter than the skill meant and never looser, and a line says
// so; a name Tachikoma does not know gets a line and takes nothing. A name ending in `*` is kept as it is, for the
// session to take every tool whose name starts with the part before it, MCP tools found later included (the user's
// choice at step 11's review); it must start an MCP name or one of Tachikoma's tools', and a bare `*` takes every
// tool, being stricter, never looser. A `*` anywhere else is not read: that name is unknown. `lines` are for the user.
export function toolsTaken(skill: string, given: readonly string[]): { names: string[]; lines: string[] } {
  const names = new Set<string>();
  const lines: string[] = [];
  for (const entry of given) {
    const open = entry.indexOf("(");
    const pattern = open > 0 && entry.endsWith(")");
    const written = pattern ? entry.slice(0, open) : entry;
    const star = written.indexOf("*");
    const name = star < 0 ? tachikomaName(written) : written;
    if (!(star < 0
      ? TACHIKOMA_TOOLS.includes(name) || isMcp(name)
      : star === name.length - 1 && starts(name.slice(0, -1)))) {
      lines.push(`/${visible(skill)} names "${visible(entry)}" in disallowed-tools, ` +
        `which is not a tool Tachikoma knows; nothing is taken away for it.`);
      continue;
    }
    const taken = star < 0 ? `the whole ${visible(name)} tool` : `every ${visible(name)} tool`;
    if (pattern) lines.push(`/${visible(skill)} takes ${taken} away for "${visible(entry)}": ` +
      `Tachikoma cannot take away part of a tool.`);
    names.add(name);
  }
  return { names: [...names], lines };
}

// Whether the start of a name can start an MCP tool's (mcp__<server>__<tool>) or one of Tachikoma's tools'.
const starts = (prefix: string) =>
  prefix.startsWith("mcp__") || "mcp__".startsWith(prefix) || TACHIKOMA_TOOLS.some((t) => t.startsWith(prefix));
