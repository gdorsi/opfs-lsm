/**
 * Runs written by the real wasm encoder (`encodeRun`, what a flush calls),
 * read back by the real TypeScript reader. Random entry lists, in any order
 * and with repeated keys, over adversarial keys (empty, 00/FF bytes, one a
 * prefix of another, long shared prefixes) and value sizes that cut blocks of
 * one to many records, some past 32 KiB.
 *
 * S-FOLD     the run holds each key once, its last entry, in key order
 * S-LAYOUT   blocks sit back to back from 0, records end where the offset
 *            table starts, the Bloom bits run from the data length to the
 *            footer, and the footer names the entry count, the data length and 7 hashes
 * S-PREFIX   a block's prefix is the longest prefix all its keys share
 *            (the whole key for one record)
 * S-OFFSETS  offset j of a block is where record 4j starts, and a block of
 *            two or more records is at most 32 KiB, so every offset fits a u16
 * S-SEP      sep(0) is block 0's first key, and sep(i) is the shortest prefix
 *            of block i's first key above block i-1's last key: separators
 *            strictly increase, which findBlock's binary search needs
 * S-CRC      TypeScript's crc32 matches the CRC the wasm encoder wrote, for
 *            the file (footer) and for the index (decodeIndex accepts it)
 * S-BLOOM    the wasm filter's bytes are the TypeScript oracle's for the
 *            same keys, and bloomMightContain finds every key (no false negative)
 * S-GET      SstReader.get finds every key with its kind, seq and value, and
 *            no probe key that is not in the run
 * S-CURSOR   a cursor over random bounds (keys, separators and their
 *            neighbours), forward and back, yields exactly the keys inside
 *            them in order
 *
 *   npx tsx formal/implicit/formats/sst-run.ts
 */
import "../../../src/testing.js";
import fc from "fast-check";
import { compareBytes, sharedPrefix } from "../../../src/bytes.js";
import { bloomHash, bloomMightContain } from "../../../src/store/bloom.js";
import { crc32 } from "../../../src/store/crc32.js";
import { untilHit, type ScanBounds } from "../../../src/store/cursor.js";
import { encodeRun } from "../../../src/store/engine.js";
import { DEFAULT_CACHE_BYTES, PageCache } from "../../../src/store/page-cache.js";
import { blockBytes, decodeIndex, readFooter, RecordWalker, SST_FOOTER_BYTES, type SstEntry } from "../../../src/store/sst.js";
import { SstReader } from "../../../src/store/sst-reader.js";
import { asSeq, type Seq } from "../../../src/seq.js";
import { bloomAdd, createBloom } from "../../../tests/oracle/sst-ref.js";
import { bytesFile, drain, ownedEntry } from "../../../tests/runs.js";
import { fail, hex, pass, SEED } from "./lib.ts";

const RUNS = Number(process.env.FORMATS_SST_RUNS ?? 300);
const BLOCK_TARGET = 32 * 1024;

const smallKey = fc.uint8Array({ maxLength: 5 }).map((k) => k.map((b) => [0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff][b % 6]!));
const sharedStem = Uint8Array.from({ length: 200 }, (_, i) => (i * 7) & 0xff);
const longKey = fc.tuple(fc.integer({ min: 0, max: 200 }), fc.uint8Array({ maxLength: 200 })).map(([n, rest]) => Uint8Array.from([...sharedStem.subarray(0, n), ...rest]));
const keyArb = fc.oneof({ weight: 4, arbitrary: smallKey }, { weight: 1, arbitrary: longKey });
const valueLen = fc.oneof(
  { weight: 6, arbitrary: fc.integer({ min: 0, max: 20 }) },
  { weight: 3, arbitrary: fc.integer({ min: 2000, max: 7000 }) },
  { weight: 1, arbitrary: fc.integer({ min: 16_000, max: 17_000 }) },
  { weight: 1, arbitrary: fc.integer({ min: 32_700, max: 34_000 }) },
);
const entryArb: fc.Arbitrary<SstEntry> = fc
  .record({ key: keyArb, put: fc.boolean(), len: valueLen, seq: fc.oneof(fc.integer({ min: 1, max: 1000 }), fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER })) })
  .map(({ key, put, len, seq }) =>
    put ? { kind: "put", key, value: Uint8Array.from({ length: len }, (_, i) => (i + key.length + seq) & 0xff), seq: seq as Seq } : { kind: "del", key, seq: seq as Seq },
  );

const sameEntry = (a: SstEntry, b: { kind: string; key: Uint8Array; seq: number; value?: Uint8Array }): boolean =>
  a.kind === b.kind && compareBytes(a.key, b.key) === 0 && a.seq === b.seq && (a.kind === "del" || compareBytes(a.value, b.value!) === 0);

