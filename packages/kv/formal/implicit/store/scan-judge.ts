/**
 * SJ1-SJ4: how a scan routes through a level and judges what it finds.
 *
 *   SJ1 CoversRun: a run that `coversRun` lets a scan pass over unread holds
 *       no version the scan could yield: every key inside the run's range and
 *       the scan's bounds has a mark with `through` at or past the run's
 *       `marksThrough`, so each of its versions is covered.
 *   SJ2 MarksIn: the marks `marksIn` keeps for a scan judge every key inside
 *       the bounds as all the marks do (`throughAt` is the same).
 *   SJ3 BoundsPrefix: every key inside `[start, endExclusive)` starts with the
 *       `sharedPrefix` of the two bounds, so a merge may skip those bytes.
 *   SJ4 Level: over disjoint sorted runs, `RunLevel.get` finds exactly the
 *       key a run holds, and `RunLevel.cursor(bounds, reverse, marks)`
 *       yields the held keys inside the bounds in order (reversed backward),
 *       less only versions the marks cover.
 *
 * SJ1-SJ3 depend on keys only through their order against the bounds and
 * the mark ends, so probing every gap between those ends (below all, at
 * each, between each two, above all) covers every key of the same order
 * type: the bound below is a proof for any byte keys, given compareBytes is
 * a total order.
 *
 * Bounds (exhaustive): SJ1 every run range [lo, hi] and bounds over ends
 *   {01, 03, 05, 07} or none, up to two marks with start in {empty, ends}
 *   and end in {ends, none}, `through` and `marksThrough` in {1, 2}, probes
 *   {00..08}. SJ2 the same marks and bounds. SJ3 every pair of keys of
 *   length 0 to 3 over {00, 01, ff} and every key of length 0 to 4 over the
 *   same bytes. SJ4 every split of keys {01..04} into up to 3 runs in key
 *   order, each run at `marksThrough` 1 or 2, every bounds over {00..05} or
 *   none, both directions, no mark or one mark over {empty, 01..05} x
 *   {01..05, none} x through {1, 2}.
 */
import { compareBytes, sharedPrefix } from "../../../src/bytes.js";
import { bloomHash } from "../../../src/store/bloom.js";
import { Miss, untilHit, type LayerCursor, type ScanBounds } from "../../../src/store/cursor.js";
import { coversRun, NO_MARKS, throughAt, type Mark, type Marks } from "../../../src/store/marks.js";
import { DEFAULT_CACHE_BYTES, PageCache } from "../../../src/store/page-cache.js";
import { liveStep, RunLevel } from "../../../src/store/read.js";
import type { MemRow } from "../../../src/store/memtable.js";
import { SstReader } from "../../../src/store/sst-reader.js";
import type { SstEntry } from "../../../src/store/sst.js";
import { asSeq } from "../../../src/seq.js";
import { encodeSstRef, sstRunEnd } from "../../../tests/oracle/sst-ref.js";
import { bytesFile } from "../../../tests/runs.js";

function fail(msg: string): never {
  console.error(`VIOLATION ${msg}`);
  process.exit(1);
}

const k = (b: number) => Uint8Array.of(b);
const show = (x: Uint8Array | undefined) => (x === undefined ? "none" : `[${[...x].join(" ")}]`);
const showMark = (m: Mark) => `[${show(m.start)}, ${show(m.endExclusive)}) through ${m.through}`;
const inBounds = (key: Uint8Array, b: ScanBounds | undefined) =>
  (!b?.start || compareBytes(key, b.start) >= 0) && (!b?.endExclusive || compareBytes(key, b.endExclusive) < 0);

/** Every mark over the ends, through 1 or 2. */
function marksOver(starts: readonly Uint8Array[], ends: readonly (Uint8Array | undefined)[]): Mark[] {
  const out: Mark[] = [];
  for (const start of starts) {
    for (const endExclusive of ends) {
      if (endExclusive && compareBytes(endExclusive, start) <= 0) continue;
      for (const through of [1, 2]) out.push({ start, ...(endExclusive ? { endExclusive } : {}), through: asSeq(through), at: asSeq(through + 1) });
    }
  }
  return out;
}

