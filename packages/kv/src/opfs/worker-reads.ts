import type { DbName } from "../check.js";
import { ClosedError, throwCorrupt, hasErrorName, StorageUnavailableError, unavailable } from "../errors.js";
import type { OpenFile, ReadFs } from "./async-fs.js";
import { readFolder } from "./browser-fs.js";
import type { DoneReply, FromReader, OpenedReply, ReadReply, ToReader } from "./read-protocol.js";

/**
 * Run files, read through the page's read worker (read-worker.ts), one
 * dedicated worker for every database of the page. It holds each open
 * file's run lock and handle. A tab sends the reads issued before the
 * microtask queue goes quiet as one message, and the worker answers with
 * one message whose buffers it transfers.
 */

type Reply = [resolve: (m: FromReader) => void, reject: (e: unknown) => void];
/** A message that has an answer. */
type Asked = Extract<ToReader, { id: number }>;
/** The answer to each kind of message. */
type AnswerMap = { open: OpenedReply; read: ReadReply; quiesce: DoneReply };
type Answer<K extends Asked["kind"]> = AnswerMap[K];
type Reader = ReturnType<typeof startReader>;

/** Microtask turns with no new read or close before a batch is sent. Callers that woke on the same promise reach their read a turn or two apart. */
const QUIET_TURNS = 2;

/** Message, file and read fs numbers, unique in the page. */
let nextId = 0;
/** The read worker a new read fs uses, while one runs. */
let current: Reader | undefined;

function startReader() {
  // The URL stays inline in the constructor, for the reason `workerIngest` gives.
  const worker = new Worker(new URL("./read-worker.js", import.meta.url), { type: "module", name: "opfs-lsm-reads" });
  /**
   * Running, with the numbers of the read fs instances that hold the
   * worker, or ended, with what every later call rejects with. It ends when
   * it fails or when no fs holds it.
   */
  let state: Set<number> | Error = new Set();
  /** What waits for an answer, by message id. */
  const waiting = new Map<number, Reply>();
  /** The batch: a triple per read, file number, offset and length. */
  let at: number[] = [];
  /** Files closed since the batch began. They close after its reads, which were issued first. */
  let closes: number[] = [];
  /** The answer to the batch, once a read or a close started one. */
  let batch: Promise<Answer<"read">> | undefined;

  /** Posts a message that has an answer, and resolves with it. */
  const ask = <M extends Asked>(message: M): Promise<Answer<M["kind"]>> =>
    state instanceof Error
      ? Promise.reject(state)
      : new Promise((resolve, reject) => {
          waiting.set(message.id, [resolve as Reply[0], reject]);
          worker.postMessage(message);
        });

  const queued = () => at.length + closes.length;

  function send(): Promise<Answer<"read">> {
    if (batch) return batch;
    batch = (async () => {
      for (let quiet = 0, seen = queued(); quiet < QUIET_TURNS; ) {
        await null;
        if (queued() > seen) {
          seen = queued();
          quiet = 0;
        } else quiet++;
      }
      const message = { kind: "read", id: nextId++, at: new Float64Array(at), close: closes } as const;
      batch = undefined;
      at = [];
      closes = [];
      return ask(message);
    })();
    // A batch of closes alone has no reader to see its failure.
    batch.catch(() => undefined);
    return batch;
  }

  worker.onmessage = ({ data: m }: MessageEvent<FromReader>) => {
    waiting.get(m.id)?.[0](m);
    waiting.delete(m.id);
  };
  worker.onerror = worker.onmessageerror = () => {
    worker.terminate();
    if (current === reader) current = undefined;
    state = new StorageUnavailableError("the read worker failed");
    for (const [, reject] of waiting.values()) reject(state);
    waiting.clear();
  };

  const reader = {
    ask,
    read(file: number, offset: number, length: number): Promise<Uint8Array> {
      const i = at.push(file, offset, length) / 3 - 1;
      return send().then((m) => {
        const b = m.bytes[i];
        if (b instanceof Uint8Array) return b;
        // Nothing removes a run that a tab holds, so it was gone, or another file, before the hold.
        throw hasErrorName(b, "NotFoundError") ? throwCorrupt("run is gone") : unavailable("a read of a run", b);
      });
    },
    close(file: number): void {
      closes.push(file);
      void send();
    },
    /** Counts read fs `fs` among the holders or not. The last one out ends the worker, which exits once it let go of every file. */
    hold(fs: number, holds: boolean): void {
      const holders = state;
      if (holders instanceof Error) return;
      if (holds) return void holders.add(fs);
      holders.delete(fs);
      if (holders.size) return;
      // A running reader is the current one. Only a fs that quiesced, whose database closed, can call it after this.
      current = undefined;
      state = new ClosedError("database is closed");
      worker.postMessage({ kind: "end" } satisfies ToReader);
    },
  };
  return reader;
}

/**
 * Starts the page's read worker before the read fs that uses it exists, and
 * holds it until the returned function runs. A worker takes tens of ms to
 * start on a phone, and an open waits for it to open the runs.
 */
export function preloadReadWorker(): () => void {
  const reader = (current ??= startReader());
  const id = nextId++;
  reader.hold(id, true);
  return () => reader.hold(id, false);
}

/**
 * The read side of `opfs-lsm/<name>/` under `parent`, created when missing.
 * Only `openDb` creates it. Returns at once: the lookup runs behind the
 * first call. Starts the read worker when none runs, and throws where the
 * page cannot start one. The fs holds the worker until it quiesced and its
 * last file closed.
 */
export function openWorkerReadFs(name: DbName, parent: Promise<FileSystemDirectoryHandle>): ReadFs {
  const reader = (current ??= startReader());
  const id = nextId++;
  /** Files open or opening. */
  let files = 0;
  /** Once the fs opened a file, the worker may hold a handle for it, or have a close of it still to come. */
  let opened = false;
  let quiesced = false;
  const hold = (more: number) => {
    files += more;
    reader.hold(id, !quiesced || files > 0);
  };
  hold(0);
  const root = parent.then((lsm) => lsm.getDirectoryHandle(name, { create: true }));
  root.catch(() => undefined);
  return Object.assign(readFolder(root), {
    async open(path: string, bytes?: number): Promise<OpenFile | undefined> {
      const file = nextId++;
      opened = true;
      hold(1);
      const m = await reader
        .ask({ kind: "open", id: file, fs: id, sync: !quiesced, db: name, path, bytes })
        .catch((error: unknown) => ({ size: undefined, error }));
      if (m.size === undefined) {
        hold(-1);
        if (m.error) throw m.error;
        return undefined;
      }
      let open = true;
      return {
        size: m.size,
        read: (offset, length) => reader.read(file, offset, length),
        close: () => {
          if (!open) return;
          open = false;
          reader.close(file);
          hold(-1);
        },
      };
    },

    /**
     * Has the worker close every handle of this fs: its files keep reading
     * the async way, and files it opens later hold none. `destroyDb`
     * removes the folder once every connection closed, and a handle open on
     * a file of it would fail the removal.
     */
    quiesce(): Promise<unknown> | undefined {
      quiesced = true;
      // Asked before the worker can end, so it answers once the handles closed.
      const done = opened ? reader.ask({ kind: "quiesce", id: nextId++, fs: id }).catch(() => undefined) : undefined;
      hold(0);
      return done;
    },
  });
}
