/**
 * Q1. The storage key `entries()` gives back for a kv entry is the key it was
 * stored under, so `removeQueries`, `persisterGc` and `restoreQueries`, which
 * call `removeItem` with that key and filter by its prefix, reach every
 * persisted query: decode(encode(key)) = key for every storage key TanStack
 * builds, and two storage keys never share a kv key. Restoring returns each
 * query's data, and removing every query leaves no entry.
 *
 * Property test over IMPLICIT_QUERY_RUNS (default 2,000) sets of up to 6 query
 * keys of any code points (lone surrogates included: TanStack's hashKey writes
 * them as JSON escapes), under a random prefix, seed IMPLICIT_QUERY_SEED.
 * fast-check is not a dependency of this package, so a seeded mulberry32
 * draws the inputs, as the package's own tests do.
 * Evidence, not proof: UTF-8 is a bijection on well-formed strings, and
 * encodeText refuses any other, which index.test.ts covers.
 */
import "fake-indexeddb/auto";
import { QueryClient, hashKey, type QueryKey } from "@tanstack/query-core";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { createQueryPersister } from "../../src/index.ts";

const runs = Number(process.env.IMPLICIT_QUERY_RUNS ?? 2000);
const seed = Number(process.env.IMPLICIT_QUERY_SEED ?? 20261129);
const db = await openHarnessDb({ name: `implicitquery${process.pid}`, forceMemory: true });
const newClient = () => new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });

function mulberry32(state: number): () => number {
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(seed);
const int = (n: number) => Math.floor(rand() * n);
const CODE_POINTS = [0, 0x41, 0x7f, 0x80, 0xff, 0x7ff, 0x800, 0xd7ff, 0xd800, 0xdbff, 0xdc00, 0xdfff, 0xe000, 0xfeff, 0xffff];
function text(): string {
  let s = "";
  for (let n = int(6); n > 0; n--) {
    const kind = int(3);
    // A lone surrogate unit, any BMP unit, or an astral code point.
    s += kind === 0 ? String.fromCharCode(CODE_POINTS[int(CODE_POINTS.length)]!) : kind === 1 ? String.fromCharCode(int(0x10000)) : String.fromCodePoint(0x10000 + int(0x100000));
  }
  return s;
}
function keySet(): QueryKey[] {
  const byHash = new Map<string, QueryKey>();
  for (let n = int(7); n > 0; n--) {
    const key = Array.from({ length: 1 + int(3) }, () => (rand() < 0.2 ? int(1000) : text()));
    byHash.set(hashKey(key), key);
  }
  return [...byHash.values()];
}
const prefixOf = () => (rand() < 0.3 ? "tanstack-query" : text().replace(/[\ud800-\udfff]/g, "x"));

function fail(message: string, detail: unknown): never {
  console.error(`Q1 violated: ${message}`, JSON.stringify(detail));
  process.exit(1);
}

for (let run = 0; run < runs; run++) {
  const prefix = prefixOf();
  const keys = keySet();
  const persister = createQueryPersister(db, { prefix });
  const client = newClient();
  for (const [i, queryKey] of keys.entries()) {
    client.setQueryData(queryKey, `data ${i}`);
    await persister.persistQueryByKey(queryKey, client);
  }
  if ((await db.count()) !== keys.length) fail("two storage keys shared a kv key", { prefix, keys, count: await db.count() });
  const back = newClient();
  await persister.restoreQueries(back);
  for (const [i, queryKey] of keys.entries()) {
    if (back.getQueryData(queryKey) !== `data ${i}`) fail("a persisted query did not restore", { prefix, queryKey });
  }
  await persister.removeQueries();
  if ((await db.count()) !== 0) fail("removeQueries left an entry its decoded key did not reach", { prefix, keys, left: await db.count() });
}
await db.close();
console.log(`Q1: HOLDS over ${runs} key sets, seed ${seed}`);
