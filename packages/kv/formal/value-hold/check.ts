/**
 * Exhaustive check: the host frees no large value a tab can still read, and
 * leaves none stored once nothing refers to it.
 *
 * Run: pnpm --filter @opfs-lsm/kv exec tsx formal/value-hold/check.ts
 *
 * One tab opens, syncs and holds a view while appends land, a host flushes,
 * compacts, destroys and once repairs to an older manifest, and passes free
 * values, every await a step (model.ts). Properties:
 * - ValueHold, in every state: the value the tab reads, and the value an
 *   open view reads, is stored;
 * - NoLeak, in every state where the tab is at rest on the recorded state:
 *   two more passes leave no value that nothing refers to.
 *
 * Broken variants must each fail: an open that reads its first tail before
 * it asks for the boot pin, a delete that does not read the recorded state
 * again, layers that keep their pin when their generation is recorded past
 * other seqs, and layers let go before their replacement's pin is granted
 * under a pass that reads only the pins that are held. That last pair is
 * two guards for one fact: with either alone, every state still holds, which
 * the check also shows.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { copy, enabled, encode, initial, leak, step, violation, type Action, type Bounds, type State, type Variant } from "./model.js";

const BOUNDS: Bounds = {
  appends: Number(process.env.FORMAL_VALUE_APPENDS ?? 3),
  installs: Number(process.env.FORMAL_VALUE_INSTALLS ?? 2),
  repairs: 1,
  syncs: Number(process.env.FORMAL_VALUE_SYNCS ?? 1),
  views: 1,
  passes: Number(process.env.FORMAL_VALUE_PASSES ?? 3),
};

let states = 0;

/** Breadth first over every interleaving. The shortest path to a violation, or undefined. */
function explore(v: Variant): string | undefined {
  type Node = { state: State | undefined; readonly prev: number; readonly action: Action | undefined };
  const nodes: Node[] = [{ state: initial(BOUNDS), prev: -1, action: undefined }];
  const seen = new Set<string>([encode(nodes[0]!.state!)]);
  for (let i = 0; i < nodes.length; i++) {
    const state = nodes[i]!.state!;
    nodes[i]!.state = undefined;
    const found = violation(state) ?? leak(state, v);
    if (found) {
      const trail: Action[] = [];
      for (let j = i; j > 0; j = nodes[j]!.prev) trail.push(nodes[j]!.action!);
      const replayed = initial(BOUNDS);
      const steps = trail.reverse().map((a, n) => `  ${n + 1}. ${step(replayed, a, v)}`);
      return [found, "shortest path:", ...steps].join("\n");
    }
    for (const action of enabled(state)) {
      const next = copy(state);
      step(next, action, v);
      const key = encode(next);
      if (seen.has(key)) continue;
      seen.add(key);
      nodes.push({ state: next, prev: i, action });
    }
  }
  states = seen.size;
  return undefined;
}

