import {
  flushBytes,
  type CheckedKey,
  type CheckedOp,
  type CheckedValue,
  type DbName,
  type ResolvedOp,
  type ResolvedSeq,
} from "../check.js";
import { ClosedError, CommitError, CorruptDatabaseError, isQuota, StorageFullError, unavailable } from "../errors.js";
import {
  asGeneration,
  asSeq,
  GENERATION_NONE,
  nextSeq,
  prevSeq,
  type Generation,
  type Seq,
} from "../seq.js";
import type { Reserve } from "../host/reserve.js";
import type { WalRecord } from "../store/memtable.js";

/**
 * One record per row, keyed by seq: the batches a group commit packed into
 * it (`packs`). Holds the seqs above ingestedThrough, and the seqs the last
 * ingest folded, kept until the next one (design.md, "Truncation"). It also
 * holds each large value, under the key `[seq, at]` of the `putLarge` that
 * names it (design.md, "Large values"). An array key sorts after every
 * number, so a range of seqs reads no value, and no unbounded read of the
 * records may be left open at its upper end.
 */
const WAL_STORE = "wal";
const META_STORE = "meta";
/**
 * Every seq at or below it is in the runs of the recorded generation. It is
 * also the head when `wal` holds no record past it (`headOf`).
 */
const META_INGESTED = "ingestedThrough";
/** The OPFS generation whose runs hold every seq <= ingestedThrough. */
const META_GENERATION = "generation";
/**
 * The highest manifest number recovery has seen. Recovery can record an
 * older manifest than the one IndexedDB named; new manifests number past
 * this, so a number is never reused for other runs.
 */
const META_TOP = "topGeneration";
/**
 * The `topGeneration` the last destroy recorded. Manifests numbered at or
 * below it hold writes from before that destroy, so recovery adopts none.
 */
const META_DESTROYED_TOP = "destroyedTop";
/**
 * The bytes of a manifest, stored by the flush or compaction that recorded
 * its generation. A tab that reads them with the tail opens the runs while
 * it reads the manifest file. They are a copy: a recovery that records
 * another manifest leaves them, so a reader checks their number, and
 * recovery reads only OPFS.
 */
const META_MANIFEST = "manifest";
/** The last seq of the newest flush chunk that held a large put. Only its strict commit matters (`syncAppends`). */
const META_VALUES_SYNCED = "valuesSynced";

/** The reserve's state (docs/reserve.md). Out of `WalMeta`: only the host reads it. */
const META_RESERVE = "reserve";
const META_ASKS = "reserveAsks";

/** The `meta` keys that say which log prefix the WAL and the manifest hold. */
export type WalMeta = {
  readonly head: Seq;
  readonly ingestedThrough: Seq;
  /** Undefined until an open or an ingest records one. */
  readonly generation: Generation | undefined;
  /** The highest manifest number recovery has seen, 0 for none. */
  readonly top: Generation;
  /** The `topGeneration` the last destroy recorded, 0 for none. */
  readonly destroyedTop: Generation;
};

/** The generation `meta` records, `GENERATION_NONE` before any. */
export function recordedGeneration(meta: Pick<WalMeta, "generation">): Generation {
  return meta.generation ?? GENERATION_NONE;
}

/** What a tab needs to bring its memtable up to the WAL head. */
export type WalTail = {
  readonly head: Seq;
  readonly generation: Generation;
  readonly ingestedThrough: Seq;
  /** Every record above max(since, ingestedThrough), in seq order. */
  readonly records: readonly WalRecord[];
  /** The `manifest` copy, read when the reader does not hold `generation`. */
  readonly manifest?: Uint8Array | undefined;
};

export function idbName(dbName: DbName): string {
  return `opfs-lsm-wal/${dbName}`;
}

function num(raw: unknown): number {
  return typeof raw === "number" ? raw : 0;
}

/** A `meta` seq, 0 when unset. */
function metaSeq(meta: IDBObjectStore, key: string): Promise<Seq> {
  return reqToPromise(meta.get(key)).then((raw) => asSeq(num(raw)));
}

/** A `meta` generation number, 0 when unset. */
function metaGeneration(meta: IDBObjectStore, key: string): Promise<Generation> {
  return reqToPromise(meta.get(key)).then((raw) => asGeneration(num(raw)));
}

/** A `meta` generation number, undefined when unset. */
function metaGenerationOpt(meta: IDBObjectStore, key: string): Promise<Generation | undefined> {
  return reqToPromise(meta.get(key)).then((raw) => (typeof raw === "number" ? asGeneration(raw) : undefined));
}

const EMPTY_RECORD = new ArrayBuffer(0);

const OP_PUT = 0;
const OP_DEL = 1;
/** A put of a large value: a key and no bytes. It is the `at`-th such op of its row, counted from 0. */
const OP_PUT_LARGE = 2;
const OP_DELETE_RANGE = 3;
/** A row's header, never an op: the type byte, then the `u64` seq the row is valid at. */
const ROW_VALID_AT = 4;

/**
 * The verdict on a row (design.md, "WAL records"): a row with a header has
 * its ops at the seq the header names, and none at any other. It depends on
 * the row's bytes and its key alone, so every reader reaches it alike:
 * through `decodeOps`, or here for the tab that wrote the row.
 */
export function rowValid(validAt: Seq | undefined, seq: Seq): boolean {
  return validAt === undefined || validAt === seq;
}

/** A range delete asked for `asked` in the record at `seq` never covers its own batch. */
function resolveThrough(asked: Seq, seq: Seq): ResolvedSeq {
  return Math.max(0, Math.min(asked, prevSeq(seq))) as ResolvedSeq;
}

/**
 * A WAL row is one ArrayBuffer of ops back to back (design.md, "WAL
 * records"). IndexedDB clones one buffer per row instead of an array of op
 * objects with a buffer per key and value. A range delete stores the
 * `through` its caller asked for; readers resolve it against the row's seq.
 * A large put stores its key alone: its `at` is its place among the row's
 * large puts, and the ops of a batch already number them so.
 * With `validAt`, the row starts with the header that makes it valid at
 * that seq only (`rowValid`).
 */
