/** The write side of the local tier: the four writers, the two-tab checks and the quota fill. See `tier-lib.ts` for the layouts. */
import { apply } from "../../../../packages/tanstack-query/dist/writes.js";
import { finished, request, type Conn } from "../../../../packages/tanstack-query/dist/store.js";
import { BUNDLE_KEY, KLRU_KEY, NAME, entryLen, keyedKey, now, sleep, type Bundle, type ObjRecord } from "./tier-lib.ts";

const LOCK = "qc-tier-write";

// ---------------------------------------------------------------- writes
export type WriteItem = { slot: string; at: number; data: unknown };
export type Env = { conn: Conn; scope: string; cap: number };
export type Split = Record<string, number>;

/** The shipped layout: a result of the bundle that overflowed goes back to its own records. */
async function moveToIdb(env: Env, moved: { slot: string; entry: [number, unknown] }[]) {
  const tx = env.conn.db.transaction(["r", "t"], "readwrite");
  for (const { slot, entry } of moved) {
    tx.objectStore("r").put(JSON.stringify(entry[1]), [env.scope, slot]);
    tx.objectStore("t").put(entry[0], [env.scope, slot]);
  }
  await finished(tx);
}

/** Puts `items` last in the map and drops the oldest others while the text is over `cap`. Returns what it dropped. */
function touch(map: Bundle, len: number, items: WriteItem[], cap: number) {
  for (const item of items) {
    const old = map[item.slot];
    if (old) {
      len -= entryLen(item.slot, old);
      delete map[item.slot];
    }
    const entry: [number, unknown] = [item.at, item.data];
    map[item.slot] = entry;
    len += entryLen(item.slot, entry);
  }
  const moved: { slot: string; entry: [number, unknown] }[] = [];
  const keep = new Set(items.map((item) => item.slot));
  for (const slot in map) {
    if (len <= cap) break;
    if (keep.has(slot)) continue;
    len -= entryLen(slot, map[slot]!);
    moved.push({ slot, entry: map[slot]! });
    delete map[slot];
  }
  return { moved, len };
}

/** One read-modify-write of the localStorage bundle under a Web Lock. `split` gets the time of each step. */
export async function writeLsBundle(env: Env, items: WriteItem[], split: Split = {}): Promise<number> {
  const t0 = now();
  return navigator.locks.request(LOCK, async () => {
    const t1 = now();
    const raw = localStorage.getItem(BUNDLE_KEY) ?? "{}";
    const t2 = now();
    // oxlint-disable-next-line typescript/consistent-type-assertions -- written by `seed`
    const map = JSON.parse(raw) as Bundle;
    const t3 = now();
    const { moved } = touch(map, raw.length, items, env.cap);
    const t4 = now();
    if (moved.length) await moveToIdb(env, moved);
    const t5 = now();
    const out = JSON.stringify(map);
    const t6 = now();
    localStorage.setItem(BUNDLE_KEY, out);
    const t7 = now();
    Object.assign(split, { lock: t1 - t0, getItem: t2 - t1, parse: t3 - t2, update: t4 - t3, move: t5 - t4, stringify: t6 - t5, setItem: t7 - t6 });
    return moved.length;
  });
}

/** `setItem` of one result under a Web Lock. With `index`, also the LRU index of sizes the cap needs. */
export async function writeLsKeys(env: Env, items: WriteItem[], index: boolean, split: Split = {}): Promise<number> {
  const t0 = now();
  return navigator.locks.request(LOCK, async () => {
    const t1 = now();
    let moved = 0;
    const lengths = items.map((item) => {
      const text = JSON.stringify([item.at, item.data]);
      localStorage.setItem(keyedKey(item.slot), text);
      return text.length;
    });
    const t2 = now();
    if (index) {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- written by `seed`
      const sizes = JSON.parse(localStorage.getItem(KLRU_KEY) ?? "{}") as Record<string, number>;
      let total = Object.values(sizes).reduce((a, b) => a + b, 0);
      items.forEach((item, i) => {
        total += lengths[i]! - (sizes[item.slot] ?? 0);
        delete sizes[item.slot];
        sizes[item.slot] = lengths[i]!;
      });
      const keep = new Set(items.map((item) => item.slot));
      const out: { slot: string; entry: [number, unknown] }[] = [];
      for (const slot in sizes) {
        if (total <= env.cap) break;
        if (keep.has(slot)) continue;
        // oxlint-disable-next-line typescript/consistent-type-assertions -- written by this function
        out.push({ slot, entry: JSON.parse(localStorage.getItem(keyedKey(slot))!) as [number, unknown] });
        total -= sizes[slot]!;
        delete sizes[slot];
        localStorage.removeItem(keyedKey(slot));
      }
      if (out.length) await moveToIdb(env, out);
      moved = out.length;
      localStorage.setItem(KLRU_KEY, JSON.stringify(sizes));
    }
    const t3 = now();
    Object.assign(split, { lock: t1 - t0, setItem: t2 - t1, index: t3 - t2 });
    return moved;
  });
}

/** The shipped write: one readwrite transaction that checks the epoch. */
export async function writeIdb(env: Env, items: WriteItem[]): Promise<number> {
  for (const item of items) {
    await apply(env.conn, { scope: env.scope, slot: item.slot, at: item.at, text: JSON.stringify(item.data), unchanged: false });
  }
  return 0;
}

