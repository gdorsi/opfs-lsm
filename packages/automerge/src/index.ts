import type { Chunk, StorageAdapterInterface, StorageKey } from "@automerge/automerge-repo";
import { prefixBound, type Db, type KeyBounds, type ViewSnapshot } from "@opfs-lsm/kv";
import { decodeKey, encodeKey } from "./key.js";

/**
 * kv-backed automerge storage. No queues, no sync on the read path, and no
 * cache but the incrementals a snapshot read hands to the read after it. The
 * caller owns `db` and closes it, so other packages can share it. The adapter
 * has no `close` for `Repo.shutdown()` to call.
 *
 * automerge-repo loads a document with two `loadRange` calls, its snapshots
 * and then its incrementals. A tab that compacts the document between two
 * reads removes the incrementals the first read's snapshots lack, so the
 * snapshot read also reads the incrementals, in the same view, and hands them
 * to the incremental read that follows it. A write to the document drops the
 * handoff, or the one a snapshot read in flight would make, since its view
 * predates the write, so a read after the write sees it.
 */
export function kvStorage(db: Db): StorageAdapterInterface {
  const handoffs = new Map<string, Chunk[]>();
  /** Documents with a snapshot read in flight that no write has passed. */
  const reading = new Map<string, object>();
  const wrote = (key: StorageKey) => {
    if (key.length === 0) {
      handoffs.clear();
      reading.clear();
    } else {
      handoffs.delete(key[0]!);
      reading.delete(key[0]!);
    }
  };
  return {
    async load(key) {
      return db.get(encodeKey(key));
    },
    async save(key, data) {
      await db.put(encodeKey(key), data);
      wrote(key);
    },
    async remove(key) {
      await db.delete(encodeKey(key));
      wrote(key);
    },
    async loadRange(prefix) {
      if (prefix.length !== 2) return read(db, prefix);
      const [documentId, type] = prefix as [string, string];
      if (type === "incremental") {
        const handed = handoffs.get(documentId);
        handoffs.delete(documentId);
        return handed ?? read(db, prefix);
      }
      if (type !== "snapshot") return read(db, prefix);
      const mine = {};
      reading.set(documentId, mine);
      const [snapshots, incrementals] = await db.view((snap) =>
        Promise.all([read(snap, prefix), read(snap, [documentId, "incremental"])]),
      );
      if (reading.get(documentId) !== mine) return snapshots;
      reading.delete(documentId);
      handoffs.set(documentId, incrementals);
      // automerge-repo reads the incrementals in the same task. A snapshot read no incremental read follows hands nothing on.
      setTimeout(() => {
        if (handoffs.get(documentId) === incrementals) handoffs.delete(documentId);
      });
      return snapshots;
    },
    async removeRange(prefix) {
      await db.batch((tx) => tx.deleteRange(rangeOf(prefix)));
      wrote(prefix);
    },
  };
}

async function read(source: Db | ViewSnapshot, prefix: StorageKey): Promise<Chunk[]> {
  const chunks: Chunk[] = [];
  for await (const entry of source.range(rangeOf(prefix))) {
    chunks.push({ key: decodeKey(entry.key), data: entry.value });
  }
  return chunks;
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
