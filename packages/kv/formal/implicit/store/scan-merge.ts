/**
 * SM1-SM2: the compares and the merge every range scan runs.
 *
 *   SM1 BlockCompare: `compareEntries` gives the sign of `compareBytes` for
 *       every pair of a memtable row and a run's record read in place, every
 *       `from` up to the bytes the two keys share, on the first compare and
 *       on the later ones (a record that waited compares by a copy of its
 *       key), whatever the block prefixes of the two records.
 *   SM2 Merge: `liveStep` over cursors, newest first, yields each key once,
 *       in strictly increasing order (strictly decreasing with `reverse`),
 *       with the value of the newest source that holds it, and no key whose
 *       newest version is a tombstone, whatever entries miss on the way, and
 *       with the compares skipping the bytes `bounds` share.
 *
 * Bounds (exhaustive):
 *   SM1: the 15 keys of length 0 to 3 over {00, ff} plus 4 keys that share
 *       a 6-byte prefix, written as runs of every block target in
 *       {1, 40, 32 KiB} (one key per block, a few, all), every ordered
 *       pair, every `from` in range, three compares per pair.
 *   SM2: every assignment of {absent, put, delete} to 4 memtable-row
 *       sources x 3 keys (531441), and to 5 x 2, each forward and backward,
 *       each with no miss, a miss on every entry, and a miss on every other
 *       entry; over 3 keys with a prefix relation and no bounds, and 3 keys
 *       that share one byte read with bounds whose shared byte the compares
 *       skip. Then every assignment over 3 sources x 3 keys with the first
 *       and last sources real cold runs (records compared in place).
 */
import { compareBytes, viewOf } from "../../../src/bytes.js";
import { compareEntries, Miss, untilHit, valueOf, type LayerCursor, type LayerEntry, type ScanBounds } from "../../../src/store/cursor.js";
import { NO_MARKS } from "../../../src/store/marks.js";
import { liveStep } from "../../../src/store/read.js";
import { DEFAULT_CACHE_BYTES, PageCache } from "../../../src/store/page-cache.js";
import { asSeq } from "../../../src/seq.js";
import { blockBytes, decodeIndex, RecordWalker, type SstEntry } from "../../../src/store/sst.js";
import { encodeSstRef, sstRunEnd } from "../../../tests/oracle/sst-ref.js";
import { readerOfBytes } from "../../../tests/runs.js";

const hex = (k: Uint8Array) => `[${[...k].map((b) => b.toString(16).padStart(2, "0")).join(" ")}]`;
const sign = (n: number) => (n < 0 ? -1 : n > 0 ? 1 : 0);

function fail(msg: string): never {
  console.error(`VIOLATION ${msg}`);
  process.exit(1);
}

function shared(a: Uint8Array, b: Uint8Array): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

type Sample = { readonly key: Uint8Array; readonly prefixLen: number; readonly fresh: () => LayerEntry };

/** Run records of `keys` in blocks of about `target` bytes, with a fresh uncompared BlockEntry factory for each record. */
function blockSamples(keys: readonly Uint8Array[], target: number): Sample[] {
  const entries: SstEntry[] = keys.map((key, i) => ({ kind: i % 3 === 2 ? "del" : "put", key, value: Uint8Array.of(i), seq: asSeq(i + 1) }) as SstEntry);
  const body = encodeSstRef(entries, target);
  const index = decodeIndex(sstRunEnd(body).index, body.length);
  const view = viewOf(body);
  const out: Sample[] = [];
  for (let b = 0; b < index.sepEnd.length; b++) {
    const start = index.blockStart[b]!;
    const bb = blockBytes(body, view, start, index.blockStart[b + 1]! - start);
    const w = new RecordWalker(bb);
    const prefixLen = w.prefixLen;
    for (let i = 0; i < w.count; i++) {
      w.next();
      const key = w.inPlace().key;
      const rec = i;
      out.push({
        key,
        prefixLen,
        fresh: () => {
          const rw = new RecordWalker(bb);
          for (let j = 0; j <= rec; j++) rw.next();
          return rw.inPlace();
        },
      });
    }
  }
  return out;
}

