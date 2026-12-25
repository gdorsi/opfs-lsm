/**
 * The manifest codec of src/store/generation.ts (docs/manifest-format.md).
 *
 * G-ROUND   decodeGeneration(encodeGeneration(m)) is m: generation, through,
 *           marks, and per run its path, level, bytes, range, marksThrough
 *           and index, for every m the writers can build (seqs and
 *           generations up to 2^53 - 1, sizes up to 2^32 - 1, empty keys and
 *           indexes, L0 runs with and without a range)
 * G-HEAD    manifestHead(file) is the file up to its head, it decodes to the
 *           same generation, run paths and run sizes as the file, and runsOfCopy names
 *           them only for that generation
 * G-NAMES   manifestPath(n) is 16 digits for every n in 0..2^53-1, so file
 *           names sort as the numbers do, and manifestNumbers lists exactly
 *           the manifests of a folder, newest first, skipping swap files
 *
 *   npx tsx formal/implicit/formats/manifest.ts
 */
import fc from "fast-check";
import { compareBytes } from "../../../src/bytes.js";
import type { ReadFs } from "../../../src/opfs/async-fs.js";
import type { Generation, Seq } from "../../../src/seq.js";
import {
  decodeGeneration,
  decodeManifestHead,
  encodeGeneration,
  manifestHead,
  manifestNumbers,
  manifestPath,
  runsOfCopy,
  type GenerationMeta,
  type RunMeta,
} from "../../../src/store/generation.js";
import type { Mark } from "../../../src/store/marks.js";
import { fail, hex, holds, pass } from "./lib.ts";

const MAX = Number.MAX_SAFE_INTEGER;
const bytes = fc.uint8Array({ maxLength: 24 });
const seqUpTo = (top: number) => {
  const max = Math.max(0, top);
  return fc.oneof(fc.integer({ min: 0, max: Math.min(max, 20) }), fc.integer({ min: 0, max }), fc.constant(max));
};

const metaArb: fc.Arbitrary<GenerationMeta> = fc
  .record({ generation: fc.oneof(fc.integer({ min: 1, max: 1000 }), fc.integer({ min: 1, max: MAX })), through: fc.oneof(fc.integer({ min: 0, max: 50 }), fc.integer({ min: 0, max: MAX })) })
  .chain(({ generation, through }) => {
    // Marks need 1 <= through < at <= the manifest's through, so only a manifest past 1 has any.
    const mark: fc.Arbitrary<Mark> = fc
      .record({ a: bytes, b: fc.option(bytes, { nil: undefined }), x: fc.oneof(fc.nat(20), fc.nat(MAX)), y: fc.oneof(fc.nat(20), fc.nat(MAX), fc.constant(MAX)) })
      .map(({ a, b, x, y }) => {
        const t = 1 + (x % Math.max(1, through - 1));
        const at = t + 1 + (y % Math.max(1, through - t));
        const [start, end] = b && compareBytes(b, a) < 0 ? [b, a] : [a, b];
        return { start, ...(end && compareBytes(start, end) < 0 ? { endExclusive: end } : {}), through: t as Seq, at: at as Seq };
      });
    const run: fc.Arbitrary<RunMeta> = fc
      .record({
        level: fc.integer({ min: 0, max: 12 }),
        name: fc.oneof(fc.tuple(fc.nat(MAX), fc.nat(MAX)).map(([a, b]) => `${a}-${b}`), fc.string({ unit: fc.constantFrom("a", "z", "0", "-", "é", "日"), maxLength: 30 })),
        size: fc.oneof(fc.nat(100_000), fc.constant(2 ** 32 - 1)),
        range: fc.option(fc.tuple(bytes, bytes), { nil: undefined }),
        marksThrough: seqUpTo(through),
        index: fc.uint8Array({ maxLength: 64 }),
        refs: fc.nat(3).chain((n) => fc.uint8Array({ minLength: 12 * n, maxLength: 12 * n })),
      })
      .filter(({ level, range }) => level === 0 || range !== undefined)
      .map(({ level, name, size, range, marksThrough, index, refs }) => {
        const path = `l${level}/${name}.sst`;
        const ordered = range && (compareBytes(range[0], range[1]) <= 0 ? { smallest: range[0], largest: range[1] } : { smallest: range[1], largest: range[0] });
        return { path, level, bytes: size, ...(ordered ? { range: ordered } : {}), marksThrough: marksThrough as Seq, index, refs };
      });
    return fc.record({
      generation: fc.constant(generation as Generation),
      through: fc.constant(through as Seq),
      marks: through >= 2 ? fc.array(mark, { maxLength: 5 }) : fc.constant([]),
      runs: fc.array(run, { maxLength: 6 }),
    });
  });

