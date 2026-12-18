// The stand-in program finder for the real command (register.mjs; release 12c plan, step 7): the claudeProgram module
// of the build the start runs, at the address TACHI_TEST_BUILD gives, as any importer resolves it, becomes this module,
// which gives Node and the stand-in `claude` (claude.mjs) as the program, so a whole launch never finds or starts a
// real `claude`. When the launch's own TACHI_TEST_STANDIN_CLAUDE_MISSING is set (to anything but empty), it gives
// nothing: "not found" (W98c). The environment a caller passes is not read: it may not hold the test's variables.
import { fileURLToPath } from "node:url";

const STANDIN = fileURLToPath(new URL("./claude.mjs", import.meta.url));

export function claudeProgram() {
  return process.env.TACHI_TEST_STANDIN_CLAUDE_MISSING ? undefined : { file: process.execPath, args: [STANDIN] };
}
