/**
 * EN7. Merge session facts the CompactPreserve model (formal/compact-preserve)
 * does not cover, on the shipped engine (wasm/engine.wasm) driven through
 * its ABI by src/store/engine.ts openMergeIn:
 *
 *   M1 output keys strictly increase, within and across output runs;
 *   M2 the output is what abi.md says: per key the newest source, within a
 *      source the last duplicate across runs and blocks, dropped when a mark
 *      holding the key has through >= its seq, tombstones dropped on request;
 *   M3 every byte of every input run is demanded before DONE, so DONE's
 *      "every run's CRC matched" covers whole runs; each demand is the tail,
 *      the rest of the meta, or whole blocks in file order, never past the
 *      run, and a data read is at most `chunk_bytes` or one block;
 *   M4 runs are cut by the entry record rule: every output run but the last
 *      reaches `target_bytes`, and none reaches it before its last entry;
 *   M5 each RUN_END describes the bytes of its WRITEs: size, entry count,
 *      first and last key, and an index that decodes over the run's data
 *      with every separator the shortest prefix above the block before (en3).
 *
 * Bounded exhaustive domain, keys "", "a", "ab", "b":
 *   A  2 sources of 1 run, every key absent / put / del in each, with and
 *      without dropping tombstones (13 122 merges);
 *   B  1 source of 2 runs whose keys do not go back (duplicates across the
 *      run boundary), under an older source holding every key (729 merges);
 *   C  marks at block edges: both sources hold every key, one entry per
 *      block (20 000-byte values), 0, 1 or 2 marks with start in
 *      {"", a, aa, ab, ac, b}, end none or in that set, through 2 or 13
 *      (7 141 merges);
 *   D  3 source shapes x chunk_bytes {0, 1, 100, 20 040, 40 100, 1 MiB} x
 *      tail_bytes {0, 24, 100, 20 100, 1 MiB} x target_bytes {0, 1, 20 017,
 *      40 050, MAX} x yield_bytes {0, 1, 2^30} x value bytes {1, 20 000}
 *      (2 700 merges).
 *
 *   npx tsx formal/implicit/engine/en7-merge.ts
 */
import { compareBytes } from "../../../src/bytes.js";
import { encodeRunIn, openMergeIn, type MergeSpec } from "../../../src/store/engine.js";
import { throughAt, type Mark, type Marks } from "../../../src/store/marks.js";
import { decodeIndex, readFooter, type EncodedRun, type SstEntry } from "../../../src/store/sst.js";
import { asSeq } from "../../../src/seq.js";
import { decodeSst } from "../../../tests/oracle/sst-ref.js";
import { stopOf } from "../../../tests/oracle/stops.js";
import { checkSeparators, fail, shipped } from "./harness.ts";

const engine = shipped();
const enc = (s: string) => new TextEncoder().encode(s);
const KEYS = ["", "a", "ab", "b"].map(enc);
const show = (k: Uint8Array) => JSON.stringify(new TextDecoder().decode(k));
const entrySize = (e: SstEntry) => 13 + e.key.length + (e.kind === "put" ? 4 + e.value.length : 0);
const MAX = Number.MAX_SAFE_INTEGER;

type Params = { chunkBytes: number; tailBytes: number; targetBytes: number; yieldBytes: number; dropTombstones: boolean };
const DEFAULTS: Params = { chunkBytes: 1 << 16, tailBytes: 1 << 16, targetBytes: MAX, yieldBytes: 1 << 30, dropTombstones: false };

/** What abi.md says the merge of `sources` (newest first) holds. */
function spec(sources: SstEntry[][][], marks: Marks, drop: boolean): SstEntry[] {
  const out = new Map<string, SstEntry>();
  for (const runs of sources) {
    const last = new Map<string, SstEntry>();
    for (const run of runs) for (const e of run) last.set(Buffer.from(e.key).toString("hex"), e);
    for (const [k, e] of last) if (!out.has(k)) out.set(k, e);
  }
  return [...out.values()]
    .filter((e) => !(marks.length && throughAt(marks, e.key) > 0 && e.seq <= throughAt(marks, e.key)))
    .filter((e) => !(drop && e.kind === "del"))
    .sort((a, b) => compareBytes(a.key, b.key));
}

const same = (a: SstEntry, b: SstEntry) =>
  compareBytes(a.key, b.key) === 0 && a.kind === b.kind && a.seq === b.seq && (a.kind !== "put" || (b.kind === "put" && compareBytes(a.value, b.value) === 0));

let merges = 0;
let demandsSeen = 0;
let blocksOut = 0;

