/**
 * The host modes of a proof page, from its query. Imported first, so it runs
 * before the page opens a database.
 *
 *   ?hosts=dedicated   no SharedWorker in the page, so each handle starts its
 *                      own dedicated Worker, whose host writes run files
 *   ?staged=1          no `createWritable()` in the page or its workers, as in
 *                      Safari before 26: the page keeps SharedWorker, and
 *                      `openDb` must start a dedicated Worker per handle, whose
 *                      host stages its files through a sync access handle
 */
const params = new URLSearchParams(location.search);
export const STAGED = params.has("staged");
/** Each handle's host runs in a dedicated Worker. */
export const DEDICATED = params.get("hosts") === "dedicated" || STAGED;

/** The dedicated Workers this page started for its hosts. */
const hosts: Worker[] = [];

if (STAGED) Reflect.deleteProperty(FileSystemFileHandle.prototype, "createWritable");
else if (DEDICATED) Reflect.deleteProperty(globalThis, "SharedWorker");
if (DEDICATED) {
  const Native = Worker;
  globalThis.Worker = class extends Native {
    constructor(url: string | URL, options?: WorkerOptions) {
      const metered = String(url).includes("metered-worker");
      super(metered && STAGED ? `${url}#staged` : url, options);
      if (metered) hosts.push(this);
    }
  };
}

/** Terminate every host this page started, as a kill of the worker alone. Returns how many. */
export function terminateHosts(): number {
  for (const host of hosts) host.terminate();
  return hosts.splice(0).length;
}

/** How a database opened by this page's harness is hosted, for the proof log. */
export function hostLabel(): string {
  if (!DEDICATED) return "SharedWorker";
  return STAGED ? "dedicated Worker staged" : "dedicated Worker";
}
