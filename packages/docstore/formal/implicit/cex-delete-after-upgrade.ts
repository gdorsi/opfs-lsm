/**
 * IMP-DELETE (counterexample). Implicit invariant: a stored document can be
 * deleted. `delete` removes the row and every entry the document derives in
 * the indexes the catalog maintains, in one kv batch. Under one catalog that
 * batch never passes the put that stored the document: a del counts its key
 * and 256 bytes, a put its key, its value and 256 bytes. But a backfill
 * admits a stored document into a new index when its entries in that index
 * alone fit one batch ("an index added later fails over a stored document
 * whose entries in it pass 8 MiB", README, Limits). After an upgrade adds
 * indexes, the dels of all of them can pass kv's 8 MiB, and no write but
 * `clear` can remove or replace the document.
 *
 * Here: 1,000 tags of 2.5 KB, one multi index at v1 (the put is about
 * 5.3 MB), three more at v2, each backfill admits the document (about
 * 2.8 MB each), and `delete` needs about 11 MB of dels.
 *
 * Exits 1 while a delete of the stored document throws.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/cex-delete-after-upgrade.ts
 */
import "fake-indexeddb/auto";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { collection, defineSchema, openDocStore } from "../../src/index.js";

const kv = await openHarnessDb({ name: `cex-delete-${process.pid}`, forceMemory: true, maxWalBytes: 1 << 30 });
const tags = Array.from({ length: 1000 }, (_, i) => `${String(i).padStart(4, "0")}${"t".repeat(2500)}`);
const v1 = await openDocStore(kv, defineSchema({ version: 1, collections: { d: collection<any>().index("i1", "tags[]") } }));
await v1.collection("d").put({ id: "x", tags, a: 1, b: 2, c: 3 });

const d2 = collection<any>().index("i1", "tags[]").index("i2", ["tags[]", "a"]).index("i3", ["tags[]", "b"]).index("i4", ["tags[]", "c"]);
const v2 = await openDocStore(kv, defineSchema({ version: 2, collections: { d: d2 } }));
await v2.whenIdle();
const c = v2.collection("d");
const counts = await Promise.all(["i1", "i2", "i3", "i4"].map((index) => c.count({ index } as never)));
if (counts.some((k) => k !== 1000)) {
  console.error(`setup: every index should be ready and hold the document's 1,000 entries, got ${counts}`);
  process.exit(2);
}

const got = await c.delete("x").then(
  (existed) => `deleted (${existed})`,
  (e: Error & { code?: string }) => `${e.name} ${e.code ?? ""}: ${e.message}`,
);
const left = (await c.get("x")) !== undefined;
await kv.close();
if (left) {
  console.log(`IMP-DELETE COUNTEREXAMPLE: c.delete("x") after v2 added three indexes over the tags: ${got}; the document is still stored`);
  process.exit(1);
}
console.log(`IMP-DELETE holds: ${got}`);
