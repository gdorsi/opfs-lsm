import type { DbName } from "../check.js";
import type { OpenFile, ReadFs } from "./async-fs.js";
import { BrowserReadFs } from "./browser-fs.js";
import type { FromReader, ToReader } from "./read-protocol.js";

/**
 * Run files, read through the page's read worker (read-worker.ts), one
 * dedicated worker for every database of the page. It holds each open
 * file's run lock and handle. A tab sends the reads issued before the
 * microtask queue goes quiet as one message, and the worker answers with
 * one message whose buffers it transfers.
 */

type Reply = { resolve: (m: FromReader) => void; reject: (e: unknown) => void };

/** Microtask turns with no new read before a batch is sent. Callers that woke on the same promise reach their read a turn or two apart. */
const QUIET_TURNS = 2;

let worker: Worker | undefined;
let nextId = 0;
/** What waits for an answer, by message id. */
const waiting = new Map<number, Reply>();
let batch: { file: number; offset: number; length: number; resolve: (b: Uint8Array) => void; reject: (e: unknown) => void }[] = [];

/** The page's read worker, started by the first database the page opens. */
function reader(): Worker {
  if (!worker) {
    // The URL stays inline in the constructor, for the reason `workerIngest` gives.
    worker = new Worker(new URL("./read-worker.js", import.meta.url), { type: "module", name: "opfs-lsm-reads" });
    worker.onmessage = ({ data: m }: MessageEvent<FromReader>) => {
      waiting.get(m.id)?.resolve(m);
      waiting.delete(m.id);
    };
    worker.onerror = () => {
      for (const w of waiting.values()) w.reject(new DOMException("the read worker failed", "NotReadableError"));
      waiting.clear();
    };
  }
  return worker;
}

const post = (message: ToReader): void => reader().postMessage(message);

/** Posts a message that has an answer, and resolves with it. */
function ask(message: ToReader & { id: number }): Promise<FromReader> {
  return new Promise((resolve, reject) => {
    waiting.set(message.id, { resolve, reject });
    post(message);
  });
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
  const at = new Float64Array(wants.length * 3);
  wants.forEach((w, i) => at.set([w.file, w.offset, w.length], i * 3));
  let m: FromReader;
  try {
    m = await ask({ kind: "read", id: nextId++, at });
  } catch (err) {
    for (const w of wants) w.reject(err);
    return;
  }
  if (m.kind !== "read") return;
  wants.forEach((w, i) => {
    const b = m.bytes[i]!;
    if (b instanceof ArrayBuffer) w.resolve(new Uint8Array(b));
    else w.reject(b);
  });
}

class WorkerReadFs extends BrowserReadFs implements ReadFs {
  async open(path: string): Promise<OpenFile | undefined> {
    const file = nextId++;
    const m = await ask({ kind: "open", id: file, file, db: this.dbName, path });
    if (m.kind !== "opened") return undefined;
    if (m.error) throw m.error;
    if (m.size < 0) return undefined;
    let open = true;
    return {
      size: m.size,
      read: (offset, length) =>
        new Promise((resolve, reject) => {
          batch.push({ file, offset, length, resolve, reject });
          if (batch.length === 1) void send();
        }),
      close: () => {
        if (open) post({ kind: "close", file });
        open = false;
      },
    };
  }

  /**
   * Has the worker close every handle of this database: its files keep
   * reading the async way. `destroyDb` removes the folder once every
   * connection closed, and a handle open on a file of it would fail the
   * removal.
   */
  async quiesce(): Promise<void> {
    if (worker) await ask({ kind: "quiesce", id: nextId++, db: this.dbName });
  }
}

/** The read side of `opfs-lsm/<name>/` under `parent`, created when missing. Only `openDb` creates it. Returns at once: the lookup runs behind the first call. */
export function openWorkerReadFs(name: DbName, parent: Promise<FileSystemDirectoryHandle>): ReadFs {
  reader();
  const root = parent.then((lsm) => lsm.getDirectoryHandle(name, { create: true }));
  root.catch(() => undefined);
  return new WorkerReadFs(root, name);
}
