/**
 * The local tier of the query cache, as four read paths and their writes, beside the shipped IndexedDB layout.
 * Nothing here ships: `docs/research/query-cache-local-tier.md` holds the verdict.
 *
 * Layouts. Every variant stores a result above `SMALL` characters of JSON per result in IndexedDB, in the shipped layout
 * (stores `r` and `t`, key `[scope, slot]`), and the page list in localStorage as the package writes it.
 *   idb             every result per record. The shipped read, composed from the package's `open` and `read`.
 *   idb-pkg         the same through the package's own `preload` and `restore`.
 *   ls-bundle       one localStorage key: `{ [slot]: [storedAt, data] }`, the oldest first.
 *   ls-keys         one localStorage key per small result: `[storedAt, data]`.
 *   idb-bundle      one IndexedDB record (store `b`, key `bundle`) holding the bundle as JSON text.
 *   idb-bundle-obj  the same record as an object, `{ len, entries }`.
 */
import { hashKey, hydrate, type DehydratedState, type QueryClient, type QueryKey } from "@tanstack/query-core";
import {
  dirKey,
  finished,
  open,
  pagesKey,
  read,
  readLocal,
  readPages,
  request,
} from "../../../../packages/tanstack-query/dist/store.js";
import { OWNER, VERSION, textOf } from "./data.ts";
import { SMALL, WORKLOADS, type Config, type Variant, type Workload } from "./tier-config.ts";

export const NAME = "qc-tier";
export const BUNDLE_KEY = `${NAME}.bundle`;
export const KLRU_KEY = `${NAME}.klru`;
export const keyedKey = (slot: string) => `${NAME}.k.${slot}`;

export type Bundle = Record<string, [number, unknown]>;
export type ObjRecord = { len: number; entries: Bundle };
export type Item = { i: number; slot: string; key: QueryKey; text: string; at: number; page: boolean };

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export const now = () => performance.now();

// ---------------------------------------------------------------- the scope, as the persister derives it
async function hash(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(bytes.subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
export const scopeId = async () => (await Promise.all([hash(VERSION), hash(JSON.stringify(OWNER))])).join(".");

// ---------------------------------------------------------------- the data
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The JSON characters of one bundle entry: `"slot":[at,data],`. */
export const entryLen = (slot: string, entry: [number, unknown]) => JSON.stringify(slot).length + 1 + JSON.stringify(entry).length + 1;
const pageKey = (i: number): QueryKey => ["result", i];

/** The results a workload's store holds, the oldest first: other small results (older), then the page's 20. */
export function buildSet(workload: Workload): Item[] {
  const spec = WORKLOADS[workload];
  const base = Date.now() - 3_600_000;
  const page: Item[] = spec.sizes.map((size, i) => {
    const key = pageKey(i);
    return { i, slot: hashKey(key), key, text: textOf(i, size), at: base + 100_000 + i, page: true };
  });
  const smallPage = page.filter((item) => item.text.length <= SMALL);
  // The bundle holds the data as objects: size an entry from the parsed result, not from its text (which JSON would escape).
  const sized = (item: Item) => entryLen(item.slot, [item.at, JSON.parse(item.text)]);
  let used = 2 + smallPage.reduce((sum, item) => sum + sized(item), 0);
  const filler: Item[] = [];
  if (spec.fill) {
    const size = prng(0xf111);
    for (let k = 0; k < 5000 && spec.cap - used > 1200; k++) {
      const id = 1000 + k;
      const text = textOf(id, Math.round(1024 * 16 ** size()));
      const key: QueryKey = ["filler", id];
      const item: Item = { i: id, slot: hashKey(key), key, text, at: base + k, page: false };
      const length = sized(item);
      if (used + length > spec.cap) continue;
      used += length;
      filler.push(item);
    }
  }
  return [...filler, ...page];
}

// ---------------------------------------------------------------- IndexedDB
const deleteDb = () =>
  new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase(NAME);
    request.onsuccess = request.onerror = request.onblocked = () => resolve();
  });

function createDb(withBundle: boolean): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(NAME, 1);
    opening.onupgradeneeded = () => {
      for (const store of ["r", "t", "meta", ...(withBundle ? ["b"] : [])]) opening.result.createObjectStore(store);
    };
    opening.onsuccess = () => resolve(opening.result);
    opening.onerror = () => reject(opening.error);
  });
}

