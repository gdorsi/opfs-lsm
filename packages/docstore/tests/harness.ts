import { prefixBound, type Db, type Entry, type UpdateTx, type ViewSnapshot } from "@opfs-lsm/kv";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { parseCatalog, type StoredCatalog } from "../src/catalog.js";
import { CATALOG_KEY, ROOT, bytesEqual, collectionPrefix, indexPrefix, type CollectionId, type IndexId } from "../src/keys.js";

let dbs = 0;

export function freshName(): string {
  return `docstore-${process.pid}-${++dbs}`;
}

/** One handle on `name`. Handles on one name share the WAL and the run files, like tabs of one origin. */
export function openKv(name: string): Promise<Db> {
  return openHarnessDb({ name, forceMemory: true, maxWalBytes: 1 << 30 });
}

/** A handle that gets no BroadcastChannel message, so it learns of other writes only through `sync()`. */
export async function openKvWithoutBus(name: string): Promise<Db> {
  const g = globalThis as { BroadcastChannel?: unknown };
  const real = g.BroadcastChannel;
  g.BroadcastChannel = undefined;
  try {
    return await openKv(name);
  } finally {
    g.BroadcastChannel = real;
  }
}

/** Every docstore entry. The catalog's revision differs per write and its lineage per database, so its value is the catalog's JSON without the lineage. */
export async function docstoreKeys(kv: Db): Promise<Entry[]> {
  const out: Entry[] = [];
  for await (const e of kv.range({ start: Uint8Array.of(ROOT), endExclusive: Uint8Array.of(ROOT + 1) })) {
    out.push(bytesEqual(e.key, CATALOG_KEY) ? { key: e.key, value: new TextEncoder().encode(JSON.stringify({ ...parseCatalog(e.value), lineage: undefined })) } : e);
  }
  return out;
}

export async function keysUnder(kv: Db, prefix: Uint8Array): Promise<number> {
  let n = 0;
  for await (const _ of kv.range(prefixBound(prefix))) n++;
  return n;
}

export async function storedCatalog(kv: Db): Promise<StoredCatalog> {
  return parseCatalog((await kv.get(CATALOG_KEY))!);
}

export async function storedPrefix(kv: Db, collection: string, index?: string): Promise<Uint8Array> {
  const c = (await storedCatalog(kv)).collections[collection]!;
  const id = c.id as CollectionId;
  return index === undefined ? collectionPrefix(id) : indexPrefix(id, c.indexes[index]!.id as IndexId);
}

/**
 * `kv` whose `method` lets `free` calls through and holds the later ones
 * until `release`. `arrived(n)` resolves once n calls have been made.
 */
export function gate(kv: Db, method: "range" | "catalog-or-batch" | "update", free: number) {
  let allowed = free;
  let calls = 0;
  let wake: (() => void)[] = [];
  const watchers: { n: number; resolve: () => void }[] = [];
  const pass = async () => {
    const mine = ++calls;
    for (const w of watchers.filter((w) => calls >= w.n)) w.resolve();
    while (mine > allowed) await new Promise<void>((r) => wake.push(r));
  };
  const over: Partial<Db> =
    method === "range"
      ? {
          range: async function* (range) {
            await pass();
            yield* kv.range(range);
          },
        }
      : method === "update"
        ? { update: async (keys, body) => (await pass(), kv.update(keys, body)) }
        : {
            batch: async (build) => (await pass(), kv.batch(build)),
            update: async (keys, body) => {
              if (keys.length === 1 && bytesEqual(keys[0]!, CATALOG_KEY)) await pass();
              return kv.update(keys, body);
            },
          };
  return {
    db: wrap(kv, over),
    arrived: (n: number) =>
      calls >= n ? Promise.resolve() : new Promise<void>((resolve) => watchers.push({ n, resolve })),
    release(n = Number.POSITIVE_INFINITY) {
      allowed = n === Number.POSITIVE_INFINITY ? n : allowed + n;
      const woken = wake;
      wake = [];
      for (const w of woken) w();
    },
  };
}