export function encodeOps(ops: readonly CheckedOp[], validAt?: Seq): ArrayBuffer {
  const out = new Uint8Array((validAt === undefined ? 0 : 9) + opsBytes(ops));
  const view = new DataView(out.buffer);
  let at = 0;
  const bytes = (b: Uint8Array) => {
    view.setUint32(at, b.byteLength, true);
    out.set(b, at + 4);
    at += 4 + b.byteLength;
  };
  const u64 = (n: number) => {
    view.setBigUint64(at, BigInt(n), true);
    at += 8;
  };
  if (validAt !== undefined) {
    view.setUint8(at++, ROW_VALID_AT);
    u64(validAt);
  }
  for (const op of ops) {
    if (op.type === "deleteRange") {
      view.setUint8(at++, OP_DELETE_RANGE);
      bytes(op.start);
      view.setUint8(at++, op.endExclusive ? 1 : 0);
      if (op.endExclusive) bytes(op.endExclusive);
      u64(op.through);
      continue;
    }
    view.setUint8(at++, op.type === "put" ? OP_PUT : op.type === "del" ? OP_DEL : OP_PUT_LARGE);
    bytes(op.key);
    if (op.type === "put") bytes(op.value);
  }
  return out.buffer;
}

/** The bytes `ops` take in a row. */
function opsBytes(ops: readonly CheckedOp[]): number {
  let size = 0;
  for (const op of ops) {
    size +=
      op.type === "deleteRange"
        ? 1 + 4 + op.start.byteLength + 1 + (op.endExclusive ? 4 + op.endExclusive.byteLength : 0) + 8
        : 5 + op.key.byteLength + (op.type === "put" ? 4 + op.value.byteLength : 0);
  }
  return size;
}

/** `ops` with each range delete's `through` resolved against `seq`. */
export function resolveOps(ops: readonly CheckedOp[], seq: Seq): readonly ResolvedOp[] {
  // With no range delete, the ops are resolved as they are.
  if (!ops.some((op) => op.type === "deleteRange")) return ops as readonly ResolvedOp[];
  return ops.map((op) => (op.type === "deleteRange" ? { ...op, through: resolveThrough(op.through, seq) } : op));
}

/**
 * The ops of the row at `seq`: none when its header names another seq
 * (`rowValid`). The whole row is parsed first, so an op of an unknown type
 * fails the same with or without a header. Keys and values are views into
 * the row's buffer, which nothing else holds. Rows are written whole by
 * `encodeOps` and IndexedDB keeps them whole, so the lengths are trusted: a
 * row cut short throws a `RangeError` from the `DataView` where it ends in a
 * length, and decodes shorter where it ends in a key or a value.
 */
export function decodeOps(raw: unknown, seq: Seq): ResolvedOp[] {
  const bytes = new Uint8Array(raw as ArrayBuffer);
  const view = new DataView(raw as ArrayBuffer);
  const ops: ResolvedOp[] = [];
  let at = 0;
  const take = (length: number): Uint8Array => bytes.subarray(at, (at += length));
  const u32 = (): number => view.getUint32((at += 4) - 4, true);
  const seqOf = (): Seq => asSeq(Number(view.getBigUint64((at += 8) - 8, true)));
  let validAt: Seq | undefined;
  if (bytes[0] === ROW_VALID_AT) {
    at = 1;
    validAt = seqOf();
  }
  let large = 0;
  while (at < bytes.byteLength) {
    const type = view.getUint8(at);
    at += 1;
    const key = take(u32()) as CheckedKey;
    if (type === OP_PUT) {
      const value = take(u32()) as CheckedValue;
      ops.push({ type: "put", key, value });
    } else if (type === OP_PUT_LARGE) {
      ops.push({ type: "putLarge", key, at: large++ });
    } else if (type === OP_DEL) {
      ops.push({ type: "del", key });
    } else if (type === OP_DELETE_RANGE) {
      const end = take(1)[0] === 1 ? (take(u32()) as CheckedKey) : undefined;
      ops.push({
        type: "deleteRange",
        start: key,
        ...(end ? { endExclusive: end } : {}),
        through: resolveThrough(seqOf(), seq),
      });
    } else {
      throw new CommitError(`corrupt wal op ${type}`);
    }
  }
  return rowValid(validAt, seq) ? ops : [];
}

/** Runs when another context's upgrade or delete, or the browser, closes the connection. The connection closes once what it returns settles, so the upgrade or delete waits for it. */
type AskedToClose = () => Promise<unknown> | undefined;

/** How an open treats a database that does not exist. */
type OpenHow = {
  /** Makes the stores of a database the open creates. Without it, such an open aborts its upgrade and resolves undefined. */
  readonly create?: (db: IDBDatabase) => void;
  readonly onAskedToClose?: AskedToClose | undefined;
  /** Opens the database at this version, with an empty upgrade when it exists. */
  readonly version?: number;
};

/**
 * Open IndexedDB database `name`. Without `version`, it takes the database
 * at whatever version a fence left it. An open without `create` that would
 * create the database aborts its upgrade, so the browser drops it, and
 * resolves undefined. The connection closes on `versionchange`, so it never
 * blocks another context's upgrade or delete.
 */
export function openDatabase(name: string, how: OpenHow): Promise<IDBDatabase | undefined> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, how.version);
    let refused = false;
    req.onupgradeneeded = (ev) => {
      if (ev.oldVersion !== 0) return;
      if (how.create) return how.create(req.result);
      refused = true;
      req.transaction!.abort();
    };
    req.onsuccess = () => {
      const db = req.result;
      // `close` fires only when the browser closed the connection by force, as clearing site data does.
      db.onversionchange = db.onclose = () => {
        const close = () => db.close();
        const before = how.onAskedToClose?.();
        if (before) void before.then(close, close);
        else close();
      };
      resolve(db);
    };
    req.onerror = () => (refused ? resolve(undefined) : reject(unavailable("IndexedDB", req.error)));
  });
}

