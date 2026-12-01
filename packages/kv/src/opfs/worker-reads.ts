import type { DbName } from "../check.js";
import type { OpenFile, ReadFs } from "./async-fs.js";
import { BrowserReadFs, openBrowserReadFs } from "./browser-fs.js";
import type { FromReader, ToReader } from "./read-protocol.js";

/**
 * Run-file reads through the page's read worker. One dedicated worker per
 * page holds a read-only sync access handle on each run file a tab has open,
 * for every database of the page. A tab sends the reads issued before the
 * microtask queue goes quiet as one message, and the worker answers with one
 * message whose buffers it transfers. A read the worker cannot serve, as in
 * a browser with no read-only sync access handle, goes the async way.
 */

type Want = {
  readonly file: number;
  readonly offset: number;
  readonly length: number;
  readonly resolve: (bytes: Uint8Array | undefined) => void;
};

/**
 * - `on`: files open through the worker. It may not have started yet: what
 *   is posted meanwhile waits for it.
 * - `off`: no worker, as where the browser cannot open a handle read-only.
 */
type Reader = { readonly kind: "on"; readonly worker: Worker } | { readonly kind: "off" };

const OFF: Reader = { kind: "off" };
/** Microtask turns with no new read before a batch is sent, as in `coalesceReads`. */
const QUIET_TURNS = 2;

let reader: Reader | undefined;
let nextFile = 1;
let nextMessage = 0;
let batch: Want[] = [];
/** Reads sent and not answered, by message id. */
const reads = new Map<number, readonly Want[]>();
/** What waits for a `closed`, by message id. */
const closes = new Map<number, () => void>();

function start(): Reader {
  if (typeof Worker === "undefined") return OFF;
  try {
    // The URL stays inline in the constructor, for the reason `workerIngest` gives.
    const worker = new Worker(new URL("./read-worker.js", import.meta.url), { type: "module", name: "opfs-lsm-reads" });
    worker.onmessage = ({ data: m }: MessageEvent<FromReader>) => {
      if (m.kind === "read") {
        const wants = reads.get(m.id);
        reads.delete(m.id);
        if (!wants) return;
        for (let i = 0; i < wants.length; i++) {
          const b = m.bytes[i];
          wants[i]!.resolve(b ? new Uint8Array(b) : undefined);
        }
      } else if (m.kind === "closed") {
        closes.get(m.id)?.();
        closes.delete(m.id);
      } else if (!m.supported) turnOff();
    };
    worker.onerror = worker.onmessageerror = turnOff;
    return { kind: "on", worker };
  } catch {
    return OFF;
  }
}

/** Ends the worker, which lets go of its handles, and answers every wait on it: reads go the async way. */
function turnOff(): void {
  if (reader?.kind === "on") reader.worker.terminate();
  reader = OFF;
  for (const wants of reads.values()) for (const w of wants) w.resolve(undefined);
  reads.clear();
  for (const w of batch) w.resolve(undefined);
  batch = [];
  for (const done of closes.values()) done();
  closes.clear();
}

function post(message: ToReader): boolean {
  if (reader?.kind !== "on") return false;
  reader.worker.postMessage(message);
  return true;
}

async function send(): Promise<void> {
  for (let quiet = 0, seen = batch.length; quiet < QUIET_TURNS; ) {
    await null;
    if (batch.length > seen) {
      seen = batch.length;
      quiet = 0;
    } else quiet++;
  }
  const wants = batch;
  batch = [];
  if (wants.length === 0) return;
  const at = new Float64Array(wants.length * 3);
  for (let i = 0; i < wants.length; i++) {
    const w = wants[i]!;
    at[i * 3] = w.file;
    at[i * 3 + 1] = w.offset;
    at[i * 3 + 2] = w.length;
  }
  const id = nextMessage++;
  reads.set(id, wants);
  if (!post({ kind: "read", id, at })) {
    reads.delete(id);
    for (const w of wants) w.resolve(undefined);
  }
}

/** A run file the worker holds open, or is opening. */
type SyncFile = {
  /** The bytes, or undefined when this read has to go the async way. */
  read(offset: number, length: number): Promise<Uint8Array | undefined>;
  /** Resolves once the worker closed its handle. Idempotent, and never rejects. */
  close(): Promise<void>;
};

function openFile(folder: string, name: string): SyncFile | undefined {
  const file = nextFile++;
  if (!post({ kind: "open", file, folder, name })) return undefined;
  let open = true;
  let closing: Promise<void> | undefined;
  return {
    read(offset, length) {
      if (!open || reader?.kind !== "on") return Promise.resolve(undefined);
      return new Promise((resolve) => {
        batch.push({ file, offset, length, resolve });
        if (batch.length === 1) void send();
      });
    },
    close: () =>
      (closing ??= new Promise<void>((resolve) => {
        open = false;
        const id = nextMessage++;
        closes.set(id, resolve);
        if (!post({ kind: "close", id, file })) {
          closes.delete(id);
          resolve();
        }
      })),
  };
}

/**
 * A tab's read fs whose run files the page's read worker opens too. A file
 * is asked of the worker once the base open holds its lock and found it: a
 * handle on a file with no lock could fail the host's remove.
 */
class WorkerReadFs extends BrowserReadFs {
  private readonly files = new Set<SyncFile>();
  private quiesced: Promise<void> | undefined;

  override async open(path: string): Promise<OpenFile | undefined> {
    const file = await super.open(path);
    if (!file || this.quiesced) return file;
    const parts = path.split("/").filter((part) => part.length > 0 && part !== ".");
    const name = parts.pop()!;
    const sync = openFile(["opfs-lsm", this.dbName, ...parts].join("/"), name);
    if (!sync) return file;
    this.files.add(sync);
    let worker = true;
    return {
      size: file.size,
      read: async (offset, length) => {
        if (worker) {
          const bytes = await sync.read(offset, length);
          if (bytes) return bytes;
          // A file the worker could not read once, it will not read later.
          worker = false;
        }
        return file.read(offset, length);
      },
      // The worker's handle closes before the lock goes: a file with a handle open cannot be removed.
      close: () => {
        this.files.delete(sync);
        void sync.close().then(() => file.close());
      },
    };
  }

  /**
   * Has the worker close every handle of this fs: files keep reading the
   * async way. `destroyDb` removes the folder once every connection closed,
   * and a handle open on a file of it would fail the removal.
   */
  quiesce(): Promise<void> {
    return (this.quiesced ??= Promise.all([...this.files].map((f) => f.close())).then(() => undefined));
  }
}

/** The read side of `opfs-lsm/<name>/` under `parent`, as `openBrowserReadFs` makes it, with reads through the page's read worker. */
export function openWorkerReadFs(name: DbName, parent: Promise<FileSystemDirectoryHandle>): ReadFs {
  reader ??= start();
  if (reader.kind === "off") return openBrowserReadFs(name, parent);
  // As `openBrowserReadFs` finds the folder.
  const root = parent.then((lsm) => lsm.getDirectoryHandle(name, { create: true }));
  root.catch(() => undefined);
  return new WorkerReadFs(root, name);
}
