import { ConstraintError, prefixBound, type Db } from "@opfs-lsm/kv";
import { LIMITS } from "@opfs-lsm/kv/internal";
import * as Y from "yjs";

export type KvPersistenceOptions = {
  /** How many stored updates of the doc make a merge due. Default 500. */
  trimSize?: number;
  /** How long, in ms, the doc must go without an update before a due merge runs. Default 1000. */
  trimDelayMs?: number;
};

/**
 * Yjs persistence on @opfs-lsm/kv, the counterpart of y-indexeddb's
 * `IndexeddbPersistence`. Many documents share one kv `db`; the caller owns
 * the db and closes it.
 *
 * Every local update is one `put`. Yjs updates commute, so the keys only have
 * to be unique, not ordered: `<doc prefix><session u64><seq u32>`. Before its
 * first write a persistence claims the next session from a counter that kv
 * updates atomically, so no two persistences of a db share one, in any tab.
 * Loading reads the doc's prefix in one range scan and applies every update
 * in one transaction. Once this instance has loaded and written `trimSize`
 * updates or more and the doc has had no update for `trimDelayMs`, the doc's
 * stored updates are replaced with one merged state in one batch, the way
 * y-indexeddb trims at 500. A load replays every stored update, so a long
 * session left unmerged makes the next load slow.
 */
export class KvPersistence {
  readonly whenSynced: Promise<this>;
  synced = false;

  private readonly prefix: Uint8Array;
  private readonly trimSize: number;
  private readonly trimDelayMs: number;
  private session: Promise<number> | undefined;
  private seq = 0;
  /** Stored updates of this doc as this instance counts them: its own writes since the last merge, plus what it loaded. */
  private stored = 0;
  private trimTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly pending = new Set<Promise<void>>();
  /** Every put that failed since the last flush, which puts its bytes again, in order. */
  private readonly failed: { readonly update: Uint8Array; readonly error: unknown }[] = [];
  private destroying: Promise<void> | undefined;

  constructor(
    private readonly db: Db,
    readonly name: string,
    readonly doc: Y.Doc,
    { trimSize = 500, trimDelayMs = 1000 }: KvPersistenceOptions = {},
  ) {
    this.prefix = docPrefix(name);
    this.trimSize = trimSize;
    this.trimDelayMs = trimDelayMs;
    doc.on("update", this.storeUpdate);
    doc.on("destroy", this.docDestroyed);
    // Content the doc held before this persistence was attached fires no update event.
    // That includes an update still waiting for the one it builds on.
    const { clients, pendingStructs, pendingDs } = doc.store;
    if (clients.size > 0 || pendingStructs || pendingDs) this.write(Y.encodeStateAsUpdate(doc));
    this.whenSynced = this.load();
  }

  /**
   * Resolves once every update written so far has been acked by the WAL. When
   * a write failed, the stored doc misses that update, so flush puts it again,
   * one entry per failed write, and rejects if one of those puts fails too.
   */
  async flush(): Promise<void> {
    await this.settle();
    for (const { update } of this.failed.splice(0)) this.write(update);
    // Settle again even with no failure: a concurrent flush may have just started the repair.
    await this.settle();
    const [first] = this.failed;
    if (first) throw first.error;
  }

  /** Every call, and `doc.destroy()`, share one teardown, so each caller sees its failure. */
  readonly destroy = (): Promise<void> => (this.destroying ??= this.teardown());

  private async teardown(): Promise<void> {
    clearTimeout(this.trimTimer);
    this.doc.off("update", this.storeUpdate);
    this.doc.off("destroy", this.docDestroyed);
    // An update that went pending while attached fired no update event.
    const { pendingStructs, pendingDs } = this.doc.store;
    // Against its own state vector the update holds only what is pending, which stays small on a doc too big to write whole.
    if (pendingStructs || pendingDs) this.write(Y.encodeStateAsUpdate(this.doc, Y.encodeStateVector(this.doc)));
    await this.flush();
  }

  /** Yjs drops the promise a listener returns, so a failure is left for a `destroy()` that waits. */
  private readonly docDestroyed = (): void => {
    this.destroy().catch(() => {});
  };

  /**
   * Destroys this persistence, then removes every stored update of this doc
   * in one range delete. Other docs in the db are untouched. Later updates of
   * the doc are not stored.
   */
  async clearData(): Promise<void> {
    // The final flush only stores updates this delete removes, so its failure does not stop the delete.
    await this.destroy().catch(() => {});
    await this.db.batch((tx) => tx.deleteRange(prefixBound(this.prefix)));
  }