function createWalStores(db: IDBDatabase): void {
  db.createObjectStore(META_STORE);
  db.createObjectStore(WAL_STORE, { autoIncrement: true });
}

export function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Settles when `tx` ends. Callers take it before they await the
 * transaction's reads, and a failed read rejects first: the transaction's
 * failure is then the same one, so its rejection counts as handled.
 */
export function txDone(tx: IDBTransaction): Promise<void> {
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new CommitError("idb tx failed"));
    tx.onabort = () => reject(tx.error ?? new CommitError("idb tx aborted"));
  });
  done.catch(() => undefined);
  return done;
}

/**
 * The head, the seq of the last committed batch: the last key in `wal`, or
 * `ingestedThrough` when no record is past it. Nothing stores the head. An
 * append writes only its record, and recovery and destroy, which move the
 * head past the records, drop them all and set `ingestedThrough` to the new
 * head (`adopt`, `emptyWal`).
 *
 * `after` is a seq the head has reached. Seqs above `ingestedThrough` are
 * gapless, so the head is past `after` only when `after + 1` is a key, and
 * the last key is read only then. In Chrome a range read past the last
 * record steps over every row deleted since IndexedDB last compacted, and a
 * flush deletes thousands of folded records at once.
 */
async function headOf(tx: IDBTransaction, after: Seq): Promise<Seq> {
  const wal = tx.objectStore(WAL_STORE);
  if ((await reqToPromise(wal.getKey(nextSeq(after)))) === undefined) return after;
  // Up to the largest number, which is below the array key of every large value.
  const last = await reqToPromise(wal.openKeyCursor(IDBKeyRange.bound(after, Infinity, true), "prev"));
  return asSeq(last!.key as number);
}

async function readMeta(tx: IDBTransaction): Promise<WalMeta> {
  const meta = tx.objectStore(META_STORE);
  const [ingestedThrough, generation, top, destroyedTop] = await Promise.all([
    metaSeq(meta, META_INGESTED),
    metaGenerationOpt(meta, META_GENERATION),
    metaGeneration(meta, META_TOP),
    metaGeneration(meta, META_DESTROYED_TOP),
  ]);
  return { head: await headOf(tx, ingestedThrough), ingestedThrough, generation, top, destroyedTop };
}

function sameMeta(a: WalMeta, b: WalMeta): boolean {
  return (
    a.head === b.head &&
    a.ingestedThrough === b.ingestedThrough &&
    a.generation === b.generation &&
    a.top === b.top &&
    a.destroyedTop === b.destroyedTop
  );
}

/** Seqs per `getAll` of a flush read, which sizes each read from the last. */
const READ_CHUNK = 25_000;
/** Seqs per `getAll` of a tail read. Every chunk is in flight at once, so one decodes while the next is read. */
const TAIL_CHUNK = 100;

/**
 * Records with `after < seq <= head`, ascending. Committed seqs are gapless
 * above ingestedThrough, so a value's position in its range gives its seq,
 * and no `getAllKeys` pass is needed. IDB read cost is per row, and ranges in flight
 * together read faster than one `getAll` over the whole tail.
 * `getAllRecords` is not used: Chrome defers deserializing its values to the
 * first `.value` read, so the time it saves comes back in decode.
 */
async function readRecords(
  wal: IDBObjectStore,
  after: Seq,
  head: Seq,
): Promise<WalRecord[]> {
  const chunks: Promise<WalRecord[]>[] = [];
  for (let lo = after + 1; lo <= head; lo += TAIL_CHUNK) {
    const hi = Math.min(head, lo + TAIL_CHUNK - 1);
    chunks.push(
      readRange(wal, lo, hi).then((values) =>
        values.map((value, i) => ({ seq: asSeq(lo + i), ops: decodeOps(value, asSeq(lo + i)) })),
      ),
    );
  }
  return (await Promise.all(chunks)).flat();
}

/** The values of seqs `lo..hi`. Committed seqs are gapless above ingestedThrough, so a short range is a gap and throws. */
async function readRange(wal: IDBObjectStore, lo: number, hi: number): Promise<unknown[]> {
  const values = await reqToPromise(wal.getAll(IDBKeyRange.bound(lo, hi)));
  if (values.length !== hi - lo + 1) {
    throw new CommitError(`wal gap in seqs ${lo}..${hi}`);
  }
  return values;
}

/**
 * The oldest records with `after < seq <= head` whose `flushBytes` fit in
 * `maxBytes`, and at least one. It reads one record first, then sizes each
 * read from the bytes per record so far, so a WAL of large records is never
 * read far past the cap. A record that would not fit is read and left for the
 * next call. `bytes` is the `flushBytes` of the records returned.
 */
async function readRecordsUpTo(
  wal: IDBObjectStore,
  after: Seq,
  head: Seq,
  maxBytes: number,
): Promise<{ readonly records: WalRecord[]; readonly bytes: number }> {
  const records: WalRecord[] = [];
  let bytes = 0;
  let span = 1;
  for (let lo = after + 1; lo <= head; ) {
    const hi = Math.min(head, lo + span - 1);
    const values = await readRange(wal, lo, hi);
    for (const [i, value] of values.entries()) {
      const at = asSeq(lo + i);
      const ops = decodeOps(value, at);
      const size = flushBytes(ops);
      if (records.length > 0 && bytes + size > maxBytes) return { records, bytes };
      records.push({ seq: at, ops });
      bytes += size;
    }
    lo = hi + 1;
    const fits = ((maxBytes - bytes) * records.length) / Math.max(bytes, 1);
    span = Math.max(1, Math.min(READ_CHUNK, Math.floor(fits)));
  }
  return { records, bytes };
}

