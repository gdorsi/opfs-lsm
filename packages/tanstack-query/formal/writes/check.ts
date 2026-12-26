/**
 * Writes: tabs that share one IndexedDB database keep each stored result consistent, never let a request of
 * before a `clear()` write after it, and never let a discard delete a result written after it was read.
 *
 * Run: pnpm --filter @opfs-lsm/tanstack-query formal
 *
 * Two or three tabs with the slots they share, each with a few requests and a server whose answer changes, one
 * `clear()` with its BroadcastChannel message delivered at any time, and stored results that may start as nothing, a
 * good answer, or one the schema rejects (model.ts).
 * Properties, in every state:
 * - Pair (src/writes.ts, `apply`): a slot holds a text and a `storedAt`, or neither, and the text is the answer of
 *   the request that set `storedAt`: no older answer under a newer timestamp;
 * - NoStaleWrite (writes.ts, `apply` and `wipe`: "no write of a tab that read the old epoch lands after it"): a write
 *   of a request that started before a wipe never lands after it;
 * - Discard (writes.ts, `Change.only`: "a delete lands only while the stored text is that one"): a discard deletes
 *   only the text it was made for.
 *
 * Broken variants must each fail: an unchanged write that never reads the stored text, a discard of whatever the slot
 * holds, a write that skips the epoch, a write that skips the generation, and a scope that ends without dropping its
 * waiting writes.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { copy, describe, enabled, initials, reached, regressed, step, violation, type Action, type Bounds, type State, type Variant } from "./model.js";

/** The package as it is: none of the broken variants. */
const PRODUCT: Variant = {};

type Scenario = { name: string; bounds: Bounds };

/** What a scenario explores, over the stored results every slot may start with. */
const bounds = (tabs: number, slots: number, requests: number[], bumps: number, wipes: number): Bounds => ({ tabs, slots, requests, bumps, wipes });
const SCENARIOS: Scenario[] = [
  { name: "two tabs race", bounds: bounds(2, 1, [2, 1], 2, 0) },
  { name: "a clear and its message", bounds: bounds(2, 1, [1, 1], 1, 1) },
  { name: "a clear, then requests of the same tab", bounds: bounds(2, 1, [2, 0], 1, 1) },
  { name: "two slots", bounds: bounds(2, 2, [1, 1], 1, 0) },
];
/** Three tabs, a second change of the server's answer under a clear: minutes of CPU, so a choice. */
const THOROUGH: Scenario[] = [
  { name: "three tabs", bounds: bounds(3, 1, [1, 1, 1], 1, 0) },
  { name: "a clear and its message, the server answering twice", bounds: bounds(2, 1, [1, 1], 2, 1) },
  { name: "two slots and a clear", bounds: bounds(2, 2, [1, 1], 1, 1) },
];

let states = 0;