/** `deletes` counts point deletes and range deletes. */
export type UpdateRecord = { readonly reads: number; readonly puts: number; readonly deletes: number };

/** What each `update` read, its `tx.read` keys included, and wrote, in the order they resolved. kv may run a body again, and only its last run counts. */
export function recording(kv: Db): { readonly db: Db; readonly updates: UpdateRecord[] } {
  const updates: UpdateRecord[] = [];
  const update: Db["update"] = async (keys, body) => {
    let last: UpdateRecord | undefined;
    const out = await kv.update(keys, (values, tx) => {
      const record = { reads: keys.length, puts: 0, deletes: 0 };
      const counted: UpdateTx = {
        put: (k, v) => {
          record.puts++;
          tx.put(k, v);
        },
        delete: (k) => {
          record.deletes++;
          tx.delete(k);
        },
        deleteRange: (bounds, options) => {
          record.deletes++;
          tx.deleteRange(bounds, options);
        },
        read: (more) => {
          record.reads += more.length;
          return tx.read(more);
        },
      };
      const result = body(values, counted);
      last = record;
      return result;
    });
    if (last) updates.push(last);
    return out;
  };
  return { db: wrap(kv, { update }), updates };
}

/** `kv` whose view snapshots read through `over(snap)` where it names a method, and through `snap` otherwise. */
export function wrapViews(kv: Db, over: (snap: ViewSnapshot) => Partial<ViewSnapshot>): Db {
  return wrap(kv, {
    view: <T>(body: (snap: ViewSnapshot) => Promise<T> | T) =>
      kv.view((snap) =>
        body({
          seq: snap.seq,
          get: (k) => snap.get(k),
          getMany: snap.getMany.bind(snap),
          range: (r) => snap.range(r),
          count: (r) => snap.count(r),
          rangeJoin: snap.rangeJoin.bind(snap),
          rangeValues: snap.rangeValues.bind(snap),
          ...over(snap),
        }),
      ),
  });
}

export function wrap(kv: Db, over: Partial<Db>): Db {
  return new Proxy(kv, {
    get(target, prop) {
      if (prop in over) return over[prop as keyof Db];
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

export async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
    throw err;
  }
  return "no error";
}

/** Resolves once `done()` holds, checked after each turn of the event loop. Rejects with `what` after two seconds. */
export async function until(done: () => boolean, what: string | (() => string) = "the condition"): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${typeof what === "string" ? what : what()}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/**
 * `kv` whose reads are counted and whose views can be held: a held view
 * takes its snapshot and reads, and hands its result over only after
 * `release`. `views` counts the views, and `reads` every read of any kind.
 */
export function holdViews(kv: Db): { readonly db: Db; readonly views: () => number; readonly reads: () => number; hold(): void; release(): void; fail(error: Error | undefined): void } {
  let views = 0;
  let others = 0;
  let gate: Promise<void> | undefined;
  let open: (() => void) | undefined;
  let failure: Error | undefined;
  const counted = <K extends "get" | "getMany" | "range" | "count">(method: K): Db[K] =>
    ((...args: never[]) => {
      others++;
      return (kv[method] as (...args: never[]) => unknown)(...args);
    }) as Db[K];
  const db = wrap(kv, {
    get: counted("get"),
    getMany: counted("getMany"),
    range: counted("range"),
    count: counted("count"),
    view: (body) => {
      views++;
      if (failure) return Promise.reject(failure);
      const held = gate;
      return kv.view(async (snap) => {
        const result = await body(snap);
        await held;
        return result;
      });
    },
  });
  return {
    db,
    views: () => views,
    reads: () => views + others,
    hold() {
      gate = new Promise((resolve) => (open = resolve));
    },
    release() {
      open?.();
      gate = undefined;
    },
    fail(error) {
      failure = error;
    },
  };
}