  private readonly storeUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === this || this.destroying) return;
    this.write(update);
    if (++this.stored >= this.trimSize) {
      clearTimeout(this.trimTimer);
      this.trimTimer = setTimeout(() => this.track(this.trim()), this.trimDelayMs);
    }
  };

  private async load(): Promise<this> {
    const { updates, through } = await this.readStored();
    const storedDuringLoad = this.stored;
    this.stored += updates.length;
    if (!this.destroying) {
      this.apply(updates);
      clearTimeout(this.trimTimer);
      // With no update during the load, the doc holds every stored update, so this merge needs no second read.
      const count = updates.length;
      const merge = () => (storedDuringLoad > 0 ? this.trim() : this.replace(count, through));
      if (this.stored >= this.trimSize) this.trimTimer = setTimeout(() => this.track(merge()), this.trimDelayMs);
      this.synced = true;
    }
    return this;
  }

  /**
   * Merges the doc's stored updates into one while it is open. Every stored
   * update is applied first, other tabs' included, so the one state holds
   * everything in the keys it replaces.
   */
  private async trim(): Promise<void> {
    // The range delete stops at the read's seq. An own update still in flight
    // would stay stored, keyed before the merged state, and a later load would
    // replay it without the updates it builds on: Yjs then holds it as pending,
    // which costs quadratic time in the number of such updates.
    await Promise.all(this.pending);
    if (this.destroying) return;
    const { updates, through } = await this.readStored();
    if (this.destroying) return;
    this.apply(updates);
    await this.replace(updates.length, through);
  }

  /** The doc's stored updates, and the seq of the log they were read at. */
  private readStored(): Promise<{ updates: Uint8Array[]; through: number }> {
    return this.db.view(async (snap) => {
      const updates: Uint8Array[] = [];
      for await (const entry of snap.range(prefixBound(this.prefix))) updates.push(entry.value);
      return { updates, through: snap.seq };
    });
  }

  private apply(updates: readonly Uint8Array[]): void {
    Y.transact(
      this.doc,
      () => {
        for (const update of updates) Y.applyUpdate(this.doc, update);
      },
      this,
      false,
    );
  }

  /**
   * Replaces the `count` updates read at seq `through` with one update holding
   * the whole doc, in one batch. The range delete stops at `through`, so an
   * update stored after the read, by this tab or another, stays.
   */
  private async replace(count: number, through: number): Promise<void> {
    const state = Y.encodeStateAsUpdate(this.doc);
    this.stored = Math.max(1, this.stored - count + 1);
    const key = await this.nextKey();
    await this.db.batch((tx) => {
      tx.deleteRange(prefixBound(this.prefix), { through });
      tx.put(key, state);
    });
  }

  private write(update: Uint8Array): void {
    this.track(this.nextKey().then((key) => this.db.put(key, update)), update);
  }

  /** A failed merge, tracked with no `update`, loses nothing: its batch lands whole or not at all. */
  private track(write: Promise<unknown>, update?: Uint8Array): void {
    const done = write.then(
      () => {},
      (error: unknown) => {
        if (!update) return;
        this.failed.push({ update, error });
      },
    ).finally(() => this.pending.delete(done));
    this.pending.add(done);
  }

  private async settle(): Promise<void> {
    while (this.pending.size > 0) await Promise.all(this.pending);
  }

  private async nextKey(): Promise<Uint8Array> {
    // A seq is a u32, so a session that used them all takes a new one.
    if (this.seq > 0xffff_ffff) {
      this.session = undefined;
      this.seq = 0;
    }
    const seq = this.seq++;
    const session = await (this.session ??= this.claimSession());
    const key = new Uint8Array(this.prefix.byteLength + SUFFIX_BYTES);
    key.set(this.prefix);
    const view = new DataView(key.buffer);
    setU64(view, this.prefix.byteLength, session);
    view.setUint32(this.prefix.byteLength + SEQ_AT, seq);
    return key;
  }

  /** A failed claim is dropped, so the write that `flush` puts again claims anew. */
  private claimSession(): Promise<number> {
    const claim = this.db.update([SESSIONS], ([stored], tx) => {
      const session = stored ? getU64(new DataView(stored.buffer, stored.byteOffset, 8), 0) : 0;
      const next = new Uint8Array(8);
      setU64(new DataView(next.buffer), 0, session + 1);
      tx.put(SESSIONS, next);
      return session;
    });
    claim.catch(() => {
      if (this.session === claim) this.session = undefined;
    });
    return claim;
  }
}

/** The first byte of every key this package writes. */
const ROOT = 0x79;

/** The next session to claim, as a u64. No doc prefix is one byte long, so no load reads it. */
const SESSIONS = Uint8Array.of(ROOT);

/** An update key's bytes after the doc prefix: the session u64, then the seq u32 at `SEQ_AT`. */
const SUFFIX_BYTES = 12;
const SEQ_AT = 8;

function setU64(view: DataView, at: number, n: number): void {
  view.setUint32(at, Math.floor(n / 0x1_0000_0000));
  view.setUint32(at + 4, n >>> 0);
}

function getU64(view: DataView, at: number): number {
  return view.getUint32(at) * 0x1_0000_0000 + view.getUint32(at + 4);
}

const textEncoder = new TextEncoder();

/** `y` + u16 name length + UTF-8 name. The length keeps "a" from prefixing "a/b". */
function docPrefix(name: string): Uint8Array {
  // UTF-8 turns every lone surrogate into U+FFFD, so the name would share another doc's updates.
  if (!name.isWellFormed()) throw new Error("document name has a lone surrogate");
  const bytes = textEncoder.encode(name);
  if (3 + bytes.byteLength + SUFFIX_BYTES > LIMITS.keyBytes) throw new ConstraintError("document name too long for a kv key");
  const out = new Uint8Array(3 + bytes.byteLength);
  out[0] = ROOT;
  out[1] = bytes.byteLength >> 8;
  out[2] = bytes.byteLength & 0xff;
  out.set(bytes, 3);
  return out;
}
