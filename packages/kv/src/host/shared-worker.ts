import { findBrowserFs } from "../opfs/browser-fs.js";
import { EngineHost, serveWorker } from "./engine-host.js";

/**
 * SharedWorker script entry, and a dedicated Worker's where there is no
 * SharedWorker. `openDb` loads this module via `import.meta.url`.
 */
serveWorker((writes) => new EngineHost(findBrowserFs, { writes }));