/** Told a tail's generation, its `ingestedThrough` and its `manifest` copy (see `WalTail`) before its records are read. */
type TailStart = (generation: Generation, ingestedThrough: Seq, manifest: Promise<Uint8Array | undefined> | undefined) => void;

async function readTail(tx: IDBTransaction, since: Seq, held?: Generation, started?: TailStart): Promise<WalTail> {
  const meta = tx.objectStore(META_STORE);
  const [generation, ingestedThrough] = await Promise.all([
    metaGeneration(meta, META_GENERATION),
    metaSeq(meta, META_INGESTED),
  ]);
  const copy = held === undefined || held === generation ? undefined : reqToPromise<Uint8Array | undefined>(meta.get(META_MANIFEST));
  // As with `txDone`: a failed record read rejects first, with the same failure.
  copy?.catch(() => undefined);
  started?.(generation, ingestedThrough, copy);
  const after = asSeq(Math.max(since, ingestedThrough));
  const head = await headOf(tx, after);
  const records = await readRecords(tx.objectStore(WAL_STORE), after, head);
  return { head, generation, ingestedThrough, records, manifest: await copy };
}

/**
 * Move the key generator of `wal` to `head + 1`, so the next append takes
 * that seq. Every writer that moves the head past the last key in `wal`
 * calls this in the same transaction. `head` is a key the store does not
 * hold. An explicit key moves the generator, and the delete does not move
 * it back.
 */
function passKeyGenerator(wal: IDBObjectStore, head: Seq): void {
  wal.add(EMPTY_RECORD, head);
  wal.delete(head);
}

function storageFull(cause: unknown): StorageFullError {
  return new StorageFullError("the browser refused the write: the origin's storage is full", { cause });
}

/** The bytes of each `putLarge` of a batch, by its `at` (`CheckedBatch.large`). */
type LargeValues = readonly CheckedValue[];

type Decide<R> = (tail: WalTail) => { readonly ops: readonly CheckedOp[]; readonly large?: LargeValues; readonly result: R } | undefined;

type Appended<R> = {
  readonly seq: Seq | undefined;
  readonly ops: readonly CheckedOp[];
  /** The row written: `encodeOps(ops)`. Empty when nothing was. */
  readonly record: ArrayBuffer;
  readonly result: R;
};

/** A committed row of `wal`. Every append the row holds resolves with this one object. */
export type WalRow = {
  readonly seq: Seq;
  /** The ops the row has at `seq`: none when its header names another seq (`rowValid`). */
  readonly ops: readonly CheckedOp[];
  /** The row written: `encodeOps` of its ops. */
  readonly record: ArrayBuffer;
};

type GroupEntry = {
  readonly ops: readonly CheckedOp[];
  readonly large: LargeValues;
  readonly validAt: Seq | undefined;
  readonly resolve: (row: WalRow) => void;
  readonly reject: (err: unknown) => void;
};

type Group = {
  readonly tx: IDBTransaction;
  /** The appends, in call order. */
  readonly entries: GroupEntry[];
  /** Each row of the group with the `add` whose result is its seq, from when the commit starts. */
  readonly rows: { readonly entries: readonly GroupEntry[]; readonly ops: readonly CheckedOp[]; readonly record: ArrayBuffer; readonly add: IDBRequest<IDBValidKey> }[];
  /** True until the commit starts, in a microtask of the turn that opened the transaction. */
  joinable: boolean;
  /** The browser refused the transaction for lack of space. */
  refused: boolean;
};

/** Under 64 KiB: Chrome stores a larger IndexedDB value as a blob file of its own. */
const PACK_BYTES = 63 * 1024;

/**
 * The rows of a group: its appends in call order, as few rows as fit in
 * `PACK_BYTES` each (design.md, "Append"). An append with a header or a
 * large value has a row of its own: the header and each large value's `at`
 * name its batch. One with a range delete starts a row: the delete resolves
 * against its row's seq, so it would not cover the appends before it there.
 */
function packs(entries: readonly GroupEntry[]): GroupEntry[][] {
  const rows: GroupEntry[][] = [];
  let row: GroupEntry[] = [];
  /** The bytes the row can still take. */
  let room = 0;
  for (const entry of entries) {
    const size = opsBytes(entry.ops);
    const alone = entry.validAt !== undefined || entry.large.length > 0;
    if (alone || size > room || entry.ops.some((op) => op.type === "deleteRange")) {
      rows.push((row = []));
      room = alone ? 0 : PACK_BYTES;
    }
    row.push(entry);
    room -= size;
  }
  return rows;
}

/**
 * One connection to the IDB database every tab of a database name shares.
 * The WAL is the only durable copy of a write until ingest folds it into an
 * SST. This is what a tab and the host both need: the meta record and the
 * recovery write. `TabWal` adds the tab's reads and appends. The host's
 * transactions are the functions below it.
 *
 * Only `openTabWal`, which only `openDb` calls, creates the database.
 */
export type IdbWal = {
  readonly dbName: DbName;
  /** The connection. A `TabWal` replaces it after a quota abort. */
  readonly db: IDBDatabase;
  close(): void;
  meta(): Promise<WalMeta>;
};

function metaOf(db: IDBDatabase): Promise<WalMeta> {
  return readMeta(db.transaction([WAL_STORE, META_STORE], "readonly"));
}

export function idbWal(dbName: DbName, db: IDBDatabase): IdbWal {
  return { dbName, db, close: () => db.close(), meta: () => metaOf(db) };
}

/** The host's open: undefined when `opfs-lsm-wal/<name>` does not exist. Creates nothing. */
export async function openExistingWal(dbName: DbName): Promise<IdbWal | undefined> {
  const db = await openDatabase(idbName(dbName), {});
  return db && idbWal(dbName, db);
}

/**
 * A tab's connection: it reads the tail and appends. Each tab keeps its own
 * memtable in memory. Ack = transaction complete.
 */
