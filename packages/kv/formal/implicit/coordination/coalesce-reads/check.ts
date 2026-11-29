/**
 * `coalesceReads` (src/opfs/coalesce-reads.ts) returns each read exactly the
 * bytes a read of its own would, however a batch is cut into spans.
 *
 * Run: pnpm --filter @opfs-lsm/kv exec tsx formal/implicit/coordination/coalesce-reads/check.ts
 *
 * Properties:
 * - SameBytes: every read resolves once, with `length` bytes equal to the
 *   file's bytes at `offset`;
 * - OwnBuffer: a result that does not share its span is a buffer of its own,
 *   of exactly its length;
 * - SpanBound: a span over 1 MiB is exactly one read, and a batch reads no
 *   more spans than it has reads;
 * - FailOnly: a read rejects only when a span that holds it failed, and
 *   resolves only when one that holds it did not. Spans overlap when a read
 *   joins another at the 1 MiB cut, so the check cannot tell which of two
 *   holding spans served a read.
 *
 * Bounds: every pair of reads over offsets and lengths placed at the edges
 * of the 128 KiB gap and the 1 MiB span, issued in one turn or 1 to 3
 * microtask turns apart (exhaustive); every triple over a smaller edge set
 * (exhaustive); then FORMAL_COALESCE_RUNS (default 10000) random batches of
 * up to 8 reads with fast-check, seed FORMAL_COALESCE_SEED (default 42).
 */
import fc from "fast-check";
import { coalesceReads } from "../../../../src/opfs/coalesce-reads.js";

const G = 128 * 1024;
const S = 1024 * 1024;

const FILE = new Uint8Array(5 * S);
for (let x = 0; x < FILE.length; x++) FILE[x] = (x * 7 + (x >>> 8) + (x >>> 16)) & 255;
const fileBytes = (offset: number, length: number) => Buffer.from(FILE.buffer, offset, length);

type Want = { readonly offset: number; readonly length: number; readonly delay: number };
type Run = { readonly problems: string[]; readonly spans: { from: number; length: number }[] };

async function run(wants: readonly Want[], poison?: number): Promise<Run> {
  const problems: string[] = [];
  const spans: Run["spans"] = [];
  const read = coalesceReads(async (from, length) => {
    spans.push({ from, length });
    if (length < 0) problems.push(`SpanBound: a span of negative length ${length}`);
    if (poison !== undefined && poison >= from && poison < from + Math.max(length, 1)) throw new Error(`poison ${from}`);
    return FILE.slice(from, from + length).buffer;
  });
  const results = wants.map(() => ({ settled: 0 }) as { settled: number; bytes?: Uint8Array; error?: unknown });
  const pending: Promise<void>[] = [];
  for (const [i, w] of wants.entries()) {
    for (let t = 0; t < w.delay; t++) await null;
    pending.push(
      read(w.offset, w.length).then(
        (bytes) => {
          results[i]!.settled++;
          results[i]!.bytes = bytes;
        },
        (error: unknown) => {
          results[i]!.settled++;
          results[i]!.error = error;
        },
      ),
    );
  }
  await Promise.all(pending);
  for (const [i, w] of wants.entries()) {
    const r = results[i]!;
    const label = `read ${i} (${w.offset}, ${w.length})`;
    if (r.settled !== 1) problems.push(`SameBytes: ${label} settled ${r.settled} times`);
    const covering = spans.filter((s) => w.offset >= s.from && w.offset + w.length <= s.from + s.length);
    if (covering.length === 0) {
      problems.push(`SameBytes: ${label} lies in no span read`);
      continue;
    }
    const failed = (s: { from: number; length: number }) => poison !== undefined && poison >= s.from && poison < s.from + Math.max(s.length, 1);
    if (r.error !== undefined) {
      if (!covering.some(failed)) problems.push(`FailOnly: ${label} rejected though no span holding it failed`);
      continue;
    }
    if (covering.every(failed)) problems.push(`FailOnly: ${label} resolved though every span holding it failed`);
    const bytes = r.bytes!;
    if (bytes.byteLength !== w.length) {
      problems.push(`SameBytes: ${label} got ${bytes.byteLength} bytes`);
      continue;
    }
    if (!Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).equals(fileBytes(w.offset, w.length))) {
      problems.push(`SameBytes: ${label} differs from the file's bytes at its offset`);
    }
    const shared = bytes.buffer.byteLength !== w.length || bytes.byteOffset !== 0;
    const spanSized = spans.some((s) => s.length === bytes.buffer.byteLength && w.offset >= s.from && w.offset + w.length <= s.from + s.length);
    if (shared && !spanSized) problems.push(`OwnBuffer: ${label} is a view of a buffer of ${bytes.buffer.byteLength} bytes, neither its own nor a span's`);
  }
  for (const s of spans) {
    if (s.length > S && !wants.some((w) => w.offset === s.from && w.length === s.length)) problems.push(`SpanBound: a span of ${s.length} bytes at ${s.from} is not one read`);
  }
  if (spans.length > wants.length) problems.push(`SpanBound: ${spans.length} spans for ${wants.length} reads`);
  return { problems, spans };
}

