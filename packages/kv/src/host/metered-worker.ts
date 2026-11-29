import { findBrowserFs } from "../opfs/browser-fs.js";
import { serveWorker } from "./engine-host.js";
import { MeteredHost } from "./metered-host.js";

/**
 * The worker `@opfs-lsm/kv/testing` opens: the shipped one with a meter, so
 * `readStats` answers in a browser. A proof can ask for `staged` in the
 * fragment of its URL, which the worker an app loads never reads: it hides
 * `createWritable()`, as a browser without it.
 */
if (location.hash.includes("staged")) delete (FileSystemFileHandle.prototype as { createWritable?: unknown }).createWritable;
serveWorker((writes) => new MeteredHost((name) => findBrowserFs(name, writes), { writes: !!writes }, writes));
