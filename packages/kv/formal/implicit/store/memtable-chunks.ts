/**
 * MT1-MT3: the searches and the chunk layout every memtable read relies on.
 *
 *   MT1 LowerBound: `lowerBoundKeys`, the binary search that skips the bytes
 *       both bounds share with the key, returns the naive lower bound for
 *       every sorted array of distinct keys and every key.
 *   MT2 Layout: on every chunk layout the memtable can reach (first keys
 *       strictly increasing from the empty key, each row of chunk i at or
 *       past first key i and below first key i+1, every chunk but the first
 *       non-empty, a first key that may sit below its chunk's first row once
 *       a range delete cut it), `get` finds exactly the rows held, and
 *       `range(bounds)` read forward, backward and by its own `get` holds
 *       exactly the rows inside `[start, endExclusive)`.
 *   MT3 Structure: after every write, range delete, generation install, pin
 *       and range of the real Memtable, the layout keeps the MT2 shape, no
 *       chunk passes 1024 rows, `bytes` is the sum of its rows' sizes, the
 *       held marks are in `at` order inside (ingestedThrough, appliedThrough],
 *       no held mark covers a row, and every read matches a sorted-map model.
 *   MT4 Deferred: a write leaves its rows unsorted until a read touches their
 *       group. With reads between writes few and narrow, every read of the
 *       live table and of a pin, taken at any time and read at any later one,
 *       matches the sorted-map model of its moment, over key layouts that
 *       keep rows unsorted and one that makes too many groups for it.
 *
 * Bounds: MT1 exhaustive over every sorted array of up to 4 distinct keys and
 * every query key, keys of length 0 to 3 over bytes {00, 7f, ff} (40 keys).
 * MT2 exhaustive over every layout of up to 4 chunks over the 7 keys of length
 * 0 to 2 over {00, ff}, every (start, endExclusive) pair of those keys or
 * none. MT3 a fast-check property (evidence) whose records carry up to 800
 * ops, so chunks split. MT4 a fast-check property (evidence) of up to 60
 * steps over 8 groups, 5,000 groups, and keys shorter than a group's bytes.
 */
import fc from "fast-check";
import { compareBytes } from "../../../src/bytes.js";
import { ROW_OVERHEAD, type ResolvedOp } from "../../../src/check.js";
import { lowerBoundKeys, type ScanBounds } from "../../../src/store/cursor.js";
import { throughAt } from "../../../src/store/marks.js";
import { Memtable, watchMemtables, type MemRange, type MemRow } from "../../../src/store/memtable.js";
import { asSeq } from "../../../src/seq.js";
import { noLarge } from "../../../tests/runs.js";

const hex = (k: Uint8Array | undefined) => (k === undefined ? "none" : `[${[...k].map((b) => b.toString(16).padStart(2, "0")).join(" ")}]`);

function fail(msg: string): never {
  console.error(`VIOLATION ${msg}`);
  process.exit(1);
}

/** Every key of length 0..maxLen over `alphabet`, sorted. */
function domain(alphabet: readonly number[], maxLen: number): Uint8Array[] {
  const out: Uint8Array[] = [new Uint8Array(0)];
  let layer: Uint8Array[] = [new Uint8Array(0)];
  for (let n = 1; n <= maxLen; n++) {
    layer = layer.flatMap((k) => alphabet.map((b) => Uint8Array.of(...k, b)));
    out.push(...layer);
  }
  return out.sort(compareBytes);
}

function* subsets<T>(items: readonly T[], max: number, from = 0, acc: T[] = []): Generator<T[]> {
  yield acc;
  if (acc.length === max) return;
  for (let i = from; i < items.length; i++) yield* subsets(items, max, i + 1, [...acc, items[i]!]);
}

function mt1(): number {
  const keys = domain([0x00, 0x7f, 0xff], 3);
  let n = 0;
  for (const arr of subsets(keys, 4)) {
    const entries = arr.map((key) => ({ key }));
    for (const q of keys) {
      let want = 0;
      while (want < arr.length && compareBytes(arr[want]!, q) < 0) want++;
      const got = lowerBoundKeys(entries, q);
      n++;
      if (got !== want) fail(`MT1 LowerBound: keys ${arr.map(hex).join(" ")}, key ${hex(q)}: got ${got}, want ${want}`);
    }
  }
  return n;
}

const row = (key: Uint8Array): MemRow => ({ key, seq: asSeq(1), kind: "put", value: key });