const OFFSETS = [0, 1, 4096, G - 1, G, G + 1, G + 4096, S - 4096, S - 1, S, S + 1, S + G + 1, 2 * S];
const LENGTHS = [0, 1, 4096, G, S - 1, S, S + 1];
const pairWants: Want[] = [];
for (const offset of OFFSETS) for (const length of LENGTHS) pairWants.push({ offset, length, delay: 0 });

let checked = 0;
const fail = (problems: string[], wants: readonly Want[], poison?: number) => {
  console.error(`${problems[0]}\n  reads: ${wants.map((w) => `(${w.offset}, ${w.length}, after ${w.delay} turns)`).join(" ")}${poison === undefined ? "" : `, span holding ${poison} fails`}`);
  process.exit(1);
};

for (const a of pairWants)
  for (const b of pairWants)
    for (const delay of [0, 1, 2, 3]) {
      const wants = [a, { ...b, delay }];
      const r = await run(wants);
      checked++;
      if (r.problems.length) fail(r.problems, wants);
    }
console.log(`SameBytes, OwnBuffer, SpanBound hold for every pair: ${checked} batches`);

const small: Want[] = [];
for (const offset of [0, G - 1, G + 1, S - 1, S + G + 1]) for (const length of [1, G, S]) small.push({ offset, length, delay: 0 });
checked = 0;
for (const a of small)
  for (const b of small)
    for (const c of small)
      for (const poison of [undefined, a.offset]) {
        const wants = [a, b, c];
        const r = await run(wants, poison);
        checked++;
        if (r.problems.length) fail(r.problems, wants, poison);
      }
console.log(`SameBytes, OwnBuffer, SpanBound, FailOnly hold for every triple: ${checked} batches`);

const RUNS = Number(process.env.FORMAL_COALESCE_RUNS ?? 10_000);
const SEED = Number(process.env.FORMAL_COALESCE_SEED ?? 42);
const want = fc.record({ offset: fc.integer({ min: 0, max: 3 * S }), length: fc.integer({ min: 0, max: S / 2 }), delay: fc.integer({ min: 0, max: 3 }) });
await fc.assert(
  fc.asyncProperty(fc.array(want, { minLength: 1, maxLength: 8 }), fc.option(fc.integer({ min: 0, max: 3 * S })), async (wants, poison) => {
    const r = await run(wants, poison ?? undefined);
    if (r.problems.length) throw new Error(r.problems[0]);
  }),
  { numRuns: RUNS, seed: SEED },
);
console.log(`SameBytes, OwnBuffer, SpanBound, FailOnly hold for ${RUNS} random batches (seed ${SEED})`);
