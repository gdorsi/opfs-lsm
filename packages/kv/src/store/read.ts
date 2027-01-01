import { compareBytes, containsAll, copyOut, sharedPrefix } from "../bytes.js";
import type { MemRange, MemRow } from "./memtable.js";
import {
  allMissed,
  compareEntries,
  filterCursor,
  lowerBoundKeys,
  Miss,
  NO_ENTRIES,
  untilHit,
  type LayerCursor,
  type LayerEntry,
  type Maybe,
  type ScanBounds,
} from "./cursor.js";
import type { Seq } from "../seq.js";
import { coversRun, throughAt, type Marks } from "./marks.js";
import { bloomHash } from "./bloom.js";
import { RecordWalker } from "./sst.js";
import type { SstReader } from "./sst-reader.js";

/**
 * The live put of `key`, where its bytes are, or undefined: a memtable row,
 * or the walker a run's get left on the record. `mem` is the row from the
 * key-ordered mem store, or undefined on miss. Levels are newest-first. A
 * memtable row needs no mark check: the memtable removed the rows its own
 * marks cover, and the installed marks stop below every row it holds.
 */
function livePut(
  mem: MemRow | undefined,
  levels: readonly RunLevel[],
  key: Uint8Array,
  marks: Marks,
): Maybe<MemRow | RecordWalker | undefined> {
  if (mem) return mem.kind === "put" ? mem : undefined;
  const hit = latestSstEntry(levels, key);
  if (hit === undefined || hit instanceof Miss) return hit;
  return isLive(hit, throughAt(marks, key)) ? hit : undefined;
}

/**
 * The rule every read applies to the newest version of a key, once the
 * memtable, the level order or the merge chose it: the version is live when
 * it is a put no mark covers. A covered newest version means every older one
 * is covered too, since they have the same key and smaller seqs. A scan
 * applies it to its entries in place.
 */
function isLive(at: RecordWalker, through: Seq): boolean {
  return at.isPut() && at.seq() > through;
}

/** `isLive` for a scan's entry, judged by the marks `inside` the scan's bounds. */
function isLiveEntry(e: LayerEntry, inside: Marks): boolean {
  return e.kind === "put" && (inside.length === 0 || e.seq > throughAt(inside, e.block ? e : e.key));
}

/**
 * What a read makes of a value in place of a copy. It gets the bytes where
 * they are stored, so it must neither change them nor keep them past its
 * return.
 */
export type Decode<T> = (value: Uint8Array) => T;

/** A found put's bytes where they are stored. A Miss while a large value loads. */
function bytesOf(put: MemRow | RecordWalker): Maybe<Uint8Array> {
  const load = put.large;
  return load ? load() : put instanceof RecordWalker ? put.valueInPlace() : put.value!;
}

/** A copy of the value of `key`, or undefined. See `livePut`. */
export function pointGet(
  mem: MemRow | undefined,
  levels: readonly RunLevel[],
  key: Uint8Array,
  marks: Marks,
): Maybe<Uint8Array | undefined> {
  const put = livePut(mem, levels, key, marks);
  if (put === undefined || put instanceof Miss) return put;
  const bytes = bytesOf(put);
  return bytes instanceof Miss ? bytes : copyOut(bytes);
}

/**
 * A read of every key, to run again after each Miss: it returns every value,
 * or one Miss for all the bytes they lack. `mems[i]` is the memtable row of
 * `keys[i]`. A key one run found is not looked up again, so a retry costs
 * the keys that missed, and every run must be given the same levels. A value
 * is a copy, or what `decode` makes of the stored bytes: it runs once every
 * key is found, so a retry decodes nothing twice, and it must neither change
 * the bytes nor keep them.
 */