type Internals = { chunks: MemRow[][]; firsts: Uint8Array[]; owned: boolean[]; live: number };
const snapshots = new WeakMap<Memtable, () => readonly [MemRow[][], Uint8Array[], boolean[]]>();
watchMemtables((m, snap) => snapshots.set(m, snap));
const internals = (m: Memtable): Internals => {
  const [chunks, firsts, owned] = snapshots.get(m)!();
  return { chunks, firsts, owned, live: m.bytes };
};

function drain(r: MemRange, reverse: boolean): Uint8Array[] {
  const c = r.cursor(reverse);
  const out: Uint8Array[] = [];
  for (let e = c.peek(); e; e = c.peek()) {
    if (!("key" in e)) fail("MT2 Layout: a memtable cursor missed");
    out.push(e.key);
    c.next();
  }
  return out;
}

const inside = (k: Uint8Array, b: ScanBounds) =>
  (!b.start || compareBytes(k, b.start) >= 0) && (!b.endExclusive || compareBytes(k, b.endExclusive) < 0);

function mt2(): { layouts: number; scans: number } {
  const keys = domain([0x00, 0xff], 2);
  const nonEmpty = keys.slice(1);
  let layouts = 0;
  let scans = 0;
  for (const split of subsets(nonEmpty, 3)) {
    const firsts = [new Uint8Array(0), ...split];
    // The keys each chunk may hold: at or past its first key, below the next one.
    const slots = firsts.map((f, i) => keys.filter((k) => compareBytes(k, f) >= 0 && (i + 1 === firsts.length || compareBytes(k, firsts[i + 1]!) < 0)));
    const all = slots.flat();
    for (let mask = 0; mask < 1 << all.length; mask++) {
      const held = all.filter((_, i) => mask & (1 << i));
      const chunks = slots.map((slot) => slot.filter((k) => held.includes(k)).map(row));
      if (chunks.some((c, i) => i > 0 && c.length === 0)) continue;
      layouts++;
      const m = new Memtable(noLarge);
      const inner = internals(m);
      inner.chunks.splice(0, inner.chunks.length, ...chunks);
      inner.firsts.splice(0, inner.firsts.length, ...firsts);
      inner.owned.splice(0, inner.owned.length, ...chunks.map(() => true));
      const shown = () => `firsts ${firsts.map(hex).join(" ")}, chunks ${chunks.map((c) => `{${c.map((r) => hex(r.key)).join(" ")}}`).join(" ")}`;
      for (const q of keys) {
        const got = m.get(q) !== undefined;
        if (got !== held.includes(q)) fail(`MT2 Layout: get ${hex(q)} is ${got} on ${shown()}`);
      }
      const bounds: (Uint8Array | undefined)[] = [undefined, ...keys];
      for (const start of bounds) {
        for (const endExclusive of bounds) {
          const b = { start, endExclusive };
          const want = held.filter((k) => inside(k, b));
          const r = m.range(start || endExclusive ? b : undefined);
          scans++;
          const fwd = drain(r, false);
          const back = drain(r, true);
          const label = () => `range ${hex(start)}..${hex(endExclusive)} on ${shown()}`;
          if (fwd.length !== want.length || fwd.some((k, i) => compareBytes(k, want[i]!) !== 0)) fail(`MT2 Layout: ${label()} reads ${fwd.map(hex).join(" ")}, want ${want.map(hex).join(" ")}`);
          if (back.length !== want.length || back.some((k, i) => compareBytes(k, want[want.length - 1 - i]!) !== 0)) fail(`MT2 Layout: ${label()} reads backward ${back.map(hex).join(" ")}`);
          for (const q of keys) {
            if (!inside(q, b)) continue;
            if ((r.get(q) !== undefined) !== want.some((k) => compareBytes(k, q) === 0)) fail(`MT2 Layout: ${label()}: its get ${hex(q)} disagrees`);
          }
        }
      }
    }
  }
  return { layouts, scans };
}

