// For tests/cli.test.ts: given to the real command with `--import`, before the program, it has the Docker module of the
// build the start runs (sandbox/docker.js) resolve to the stand-in beside it (docker.mjs), so a whole launch runs with
// no Docker reached, no box started and no program planted (docker.ts: tests never write or run a fake docker program).
// That build's memory module (memory/memory.js) resolves to memory.mjs too, which reaches only the stand-ins its test
// names (8d plan, step 27). Its search module (search/search.js) resolves to search.mjs, which starts only the search
// process its test names and never installs (release 11 plan, step 16). Its Claude Code program finder
// (workers/claudeProgram.js) resolves to claudeProgram.mjs, which gives Node and the stand-in claude.mjs, so no real
// `claude` is found or started (release 12c plan, step 7). The build is the one at the address TACHI_TEST_BUILD gives
// (cleanup plan, step 14d).
import { register } from "node:module";

register("./hooks.mjs", import.meta.url);
