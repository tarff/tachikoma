import type { BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { visible } from "../core/permissions.js";
import { MAX_TOOL_OUTPUT } from "../exec/executor.js";
import type { Kept } from "./registry.js";
import { walk } from "./walk.js";

// One of a skill's own files, such as a reference file its text names, read by Tachikoma itself for the `skill` tool
// (release 10 plan, step 13; Q5 part 1 (a)), so the model needs no file tool, no box change and no outside-the-project
// question for it. The path is walked down from the skills folder holding the skill (walk.ts), so the skill's folder
// itself is judged too; any link or junction on the way is refused (Q22 (a)). Only a plain file is read, from a handle
// checked to be the very file the walk found, as src/exec/local.ts's `opened` checks one, and no more of it than the
// session's cut of a tool's output. A file known to have a second name (a hard link) is not read, and a skill's files
// are read only from the very folder it was loaded from, both looked at again once the file is open (release 13a,
// piece 15a-0a).

const NO_LINKS = "Tachikoma does not follow links in skills folders";

// The line that ends a file cut short (step 13's review).
const cutLine = (more: bigint) => `\n[Cut here: the file has ${more} more bytes.]`;

// How many of the first `n` bytes of `buf` (n > 0) hold whole characters only: by UTF-8's rules, the last lead byte and
// the continuation bytes after it are one character, kept only when all of its bytes are there.
function whole(buf: Buffer, n: number): number {
  let lead = n - 1;
  while (lead > 0 && n - lead < 4 && (buf[lead]! & 0xc0) === 0x80) lead--;
  const b = buf[lead]!;
  const size = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
  return lead + size > n ? lead : n;
}

// `replaced`: refused as the skill's folder is not the one the skill was loaded from.
export type SkillFile = { text: string } | { refused: string; replaced?: true };

// `kept`: for a user or project skill, its skills folder as kept at launch (registry.ts), which the walk starts from
// and checks by identity, as the registry's own reads do (Q22, made exact); a built-in skill's is the package's own.
export async function skillFile(
  skill: { name: string; folder: string; folderId: string },
  file: string,
  kept?: Kept,
): Promise<SkillFile> {
  const name = visible(skill.name);
  const parts = file.split(/[\\/]/).filter((p) => p !== "" && p !== ".");
  if (path.win32.isAbsolute(file) || parts.includes("..")) {
    return { refused: `${visible(file)} is not inside the folder of the skill ${name}.` };
  }
  const launch = {
    refused: `${visible(file)} was not read: the skills folder of the skill ${name} is not the one found at launch.`,
  };
  if (kept && "refused" in kept) return launch;
  const top = path.dirname(skill.folder);
  // The path from the skills folder, as the model is told it.
  const shown = (at: string) => visible(path.relative(top, at).split(path.sep).join("/"));
  const changed = (at: string) => ({ refused: `${shown(at)} changed as it was opened, so it was not read.` });
  // Where the file is and what is there, or why it is not read. Down to the skill's folder first, and into it only when
  // it is the one the skill was loaded from.
  const look = async (): Promise<{ at: string; was: BigIntStats } | { refused: string; replaced?: true }> => {
    const own = await walk(kept?.real ?? top, [...(kept?.missing ?? []), path.basename(skill.folder)].join("/"));
    // Not the folder kept at launch; or the walk stopped above the skills folder, as when a folder kept as missing at
    // launch is now a link or not a folder.
    if ((kept && own.passed[0]!.id !== kept.id) || path.relative(top, own.at).split(path.sep)[0] === "..")
      return launch;
    const there = own.entry === "folder";
    if (there && own.passed.at(-1)!.id !== skill.folderId) {
      const why = `the folder of the skill ${name} is not the one the skill was loaded from`;
      return { refused: `${visible(file)} was not read: ${why}.`, replaced: true };
    }
    const w = there ? await walk(own.at, parts.join("/")) : own;
    if (w.entry === "link") return { refused: `${shown(w.at)} is a link, and ${NO_LINKS}.` };
    if (w.entry === "missing" || (w.entry === "file" && (!there || w.rest.length > 0))) {
      return { refused: `The skill ${name} has no file ${visible(file)}.` };
    }
    if (w.entry !== "file") return { refused: `${shown(w.at)} is not a file.` };
    const was = await lstat(w.at, { bigint: true });
    if (!was.isFile()) return changed(w.at);
    if (was.nlink > 1n) return { refused: `${shown(w.at)} has other names (hard links), so it was not read.` };
    return { at: w.at, was };
  };
  try {
    const found = await look();
    if ("refused" in found) return found;
    const handle = await open(found.at, "r");
    try {
      // The file opened is the one found, and still the one there, in the same folder, with one name.
      const again = await look().catch(() => undefined);
      const st = await handle.stat({ bigint: true });
      const same = (was: BigIntStats) => st.dev === was.dev && st.ino === was.ino;
      if (!again || "refused" in again || !same(found.was) || !same(again.was) || !st.isFile() || st.nlink > 1n)
        return changed(found.at);
      // A file over the cut leaves room for the line that ends it, sized for the most it could have to say.
      const cut = st.size > BigInt(MAX_TOOL_OUTPUT);
      const buf = Buffer.alloc(cut ? MAX_TOOL_OUTPUT - cutLine(st.size).length : MAX_TOOL_OUTPUT);
      let got = 0;
      for (let n = -1; n !== 0 && got < buf.length; got += n) {
        n = (await handle.read(buf, got, buf.length - got, got)).bytesRead;
      }
      if (!cut) return { text: buf.toString("utf8", 0, got) };
      const end = got > 0 ? whole(buf, got) : 0;
      return { text: buf.toString("utf8", 0, end) + cutLine(st.size - BigInt(end)) };
    } finally {
      await handle.close();
    }
  } catch (err) {
    // The error's code only: Node's message names the host path, which the model is not shown (step 13's review).
    const code = (err as NodeJS.ErrnoException).code;
    const why = typeof code === "string" ? visible(code) : "unknown";
    return { refused: `Could not read ${visible(file)} in the skill ${name} (${why}).` };
  }
}