export function keysReader<T = Uint8Array>(
  mems: readonly (MemRow | undefined)[],
  keys: readonly Uint8Array[],
  marks: Marks,
  decode?: Decode<T>,
): (levels: readonly RunLevel[]) => Maybe<(T | undefined)[]> {
  const found = new Array<Uint8Array | undefined>(keys.length);
  let missed: number[] | undefined;
  return (levels) => {
    const misses: Miss[] = [];
    const still: number[] = [];
    const count = missed ? missed.length : keys.length;
    for (let j = 0; j < count; j++) {
      const i = missed ? missed[j]! : j;
      const put = livePut(mems[i], levels, keys[i]!, marks);
      if (put instanceof Miss) {
        misses.push(put);
        still.push(i);
        continue;
      }
      // A large value is one more thing a key waits for, so they load together and before `decode` runs on any value.
      const bytes = put && bytesOf(put);
      if (bytes instanceof Miss) {
        misses.push(bytes);
        still.push(i);
      } else found[i] = bytes;
    }
    missed = still;
    if (misses.length) return allMissed(misses);
    // Pushed, not assigned by index: a key with no value must be an element, not a hole.
    const values: (T | undefined)[] = [];
    for (const bytes of found) values.push(bytes === undefined ? undefined : decode ? decode(bytes) : (copyOut(bytes) as T));
    return values;
  };
}

/**
 * The newest entry for `key`, tombstone included. Each level asks at most
 * one run. A newer level must answer before an older one can, so a level
 * that misses makes the read miss. A level whose Bloom filter is not
 * resident reads the key's block without knowing whether it may hold the
 * key, so the walk goes on past it and a cold read starts those block reads
 * together. It stops at a level whose filter says it may hold the key, so it
 * reads no block of a level an older version is in.
 */
export function latestSstEntry(
  levels: readonly RunLevel[],
  key: Uint8Array,
): Maybe<RecordWalker | undefined> {
  let first: Miss | undefined;
  let hash: number | undefined;
  for (const level of levels) {
    const hit = level.get(key, (hash ??= bloomHash(key)));
    if (hit instanceof Miss) {
      // An older level's load runs on: a retry that reaches it joins it, and a read that never does neither waits for it nor fails with it.
      if (first) hit.ready.catch(() => undefined);
      else first = hit;
      if (!hit.unfiltered) break;
    } else if (hit) return first ?? hit;
  }
  return first;
}

type Ranged = SstReader & { readonly range: NonNullable<SstReader["range"]> };

/**
 * Runs whose key ranges never overlap, in key order: one level from L1
 * down, or a single L0 run. Routes by the key range each run's manifest
 * entry records, so routing reads no run bytes. A scan opens only the runs
 * it reaches, and a get asks only the run whose range holds the key.
 */
export class RunLevel {
  /** Runs with no keys have no range to route by, so they are dropped. */
  readonly #runs: Ranged[];
  /** Each run's largest key, as `lowerBoundKeys` searches them. */
  readonly #largest: { readonly key: Uint8Array }[];

  constructor(readers: readonly SstReader[]) {
    this.#runs = readers.filter((reader): reader is Ranged => reader.range !== undefined);
    this.#largest = this.#runs.map((run) => ({ key: run.range.largest }));
  }

