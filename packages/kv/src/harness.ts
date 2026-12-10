/**
 * The open path of tests and benches: `openDb` on a backing and with knobs
 * the caller picks. Apps reach `openDb` only, so the in-process host and the
 * memory fs stay out of their bundle.
 */
import { destroyDbWith, onOpfs, openOn, type Db, type OpenKnobs, type OpenOptions } from "./db.js";
import { checkDbName, type DbName } from "./check.js";
import { createLocalIngestClient } from "./host/engine-host.js";
import { MeteredHost } from "./host/metered-host.js";
import { createPortIngestClient, dedicatedHost } from "./host/port-client.js";
import type { IngestClient } from "./host/protocol.js";
import type { AsyncFs, ReadFs, RemovableFs } from "./opfs/async-fs.js";
import { CountingReadFs } from "./opfs/counting-fs.js";
import { MemoryFs } from "./opfs/memory-fs.js";

export type HarnessOpenOptions = OpenOptions &
  OpenKnobs & {
    /** The fs this tab reads runs from. Must be the one the ingest host publishes to. Omit for OPFS. */
    readonly fs?: AsyncFs;
    /**
     * Ingest client, which the handle's close leaves open. Omit for the
     * metered worker on OPFS, and for an in-process host on `fs` or memory.
     */
    readonly ingest?: IngestClient;
    /**
     * Without `fs`, keep the run files in a MemoryFs shared by every open of
     * this name in the process, with an in-process host. The only way to get
     * memory storage without passing `fs`: an open that cannot reach OPFS rejects.
     */
    readonly forceMemory?: boolean;
    /** Wraps the fs this tab reads runs through. Default: a `CountingReadFs`, so `readStats` counts the tab's IO. */
    readonly wrapFs?: (fs: ReadFs) => ReadFs;
  };

/** `reserveBytes` is 0 unless given, so a test or a bench writes no reserve file it did not ask for. */
export async function openHarnessDb(options: HarnessOpenOptions): Promise<Db> {
  const { wrapFs = (fs: ReadFs) => new CountingReadFs(fs) } = options;
  const fs = harnessFs(options);
  const ingest = options.ingest ?? (fs && localIngest(fs));
  const ingestOf = ingest ? () => keepOpen(ingest) : meteredWorker;
  return openOn({ reserveBytes: 0, ...options }, () => {
    const connect = fs ? (name: DbName) => ({ ingest: ingestOf(name), fs }) : onOpfs(ingestOf)();
    return (name) => {
      const parts = connect(name);
      return { ...parts, fs: wrapFs(parts.fs) };
    };
  });
}

/** A client the caller owns: the handle's close leaves it open. */
function keepOpen(client: IngestClient): IngestClient {
  return { ...client, close: () => undefined };
}

/** `workerIngest` on the worker that runs a `MeteredHost`, so `readStats` answers in a browser. */
function meteredWorker(name: DbName): IngestClient {
  // Inline in the constructor, as in `workerIngest`, so bundlers emit the worker chunk.
  return createPortIngestClient(
    dedicatedHost()
      ? () => new Worker(new URL("./host/metered-worker.js", import.meta.url), { type: "module", name: `opfs-lsm:${name}` })
      : new SharedWorker(new URL("./host/metered-worker.js", import.meta.url), { type: "module", name: `opfs-lsm:${name}` }).port,
  );
}

const memoryFsByName = new Map<string, MemoryFs>();
/** The in-process host that publishes to each fs. */
const localHosts = new WeakMap<AsyncFs, MeteredHost>();

function memoryFs(name: string): MemoryFs {
  let fs = memoryFsByName.get(name);
  if (!fs) {
    fs = new MemoryFs();
    memoryFsByName.set(name, fs);
  }
  return fs;
}

function localIngest(fs: AsyncFs): IngestClient {
  let host = localHosts.get(fs);
  if (!host) {
    host = new MeteredHost(() => fs);
    localHosts.set(fs, host);
  }
  return createLocalIngestClient(host);
}

/** `fs`, or the memory fs of `forceMemory`. Memory is never a fallback: only a harness that asks for it gets it. */
function harnessFs<F extends AsyncFs>(options: HarnessOpenOptions & { readonly fs?: F }): F | MemoryFs | undefined {
  return options.fs ?? (options.forceMemory === true ? memoryFs(checkDbName(options.name)) : undefined);
}

/** `destroyDb` on the harness's storage: `fs`, or the memory fs of `forceMemory`, is the folder to remove. */
export async function destroyHarnessDb(options: HarnessOpenOptions & { readonly fs?: RemovableFs }): Promise<void> {
  return destroyDbWith({ name: options.name, fs: harnessFs(options) });
}

export function __resetMemoryFsForTests(name: string): void {
  memoryFsByName.delete(name);
}