function sj1(): number {
  const ends = [1, 3, 5, 7].map(k);
  const probes = [0, 1, 2, 3, 4, 5, 6, 7, 8].map(k);
  const marks = marksOver([new Uint8Array(0), ...ends], [...ends, undefined]);
  const markSets: Marks[] = [[], ...marks.map((m) => [m]), ...marks.flatMap((a, i) => marks.slice(i + 1).map((b) => [a, b]))];
  const bounds: (ScanBounds | undefined)[] = [undefined];
  for (const start of [undefined, ...ends]) for (const endExclusive of [undefined, ...ends]) if (start || endExclusive) bounds.push({ start, endExclusive });
  let covers = 0;
  for (const lo of ends) {
    for (const hi of ends) {
      if (compareBytes(hi, lo) < 0) continue;
      for (const marksThrough of [1, 2]) {
        const run = { range: { smallest: lo, largest: hi }, marksThrough: asSeq(marksThrough) };
        for (const ms of markSets) {
          for (const b of bounds) {
            if (!coversRun(ms, run, b)) continue;
            covers++;
            for (const p of probes) {
              if (compareBytes(p, lo) < 0 || compareBytes(p, hi) > 0 || !inBounds(p, b)) continue;
              if (throughAt(ms, p) < marksThrough) {
                fail(`SJ1 CoversRun: run [${show(lo)}, ${show(hi)}] marksThrough ${marksThrough}, bounds ${show(b?.start)}..${show(b?.endExclusive)}, marks ${ms.map(showMark).join(" ")}: passed over, but key ${show(p)} is judged by through ${throughAt(ms, p)}`);
              }
            }
          }
        }
      }
    }
  }
  return covers;
}

/** `marksIn` is private to read.ts, so SJ2 runs it through `liveStep`: one source holds every probe inside the bounds, at seq 1 or 2. */
function sj2(): number {
  const ends = [1, 3, 5, 7].map(k);
  const probes = [0, 1, 2, 3, 4, 5, 6, 7, 8].map(k);
  const marks = marksOver([new Uint8Array(0), ...ends], [...ends, undefined]);
  const markSets: Marks[] = [[], ...marks.map((m) => [m]), ...marks.flatMap((a, i) => marks.slice(i + 1).map((b) => [a, b]))];
  let n = 0;
  for (const start of [undefined, ...ends]) {
    for (const endExclusive of [undefined, ...ends]) {
      const b = start || endExclusive ? { start, endExclusive } : undefined;
      for (const seq of [1, 2]) {
        const rows: MemRow[] = probes.filter((p) => inBounds(p, b)).map((key) => ({ key, seq: asSeq(seq), kind: "put", value: key }));
        for (const ms of markSets) {
          n++;
          let i = 0;
          const cursor: LayerCursor = { peek: () => rows[i], next: () => void i++ };
          const step = liveStep([cursor], ms, b);
          const got: number[] = [];
          for (let e = step(); e; e = step()) {
            if (e instanceof Miss) fail("SJ2 MarksIn: a row cursor missed");
            got.push(e.key[0]!);
          }
          const want = rows.filter((r) => r.seq > throughAt(ms, r.key)).map((r) => r.key[0]!);
          if (got.join() !== want.join()) fail(`SJ2 MarksIn: bounds ${show(start)}..${show(endExclusive)}, rows at seq ${seq}, marks ${ms.map(showMark).join(" ")}: yields ${got.join(" ")}, want ${want.join(" ")}`);
        }
      }
    }
  }
  return n;
}

function sj3(): number {
  const keys: Uint8Array[] = [new Uint8Array(0)];
  for (let n = 1, layer = [new Uint8Array(0)]; n <= 4; n++) {
    layer = layer.flatMap((x) => [0, 1, 0xff].map((b) => Uint8Array.of(...x, b)));
    keys.push(...layer);
  }
  const ends = keys.filter((x) => x.length <= 3);
  let n = 0;
  for (const start of ends) {
    for (const end of ends) {
      if (compareBytes(start, end) >= 0) continue;
      const p = sharedPrefix(start, end);
      for (const key of keys) {
        if (compareBytes(key, start) < 0 || compareBytes(key, end) >= 0) continue;
        n++;
        if (key.length < p || key.some((b, i) => i < p && b !== start[i])) fail(`SJ3 BoundsPrefix: ${show(key)} inside ${show(start)}..${show(end)} does not start with their ${p} shared bytes`);
      }
    }
  }
  return n;
}

async function drain(c: LayerCursor): Promise<{ key: number; seq: number }[]> {
  const out: { key: number; seq: number }[] = [];
  for (;;) {
    const e = await untilHit(() => c.peek());
    if (!e) return out;
    out.push({ key: e.key[0]!, seq: e.seq });
    c.next();
  }
}