function merge(name: string, sources: SstEntry[][][], marks: Marks, p: Params): void {
  const encoded: EncodedRun[][] = sources.map((runs) => runs.map((entries) => encodeRunIn(engine, entries)));
  const what = () => ({ case: name, params: p, marks, sources: sources.map((runs) => runs.map((r) => r.map((e) => `${show(e.key)}:${e.kind}:${e.seq}`))) });
  const mergeSpec: MergeSpec = {
    sources: encoded.map((runs) => runs.map((r) => ({ size: r.end.bytes, index: r.end.index }))),
    dropTombstones: p.dropTombstones,
    marks,
    targetBytes: p.targetBytes,
    chunkBytes: p.chunkBytes,
    tailBytes: p.tailBytes,
    yieldBytes: p.yieldBytes,
  };
  const covered = encoded.map((runs) => runs.map((r) => new Uint8Array(r.end.bytes)));
  const nextData = encoded.map((runs) => runs.map(() => 0));
  const outputs: { body: Uint8Array; end: EncodedRun["end"] }[] = [];
  let open: Uint8Array[] = [];
  const core = openMergeIn(engine, mergeSpec);
  try {
    for (let pumps = 0; ; pumps++) {
      if (pumps > 1_000_000) fail("en7 a session does not finish", what());
      const stop = stopOf(core.pump());
      if (stop.kind === "need") {
        for (const d of stop.demands) {
          const run = encoded[d.source]?.[d.run];
          if (!run) fail("en7 a demand names no input run", { ...what(), d });
          const size = run.end.bytes;
          const { dataLen } = readFooter(run.body);
          const tail = Math.min(size, Math.max(p.tailBytes, 24));
          const starts = decodeIndex(run.end.index, size).blockStart;
          const end = d.offset + d.length;
          const isTail = end === size && d.length === tail;
          const isMetaRest = d.offset === dataLen && end === size - tail;
          const isData = d.length > 0 && end <= dataLen && starts.includes(d.offset) && starts.includes(end);
          if (!isTail && !isMetaRest && !isData) fail("en7 M3 a demand is neither the tail, the meta, nor whole blocks", { ...what(), d, size, dataLen, tail });
          if (isData && !isTail && !isMetaRest) {
            if (d.offset !== nextData[d.source]![d.run]) fail("en7 M3 data is not read in file order", { ...what(), d, expected: nextData[d.source]![d.run] });
            nextData[d.source]![d.run] = end;
            const firstBlock = starts[starts.indexOf(d.offset) + 1]! - d.offset;
            if (d.length > Math.max(p.chunkBytes, firstBlock)) fail("en7 M3 a data read passes chunk_bytes and one block", { ...what(), d });
          }
          covered[d.source]![d.run]!.fill(1, d.offset, end);
          core.feed(d.source, run.body.subarray(d.offset, end));
          demandsSeen++;
        }
      } else if (stop.kind === "write") {
        open.push(stop.bytes);
      } else if (stop.kind === "run-end") {
        const body = Buffer.concat(open);
        open = [];
        outputs.push({ body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength), end: stop.end });
      } else if (stop.kind === "done") {
        break;
      }
    }
  } catch (error) {
    fail(`en7 a valid merge threw: ${(error as Error).message}`, what());
  } finally {
    core.close();
  }
  if (open.length) fail("en7 M5 WRITE bytes after the last RUN_END", what());
  covered.forEach((runs, s) => runs.forEach((bytes, r) => {
    const gap = bytes.indexOf(0);
    if (gap >= 0) fail("en7 M3 DONE before every byte of an input was demanded", { ...what(), source: s, run: r, firstUnread: gap });
  }));

  const got: SstEntry[] = [];
  outputs.forEach(({ body, end }, i) => {
    if (body.length !== end.bytes) fail("en7 M5 RUN_END size is not the bytes written", { ...what(), run: i, written: body.length, size: end.bytes });
    const entries = decodeSst(body);
    if (!entries.length) fail("en7 an output run is empty", { ...what(), run: i });
    if (!end.range || compareBytes(end.range.smallest, entries[0]!.key) !== 0 || compareBytes(end.range.largest, entries.at(-1)!.key) !== 0) fail("en7 M5 RUN_END keys are not the run's first and last", { ...what(), run: i });
    const index = decodeIndex(end.index, end.bytes);
    if (index.blockStart.at(-1) !== readFooter(body).dataLen) fail("en7 M5 the index does not end where the data does", { ...what(), run: i });
    blocksOut += checkSeparators({ body, end }, { ...what(), run: i });
    const sizes = entries.map(entrySize);
    const before = sizes.slice(0, -1).reduce((a, b) => a + b, 0);
    const target = Math.min(p.targetBytes, 2 ** 32 - 1);
    if (sizes.length > 1 && before >= target) fail("en7 M4 a run reached target_bytes before its last entry", { ...what(), run: i, before, target });
    if (i < outputs.length - 1 && before + sizes.at(-1)! < target) fail("en7 M4 a run was cut below target_bytes", { ...what(), run: i });
    got.push(...entries);
  });
  for (let i = 1; i < got.length; i++) {
    if (compareBytes(got[i - 1]!.key, got[i]!.key) >= 0) fail("en7 M1 output keys do not strictly increase", { ...what(), at: i, prev: show(got[i - 1]!.key), key: show(got[i]!.key) });
  }
  const want = spec(sources, marks, p.dropTombstones);
  if (got.length !== want.length || got.some((e, i) => !same(e, want[i]!))) {
    fail("en7 M2 the merge differs from the spec", { ...what(), got: got.map((e) => `${show(e.key)}:${e.kind}:${e.seq}`), want: want.map((e) => `${show(e.key)}:${e.kind}:${e.seq}`) });
  }
  merges++;
}

