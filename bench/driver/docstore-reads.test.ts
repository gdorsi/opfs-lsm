import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { collection, defineSchema, openDocStore } from "@opfs-lsm/docstore";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { BTreeIndex } from "@tanstack/db";
import { kvOnDemand } from "../contenders/tanstack-ondemand/kv.ts";
import indexedDbLive from "../contenders/tanstack-live/indexeddb.ts";
import { kvLive } from "../contenders/tanstack-live/kv.ts";
import { kvOnDemandLive, schema as liveSchema } from "../contenders/tanstack-live/kv-ondemand.ts";
import { docstoreTracker, schema } from "../contenders/tracker/docstore.ts";
import { SCREENS, type LiveScreen, type LiveStore } from "../core/families.ts";
import { TRACKER } from "../datasets/tracker/index.ts";
import type { TrackerSpec } from "../datasets/tracker/types.ts";
import { seedOf } from "../page/model.ts";
import { differ, picker } from "../workloads/goals-lib.ts";
import { checkQueries, ROWS } from "./ondemand-queries.ts";
import { tanstackWarnings } from "./tanstack-warnings.ts";

/**
 * The indexes each goal reads, in first-read order, as `collection.index`. Every other read is a get by id: the joins'
 * getMany of users, labels and projects. The contender names an index in every query, so this checks that each goal
 * names the one built for it and that no read walks a whole collection.
 */
const INDEXES: Record<keyof TrackerSpec, readonly string[]> = {
  statusCounts: ["issues.byProjectStatus"],
  statusPage: ["issues.byProjectStatus"],
  drainedPage: ["issues.byProjectStatus"],
  deepWindow: ["issues.byNumber"],
  issueThread: ["projects.byKey", "issues.byNumber", "comments.byIssue"],
  triagePage: ["issues.byTriage", "comments.byIssue"],
  labelPage: ["issues.byLabel"],
  myIssues: ["issues.byAssignee"],
  recentActivity: ["issues.byUpdated"],
  assigneeLoad: ["issues.byProjectAssignee"],
  search: ["issues.byTitle"],
};

let dbs = 0;
const openKv = () => openHarnessDb({ name: `bench-docstore-reads-${process.pid}-${++dbs}`, forceMemory: true, maxWalBytes: 1 << 30 });

/** Every read of a docstore snapshot, as `collection.index` (`collection.(rows)` for a read without an index) and its method. */
let reads: { source: string; method: string }[] | undefined;
async function logReads() {
  if (reads) return reads;
  const kv = await openKv();
  const probe = (await openDocStore({ db: kv, ...defineSchema({ version: 1, collections: { probe: collection<{ id: string }>() } }) })).collection("probe");
  const proto = (await probe.view(async (snap) => Object.getPrototypeOf(snap))) as Record<string, (...args: unknown[]) => unknown>;
  await kv.close();
  const log: { source: string; method: string }[] = [];
  reads = log;
  for (const method of ["get", "getMany", "query", "queryIds", "queryEntries", "count"]) {
    const original = proto[method]!;
    proto[method] = function (this: { coll: { name: string } }, ...args: unknown[]) {
      const index = (args[0] as { index?: string } | undefined)?.index;
      log.push({ source: `${this.coll.name}.${method.startsWith("get") ? "(id)" : (index ?? "(rows)")}`, method });
      return original.apply(this, args);
    };
  }
  return log;
}

test("every tracker goal of the docstore contender answers as the oracle, reads through its index, and every index it declares serves a goal", async () => {
  const reads = await logReads();
  const kv = await openKv();
  const store = await docstoreTracker(kv);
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
      const indexes = [...new Set(reads.flatMap((r) => (r.source.endsWith(".(id)") ? [] : [r.source])))];
      assert.deepEqual(indexes, INDEXES[goal], goal);
      indexes.forEach((i) => used.add(i));
    }
  }
  const docs = await openDocStore({ db: kv, ...schema });
  const declared = Object.keys(schema.collections).flatMap((c) => [...docs.collection(c as keyof typeof schema.collections).indexes.keys()].map((i) => `${c}.${i}`));
  assert.deepEqual(declared.filter((i) => !used.has(i)), [], "declared indexes no goal reads");
  await kv.close();
});

