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
const rw = (conn: Conn, stores: string[]) => conn.db.transaction(stores, "readwrite", { durability: "relaxed" });
const clearAll = (tx: IDBTransaction) => {
  tx.objectStore("r").clear();
  tx.objectStore("t").clear();
  tx.commit?.();
  return finished(tx);
};

/**
 * One readwrite transaction reads `epoch` and makes the changes only if it is still the one this tab read.
 * Readwrite transactions run one at a time across tabs, so the check and the changes are atomic.
 */
export async function apply(conn: Conn, changes: readonly Change[]): Promise<void> {
  const epoch = await conn.epoch;
  if (!epoch) return;
  const tx = rw(conn, ["r", "t", "meta"]);
  const current = tx.objectStore("meta").get("epoch");
  current.onsuccess = () => {
    if (current.result !== epoch) return;
    const results = tx.objectStore("r");
    const times = tx.objectStore("t");
    let pending = 0;
    const readThen = (key: IDBValidKey, onResult: (value: unknown) => void) => {
      pending++;
      const stored = results.get(key);
      stored.onsuccess = () => {
        onResult(stored.result);
        if (--pending === 0) tx.commit?.();
      };
    };
    for (const change of changes) {
      const key = [change.scope, change.slot];
      if (change.kind === "delete") {
        const remove = () => {
          results.delete(key);
          times.delete(key);
        };
        if (change.only === undefined) remove();
        else readThen(key, (value) => value === change.only && remove());
      } else {
        const keep = (same: boolean) => {
          if (!same) results.put(change.text, key);
          times.put(change.at, key);
        };
        if (change.text !== change.before) keep(false);
        // Another tab may have stored another result since this one was read.
        else readThen(key, (value) => keep(value === change.text));
      }
    }
    if (pending === 0) tx.commit?.();
  };
  try {
    await finished(tx);
  } catch (error) {
    // Storage full deletes every result, so the next ones have room.
    if (!isQuota(error)) throw error;
    await clearAll(rw(conn, ["r", "t"]));
  }
}

/** Deletes a result that cannot be decoded, unless it was written again since it was read as `text`. */
export const discard = (conn: Conn, scope: string, slot: string, text: string) =>
  apply(conn, [{ kind: "delete", scope, slot, only: text }]);

/** A new epoch and an empty store in one transaction: no write of a tab that read the old epoch lands after it. */
export async function wipe(conn: Conn): Promise<void> {
  const next = crypto.randomUUID();
  const tx = rw(conn, ["r", "t", "meta"]);
  tx.objectStore("meta").put(next, "epoch");
  await clearAll(tx);
  conn.epoch = Promise.resolve(next);
}

/**
 * Reads every `storedAt`, then deletes results of other versions in two key ranges, expired ones,
 * and the oldest above `maxResults`.
 */
export async function sweep(conn: Conn, version: string, maxAgeMs: number, maxResults: number): Promise<void> {
  const times = conn.db.transaction("t").objectStore("t");
  const [keys, stored] = await Promise.all([request(times.getAllKeys()), request(times.getAll())]);
  // Scope strings are `JSON.stringify([version, owner])`: ASCII `-` (45) immediately follows `,` (44).
  const head = `[${JSON.stringify(version)}`;
  const prefix = `${head},`;
  const now = Date.now();
  const doomed: (IDBValidKey | IDBKeyRange)[] = [];
  const kept: [IDBValidKey, number][] = [];
  let other = false;
  keys.forEach((key, i) => {
    const at: unknown = stored[i];
    if (!Array.isArray(key) || typeof key[0] !== "string" || !key[0].startsWith(prefix)) other = true;
    else if (typeof at === "number" && fresh(at, maxAgeMs, now)) kept.push([key, at]);
    else doomed.push(key);
  });
  if (kept.length > maxResults) {
    kept.sort((a, b) => a[1] - b[1]);
    for (let i = 0; i < kept.length - maxResults; i++) doomed.push(kept[i]![0]);
  }
  if (other) doomed.push(IDBKeyRange.upperBound([prefix], true), IDBKeyRange.lowerBound([`${head}-`]));
  if (doomed.length === 0) return;
  const tx = rw(conn, ["r", "t"]);
  const results = tx.objectStore("r");
  const tStore = tx.objectStore("t");
  for (const key of doomed) {
    results.delete(key);
    tStore.delete(key);
  }
  tx.commit?.();
  await finished(tx);
}
