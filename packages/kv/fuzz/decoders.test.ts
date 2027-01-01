import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodeGeneration, type GenerationMeta } from "../src/store/generation.js";
import { encodeRun as encodeWasmRun } from "../src/store/engine.js";
import type { SstEntry } from "../src/store/sst.js";
import { encodeSstRef, indexBlob, sstRunEnd } from "../tests/oracle/sst-ref.js";
import { applyMutations, entriesArb, mutationsArb, sameBytes } from "./mutate.js";
import {
  checkDecodeSst,
  checkManifest,
  checkRunRead,
  checkWalRow,
  encodeWalRow,
  expectedRead,
  fixManifestCrc,
  repairSst,
  tally,
  type ReadProbe,
  type Repair,
  type RowOp,
} from "./targets.js";
import { loadWasm } from "./wasm.js";
import { NO_MARKS, type Mark, type Marks } from "../src/store/marks.js";

/**
 * Byte-mutation properties over every decoder of on-disk and IndexedDB
 * bytes (docs/research/corruption-hardening-test-suite.md, technique 7).
 * Valid inputs come from the engine's encoders; mutations are bit flips,
 * truncation, extension, inflated length fields and varints, 0x00/0xff
 * runs, and splices of two valid inputs, with the CRC rewritten half the
 * time so the decoders see the structure behind it. The rules are in
 * `targets.ts`.
 *
 *   KV_FUZZ_RUNS=20000 pnpm exec vitest run fuzz/decoders.test.ts
 *   KV_FUZZ_SEED=<seed> KV_FUZZ_PATH=<path> pnpm exec vitest run fuzz/decoders.test.ts
 */
const env = process.env;
/** Cases per mutation property; the intact-run property, ten times slower per case, runs a tenth. */
const RUNS = Number(env.KV_FUZZ_RUNS ?? 1000);
const params: fc.Parameters<unknown> = {
  numRuns: RUNS,
  ...(env.KV_FUZZ_SEED ? { seed: Number(env.KV_FUZZ_SEED), ...(env.KV_FUZZ_PATH ? { path: env.KV_FUZZ_PATH } : {}) } : {}),
};
const TIMEOUT = 60_000 + RUNS * 200;

const utf = (s: string) => new TextEncoder().encode(s);

beforeAll(async () => {
  await loadWasm();
});
afterAll(() => {
  if (env.KV_FUZZ_REPORT) console.log([...tally].map(([k, n]) => `${k}: ${n}`).join("\n"));
});

type Encoder = "reference" | "wasm";
const runArb = fc.record({
  entries: entriesArb,
  encoder: fc.constantFrom<Encoder>("reference", "wasm"),
  blockTarget: fc.constantFrom(64, 512, 4096),
});

/** A run from the reference writer, with blocks of any target, or from the engine's wasm encoder. */
async function encodeRun(r: { entries: SstEntry[]; encoder: Encoder; blockTarget: number }): Promise<Uint8Array> {
  return r.encoder === "reference" ? encodeSstRef(r.entries, r.blockTarget) : encodeWasmRun(r.entries).then((run) => run.body);
}

/** Probe keys: every key of the run, and a few that it lacks. `run` is the file its writer wrote, which the manifest entry describes. */
function probeOf(run: Uint8Array, entries: readonly SstEntry[], extra: readonly string[]): ReadProbe {
  const keys = [...entries.map((e) => e.key), ...extra.map((k) => utf(`t/${k}`))];
  return { keys, run: sstRunEnd(run), pattern: utf(" hot") };
}

const repairArb = fc.constantFrom<Repair>("none", "crc", "trailer");

const extraKeys = fc.array(fc.string({ unit: fc.constantFrom(..."ab/0129".split("")), maxLength: 6 }), { maxLength: 4 });

