import { createHash } from "node:crypto";
import { type Dirent, readdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Where Tachikoma keeps its own data, such as the saved ChatGPT login (design, "Install").
// TACHI_DATA_DIR moves it, so tests never touch the real one. A relative one is made a full path from the folder
// Tachikoma was started in, as search and memory hand it to programs run in other folders (Codex second review,
// point 3).
export function dataDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = os.homedir()): string {
  const moved = env.TACHI_DATA_DIR;
  if (moved) return path.isAbsolute(moved) ? moved : path.resolve(moved);
  if (platform === "win32") return path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "tachikoma");
  if (platform === "darwin") return path.join(home, "Library", "Application Support", "tachikoma");
  return path.join(home, ".local", "share", "tachikoma");
}

// A file of the project folder's own in the data folder, such as its prompt history (release 3 design, "How it is
// built") or its error log (review fixes plan, fix 3): named after the folder's real path, so two ways of writing one
// folder share it.
export function projectFile(folder: string, root: string, data = dataDir()): string {
  let real: string;
  try {
    real = realpathSync.native(root); // Windows gives the folder's own case, whatever was typed
  } catch {
    real = path.resolve(root);
  }
  return path.join(data, folder, `${createHash("sha256").update(real).digest("hex")}.jsonl`);
}

// What a folder in the data folder `top`, or `top` itself, lists: nothing only when it is not there. One whose name is still
// listed, a link whose place is away, is there, so the error comes out. The listing tells that, as lstat can follow a link.
export function listed(folder: string, top: string): Dirent[] {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch (err) {
    const gone = (err as NodeJS.ErrnoException).code === "ENOENT" && (folder === top || !named(listed(path.dirname(folder), top), path.basename(folder)).length);
    if (gone) return [];
    throw err;
  }
}

// The entries of this name in any letter case, as on Windows and macOS each leads there.
export const named = (entries: Dirent[], name: string) => entries.filter((e) => e.name.toLowerCase() === name.toLowerCase());

// The settings file (release 6 design, "The settings file"): ~/.tachikoma/settings.json, the only one read, so a
// repository the user clones can never change how Tachikoma behaves. The keys file is beside it.
export const SETTINGS = "settings.json";
export const KEYBINDINGS = "keybindings.json";
export const SETTINGS_DIR = ".tachikoma";

export function settingsDir(home = os.homedir()): string {
  return path.join(home, SETTINGS_DIR);
}
