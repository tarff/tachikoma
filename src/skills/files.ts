import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { visible } from "../core/permissions.js";
import { errorText } from "../core/types.js";
import { MAX_TOOL_OUTPUT } from "../exec/executor.js";
import { walk } from "./walk.js";

// One of a skill's own files, such as a reference file its text names, read by Tachikoma itself for the `skill` tool
// (release 10 plan, step 13; Q5 part 1 (a)), so the model needs no file tool, no box change and no outside-the-project
// question for it. The path is walked down from the skills folder holding the skill (walk.ts), so the skill's folder
// itself is judged too; any link or junction on the way is refused (Q22 (a)). Only a plain file is read, from a handle
// checked to be the very file the walk found, as src/exec/local.ts's `opened` checks one, and no more of it than the
// session's cut of a tool's output.

const NO_LINKS = "Tachikoma does not follow links in skills folders";

export type SkillFile = { text: string } | { refused: string };

export async function skillFile(skill: { name: string; folder: string }, file: string): Promise<SkillFile> {
  const name = visible(skill.name);
  const parts = file.split(/[\\/]/).filter((p) => p !== "" && p !== ".");
  if (path.win32.isAbsolute(file) || parts.includes("..")) {
    return { refused: `${visible(file)} is not inside the folder of the skill ${name}.` };
  }
  const top = path.dirname(skill.folder);
  // The path from the skills folder, as the model is told it.
  const shown = (at: string) => visible(path.relative(top, at).split(path.sep).join("/"));
  try {
    const w = await walk(top, [path.basename(skill.folder), ...parts].join("/"));
    if (w.entry === "link") return { refused: `${shown(w.at)} is a link, and ${NO_LINKS}.` };
    if (w.entry === "missing" || (w.entry === "file" && w.rest.length > 0)) {
      return { refused: `The skill ${name} has no file ${visible(file)}.` };
    }
    if (w.entry !== "file") return { refused: `${shown(w.at)} is not a file.` };
    const changed = { refused: `${shown(w.at)} changed as it was opened, so it was not read.` };
    const was = await lstat(w.at, { bigint: true });
    if (!was.isFile()) return changed;
    const handle = await open(w.at, "r");
    try {
      const st = await handle.stat({ bigint: true });
      if (!st.isFile() || st.dev !== was.dev || st.ino !== was.ino) return changed;
      const buf = Buffer.alloc(MAX_TOOL_OUTPUT);
      let got = 0;
      for (let n = -1; n !== 0 && got < buf.length; got += n) {
        n = (await handle.read(buf, got, buf.length - got, got)).bytesRead;
      }
      // The decoder keeps back a character cut in half at the end.
      return { text: new StringDecoder("utf8").write(buf.subarray(0, got)) };
    } finally {
      await handle.close();
    }
  } catch (err) {
    return { refused: `Could not read ${visible(file)} in the skill ${name} (${visible(errorText(err))}).` };
  }
}
