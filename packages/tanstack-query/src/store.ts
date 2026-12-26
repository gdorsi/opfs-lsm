/**
 * What `preload` and the persister share: the IndexedDB connection of a database name, the one read, and the
 * results read before the app asked for them.
 */
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { QueryKey } from "@tanstack/query-core";

export const DAY_MS = 24 * 60 * 60 * 1000;

/** Where results are stored and how long one is shown. `preload`, `restore` and the persister take the same one. */
export type QueryStore = { readonly name: string; readonly maxAgeMs: number };

export type QueryStoreOptions = {
  /** The IndexedDB database. Every tab that uses it shares the stored results. Default `"qc"`. */
  name?: string;
  /** How long a stored result is shown. Default 7 days. */
  maxAgeMs?: number;
};

export const queryStore = ({ name = "qc", maxAgeMs = 7 * DAY_MS }: QueryStoreOptions = {}): QueryStore => ({ name, maxAgeMs });

/** Whether a result stored at `storedAt` is still shown. */
export const fresh = (storedAt: number, maxAgeMs: number, now = Date.now()) => now - storedAt <= maxAgeMs;

type Hit = { text: string; storedAt: number };
export type Conn = {
  db: IDBDatabase;
  /** The epoch this tab read. A write lands only while the stored epoch is still this one. */
  epoch: Promise<string | undefined>;
};

export const request = <T>(from: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    from.onsuccess = () => resolve(from.result);
    from.onerror = () => reject(from.error);
  });

export const finished = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });

export const readEpoch = (db: IDBDatabase) =>
  request<string | undefined>(db.transaction("meta").objectStore("meta").get("epoch")).catch(() => undefined);

const connections = new Map<string, Promise<Conn>>();

/** The connection of a database, opened once per page. It creates the stores the first time. */
export function open(name: string): Promise<Conn> {
  let conn = connections.get(name);
  if (!conn) {
    conn = new Promise<Conn>((resolve, reject) => {
      const opening = indexedDB.open(name, 1);
      opening.onupgradeneeded = () => {
        for (const store of ["r", "t", "meta"]) opening.result.createObjectStore(store);
        opening.transaction?.objectStore("meta").put(crypto.randomUUID(), "epoch");
      };
      opening.onsuccess = () => {
        const db = opening.result;
        db.onversionchange = () => db.close();
        resolve({ db, epoch: readEpoch(db) });
      };
      opening.onerror = () => reject(opening.error);
    });
    connections.set(name, conn);
  }
  return conn;
}

/**
 * Stored text to the value `schema` makes of it, or undefined when the text is not JSON or the schema rejects it.
 * The schema may answer later, so every caller awaits it.
 */
export async function decode<T>(schema: StandardSchemaV1<unknown, T>, text: string): Promise<{ data: T } | undefined> {
  try {
    const result = await schema["~standard"].validate(JSON.parse(text));
    return result.issues ? undefined : { data: result.value };
  } catch {
    return undefined;
  }
}

/** One readonly transaction over `r` and `t`, every `get` in flight. */
export function read(conn: Conn, scope: string, slots: readonly string[]): Promise<(Hit | undefined)[]> {
  const tx = conn.db.transaction(["r", "t"]);
  const results = tx.objectStore("r");
  const times = tx.objectStore("t");
  return Promise.all(
    slots.map(async (slot) => {
      const key = [scope, slot];
      const [text, storedAt] = await Promise.all([request(results.get(key)), request(times.get(key))]);
      return typeof text === "string" && typeof storedAt === "number" ? { text, storedAt } : undefined;
    }),
  );
}

/** What a tab read from the store, until the query's first refetch says whether it changed. */
export const known = new Map<string, string>();
export const knownKey = (name: string, scope: string, slot: string) => `${name}\0${scope}\0${slot}`;

type Preloaded = {
  scope: string;
  /** Per slot, until the persister or `restore` takes it. */
  hits: Map<string, { key: QueryKey; hit: Promise<Hit | undefined> }>;
};
export const preloaded = new Map<string, Preloaded>();

/**
 * The scope of a database name, and the query keys each of its URLs used. In localStorage, under `<name>.pages`.
 * Up to 0.6.0 the list was `pages`, and could be of the owner before. Such an entry reads as none.
 */
type Pages = { scope: string; urls: Record<string, { at: number; keys: QueryKey[] }> };

/** localStorage may be off, full or hold something else. */
export function readPages(name: string): Pages | undefined {
  try {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- written by writePages
    const stored = JSON.parse(localStorage.getItem(`${name}.pages`) ?? "null") as Partial<Pages> | null;
    if (stored?.scope && stored.urls) return stored as Pages;
  } catch {}
  return undefined;
}

export function writePages(name: string, stored: Pages | undefined) {
  try {
    if (stored) localStorage.setItem(`${name}.pages`, JSON.stringify(stored));
    else localStorage.removeItem(`${name}.pages`);
  } catch {}
}
