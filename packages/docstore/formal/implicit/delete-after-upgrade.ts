/**
 * IMP-DELETE. A stored document can be deleted. `delete` removes the row and
 * every entry the document derives in the indexes the catalog maintains, in
 * one kv batch. So no write stores a document whose delete passes kv's
 * 8 MiB, and a backfill admits a stored document into a new index only when
 * that batch, with the new index's entries in it, fits: otherwise no write
 * but `clear` removes the document.
 *
 * Upgrade: 1,000 tags of 2.5 KB, one multi index at v1 (the put is about
 * 5.3 MB), three more at v2. Each new index alone would fit one batch, but
 * the delete across all four would need about 11 MB: the backfills fail the
 * new indexes, and the delete goes through.
 *
 * Write: a document over 1 MiB costs a batch only its row key. 500 tags of
 * 8.1 KB put it with about 4.2 MB of entries, and a modify to 1,000 tags
 * writes the 500 new ones, another 4.2 MB, which would leave a delete of
 * about 8.4 MB. The modify throws "document", and the delete goes through.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/delete-after-upgrade.ts
 */
import "fake-indexeddb/auto";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { collection, defineSchema, openDocStore } from "../../src/index.js";
import { whenIdle } from "../../src/internal.js";

const kv = await openHarnessDb({ name: `implicit-delete-${process.pid}`, forceMemory: true, maxWalBytes: 1 << 30 });
const outcome = (p: Promise<unknown>) =>
  p.then(
    (v) => (typeof v === "boolean" ? `resolved (${v})` : "resolved"),
    (e: Error & { code?: string }) => `${e.name} ${e.code ?? ""}: ${e.message}`,
  );
const problems: string[] = [];

const tags = Array.from({ length: 1000 }, (_, i) => `${String(i).padStart(4, "0")}${"t".repeat(2500)}`);
const v1 = await openDocStore({ db: kv, ...defineSchema({ version: 1, collections: { d: collection<any>().index("i1", "tags[]") } }) });
await v1.collection("d").put({ id: "x", tags, a: 1, b: 2, c: 3 });

const d2 = collection<any>().index("i1", "tags[]").index("i2", ["tags[]", "a"]).index("i3", ["tags[]", "b"]).index("i4", ["tags[]", "c"]);
const v2 = await openDocStore({ db: kv, ...defineSchema({ version: 2, collections: { d: d2 } }) });
await whenIdle(v2).catch(() => undefined);
const states = await Promise.all(["i1", "i2", "i3", "i4"].map((index) => v2.collection("d").count({ index } as never).then(String, (e: { code?: string }) => e.code ?? "error")));
const upgraded = await outcome(v2.collection("d").delete("x"));
if ((await v2.collection("d").get("x")) !== undefined) problems.push(`c.delete("x") after v2 added three indexes over the tags: ${upgraded}; index counts ${states}`);

const w = (await openDocStore({ db: kv, ...defineSchema({ version: 3, collections: { d: d2, w: collection<any>().index("t", "tags[]") } }) })).collection("w");
const long = (i: number) => `${String(i).padStart(4, "0")}${"t".repeat(8130)}`;
await w.put({ id: "y", tags: Array.from({ length: 500 }, (_, i) => long(i)) });
const grown = await outcome(w.modify("y", (doc) => ({ ...doc, tags: Array.from({ length: 1000 }, (_, i) => long(i)) })));
const written = await outcome(w.delete("y"));
if ((await w.get("y")) !== undefined) problems.push(`w.delete("y") after a modify from 500 to 1,000 tags of 8.1 KB (${grown}): ${written}`);
await kv.close();

if (problems.length > 0) {
  console.error(`IMP-DELETE violated:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(`IMP-DELETE holds. Upgrade: ${upgraded}; the indexes counted ${states.join(", ")} before the delete. Write: the modify to 1,000 tags ${grown}; the delete ${written}`);