/** Breadth first over every interleaving. The shortest path to a violation, or undefined. */
function explore(v: Variant, b: Bounds, monotone = false): string | undefined {
  type Node = { key: string | undefined; readonly prev: number; readonly action: Action | undefined; readonly root: number };
  const roots = initials(b);
  const nodes: Node[] = [];
  const seen = new Set<string>();
  roots.forEach((s, root) => {
    const key = JSON.stringify(s);
    if (seen.has(key)) return;
    seen.add(key);
    nodes.push({ key, prev: -1, action: undefined, root });
  });
  const trail = (i: number) => {
    const actions: Action[] = [];
    let j = i;
    for (; nodes[j]!.prev >= 0; j = nodes[j]!.prev) actions.push(nodes[j]!.action!);
    const replayed = copy(roots[nodes[j]!.root]!);
    return [`  initially: ${describe(replayed)}`, ...actions.reverse().map((a, n) => `  ${n + 1}. ${step(replayed, a, b, v)}`)];
  };
  for (let i = 0; i < nodes.length; i++) {
    const state: State = JSON.parse(nodes[i]!.key!);
    nodes[i]!.key = undefined;
    const found = violation(state);
    if (found) return [found, "shortest path:", ...trail(i)].join("\n");
    for (const action of enabled(state, b)) {
      const next = copy(state);
      const what = step(next, action, b, v);
      const back = monotone ? regressed(state, next) : undefined;
      if (back) return [back, "shortest path:", ...trail(i), `  then ${what}`].join("\n");
      const key = JSON.stringify(next);
      if (seen.has(key)) continue;
      seen.add(key);
      nodes.push({ key, prev: i, action, root: nodes[i]!.root });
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
  need("writes.ts", /if \(current\.result !== epoch\) return;/, "apply changes nothing unless the stored epoch is the one the tab read");
  need("writes.ts", /const epoch = await conn\.epoch;\s*if \(!epoch\) return;\s*const tx = rw\(conn, \["r", "t", "meta"\]\);/, "apply takes conn.epoch, then runs one readwrite transaction over r, t and meta");
  need(
    "writes.ts",
    /const keep = \(same: boolean\) => \{\s*if \(!same\) results\.put\(change\.text, key\);\s*times\.put\(change\.at, key\);\s*\};\s*if \(change\.text !== change\.before\) keep\(false\);\s*[^\n]*\n\s*else readThen\(key, \(value\) => keep\(value === change\.text\)\);/,
    "an unchanged result puts only storedAt while the stored text is still its text, else the text too",
  );
  need("writes.ts", /readThen\(key, \(value\) => value === change\.only && remove\(\)\)/, "a delete with `only` lands while the stored text is that one");
  need("writes.ts", /tx\.objectStore\("meta"\)\.put\(next, "epoch"\);\s*await clearAll\(tx\);/, "wipe sets a new epoch and clears r and t in one transaction");
  need("writes.ts", /const clearAll = \(tx: IDBTransaction\) => \{\s*tx\.objectStore\("r"\)\.clear\(\);\s*tx\.objectStore\("t"\)\.clear\(\);/, "clearAll clears r and t in the transaction");
  need("writes.ts", /conn\.epoch = Promise\.resolve\(next\);/, "the tab that wipes holds the new epoch");
  need("index.ts", /\{ kind: "put", scope, slot, at, text, before: outcome\.before \}/, "a put carries the text `before` read, so apply finds it unchanged when the two match");
  need("index.ts", /waiting\.set\(`\$\{job\.scope\}\\0\$\{job\.slot\}`, job\);/, "schedule keeps one waiting job per slot, the latest");
  need("index.ts", /flush = written\.then\(idle\)/, "a job starts after the one that runs has ended and the tab is idle");
  need("index.ts", /flush = undefined;\s*const changes = \[\.\.\.waiting\.values\(\)\]\.flatMap\(\(job\) => changeOf\(job\) \?\? \[\]\);\s*waiting\.clear\(\);/, "the jobs that start leave `waiting` in the same step");
  need("index.ts", /if \(scope\.generation !== generation\) return Promise\.resolve\(\);\s*return schedule\(/, "change drops a request of an ended scope");
  need("index.ts", /if \(scope\.generation !== generation\) return;\s*void safely\(\(conn\) => discardStored\(conn, scope\.id, slot, only\)\);/, "discard checks the generation, then deletes only the rejected text");
  need("index.ts", /active = undefined;\s*generation\+\+;\s*waiting\.clear\(\);/, "end ends the scope, bumps the generation and drops the waiting jobs");
  need("index.ts", /channel\.onmessage = \(\) => \{\s*end\(\);[\s\S]*?conn\.epoch = readEpoch\(conn\.db\)/, "a clear message ends the scope and rereads the epoch");
  need("index.ts", /async clear\(\) \{\s*end\(\);[\s\S]*?await safely\(wipe\);\s*channel\?\.postMessage\("clear"\);/, "clear ends the scope, wipes, then posts the message");
  need("index.ts", /if \(request < \(lastAnswered\.get\(query\) \?\? 0\)\) return false;/, "an answer older than the last that arrived is not stored");
  need("index.ts", /const before = takeKnown\(scope, slot\);\s*if \(isLatest\(query, request\)\) void change\(scope, slot, \{ kind: "put", data, before \}\);/, "a delivered answer takes `known` as `before`");
  need("index.ts", /if \(!stored \|\| query\.promise !== fetching\) return request;\s*request\.catch\(\(\) => \{\}\);\s*known\.set\(knownKey\(name, scope\.id, slot\), stored\.text\);/, "a stored result is known when it won the race against the answer, also when that has arrived since");
  need("index.ts", /if \(!found\.decoded\) \{\s*takeKnown\(scope, slot\);\s*discard\(scope, slot, found\.hit\.text\);/, "a stored result the schema rejects clears `known` and is discarded");
  return out;
}

const drift = sourceSync();
if (drift.length > 0) {
  console.error("FAIL source sync: the model no longer matches the product");
  for (const d of drift) console.error(`  ${d}`);
  process.exit(1);
}

const t0 = performance.now();
const indent = (found: string) => found.split("\n").map((l) => `    ${l}`).join("\n");
const scenarios = process.env.FORMAL_TQ_THOROUGH ? [...SCENARIOS, ...THOROUGH] : SCENARIOS;
const describeBounds = (b: Bounds) =>
  `${b.tabs} tabs, ${b.slots} slot${b.slots > 1 ? "s" : ""}, ${b.requests.join("+")} requests, ${b.bumps} changes of the server's answer, ${b.wipes} clear`;

/** A broken variant, the scenario that must catch it, and the property it breaks. */
const broken: [string, Variant, Scenario, string][] = [
  ["an unchanged write never reads the stored text", { blindTimestamp: true }, SCENARIOS[0]!, "Pair"],
  ["a discard deletes whatever the slot holds", { discardAny: true }, SCENARIOS[0]!, "Discard"],
  ["a write skips the epoch", { noEpoch: true }, SCENARIOS[1]!, "NoStaleWrite"],
  ["a write skips the generation", { noGeneration: true }, SCENARIOS[1]!, "NoStaleWrite"],
  ["a scope ends and its waiting writes stay", { keepWaiting: true }, SCENARIOS[1]!, "NoStaleWrite"],
];
let caught = 0;
for (const [name, v, scenario, property] of broken) {
  const found = explore({ ...PRODUCT, ...v }, scenario.bounds);
  if (!found?.startsWith(property)) {
    console.error(`FAIL model too weak: the broken variant "${name}" ${found ? `fails ${found.split(":")[0]}, not ${property}` : "passes"}`);
    continue;
  }
  caught++;
  console.log(`  broken variant caught: ${name} (${property})`);
  if (process.env.FORMAL_TQ_SHOW) console.log(indent(found));
}
if (caught !== broken.length) process.exit(1);

reached.clear();
let total = 0;
let failed = 0;
for (const { name, bounds: b } of scenarios) {
  const found = explore(PRODUCT, b);
  if (found) {
    failed++;
    console.error(`FAIL Writes (${name}: ${describeBounds(b)})`);
    console.error(found);
    continue;
  }
  total += states;
  console.log(`  ${name}: ${describeBounds(b)}: ${states} states`);
}
if (failed) process.exit(1);
const BRANCHES = [
  "a stored result fails the schema",
  "a stored result is known after its request answered",
  "a discard finds another value and keeps it",
  "an answer is older than the last one that arrived",
  "a waiting write is replaced by a later one",
  "a write is dropped by the generation",
  "a waiting write is dropped when its scope ends",
  "a write is dropped by the epoch",
  "an unchanged write finds the stored text replaced or deleted",
];
const missed = BRANCHES.filter((b) => !reached.has(b));
if (missed.length > 0) {
  console.error(`FAIL model too weak: the exploration never reached: ${missed.join("; ")}`);
  process.exit(1);
}
console.log(`PASS Writes — ${total} states in ${Math.round(performance.now() - t0)} ms: Pair, NoStaleWrite, Discard`);

// Not a property of the package: a newer answer stored by one tab can be replaced by an older one that arrives later.
const regress = explore(PRODUCT, SCENARIOS[0]!.bounds, true);
if (regress) console.log(`\nknown, not checked:\n${indent(regress)}`);
