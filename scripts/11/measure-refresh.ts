// Release 11 design, measurements 4 and 5: what a refresh costs, and how big projects' text files are.
//
//   node node_modules/tsx/dist/cli.mjs scripts/11/measure-refresh.ts <out.json> <folder>...
//
// For each folder, three times in a row (the first may find the files out of the disk cache), lists the files as a
// refresh would, with Glob's lister (src/tools/search.ts filesIn) and Grep's checks (searchIn: a program's environment
// skipped, a file with more than one name checked as read_file checks it), then reads every file and takes its
// SHA-256: the full read on each refresh the design weighs against redoing only the files the agent wrote. Times the
// listing and the reading apart. From the reading it also records every text file's size (binary = a zero byte in
// the first 8,000 bytes, git's rule), for the large-data-file rule. Reads only; writes nothing but <out.json>.
import { createHash } from "node:crypto";
import { lstat, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { filesIn } from "../../src/tools/search.js";
import { programEnvironment, resolveIn } from "../../src/tools/files.js";

async function list(root: string): Promise<string[]> {
  const out: string[] = [];
  for await (const f of filesIn(root, root, false)) {
    if (programEnvironment(f)) continue;
    if ((await lstat(f, { bigint: true })).nlink > 1n) {
      try {
        resolveIn(root, f);
      } catch {
        continue;
      }
    }
    out.push(f);
  }
  return out;
}

const pct = (xs: number[], p: number) => xs[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))];

async function measure(root: string) {
  const runs = [];
  let sizes: { file: string; bytes: number }[] = [];
  let binary = 0;
  for (let run = 0; run < 3; run++) {
    const t0 = performance.now();
    const files = await list(root);
    const t1 = performance.now();
    let bytes = 0;
    sizes = [];
    binary = 0;
    for (const f of files) {
      const data = await readFile(f);
      createHash("sha256").update(data).digest("hex");
      bytes += data.length;
      if (data.subarray(0, 8000).includes(0)) binary++;
      else sizes.push({ file: path.relative(root, f).split(path.sep).join("/"), bytes: data.length });
    }
    const t2 = performance.now();
    runs.push({ files: files.length, bytes, list_ms: Math.round(t1 - t0), read_and_hash_ms: Math.round(t2 - t1) });
  }
  const s = sizes.map((x) => x.bytes).sort((a, b) => a - b);
  const largest = [...sizes].sort((a, b) => b.bytes - a.bytes).slice(0, 15);
  const byExt = new Map<string, number[]>();
  for (const x of sizes) {
    const ext = path.extname(x.file).toLowerCase() || "(none)";
    byExt.set(ext, [...(byExt.get(ext) ?? []), x.bytes]);
  }
  const extensions = [...byExt.entries()]
    .map(([ext, b]) => ({ ext, files: b.length, total_kb: Math.round(b.reduce((a, c) => a + c, 0) / 1024), largest_kb: Math.round(Math.max(...b) / 1024) }))
    .sort((a, b) => b.total_kb - a.total_kb)
    .slice(0, 12);
  return {
    folder: path.basename(root),
    runs,
    text_files: sizes.length,
    binary_files: binary,
    text_size_bytes: { median: pct(s, 50), p90: pct(s, 90), p99: pct(s, 99), max: s[s.length - 1] },
    largest_text_files: largest.map((x) => ({ file: x.file, kb: Math.round(x.bytes / 1024) })),
    extensions_by_total_size: extensions,
  };
}

const [out, ...folders] = process.argv.slice(2);
const results = [];
for (const f of folders) results.push(await measure(path.resolve(f)));
await writeFile(out, JSON.stringify(results, null, 1));
for (const r of results) console.log(r.folder, JSON.stringify(r.runs), r.text_files, "text,", r.binary_files, "binary");
