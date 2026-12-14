/** What the persister changes in the store. Every change but the clean-up checks the epoch first. */
import { finished, fresh, request, type Conn } from "./store.js";

/**
 * A result to store or to delete. A put whose text is the one read as `before` stores only a new `storedAt`, unless
 * the stored text is no longer that one. With `only`, a delete lands only while the stored text is that one, so it
 * never removes a result written after it was read.
 */
export type Change = { scope: string; slot: string } & (
  | { kind: "put"; text: string; at: number; before?: string | undefined }
  | { kind: "delete"; only?: string }
);

const isQuota = (error: unknown) => error instanceof DOMException && error.name === "QuotaExceededError";

/**
 * One readwrite transaction reads `epoch` and makes the changes only if it is still the one this tab read.
 * Readwrite transactions run one at a time across tabs, so the check and the changes are atomic.
 */
export async function apply(conn: Conn, changes: readonly Change[]): Promise<void> {
  const epoch = await conn.epoch;
  if (!epoch) return;
  const tx = conn.db.transaction(["r", "t", "meta"], "readwrite");
  const done = finished(tx);
  const current = tx.objectStore("meta").get("epoch");
  current.onsuccess = () => {
    if (current.result !== epoch) return;
    for (const change of changes) make(tx, change);
  };
  try {
    await done;
  } catch (error) {
    // Storage full deletes every result, so the next ones have room.
    if (!isQuota(error)) throw error;
    const clear = conn.db.transaction(["r", "t"], "readwrite");
    clear.objectStore("r").clear();
    clear.objectStore("t").clear();
    await finished(clear);
  }
}

/** One change, in a transaction that found the epoch this tab read. */
function make(tx: IDBTransaction, change: Change) {
  const key = [change.scope, change.slot];
  if (change.kind === "delete") {
    const remove = () => {
      tx.objectStore("r").delete(key);
      tx.objectStore("t").delete(key);
    };
    if (change.only === undefined) return remove();
    const stored = tx.objectStore("r").get(key);
    stored.onsuccess = () => stored.result === change.only && remove();
    return;
  }
  const results = tx.objectStore("r");
  const keep = (same: boolean) => {
    if (!same) results.put(change.text, key);
    tx.objectStore("t").put(change.at, key);
  };
  if (change.text !== change.before) return keep(false);
  // Another tab may have stored another result since this one was read.
  const stored = results.get(key);
  stored.onsuccess = () => keep(stored.result === change.text);
}

/** Deletes a result that cannot be decoded, unless it was written again since it was read as `text`. */
export const discard = (conn: Conn, scope: string, slot: string, text: string) =>
  apply(conn, [{ kind: "delete", scope, slot, only: text }]);

/** A new epoch and an empty store in one transaction: no write of a tab that read the old epoch lands after it. */
export async function wipe(conn: Conn): Promise<void> {
  const next = crypto.randomUUID();
  const tx = conn.db.transaction(["r", "t", "meta"], "readwrite");
  tx.objectStore("meta").put(next, "epoch");
  tx.objectStore("r").clear();
  tx.objectStore("t").clear();
  await finished(tx);
  conn.epoch = Promise.resolve(next);
}

/**
 * Reads every `storedAt`, then deletes the results of other versions, the ones past `maxAgeMs`, and the oldest
 * above `maxResults`.
 */
export async function sweep(conn: Conn, versionPrefix: string, maxAgeMs: number, maxResults: number): Promise<void> {
  const times = conn.db.transaction("t").objectStore("t");
  const [keys, stored] = await Promise.all([request(times.getAllKeys()), request(times.getAll())]);
  const now = Date.now();
  const doomed: IDBValidKey[] = [];
  const kept: { key: IDBValidKey; at: number }[] = [];
  keys.forEach((key, i) => {
    const at: unknown = stored[i];
    const mine = Array.isArray(key) && typeof key[0] === "string" && key[0].startsWith(versionPrefix);
    if (mine && typeof at === "number" && fresh(at, maxAgeMs, now)) kept.push({ key, at });
    else doomed.push(key);
  });
  kept.sort((a, b) => a.at - b.at);
  for (const { key } of kept.slice(0, Math.max(0, kept.length - maxResults))) doomed.push(key);
  if (doomed.length === 0) return;
  const tx = conn.db.transaction(["r", "t"], "readwrite");
  for (const key of doomed) {
    tx.objectStore("r").delete(key);
    tx.objectStore("t").delete(key);
  }
  await finished(tx);
}
