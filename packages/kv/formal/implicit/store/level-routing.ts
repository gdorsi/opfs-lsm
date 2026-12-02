/**
 * RL1-RL2: how a `RunLevel` picks runs since it routes with `lowerBoundKeys`
 * over each run's largest key. `SstReader.get` no longer checks the key
 * against the run's range: it relies on the level asking only the run whose
 * range holds the key. The real RunLevel, over stub readers that record
 * every call (S-GET in formats/sst-run.ts covers the real reader).
 *
 *   RL1 Get: `level.get(key, hash)` asks exactly the run whose
 *       [smallest, largest] holds `key`, with the same hash, and returns
 *       its answer; no run when none holds it. A run with no range is never
 *       asked.
 *   RL2 Scan: `level.cursor(bounds, reverse, NO_MARKS)` opens exactly the runs whose
 *       range meets [start, endExclusive), in key order forward and in
 *       reverse key order backward, each once, and yields every held key
 *       inside the bounds in that order.
 *
 * Bounds (exhaustive): keys {00, 00 00, 00 FF, 01 01 00, 01 01 01, 01 01 FF,
 * FF, FF FF}, which share prefixes of 1 and 2 bytes; every layout of up to 3
 * disjoint runs, each run an interval of those keys, alone and with a
 * rangeless run among them; probes and bounds over the keys and the gaps
 * between them {empty, 00 00 00, 01, 01 01, 01 01 01 00, 01 02, FE, FF FF FF},
 * every pair or none, both directions.
 *
 *   npx tsx formal/implicit/store/level-routing.ts
 */
import { compareBytes } from "../../../src/bytes.js";
import { Miss, type LayerCursor, type LayerEntry, type ScanBounds } from "../../../src/store/cursor.js";
import { NO_MARKS } from "../../../src/store/marks.js";
import { RunLevel } from "../../../src/store/read.js";
import type { SstReader } from "../../../src/store/sst-reader.js";

function fail(msg: string): never {
  console.error(`VIOLATION ${msg}`);
  process.exit(1);
}

const b = (...x: number[]) => Uint8Array.from(x);
const show = (x: Uint8Array | undefined) => (x === undefined ? "none" : `[${[...x].map((v) => v.toString(16).padStart(2, "0")).join(" ")}]`);
const KEYS = [b(0), b(0, 0), b(0, 0xff), b(1, 1, 0), b(1, 1, 1), b(1, 1, 0xff), b(0xff), b(0xff, 0xff)];
const GAPS = [b(), b(0, 0, 0), b(1), b(1, 1), b(1, 1, 1, 0), b(1, 2), b(0xfe), b(0xff, 0xff, 0xff)];
const PROBES = [...KEYS, ...GAPS].sort(compareBytes);
for (let i = 1; i < KEYS.length; i++) if (compareBytes(KEYS[i - 1]!, KEYS[i]!) >= 0) fail("KEYS not sorted");

type Stub = { id: number; keys: Uint8Array[]; range: { smallest: Uint8Array; largest: Uint8Array } | undefined };
type Calls = { gets: { id: number; hash: number | undefined }[]; opens: number[] };

function reader(stub: Stub, calls: Calls): SstReader {
  const answer = { from: stub.id };
  return {
    range: stub.range,
    marksThrough: Number.POSITIVE_INFINITY,
    get(_key: Uint8Array, hash?: number) {
      calls.gets.push({ id: stub.id, hash });
      return answer;
    },
    cursor(bounds: ScanBounds | undefined, reverse: boolean): LayerCursor {
      calls.opens.push(stub.id);
      const held = stub.keys.filter((k) => inBounds(k, bounds));
      if (reverse) held.reverse();
      let i = 0;
      return {
        peek: () => (i < held.length ? ({ kind: "put", key: held[i]!, value: b(), seq: 1 } as unknown as LayerEntry) : undefined),
        next: () => void i++,
      };
    },
  } as unknown as SstReader;
}

const inBounds = (k: Uint8Array, bounds: ScanBounds | undefined) =>
  (!bounds?.start || compareBytes(k, bounds.start) >= 0) && (!bounds?.endExclusive || compareBytes(k, bounds.endExclusive) < 0);
