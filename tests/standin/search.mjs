// The stand-in search for the real command (register.mjs; release 11 plan, step 16): the search module of the build the
// start runs (cleanup plan, step 14d), as any importer resolves it, becomes this module, which is that build's real
// Search with its process started as TACHI_TEST_SEARCH (JSON) names: with `python`, the real search server through
// tests/search/py/fake_server.py (`server`) and its settings file (`settings`), as tests/search/process.test.ts starts
// it; otherwise tests/search/standin.mjs (`standin`) with its control folder (`control`), started with Node. Every
// other part of the process is the build's own SearchProcess. No install is ever run: one is refused, loudly, and so is
// a process started without TACHI_TEST_SEARCH, so no launch reaches the real uv, a real download or a real model.
const built = await import(new URL("search/search.js", process.env.TACHI_TEST_BUILD).href);
const { SearchProcess } = await import(new URL("search/process.js", process.env.TACHI_TEST_BUILD).href);

const given = process.env.TACHI_TEST_SEARCH ? JSON.parse(process.env.TACHI_TEST_SEARCH) : undefined;

const how = (args) =>
  given.python
    ? { command: given.python, args: ["-I", "-B", given.server, given.settings, ...args.slice(2)] }
    : { command: process.execPath, args: [given.standin, "--control", given.control, ...args] };

export class Search extends built.Search {
  constructor(o) {
    super({
      ...o,
      install: async () => {
        throw new Error("tests/standin/search.mjs: a launch's test never installs search");
      },
      process: (p) => {
        if (!given) throw new Error("tests/standin/search.mjs: TACHI_TEST_SEARCH is not set; a process needs it");
        return new SearchProcess({ ...p, launch: (_python, args) => how(args) });
      },
    });
  }
}