/** The product still makes the decisions the model encodes. */
function sourceSync(): string[] {
  const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src");
  const read = (f: string) => fs.readFileSync(path.join(src, f), "utf8");
  const out: string[] = [];
  const need = (file: string, re: RegExp, what: string) => {
    if (!re.test(read(file))) out.push(`${file}: ${what}`);
  };
  need(
    "locks.ts",
    /const granted = new Promise<void>\(\(resolve, reject\) => \{\s*withLock\(pinLock\(name, state\), \(\) => \(resolve\(\), released\), "shared"\)\.catch\(reject\);/,
    "a pin is a shared lock, held from its grant until it is let go",
  );
  need("locks.ts", /const \{ held = \[\], pending = \[\] \} = await locks\.query\(\);[\s\S]*?return \[\.\.\.held, \.\.\.pending\]\.flatMap\(/, "the host reads the pins that are held and the ones asked for");
  need(
    "db.ts",
    /const pin = holdPin\(name, "boot"\);\s*pin\.granted\.catch\(\(\) => undefined\);\s*try \{\s*const wal = await TabWal\.open\(/,
    "the open asks for the boot pin before it opens the WAL database",
  );
  need("db.ts", /await pin\.granted;\s*const db = new DbImpl\([\s\S]*?pin\.unpin,\s*\);\s*heldDb = db;\s*await db\.boot\(recovering, head\);/, "the open holds the boot pin before it reads its first tail, and its first layers carry it");
  need(
    "db.ts",
    /const pin = holdPin\(this\.name, `\$\{generation\}\.\$\{ingestedThrough\}`\);[\s\S]*?await Promise\.allSettled\(\[\s*manifest,\s*pin\.granted,[\s\S]*?this\.loaded = \{\s*generation,\s*through: ingestedThrough,\s*unpin: pin\.unpin,/,
    "a load pins the state its tail names, and holds the pin before its layers can be installed",
  );
  need("db.ts", /if \(--layers\.refs > 0\) return;\s*this\.dropRuns\(layers\.runs\);\s*layers\.unpin\(\);/, "layers let go of their pin with their last holder");
  need(
    "db.ts",
    /if \(this\.installed\.generation === tail\.generation\) \{\s*this\.advance\(tail\.ingestedThrough\);\s*if \(this\.installed\.through !== this\.mem\.ingestedThrough\) this\.repin\(\);/,
    "catchUp pins the state again when the memtable moved under the installed layers",
  );
  need(
    "db.ts",
    /const pin = holdPin\(this\.name, `\$\{old\.generation\}\.\$\{through\}`\);\s*for \(const run of old\.runs\) run\.layers \+= 1;\s*this\.installed = \{ \.\.\.old, through, unpin: pin\.unpin, refs: 1 \};\s*void pin\.granted\.then\(\s*\(\) => this\.release\(old\),/,
    "repin installs a copy of the layers under a pin of the state read now, and lets the old ones go once it is granted",
  );
  need(
    "db.ts",
    /const layers = this\.installed;\s*this\.retain\(layers\);\s*const snap = new ViewSnapshotImpl\(\s*this\.mem\.appliedThrough,\s*this\.mem\.pin\(\),/,
    "a view retains the installed layers, with their pin, and the rows of its turn",
  );
  need("host/values.ts", /for \(const key of keys\) if \(key\[0\] <= ingestedThrough && !listed\.has\(valueId\(key\)\)\) unreferenced\.set\(valueId\(key\), key\);/, "a value is referenced past ingestedThrough or by the recorded manifest");
  need("host/values.ts", /const since = doomed\.get\(id\) \?\? now;\s*doomed\.set\(id, since\);\s*if \(now - since >= grace\) due\.push\(key\);/, "a value is deleted only once it was unreferenced for the grace period");
  need(
    "host/values.ts",
    /if \(!pins\?\.every\(\(pin\) => pin === `\$\{generation\}\.\$\{ingestedThrough\}`\) \|\| !alone \|\| !\(await deleteValues\(wal, generation, ingestedThrough, due\)\)\) \{/,
    "a pass deletes only when every pin names the recorded state",
  );
  need(
    "idb/wal.ts",
    /const same = recorded === generation && through === ingestedThrough;\s*if \(same\) for \(const key of keys\) tx\.objectStore\(WAL_STORE\)\.delete\(/,
    "the delete reads the recorded state again in its own transaction",
  );
  need("idb/wal.ts", /records\.delete\(IDBKeyRange\.upperBound\(now\.head\)\);/, "a destroy drops the records and leaves the large values to the passes");
  const host = read("host/engine-host.ts");
  if ((host.match(/await freeValues\(fs, wal\);/g)?.length ?? 0) !== 2) out.push("host/engine-host.ts: a pass runs at other sites than the end of reclaim and of sweepIdle");
  need("host/engine-host.ts", /await sweep\(fs, generation, \(await wal\.meta\(\)\)\.destroyedTop\);\s*await freeValues\(fs, wal\);\s*\}\);/, "reclaim ends in a pass, under unlessHeld");
  need("host/engine-host.ts", /await sweep\(fs, generation, meta\.destroyedTop\);\s*await freeValues\(fs, wal\);\s*\}\);/, "sweepIdle ends in a pass, under unlessHeld");
  return out;
}

const drift = sourceSync();
if (drift.length > 0) {
  console.error("FAIL source sync: the model no longer matches the product");
  for (const d of drift) console.error(`  ${d}`);
  process.exit(1);
}

console.log(`bound: ${BOUNDS.appends} appends, ${BOUNDS.installs} installs (flush, compaction or destroy), ${BOUNDS.repairs} repair, the open and ${BOUNDS.syncs} more sync(s), ${BOUNDS.views} view, ${BOUNDS.passes} passes`);
const broken: [string, Variant][] = [
  ["the open reads its first tail before it asks for the boot pin", { bootAfterTail: true }],
  ["the delete does not read the recorded state again", { noRecheck: true }],
  ["layers keep their pin when their generation is recorded past other seqs", { advanceInPlace: true }],
  ["layers are let go before their replacement's pin is granted, and a pass reads only the pins that are held", { releaseBeforeGrant: true, ignorePending: true }],
];
for (const [name, v] of broken) {
  if (!explore(v)) {
    console.error(`FAIL model too weak: the broken variant "${name}" passes`);
    process.exit(1);
  }
  console.log(`  broken variant caught: ${name}`);
}
// Two guards for one fact: a tab always has a pin the host can see. Either alone keeps it.
for (const [name, v] of [
  ["layers let go before their replacement's pin is granted, under a pass that reads the pins asked for too", { releaseBeforeGrant: true }],
  ["a pass that reads only the pins that are held, with layers let go once their replacement's pin is granted", { ignorePending: true }],
] as [string, Variant][]) {
  const found = explore(v);
  if (found) {
    console.error(`FAIL ValueHold: one guard alone no longer holds: ${name}`);
    console.error(found);
    process.exit(1);
  }
  console.log(`  one guard alone holds: ${name}`);
}

const found = explore({});
if (found) {
  console.error("FAIL ValueHold");
  console.error(found);
  console.error("\nHarm: a read fails on a large value the host freed, or a value nothing refers to is never freed.");
  process.exit(1);
}
console.log(`PASS ValueHold — ${states} states: ValueHold, NoLeak`);