async function sj4(): Promise<{ layouts: number; scans: number; passed: number }> {
  const KEYS = [1, 2, 3, 4];
  const probes = [0, 1, 2, 3, 4, 5].map(k);
  const ends: (Uint8Array | undefined)[] = [undefined, ...probes];
  const marks: Marks[] = [[], ...marksOver([new Uint8Array(0), ...[1, 2, 3, 4, 5].map(k)], [...[1, 2, 3, 4, 5].map(k), undefined]).map((m) => [m])];
  let layouts = 0;
  let scans = 0;
  let passed = 0;
  // owner[i] is the run that holds key i (0 none), never lower than the owner of a smaller key: runs in key order, disjoint.
  for (let code = 0; code < 4 ** KEYS.length; code++) {
    const owner = KEYS.map((_, i) => Math.floor(code / 4 ** i) % 4);
    const used = owner.filter((o) => o > 0);
    if (used.some((o, i) => i > 0 && o < used[i - 1]!)) continue;
    const runIds = [...new Set(used)];
    for (let mtCode = 0; mtCode < 2 ** runIds.length; mtCode++) {
      layouts++;
      const runs = runIds.map((id, j) => ({ id, mt: (mtCode >> j) & 1 ? 2 : 1, keys: KEYS.filter((_, i) => owner[i] === id) }));
      const cache = new PageCache(DEFAULT_CACHE_BYTES);
      const readers = runs.map((r) => {
        const entries: SstEntry[] = r.keys.map((key) => ({ kind: "put", key: k(key), value: k(key), seq: asSeq(r.mt) }));
        const buf = encodeSstRef(entries, key8(r.keys.length));
        return new SstReader(bytesFile(buf), cache, { ...sstRunEnd(buf), marksThrough: asSeq(r.mt) });
      });
      const level = new RunLevel(readers);
      await drain(level.cursor(undefined, false, NO_MARKS));
      const held = new Map<number, number>();
      for (const r of runs) for (const key of r.keys) held.set(key, r.mt);
      for (const p of probes) {
        const hit = await untilHit(() => level.get(p, bloomHash(p)));
        if ((hit !== undefined) !== held.has(p[0]!)) fail(`SJ4 Level: get ${show(p)} over ${JSON.stringify(runs)} found ${hit !== undefined}`);
      }
      for (const start of ends) {
        for (const endExclusive of ends) {
          const b = start || endExclusive ? { start, endExclusive } : undefined;
          for (const reverse of [false, true]) {
            const want = [...held].filter(([key]) => inBounds(k(key), b)).sort((x, y) => x[0] - y[0]);
            if (reverse) want.reverse();
            for (const ms of marks) {
              scans++;
              const got = await drain(level.cursor(b, reverse, ms));
              // The cursor may pass over versions a mark covers, and must keep every other.
              const live = want.filter(([key, seq]) => seq > throughAt(ms, k(key)));
              const label = () => `${JSON.stringify(runs)} bounds ${show(start)}..${show(endExclusive)} ${reverse ? "backward" : "forward"} marks ${ms.map(showMark).join(" ")}`;
              let i = 0;
              for (const e of got) {
                while (i < want.length && want[i]![0] !== e.key) i++;
                if (i === want.length) fail(`SJ4 Level: ${label()} yields ${e.key} out of order or outside the bounds: got ${got.map((x) => x.key).join(" ")}`);
                i++;
              }
              for (const [key] of live) if (!got.some((e) => e.key === key)) fail(`SJ4 Level: ${label()} drops live key ${key}: got ${got.map((x) => x.key).join(" ")}`);
              if (got.length < want.length) passed++;
            }
          }
        }
      }
    }
  }
  if (passed === 0) fail("SJ4 Level: model too weak, no scan passed over a covered run");
  return { layouts, scans, passed };
}

/** A block target that puts one key per block for a run of `n >= 2` keys, so a level holds several blocks. */
function key8(n: number): number {
  return n > 2 ? 1 : 32 * 1024;
}

const started = Date.now();
console.log(`SJ1 CoversRun: ${sj1()} pass-overs checked`);
console.log(`SJ2 MarksIn: ${sj2()} scans judged`);
console.log(`SJ3 BoundsPrefix: ${sj3()} keys inside bounds`);
const { layouts, scans, passed } = await sj4();
console.log(`SJ4 Level: ${layouts} layouts, ${scans} scans, ${passed} passed over a covered run`);
console.log(`scan-judge: SJ1-SJ4 hold (${((Date.now() - started) / 1000).toFixed(1)} s)`);
