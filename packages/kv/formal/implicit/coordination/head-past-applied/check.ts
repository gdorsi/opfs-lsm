/**
 * A tab's head lookup (src/idb/wal.ts, `headOf` and `readTail`) asks one
 * key, `after + 1` with `after = max(appliedThrough, ingestedThrough)`, and
 * takes `after` as the head when that key is absent. That is exact only if
 * no tab has applied a seq past the head and the seqs above
 * `ingestedThrough` are gapless (design.md, "Reading the tail"). An append in
 * a transaction then adds at `head + 1` by explicit key, so a tab whose
 * `appliedThrough` passed the head would write past a hole that every later
 * read refuses as `wal gap`.
 *
 * Run: pnpm --filter @opfs-lsm/kv exec tsx formal/implicit/coordination/head-past-applied/check.ts
 *
 * Property test over real handles (fake-indexeddb, a shared MemoryFs, an
 * in-process host that flushes at a small `maxWalBytes`, BroadcastChannel on):
 * random rounds of two to four calls in flight at once over three handles
 * (puts, batches with range deletes, updates, syncs, flushes, a
 * full-range delete, a close and reopen), each round ending in a probe
 * that reads every open handle's `appliedThrough` (a view's `seq`), then the
 * WAL database itself. Properties at each probe:
 * - HeadPastApplied: every handle's `appliedThrough` is at or below the head;
 * - Gapless: the keys above `ingestedThrough` are exactly
 *   `ingestedThrough + 1 .. head`;
 * - LookupExact: the one-key lookup from each handle's `after` gives the head.
 * Evidence, not proof: FORMAL_HEAD_SEEDS (default 30) seeds of
 * FORMAL_HEAD_ROUNDS (default 30) rounds, from FORMAL_HEAD_FIRST (default 1).
 */
import { bytes, deleteWal, turns } from "../support/env.js";
import { ClosedError, type Db } from "../../../../src/index.js";
import { __resetMemoryFsForTests, openHarnessDb } from "../../../../src/testing.js";

const SEEDS = Number(process.env.FORMAL_HEAD_SEEDS ?? 30);
const ROUNDS = Number(process.env.FORMAL_HEAD_ROUNDS ?? 30);
const FIRST = Number(process.env.FORMAL_HEAD_FIRST ?? 1);

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

/** `ingestedThrough`, every WAL key, and the one-key answer `headOf` gives from each `after`. */
async function readWal(name: string, afters: readonly number[]): Promise<{ ingested: number; keys: number[]; lookups: number[] }> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const r = indexedDB.open(`opfs-lsm-wal/${name}`);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  try {
    const tx = db.transaction(["wal", "meta"], "readonly");
    const ingested = Number((await req(tx.objectStore("meta").get("ingestedThrough"))) ?? 0);
    const keys = (await req(tx.objectStore("wal").getAllKeys())).map(Number);
    const lookups: number[] = [];
    for (const raw of afters) {
      const after = Math.max(raw, ingested);
      const next = await req(tx.objectStore("wal").getKey(after + 1));
      lookups.push(next === undefined ? after : Math.max(after, ...keys.filter((k) => k > after)));
    }
    return { ingested, keys, lookups };
  } finally {
    db.close();
  }
}

/** Probes taken, and those that found a flushed WAL or records past `ingestedThrough`, so a run that never flushed shows. */
const seen = { probes: 0, flushed: 0, tail: 0 };

async function run(seed: number): Promise<string | undefined> {
  const random = rng(seed);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(random() * xs.length)]!;
  const name = `head-past-applied-${seed}`;
  await deleteWal(name);
  __resetMemoryFsForTests(name);
  const open = (i: number) => openHarnessDb({ name, forceMemory: true, writerId: `w${i}-${random()}`, maxWalBytes: pick([200, 2000, 1 << 30]) });
  const handles: (Db | undefined)[] = [await open(0), await open(1), await open(2)];
  let id = 0;
  const problems: string[] = [];
  const expected = (err: unknown) => {
    if (!(err instanceof ClosedError)) problems.push(String(err));
  };
  const call = (i: number): Promise<unknown> => {
    const db = handles[i];
    if (!db) return Promise.resolve();
    const k = () => bytes(`k${Math.floor(random() * 12)}`);
    const roll = random();
    if (roll < 0.35) return db.put(k(), bytes(`v${++id}`)).catch(expected);
    if (roll < 0.5)
      return db
        .batch((tx) => {
          tx.put(k(), bytes(`v${++id}`));
          if (random() < 0.5) tx.deleteRange({ start: bytes("k3"), endExclusive: bytes("k6") });
          else tx.delete(k());
        })
        .catch(expected);
    if (roll < 0.65) return db.update([k()], ([v], tx) => tx.put(k(), bytes(`${v ? v.length : 0}-${++id}`))).catch(expected);
    if (roll < 0.78) return db.sync().catch(expected);
    if (roll < 0.9) return import("../../../../src/testing.js").then(({ ingest }) => ingest(db)).catch(expected);
    if (roll < 0.95) return db.batch((tx) => tx.deleteRange({})).catch(expected);
    handles[i] = undefined;
    return db
      .close()
      .then(() => open(i))
      .then((again) => void (handles[i] = again))
      .catch(expected);
  };
  for (let round = 0; round < ROUNDS; round++) {
    const calls: Promise<unknown>[] = [];
    for (let c = 2 + Math.floor(random() * 3); c > 0; c--) calls.push(call(Math.floor(random() * 3)));
    await turns(Math.floor(random() * 6));
    const live = handles.filter((h): h is Db => h !== undefined);
    const applied = await Promise.all(live.map((h) => h.view((snap) => snap.seq).catch(() => 0)));
    const wal = await readWal(name, applied);
    const head = wal.keys.length > 0 ? Math.max(wal.ingested, ...wal.keys) : wal.ingested;
    const label = `seed ${seed}, round ${round}`;
    seen.probes++;
    if (wal.ingested > 0) seen.flushed++;
    if (head > wal.ingested) seen.tail++;
    applied.forEach((a, i) => {
      if (a > head) problems.push(`HeadPastApplied: ${label}: a handle applied through ${a}, the head is ${head}`);
      if (wal.lookups[i] !== head) problems.push(`LookupExact: ${label}: from appliedThrough ${a} the one-key lookup gives ${wal.lookups[i]}, the head is ${head}`);
    });
    const above = wal.keys.filter((k) => k > wal.ingested).sort((a, b) => a - b);
    if (above.some((k, i) => k !== wal.ingested + 1 + i)) problems.push(`Gapless: ${label}: keys above ingestedThrough ${wal.ingested}: [${above.join(", ")}]`);
    await Promise.all(calls);
    if (problems.length) break;
  }
  for (const h of handles) await h?.close();
  await deleteWal(name);
  __resetMemoryFsForTests(name);
  return problems[0];
}

const quiet = console.error;
console.error = () => undefined;
for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
  const found = await run(seed);
  if (found) {
    console.error = quiet;
    console.error(`${found}\n  replay: FORMAL_HEAD_FIRST=${seed} FORMAL_HEAD_SEEDS=1`);
    process.exit(1);
  }
}
console.error = quiet;
console.log(`HeadPastApplied, Gapless, LookupExact hold over ${SEEDS} seeds of ${ROUNDS} rounds (first ${FIRST}): ${seen.probes} probes, ${seen.flushed} after a flush, ${seen.tail} with records past ingestedThrough`);
if (seen.flushed === 0 || seen.tail === 0) {
  console.error("too weak: no probe saw a flushed WAL, or none saw a tail");
  process.exit(1);
}
process.exit(0);
