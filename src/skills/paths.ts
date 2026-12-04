import path from "node:path";
import type { Registry } from "./registry.js";

// The `paths` skills a file switches on (release 10 plan, step 14; A7): once the lead's read_file, write_file or
// edit_file has worked on a file inside the project, its path from the project's root is compared with each waiting
// skill's patterns, as src/tools/search.ts compares find_files' patterns, and a match switches the skill on for the
// rest of the process. Only the listed `active` set holds it; nothing is saved with the conversation.

// `abs` from the project's `root` with forward slashes, the form the patterns are written in. The box's root is a /work
// path, taken as one whatever the host.
export function fromRoot(root: string, abs: string): string {
  const p = root.startsWith("/") ? path.posix : path;
  return p.relative(root, abs).split(p.sep).join("/");
}

// Adds to `active`, by listed name, each `paths` skill on the model's list that `rel` matches by any of its patterns.
export function switchOn(registry: Pick<Registry, "model">, active: Set<string>, rel: string): void {
  for (const s of registry.model()) {
    if (!active.has(s.name) && s.paths.some((glob) => path.posix.matchesGlob(rel, glob))) active.add(s.name);
  }
}
