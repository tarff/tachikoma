import { Bus } from "../core/bus.js";
import { loadSettings } from "../settings.js";
import { Search, type SearchOptions } from "./search.js";
import { SEARCH_WORDS as W } from "./words.js";

// `tachi review`'s one refresh after a review that applied something (release 11 plan, step 17; 2b item 16): no
// window, no session and no search service exist there, and it runs before the settings are loaded (cli.tsx), so the
// settings are read here. Only with them read and search on in them is the service made, with "no building" as in -p
// (2b item 13): it starts nothing unless search is installed and the published index matches and can run here, and
// then refreshes it once, never encoding the whole project again (the user's Q14 (b)). The wait is said, as an exit's
// is (the user's Q9 (i)); Ctrl-C ends the program there, which ends the process with it. A refresh that waits for
// another window's build lock is not waited for (Q9 (ii)). The service's rows go to `err`, each its approved -p line,
// as -p prints them, a failed refresh's among them (the step 17 review, the user's choice). Otherwise nothing is said:
// the review has already done its work.
// `home` and `data` are a test's, and `process` its stand-in for the process (search.ts).
export async function refreshOnce(
  root: string,
  o: { say: (line: string) => void; err: (line: string) => void; home?: string; data?: string;
    process?: SearchOptions["process"] },
): Promise<void> {
  const loaded = loadSettings(o.home);
  if ("problem" in loaded || loaded.settings.search === false) return;
  const bus = new Bus();
  bus.on("error", (e) => {
    if (e.kind === "search") o.err(e.message);
  });
  const search = new Search({ search: true, root, bus, lead: () => "", building: false,
    ...(o.data && { data: o.data }), ...(o.process && { process: o.process }) });
  await search.start();
  const settling = search.settle();
  if ((await Promise.race([settling, Promise.resolve("waiting")])) === "waiting") o.say(W.exitWait);
  await settling;
  await search.close();
}