export type TabWal = IdbWal & {
  /**
   * The tail after `since`, from one readonly transaction, with the
   * `manifest` copy when the recorded generation is not `held`. `started`
   * hears the generation before the records are read.
   */
  tail(since: Seq, held?: Generation, started?: TailStart): Promise<WalTail>;
  /**
   * In one readwrite transaction, read the tail after `since`, let `decide`
   * choose a batch, and append it under the next seq. `decide` runs
   * synchronously inside the transaction. Returning undefined writes nothing,
   * and a throw aborts the transaction and rethrows. The transaction runs
   * after that of every `append` issued before the call. A transaction the
   * browser refuses for lack of space runs once more, `decide` included,
   * after the host released the reserve, and then rejects with
   * `StorageFullError`.
   */
  appendAfter<R>(since: Seq, decide: Decide<R>): Promise<Appended<R> | undefined>;
  /**
   * Append the batch `ops` by group commit: the append that opens a group's
   * transaction and the ones issued synchronously after it join it, and
   * appends that arrive while it commits form the next group. A group is
   * one readwrite transaction that adds its appends as few rows as `packs`
   * allows, each under the key IndexedDB assigns, and they commit or abort
   * together. Each caller resolves with its row when its group commits, in
   * seq order; a failed group rejects every caller in it. The key generator
   * is one past the head (`passKeyGenerator`), and an aborted transaction
   * gives its keys back, so committed seqs stay gapless. A group the
   * browser refuses for lack of space commits once more, as it was, after
   * the host released the reserve, and then rejects every caller with
   * `StorageFullError`.
   *
   * With `validAt`, the row starts with the header that makes it valid at
   * that seq only (`rowValid`). `large` holds the bytes of the batch's large
   * puts, by their `at`. Each is added under `[seq, at]` in the group's
   * transaction, from the event that tells the row's seq, so a row and its
   * large values commit or abort together. Such a group commits one round
   * trip later: it cannot ask for the commit before that event.
   */
  append(ops: readonly CheckedOp[], large?: LargeValues, validAt?: Seq): Promise<WalRow>;
  /**
   * The large value stored under `[seq, at]`, as a load of the page cache
   * that the cache keeps none of: its `bytes` are infinite, so a large value
   * never evicts a page. One that is gone rejects with
   * `CorruptDatabaseError`: a value a readable state refers to is never freed
   * (design.md, "Large values").
   */
  large(seq: Seq, at: number): Promise<{ readonly value: Uint8Array; readonly bytes: number }>;
};

/** Hears each record a tab's WAL commits, with its encoded bytes. */
type AppendWatcher = (wal: TabWal, bytes: number) => void;
let appendWatcher: AppendWatcher | undefined;

/** Only `@opfs-lsm/kv/testing` calls it, for `readStats`, so an app's bundle keeps no append counter. */
export function watchAppends(next: AppendWatcher): void {
  appendWatcher = next;
}

/**
 * The tab's open, the one open that creates the database. When another
 * context upgrades or deletes the database (`destroyDb`), `onAskedToClose`
 * runs, so the handle closes itself, and the connection closes once what it
 * returns settles.
 * `makeRoom` has the host release the reserve, after which an append the
 * browser refuses for lack of space runs once more.
 */