const show = (e: SstEntry) => ({ kind: e.kind, key: hex(e.key), seq: e.seq, valueLength: e.kind === "put" ? e.value.length : undefined });

async function checkRun(input: SstEntry[], bounds: [number, number, boolean, boolean, boolean][]): Promise<string | undefined> {
  const last = new Map<string, SstEntry>();
  for (const e of input) last.set(hex(e.key), e);
  const model = [...last.values()].sort((a, b) => compareBytes(a.key, b.key));

  const run = await encodeRun(input);
  const body = run.body;
  const size = run.end.bytes;
  if (size !== body.byteLength) return `S-LAYOUT: RunEnd.bytes ${size} is not the body's ${body.byteLength}`;
  if (model.length === 0 ? run.end.range !== undefined : !run.end.range || compareBytes(run.end.range.smallest, model[0]!.key) !== 0 || compareBytes(run.end.range.largest, model.at(-1)!.key) !== 0) {
    return "S-FOLD: the range is not the smallest and largest key";
  }

  const index = decodeIndex(run.end.index, size);
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const blocks = index.sepEnd.length;
  seen.runs++;
  seen.entries += model.length;
  seen.blocks += blocks;
  seen.maxBlocks = Math.max(seen.maxBlocks, blocks);
  const footer = readFooter(body.subarray(size - SST_FOOTER_BYTES));
  if (index.blockStart[0] !== 0 || index.blockStart[blocks] !== footer.dataLen) return `S-LAYOUT: blocks span [${index.blockStart[0]}, ${index.blockStart[blocks]}), data length ${footer.dataLen}`;
  if (footer.bloomHashCount !== 7) return `S-LAYOUT: ${footer.bloomHashCount} hashes`;
  if (view.getUint32(size - SST_FOOTER_BYTES, true) !== model.length) return "S-LAYOUT: footer entry count";
  if (crc32(body.subarray(0, size - 12)) !== view.getUint32(size - 12, true)) return "S-CRC: the file CRC is not TypeScript's crc32";

  const read: SstEntry[] = [];
  const firsts: Uint8Array[] = [];
  const lasts: Uint8Array[] = [];
  for (let b = 0; b < blocks; b++) {
    const start = index.blockStart[b]!;
    const length = index.blockStart[b + 1]! - start;
    const w = new RecordWalker(blockBytes(body, view, start, length));
    const prefix = body.slice(w.prefixAt, w.prefixAt + w.prefixLen);
    const offsets: number[] = [];
    const keys: Uint8Array[] = [];
    for (let i = 0; i < w.count; i++) {
      offsets.push(w.o - start);
      w.next();
      const key = Uint8Array.from([...prefix, ...body.subarray(w.keyAt, w.keyAt + w.keyLen)]);
      keys.push(key);
      read.push(w.isPut() ? { kind: "put", key, value: w.valueInPlace().slice(), seq: w.seq() } : { kind: "del", key, seq: w.seq() });
    }
    if (w.o !== w.end) return `S-LAYOUT: block ${b} records end at ${w.o}, its table at ${w.end}`;
    if (w.count > 4) seen.tabled++;
    if (w.count === 1 && length > BLOCK_TARGET) seen.bigSingles++;
    if (w.count >= 2 && length > BLOCK_TARGET) return `S-OFFSETS: block ${b} of ${w.count} records is ${length} bytes`;
    for (let j = 1; j <= Math.floor((w.count - 1) / 4); j++) {
      if (w.sampleAt(j) - start !== offsets[4 * j]) return `S-OFFSETS: block ${b} offset ${j} is ${w.sampleAt(j) - start}, record ${4 * j} is at ${offsets[4 * j]}`;
    }
    if (keys.length) {
      const longest = keys.reduce((n, k) => Math.min(n, sharedPrefix(keys[0]!, k)), keys[0]!.length);
      if (prefix.length !== longest) return `S-PREFIX: block ${b} prefix ${prefix.length} bytes, longest shared ${longest}`;
      firsts.push(keys[0]!);
      lasts.push(keys.at(-1)!);
    }
  }
  if (read.length !== model.length || read.some((e, i) => !sameEntry(model[i]!, e))) {
    const at = read.findIndex((e, i) => !model[i] || !sameEntry(model[i]!, e));
    return `S-FOLD: record ${at} is ${JSON.stringify(read[at] && show(read[at]))}, want ${JSON.stringify(model[at] && show(model[at]))}`;
  }

  const sep = (i: number) => index.sepBytes.subarray(i === 0 ? 0 : index.sepEnd[i - 1]!, index.sepEnd[i]);
  if (model.length) {
    if (compareBytes(sep(0), firsts[0]!) !== 0) return "S-SEP: sep(0) is not the first key";
    for (let i = 1; i < blocks; i++) {
      const s = sep(i);
      const first = firsts[i]!;
      const ok = s.length <= first.length && sharedPrefix(s, first) === s.length && compareBytes(s, lasts[i - 1]!) > 0 && (s.length === 0 || compareBytes(s.subarray(0, s.length - 1), lasts[i - 1]!) <= 0);
      if (!ok) return `S-SEP: block ${i} sep ${hex(s)}, first ${hex(first)}, previous last ${hex(lasts[i - 1]!)}`;
    }
  } else if (blocks !== 1 || index.sepBytes.length !== 0) {
    return `S-LAYOUT: an empty run has ${blocks} blocks`;
  }

  const bits = body.slice(footer.dataLen, size - SST_FOOTER_BYTES);
  const oracle = createBloom(model.length);
  for (const e of model) bloomAdd(oracle, e.key);
  if (hex(oracle.bits) !== hex(bits)) return `S-BLOOM: wasm filter (${bits.length} bytes) differs from the oracle's (${oracle.bits.length})`;
  for (const e of model) if (!bloomMightContain({ bits, hashCount: footer.bloomHashCount }, bloomHash(e.key))) return `S-BLOOM: false negative for ${hex(e.key)}`;

  const reader = new SstReader(bytesFile(body), new PageCache(DEFAULT_CACHE_BYTES), { ...run.end, marksThrough: asSeq(Number.POSITIVE_INFINITY) });
  const byKey = new Map(model.map((e) => [hex(e.key), e]));
  const probes = new Map<string, Uint8Array>();
  const seps = Array.from({ length: blocks }, (_, i) => sep(i).slice());
  for (const k of [new Uint8Array(0), Uint8Array.of(0x00), Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0xff, 0xff), ...model.map((e) => e.key), ...seps]) {
    for (const p of [k, Uint8Array.from([...k, 0x00]), k.subarray(0, Math.max(0, k.length - 1)), Uint8Array.from([...k.subarray(0, k.length - 1), Math.min(255, (k.at(-1) ?? 0) + 1)])]) {
      probes.set(hex(p), p);
    }
  }
  seen.probes += probes.size;
  for (const [h, p] of probes) {
    for (let pass2 = 0; pass2 < 2; pass2++) {
      const got = await untilHit(() => ownedEntry(reader.get(p, bloomHash(p)), p));
      const want = byKey.get(h);
      if (want ? !got || !sameEntry(want, got) : got !== undefined) return `S-GET: get(${h}) gave ${JSON.stringify(got && show(got))}, want ${JSON.stringify(want && show(want))} (pass ${pass2})`;
    }
  }

  const probeList = [...probes.values()].sort(compareBytes);
  for (const [s, e, hasStart, hasEnd, reverse] of bounds) {
    const start = hasStart ? probeList[s % probeList.length]! : undefined;
    const end = hasEnd ? probeList[e % probeList.length]! : undefined;
    const b: ScanBounds = { ...(start ? { start } : {}), ...(end ? { endExclusive: end } : {}) };
    const want = model.filter((x) => (!start || compareBytes(x.key, start) >= 0) && (!end || compareBytes(x.key, end) < 0));
    if (reverse) want.reverse();
    const got = await drain(reader.cursor(b, reverse));
    if (got.length !== want.length || got.some((x, i) => !sameEntry(want[i]!, x as never))) {
      return `S-CURSOR: bounds [${start && hex(start)}, ${end && hex(end)}) ${reverse ? "back" : "forward"}: ${got.length} entries, want ${want.length}`;
    }
  }
  reader.close();
  return undefined;
}

const seen = { runs: 0, entries: 0, blocks: 0, maxBlocks: 0, tabled: 0, bigSingles: 0, probes: 0 };
const boundsArb = fc.array(fc.tuple(fc.nat(), fc.nat(), fc.boolean(), fc.boolean(), fc.boolean()), { minLength: 1, maxLength: 8 });
const out = await fc.check(
  fc.asyncProperty(fc.oneof(fc.array(entryArb, { maxLength: 40 }), fc.array(entryArb, { minLength: 40, maxLength: 300, size: "large" })), boundsArb, async (entries, bounds) => {
    const why = await checkRun(entries, bounds);
    if (why) throw new Error(why);
  }),
  { numRuns: RUNS, seed: SEED },
);
if (out.failed) {
  fail(String(out.errorInstance instanceof Error ? out.errorInstance.message : out.errorInstance), (out.counterexample?.[0] as SstEntry[] | undefined)?.map(show));
}
console.log(`  covered: ${JSON.stringify(seen)}`);
pass(`S-FOLD, S-LAYOUT, S-PREFIX, S-OFFSETS, S-SEP, S-CRC, S-BLOOM, S-GET, S-CURSOR (property, ${RUNS} runs, seed ${SEED})`);
