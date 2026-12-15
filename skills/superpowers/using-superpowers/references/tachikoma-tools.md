# Tachikoma Tool Mapping

Skills speak in actions ("dispatch a subagent", "create a todo", "read a file"). In Tachikoma these
resolve to the tools below.

| Action skills request | Tachikoma tool |
|---|---|
| Read a file | `read_file` |
| Create a new file | `write_file` |
| Edit a file | `edit_file` |
| Delete a file | `shell`; Tachikoma has no delete tool |
| Run a shell command | `shell` |
| Search file contents | `search_files` |
| Find files by name | `find_files` |
| Fetch a URL or search the web | None: Tachikoma has no web tool of its own |
| Dispatch a subagent | `delegate`; its subagent reads, or with `write: true` changes files in its own copy |
| Task tracking ("create a todo", "mark complete") | `todo` |
| Invoke a skill | `skill` |

Work that a skill hands a subagent and that changes files, do yourself.

Tachikoma has no plan mode.

When a skill mentions your instructions file, in Tachikoma that is the project's `CLAUDE.md` or
`AGENTS.md`. Tachikoma also looks for `.claude/CLAUDE.md` and `CLAUDE.local.md` in the project, for
those four files in the folders above it, and for the user's own `CLAUDE.md` and `AGENTS.md`; each
one it read is in the system prompt with its path.

## Skills and their files

Call `skill` with the skill's name; `superpowers:brainstorming` and `brainstorming` name the same
skill. When a skill's text names a file that comes with it, such as `references/fix-loop.md` or
`./implementer-prompt.md`, read it by calling `skill` with the skill's name and that path in
`file`. This works in the sandbox too.

## Shell commands and a skill's scripts

`shell` runs commands with PowerShell on a Windows host, with sh on macOS and Linux, and with bash
in the sandbox. A shell command, a skill's script included, may not be allowed to run: the user may
say no, and when Tachikoma runs with no one to ask, it may refuse every command. The tool result
says so.

Some skills come with scripts and say to run them, such as `bash scripts/sdd-workspace PLAN_FILE`.
Outside the sandbox, after any line the user typed, a skill's text begins with a line naming the
skill's folder, and you run such a script by its full path, the skill's folder followed by the
script's path in it, with the program the skill gives it (such as `bash` or `node`), or with bash if
it gives none.

On a Windows host outside the sandbox, `bash` typed in PowerShell may start WSL rather than Git
Bash, so run a script that needs bash with Git Bash. When Tachikoma found Git Bash, a line at the
start of the conversation gives its path and how to run a script with it. When there is no such
line, Tachikoma did not find Git Bash: do not run the script with a bare `bash`, and tell the user
it was not run.

In the sandbox, commands run in a box that holds only the project, so a skill's scripts outside the
project cannot be run there.
