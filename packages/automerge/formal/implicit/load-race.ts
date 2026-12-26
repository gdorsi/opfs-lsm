/**
 * A1. A document a tab loads holds every change stored before the load
 * began. automerge-repo loads a document in two `loadRange` calls, its
 * snapshots and then its incremental chunks. Another tab that compacts
 * between the two reads saves a new snapshot and removes the old snapshot and
 * the incrementals it covers. Were the reads two views, the loading tab would
 * hold the old snapshot and no incrementals, without a change stored before
 * its load began. The adapter answers both from the view of the snapshot read.
 *
 * The gate only fixes the timing: it holds tab B's kv scan of the
 * incrementals until tab A's compaction lands and tab B has followed it,
 * which a slow read or a busy main thread gives on its own. Exits 1 if tab B
 * misses the change. IMPLICIT_RACE_CONTROL=1 opens the gate before tab A
 * compacts.
 *
 *   npx tsx --conditions=opfs-lsm-source formal/implicit/load-race.ts
 */
import "fake-indexeddb/auto";
import { Repo, type AutomergeUrl } from "@automerge/automerge-repo";
import type { Db, Range, ViewSnapshot } from "@opfs-lsm/kv";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { kvStorage } from "../../src/index.ts";
import { encodeKey } from "../../src/key.ts";

type Doc = { items: string[] };
const name = `amrace${process.pid}`;

const dbA = await openHarnessDb({ name, forceMemory: true });
const storageA = kvStorage(dbA);
// Tab A saves only in `flush`. A delayed save that ran while a flush compacts would write one more incremental chunk.
const repoA = new Repo({ storage: storageA, network: [], saveDebounceRate: 60_000 });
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

const dbB = await openHarnessDb({ name, forceMemory: true });
await dbB.sync();
let atGate!: () => void;
const reached = new Promise<void>((resolve) => (atGate = resolve));
let open!: () => void;
const gate = new Promise<void>((resolve) => (open = resolve));
const incremental = encodeKey([url.slice("automerge:".length), "incremental"]);
/** `source` whose scan of the incrementals starts only once the gate opens: a slow read, as a page load or a busy main thread gives. */
function gated<T extends Db | ViewSnapshot>(source: T): T {
  return new Proxy(source, {
    get(target, key) {
      if (key === "view") return (body: (snap: ViewSnapshot) => unknown) => (target as Db).view((snap) => body(gated(snap)));
      if (key !== "range") return Reflect.get(target, key, target);
      return (range: Range) => {
        const start = range?.start;
        if (start?.length !== incremental.length || !start.every((b, i) => b === incremental[i])) return target.range(range);
        return (async function* () {
          atGate();
          await gate;
          // Tab B's kv follows the log, as a tab does once the other tab's broadcast arrives.
          await dbB.sync();
          yield* target.range(range);
        })();
      };
    },
  });
}
const storageB = kvStorage(gated(dbB));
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

const dbC = await openHarnessDb({ name, forceMemory: true });
await dbC.sync();
const repoC = new Repo({ storage: kvStorage(dbC), network: [] });
const seenByC = (await repoC.find<Doc>(url)).doc()?.items.includes("x1") ?? false;
await Promise.all([repoA.shutdown(), repoB.shutdown(), repoC.shutdown()]);
await Promise.all([dbA.close(), dbB.close(), dbC.close()]);

console.log(`chunks before B's load: ${JSON.stringify(before)}; after A's compaction: ${JSON.stringify(after)}`);
console.log(`tab B, whose load began after x1 was stored, holds x1: ${seenByB}; a later load holds x1: ${seenByC}`);
if (!seenByB) {
  console.error("A1 COUNTEREXAMPLE: a load that ran alongside another tab's compaction misses a change stored before it began");
  process.exit(1);
}
console.log("A1 holds on this interleaving");
// Tab A's delayed save still waits.
process.exit();
