import { editFileTool, readFileTool, writeFileTool } from "./files.js";
import { findFilesTool, searchFilesTool } from "./search.js";
import type { Tool } from "./tool.js";

// The shell tool is made with the task list it hands background commands to (tools/commands.ts, shellTools).
export const TOOLS: Tool[] = [readFileTool, writeFileTool, editFileTool, findFilesTool, searchFilesTool];
// A subagent that reads (release 4 design): no writing, no shell, no delegate, so none starts another.
export const SUBAGENT_TOOLS: Tool[] = [readFileTool, findFilesTool, searchFilesTool];
// A subagent that writes, with the sandbox off (release 12b plan, step 18): a reader's tools, then write_file and
// edit_file, in its own copy of the project; no shell with the sandbox off, and no delegate.
export const WRITER_TOOLS: Tool[] = [readFileTool, findFilesTool, searchFilesTool, writeFileTool, editFileTool];
