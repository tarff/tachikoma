import { mkdtempSync } from "node:fs";
import path from "node:path";
import { dataDir, projectFile } from "../core/datadir.js";
import type { UvFolders } from "../memory/env.js";
import { lockHash } from "../memory/paths.js";
import { SHIPPED } from "./shipped.js";

// Search's folders (release 11 plan, step 7): its own under <data folder>/search/, apart from memory's (2b item 21);
// each project's index folder (2b item 4) and its lock folder (2b item 5); and the encoder's constants.

// The encoder, as search/code_search.py's encoder() names it, less the precision: the model and its revision (the
// design, "The parts"), and the splitting-rules version, a label that is not measured (release 11 step 2). A test
// compares these with that file's text.
export const ENCODER = {
  model: "google/embeddinggemma-2",
  revision: "914f7f89142e33e77833254d9c9b90c3cef7303b",
  rules: "1",
};

// The two package sets of search/pyproject.toml, which cannot be installed together.
export type InstallSet = "nvidia" | "cpu";

export interface SearchPaths extends UvFolders {
  root: string;
  // Each set's environments: a folder named by the hash of search/uv.lock (as memory's, lockHash), so a changed lock is
  // a new environment, then the set. Every install attempt makes a folder of its own inside it (2b item 33, newAttempt).
  envParent: Record<InstallSet, string>;
  // The model's, named by its revision the same way, with a folder of its own for each attempt.
  modelParent: string;
  // The ready file, which names the installed environment and model folders (2b item 33). Named by the lock's hash and
  // the model's revision, so a changed lock or model is never taken as installed, as memory's sits in env/<hash>.
  ready: string;
}

export function searchPaths(data = dataDir(), hash = lockHash(SHIPPED.lock)): SearchPaths {
  const root = path.join(data, "search");
  const env = path.join(root, "env", hash);
  // The home given to search's processes, laid out as memory's (src/memory/paths.ts, memoryPaths).
  const home = path.join(root, "home");
  return {
    root,
    python: path.join(root, "python"),
    uvCache: path.join(root, "uv-cache"),
    pythonCache: path.join(root, "python-cache"),
    pythonBin: path.join(root, "python-bin"),
    tmp: path.join(root, "tmp"),
    home,
    appData: path.join(home, "AppData", "Roaming"),
    localAppData: path.join(home, "AppData", "Local"),
    xdgData: path.join(home, ".local", "share"),
    xdgState: path.join(home, ".local", "state"),
    xdgCache: path.join(home, ".cache"),
    xdgConfig: path.join(home, ".config"),
    envParent: { nvidia: path.join(env, "nvidia"), cpu: path.join(env, "cpu") },
    modelParent: path.join(root, "model", ENCODER.revision),
    ready: path.join(root, `ready-${hash}-${ENCODER.revision}.json`),
  };
}

// A new folder of this attempt's own inside a parent above, made by a call that never takes a name already there. The
// parent is the caller's to make, after search's folder is made private, as memory's installer makes its own.
export function newAttempt(parent: string): string {
  return mkdtempSync(`${parent}${path.sep}`);
}

// A project's index: <data folder>/index/<SHA-256 of the project's real path>/, the hash projectFile names its files
// by, so two ways of writing one folder share it.
export function indexFolder(root: string, data = dataDir()): string {
  return projectFile("index", root, data).slice(0, -".jsonl".length);
}

// The project's lock folder, outside its index folder and never deleted (2b item 5).
export function lockFolder(root: string, data = dataDir()): string {
  return path.join(data, "index-locks", path.basename(indexFolder(root, data)));
}

// The same lock folder from an index folder's own name on disk, never from its recorded path hashed again (2b item 37);
// null for a name not of the index folder's form.
export function lockFolderNamed(name: string, data = dataDir()): string | null {
  return /^[0-9a-f]{64}$/.test(name) ? path.join(data, "index-locks", name) : null;
}