/** `b` as a merge may hold it: never compared, compared once (the next compare copies its key), or with its key copied. */
const STATES: ((b: Sample, a: Sample) => LayerEntry)[] = [
  (b) => b.fresh(),
  (b, a) => {
    const c = b.fresh();
    compareEntries(a.fresh(), c, 0);
    return c;
  },
  (b) => {
    const c = b.fresh();
    void c.key;
    return c;
  },
];

async function sm1(): Promise<number> {
  const short: Uint8Array[] = [new Uint8Array(0)];
  for (let n = 1, layer = [new Uint8Array(0)]; n <= 3; n++) {
    layer = layer.flatMap((k) => [Uint8Array.of(...k, 0), Uint8Array.of(...k, 0xff)]);
    short.push(...layer);
  }
  const long = [Uint8Array.of(9, 9, 9, 9, 9, 9), Uint8Array.of(9, 9, 9, 9, 9, 9, 0), Uint8Array.of(9, 9, 9, 9, 9, 9, 1), Uint8Array.of(9, 9, 9, 9, 9, 10)];
  const keys = [...short, ...long].sort(compareBytes);
  // The same keys from runs whose blocks hold one key (prefix = the key), a few, or all of them, and as memtable rows.
  const all: Sample[] = [
    ...blockSamples(keys, 1),
    ...blockSamples(keys, 40),
    ...blockSamples(keys, 32 * 1024),
    ...keys.map((key) => {
      const row: LayerEntry = { key: key.slice(), seq: asSeq(1), kind: "put", value: key };
      return { key: row.key, prefixLen: -1, fresh: () => row };
    }),
  ];
  const prefixes = new Set(all.map((e) => e.prefixLen));
  if (prefixes.size < 4) fail(`SM1 BlockCompare: model too weak, block prefixes of only ${[...prefixes].join(", ")} bytes`);
  let n = 0;
  for (const a0 of all) {
    for (const b0 of all) {
      const want = sign(compareBytes(a0.key, b0.key));
      const upTo = shared(a0.key, b0.key);
      for (const [si, state] of STATES.entries()) {
        for (let from = 0; from <= upTo; from++) {
          const a = a0.fresh();
          const b = state(b0, a0);
          n++;
          const got = sign(compareEntries(a, b, from));
          if (got !== want) fail(`SM1 BlockCompare: ${hex(a0.key)} vs ${hex(b0.key)} from ${from}, state ${si}: got ${got}, want ${want}`);
        }
      }
    }
  }
  return n;
}

type Cell = 0 | 1 | 2;

/** A cursor over `entries` that misses the first time it is asked for each position `cold` names. */
function cursorOf(entries: readonly LayerEntry[], cold: (i: number) => boolean): LayerCursor {
  let at = 0;
  const loaded = new Set<number>();
  return {
    peek() {
      if (at < entries.length && cold(at) && !loaded.has(at)) {
        const position = at;
        return new Miss(Promise.resolve().then(() => (loaded.add(position), [])));
      }
      return entries[at];
    },
    next() {
      at++;
    },
  };
}

function rowsOf(cells: readonly Cell[], keys: readonly Uint8Array[], source: number, reverse: boolean): LayerEntry[] {
  const out: LayerEntry[] = [];
  cells.forEach((c, i) => {
    if (c === 1) out.push({ key: keys[i]!, kind: "put", value: Uint8Array.of(source, i), seq: asSeq(1) });
    else if (c === 2) out.push({ key: keys[i]!, kind: "del", seq: asSeq(1) });
  });
  return reverse ? out.reverse() : out;
}

function expected(grid: readonly (readonly Cell[])[], nkeys: number, reverse: boolean): string[] {
  const want: string[] = [];
  for (let k = 0; k < nkeys; k++) {
    const s = grid.findIndex((cells) => cells[k] !== 0);
    if (s >= 0 && grid[s]![k] === 1) want.push(`${k}:${s}`);
  }
  return reverse ? want.reverse() : want;
}