const isBundleVariant = (variant: Variant) => variant === "idb-bundle" || variant === "idb-bundle-obj";

function bundleOf(items: Item[]): Bundle {
  const map: Bundle = {};
  for (const item of items) map[item.slot] = [item.at, JSON.parse(item.text)];
  return map;
}

export type Seeded = { results: number; inTier: number; tierChars: number; idbRows: number; pageChars: number };

/** Writes the workload's store in the variant's layout: tier, IndexedDB, and the page list. */
export async function seed(config: Config): Promise<Seeded> {
  localStorage.clear();
  await deleteDb();
  const scope = await scopeId();
  const items = buildSet(config.workload);
  const tiered = config.variant !== "idb" && config.variant !== "idb-pkg";
  const inTier = tiered ? items.filter((item) => item.text.length <= SMALL) : [];
  const rows = items.filter((item) => !inTier.includes(item));

  const db = await createDb(isBundleVariant(config.variant));
  const tx = db.transaction(["r", "t", "meta", ...(isBundleVariant(config.variant) ? ["b"] : [])], "readwrite");
  tx.objectStore("meta").put(crypto.randomUUID(), "epoch");
  for (const item of rows) {
    tx.objectStore("r").put(item.text, [scope, item.slot]);
    tx.objectStore("t").put(item.at, [scope, item.slot]);
  }
  const map = bundleOf(inTier);
  const text = JSON.stringify(map);
  if (text.length > WORKLOADS[config.workload].cap) throw new Error(`the bundle is ${text.length} characters, over its cap`);
  if (isBundleVariant(config.variant)) {
    tx.objectStore("b").put(config.variant === "idb-bundle" ? text : ({ len: text.length, entries: map } satisfies ObjRecord), "bundle");
  }
  await finished(tx);
  db.close();

  let tierChars = 0;
  if (config.variant.startsWith("ls-bundle")) {
    localStorage.setItem(BUNDLE_KEY, text);
    tierChars = text.length;
  } else if (config.variant === "ls-keys") {
    const index: Record<string, number> = {};
    for (const item of inTier) {
      const entry = JSON.stringify([item.at, JSON.parse(item.text)]);
      localStorage.setItem(keyedKey(item.slot), entry);
      index[item.slot] = entry.length;
      tierChars += entry.length;
    }
    localStorage.setItem(KLRU_KEY, JSON.stringify(index));
  } else if (isBundleVariant(config.variant)) tierChars = text.length;

  const keys = items.filter((item) => item.page).map((item) => item.key);
  localStorage.setItem(dirKey(NAME), scope);
  const pages = JSON.stringify({ scope, pages: { [location.pathname + location.search]: { at: Date.now(), keys } } });
  localStorage.setItem(pagesKey(NAME), pages);
  return { results: items.length, inTier: inTier.length, tierChars, idbRows: rows.length, pageChars: pages.length };
}

// ---------------------------------------------------------------- the read paths
export type TierHit = { storedAt: number; text?: string; data?: unknown };
export type Started = {
  scope: string;
  listed: { key: QueryKey; slot: string }[];
  hits: Promise<(TierHit | undefined)[]>;
};

type Marks = { t: Record<string, number>; d: Record<string, number> };