export async function openTabWal(dbName: DbName, onAskedToClose: AskedToClose | undefined, makeRoom: () => Promise<void>): Promise<TabWal> {
  let connection = (await openDatabase(idbName(dbName), { create: createWalStores, onAskedToClose }))!;
  /** The group whose transaction is open, from its creation to its end. */
  let open: Group | undefined;
  /** Appends that arrived after `open` went inactive: the next group. */
  let queued: GroupEntry[] = [];
  /** Each resumes an `appendAfter` that waits for `next` to start the queue. */
  let waiting: (() => void)[] = [];
  let closing = false;
  /**
   * Set while the connection is replaced after a quota abort. No write
   * transaction starts meanwhile: Firefox refuses writes on a connection
   * that saw one.
   */
  let recovering: Promise<void> | undefined;

  /**
   * What follows a transaction the browser aborted for lack of space: with
   * `release`, the host releases the reserve, then the connection is
   * replaced, also when the host's call failed. The appends that failed
   * together share one recovery, so one call to the host. False when it
   * failed.
   */
  function recover(release: boolean): Promise<boolean> {
    recovering ??= (async () => {
      try {
        if (release) await makeRoom();
      } finally {
        await reconnect();
      }
    })().finally(() => {
      recovering = undefined;
      next();
    });
    return recovering.then(
      () => true,
      () => false,
    );
  }

  async function reconnect(): Promise<void> {
    const fresh = await openDatabase(idbName(dbName), { onAskedToClose });
    if (!fresh) throw new ClosedError("database was destroyed");
    const spent = connection;
    connection = fresh;
    // Its transactions in flight still finish.
    spent.close();
  }

  /** Closes the connection once the groups already started or queued commit. */
  function close(): void {
    closing = true;
    if (!open && !recovering) connection.close();
  }

  /**
   * A transaction on the connection. Only a closed connection refuses one:
   * another context's upgrade or delete, the browser, or a `close` that
   * waited out a recovery closed it.
   */
  function transaction(stores: string | string[], mode: IDBTransactionMode): IDBTransaction {
    try {
      return connection.transaction(stores, mode);
    } catch {
      throw new ClosedError("database is closed");
    }
  }

  async function tail(since: Seq, held?: Generation, started?: TailStart): Promise<WalTail> {
    // The reads are the result. Waiting for `complete` as well is one more trip.
    return readTail(transaction([WAL_STORE, META_STORE], "readonly"), since, held, started);
  }

  async function appendAfter<R>(since: Seq, decide: Decide<R>): Promise<Appended<R> | undefined> {
    try {
      return await appendOnce(since, decide);
    } catch (err) {
      if (!isQuota(err)) throw err;
      let cause = err;
      if (await recover(true)) {
        try {
          return await appendOnce(since, decide);
        } catch (again) {
          if (!isQuota(again)) throw again;
          cause = again;
        }
      }
      await recover(false);
      throw storageFull(cause);
    }
  }

  async function appendOnce<R>(since: Seq, decide: Decide<R>): Promise<Appended<R> | undefined> {
    // IndexedDB runs transactions in the order they were created, so this one
    // is created only once every append issued before it has its own.
    while (recovering || queued.length > 0) await new Promise<void>((resume) => waiting.push(resume));
    const ahead = open;
    const tx = transaction([WAL_STORE, META_STORE], "readwrite");
    const done = txDone(tx);
    const tail = await readTail(tx, since);
    if (ahead?.refused) {
      // The group ahead is added once more, in a transaction after this one.
      tx.abort();
      return appendOnce(since, decide);
    }
    let decision: ReturnType<typeof decide>;
    try {
      decision = decide(tail);
    } catch (err) {
      tx.abort();
      await done.catch(() => undefined);
      throw err;
    }
    if (!decision || decision.ops.length === 0) {
      await done;
      return decision && { seq: undefined, ops: [], record: EMPTY_RECORD, result: decision.result };
    }
    const seq = nextSeq(tail.head);
    const record = encodeOps(decision.ops);
    const records = tx.objectStore(WAL_STORE);
    records.add(record, seq);
    decision.large?.forEach((value, at) => records.add(value, [seq, at]));
    // Without this, Chrome waits for the add's success event to reach the
    // tab before it commits: one more round trip per write.
    tx.commit();
    await done;
    appendWatcher?.(wal, record.byteLength);
    return { seq, ops: decision.ops, record, result: decision.result };
  }

  async function large(seq: Seq, at: number): Promise<{ readonly value: Uint8Array; readonly bytes: number }> {
    const value = await reqToPromise<Uint8Array | undefined>(transaction(WAL_STORE, "readonly").objectStore(WAL_STORE).get([seq, at]));
    if (!value) throw new CorruptDatabaseError("a large value is gone");
    return { value, bytes: Infinity };
  }

  function append(ops: readonly CheckedOp[], large: LargeValues = [], validAt?: Seq): Promise<WalRow> {
    return new Promise((resolve, reject) => {
      const entry: GroupEntry = { ops, large, validAt, resolve, reject };
      if (open?.joinable) open.entries.push(entry);
      else if (open || recovering) queued.push(entry);
      else commitGroup([entry]);
    });
  }

  /** Add the group's rows: its appends are known once it stops taking more. */
  function addRows(group: Group): void {
    const records = group.tx.objectStore(WAL_STORE);
    for (const entries of packs(group.entries)) {
      const first = entries[0]!;
      const ops = entries.flatMap((entry) => entry.ops);
      const record = encodeOps(ops, first.validAt);
      const add = records.add(record);
      // The key generator's seq is known only now, and the transaction is active in this callback.
      if (first.large.length) add.onsuccess = () => first.large.forEach((value, at) => records.add(value, [add.result, at]));
      group.rows.push({ entries, ops, record, add });
    }
  }

  function commitGroup(entries: GroupEntry[], retried = false): void {
    let tx: IDBTransaction;
    try {
      tx = transaction(WAL_STORE, "readwrite");
    } catch (err) {
      open = undefined;
      for (const entry of entries) entry.reject(err);
      next();
      return;
    }
    // A retried group takes no new append: it is the refused group, as it was.
    const group: Group = { tx, entries, rows: [], joinable: !retried, refused: false };
    open = group;
    // A microtask, so the appends issued synchronously after this one join.
    // Without the commit, Chrome waits for the adds' success events to
    // reach the tab before it commits: one more round trip per group. A
    // group with a large value takes that trip: its values are added from
    // those events, and it commits by itself after the last of them.
    queueMicrotask(() => {
      group.joinable = false;
      addRows(group);
      if (!group.entries.some((entry) => entry.large.length)) tx.commit();
    });
    txDone(tx).then(
      () => {
        if (appendWatcher) for (const { record } of group.rows) appendWatcher(wal, record.byteLength);
        finish(group);
        for (const { entries, ops, record, add } of group.rows) {
          const seq = asSeq(add.result as number);
          const row: WalRow = { seq, ops: rowValid(entries[0]!.validAt, seq) ? ops : [], record };
          for (const entry of entries) entry.resolve(row);
        }
      },
      (err: unknown) => {
        if (!isQuota(err)) {
          finish(group);
          for (const entry of group.entries) entry.reject(err);
          return;
        }
        group.refused = true;
        const retry = !retried;
        const refused = group.entries;
        // `open` stays this group meanwhile, so the appends that arrive queue behind it and keep their order.
        void recover(retry).then((ready) => {
          if (retry && ready) return commitGroup(refused, true);
          finish(group);
          for (const entry of refused) entry.reject(storageFull(err));
        });
      },
    );
  }

  function finish(group: Group): void {
    if (open === group) open = undefined;
    next();
  }

  /** Start the next group from the queue, or close when `close` waits on it. */
  function next(): void {
    if (open || recovering) return;
    const entries = queued;
    queued = [];
    if (entries.length > 0) commitGroup(entries);
    else if (closing) connection.close();
    if (waiting.length > 0) for (const resume of waiting.splice(0)) resume();
  }

  const wal: TabWal = {
    dbName,
    get db() {
      return connection;
    },
    meta: () => metaOf(connection),
    close,
    tail,
    appendAfter,
    append,
    large,
  };
  return wal;
}

/**
 * Pair the WAL with manifest `generation`, whose runs hold the log
 * through seq `through` (design.md, "Recovery"). `head` moves up to at
 * least `floor`, and `topGeneration` to at least `top`. Writes nothing and
 * returns false unless `meta` still reads `expect`. Then, in one
 * transaction:
 * - `through` at or past `ingestedThrough`: the manifest holds every
 *   folded seq, and the WAL records above it follow it.
 *   `ingestedThrough` moves to `through`.
 * - `through` below it, and the WAL still holds every seq above
 *   `through`: those seqs are uningested again.
 * - Otherwise no record can follow the manifest: the seqs between it and
 *   the WAL are gone from both stores, or `head` had to move past seqs
 *   the WAL never held. Every record is dropped, `head` moves up by at
 *   least one, and `ingestedThrough` moves to it: the database is the
 *   manifest alone, and no seq names both that state and the one before.
 * `head` never moves down, so a seq is never reused.
 */
