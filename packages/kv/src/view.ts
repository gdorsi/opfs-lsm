import { assertBuffer, checkBound, checkKey } from "./check.js";
import { throwClosed, throwConstraint } from "./errors.js";
import type { Range } from "./db.js";
import type { MemRows } from "./store/memtable.js";
import { entryOf, keyOf, Miss, untilHit, valueOf, type Entry, type LayerEntry, type ScanBounds } from "./store/cursor.js";
import type { Marks } from "./store/marks.js";
import {
  countOf,
  liveStep,
  matchingStep,
  keysReader,
  withValues,
  type Decode,
  type RunLevel,
  type ScanStep,
} from "./store/read.js";

interface Joined<T> {
  readonly entry: Entry;
  /** Undefined when `keyOf` returned no key or the key has no value. */
  readonly joined: T | undefined;
}

export interface ViewSnapshot {
  /** The seq of the last record the snapshot includes, as write acks and `changes` count it. */
  readonly seq: number;
  get(key: Uint8Array): Promise<Uint8Array | undefined>;
  /** See `Db.getMany`. */
  getMany(keys: readonly Uint8Array[]): Promise<(Uint8Array | undefined)[]>;
  getMany<T>(keys: readonly Uint8Array[], decode: Decode<T>): Promise<(T | undefined)[]>;
  range(range?: Range): AsyncIterable<Entry>;
  /** How many entries `range` would yield, `limit` included, without copying them. */
  count(range?: Range): Promise<number>;
  /**
   * Every entry of `range` in one call, each value as `decode` makes it from the bytes where
   * they are stored. `decode` runs once per entry, in scan order.
   */
  rangeValues<T>(range: Range, decode: Decode<T>): Promise<{ key: Uint8Array; value: T }[]>;
  /**
   * Scan `range` and join each entry to the value at `keyOf(entry)`, as an
   * index entry joins its row. The scan and the reads see the snapshot, so a
   * page load that makes one wait does not change what the next sees. With
   * `decode`, `joined` is what it returns for the value.
   */
  rangeJoin(range: Range, keyOf: (entry: Entry) => Uint8Array | undefined): Promise<Joined<Uint8Array>[]>;
  rangeJoin<T>(range: Range, keyOf: (entry: Entry) => Uint8Array | undefined, decode: Decode<T>): Promise<Joined<T>[]>;
}

function boundsOf(range?: Range): ScanBounds | undefined {
  const start = range?.start ? checkBound(range.start) : undefined;
  const endExclusive = range?.endExclusive ? checkBound(range.endExclusive) : undefined;
  return start || endExclusive ? { start, endExclusive } : undefined;
}

/**
 * `range` over memtable `mem` and the levels under it, one entry at a time:
 * every live put, or with `valueContains` only the matching ones, past the
 * first `offset` and no more than `limit`. It is a sync step and not an
 * async iterator, so `range`, `count` and `rangeJoin` wait only on a miss.
 * A scan that hands out values wraps it in `withValues`, and one for
 * `countOf` is opened with `counting`.
 */
export function scanStep(mem: MemRows, levels: readonly RunLevel[], marks: Marks, range: Range | undefined, counting = false): ScanStep {
  const bounds = boundsOf(range);
  const rows = mem.range(bounds);
  const patterns = range?.valueContains;
  // Iterating a lone Uint8Array in place of the array yields numbers, which this refuses too.
  if (patterns) for (const p of patterns) assertBuffer(p, "valueContains");
  const reverse = range?.reverse ?? false;
  const step =
    patterns && patterns.length > 0
      ? matchingStep(rows, levels, patterns, marks, bounds, reverse)
      : liveStep([rows.cursor(reverse), ...levels.map((level) => level.cursor(bounds, reverse, marks))], marks, bounds, reverse);
  const limit = range?.limit ?? Infinity;
  let skip = range?.offset ?? 0;
  // A whole number or Infinity, which has no remainder to compare.
  for (const n of [limit, skip]) if (!(n >= 0) || n % 1 > 0) throwConstraint(`invalid limit/offset: ${n}`);
  if (limit === Infinity && skip === 0) return step;
  let n = 0;
  const page: ScanStep = () => {
    if (!(n < limit)) return undefined;
    while (skip > 0) {
      const e = step();
      if (!e || e instanceof Miss) return e;
      skip -= 1 + (step.pass?.(skip - 1) ?? 0);
    }
    const e = step();
    if (e && !(e instanceof Miss)) n++;
    return e;
  };
  // Only for a count: with a property on every such closure V8 keeps what each scan left until a full collection, and seeks took 1.4 times the work.
  if (counting) {
    page.pass = (max) => {
      const passed = step.pass?.(Math.min(max, limit - n)) ?? 0;
      n += passed;
      return passed;
    };
  }
  return page;
}

/**
 * A scan, and what lets go of its layers. Whoever starts one takes the
 * layers last, so nothing can throw while it holds them.
 */
type StartedScan = readonly [step: ScanStep, release: () => void];

type Step = IteratorResult<Entry, undefined>;

/** What an async generator's iterator inherits: `Symbol.asyncIterator`, and `Symbol.asyncDispose` where the engine has it. */
const ASYNC_ITERATOR: object = Object.getPrototypeOf(Object.getPrototypeOf((async function* () {}).prototype));

/**
 * The async iterator of a `range`, written by hand because an async generator
 * spends several promise turns on every entry. A `next()` whose entry is in
 * memory resolves in the call itself. It keeps what a generator promises a
 * caller: calls are answered in the order they were made, a `return()` or a
 * failed read ends the scan and frees its layers once, and nothing is taken
 * before the first `next()`. `return()` ignores its argument.
 */
