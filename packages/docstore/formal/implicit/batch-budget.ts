/**
 * IMP-BUDGET: the backfill's admission rule is kv's batch rule. src/store.ts
 * keeps its own copy of kv's limit (`KV_BATCH_BYTES`) and per-op cost
 * (`OP_BYTES`), and admits a row into a backfill step iff its entries cost at
 * most that. kv refuses a batch whose ops cost more than 8 MiB, counting
 * `ROW_OVERHEAD` per op (src/check.ts). If docstore admitted more than kv
 * takes, the step would throw ConstraintError on every retry, the index
 * would stay building for good, and `openDocStore` would reject. If it
 * admitted less, an index would fail over a document kv can hold.
 *
 * Checked at the boundary, against the real code:
 * 1. kv: a batch of 1,000 puts costing exactly 8 MiB commits, one byte more
 *    throws ConstraintError.
 * 2. docstore: a stored document whose 1,000 entries in a new multi index cost
 *    exactly 8 MiB is backfilled and the index is ready with every entry; one
 *    byte more and the index fails with reason "value", and open resolves.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/batch-budget.ts
 */
import "fake-indexeddb/auto";
import { ConstraintError } from "@opfs-lsm/kv";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { ROW_OVERHEAD } from "../../../kv/src/check.js";
import { collection, defineSchema, openDocStore } from "../../src/index.js";

const LIMIT = 8 * 1024 * 1024;
const N = 1000;
let n = 0;
const fresh = () => openHarnessDb({ name: `budget-${process.pid}-${++n}`, forceMemory: true, maxWalBytes: 1 << 30 });
const fail = (what: string): never => {
  console.error(`VIOLATION ${what}`);
  process.exit(1);
};

/** `count` distinct ASCII strings, with no U+0000, whose lengths add up to `total`. */
function strings(count: number, total: number): string[] {
  const base = Math.floor(total / count);
  const longer = total - base * count;
  return Array.from({ length: count }, (_, i) => {
    const tag = String(i).padStart(4, "0");
    return tag + "s".repeat((i < longer ? base + 1 : base) - tag.length);
  });
}

for (const extra of [0, 1]) {
  const kv = await fresh();
  const keyBytes = 16;
  const values = LIMIT + extra - N * (ROW_OVERHEAD + keyBytes);
  const base = Math.floor(values / N);
  const ops = Array.from({ length: N }, (_, i) => ({
    key: Uint8Array.from({ length: keyBytes }, (_, j) => (j === 0 ? 0x10 : (i >> (8 * (j % 2))) & 0xff)),
    value: new Uint8Array(i < values - base * N ? base + 1 : base),
  }));
  const cost = ops.reduce((s, o) => s + ROW_OVERHEAD + o.key.length + o.value.length, 0);
  if (cost !== LIMIT + extra) fail(`setup: kv batch costs ${cost}, wanted ${LIMIT + extra}`);
  const got = await kv.update([], (_values, tx) => {
    for (const o of ops) tx.put(o.key, o.value);
  }).then(() => "commits", (e) => (e instanceof ConstraintError ? "ConstraintError" : String(e)));
  if (got !== (extra === 0 ? "commits" : "ConstraintError")) fail(`kv batch of ${cost} bytes: ${got}`);
  await kv.close();
}

const ID = "x";
/** One entry of index 1 of collection 1: 64 00 01 01, 05, the tag, 00, the id. */
const keyOf = (tag: string) => 4 + 1 + tag.length + 1 + ID.length;
for (const extra of [0, 1]) {
  const kv = await fresh();
  const tags = strings(N, LIMIT + extra - N * keyOf("") - N * ROW_OVERHEAD);
  const cost = tags.reduce((s, t) => s + ROW_OVERHEAD + keyOf(t), 0);
  if (cost !== LIMIT + extra) fail(`setup: entries cost ${cost}, wanted ${LIMIT + extra}`);
  await (await openDocStore({ db: kv, ...defineSchema({ version: 1, collections: { d: collection<any>() } }) })).collection("d").put({ id: ID, tags });
  const v2 = await openDocStore({ db: kv, ...defineSchema({ version: 2, collections: { d: collection<any>().index("ix", "tags[]") } }) });
  const got = await v2
    .collection("d")
    .count({ index: "ix" } as never)
    .then((k) => `ready with ${k} entries`, (e: { code?: string; ids?: string[] }) => `${e.code ?? String(e)} ${JSON.stringify(e.ids)}`);
  const want = extra === 0 ? `ready with ${N} entries` : `index-failed ["${ID}"]`;
  if (got !== want) fail(`backfill of entries costing ${cost} bytes: got ${got}, want ${want}`);
  await kv.close();
}

console.log(
  `IMP-BUDGET VERIFIED at the boundary: kv commits a batch of ${N} puts costing ${LIMIT} bytes and refuses ${LIMIT + 1}; ` +
    `a backfill admits a document whose ${N} entries cost ${LIMIT} bytes (index ready) and fails the index at ${LIMIT + 1} (reason "value"), counting ${ROW_OVERHEAD} bytes per op`,
);