export async function adopt(wal: IdbWal, pairing: {
  readonly expect: WalMeta;
  readonly generation: Generation;
  readonly through: Seq;
  readonly floor: Seq;
  readonly top: Generation;
}): Promise<boolean> {
  const { expect, generation, through, floor, top } = pairing;
  return ifMetaIs(wal, expect, async (tx) => {
    const meta = tx.objectStore(META_STORE);
    const records = tx.objectStore(WAL_STORE);
    const { head, ingestedThrough: ingested, top: knownTop } = expect;
    const above =
      head > through
        ? await reqToPromise(records.getAll(IDBKeyRange.bound(nextSeq(through), head)))
        : [];
    const past = asSeq(Math.max(head, through, floor));
    const follows = past === head && (through >= ingested || above.length === head - through);
    // Dropping the records changes what the database reads, so the head moves
    // too: a tab at the old head then reads the tail as one it is behind, and
    // a row valid at the old `head + 1` (`rowValid`) never takes that seq.
    const nextHead = follows ? head : asSeq(Math.max(past, nextSeq(head)));
    let nextIngested: Seq = through;
    if (follows) {
      records.delete(IDBKeyRange.upperBound(Math.min(ingested, through)));
    } else {
      // No record can follow the manifest: drop them all, and start the
      // WAL past every seq handed out.
      nextIngested = nextHead;
      records.delete(IDBKeyRange.upperBound(head));
    }
    if (nextHead > head) passKeyGenerator(records, nextHead);
    meta.put(nextIngested, META_INGESTED);
    meta.put(generation, META_GENERATION);
    meta.put(Math.max(knownTop, top, generation), META_TOP);
  });
}

/**
 * Record generation 0 in a WAL database that records none and holds no
 * record: what `adopt` writes there for the empty manifest. Writes nothing
 * and returns false unless `meta` still reads `expect`.
 */
export function recordNew(wal: IdbWal, expect: WalMeta): Promise<boolean> {
  return ifMetaIs(wal, expect, (tx) => {
    const meta = tx.objectStore(META_STORE);
    meta.put(expect.ingestedThrough, META_INGESTED);
    meta.put(GENERATION_NONE, META_GENERATION);
    meta.put(expect.top, META_TOP);
  });
}

/**
 * Empty the database: drop every record, and record generation 0 with
 * `head` and `ingestedThrough` at `head`, and `topGeneration` and
 * `destroyedTop` at `top`. Writes nothing and returns false unless `meta`
 * still reads `expect`. Resolves once the commit is on disk (durability
 * "strict"), so no power loss keeps a file removed after it and loses it.
 */
export function emptyWal(
  wal: IdbWal,
  emptied: { readonly expect: WalMeta; readonly head: Seq; readonly top: Generation },
): Promise<boolean> {
  const { expect, head, top } = emptied;
  return ifMetaIs(wal, expect, (tx) => {
    const meta = tx.objectStore(META_STORE);
    const records = tx.objectStore(WAL_STORE);
    records.delete(IDBKeyRange.upperBound(expect.head));
    if (head > expect.head) passKeyGenerator(records, head);
    meta.put(head, META_INGESTED);
    meta.put(GENERATION_NONE, META_GENERATION);
    meta.put(top, META_TOP);
    meta.put(top, META_DESTROYED_TOP);
  }, { durability: "strict" });
}

/**
 * Run `write` in one readwrite transaction over both stores, and only while
 * `meta` still reads `expect`: false when it does not. Resolves once the
 * transaction commits. `write` may await only requests on `tx`, or `tx`
 * commits before it ends.
 */
async function ifMetaIs(
  wal: IdbWal,
  expect: WalMeta,
  write: (tx: IDBTransaction) => Promise<void> | void,
  options?: IDBTransactionOptions,
): Promise<boolean> {
  const tx = wal.db.transaction([WAL_STORE, META_STORE], "readwrite", options);
  const done = txDone(tx);
  const same = sameMeta(await readMeta(tx), expect);
  if (same) await write(tx);
  await done;
  return same;
}

/**
 * Resolves once every commit of the database so far is on disk: one write
 * at durability "strict", which completes only then. A flush calls it
 * before it writes a run that refers to a large value, so no power loss
 * keeps the run and loses the append that stored the value. `through` is
 * the last seq the flush folds.
 */
export async function syncAppends(wal: IdbWal, through: Seq): Promise<void> {
  const tx = wal.db.transaction(META_STORE, "readwrite", { durability: "strict" });
  tx.objectStore(META_STORE).put(through, META_VALUES_SYNCED);
  await txDone(tx);
}

/** The key of a large value in `wal`: the seq of the record that names it, and its `at` in that record. */
export type ValueKey = [seq: number, at: number];

/** The recorded state, as a pin names it (`holdPin`), and the key of every large value stored, from one transaction. */
export async function storedValues(wal: IdbWal): Promise<{ readonly generation: Generation; readonly ingestedThrough: Seq; readonly keys: ValueKey[] }> {
  const tx = wal.db.transaction([WAL_STORE, META_STORE], "readonly");
  const meta = tx.objectStore(META_STORE);
  const [generation, ingestedThrough, keys] = await Promise.all([
    metaGeneration(meta, META_GENERATION),
    metaSeq(meta, META_INGESTED),
    // Every array key: they sort after the seqs of the records.
    reqToPromise(tx.objectStore(WAL_STORE).getAllKeys(IDBKeyRange.lowerBound([]))),
  ]);
  return { generation, ingestedThrough, keys: keys as ValueKey[] };
}