const value = (size: number, tag: number) => new Uint8Array(size).fill(tag & 0xff);
/** Each of the four keys absent (0), put (1) or deleted (2), by the base-3 digits of `code`. */
function runOf(code: number, seqBase: number, size = 1): SstEntry[] {
  const out: SstEntry[] = [];
  KEYS.forEach((key, k) => {
    const kind = Math.floor(code / 3 ** k) % 3;
    const seq = asSeq(seqBase + k);
    if (kind === 1) out.push({ kind: "put", key, value: value(size, seqBase + k), seq });
    if (kind === 2) out.push({ kind: "del", key, seq });
  });
  return out;
}

// A
for (let newer = 0; newer < 81; newer++) {
  for (let older = 0; older < 81; older++) {
    for (const drop of [false, true]) merge("A", [[runOf(newer, 11)], [runOf(older, 1)]], [], { ...DEFAULTS, dropTombstones: drop });
  }
}
const countA = merges;

// B
const allPut = runOf(40, 1);
for (let first = 0; first < 81; first++) {
  for (let second = 0; second < 81; second++) {
    const r1 = runOf(first, 21);
    const r2 = runOf(second, 31);
    if (r1.length && r2.length && compareBytes(r1.at(-1)!.key, r2[0]!.key) > 0) continue;
    merge("B", [[r1, r2], [allPut]], [], DEFAULTS);
  }
}
const countB = merges - countA;

// C
const BOUNDS = ["", "a", "aa", "ab", "ac", "b"].map(enc);
const marksOne: Mark[] = [];
for (const start of BOUNDS) {
  for (const end of [undefined, ...BOUNDS]) {
    for (const through of [2, 13]) marksOne.push({ start, ...(end ? { endExclusive: end } : {}), through: asSeq(through), at: asSeq(100) });
  }
}
const big = (seqBase: number) => KEYS.map((key, k): SstEntry => ({ kind: "put", key, value: value(20_000, seqBase + k), seq: asSeq(seqBase + k) }));
const edgeSources = [[big(11)], [big(1)]];
const edgeParams = { ...DEFAULTS, chunkBytes: 20_040, tailBytes: 24 };
merge("C", edgeSources, [], edgeParams);
for (const m of marksOne) merge("C", edgeSources, [m], edgeParams);
for (const m of marksOne) for (const n of marksOne) merge("C", edgeSources, [m, n], edgeParams);
const countC = merges - countA - countB;

// D
const shapes = (size: number): SstEntry[][][][] => [
  [[runOf(1 + 9 * 2 + 27, 11, size)], [runOf(40, 1, size)]],
  [[runOf(4, 11, size)], [runOf(1, 1, size), runOf(9 * 1 + 27 * 2, 5, size)]],
  [[runOf(80, 21, size)], [runOf(13, 11, size)], [runOf(41, 1, size)]],
];
for (const size of [1, 20_000]) {
  for (const sources of shapes(size)) {
    for (const chunkBytes of [0, 1, 100, 20_040, 40_100, 1 << 20]) {
      for (const tailBytes of [0, 24, 100, 20_100, 1 << 20]) {
        for (const targetBytes of [0, 1, 20_017, 40_050, MAX]) {
          for (const yieldBytes of [0, 1, 1 << 30]) merge("D", sources, [], { chunkBytes, tailBytes, targetBytes, yieldBytes, dropTombstones: false });
        }
      }
    }
  }
}
const countD = merges - countA - countB - countC;
console.log(`en7 ok: ${merges} merges (A ${countA}, B ${countB}, C ${countC}, D ${countD}), ${demandsSeen} demands, ${blocksOut} output blocks: M1-M5 hold`);