const runShape = (r: RunMeta) => ({
  path: r.path,
  level: r.level,
  bytes: r.bytes,
  range: r.range && [hex(r.range.smallest), hex(r.range.largest)],
  marksThrough: r.marksThrough,
  index: hex(r.index),
  refs: hex(r.refs),
});
const markShape = (m: Mark) => [hex(m.start), m.endExclusive && hex(m.endExclusive), m.through, m.at];
const shape = (m: GenerationMeta) => JSON.stringify({ g: m.generation, t: m.through, marks: m.marks.map(markShape), runs: m.runs.map(runShape) });

holds("G-ROUND", metaArb, 20_000, (meta) => {
  const back = decodeGeneration(encodeGeneration(meta));
  return shape(back) === shape(meta) ? undefined : `decoded ${shape(back)}`;
});

holds("G-HEAD", metaArb, 10_000, (meta) => {
  const file = encodeGeneration(meta);
  const head = manifestHead(file);
  if (hex(head) !== hex(file.subarray(0, head.length))) return "the head is not the start of the file";
  if (head.buffer === file.buffer) return "the head shares the file's buffer";
  const files = meta.runs.map(({ path, bytes }) => ({ path, bytes }));
  for (const buf of [head, file]) {
    const h = decodeManifestHead(buf);
    if (h.generation !== meta.generation || JSON.stringify(h.runs) !== JSON.stringify(files)) return "decodeManifestHead differs from the meta";
  }
  if (JSON.stringify(runsOfCopy(head, meta.generation)) !== JSON.stringify(files)) return "runsOfCopy misses its own generation";
  if (runsOfCopy(head, (meta.generation + 1) as Generation) !== undefined) return "runsOfCopy names another generation's runs";
  return undefined;
});

if (String(MAX).length !== 16) fail("G-NAMES: 2^53 - 1 is not 16 digits", String(MAX));
holds("G-NAMES (order)", fc.tuple(fc.integer({ min: 0, max: MAX }), fc.integer({ min: 0, max: MAX })), 20_000, ([a, b]) => {
  const x = manifestPath(a as Generation);
  const y = manifestPath(b as Generation);
  if (x.length !== "m/".length + 16 + ".mft".length) return `${x} is not 16 digits`;
  return Math.sign(a - b) === (x < y ? -1 : x > y ? 1 : 0) ? undefined : `${x} vs ${y}`;
});

const names = [1, 2, 9, 10, 99, 100, 2 ** 32, 2 ** 52 + 1, MAX - 1, MAX];
const listing = names.flatMap((n) => {
  const name = manifestPath(n as Generation).slice(2);
  return [name, `${name}.crswap`];
});
const fs: ReadFs = { read: async () => undefined, list: async () => listing } as unknown as ReadFs;
const listed = await manifestNumbers(fs);
if (JSON.stringify(listed) !== JSON.stringify([...names].sort((a, b) => b - a))) fail("G-NAMES: manifestNumbers", { listing, listed });
pass(`G-NAMES (manifestNumbers over ${listing.length} names, swap files included)`);
