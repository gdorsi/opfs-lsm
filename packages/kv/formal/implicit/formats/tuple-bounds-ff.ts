/**
 * tupleBounds(prefix) of a stored 8 KiB key that is all FF ends one byte past
 * the key limit, which an exclusive end may be, so reads and deleteRange take
 * the bounds of every key the database holds. The public path:
 *
 *   import { encodeTuple, tupleBounds } from "@opfs-lsm/kv/tuple";
 *   const key = encodeTuple([], new Uint8Array(8192).fill(0xff));
 *   await db.put(key, value);
 *   await db.count(tupleBounds(key)); // 1
 *
 * Exits 0 while it holds.
 *
 *   npx tsx formal/implicit/formats/tuple-bounds-ff.ts
 */
import "fake-indexeddb/auto";
import { encodeTuple, tupleBounds } from "../../../src/tuple.js";
import { createLocalIngestClient, MeteredHost, MemoryFs, openHarnessDb } from "../../../src/testing.js";

const fs = new MemoryFs();
const db = await openHarnessDb({ name: "cex-tuple-bounds-ff", fs, ingest: createLocalIngestClient(new MeteredHost(() => fs, { maxWalBytes: 1e12 })) });
const key = encodeTuple([], new Uint8Array(8192).fill(0xff));
await db.put(key, Uint8Array.of(1));
const bounds = tupleBounds(key);

const refused: string[] = [];
const attempt = async (what: string, op: () => Promise<unknown>) => {
  try {
    return await op();
  } catch (err) {
    refused.push(`${what}: ${(err as Error).name}: ${(err as Error).message}`);
    return undefined;
  }
};
const counted = await attempt("count", () => db.count(bounds));
await attempt("deleteRange", () => db.batch((tx) => tx.deleteRange(bounds)));
await db.close();

if (refused.length > 0 || counted !== 1) {
  console.log("COUNTEREXAMPLE tupleBounds of a stored key refuses its own bounds");
  console.log(`  key: 8192 bytes of FF, stored; endExclusive: ${bounds.endExclusive.byteLength} bytes`);
  for (const r of refused) console.log(`  ${r}`);
  if (counted !== undefined) console.log(`  count: ${String(counted)}, want 1`);
  process.exit(1);
}
console.log("fixed: count and deleteRange take tupleBounds of an all-FF 8 KiB key");