/** True when a large value is stored under each of `keys`. */
export async function hasValues(wal: IdbWal, keys: readonly ValueKey[]): Promise<boolean> {
  if (keys.length === 0) return true;
  const store = wal.db.transaction(WAL_STORE, "readonly").objectStore(WAL_STORE);
  const found = await Promise.all(keys.map((key) => reqToPromise(store.getKey(key))));
  return found.every((key) => key !== undefined);
}

/**
 * Delete the large values under `keys`, in one transaction that first reads
 * the recorded state again. Deletes nothing and returns false unless it is
 * still `generation` and `ingestedThrough`: the keys were judged against
 * that state alone.
 */
export async function deleteValues(wal: IdbWal, generation: Generation, ingestedThrough: Seq, keys: readonly ValueKey[]): Promise<boolean> {
  const tx = wal.db.transaction([WAL_STORE, META_STORE], "readwrite");
  const done = txDone(tx);
  const meta = tx.objectStore(META_STORE);
  const [recorded, through] = await Promise.all([metaGeneration(meta, META_GENERATION), metaSeq(meta, META_INGESTED)]);
  const same = recorded === generation && through === ingestedThrough;
  if (same) for (const key of keys) tx.objectStore(WAL_STORE).delete(key);
  await done;
  return same;
}

function getMeta<T>(wal: IdbWal, key: string): Promise<T | undefined> {
  return reqToPromise<T | undefined>(wal.db.transaction(META_STORE, "readonly").objectStore(META_STORE).get(key));
}

async function putMeta(wal: IdbWal, key: string, value: unknown): Promise<void> {
  const tx = wal.db.transaction(META_STORE, "readwrite");
  const done = txDone(tx);
  tx.objectStore(META_STORE).put(value, key);
  await done;
}

/** The reserve's state as a host last saved it. Unknown when none did. */
export async function readReserve(wal: IdbWal): Promise<Reserve> {
  return (await getMeta<Reserve>(wal, META_RESERVE)) ?? { kind: "unknown" };
}

export const saveReserve = (wal: IdbWal, state: Reserve): Promise<void> => putMeta(wal, META_RESERVE, state);

/** The `reserveBytes` that hosts saved, some perhaps of hosts that ended. */
export async function readAsks(wal: IdbWal): Promise<number[]> {
  return (await getMeta<number[]>(wal, META_ASKS)) ?? [];
}

export const saveAsks = (wal: IdbWal, asks: number[]): Promise<void> => putMeta(wal, META_ASKS, asks);

/** Record `generation` and its `manifest` bytes unless a newer one is already recorded. */
export async function raiseGeneration(wal: IdbWal, generation: Generation, manifest: Uint8Array): Promise<void> {
  const tx = wal.db.transaction(META_STORE, "readwrite");
  const meta = tx.objectStore(META_STORE);
  const recorded = await metaGenerationOpt(meta, META_GENERATION);
  if (recorded === undefined || generation > recorded) {
    meta.put(generation, META_GENERATION);
    meta.put(manifest, META_MANIFEST);
  }
  await txDone(tx);
}

/**
 * The oldest records with seq > ingestedThrough whose `flushBytes` fit in
 * `maxBytes`, and at least one, read in one transaction, with their
 * `flushBytes` total (`bytes`), and the head and the ingestedThrough
 * (`through`) that transaction read. No record once ingestedThrough reaches
 * `upTo`.
 */
export async function readUningested(
  wal: IdbWal,
  maxBytes: number,
  upTo?: Seq,
): Promise<{ readonly records: WalRecord[]; readonly bytes: number; readonly head: Seq; readonly through: Seq }> {
  const tx = wal.db.transaction([WAL_STORE, META_STORE], "readonly");
  const done = txDone(tx);
  const through = await metaSeq(tx.objectStore(META_STORE), META_INGESTED);
  const head = await headOf(tx, through);
  const { records, bytes } =
    upTo === undefined || through < upTo
      ? await readRecordsUpTo(tx.objectStore(WAL_STORE), through, head, maxBytes)
      : { records: [], bytes: 0 };
  await done;
  return { records, bytes, head, through };
}

/**
 * The records above ingestedThrough, and their `flushBytes` (`bytes`). The
 * read stops once the next record would pass `cap`. `bytes` is then at
 * least `cap`: the bytes already read, when those already pass `cap`,
 * otherwise `cap`. The ingest watch compares that with `maxWalBytes`, so a
 * long WAL still trips the limit.
 */
export async function measureUningested(wal: IdbWal, cap: number): Promise<{ readonly bytes: number; readonly records: readonly WalRecord[] }> {
  const { records, bytes, head } = await readUningested(wal, cap);
  const last = records[records.length - 1]?.seq ?? head;
  return { bytes: last < head ? Math.max(bytes, cap) : bytes, records };
}

/**
 * Mark seqs <= through as ingested and record `generation` and its
 * `manifest` bytes in the same transaction. A tab that has not read them
 * jumps to the SST for that generation. Deletes the records the previous
 * ingest folded: the ones this ingest folded stay until the next, so a
 * power loss that keeps this commit and loses the new manifest can still
 * recover them (design.md, "Recovery").
 */
export async function advanceIngested(
  wal: IdbWal,
  folded: { readonly through: Seq; readonly generation: Generation; readonly manifest: Uint8Array },
): Promise<void> {
  const { through, generation, manifest } = folded;
  const tx = wal.db.transaction([WAL_STORE, META_STORE], "readwrite");
  const done = txDone(tx);
  const meta = tx.objectStore(META_STORE);
  const [existing, prevGen] = await Promise.all([
    metaSeq(meta, META_INGESTED),
    metaGeneration(meta, META_GENERATION),
  ]);
  if (through > existing) {
    tx.objectStore(WAL_STORE).delete(IDBKeyRange.upperBound(existing));
    meta.put(through, META_INGESTED);
    if (generation >= prevGen) {
      meta.put(generation, META_GENERATION);
      meta.put(manifest, META_MANIFEST);
    }
  }
  await done;
}
