// Brings in a tagged release of superpowers (https://github.com/obra/superpowers), unchanged:
// `node scripts/update-superpowers.mjs <tag>`, for example `v7.0.2`. Run from any folder; it writes into this repo.
//
// What it does: clones the tag into a new empty folder under the system temp folder and runs nothing from it (no
// checkout, so no file of it is ever written out; its hooks and fsmonitor are turned off). From the tag's commit it
// copies every file under `skills/` and its `LICENSE` into `skills/superpowers/`, byte for byte as git holds them, and
// writes `skills/superpowers/MANIFEST.json`: the tag, its commit id, and each copied file's path, SHA-256 and whether
// upstream marks it executable. The files in the previous manifest's `addedByTachikoma` list are kept and stay
// listed. The new copy is built in a folder the script makes beside `skills/superpowers`, and swapped in only when
// it is whole, so a failure part-way leaves the old copy and its manifest as they were; the old copy, moved aside
// into a second folder the script makes, is then removed with that folder, by its exact path (if that fails, a warning
// names the folder and the staging still runs).
// A tag starting with `-` is refused, and so is a path that is empty, absolute, uses `\` or has an empty, `.` or `..`
// part. Last, it stages `skills/superpowers` and sets the executable bit in this repo's index to match upstream
// (`git update-index --chmod`), as Windows has no such bit. The clone's folder is removed at the end, by its exact
// path. Nothing is committed.
//
// `.gitattributes` marks `skills/superpowers/**` as `-text`, so git never changes the copy's line endings.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync,
  writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SOURCE = "https://github.com/obra/superpowers";
const REPO = fileURLToPath(new URL("../", import.meta.url));
const DEST = path.join(REPO, "skills", "superpowers");

// git in the clone, with nothing of the clone's own able to run.
const inClone = (clone, args, encoding = "utf8") =>
  execFileSync("git", ["-c", "core.fsmonitor=", "-c", `core.hooksPath=${devNull}`, "-C", clone, ...args], {
    encoding,
    maxBuffer: Infinity,
  });
const inRepo = (args) => execFileSync("git", ["-C", REPO, ...args], { encoding: "utf8" });

// Refuses a tag git could read as an option.
export function checkTag(tag) {
  if (!tag || tag.startsWith("-")) throw new Error(`Not a tag name: ${tag}`);
}

// The full path of `rel` (a path with `/` between its parts) inside `root`, refused when it could land anywhere else.
export function insideCopy(root, rel) {
  const to = path.resolve(root, rel);
  const parts = rel.split("/");
  if (rel.includes("\\") || path.isAbsolute(rel) || path.win32.isAbsolute(rel)
    || parts.some((p) => p === "" || p === "." || p === "..") || !to.startsWith(path.resolve(root) + path.sep)) {
    throw new Error(`Not a path inside the copy: ${rel}`);
  }
  return to;
}

// Copies the tag's `skills/` and `LICENSE` from `clone` (a clone of the tag) into this repo and stages them.
export function copyFromClone(clone, tag) {
  const manifest = writeCopy(clone, tag, DEST);
  const { files } = manifest;
  inRepo(["add", "--", "skills/superpowers"]);
  const named = (executable) =>
    files.filter((f) => f.executable === executable).map((f) => `skills/superpowers/${f.path}`);
  if (named(true).length > 0) inRepo(["update-index", "--chmod=+x", "--", ...named(true)]);
  if (named(false).length > 0) inRepo(["update-index", "--chmod=-x", "--", ...named(false)]);
  return manifest;
}

// Builds the copy and its manifest in a new folder beside `dest`, then swaps it in for `dest`. `ops` replaces the
// swap's file-system calls, for the tests.
export function writeCopy(clone, tag, dest, ops = {}) {
  const {
    rename = renameSync,
    remove = (folder) => rmSync(folder, { recursive: true, force: true }),
    warn = (line) => console.warn(line),
  } = ops;
  checkTag(tag);
  const commit = inClone(clone, ["rev-parse", `${tag}^{commit}`]).trim();
  const entries = inClone(clone, ["ls-tree", "-r", "-z", commit, "--", "skills", "LICENSE"])
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const [meta, from] = line.split("\t");
      const [mode, type, blob] = meta.split(" ");
      if (type !== "blob" || (mode !== "100644" && mode !== "100755"))
        throw new Error(`Not a plain file: ${from} (${mode})`);
      return {
        from, blob, executable: mode === "100755", path: from === "LICENSE" ? "LICENSE" : from.slice("skills/".length),
      };
    });

  const oldManifest = path.join(dest, "MANIFEST.json");
  const old = existsSync(oldManifest) ? JSON.parse(readFileSync(oldManifest, "utf8")) : { addedByTachikoma: [] };

  const parent = path.dirname(dest);
  mkdirSync(parent, { recursive: true });
  const next = mkdtempSync(path.join(parent, `${path.basename(dest)}-new-`));
  try {
    const files = [];
    for (const e of entries) {
      const bytes = inClone(clone, ["cat-file", "blob", e.blob], "buffer");
      const to = insideCopy(next, e.path);
      mkdirSync(path.dirname(to), { recursive: true });
      writeFileSync(to, bytes);
      // Executable on disk too, not only in git's index, on macOS and Linux (Codex's fourth final review).
      if (e.executable && process.platform !== "win32") chmodSync(to, 0o755);
      files.push({ path: e.path, sha256: createHash("sha256").update(bytes).digest("hex"), executable: e.executable });
    }
    for (const added of old.addedByTachikoma) {
      const to = insideCopy(next, added);
      mkdirSync(path.dirname(to), { recursive: true });
      copyFileSync(insideCopy(dest, added), to);
    }
    const manifest = { source: SOURCE, tag, commit, files, addedByTachikoma: old.addedByTachikoma };
    writeFileSync(path.join(next, "MANIFEST.json"), `${JSON.stringify(manifest, null, 2)}\n`);

    if (!existsSync(dest)) {
      rename(next, dest);
      return manifest;
    }
    const aside = mkdtempSync(path.join(parent, `${path.basename(dest)}-old-`));
    try {
      rename(dest, path.join(aside, "copy"));
    } catch (err) {
      remove(aside);
      throw err;
    }
    try {
      rename(next, dest);
    } catch (err) {
      // Put the old copy back; if that fails too, it stays in `aside`.
      rename(path.join(aside, "copy"), dest);
      remove(aside);
      throw err;
    }
    // The new copy is in place, so a failure here must not stop the staging.
    try {
      remove(aside);
    } catch (err) {
      warn(`The new copy is in place, but the old one could not be removed (${err.message}). ` +
        `Remove it yourself: ${aside}`);
    }
    return manifest;
  } finally {
    if (existsSync(next)) rmSync(next, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const tag = process.argv[2];
  if (!tag) {
    console.error("Usage: node scripts/update-superpowers.mjs <tag>");
    process.exit(1);
  }
  checkTag(tag);
  const clone = mkdtempSync(path.join(tmpdir(), "superpowers-update-"));
  try {
    execFileSync("git", [
      "-c", "core.fsmonitor=", "-c", `core.hooksPath=${devNull}`, "clone", "--no-checkout", "--depth", "1",
      "--branch", tag, SOURCE, clone], { stdio: "inherit" });
    const { commit, files } = copyFromClone(clone, tag);
    console.log(`Copied ${files.length} files from ${tag} (${commit}) into skills/superpowers and staged them.`);
  } finally {
    rmSync(clone, { recursive: true, force: true });
  }
}
