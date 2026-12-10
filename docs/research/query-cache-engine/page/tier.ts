/**
 * The page of the local-tier harness (`tier.ts`, one level up). The hash says what runs, and each configuration has an
 * origin of its own, so no variant pays for another's localStorage:
 *   #<id>          a page load: 20 `QueryObserver`s mount after the 300 KB app chunk; `restore` before the mount.
 *   #seed/<id>     writes the configuration's store.
 *   #write/<id>    times the writes of the variant on its seeded store.
 *   #race, #quota  the two-tab checks and the localStorage limit (own origin).
 */
import { QueryClient, QueryObserver } from "@tanstack/query-core";
import { preload, queryStore, restore } from "../../../../packages/tanstack-query/dist/preload.js";
import { open } from "../../../../packages/tanstack-query/dist/store.js";
import { anything, keyOf, textOf } from "./data.ts";
import { CONFIGS, WORKLOADS, WRITE_VARIANTS, writeConfig, type Config } from "./tier-config.ts";
import { NAME, buildSet, now, restoreHits, scopeId, seed, sleep, startRead } from "./tier-lib.ts";
import {
  fillQuota,
  pingListen,
  pingResult,
  pingWrite,
  raceClear,
  raceSeed,
  raceState,
  raceWriter,
  writeIdb,
  writeIdbBundle,
  writeLsBundle,
  writeLsKeys,
  type Env,
  type Split,
  type WriteItem,
} from "./tier-writes.ts";

declare global {
  interface Window {
    result: Promise<unknown>;
    __resolve(value: unknown): void;
    race: { seed: typeof raceSeed; writer: typeof raceWriter; clear: typeof raceClear; state: typeof raceState; listen: typeof pingListen; ping: typeof pingWrite; pings: typeof pingResult };
  }
}

const frame = () =>
  new Promise<number>((resolve) => {
    const timer = setTimeout(() => resolve(-1), 2000);
    requestAnimationFrame(() => {
      clearTimeout(timer);
      resolve(performance.now());
    });
  });

const hash = location.hash.slice(1);
const [mode, rest] = hash.includes("/") ? (hash.split("/") as [string, string]) : hash === "race" || hash === "quota" ? [hash, ""] : ["measure", hash];
const t: Record<string, number> = { entry: performance.now() };
const d: Record<string, number> = {};
const store = queryStore({ name: NAME });
const done = (extra: object) => window.__resolve({ which: hash, loadMark: sessionStorage.getItem("qc.mark"), t, d, bad: [], ...extra });

const configOf = (id: string): Config => {
  const config = CONFIGS.find((c) => c.id === id) ?? WRITE_VARIANTS.map(writeConfig).find((c) => c.id === id);
  if (!config) throw new Error(`no configuration ${id}`);
  return config;
};

try {
  if (mode === "seed") done({ seeded: await seed(configOf(rest)) });
  else if (mode === "write") await writes(configOf(rest));
  else if (mode === "race") {
    window.race = { seed: raceSeed, writer: raceWriter, clear: raceClear, state: raceState, listen: pingListen, ping: pingWrite, pings: pingResult };
    done({});
  } else if (mode === "quota") done({ quota: fillQuota() });
  else await measure(configOf(rest));
} catch (error) {
  // A page that throws would never answer: say why.
  done({ error: String((error as Error)?.stack ?? error) });
}

/** The first `localStorage` access of the page, on a key that does not exist. Chrome loads the origin's whole map for it. */
function firstAccess() {
  const t0 = performance.now();
  try {
    localStorage.getItem("qc-probe");
  } catch {}
  d.firstAccess = performance.now() - t0;
}

async function measure(config: Config) {
  const spec = WORKLOADS[config.workload];
  firstAccess();
  const { variant } = config;
  const marks = { t, d };
  let started: ReturnType<typeof startRead> | undefined;
  let app: Promise<{ ready(): number }>;
  if (variant === "idb-pkg") preload(store);
  if (variant === "ls-bundle-late") {
    // The import first: its fetch runs while the bundle is read and parsed.
    app = import("virtual:app");
    started = startRead(variant, marks);
  } else {
    if (variant !== "idb-pkg") started = startRead(variant, marks);
    app = import("virtual:app");
  }
  t.started = now();
  (await app).ready();
  t.app = now();

  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
  if (variant === "idb-pkg") await restore(client, store, { timeoutMs: 50, schemaFor: () => anything });
  else d.timedOut = Number(await restoreHits(client, started!, 50, t));
  t.restored = now();

  const network = async ({ queryKey }: { queryKey: readonly unknown[] }) => {
    await sleep(400);
    const i = Number(queryKey[1]);
    return JSON.parse(textOf(i, spec.sizes[i]!));
  };
  t.mount = now();
  const observers = spec.sizes.map((_, i) => new QueryObserver(client, { queryKey: keyOf(i), queryFn: network }));
  const withData = () => observers.filter((o) => o.getCurrentResult().data !== undefined).length;
  const atMount = withData();
  let seen!: () => void;
  const allData = new Promise<void>((resolve) => (seen = resolve));
  const check = () => {
    if (withData() < observers.length) return;
    t.allData ??= now();
    seen();
  };
  const unsubscribe = observers.map((o) => o.subscribe(check));
  check();
  t.firstFrame = await frame();
  const atFirstFrame = withData();
  if (atFirstFrame === observers.length) t.dataFrame = t.firstFrame;
  else {
    await allData;
    t.dataFrame = await frame();
  }
  const bad = observers.flatMap((o, i) => (JSON.stringify(o.getCurrentResult().data) === textOf(i, spec.sizes[i]!) ? [] : [i]));
  unsubscribe.forEach((off) => off());
  done({ atMount, atFirstFrame, bad, fromStore: t.allData! - t.mount < 400 });
}