/** The page's results, from the page list in localStorage, and the first read. Called in the entry module. */
export function startRead(variant: Variant, { t, d }: Marks): Started {
  const scope = readLocal(dirKey(NAME));
  if (!scope) throw new Error("no page list: not seeded");
  const stored = readPages(NAME, scope).pages[location.pathname + location.search]?.keys ?? [];
  const listed = stored.map((key) => ({ key, slot: hashKey(key) }));

  /** Parses the text hits and marks the moment every result is parsed and in hand. A value that is not a promise marks it now. */
  const finish = (value: (TierHit | undefined)[] | Promise<(TierHit | undefined)[]>): Promise<(TierHit | undefined)[]> => {
    const settle = (found: (TierHit | undefined)[]) => {
      for (const hit of found) if (hit && hit.data === undefined) hit.data = JSON.parse(hit.text!);
      t.inHand = now();
      return found;
    };
    return value instanceof Promise ? value.then(settle) : Promise.resolve(settle(value));
  };
  const fromIdb = (slots: string[]): Promise<(TierHit | undefined)[]> =>
    open(NAME).then((conn) => {
      t.open ??= now();
      return read(conn, scope, slots).then((hits) => (t.idbRead = now(), hits));
    });
  /** The slots the tier did not have, from the shipped per-result records. */
  const rest = (found: (TierHit | undefined)[]) => {
    const missing = found.flatMap((hit, i) => (hit ? [] : [i]));
    d.missing = missing.length;
    if (missing.length === 0) return finish(found);
    return finish(
      fromIdb(missing.map((i) => listed[i]!.slot)).then((more) => {
        missing.forEach((i, j) => (found[i] = more[j]));
        return found;
      }),
    );
  };

  if (variant === "idb") return { scope, listed, hits: finish(fromIdb(listed.map(({ slot }) => slot))) };

  if (variant.startsWith("ls-bundle")) {
    if (variant === "ls-bundle-eager") void open(NAME).catch(() => undefined);
    const t0 = now();
    const raw = localStorage.getItem(BUNDLE_KEY) ?? "{}";
    const t1 = now();
    // oxlint-disable-next-line typescript/consistent-type-assertions -- written by `seed`
    const map = JSON.parse(raw) as Bundle;
    const t2 = now();
    d.lsGet = t1 - t0;
    d.lsParse = t2 - t1;
    d.syncBlock = t2 - t0;
    d.bundleChars = raw.length;
    t.lsDone = t2;
    const found = listed.map(({ slot }) => (map[slot] ? { storedAt: map[slot][0], data: map[slot][1] } : undefined));
    return { scope, listed, hits: rest(found) };
  }

  if (variant === "ls-keys") {
    const t0 = now();
    const found = listed.map(({ slot }) => {
      const raw = localStorage.getItem(keyedKey(slot));
      if (raw === null) return undefined;
      // oxlint-disable-next-line typescript/consistent-type-assertions -- written by `seed`
      const [storedAt, data] = JSON.parse(raw) as [number, unknown];
      return { storedAt, data };
    });
    d.syncBlock = now() - t0;
    t.lsDone = now();
    return { scope, listed, hits: rest(found) };
  }

  // The bundle record and the missing results in one transaction.
  const hits = open(NAME).then(async (conn) => {
    t.open = now();
    const tx = conn.db.transaction(["b", "r", "t"]);
    const record: unknown = await request(tx.objectStore("b").get("bundle"));
    t.bundleGot = now();
    const t0 = now();
    let map: Bundle = {};
    if (typeof record === "string") {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- written by `seed`
      map = JSON.parse(record) as Bundle;
      d.bundleParse = now() - t0;
    } else if (record && typeof record === "object" && "entries" in record) {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- written by `seed`
      map = (record as ObjRecord).entries;
    }
    const found: (TierHit | undefined)[] = listed.map(({ slot }) => (map[slot] ? { storedAt: map[slot][0], data: map[slot][1] } : undefined));
    const missing = found.flatMap((hit, i) => (hit ? [] : [i]));
    d.missing = missing.length;
    await Promise.all(
      missing.map(async (i) => {
        const key = [scope, listed[i]!.slot];
        const [text, storedAt] = await Promise.all([request(tx.objectStore("r").get(key)), request(tx.objectStore("t").get(key))]);
        if (typeof text === "string" && typeof storedAt === "number") found[i] = { text, storedAt };
      }),
    );
    t.idbRead = now();
    return found;
  });
  return { scope, listed, hits: finish(hits) };
}

/** `restore` of the package, for hits `startRead` parsed: wait at most `timeoutMs`, then `hydrate` them as invalidated. */
export async function restoreHits(client: QueryClient, started: Started, timeoutMs: number, t: Record<string, number>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const found = await Promise.race([started.hits, new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), timeoutMs)))]);
  clearTimeout(timer);
  t.hits = now();
  const queries: DehydratedState["queries"] = [];
  started.listed.forEach(({ key, slot }, i) => {
    const hit = found?.[i];
    if (!hit) return;
    queries.push({
      queryKey: key,
      queryHash: slot,
      dehydratedAt: hit.storedAt,
      state: {
        data: hit.data,
        dataUpdateCount: 1,
        dataUpdatedAt: hit.storedAt,
        error: null,
        errorUpdateCount: 0,
        errorUpdatedAt: 0,
        fetchFailureCount: 0,
        fetchFailureReason: null,
        fetchMeta: null,
        isInvalidated: true,
        status: "success",
        fetchStatus: "idle",
      },
    });
  });
  hydrate(client, { mutations: [], queries });
  return found === undefined;
}
