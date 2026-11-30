import type { Chunk, StorageAdapterInterface, StorageKey } from "@automerge/automerge-repo";
import { prefixBound, type Db, type KeyBounds } from "@opfs-lsm/kv";
import { decodeKey, encodeKey } from "./key.js";

/**
 * kv-backed automerge storage. No caches, no queues, no key shape
 * assumptions, no sync on the read path. The adapter owns `db`; `close` closes it.
 */
export function kvStorage(db: Db): StorageAdapterInterface {
  return {
    async load(key) {
      return db.get(encodeKey(key));
    },
    async save(key, data) {
      await db.put(encodeKey(key), data);
    },
    async remove(key) {
      await db.delete(encodeKey(key));
    },
    async loadRange(prefix) {
      const chunks: Chunk[] = [];
      for await (const entry of db.range(rangeOf(prefix))) {
        chunks.push({ key: decodeKey(entry.key), data: entry.value });
      }
      return chunks;
    },
    async removeRange(prefix) {
      await db.batch((tx) => tx.deleteRange(rangeOf(prefix)));
    },
    close() {
      return db.close();
    },
  };
}

/**
 * A kv key is at most 8 KiB, so the first length byte of an automerge key is at
 * most 0x1F. The other packages' keys start at 0x64 or above, so the empty
 * prefix stops below them instead of covering the whole shared db.
 */
const ALL_KEYS: KeyBounds = { endExclusive: Uint8Array.of(0x20) };

function rangeOf(prefix: StorageKey): KeyBounds {
  return prefix.length === 0 ? ALL_KEYS : prefixBound(encodeKey(prefix));
}