  /** `hash` is `bloomHash(key)`. */
  get(key: Uint8Array, hash: number): Maybe<RecordWalker | undefined> {
    const r = lowerBoundKeys(this.#largest, key);
    if (r >= this.#runs.length || compareBytes(this.#runs[r]!.range.smallest, key) > 0) return undefined;
    return this.#runs[r]!.get(key, hash);
  }

  /** `marks` is the read point the scan judges by. With `patterns`, as `SstReader.cursor` filters. */
  cursor(bounds: ScanBounds | undefined, reverse: boolean, marks: Marks, patterns?: readonly Uint8Array[]): LayerCursor {
    const runs = this.#runs;
    const start = bounds?.start;
    const end = bounds?.endExclusive;
    const step = reverse ? -1 : 1;
    let r = reverse ? Math.min(end ? lowerBoundKeys(this.#largest, end) : runs.length, runs.length - 1) : start ? lowerBoundKeys(this.#largest, start) : 0;
    // Backward, the first run that reaches `end` may start at or past it: it is not opened, so a cold scan reads none of its blocks.
    if (reverse && end && r >= 0 && compareBytes(runs[r]!.range.smallest, end) >= 0) r--;
    const cursorAt = (run: Ranged) => (coversRun(marks, run, bounds) ? NO_ENTRIES : run.cursor(bounds, reverse, patterns));
    const open = reverse
      ? () => (r >= 0 && !(start && compareBytes(runs[r]!.range.largest, start) < 0) ? cursorAt(runs[r]!) : undefined)
      : () => (r < runs.length && !(end && compareBytes(runs[r]!.range.smallest, end) >= 0) ? cursorAt(runs[r]!) : undefined);
    let cur = open();
    return {
      peek() {
        while (cur) {
          const e = cur.peek();
          if (e) return e;
          r += step;
          cur = open();
        }
        return undefined;
      },
      next() {
        cur?.next();
      },
      pass: (until, max, skip) => cur?.pass?.(until, max, skip) ?? 0,
    };
  }
}

/**
 * The scan sources of a manifest's runs, newest first, from each run's
 * level and reader: each L0 run alone, then one RunLevel per deeper level.
 */
export function runLevels(
  levels: readonly number[],
  readers: readonly SstReader[],
): RunLevel[] {
  const out: RunLevel[] = [];
  let i = 0;
  while (i < readers.length) {
    const level = levels[i]!;
    let j = i + 1;
    if (level > 0) {
      while (j < readers.length && levels[j] === level) j++;
    }
    out.push(new RunLevel(readers.slice(i, j)));
    i = j;
  }
  return out;
}

/**
 * A merge of `cursors`, newest (smallest index) first, one key at a time.
 * The sources that wait on an entry sit in a list of source numbers, sorted
 * by that entry's key and then by the newer source. A source enters the
 * list from its front, where the source that just won usually belongs: a
 * merge has few sources, and the walk stops at the first one it sorts
 * before. `next` is sync until a cursor misses, and a miss leaves the merge
 * where it was. The sources a step moved are peeked together at the start of
 * the next step, the first step peeks every source, so a cold merge gathers
 * every source's miss into one parallel round of reads.
 *
 * `skip` is how many leading bytes every key of every cursor shares, so no
 * compare reads them: the keys of one index query repeat its prefix.
 */
function createMerge(
  cursors: readonly LayerCursor[],
  reverse: boolean,
  skip: number,
): readonly [next: () => Maybe<LayerEntry | undefined>, source: () => number, pass: (max: number) => number] {
  /** The source of the entry `next` returned last. */
  let source = -1;
  /** How many times in a row `pass` ran after an entry of `source` with no other source between them. */
  let wins = 0;
  /** What `pass` may still spend on searches, in 16ths of a step. */
  let credit = 0;
  /** `heads[s]` is the entry source `s` waits on while it is in `order`. */
  const heads = new Array<LayerEntry>(cursors.length);
  /** The waiting sources, the one with the next key last: `order[size - 1]`. */
  const order = cursors.map(() => 0);
  let size = 0;
  /**
   * `tied[s]` is a newer waiting source whose head holds the same key as the
   * head of `s`, or -1 when no newer one does. `enter` sets it for every
   * source it puts behind one with its key, and sources with one key leave
   * together, so two keys are compared once and a source left first in
   * `order` with a tie holds the key of the entry just taken.
   */
  const tied = cursors.map(() => -1);
  /** The sources the last step moved, which the next step peeks. */
  const moved = cursors.map((_, i) => i);
  let movedCount = cursors.length;
  /** -1 when the merge runs backward, so the largest key sorts first. */
  const sign = reverse ? -1 : 1;

  /** Puts source `s`, which waits on `e`, where it sorts. */
  function enter(s: number, e: LayerEntry): void {
    tied[s] = -1;
    let i = size++;
    while (i > 0) {
      const t = order[i - 1]!;
      const c = sign * compareEntries(e, heads[t]!, skip);
      if (c < 0) break;
      if (c === 0 && s < t) {
        tied[t] = s;
        break;
      }
      order[i--] = t;
      if (c === 0) {
        tied[s] = t;
        // The sources behind `t` with a tie hold this key too: only their age places `s` among them.
        while (i > 0 && tied[order[i - 1]!] !== -1 && order[i - 1]! < s) {
          order[i] = order[i - 1]!;
          i--;
        }
        break;
      }
    }
    order[i] = s;
  }

  function next(): Maybe<LayerEntry | undefined> {
    let misses: Miss[] | undefined;
    let waiting = 0;
    for (let i = 0; i < movedCount; i++) {
      const s = moved[i]!;
      const e = cursors[s]!.peek();
      if (e instanceof Miss) {
        (misses ??= []).push(e);
        moved[waiting++] = s;
      } else if (e) {
        heads[s] = e;
        enter(s, e);
      }
    }
    movedCount = waiting;
    if (misses) return allMissed(misses);
    if (size === 0) return undefined;
    const top = order[--size]!;
    if (top !== source) wins = 0;
    cursors[top]!.next();
    moved[movedCount++] = top;
    // Every older source that holds the same key steps past it.
    while (size > 0 && tied[order[size - 1]!] !== -1) {
      const dup = order[--size]!;
      wins = 0;
      cursors[dup]!.next();
      moved[movedCount++] = dup;
    }
    source = top;
    return heads[top]!;
  }

  /**
   * After a `next` that gave an entry, `ScanStep.pass`. What one source holds
   * before the next key of every other is in no other source, so it passes
   * there with no compare and no entry made. Finding that key in the source
   * costs about 3 steps, which a short row does not pay back. So a search takes
   * 4 steps of credit, each entry it passes gives one back, and each step a
   * 16th: whatever the rows look like, searches add less than a 16th to a count.
   */
  function pass(max: number): number {
    const cursor = cursors[source]!;
    credit++;
    if (++wins < 2 || credit < 0 || !cursor.pass) return 0;
    const passed = cursor.pass(size > 0 ? heads[order[size - 1]!]!.key : undefined, max, skip);
    // At most 32 steps, so a long row does not pay for many bad searches later.
    credit = Math.min(credit + 16 * (passed - 4), 16 * 32);
    return passed;
  }

  return [next, () => source, pass];
}

/** How many leading bytes every key inside `bounds` shares: a key between two keys starts with what both start with. */
function boundsPrefix(bounds: ScanBounds | undefined): number {
  return bounds?.start && bounds.endExclusive ? sharedPrefix(bounds.start, bounds.endExclusive) : 0;
}

/** The marks that can hold a key inside `bounds`. A scan judges by these alone, mostly none. */
function marksIn(marks: Marks, bounds: ScanBounds | undefined): Marks {
  const start = bounds?.start;
  const end = bounds?.endExclusive;
  return marks.filter(
    (m) => (!end || compareBytes(m.start, end) < 0) && (!start || !m.endExclusive || compareBytes(start, m.endExclusive) < 0),
  );
}

/**
 * A scan's next live put, or undefined at its end. Sync until a cursor
 * misses; after a Miss, call it again once the Miss is ready and it goes on
 * from the same place.
 */
export type ScanStep = {
  (): Maybe<LayerEntry | undefined>;
  /**
   * For a caller that needs no entry, right after a step that gave one:
   * passes some of the live puts that follow, at most `max`, and returns how
   * many. Zero says nothing about what is left.
   */
  pass?: (max: number) => number;
};

/** The large put `e` as a row that holds `value`, its loaded bytes. */
function loaded(e: LayerEntry, value: Uint8Array): MemRow {
  return { key: e.key, seq: e.seq, kind: "put", value };
}

/**
 * `step` for a scan that hands out values: a large put comes back as a row
 * that holds its loaded bytes, so the caller reads every entry's value where
 * the entry is. The load runs when the scan reaches the entry, and a scan
 * that only counts or passes over entries takes the bare step and loads none.
 * With `keep`, a large put whose bytes it refuses is passed over.
 */
export function withValues(step: ScanStep, keep?: (value: Uint8Array) => boolean): ScanStep {
  /** A large put whose value missed, loaded again on the next call. */
  let held: LayerEntry | undefined;
  return () => {
    for (;;) {
      const e = held ?? step();
      held = undefined;
      if (!e || e instanceof Miss || !e.large) return e;
      const value = e.large();
      if (value instanceof Miss) {
        held = e;
        return value;
      }
      if (!keep || keep(value)) return loaded(e, value);
    }
  };
}

/**
 * The live puts of `cursors`, `cursors[0]` newest. With `reverse` every
 * cursor runs backward and so does the merge. Tombstones and covered
 * versions are skipped.
 */
export function liveStep(cursors: readonly LayerCursor[], marks: Marks, bounds?: ScanBounds, reverse = false): ScanStep {
  const [next, , pass] = createMerge(cursors, reverse, boundsPrefix(bounds));
  const inside = marksIn(marks, bounds);
  const step: ScanStep = () => {
    for (;;) {
      const e = next();
      if (e instanceof Miss || !e) return e;
      if (isLiveEntry(e, inside)) return e;
    }
  };
  // Under a mark a put is live by its seq, which passing it does not read.
  if (inside.length === 0) step.pass = pass;
  return step;
}

/**
 * The live puts in `bounds` whose current value holds every pattern, in key
 * order (descending with `reverse`), each key once. `rows` is the memtable
 * range for `bounds`, newer than every level.
 *
 * Each source filters on its own, record by record: a run's blocks are
 * walked in place, so a record with no hit allocates nothing. A large put
 * passes every source's filter, since its bytes are stored apart: they are
 * loaded and judged last (`withValues`), only once the entry is known to be
 * live and not shadowed. The newest source that matches a key wins the merge. A newer source can still hold
 * that key with a value that does not match, or a tombstone, so the key is
 * kept only when no newer source holds it. That check asks only the newer
 * sources, mostly their Bloom filters, and leaves the page the match came
 * from untouched, so a scan does not count as reuse in the cache.
 */
export function matchingStep(
  rows: MemRange,
  levels: readonly RunLevel[],
  patterns: readonly Uint8Array[],
  marks: Marks,
  bounds?: ScanBounds,
  reverse = false,
): ScanStep {
  const [next, sourceOf] = createMerge(
    [filterCursor(rows.cursor(reverse), patterns), ...levels.map((level) => level.cursor(bounds, reverse, marks, patterns))],
    reverse,
    boundsPrefix(bounds),
  );
  const inside = marksIn(marks, bounds);
  /** A match whose check against the newer sources missed, checked again on the next call. */
  let held: LayerEntry | undefined;
  return withValues(() => {
    for (;;) {
      const entry = held ?? next();
      if (entry instanceof Miss || !entry) return entry;
      held = undefined;
      // The merge moves only in `next`, so a held match still has its source.
      const source = sourceOf();
      if (source > 0) {
        if (rows.get(entry.key)) continue;
        const newer = shadowed(levels, source - 1, entry.key);
        if (newer instanceof Miss) {
          held = entry;
          return newer;
        }
        if (newer) continue;
      }
      if (isLiveEntry(entry, inside)) return entry;
    }
  }, (value) => containsAll(value, patterns));
}

/** How many entries `step` has, read without copying one. Awaits only on a miss. */
export async function countOf(step: ScanStep): Promise<number> {
  let n = 0;
  for (;;) {
    let e = step();
    if (e instanceof Miss) e = await untilHit(step, e);
    if (!e) return n;
    n += 1 + (step.pass?.(Infinity) ?? 0);
  }
}

/** Whether a level before `level` holds `key`. */
function shadowed(levels: readonly RunLevel[], level: number, key: Uint8Array): Maybe<boolean> {
  const hash = bloomHash(key);
  for (let l = 0; l < level; l++) {
    const hit = levels[l]!.get(key, hash);
    if (hit instanceof Miss) return hit;
    if (hit) return true;
  }
  return false;
}