/** Throws with what broke: the layout or the sorted-map model. */
function shape(m: Memtable, model: Map<string, MemRow>, keySpace: readonly Uint8Array[]): void {
  const { chunks, firsts, owned, live } = internals(m);
  if (chunks.length === 0 || chunks.length !== firsts.length || chunks.length !== owned.length) throw new Error(`MT3: ${chunks.length} chunks, ${firsts.length} first keys, ${owned.length} owned flags`);
  if (firsts[0]!.length !== 0) throw new Error("MT3: chunk 0 does not start at the empty key");
  let bytes = 0;
  let prev: Uint8Array | undefined;
  for (const [i, rows] of chunks.entries()) {
    if (i > 0 && compareBytes(firsts[i - 1]!, firsts[i]!) >= 0) throw new Error(`MT3: first keys out of order at chunk ${i}`);
    if (i > 0 && rows.length === 0) throw new Error(`MT3: chunk ${i} is empty`);
    if (rows.length > 1024) throw new Error(`MT3: chunk ${i} holds ${rows.length} rows`);
    for (const r of rows) {
      if (prev && compareBytes(prev, r.key) >= 0) throw new Error(`MT3: rows out of order at ${hex(r.key)}`);
      if (compareBytes(r.key, firsts[i]!) < 0 || (i + 1 < firsts.length && compareBytes(r.key, firsts[i + 1]!) >= 0)) throw new Error(`MT3: row ${hex(r.key)} outside chunk ${i}`);
      if (r.seq <= throughAt(m.marks, r.key)) throw new Error(`MT3: row ${hex(r.key)} at seq ${r.seq} is covered by a held mark`);
      if (r.seq <= m.ingestedThrough || r.seq > m.appliedThrough) throw new Error(`MT3: row ${hex(r.key)} at seq ${r.seq} outside (${m.ingestedThrough}, ${m.appliedThrough}]`);
      bytes += ROW_OVERHEAD + r.key.byteLength + (r.value?.byteLength ?? 0);
      prev = r.key;
    }
  }
  if (bytes !== live || m.bytes !== live) throw new Error(`MT3: bytes reads ${m.bytes}, its rows hold ${bytes}`);
  for (const [i, mk] of m.marks.entries()) {
    if (i > 0 && mk.at < m.marks[i - 1]!.at) throw new Error("MT3: held marks out of at order");
    if (mk.at <= m.ingestedThrough || mk.at > m.appliedThrough) throw new Error(`MT3: held mark at ${mk.at} outside (${m.ingestedThrough}, ${m.appliedThrough}]`);
  }
  const want = [...model.values()].sort((a, b) => compareBytes(a.key, b.key));
  const got = chunks.flat();
  if (got.length !== want.length || got.some((r, i) => compareBytes(r.key, want[i]!.key) !== 0 || r.seq !== want[i]!.seq || r.kind !== want[i]!.kind)) {
    throw new Error(`MT3: holds ${got.length} rows, the model ${want.length}`);
  }
  for (const k of keySpace) {
    const a = m.get(k);
    const b = model.get(hex(k));
    if (a?.seq !== b?.seq || a?.kind !== b?.kind) throw new Error(`MT3: get ${hex(k)} reads seq ${a?.seq}, the model ${b?.seq}`);
  }
}

type Step =
  | { readonly t: "rec"; readonly ops: readonly ({ t: "put" | "del"; k: number } | { t: "dr"; a: number; b: number | undefined })[] }
  | { readonly t: "advance"; readonly back: number }
  | { readonly t: "pin" }
  | { readonly t: "range"; readonly a: number; readonly b: number };

let maxChunks = 0;
let checked = 0;

