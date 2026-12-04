/**
 * VS1: `scanStep` (src/view.ts) applies `offset` and `limit` in scan order,
 * over the merge of the memtable and a cold run, also when entries miss on
 * the way and with `valueContains`: it yields entries [offset, offset +
 * limit) of the scan the same range gives with neither, forward and
 * backward, and `countOf` counts the same entries. A limit or offset that is
 * not a whole number of at least 0 throws ConstraintError.
 *
 * Bound (exhaustive): keys 0..4, each absent, a memtable put, a run put, or
 * a memtable delete over a run put; values that match the pattern for even
 * keys; limit and offset each in {0..6, Infinity, none}; both directions;
 * with and without valueContains; every run read through a cold cache so
 * the first read of each block misses. Then the refused limits and offsets
 * -1, 0.5, NaN and -Infinity.
 *
 *   npx tsx formal/implicit/store/view-scan.ts
 */
import "../../../src/testing.js";
import { ConstraintError } from "../../../src/errors.js";
import { Miss, untilHit } from "../../../src/store/cursor.js";
import { preloadEngine } from "../../../src/store/engine.js";
import { NO_MARKS } from "../../../src/store/marks.js";
import { Memtable, type LargeOf } from "../../../src/store/memtable.js";
import { DEFAULT_CACHE_BYTES, PageCache } from "../../../src/store/page-cache.js";
import { countOf, runLevels, type ScanStep } from "../../../src/store/read.js";
import { SstReader } from "../../../src/store/sst-reader.js";
import type { SstEntry } from "../../../src/store/sst.js";
import { asSeq } from "../../../src/seq.js";
import { scanStep } from "../../../src/view.js";
import type { ResolvedOp } from "../../../src/check.js";
import { encodeSstRef, sstRunEnd } from "../../../tests/oracle/sst-ref.js";
import { bytesFile } from "../../../tests/runs.js";

/** The tables here take no large put. */
const noLarge: LargeOf = () => {
  throw new Error("no large put");
};

function fail(msg: string): never {
  console.error(`VIOLATION ${msg}`);
  process.exit(1);
}

await preloadEngine();
const KEYS = 5;
const key = (i: number) => Uint8Array.of(0x30 + i);
const value = (i: number, src: number) => Uint8Array.of(i % 2 === 0 ? 0xaa : 0xbb, src, i);
const PATTERN = [Uint8Array.of(0xaa)];

async function drain(step: ScanStep): Promise<number[]> {
  const out: number[] = [];
  for (;;) {
    let e = step();
    if (e instanceof Miss) e = await untilHit(step, e);
    if (!e) return out;
    out.push(e.key[0]! - 0x30);
  }
}

const counts = [0, 1, 2, 3, 4, 5, 6, Number.POSITIVE_INFINITY, undefined];
let scans = 0;
for (let code = 0; code < 4 ** KEYS; code++) {
  const cells = Array.from({ length: KEYS }, (_, i) => Math.floor(code / 4 ** i) % 4);
  const mem = new Memtable(noLarge);
  const ops: ResolvedOp[] = [];
  const runEntries: SstEntry[] = [];
  cells.forEach((c, i) => {
    if (c === 1) ops.push({ type: "put", key: key(i), value: value(i, 0) } as ResolvedOp);
    if (c === 2 || c === 3) runEntries.push({ kind: "put", key: key(i), value: value(i, 1), seq: asSeq(1) });
    if (c === 3) ops.push({ type: "del", key: key(i) } as ResolvedOp);
  });
  mem.advanceTo(asSeq(1));
  mem.apply({ seq: asSeq(2), ops });
  const buf = runEntries.length > 0 ? encodeSstRef(runEntries, 1) : undefined;
  const levels = () => (buf ? runLevels([0], [new SstReader(bytesFile(buf), new PageCache(DEFAULT_CACHE_BYTES), { ...sstRunEnd(buf), marksThrough: asSeq(Number.POSITIVE_INFINITY) })]) : []);
  for (const reverse of [false, true]) {
    for (const valueContains of [undefined, PATTERN]) {
      const base = { reverse, ...(valueContains ? { valueContains } : {}) };
      const all = await drain(scanStep(mem.pin(), levels(), NO_MARKS, base));
      const want = cells
        .map((c, i) => (c === 1 || c === 2 ? i : -1))
        .filter((i) => i >= 0 && (!valueContains || i % 2 === 0));
      if (reverse) want.reverse();
      if (all.join() !== want.join()) fail(`VS1: cells ${cells} ${JSON.stringify(base)}: the scan yields ${all}, want ${want}`);
      for (const limit of counts) {
        for (const offset of counts) {
          const range = { ...base, ...(limit === undefined ? {} : { limit }), ...(offset === undefined ? {} : { offset }) };
          const from = Math.min(offset ?? 0, all.length);
          const page = all.slice(from, limit === undefined ? undefined : from + limit);
          const got = await drain(scanStep(mem.pin(), levels(), NO_MARKS, range));
          scans++;
          const label = () => `cells ${cells} reverse ${reverse} valueContains ${!!valueContains} limit ${limit} offset ${offset}`;
          if (got.join() !== page.join()) fail(`VS1: ${label()}: yields ${got}, want ${page}`);
          const n = await countOf(scanStep(mem.pin(), levels(), NO_MARKS, range));
          if (n !== page.length) fail(`VS1: ${label()}: count ${n}, want ${page.length}`);
        }
      }
    }
  }
}
for (const bad of [-1, 0.5, Number.NaN, Number.NEGATIVE_INFINITY]) {
  for (const field of ["limit", "offset"]) {
    try {
      scanStep(new Memtable(noLarge), [], NO_MARKS, { [field]: bad });
      fail(`VS1: ${field} ${bad} was accepted`);
    } catch (err) {
      if (!(err instanceof ConstraintError)) fail(`VS1: ${field} ${bad} threw ${String(err)}, not ConstraintError`);
    }
  }
}
console.log(`view-scan: VS1 holds over ${scans} scans`);