test("every screen of the on-demand docstore contender of tanstack-live answers as the oracle, no load reads every issue, and every index it declares serves a load", async () => {
  const warnings = await tanstackWarnings(async () => {
    const reads = await logReads();
    const kv = await openKv();
    const store = await kvOnDemandLive(kv);
    const oracle = TRACKER.oracle();
    // The screens read no comments, so the workload leaves their events out.
    const history = [...TRACKER.history("tiny", 1).load].map((tx) => ({ ...tx, events: tx.events.filter((e) => e.entity !== "comments") }));
    const imports = history.filter((tx) => tx.kind === "import");
    for (const tx of imports) {
      await store.apply(tx);
      oracle.apply(tx);
    }
    const bindings = SCREENS.map((s) => [s, TRACKER.goals[s].curate(oracle, picker(seedOf(1, s)))[0]!] as const);
    reads.length = 0;
    const screens: LiveScreen[] = [];
    for (const [s, binding] of bindings) screens.push(await store.open(s, binding as never));
    for (const tx of history.slice(imports.length)) {
      await store.apply(tx);
      oracle.apply(tx);
    }
    bindings.forEach(([s, binding], k) => assert.equal(differ(screens[k]!.answer() as never, oracle.goals[s](binding as never) as never), undefined, s));
    for (const screen of screens) await screen.close();

    const used = new Set(reads.map((r) => r.source));
    assert.deepEqual([...used].filter((s) => s === "issues.(rows)"), [], "loads that read every issue");
    const docs = await openDocStore({ db: kv, ...liveSchema });
    const declared = [...docs.collection("issues").indexes.keys()].map((i) => `issues.${i}`);
    assert.deepEqual(declared.filter((i) => !used.has(i)), [], `declared indexes no load reads; reads: ${JSON.stringify([...used])}`);
    await store.close();
  });
  assert.deepEqual(warnings, [], "TanStack DB warnings");
});

/**
 * Runs `fn` and returns the fields of the TanStack BTree indexes made meanwhile that no load read: no lookup, range or
 * walk in order. An index names the field it holds, not its collection.
 */
async function unreadBTrees(fn: () => Promise<void>): Promise<string[]> {
  const proto = BTreeIndex.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const made: object[] = [];
  const read = new Set<object>();
  // A method BTreeIndex inherits from BaseIndex is restored by deleting the patch, so the prototype chain is as it was.
  const originals = new Map<string, ((...args: unknown[]) => unknown) | undefined>();
  for (const method of ["initialize", "lookup", "rangeQuery", "rangeQueryReversed", "take", "takeFromStart", "takeReversed", "takeReversedFromEnd"]) {
    const original = proto[method]!;
    originals.set(method, Object.hasOwn(proto, method) ? original : undefined);
    proto[method] = function (this: object, ...args: unknown[]) {
      if (method === "initialize") made.push(this);
      else read.add(this);
      return original.apply(this, args);
    };
  }
  try {
    await fn();
  } finally {
    for (const [method, original] of originals) {
      if (original) proto[method] = original;
      else delete proto[method];
    }
  }
  return made.filter((i) => !read.has(i)).map((i) => (i as { expression: { path: readonly string[] } }).expression.path.join("."));
}

for (const [name, openStore] of [
  ["docstore", async () => kvLive(await openKv())],
  ["IndexedDB", () => indexedDbLive.open(`bench-live-${process.pid}`, {} as never)],
] as const) {
test(`every screen of the eager ${name} contender of tanstack-live answers as the oracle, every TanStack index it makes serves a load, and TanStack DB warns of nothing`, async () => {
  let unread: string[] = [];
  const warnings = await tanstackWarnings(async () => {
    unread = await unreadBTrees(async () => {
      const store = (await openStore()) as LiveStore;
      const oracle = TRACKER.oracle();
      const history = [...TRACKER.history("tiny", 1).load].map((tx) => ({ ...tx, events: tx.events.filter((e) => e.entity !== "comments") }));
      const imports = history.filter((tx) => tx.kind === "import");
      for (const tx of imports) {
        await store.apply(tx);
        oracle.apply(tx);
      }
      const bindings = SCREENS.map((s) => [s, TRACKER.goals[s].curate(oracle, picker(seedOf(1, s)))[0]!] as const);
      const screens: LiveScreen[] = [];
      for (const [s, binding] of bindings) screens.push(await store.open(s, binding as never));
      for (const tx of history.slice(imports.length)) {
        await store.apply(tx);
        oracle.apply(tx);
      }
      bindings.forEach(([s, binding], k) => assert.equal(differ(screens[k]!.answer() as never, oracle.goals[s](binding as never) as never), undefined, s));
      for (const screen of screens) await screen.close();
      await store.close();
    });
  });
  assert.deepEqual(warnings, [], "TanStack DB warnings");
  assert.deepEqual(unread, [], "TanStack indexes no load reads");
});
}

test("every load of the on-demand docstore contender of tanstack-ondemand answers exactly its rows through an index, with no TanStack DB warning", async () => {
  const reads = await logReads();
  const warnings = await tanstackWarnings(async () => {
    const store = await kvOnDemand(await openKv());
    await store.insertMany(ROWS);
    reads.length = 0;
    await checkQueries(store);
    await store.close();
  });
  assert.deepEqual(warnings, [], "TanStack DB warnings");
  assert.deepEqual([...new Set(reads.map((r) => r.source))].sort(), ["todos.(id)", "todos.byOwner"]);
});