export function rangeScan(
  start: () => StartedScan,
  /** Throws when the handle or view closed. Runs before each entry is handed out. */
  check: () => void,
  /** Rejects for a scan that threw, once its layers are let go. */
  failed: (err: unknown) => Promise<never>,
): AsyncIterableIterator<Entry, undefined> {
  /** Set from the first `next()` until the scan ends. */
  let scan: StartedScan | undefined;
  let ended = false;
  /** The last call still waiting for bytes. A call made meanwhile runs after it. */
  let tail: Promise<unknown> | undefined;

  function finish(): Step {
    ended = true;
    const release = scan?.[1];
    scan = undefined;
    release?.();
    return { value: undefined, done: true };
  }

  function fail(err: unknown): Promise<never> {
    finish();
    return failed(err);
  }

  function emit(e: LayerEntry | undefined): Step {
    if (!e) return finish();
    check();
    return { value: entryOf(e), done: false };
  }

  async function afterMiss(step: ScanStep, miss: Miss): Promise<Step> {
    try {
      return emit(await untilHit(step, miss));
    } catch (err) {
      return fail(err);
    }
  }

  function advance(): Step | Promise<Step> {
    if (ended) return { value: undefined, done: true };
    try {
      const [step] = (scan ??= start());
      const e = step();
      return e instanceof Miss ? afterMiss(step, e) : emit(e);
    } catch (err) {
      return fail(err);
    }
  }

  /** Runs `op` now, or after the calls that wait for bytes. A call that waits is the one the next runs after. */
  function run(op: () => Step | Promise<Step>): Promise<Step> {
    let result: Promise<Step>;
    if (tail) result = tail.then(op, op);
    else {
      let now: Step | Promise<Step>;
      try {
        now = op();
      } catch (err) {
        return Promise.reject(err);
      }
      if (!(now instanceof Promise)) return Promise.resolve(now);
      result = now;
    }
    tail = result;
    const settled = () => {
      if (tail === result) tail = undefined;
    };
    result.then(settled, settled);
    return result;
  }

  const iterator: AsyncIterableIterator<Entry, undefined> = Object.create(ASYNC_ITERATOR);
  iterator.next = () => run(advance);
  iterator.return = () => run(finish);
  return iterator;
}

/**
 * Pinned memtable rows plus the SST readers opened for that generation, and
 * the read point taken with them.
 * `hold` keeps those readers open and returns its release, so a `range`
 * iterator that outlives the view callback still reads open files.
 */
export function viewSnapshot(
  seq: number,
  rows: MemRows,
  levels: readonly RunLevel[],
  marks: Marks,
  hold: () => () => void,
  /** Rejects for a read that failed, as the handle's own reads do. */
  failed: (err: unknown) => Promise<never>,
): ViewSnapshot & { close(): void } {
  let isClosed = false;

  const ensureOpen = (): void => {
    if (isClosed) throwClosed("view closed");
  };

  async function read<T>(keys: readonly Uint8Array[], decode: Decode<T> | undefined): Promise<(T | undefined)[]> {
    const mems = keys.map((k) => rows.get(k));
    const attempt = keysReader(mems, keys, marks, decode);
    const tryRead = () => attempt(levels);
    const first = tryRead();
    if (!(first instanceof Miss)) return first;
    // The view's callback can return while a page loads: hold the runs until the read settles.
    const release = hold();
    try {
      return await untilHit(tryRead, first);
    } finally {
      release();
    }
  }

  async function withScan<R>(range: Range | undefined, run: (step: ScanStep) => Promise<R>, counting?: boolean): Promise<R> {
    ensureOpen();
    const step = scanStep(rows, levels, marks, range, counting);
    const release = hold();
    try {
      return await run(step);
    } catch (err) {
      return await failed(err);
    } finally {
      release();
    }
  }

  function scan<R>(range: Range, each: (e: LayerEntry) => R, after?: () => Promise<void>): Promise<R[]> {
    return withScan(range, async (bare) => {
      const step = withValues(bare);
      const out: R[] = [];
      for (;;) {
        let e = step();
        if (e instanceof Miss) e = await untilHit(step, e);
        if (!e) {
          await after?.();
          return out;
        }
        out.push(each(e));
      }
    });
  }

  async function getMany<T>(keys: readonly Uint8Array[], decode?: Decode<T>): Promise<(T | undefined)[]> {
    ensureOpen();
    try {
      return await read(keys.map(checkKey), decode);
    } catch (err) {
      return failed(err);
    }
  }

  return {
    seq,
    close() {
      isClosed = true;
    },
    async get(key) {
      return (await getMany<Uint8Array>([key]))[0];
    },
    getMany,
    rangeJoin<T>(range: Range, keyOf: (entry: Entry) => Uint8Array | undefined, decode?: Decode<T>): Promise<Joined<T>[]> {
      const keys: Uint8Array[] = [];
      const owners: { entry: Entry; joined: T | undefined }[] = [];
      return scan(
        range,
        (e) => {
          const hit = { entry: entryOf(e), joined: undefined };
          const key = keyOf(hit.entry);
          if (key !== undefined) {
            keys.push(checkKey(key));
            owners.push(hit);
          }
          return hit;
        },
        async () => {
          // One read for every key, so the pages they lack load together.
          (await read(keys, decode)).forEach((value, i) => (owners[i]!.joined = value));
        },
      );
    },
    rangeValues: (range, decode) => scan(range, (e) => ({ key: keyOf(e), value: decode(valueOf(e)) })),
    count: (range) => withScan(range, countOf, true),
    range: (range) =>
      rangeScan(
        () => {
          ensureOpen();
          return [withValues(scanStep(rows, levels, marks, range)), hold()];
        },
        ensureOpen,
        failed,
      ),
  };
}
