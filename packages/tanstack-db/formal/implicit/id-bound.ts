/**
 * I1. plan.ts keeps, with docstore's `isDocId`, exactly the ids docstore
 * takes. An `id` pin becomes a `getMany`, which throws DocStoreError for an
 * id docstore refuses, so a kept id it refuses fails the load; a dropped id
 * it takes misses that document. Domain: well-formed strings, the only ones
 * the planner pins.
 *
 * Exhaustive over every string of 1 to 4 byte characters after an ASCII
 * filler whose UTF-8 length is 1,000 to 1,030 bytes, with 0, 1, 2 or as many
 * as fit of the wide character (the 1,024 byte limit sits inside), then
 * IMPLICIT_ID_RUNS (default 20,000) random ids near the limit, seed
 * IMPLICIT_ID_SEED.
 */
import "fake-indexeddb/auto";
import { collection, defineSchema, DocStoreError, openDocStore } from "@opfs-lsm/docstore";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { IR, type LoadSubsetOptions } from "@tanstack/db";
import fc from "fast-check";
import { loadReads, planRead } from "../../src/plan.ts";

const schema = defineSchema({ version: 1, collections: { docs: collection<{ id: string }>() } });
const kv = await openHarnessDb({ name: `implicitid${process.pid}`, forceMemory: true });
const coll = (await openDocStore({ db: kv, ...schema })).collection("docs");

function planned(id: string): boolean {
  const options = { where: new IR.Func("in", [new IR.PropRef(["id"]), new IR.Value([id])]) } as LoadSubsetOptions;
  const plan = planRead(loadReads(options)[0]!, coll.indexes);
  if (plan.kind !== "ids") throw new Error(`an id pin planned as ${plan.kind}`);
  return plan.ids.includes(id);
}

async function taken(id: string): Promise<boolean> {
  try {
    await coll.getMany([id]);
    return true;
  } catch (err) {
    if (err instanceof DocStoreError && err.code === "document") return false;
    throw err;
  }
}

let checked = 0;
async function check(id: string): Promise<void> {
  checked++;
  const p = planned(id);
  const t = await taken(id);
  if (p !== t) {
    console.error(`I1 violated: an id of ${id.length} units, ${Buffer.byteLength(id)} UTF-8 bytes: the planner ${p ? "keeps" : "drops"} it, docstore ${t ? "takes" : "refuses"} it`);
    process.exit(1);
  }
}

const WIDE = ["é", "€", "￿", "\u{1F600}"];
await check("");
for (let bytes = 1000; bytes <= 1030; bytes++) {
  for (const c of WIDE) {
    const w = Buffer.byteLength(c);
    for (const k of [0, 1, 2, Math.floor(bytes / w)]) {
      if (w * k > bytes) continue;
      await check("a".repeat(bytes - w * k) + c.repeat(k));
      await check(c.repeat(k) + "a".repeat(bytes - w * k));
    }
  }
}

const runs = Number(process.env.IMPLICIT_ID_RUNS ?? 20_000);
const seed = Number(process.env.IMPLICIT_ID_SEED ?? 20261129);
const near = fc
  .tuple(fc.integer({ min: 990, max: 1040 }), fc.array(fc.constantFrom("a", "\u0000", "é", "߿", "ࠀ", "€", "￿", "\u{10000}", "\u{1F600}"), { minLength: 1, maxLength: 8 }))
  .map(([target, alphabet]) => {
    let s = "";
    for (let i = 0; Buffer.byteLength(s) < target; i++) s += alphabet[i % alphabet.length];
    return s;
  });
await fc.assert(fc.asyncProperty(near, (id) => check(id)), { numRuns: runs, seed });
await kv.close();
console.log(`I1: VERIFIED over the boundary family, HOLDS over ${runs} random ids, seed ${seed}; ${checked} ids checked`);
