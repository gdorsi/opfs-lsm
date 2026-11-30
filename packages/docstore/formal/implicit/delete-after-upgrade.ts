/**
 * IMP-DELETE. A stored document can be deleted. `delete` removes the row and
 * every entry the document derives in the indexes the catalog maintains, in
 * one kv batch. A backfill admits a stored document into a new index only
 * when that batch, with the new index's entries in it, fits kv's 8 MiB, so
 * an upgrade cannot leave a document that no write but `clear` removes.
 *
 * Here: 1,000 tags of 2.5 KB, one multi index at v1 (the put is about
 * 5.3 MB), three more at v2. Each new index alone would fit one batch, but
 * the delete across all four would need about 11 MB: the backfills fail the
 * new indexes, and the delete goes through.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/delete-after-upgrade.ts
 */
import "fake-indexeddb/auto";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { collection, defineSchema, openDocStore } from "../../src/index.js";

const kv = await openHarnessDb({ name: `implicit-delete-${process.pid}`, forceMemory: true, maxWalBytes: 1 << 30 });
const tags = Array.from({ length: 1000 }, (_, i) => `${String(i).padStart(4, "0")}${"t".repeat(2500)}`);
const v1 = await openDocStore({ db: kv, ...defineSchema({ version: 1, collections: { d: collection<any>().index("i1", "tags[]") } }) });
await v1.collection("d").put({ id: "x", tags, a: 1, b: 2, c: 3 });

const d2 = collection<any>().index("i1", "tags[]").index("i2", ["tags[]", "a"]).index("i3", ["tags[]", "b"]).index("i4", ["tags[]", "c"]);
const v2 = await openDocStore({ db: kv, ...defineSchema({ version: 2, collections: { d: d2 } }) });
await v2.whenIdle().catch(() => undefined);
const states = await Promise.all(["i1", "i2", "i3", "i4"].map((index) => v2.collection("d").count({ index } as never).then(String, (e: { code?: string }) => e.code ?? "error")));
const got = await v2.collection("d").delete("x").then(
  (existed) => `deleted (${existed})`,
  (e: Error & { code?: string }) => `${e.name} ${e.code ?? ""}: ${e.message}`,
);
const left = (await v2.collection("d").get("x")) !== undefined;
await kv.close();
if (left) {
  console.error(`IMP-DELETE violated: c.delete("x") after v2 added three indexes over the tags: ${got}; index counts ${states}`);
  process.exit(1);
}
console.log(`IMP-DELETE holds: ${got}; the indexes counted ${states.join(", ")} before the delete`);
