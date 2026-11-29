/**
 * IMP-BATCH: JsonBatch (src/derive.ts), which every read of several documents
 * goes through, gives back each added value as the one object it holds. It
 * writes `[a,b,…]` into a 64 KiB buffer, parses it once, and hands the buffer
 * to the next batch through a module-wide `spare`. That is right only if:
 * - a value and its separators never pass the buffer (the bound in `add`),
 * - a value too large for a buffer is parsed alone, in its own slot,
 * - slots count up in add order across flushes and lone values,
 * - `add` copies, so a caller can reuse its input (kv's Decode does),
 * - a buffer in `spare` is never one a live batch still writes to.
 *
 * Exhaustive: every sequence of 1 to 3 adds over 15 byte sizes chosen so the
 * sums land on each side of the 65,536-byte limit (3,615 sequences), with
 * 2-byte UTF-8 content. Property: 300 runs of 2 to 3 batches whose adds and
 * `done` calls interleave, seed SEED.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/json-batch.ts [SEED]
 */
import fc from "fast-check";
import { JsonBatch } from "../../src/derive.js";

const SEED = Number(process.argv[2] ?? 20261129);
const CHUNK = 64 * 1024; // src/derive.ts, not exported
const utf8 = new TextEncoder();

/** A JSON object of exactly `size` UTF-8 bytes, told apart by `tag`. */
function docOf(size: number, tag: number): { bytes: Uint8Array; value: unknown } {
  if (size === 2) return { bytes: utf8.encode("{}"), value: {} };
  const head = `{"t":${tag},"p":"`;
  let pad = size - utf8.encode(head).length - 2;
  if (pad < 0) throw new Error(`size ${size} too small`);
  // Two-byte characters where they fit, so bytes and characters differ.
  const text = "é".repeat(Math.floor(pad / 2)) + "a".repeat(pad % 2);
  const json = `${head}${text}"}`;
  const bytes = utf8.encode(json);
  if (bytes.length !== size) throw new Error(`built ${bytes.length}, wanted ${size}`);
  return { bytes, value: JSON.parse(json) };
}

const fail = (what: string, ctx: unknown): never => {
  console.error(`VIOLATION ${what}: ${JSON.stringify(ctx)}`);
  process.exit(1);
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// One value fits a buffer up to CHUNK - 2 bytes; n values up to a total of CHUNK - n - 1.
const SIZES = [2, 15, 21843, 21844, 21845, 32765, 32766, 32767, CHUNK - 6, CHUNK - 5, CHUNK - 4, CHUNK - 3, CHUNK - 2, CHUNK - 1, CHUNK + 3];
const cache = new Map<string, { bytes: Uint8Array; value: unknown }>();
const doc = (size: number, tag: number) => {
  const k = `${size}:${tag}`;
  let d = cache.get(k);
  if (!d) cache.set(k, (d = docOf(size, tag)));
  return d;
};

type Added = { size: number; tag: number; slot: number };
function checkBatch(what: string, added: Added[], get: (slot: number) => unknown): void {
  added.forEach((a, i) => {
    if (a.slot !== i) fail(`${what}: slots count up in add order`, { sizes: added.map((x) => x.size), i, slot: a.slot });
    if (!same(get(a.slot), doc(a.size, a.tag).value)) fail(`${what}: a slot gives back the value added there`, { sizes: added.map((x) => x.size), i });
  });
}

const t0 = performance.now();
let sequences = 0;
const seqs: number[][] = SIZES.map((s) => [s]);
for (const a of SIZES) for (const b of SIZES) {
  seqs.push([a, b]);
  for (const c of SIZES) seqs.push([a, b, c]);
}
for (const sizes of seqs) {
  const batch = new JsonBatch<Record<string, unknown>>();
  const added: Added[] = [];
  sizes.forEach((size, tag) => {
    const { bytes } = doc(size, tag);
    const input = bytes.slice();
    const slot = batch.add(input);
    input.fill(0x20); // the caller reuses its buffer
    added.push({ size, tag, slot });
  });
  checkBatch("one batch", added, batch.done() as (s: number) => unknown);
  sequences++;
}
const exhaustive = performance.now();

type Step = { batch: number; size: number } | { batch: number; done: true };
const SMALL = [2, 15, 300, 21844, 32766, CHUNK - 2, CHUNK - 1];
fc.assert(
  fc.property(
    fc.integer({ min: 2, max: 3 }).chain((n) =>
      fc.array(
        fc.oneof(
          { weight: 5, arbitrary: fc.record({ batch: fc.integer({ min: 0, max: n - 1 }), size: fc.constantFrom(...SMALL) }) },
          { weight: 1, arbitrary: fc.record({ batch: fc.integer({ min: 0, max: n - 1 }), done: fc.constant(true as const) }) },
        ),
        { maxLength: 24 },
      ).map((steps) => ({ n, steps: steps as Step[] })),
    ),
    ({ n, steps }) => {
      let tag = 0;
      const live: { batch: JsonBatch<Record<string, unknown>>; added: Added[] }[] = Array.from({ length: n }, () => ({ batch: new JsonBatch(), added: [] }));
      const finish = (i: number) => {
        const b = live[i]!;
        checkBatch(`batch ${i} of ${n} interleaved`, b.added, b.batch.done() as (s: number) => unknown);
        live[i] = { batch: new JsonBatch(), added: [] };
      };
      for (const step of steps) {
        if ("done" in step) finish(step.batch);
        else {
          const b = live[step.batch]!;
          const t = tag++;
          const input = doc(step.size, t).bytes.slice();
          b.added.push({ size: step.size, tag: t, slot: b.batch.add(input) });
          input.fill(0x20);
        }
      }
      for (let i = 0; i < n; i++) finish(i);
      cache.clear();
    },
  ),
  { numRuns: 300, seed: SEED },
);
console.log(`IMP-BATCH: ${sequences} sequences exhaustive (${((exhaustive - t0) / 1000).toFixed(1)} s), 300 interleaved runs seed ${SEED}`);