describe("decoder properties (fast-check)", () => {
  it(
    "a tab reads an intact run exactly",
    async () => {
      await expect(
        fc.assert(
          fc.asyncProperty(runArb, extraKeys, async (r, extra) => {
            const buf = await encodeRun(r);
            const probe = probeOf(buf, r.entries, extra);
            const want = expectedRead(r.entries, probe);
            expect(await checkRunRead(buf, probe)).toEqual(want);
          }),
          { ...params, numRuns: Math.ceil(RUNS / 10) },
        ),
      ).resolves.toBeUndefined();
    },
    TIMEOUT,
  );

  it(
    "a tab reads any mutation of a run within the rules",
    async () => {
      await expect(
        fc.assert(
          fc.asyncProperty(runArb, runArb, mutationsArb, repairArb, extraKeys, async (r, o, ms, repair, extra) => {
            const orig = await encodeRun(r);
            const probe = probeOf(orig, r.entries, extra);
            const buf = applyMutations(orig, ms, await encodeRun(o));
            repairSst(buf, repair);
            const got = await checkRunRead(buf, probe);
            // A file of another size than the manifest records answers no read from its bytes.
            if (buf.byteLength !== orig.byteLength) expect(got.scan).toEqual(r.entries.length ? "error" : []);
          }),
          params,
        ),
      ).resolves.toBeUndefined();
    },
    TIMEOUT,
  );

  it(
    "the SharedWorker's decode rejects every change under the CRC and survives the rest",
    async () => {
      await expect(
        fc.assert(
          fc.asyncProperty(runArb, runArb, mutationsArb, repairArb, async (r, o, ms, repair) => {
            const orig = await encodeRun(r);
            const other = await encodeRun(o);
            const buf = applyMutations(orig, ms, other);
            repairSst(buf, repair);
            const same = sameBytes(buf, orig);
            // A splice can rebuild the other run whole: valid bytes, not a change.
            const got = await checkDecodeSst(buf, repair === "none" && !same && !sameBytes(buf, other));
            if (same) expect(got?.length).toBe(r.entries.length);
          }),
          params,
        ),
      ).resolves.toBeUndefined();
    },
    TIMEOUT,
  );

  it(
    "manifests reject every change under the CRC",
    async () => {
      await expect(
        fc.assert(
          fc.asyncProperty(manifestArb, manifestArb, mutationsArb, fc.boolean(), async (m, o, ms, crc) => {
            const orig = encodeGeneration(m);
            const other = encodeGeneration(o);
            const buf = applyMutations(orig, ms, other);
            if (crc) fixManifestCrc(buf);
            const same = sameBytes(buf, orig);
            const got = await checkManifest(buf, !crc && !same && !sameBytes(buf, other));
            if (same) expect(got).toEqual(m);
          }),
          params,
        ),
      ).resolves.toBeUndefined();
    },
    TIMEOUT,
  );

  it(
    "WAL rows decode to the ops that encode back to them, and a changed row decodes or throws a documented error",
    async () => {
      await expect(
        fc.assert(
          fc.asyncProperty(walRowArb, walRowArb, validAtArb, mutationsArb, fc.boolean(), async (ops, other, validAt, ms, mutate) => {
            const orig = encodeWalRow(ops, validAt);
            const buf = mutate ? applyMutations(orig, ms, encodeWalRow(other, validAt)) : orig;
            await checkWalRow(buf.slice().buffer, !mutate);
          }),
          params,
        ),
      ).resolves.toBeUndefined();
      // A row that is not bytes, as a foreign writer could leave it.
      for (const raw of [undefined, null, 7, "row", [1, 2], new Uint8Array(4), {}]) await checkWalRow(raw);
    },
    TIMEOUT,
  );
});

/** The marks of a manifest at `through`: range deletes from records at or below it. */
function marksArb(through: number): fc.Arbitrary<Marks> {
  if (through < 2) return fc.constant(NO_MARKS);
  const mark = fc
    .record({ start: fc.uint8Array({ maxLength: 6 }), size: fc.option(fc.uint8Array({ minLength: 1, maxLength: 2 })), t: fc.integer({ min: 1, max: through - 1 }) })
    .chain(({ start, size, t }) =>
      fc.integer({ min: t + 1, max: through }).map((at) => {
        const end = size === null ? undefined : new Uint8Array([...start, ...size]);
        return { start, ...(end ? { endExclusive: end } : {}), through: t, at } satisfies Mark;
      }),
    );
  return fc.array(mark, { maxLength: 4 });
}