function mt3(seed: number, runs: number): void {
  const KEYS = 6000;
  // Two-byte keys, and a long shared prefix for a tenth of them.
  const keySpace = Array.from({ length: KEYS }, (_, i) => (i % 10 === 0 ? Uint8Array.of(7, 7, 7, 7, i >> 8, i & 0xff) : Uint8Array.of(i >> 8, i & 0xff))).sort(compareBytes);
  // Range deletes are rare and mostly short, so the table grows past a split.
  const opArb = fc.oneof(
    { weight: 60, arbitrary: fc.record({ t: fc.constant("put" as const), k: fc.nat(KEYS - 1) }) },
    { weight: 10, arbitrary: fc.record({ t: fc.constant("del" as const), k: fc.nat(KEYS - 1) }) },
    {
      weight: 1,
      arbitrary: fc
        .tuple(fc.nat(KEYS - 1), fc.oneof(fc.nat(40), fc.nat(KEYS)))
        .map(([a, n]) => ({ t: "dr" as const, a, b: a + n + 1 > KEYS - 1 ? undefined : a + n + 1 })),
    },
  );
  const stepArb: fc.Arbitrary<Step> = fc.oneof(
    { weight: 8, arbitrary: fc.record({ t: fc.constant("rec" as const), ops: fc.array(opArb, { minLength: 1, maxLength: 800, size: "max" }) }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant("advance" as const), back: fc.integer({ min: -3, max: 6 }) }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant("pin" as const) }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant("range" as const), a: fc.nat(KEYS - 1), b: fc.nat(KEYS) }) },
  );
  fc.assert(
    fc.property(fc.array(stepArb, { minLength: 5, maxLength: 40, size: "max" }), (steps) => {
      const m = new Memtable(noLarge);
      const model = new Map<string, MemRow>();
      let seq = 0;
      for (const s of steps) {
        if (s.t === "rec") {
          seq++;
          const ops: ResolvedOp[] = s.ops.map((op) => {
            if (op.t === "dr") return { type: "deleteRange", start: keySpace[op.a]!, ...(op.b === undefined ? {} : { endExclusive: keySpace[op.b]! }), through: seq - 1 } as unknown as ResolvedOp;
            const key = keySpace[op.k]!;
            return op.t === "put" ? ({ type: "put", key, value: Uint8Array.of(seq & 0xff, op.k & 0xff) } as ResolvedOp) : ({ type: "del", key } as ResolvedOp);
          });
          if (m.apply({ seq: asSeq(seq), ops }) !== "applied") throw new Error("MT3: a next record did not apply");
          for (const op of ops) {
            if (op.type === "put") model.set(hex(op.key), { key: op.key, seq: asSeq(seq), kind: "put", value: op.value });
            else if (op.type === "del") model.set(hex(op.key), { key: op.key, seq: asSeq(seq), kind: "del" });
            else if (op.type === "deleteRange" && op.through > 0) {
              for (const [h, r] of model) if (inside(r.key, { start: op.start, endExclusive: op.endExclusive }) && r.seq <= op.through) model.delete(h);
            }
          }
        } else if (s.t === "advance") {
          const through = Math.max(0, seq - s.back);
          m.advanceTo(asSeq(through));
          if (through > seq) seq = through;
          for (const [h, r] of model) if (r.seq <= m.ingestedThrough) model.delete(h);
        } else if (s.t === "pin") m.pin();
        else m.range({ start: keySpace[Math.min(s.a, s.b)]!, endExclusive: keySpace[Math.max(s.a, s.b)] });
        shape(m, model, keySpace.filter((_, i) => i % 7 === 0));
        maxChunks = Math.max(maxChunks, internals(m).chunks.length);
        checked++;
      }
    }),
    { seed, numRuns: runs },
  );
}

type LazyStep =
  | { readonly t: "rec"; readonly keys: readonly number[]; readonly del: boolean; readonly cut: readonly [number, number] | undefined }
  | { readonly t: "advance"; readonly back: number }
  | { readonly t: "pin" }
  /** Reads a key and a range, of a pin when there is one at `pin`, else of the live table. */
  | { readonly t: "read"; readonly pin: number; readonly k: number; readonly a: number; readonly n: number };

const LAYOUTS: Readonly<Record<string, (i: number) => Uint8Array>> = {
  "a group per index": (i) => Uint8Array.of(0x64, 0, 1 + (i >> 10), (i >> 9) & 1, (i >> 8) & 1, i & 0xff),
  "a group per key": (i) => Uint8Array.of(i >> 8, i & 0xff, 0, 0, 1),
  "short keys": (i) => (i % 3 === 0 ? Uint8Array.of(i >> 8) : i % 3 === 1 ? Uint8Array.of(i >> 8, i & 0xff) : Uint8Array.of(i >> 8, i & 0xff, 0, 0, 7)),
};
let lazyReads = 0;