async function collect(cursors: LayerCursor[], keys: readonly Uint8Array[], reverse: boolean, bounds: ScanBounds | undefined): Promise<string[]> {
  const step = liveStep(cursors, NO_MARKS, bounds, reverse);
  const got: string[] = [];
  let prev: Uint8Array | undefined;
  for (;;) {
    let e = step();
    if (e instanceof Miss) e = await untilHit(step, e);
    if (!e) break;
    if (prev && sign(compareBytes(e.key, prev)) !== (reverse ? -1 : 1)) fail(`SM2 Merge: ${hex(e.key)} after ${hex(prev)}, ${reverse ? "backward" : "forward"}`);
    prev = e.key;
    const v = valueOf(e);
    got.push(`${keys.findIndex((k) => compareBytes(k, e.key) === 0)}:${v[0]}`);
  }
  if (step() !== undefined) fail("SM2 Merge: a step after the end yields");
  return got;
}

function* grids(sources: number, nkeys: number): Generator<Cell[][]> {
  const cells = sources * nkeys;
  for (let code = 0; code < 3 ** cells; code++) {
    const grid: Cell[][] = [];
    let c = code;
    for (let s = 0; s < sources; s++) {
      const row: Cell[] = [];
      for (let k = 0; k < nkeys; k++) {
        row.push((c % 3) as Cell);
        c = Math.floor(c / 3);
      }
      grid.push(row);
    }
    yield grid;
  }
}

const KEY_SETS: { keys: Uint8Array[]; bounds?: ScanBounds }[] = [
  { keys: [new Uint8Array(0), Uint8Array.of(0), Uint8Array.of(0, 0)] },
  { keys: [Uint8Array.of(0x70, 0), Uint8Array.of(0x70, 0, 5), Uint8Array.of(0x70, 1)], bounds: { start: Uint8Array.of(0x70, 0), endExclusive: Uint8Array.of(0x70, 2) } },
];

const MISSES: ((i: number) => boolean)[] = [() => false, () => true, (i) => i % 2 === 0];

async function sm2Rows(sources: number, nkeys: number): Promise<number> {
  let n = 0;
  for (const { keys: all, bounds } of KEY_SETS) {
    const keys = all.slice(0, nkeys);
    for (const grid of grids(sources, nkeys)) {
      for (const reverse of [false, true]) {
        const want = expected(grid, nkeys, reverse);
        for (const [mi, cold] of MISSES.entries()) {
          n++;
          const got = await collect(grid.map((cells, s) => cursorOf(rowsOf(cells, keys, s, reverse), cold)), keys, reverse, bounds);
          if (got.join() !== want.join()) fail(`SM2 Merge: grid ${JSON.stringify(grid)} ${reverse ? "backward" : "forward"} misses #${mi}: got ${got.join(" ")}, want ${want.join(" ")}`);
        }
      }
    }
  }
  return n;
}

/** Sources 0 and 2 are cold runs, read in place; source 1 is memtable rows. */
async function sm2Runs(): Promise<number> {
  let n = 0;
  for (const { keys, bounds } of KEY_SETS) {
    for (const grid of grids(3, 3)) {
      for (const reverse of [false, true]) {
        const cursors = grid.map((cells, s) => {
          if (s === 1) return cursorOf(rowsOf(cells, keys, s, reverse), (i) => i === 0);
          const entries = rowsOf(cells, keys, s, false).map((e) => ({ ...e, value: e.kind === "put" ? valueOf(e) : undefined }) as SstEntry);
          if (entries.length === 0) return cursorOf([], () => false);
          return readerOfBytes(encodeSstRef(entries, s === 0 ? 1 : 32 * 1024), new PageCache(DEFAULT_CACHE_BYTES)).cursor(bounds, reverse);
        });
        n++;
        const got = await collect(cursors, keys, reverse, bounds);
        const want = expected(grid, 3, reverse);
        if (got.join() !== want.join()) fail(`SM2 Merge (runs): grid ${JSON.stringify(grid)} ${reverse ? "backward" : "forward"}: got ${got.join(" ")}, want ${want.join(" ")}`);
      }
    }
  }
  return n;
}

const started = Date.now();
const compares = await sm1();
console.log(`SM1 BlockCompare: ${compares} compares`);
const merges = (await sm2Rows(4, 3)) + (await sm2Rows(5, 2));
console.log(`SM2 Merge: ${merges} merges of memtable rows`);
const runMerges = await sm2Runs();
console.log(`SM2 Merge: ${runMerges} merges with cold runs`);
console.log(`scan-merge: SM1-SM2 hold (${((Date.now() - started) / 1000).toFixed(1)} s)`);
