import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { test } from "node:test";
import dexie from "../contenders/tracker/dexie.ts";
import { TRACKER } from "../datasets/tracker/index.ts";
import type { TrackerSpec } from "../datasets/tracker/types.ts";
import { seedOf } from "../page/model.ts";
import { differ, picker } from "../workloads/goals-lib.ts";

// fake-indexeddb rejects a key that holds one array twice, as Dexie's maxKey does in [id, maxKey, maxKey]; Chrome checks only ancestors.
const bound = IDBKeyRange.bound.bind(IDBKeyRange);
const copy = (key: unknown): unknown => (Array.isArray(key) ? key.map(copy) : key);
IDBKeyRange.bound = (lower, upper, lowerOpen, upperOpen) => bound(copy(lower), copy(upper), lowerOpen, upperOpen);

/**
 * The indexes each goal reads, in first-read order. Every other read is a get by primary key: the joins' bulkGet of
 * users, labels and projects, and search's bulkGet of the issues whose titles matched. IndexedDB has no planner, so
 * Dexie reads the index a goal names; this checks that each goal names the one built for it.
 */
const INDEXES: Record<keyof TrackerSpec, readonly string[]> = {
  statusCounts: ["issues.[projectId+status+updatedAt]"],
  statusPage: ["issues.[projectId+status+updatedAt]"],
  drainedPage: ["issues.[projectId+status+updatedAt]"],
  deepWindow: ["issues.[projectId+number]"],
  issueThread: ["projects.key", "issues.[projectId+number]", "comments.[issueId+createdAt]"],
  triagePage: ["issues.[projectId+status+priority+createdAt]", "comments.[issueId+createdAt]"],
  labelPage: ["issues.[projectId+status+updatedAt]"],
  myIssues: ["issues.[assigneeId+status+updatedAt]"],
  recentActivity: ["issues.updatedAt"],
  assigneeLoad: ["issues.[projectId+assigneeId+status]"],
  search: ["issues.[projectId+updatedAt+title]"],
};

/** The source of every IndexedDB read request, as `store` or `store.index`, and its method. */
function logReads() {
  const reads: { source: string; method: string }[] = [];
  for (const [proto, sourceOf] of [
    [IDBObjectStore.prototype, (s: IDBObjectStore) => s.name],
    [IDBIndex.prototype, (i: IDBIndex) => `${i.objectStore.name}.${i.name}`],
  ] as const) {
    for (const method of ["get", "getAll", "getAllKeys", "getKey", "count", "openCursor", "openKeyCursor"] as const) {
      const original = (proto as unknown as Record<string, (...args: unknown[]) => unknown>)[method]!;
      (proto as unknown as Record<string, unknown>)[method] = function (this: never, ...args: unknown[]) {
        reads.push({ source: (sourceOf as (s: never) => string)(this), method });
        return original.apply(this, args);
      };
    }
  }
  return reads;
}

async function declaredIndexes(name: string): Promise<string[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(name);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const stores = [...db.objectStoreNames];
  const tx = db.transaction(stores);
  const out = stores.flatMap((s) => [...tx.objectStore(s).indexNames].map((i) => `${s}.${i}`));
  db.close();
  return out;
}

test("every tracker goal of the Dexie contender answers as the oracle, reads through its index, and every index it declares serves a goal", async () => {
  const reads = logReads();
  const store = await dexie.open("reads", {} as never);
  const oracle = TRACKER.oracle();
  const history = TRACKER.history("tiny", 1);
  for (const tx of [...history.load, ...history.recent()]) {
    await store.apply(tx);
    oracle.apply(tx);
  }
  const used = new Set<string>();
  for (const goal of Object.keys(INDEXES) as (keyof TrackerSpec)[]) {
    const ask = store.goals[goal] as (params: object) => Promise<unknown>;
    const want = oracle.goals[goal] as (params: object) => unknown;
    for (const binding of TRACKER.goals[goal].curate(oracle, picker(seedOf(1, goal)))) {
      reads.length = 0;
      assert.equal(differ((await ask(binding)) as never, want(binding) as never), undefined, `${goal} ${JSON.stringify(binding)}`);
      const indexes = [...new Set(reads.flatMap((r) => (r.source.includes(".") ? [r.source] : [])))];
      assert.deepEqual(indexes, INDEXES[goal], goal);
      assert.deepEqual(reads.filter((r) => !r.source.includes(".") && r.method !== "get"), [], `${goal}: a store read that is not a get by key`);
      indexes.forEach((i) => used.add(i));
    }
  }
  await store.close();
  assert.deepEqual((await declaredIndexes("dexie-reads")).filter((i) => !used.has(i)), [], "declared indexes no goal reads");
});