const meets = (s: Stub, bounds: ScanBounds | undefined) =>
  !!s.range && (!bounds?.start || compareBytes(s.range.largest, bounds.start) >= 0) && (!bounds?.endExclusive || compareBytes(s.range.smallest, bounds.endExclusive) < 0);

/** Every list of up to 3 disjoint intervals [a, b] of KEYS indices, in key order. */
function layouts(): [number, number][][] {
  const out: [number, number][][] = [[]];
  const grow = (from: number, acc: [number, number][]) => {
    if (acc.length === 3) return;
    for (let a = from; a < KEYS.length; a++) {
      for (let z = a; z < KEYS.length; z++) {
        const next: [number, number][] = [...acc, [a, z]];
        out.push(next);
        grow(z + 1, next);
      }
    }
  };
  grow(0, []);
  return out;
}

let levels = 0;
let gets = 0;
let scans = 0;
let opened = 0;
for (const layout of layouts()) {
  for (const rangeless of [false, true]) {
    const stubs: Stub[] = layout.map(([a, z], id) => ({ id, keys: KEYS.slice(a, z + 1), range: { smallest: KEYS[a]!, largest: KEYS[z]! } }));
    if (rangeless) stubs.splice(Math.min(1, stubs.length), 0, { id: 99, keys: [], range: undefined });
    const calls: Calls = { gets: [], opens: [] };
    const level = new RunLevel(stubs.map((s) => reader(s, calls)));
    const ranged = stubs.filter((s) => s.range);
    levels++;
    const label = () => `runs ${ranged.map((s) => `${show(s.range!.smallest)}..${show(s.range!.largest)}`).join(", ")}${rangeless ? " + rangeless" : ""}`;

    for (const key of PROBES) {
      calls.gets.length = 0;
      const got = level.get(key, 7) as unknown;
      const owner = ranged.find((s) => compareBytes(s.range!.smallest, key) <= 0 && compareBytes(key, s.range!.largest) <= 0);
      const asked = calls.gets.map((g) => g.id);
      if (JSON.stringify(asked) !== JSON.stringify(owner ? [owner.id] : [])) fail(`RL1 Get: ${label()}: get ${show(key)} asked runs ${JSON.stringify(asked)}, want ${owner ? owner.id : "none"}`);
      if (owner && (calls.gets[0]!.hash !== 7 || (got as { from: number }).from !== owner.id)) fail(`RL1 Get: ${label()}: get ${show(key)} lost the hash or the answer`);
      if (!owner && got !== undefined) fail(`RL1 Get: ${label()}: get ${show(key)} answered with no run`);
      gets++;
    }

    for (const start of [undefined, ...PROBES]) {
      for (const endExclusive of [undefined, ...PROBES]) {
        const bounds = start || endExclusive ? { start, endExclusive } : undefined;
        for (const reverse of [false, true]) {
          calls.opens.length = 0;
          const cur = level.cursor(bounds, reverse, NO_MARKS);
          const keys: Uint8Array[] = [];
          for (let e = cur.peek(); e; e = cur.peek()) {
            if (e instanceof Miss) fail("RL2 Scan: a stub missed");
            keys.push(e.key);
            cur.next();
          }
          const wantRuns = ranged.filter((s) => meets(s, bounds)).map((s) => s.id);
          if (reverse) wantRuns.reverse();
          const what = () => `${label()}: bounds ${show(start)}..${show(endExclusive)} ${reverse ? "backward" : "forward"}`;
          if (JSON.stringify(calls.opens) !== JSON.stringify(wantRuns)) fail(`RL2 Scan: ${what()} opened ${JSON.stringify(calls.opens)}, want ${JSON.stringify(wantRuns)}`);
          const wantKeys = ranged.flatMap((s) => s.keys).filter((k) => inBounds(k, bounds));
          if (reverse) wantKeys.reverse();
          if (keys.map(show).join() !== wantKeys.map(show).join()) fail(`RL2 Scan: ${what()} yielded ${keys.map(show).join(" ")}, want ${wantKeys.map(show).join(" ")}`);
          opened += calls.opens.length;
          scans++;
        }
      }
    }
  }
}
console.log(`RL1 Get: ${levels} levels, ${gets} gets`);
console.log(`RL2 Scan: ${scans} scans, ${opened} runs opened`);
console.log("level-routing: RL1-RL2 hold");
