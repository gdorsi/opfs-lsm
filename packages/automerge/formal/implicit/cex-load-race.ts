/**
 * A1 counterexample. A document a tab loads holds every change stored before
 * the load began. automerge-repo loads a document in two `loadRange` calls,
 * its snapshots and then its incremental chunks, and kv answers each from
 * its own view. When another tab compacts between the two calls, saving a new
 * snapshot and removing the old snapshot and the incrementals it covers, the
 * loading tab reads the old snapshot and no incrementals. It then holds a
 * document without a change that was stored before its load began. Nothing
 * is lost on disk: the new snapshot holds the change, and a later load sees
 * it.
 *
 * The gate only fixes the timing: it holds tab B's second `loadRange` until
 * tab A's compaction lands, which a slow first read or a busy main thread
 * gives on its own. Exits 1 while the race exists. IMPLICIT_RACE_CONTROL=1
 * opens the gate before tab A compacts, and tab B then holds x1.
 */
import "fake-indexeddb/auto";
import { Repo, type AutomergeUrl, type StorageAdapterInterface } from "@automerge/automerge-repo";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { kvStorage } from "../../src/index.ts";

type Doc = { items: string[] };
const name = `amrace${process.pid}`;

const dbA = await openHarnessDb({ name, forceMemory: true, writerId: "tab-a" });
const storageA = kvStorage(dbA);
const repoA = new Repo({ storage: storageA, network: [] });
// A snapshot over 1 KiB, so automerge-repo saves the next small change as an incremental chunk.
const handleA = repoA.create<Doc>({ items: Array.from({ length: 200 }, (_, i) => `seed item ${i}`) });
const url: AutomergeUrl = handleA.url;
await repoA.flush();
handleA.change((d) => void d.items.push("x1"));
await repoA.flush();
const docId = url.slice("automerge:".length);
const before = (await storageA.loadRange([docId])).map((c) => c.key[1]);
if (!before.includes("incremental")) {
  console.error(`setup: expected a snapshot and an incremental chunk holding x1, found ${JSON.stringify(before)}`);
  process.exit(2);
}

const dbB = await openHarnessDb({ name, forceMemory: true, writerId: "tab-b" });
await dbB.sync();
const baseB = kvStorage(dbB);
let atGate!: () => void;
const reached = new Promise<void>((resolve) => (atGate = resolve));
let open!: () => void;
const gate = new Promise<void>((resolve) => (open = resolve));
const storageB: StorageAdapterInterface = {
  ...baseB,
  async loadRange(prefix) {
    if (prefix[1] === "incremental") {
      atGate();
      await gate;
      // Tab B's kv follows the log, as a tab does once the other tab's broadcast arrives.
      await dbB.sync();
    }
    return baseB.loadRange(prefix);
  },
};
const repoB = new Repo({ storage: storageB, network: [] });
const findB = repoB.find<Doc>(url);
await reached;
if (process.env.IMPLICIT_RACE_CONTROL) {
  open();
  await findB;
}

// Tab A grows its incrementals past its snapshot, so its next save compacts.
handleA.change((d) => void d.items.push(...Array.from({ length: 400 }, (_, i) => `bulk item ${i}`)));
await repoA.flush();
handleA.change((d) => void d.items.push("x2"));
await repoA.flush();
const after = (await storageA.loadRange([docId])).map((c) => c.key[1]);
if (after.includes("incremental")) {
  console.error(`setup: expected tab A to compact into one snapshot, found ${JSON.stringify(after)}`);
  process.exit(2);
}

open();
const handleB = await findB;
const seenByB = handleB.doc()?.items.includes("x1") ?? false;

const dbC = await openHarnessDb({ name, forceMemory: true, writerId: "tab-c" });
await dbC.sync();
const repoC = new Repo({ storage: kvStorage(dbC), network: [] });
const seenByC = (await repoC.find<Doc>(url)).doc()?.items.includes("x1") ?? false;
await Promise.all([repoA.shutdown(), repoB.shutdown(), repoC.shutdown()]);

console.log(`chunks before B's load: ${JSON.stringify(before)}; after A's compaction: ${JSON.stringify(after)}`);
console.log(`tab B, whose load began after x1 was stored, holds x1: ${seenByB}; a later load holds x1: ${seenByC}`);
if (!seenByB) {
  console.error("A1 COUNTEREXAMPLE: a load that ran alongside another tab's compaction misses a change stored before it began");
  process.exit(1);
}
console.log("A1 holds on this interleaving");
