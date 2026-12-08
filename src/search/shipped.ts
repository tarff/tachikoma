import { fileURLToPath } from "node:url";

// Search's three shipped files in search/ (package.json "files"), found from this module's own place as memory finds
// its lock (src/memory/paths.ts, SHIPPED_LOCK): the project file, its lock and the Python program. Only Node's own
// modules are imported here, so the module loads from an installed copy with nothing else beside it (release 11 plan,
// step 7).
export const SHIPPED = {
  project: fileURLToPath(new URL("../../search/pyproject.toml", import.meta.url)),
  lock: fileURLToPath(new URL("../../search/uv.lock", import.meta.url)),
  code: fileURLToPath(new URL("../../search/code_search.py", import.meta.url)),
};