/** Per variant on its full store: an update of a stored result, a new result that overflows the cap, 20 at once. */
async function writes(config: Config) {
  const spec = WORKLOADS[config.workload];
  const scope = await scopeId();
  const conn = await open(NAME);
  const env: Env = { conn, scope, cap: spec.cap };
  const { variant } = config;
  const base = buildSet(config.workload).filter((item) => item.page);
  const fresh = (item: { i: number; text: string }, round: number): WriteItem["data"] => JSON.parse(textOf(item.i + 10_000 * (round + 1), item.text.length));
  const samples: Record<string, number[]> = {};
  const splits: Record<string, Record<string, number[]>> = {};
  const push = (name: string, value: number, split?: Split) => {
    (samples[name] ??= []).push(value);
    for (const [step, ms] of Object.entries(split ?? {})) ((splits[name] ??= {})[step] ??= []).push(ms);
  };

  const run = async (items: WriteItem[], split: Split): Promise<number> => {
    if (variant === "ls-bundle") return writeLsBundle(env, items, split);
    if (variant === "ls-keys") return writeLsKeys(env, items, false, split);
    if (variant === "idb") return writeIdb(env, items);
    return writeIdbBundle(env, items, variant === "idb-bundle-obj", split);
  };
  const timed = async (name: string, items: WriteItem[]) => {
    const split: Split = {};
    const t0 = now();
    const moved = await run(items, split);
    const ms = now() - t0;
    push(name, ms, split);
    // The writes that moved results into IndexedDB, by themselves.
    if (moved > 0) push(`${name}-moved`, ms);
    return moved;
  };

  const rounds = 40;
  // Warm the paths: a first write compiles and caches.
  await run([{ slot: base[0]!.slot, at: Date.now(), data: fresh(base[0]!, -1) }], {});
  for (let round = 0; round < rounds; round++) {
    const item = base[round % base.length]!;
    await timed("update", [{ slot: item.slot, at: Date.now(), data: fresh(item, round) }]);
  }
  // New 8 KB results, each under an id no earlier tab used: with the bundle at its cap each one moves the oldest results into IndexedDB.
  const moved: number[] = [];
  const unique = 100_000 + (Date.now() % 100_000) * 100;
  for (let round = 0; round < rounds; round++) {
    const id = unique + round;
    moved.push(await timed("insert", [{ slot: JSON.stringify(["new", id]), at: Date.now(), data: JSON.parse(textOf(id, 8192)) }]));
  }
  // All 20 of the page, one write each in a row, and in one write.
  for (let round = 0; round < 10; round++) {
    const t0 = now();
    for (const item of base) await run([{ slot: item.slot, at: Date.now(), data: fresh(item, 100 + round) }], {});
    push("twenty-in-a-row", now() - t0);
  }
  if (variant === "ls-bundle" || variant === "idb-bundle" || variant === "idb-bundle-obj") {
    for (let round = 0; round < 10; round++) await timed("twenty-in-one", base.map((item) => ({ slot: item.slot, at: Date.now(), data: fresh(item, 200 + round) })));
  }
  if (variant === "ls-keys") {
    for (let round = 0; round < rounds; round++) {
      const item = base[round % base.length]!;
      const split: Split = {};
      const t0 = now();
      await writeLsKeys(env, [{ slot: item.slot, at: Date.now(), data: fresh(item, 300 + round) }], true, split);
      push("update+index", now() - t0, split);
    }
    for (let round = 0; round < rounds; round++) {
      const id = unique + 50 + round;
      const split: Split = {};
      const t0 = now();
      const count = await writeLsKeys(env, [{ slot: JSON.stringify(["new", id]), at: Date.now(), data: JSON.parse(textOf(id, 8192)) }], true, split);
      const ms = now() - t0;
      push("insert+index", ms, split);
      if (count > 0) push("insert+index-moved", ms);
    }
  }
  const bytes = variant.startsWith("ls-") ? localStorage.length : 0;
  done({ samples, splits, movedPerInsert: moved.reduce((a, b) => a + b, 0) / moved.length, localKeys: bytes });
}
