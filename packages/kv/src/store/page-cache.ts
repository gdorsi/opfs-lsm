import { heldReads, Miss, type CacheKey, type Fill } from "./cursor.js";

/**
 * A page's key is `runId * 2^24 + slot`. A page is one block of a run: a run's blocks are
 * slots from 0, and its Bloom filter is `META_SLOT`. Two blocks in a row
 * hold more than 32 KiB, so 2^24 slots cover any u32-addressed run file.
 * Keys stay exact below 2^53 while run ids stay below 2^29, which would
 * take 2^29 run opens in one JS context.
 */
const SLOTS = 0x1000000;
const META_SLOT = SLOTS - 1;

export function pageKey(runId: number, page: number): CacheKey {
  return runId * SLOTS + page;
}

export function metaKey(runId: number): CacheKey {
  return runId * SLOTS + META_SLOT;
}

/** A loaded value and the bytes it charges against the budget. */
export type Sized<T> = { readonly value: T; readonly bytes: number };

/**
 * Which queue a new entry enters. Point gets admit to `ADMIT_MAIN`; scans to
 * `ADMIT_PROBATION`, so one pass over the data cannot flush what gets reuse.
 * `ADMIT_META` holds Bloom filters, evicted only when no page can be.
 */
export const ADMIT_PROBATION = 0;
export const ADMIT_MAIN = 1;
export const ADMIT_META = 2;
export type Admit = typeof ADMIT_PROBATION | typeof ADMIT_MAIN | typeof ADMIT_META;

type Entry = {
  readonly value: unknown;
  readonly bytes: number;
  queue: Admit;
  /** Touched since it entered its queue or was last passed over by eviction. */
  hit: boolean;
};

let runs = 0;

export const DEFAULT_CACHE_BYTES = 256 << 20;
const PROBATION_SHARE = 0.1;

export type CacheState = readonly [
  entries: Map<CacheKey, Entry>,
  loading: Map<CacheKey, Promise<readonly Fill[]>>,
  queues: readonly [Set<CacheKey>, Set<CacheKey>, Set<CacheKey>],
  queueBytes: [number, number, number],
];

let cacheWatcher: ((cache: PageCache, state: CacheState) => void) | undefined;

/** Tests and formal checks only, so app bundles keep no inspection table. */
export function watchPageCaches(next: (cache: PageCache, state: CacheState) => void): void {
  cacheWatcher = next;
}

/**
 * The bytes of run files a tab holds, under one byte budget. S3-FIFO-lite:
 * a hit is one `Map.get` and a flag write. Eviction drops the probation
 * head unless it was hit (then it moves to main), and walks main and meta
 * as CLOCK queues.
 *
 * Nothing here keeps an entry for a caller. A Miss hands the loaded value
 * to the operation, which holds it in its `ReadSet` and finds it there.
 */
export class PageCache {
  readonly #entries = new Map<CacheKey, Entry>();
  readonly #loading = new Map<CacheKey, Promise<readonly Fill[]>>();
  // Sets iterate in insertion order, so each is a FIFO with O(1) removal.
  readonly #queues: readonly [Set<CacheKey>, Set<CacheKey>, Set<CacheKey>] = [new Set(), new Set(), new Set()];
  readonly #queueBytes: [number, number, number] = [0, 0, 0];

  constructor(readonly budget: number) {
    cacheWatcher?.(this, [this.#entries, this.#loading, this.#queues, this.#queueBytes]);
  }

  /**
   * A fresh run id. No other run has it, in this cache or another, so a
   * key names one value wherever it is held.
   */
  nextRunId(): number {
    return runs++;
  }

  /**
   * The resident value, or a Miss whose load has started. Concurrent
   * lookups of one key share one load.
   */
  lookup<T>(key: CacheKey, admit: Admit, load: () => Promise<Sized<T>>): T | Miss {
    const held = heldReads();
    const kept = held?.get(key);
    if (kept !== undefined) return kept as T;
    const e = this.#entries.get(key);
    if (e) {
      e.hit = true;
      held?.set(key, e.value);
      return e.value as T;
    }
    let p = this.#loading.get(key);
    if (!p) {
      const started: Promise<readonly Fill[]> = load().then(
        (s) => {
          if (this.#loading.get(key) === started) {
            this.#loading.delete(key);
            this.#insert(key, s, admit);
          }
          return [[key, s.value]];
        },
        (err: unknown) => {
          if (this.#loading.get(key) === started) this.#loading.delete(key);
          throw err;
        },
      );
      p = started;
      this.#loading.set(key, p);
    }
    return new Miss(p);
  }

  /** Drops a run's entries. Its loads still in flight land and are discarded. */
  dropRun(runId: number): void {
    const from = runId * SLOTS;
    const inRun = (key: CacheKey) => typeof key === "number" && key >= from && key < from + SLOTS;
    for (const key of this.#loading.keys()) if (inRun(key)) this.#loading.delete(key);
    for (const [key, e] of this.#entries) if (inRun(key)) this.#remove(key, e);
  }

  /**
   * A value over the whole budget is not kept. Any other is counted before
   * it is queued, so eviction weighs its queue with it and cannot pick it.
   */
  #insert(key: CacheKey, s: Sized<unknown>, admit: Admit): void {
    if (s.bytes > this.budget) return;
    const q = this.#queueBytes;
    q[admit] += s.bytes;
    while (q[0] + q[1] + q[2] > this.budget && (this.#evictPage() || this.#evictFrom(ADMIT_META))) {}
    this.#entries.set(key, { value: s.value, bytes: s.bytes, queue: admit, hit: false });
    this.#queues[admit].add(key);
  }

  #evictPage(): boolean {
    const probationFirst =
      this.#queueBytes[ADMIT_PROBATION] > this.budget * PROBATION_SHARE || this.#queues[ADMIT_MAIN].size === 0;
    return probationFirst
      ? this.#evictFrom(ADMIT_PROBATION) || this.#evictFrom(ADMIT_MAIN)
      : this.#evictFrom(ADMIT_MAIN) || this.#evictFrom(ADMIT_PROBATION);
  }

  /**
   * Drops one entry from `queue`, false when it is empty. A hit entry gets
   * another round instead (a probation hit moves to main), with its hit
   * cleared, so the walk ends.
   */
  #evictFrom(queue: Admit): boolean {
    const q = this.#queues[queue];
    for (;;) {
      const key = q.values().next().value;
      if (key === undefined) return false;
      const e = this.#entries.get(key)!;
      if (!e.hit) {
        this.#remove(key, e);
        return true;
      }
      e.hit = false;
      this.#dequeue(key, e);
      this.#enqueue(key, e, queue === ADMIT_PROBATION ? ADMIT_MAIN : queue);
    }
  }

  #enqueue(key: CacheKey, e: Entry, queue: Admit): void {
    e.queue = queue;
    this.#queues[queue].add(key);
    this.#queueBytes[queue] += e.bytes;
  }

  #dequeue(key: CacheKey, e: Entry): void {
    this.#queues[e.queue].delete(key);
    this.#queueBytes[e.queue] -= e.bytes;
  }

  #remove(key: CacheKey, e: Entry): void {
    this.#dequeue(key, e);
    this.#entries.delete(key);
  }
}
