/**
 * What `preload` and the persister share: the IndexedDB connection of a database name, the one read, and the
 * results read before the app asked for them. Nothing here computes a digest.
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
export async function decode(schema: StandardSchemaV1, text: string): Promise<{ data: unknown } | undefined> {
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

/** The localStorage keys of a database name. */
export const dirKey = (name: string) => `${name}.dir`;
export const pagesKey = (name: string) => `${name}.pages`;

type Pages = { scope: string; pages: Record<string, { at: number; keys: QueryKey[] }> };

/** localStorage may be off, full or hold something else. */
export function readPages(name: string, scope: string): Pages {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(pagesKey(name)) ?? "null");
    if (stored && typeof stored === "object" && "scope" in stored && stored.scope === scope && "pages" in stored) {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- written by the persister's flushPages
      return stored as Pages;
    }
  } catch {}
  return { scope, pages: {} };
}

export function writeLocal(key: string, value: string | undefined) {
  try {
    if (value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {}
}

export const readLocal = (key: string) => {
  try {
    return localStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
};