/** One transaction reads the bundle record, changes it and puts it back. */
export async function writeIdbBundle(env: Env, items: WriteItem[], obj: boolean, split: Split = {}): Promise<number> {
  const t0 = now();
  const tx = env.conn.db.transaction(["b", "r", "t"], "readwrite");
  const done = finished(tx);
  const record: unknown = await request(tx.objectStore("b").get("bundle"));
  const t1 = now();
  let map: Bundle;
  let len: number;
  if (obj) {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- written by `seed`
    ({ entries: map, len } = record as ObjRecord);
  } else {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- written by `seed`
    map = JSON.parse(record as string) as Bundle;
    len = (record as string).length;
  }
  const t2 = now();
  const changed = touch(map, len, items, env.cap);
  const t3 = now();
  tx.objectStore("b").put(obj ? ({ len: changed.len, entries: map } satisfies ObjRecord) : JSON.stringify(map), "bundle");
  const t4 = now();
  for (const { slot, entry } of changed.moved) {
    tx.objectStore("r").put(JSON.stringify(entry[1]), [env.scope, slot]);
    tx.objectStore("t").put(entry[0], [env.scope, slot]);
  }
  await done;
  const t5 = now();
  Object.assign(split, { get: t1 - t0, parse: t2 - t1, update: t3 - t2, put: t4 - t3, commit: t5 - t4 });
  return changed.moved.length;
}

// ---------------------------------------------------------------- two tabs
export type RaceMode = "none" | "lock" | "hold" | "epoch";
const EPOCH_KEY = `${NAME}.epoch`;
const RACE_KEY = `${NAME}.race`;

/** A bundle of 200 results of 2 KB, the starting point of a two-tab check. */
export function raceSeed() {
  localStorage.clear();
  const map: Bundle = {};
  for (let k = 0; k < 200; k++) map[`seed-${k}`] = [Date.now(), { k, pad: "x".repeat(2000) }];
  localStorage.setItem(RACE_KEY, JSON.stringify(map));
  localStorage.setItem(EPOCH_KEY, "epoch-0");
}

const rmw = (slot: string) => {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- written by `raceSeed`
  const map = JSON.parse(localStorage.getItem(RACE_KEY) ?? "{}") as Bundle;
  map[slot] = [Date.now(), { pad: "y".repeat(2000) }];
  localStorage.setItem(RACE_KEY, JSON.stringify(map));
};

/** `n` writes of new results, `gapMs` apart. In `epoch` mode a writer stops once the epoch is not the one it started with. */
export async function raceWriter(tag: string, n: number, mode: RaceMode, gapMs: number): Promise<{ written: number }> {
  const epoch = localStorage.getItem(EPOCH_KEY);
  let written = 0;
  for (let k = 0; k < n; k++) {
    const slot = `race-${tag}-${k}`;
    if (mode === "none") rmw(slot);
    else {
      const stop = await navigator.locks.request(LOCK, async () => {
        if (mode === "epoch" && localStorage.getItem(EPOCH_KEY) !== epoch) return true;
        rmw(slot);
        // `hold`: keep the lock 2 ms past the write, so the other tab's `storage` event (0.2 ms away) lands first.
        if (mode === "hold") await sleep(2);
        return false;
      });
      if (stop) break;
    }
    written++;
    await sleep(gapMs);
  }
  return { written };
}

/** Sign-out: a new epoch (in `epoch` mode) and the bundle deleted. Returns when it finished. */
export async function raceClear(mode: RaceMode): Promise<number> {
  const clear = () => {
    if (mode === "epoch") localStorage.setItem(EPOCH_KEY, crypto.randomUUID());
    localStorage.removeItem(RACE_KEY);
  };
  if (mode === "none") clear();
  else await navigator.locks.request(LOCK, clear);
  return Date.now();
}

const PING_KEY = `${NAME}.ping`;
const pings: number[] = [];

/** In the reading tab: the delay between another tab's `setItem` and this tab's `storage` event, which is when `getItem` sees it. */
export function pingListen() {
  pings.length = 0;
  addEventListener("storage", (event) => {
    if (event.key === PING_KEY && event.newValue) pings.push(performance.timeOrigin + performance.now() - Number(event.newValue));
  });
}

/** In the writing tab: `n` writes of the clock, 20 ms apart. */
export async function pingWrite(n: number) {
  for (let k = 0; k < n; k++) {
    localStorage.setItem(PING_KEY, String(performance.timeOrigin + performance.now()));
    await sleep(20);
  }
}

export const pingResult = () => [...pings];

/** The entries this tab sees: those a writer added (`race-`) and all. */
export function raceState() {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- written by `raceSeed`
  const map = JSON.parse(localStorage.getItem(RACE_KEY) ?? "{}") as Bundle;
  const slots = Object.keys(map);
  return { raced: slots.filter((slot) => slot.startsWith("race-")).length, total: slots.length };
}

// ---------------------------------------------------------------- quota
/** Fills localStorage with 64 KB values until it refuses, then bisects the last value; returns key and value characters stored. */
export function fillQuota(): { chars: number; keys: number } {
  localStorage.clear();
  const chunk = "x".repeat(65_536);
  let keys = 0;
  try {
    for (;; keys++) localStorage.setItem(`fill-${keys}`, chunk);
  } catch {}
  let low = 0;
  let high = chunk.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    try {
      localStorage.setItem("z", "x".repeat(mid));
      low = mid;
    } catch {
      high = mid - 1;
    }
  }
  localStorage.setItem("z", "x".repeat(low));
  let chars = 0;
  for (let k = 0; k < localStorage.length; k++) {
    const key = localStorage.key(k)!;
    chars += key.length + localStorage.getItem(key)!.length;
  }
  localStorage.clear();
  return { chars, keys };
}
