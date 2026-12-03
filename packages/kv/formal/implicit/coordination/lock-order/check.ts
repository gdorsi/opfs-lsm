/**
 * The Web Lock order (src/locks.ts: "Lock order everywhere: open,
 * compaction, ingest") is acyclic across every acquirer: tabs, the host, and
 * a tab waiting on the host while it holds a lock.
 *
 * Run: pnpm --filter @opfs-lsm/kv exec tsx formal/implicit/coordination/lock-order/check.ts
 *
 * Two parts:
 * - NeverWaits (static, every request site in src/): each exclusive request
 *   on the reclaim lock or a run lock passes `ifAvailable`, and so does
 *   each request on the full lock but the one a handle with a handler makes
 *   and does not await. A request that never waits cannot close a wait
 *   cycle, and a shared waiter on such a lock waits only for a holder that
 *   requests nothing (next part).
 * - WaitOrder (dynamic, property): real handles on a fake OPFS (BrowserFs,
 *   with its run locks) and fake-indexeddb, with the host called in-process
 *   and the read worker run in-process, so a tab's wait on either shares its
 *   async context. `navigator.locks`
 *   is wrapped to record, for every request that waits, the locks its
 *   context holds. The workloads open two handles, write, flush, compact,
 *   view across a flush, subscribe `onStorageFull`, delete every key,
 *   `destroyDb` with handles open, lose a run file so a load retries under
 *   the reclaim lock and asks the host to repair, and open over a lost WAL
 *   database so the open asks for a repair. The graph of held-to-waited lock
 *   kinds must be acyclic, no context may wait while holding an exclusive
 *   reclaim or run lock, and every request site of src/ must have run.
 * A run lock is held past its callback (the read worker's open, and the
 * host's `BrowserFs.open`, return a promise the file's close resolves), so
 * its holder's later waits are not seen by the wrapper; NeverWaits covers
 * it: no exclusive run request waits.
 *
 * Found order: open < compact < reclaim < ingest < run, and a pin, which is
 * a leaf: a tab asks for it under open or reclaim, holds nothing in it, and
 * no one asks for it exclusively. The watch and reserve locks take no edge:
 * a host probes them with `ifAvailable` and holds them from a request it
 * does not await. The documented order names open, compaction and ingest
 * only. A tab retrying a load holds the reclaim lock shared and waits on
 * the host repair's ingest section (reclaim -> ingest), while the host
 * requests reclaim inside ingest. That is no cycle only because the host's
 * reclaim request never waits (`ifAvailable`), which NeverWaits checks.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bytes, deleteWal, installReadWorker } from "../support/env.js";
import { fakeOpfs, type FakeDir } from "../../../../tests/fake-opfs.js";
import { destroyDb, type Db } from "../../../../src/index.js";
import { dbInternals } from "../../../../src/db.js";
import { turns } from "../support/env.js";
import { createLocalIngestClient, EngineHost } from "../../../../src/host/engine-host.js";
import { findBrowserFs } from "../../../../src/opfs/browser-fs.js";
import { openDbWith } from "../../../../src/harness.js";
import { ingest } from "../../../../src/testing.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, "../../../../src");

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sources(path.join(dir, e.name)) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : []));
}

/** Each `request(` call in src/, with the text of its lock name and options. */
const sites: { file: string; line: number; text: string }[] = [];
for (const file of sources(src)) {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  lines.forEach((l, i) => {
    if (/\.request\(/.test(l) && !/^\s*(\*|\/\/)/.test(l)) sites.push({ file: path.relative(src, file), line: i + 1, text: lines.slice(i, i + 3).join(" ") });
  });
}
let problems = 0;
const fail = (msg: string) => (problems++, console.error(msg));
for (const s of sites) {
  const at = `${s.file}:${s.line}`;
  const exclusive = !/mode: "shared"/.test(s.text);
  const ifAvailable = /ifAvailable: true/.test(s.text);
  if (/reclaimLock|runLock\(/.test(s.text) && exclusive && !ifAvailable) fail(`NeverWaits: ${at} requests the reclaim or a run lock exclusively and waits`);
  if (/fullLock/.test(s.text) && !ifAvailable && !/signal: abort\.signal/.test(s.text)) fail(`NeverWaits: ${at} waits for the full lock`);
}
const knownSites = new Set(["locks.ts:4", "locks.ts:41", "locks.ts:117", "locks.ts:127", "locks.ts:129", "host/storage-full.ts:43", "host/storage-full.ts:78", "opfs/browser-fs.ts:152", "opfs/browser-fs.ts:170", "opfs/read-worker.ts:113"]);
for (const s of sites) if (!knownSites.has(`${s.file}:${s.line}`)) fail(`source sync: a lock request at ${s.file}:${s.line} this check does not know`);
const storageFull = fs.readFileSync(path.join(src, "host/storage-full.ts"), "utf8");
if (!/const askLock = \(\) => \{[\s\S]*?navigator\.locks\s*\.request\(fullLock\(name\), \{ signal: abort\.signal \}[\s\S]*?\.catch\(\(\) => undefined\);\s*\};/.test(storageFull)) {
  fail("source sync: the full lock's waiting request is no longer one `askLock` makes and leaves unawaited");
}
// The watch and reserve locks: `shareLock` probes with `ifAvailable` and, inside the probe, asks for the lock shared
// and does not await it. That shared request waits only for another context's probe, which requests nothing.
const locksTs = fs.readFileSync(path.join(src, "locks.ts"), "utf8");
if (!/\.request\(name, \{ ifAvailable: true \}, \(lock\) => \{[^}]*?locks\.request\(name, \{ mode: "shared" \}, \(\) => until\)\.catch\(\(\) => undefined\);\s*return lock !== null;/.test(locksTs)) {
  fail("source sync: `shareLock` no longer probes with ifAvailable and leaves its shared request unawaited");
}
// `heldElsewhere` only probes a reserve lock with `ifAvailable`, so it never waits.
if (!/export function heldElsewhere[\s\S]*?locks\.request\(name, \{ ifAvailable: true \}, \(lock\) => lock === null\)/.test(locksTs)) {
  fail("source sync: `heldElsewhere` no longer only probes with ifAvailable");
}
if (problems) process.exit(1);
console.log(`NeverWaits holds at ${sites.length} request sites`);

type Kind = "open" | "compact" | "ingest" | "reclaim" | "full" | "run" | "watch" | "reserve" | "pin";
/** `live` turns false once the callback's promise settles: work it started and did not await can outlive it. */
type Held = { readonly kind: Kind; readonly mode: LockMode; readonly name: string; live: boolean };
const kindOf = (name: string): Kind => {
  if (name.startsWith("opfs-lsm-open/")) return "open";
  if (name.startsWith("opfs-lsm-compact/")) return "compact";
  if (name.startsWith("opfs-lsm-ingest/")) return "ingest";
  if (name.startsWith("opfs-lsm-reclaim/")) return "reclaim";
  if (name.startsWith("opfs-lsm-full/")) return "full";
  if (name.includes(":run:")) return "run";
  if (name.startsWith("opfs-lsm-watch/")) return "watch";
  if (name.startsWith("opfs-lsm-reserve/")) return "reserve";
  if (name.startsWith("opfs-lsm-pin/")) return "pin";
  throw new Error(`a lock of no known kind: ${name}`);
};

const held = new AsyncLocalStorage<readonly Held[]>();
const edges = new Map<string, string>();
const ran = new Set<string>();
const real = navigator.locks;
const siteOf = (stack: string): string => {
  for (const line of stack.split("\n").slice(2)) {
    const m = /\/packages\/kv\/src\/(.+?\.ts):(\d+)/.exec(line);
    if (m && m[1] !== "locks.ts") return `${m[1]}:${m[2]}`;
  }
  return "?";
};
const requestSite = (stack: string): string => {
  for (const line of stack.split("\n").slice(2)) {
    const m = /\/packages\/kv\/src\/(.+?\.ts):(\d+)/.exec(line);
    if (m) return `${m[1]}:${m[2]}`;
  }
  return "?";
};
const wrapped = {
  request(name: string, a: LockOptions | LockGrantedCallback, b?: LockGrantedCallback) {
    const [options, callback] = typeof a === "function" ? [{} as LockOptions, a] : [a, b!];
    const stack = new Error().stack ?? "";
    ran.add(requestSite(stack));
    const mine = (held.getStore() ?? []).filter((h) => h.live);
    const kind = kindOf(name);
    const mode = options.mode ?? "exclusive";
    const waits = !options.ifAvailable;
    const unawaited = /storage-full\.ts|locks\.ts:129$/.test(requestSite(stack));
    if (waits && !unawaited) {
      for (const h of mine) {
        if (h.name === name && h.mode === "shared" && mode === "shared") continue;
        if ((h.kind === "reclaim" || h.kind === "run") && h.mode === "exclusive") fail(`WaitOrder: a context holding ${h.kind} exclusively waits for ${kind} at ${siteOf(stack)}`);
        const edge = `${h.kind} -> ${kind}`;
        if (!edges.has(edge)) edges.set(edge, siteOf(stack));
      }
    }
    return real.request(name, options, (lock) => {
      if (!lock) return held.run(mine, () => callback(lock));
      const entry: Held = { kind, mode, name, live: true };
      const end = () => (entry.live = false);
      try {
        const out = held.run([...mine, entry], () => callback(lock));
        Promise.resolve(out).then(end, end);
        return out;
      } catch (err) {
        end();
        throw err;
      }
    });
  },
  query: () => real.query(),
};
Object.defineProperty(navigator, "locks", { value: wrapped, configurable: true });

let root: FakeDir = fakeOpfs();
Object.defineProperty(navigator, "storage", { value: { getDirectory: async () => root }, configurable: true });
await installReadWorker();

const host = new EngineHost((name) => findBrowserFs(name));
let n = 0;
const open = (name: string, writerId: string, reserveBytes = 0): Promise<Db> =>
  openDbWith({ name, writerId, ingest: createLocalIngestClient(host), maxWalBytes: 256, reserveBytes, rowPostMs: 0 });
const settle = <T>(p: Promise<T>) => p.then(() => undefined, () => undefined);

async function writes(db: Db, from: number, count: number): Promise<void> {
  for (let i = from; i < from + count; i++) await db.put(bytes(`k${String(i).padStart(4, "0")}`), new Uint8Array(64).fill(i & 255));
}

async function folder(name: string): Promise<FakeDir> {
  const lsm = await (root as unknown as FileSystemDirectoryHandle).getDirectoryHandle("opfs-lsm");
  return (await lsm.getDirectoryHandle(name)) as unknown as FakeDir;
}

const workloads: Record<string, () => Promise<void>> = {
  "two handles write, flush, compact, view across a flush, onStorageFull, delete every key": async () => {
    const name = `lock-order-${++n}`;
    const a = await open(name, "a");
    const b = await open(name, "b");
    const off = a.onStorageFull(async () => undefined);
    for (let round = 0; round < 6; round++) {
      await writes(a, round * 10, 10);
      await ingest(a);
    }
    await b.view(async (snap) => {
      await writes(a, 100, 10);
      await ingest(a);
      return snap.get(bytes("k0001"));
    });
    await b.sync();
    await a.batch((tx) => tx.deleteRange({}));
    await ingest(a);
    await writes(b, 200, 5);
    await ingest(b);
    off();
    await a.close();
    await b.close();
    await destroyDb(name);
  },
  "an offer after a refused append, to a handle with a handler and one without": async () => {
    const name = `lock-order-${++n}`;
    const a = await open(name, "a", 4096);
    const b = await open(name, "b", 4096);
    let answered = 0;
    const off = a.onStorageFull(async () => {
      answered++;
      await writes(a, 0, 3);
    });
    await writes(a, 10, 5);
    await ingest(a);
    await turns(20);
    await dbInternals(b).ingestClient.makeRoom(name);
    await turns(50);
    off();
    await dbInternals(b).ingestClient.makeRoom(name);
    await turns(50);
    if (answered === 0) throw new Error("no handler answered the offer");
    await a.close();
    await b.close();
    await destroyDb(name);
  },
  "a reserve size saved by a watch that ended, which the next watch probes": async () => {
    const name = `lock-order-${++n}`;
    const a = await open(name, "a", 4096);
    await writes(a, 0, 10);
    await ingest(a);
    await a.close();
    const b = await open(name, "b", 8192);
    await writes(b, 10, 10);
    await ingest(b);
    await turns(20);
    await b.close();
    await destroyDb(name);
  },
  "destroyDb with handles open": async () => {
    const name = `lock-order-${++n}`;
    const a = await open(name, "a");
    const b = await open(name, "b");
    await writes(a, 0, 20);
    await ingest(a);
    const pending = settle(writes(b, 50, 10));
    await destroyDb(name);
    await pending;
    await settle(a.close());
    await settle(b.close());
  },
  "a lost run file: the load retries under the reclaim lock and asks for a repair": async () => {
    const name = `lock-order-${++n}`;
    const a = await open(name, "a");
    await writes(a, 0, 20);
    await ingest(a);
    await writes(a, 20, 20);
    await ingest(a);
    const l0 = (await (await folder(name)).getDirectoryHandle("l0")) as unknown as FakeDir;
    for await (const [file] of l0.entries()) await l0.removeEntry(file);
    await settle(open(name, "c").then((c) => c.close()));
    await settle(a.close());
    await settle(destroyDb(name));
  },
  "an open over a lost WAL database asks for a repair": async () => {
    const name = `lock-order-${++n}`;
    const a = await open(name, "a");
    await writes(a, 0, 20);
    await ingest(a);
    await a.close();
    await deleteWal(name);
    const again = await open(name, "a2");
    await writes(again, 30, 5);
    await again.close();
    await destroyDb(name);
  },
};

const quiet = console.error;
const RUNS = Number(process.env.FORMAL_LOCK_RUNS ?? 3);
console.error = (...args: unknown[]) => {
  if (String(args[0]).startsWith("WaitOrder")) quiet(...args);
};
const warn = console.warn;
console.warn = () => undefined;
for (let r = 0; r < RUNS; r++) {
  for (const [label, run] of Object.entries(workloads)) {
    root = fakeOpfs();
    try {
      await run();
    } catch (err) {
      console.error = quiet;
      console.error(`workload "${label}" failed: ${String(err)}`);
      process.exit(1);
    }
  }
}
console.error = quiet;
console.warn = warn;

const graph = new Map<Kind, Set<Kind>>();
for (const edge of edges.keys()) {
  const [from, to] = edge.split(" -> ") as [Kind, Kind];
  if (!graph.has(from)) graph.set(from, new Set());
  graph.get(from)!.add(to);
}
const cycle = (() => {
  const state = new Map<Kind, "open" | "done">();
  const stack: Kind[] = [];
  const visit = (k: Kind): Kind[] | undefined => {
    if (state.get(k) === "done") return undefined;
    if (state.get(k) === "open") return [...stack.slice(stack.indexOf(k)), k];
    state.set(k, "open");
    stack.push(k);
    for (const next of graph.get(k) ?? []) {
      const found = visit(next);
      if (found) return found;
    }
    stack.pop();
    state.set(k, "done");
    return undefined;
  };
  for (const k of graph.keys()) {
    const found = visit(k);
    if (found) return found;
  }
  return undefined;
})();
if (cycle) fail(`WaitOrder: a wait cycle ${cycle.join(" -> ")}; edges: ${[...edges].map(([e, at]) => `${e} at ${at}`).join("; ")}`);
const missed = [...knownSites].filter((s) => !ran.has(s));
if (missed.length) fail(`WaitOrder: request sites the workloads never ran: ${missed.join(", ")}`);
if (problems) process.exit(1);
console.log(`WaitOrder holds over ${RUNS} runs of ${Object.keys(workloads).length} workloads; every request site ran. Edges held -> waited:`);
for (const [edge, site] of [...edges].sort()) console.log(`  ${edge}   (first at ${site})`);
process.exit(0);