function mt4(seed: number, runs: number, layout: string): void {
  const KEYS = 5000;
  const at = LAYOUTS[layout]!;
  const key = fc.nat(KEYS - 1);
  const stepArb: fc.Arbitrary<LazyStep> = fc.oneof(
    {
      weight: 10,
      arbitrary: fc.record({
        t: fc.constant("rec" as const),
        keys: fc.array(key, { minLength: 1, maxLength: 60 }),
        del: fc.boolean(),
        cut: fc.option(fc.tuple(key, fc.nat(400)), { nil: undefined, freq: 8 }),
      }),
    },
    { weight: 1, arbitrary: fc.record({ t: fc.constant("advance" as const), back: fc.integer({ min: -2, max: 8 }) }) },
    { weight: 3, arbitrary: fc.record({ t: fc.constant("pin" as const) }) },
    { weight: 4, arbitrary: fc.record({ t: fc.constant("read" as const), pin: fc.nat(12), k: key, a: key, n: fc.nat(600) }) },
  );
  type Model = Map<string, MemRow>;
  const check = (rows: { get(k: Uint8Array): MemRow | undefined; range(b?: ScanBounds): MemRange }, model: Model, k: Uint8Array, bounds: ScanBounds | undefined) => {
    lazyReads++;
    const one = rows.get(k);
    if (one?.seq !== model.get(hex(k))?.seq) throw new Error(`MT4: get ${hex(k)} reads seq ${one?.seq}, the model ${model.get(hex(k))?.seq}`);
    const want = [...model.values()].filter((r) => !bounds || inside(r.key, bounds)).sort((a, b) => compareBytes(a.key, b.key));
    const range = rows.range(bounds);
    const got = drain(range, false);
    if (got.length !== want.length || got.some((g, i) => compareBytes(g, want[i]!.key) !== 0 || range.get(g)?.seq !== want[i]!.seq)) {
      throw new Error(`MT4: range ${hex(bounds?.start)}..${hex(bounds?.endExclusive)} reads ${got.length} rows, the model ${want.length}`);
    }
  };
  fc.assert(
    fc.property(fc.array(stepArb, { minLength: 10, maxLength: 60, size: "max" }), (steps) => {
      const m = new Memtable(noLarge);
      const model: Model = new Map();
      const pins: { rows: ReturnType<Memtable["pin"]>; model: Model }[] = [];
      let seq = 0;
      for (const s of steps) {
        if (s.t === "rec") {
          seq++;
          const ops: ResolvedOp[] = s.keys.map((k) => (s.del && k % 5 === 0 ? { type: "del", key: at(k) } : { type: "put", key: at(k), value: Uint8Array.of(seq & 0xff) }) as ResolvedOp);
          if (s.cut) {
            const [a, b] = [at(s.cut[0]), at(Math.min(KEYS - 1, s.cut[0] + s.cut[1]))].sort(compareBytes) as [Uint8Array, Uint8Array];
            ops.splice(ops.length >> 1, 0, { type: "deleteRange", start: a, endExclusive: b, through: seq - 1 } as unknown as ResolvedOp);
          }
          m.apply({ seq: asSeq(seq), ops });
          for (const op of ops) {
            if (op.type === "deleteRange") {
              for (const [h, r] of model) if (inside(r.key, op) && r.seq <= op.through) model.delete(h);
            } else if (op.type !== "putLarge") model.set(hex(op.key), { key: op.key, seq: asSeq(seq), kind: op.type });
          }
        } else if (s.t === "advance") {
          const through = Math.max(0, seq - s.back);
          m.advanceTo(asSeq(through));
          seq = Math.max(seq, through);
          for (const [h, r] of model) if (r.seq <= m.ingestedThrough) model.delete(h);
        } else if (s.t === "pin") pins.push({ rows: m.pin(), model: new Map(model) });
        else {
          const pin = pins[s.pin];
          const [a, b] = [at(s.a), at(Math.min(KEYS - 1, s.a + s.n))].sort(compareBytes) as [Uint8Array, Uint8Array];
          check(pin?.rows ?? m, pin?.model ?? model, at(s.k), { start: a, endExclusive: b });
        }
      }
      for (const p of pins) check(p.rows, p.model, at(0), undefined);
      check(m, model, at(0), undefined);
      let bytes = 0;
      for (const r of model.values()) bytes += ROW_OVERHEAD + r.key.length + (r.kind === "put" ? 1 : 0);
      if (m.bytes !== bytes) throw new Error(`MT4: bytes reads ${m.bytes} once every row is sorted in, the rows hold ${bytes}`);
    }),
    { seed, numRuns: runs },
  );
}

const started = Date.now();
const n1 = mt1();
console.log(`MT1 LowerBound: ${n1} searches`);
const { layouts, scans } = mt2();
console.log(`MT2 Layout: ${layouts} layouts, ${scans} ranges read both ways`);
const seed = Number(process.env.FORMAL_MEMTABLE_SEED ?? 20261129);
const runs = Number(process.env.FORMAL_MEMTABLE_RUNS ?? 150);
try {
  mt3(seed, runs);
  for (const layout of Object.keys(LAYOUTS)) mt4(seed, runs, layout);
} catch (err) {
  fail(String(err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : err));
}
console.log(`MT3 Structure: ${runs} runs, seed ${seed}, ${checked} states checked, up to ${maxChunks} chunks`);
console.log(`MT4 Deferred: ${runs} runs for each of ${Object.keys(LAYOUTS).length} key layouts, ${lazyReads} reads`);
console.log(`memtable-chunks: MT1-MT4 hold (${((Date.now() - started) / 1000).toFixed(1)} s)`);