/** A run's encoded block index and a size its blocks end inside. Block sizes take one to four varint bytes. */
const indexArb: fc.Arbitrary<{ index: Uint8Array; bytes: number }> = fc
  .record({
    blocks: fc.array(
      fc.record({ sep: fc.uint8Array({ maxLength: 12 }), size: fc.oneof(fc.nat(200), fc.nat(40_000), fc.nat(5_000_000)), puts: fc.nat(4_000) }),
      { maxLength: 6 },
    ),
    tail: fc.oneof(fc.nat(100), fc.nat(2 ** 31)),
  })
  .map(({ blocks, tail }) => {
    const sepEnd = Uint32Array.from(blocks, ((n) => (b) => (n += b.sep.byteLength))(0));
    const blockStart = Uint32Array.from([0, ...blocks.map(((n) => (b) => (n += b.size))(0))]);
    const index = indexBlob({ sepBytes: Uint8Array.from(blocks.flatMap((b) => [...b.sep])), sepEnd, blockStart, puts: Uint32Array.from(blocks, (b) => b.puts) });
    return { index, bytes: blockStart[blocks.length]! + tail };
  });

const manifestArb: fc.Arbitrary<GenerationMeta> = fc.integer({ min: 0, max: 2 ** 40 }).chain((through) =>
  fc.record({
    generation: fc.integer({ min: 0, max: 2 ** 40 }),
    through: fc.constant(through),
    marks: marksArb(through),
    runs: fc.array(
      fc
        .record(
          {
            path: fc.constantFrom("l0/f1.sst", "l1/c7.0.sst", "l2/c9.3.sst"),
            file: indexArb,
            range: fc.record({ smallest: fc.uint8Array({ maxLength: 12 }), largest: fc.uint8Array({ maxLength: 12 }) }),
            marksThrough: fc.integer({ min: 0, max: through }),
            refs: fc.uint8Array({ maxLength: 4 * 12 }).map((bytes) => bytes.subarray(0, bytes.byteLength - (bytes.byteLength % 12))),
          },
          { requiredKeys: ["path", "file", "marksThrough", "refs"] },
        )
        .filter((run) => run.path.startsWith("l0/") || run.range !== undefined)
        .map(({ file, ...run }) => ({ ...run, level: Number(run.path[1]), ...file })),
      { maxLength: 6 },
    ),
  }),
);

const rowOpArb: fc.Arbitrary<RowOp> = fc.oneof(
  fc.record({ put: fc.uint8Array({ maxLength: 16 }), value: fc.uint8Array({ maxLength: 32 }) }),
  fc.record({ del: fc.uint8Array({ maxLength: 16 }) }),
  fc.record({ putLarge: fc.uint8Array({ maxLength: 16 }) }),
  fc
    .record({ start: fc.uint8Array({ maxLength: 8 }), size: fc.option(fc.uint8Array({ minLength: 1, maxLength: 4 })), through: fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }) })
    .map(({ start, size, through }) => ({ deleteRange: start, ...(size === null ? {} : { end: new Uint8Array([...start, ...size]) }), through })),
);

/** A range delete whose end is at or below its start. No writer stores one, so its row is corrupt. */
const emptyRangeArb: fc.Arbitrary<RowOp> = fc
  .record({ start: fc.uint8Array({ maxLength: 8 }), cut: fc.nat({ max: 8 }), through: fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }) })
  .map(({ start, cut, through }) => ({ deleteRange: start, end: start.slice(0, cut), through }));

const walRowArb: fc.Arbitrary<RowOp[]> = fc.array(
  fc.oneof({ arbitrary: rowOpArb, weight: 19 }, { arbitrary: emptyRangeArb, weight: 1 }),
  { minLength: 1, maxLength: 6 },
);

/** The seq in a row's header, or no header. Small seqs sit below the `through` of most range deletes. */
const validAtArb = fc.option(fc.oneof(fc.nat({ max: 8 }), fc.maxSafeNat()), { nil: undefined });
