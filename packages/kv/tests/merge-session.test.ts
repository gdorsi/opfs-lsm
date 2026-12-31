import { beforeAll, describe, expect, it } from "vitest";
import { compareBytes } from "../src/bytes.js";
import { keyToString } from "./sim/oracle.js";
import { CorruptDatabaseError } from "../src/errors.js";
import { COMPACTION_MEMORY_BYTES, hostBudget } from "../src/host/budget.js";
import { nextStep, pumpMerge } from "../src/host/compact.js";
import type { AsyncFs, FileWriter, OpenFile } from "../src/opfs/async-fs.js";
import { encodeRunIn, openMergeIn, type MergeCore, type MergeSpec } from "../src/store/engine.js";
import { publishGeneration } from "../src/host/publish.js";
import type { RunMeta } from "../src/store/generation.js";
import { loadLatestGeneration } from "./latest-generation.js";
import { openMergeTs } from "./oracle/merge-ts.js";
import { stopOf } from "./oracle/stops.js";
import { SST_FOOTER_BYTES, type SstEntry } from "../src/store/sst.js";
import { decodeSst, encodeRunRef, entryRecordSize, indexBlob, sstBlockIndex, sstKeyRange, sstRunEnd } from "./oracle/sst-ref.js";
import { fixSstCrc } from "../fuzz/targets.js";
import { loadWasm, type FlatEngine } from "../fuzz/wasm.js";
import { mergeInput, publish } from "./runs.js";
import { MemoryFs } from "../src/testing.js";
import { NO_MARKS, throughAt, type Mark, type Marks } from "../src/store/marks.js";
import { asGeneration, asSeq } from "../src/seq.js";

/**
 * The TypeScript merge session against the wasm one, both pumped by the
 * compaction driver over the same runs. Small and odd windows split reads,
 * blocks and runs everywhere. Both must give the newest-wins fold of their
 * inputs, cut into runs at the same keys and written in the same bytes.
 *
 *   KV_MERGE_CASES=3000 KV_MERGE_SEED=7 pnpm exec vitest run tests/merge-session.test.ts
 */
const CASES = Number(process.env.KV_MERGE_CASES ?? 150);
const SEED = Number(process.env.KV_MERGE_SEED ?? 1);

const utf = (s: string) => new TextEncoder().encode(s);

let wasm: FlatEngine;
beforeAll(async () => {
  wasm = await loadWasm();
});

type Rng = { below(n: number): number; chance(p: number): boolean; pick<T>(xs: readonly T[]): T };

function rng(seed: number): Rng {
  let s = seed >>> 0 || 1;
  const next = () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s;
  };
  return {
    below: (n) => next() % n,
    chance: (p) => next() / 2 ** 32 < p,
    pick: (xs) => xs[next() % xs.length]!,
  };
}

type Source = { readonly runs: readonly Uint8Array[]; readonly entries: readonly SstEntry[] };

/**
 * Entries in key order with duplicates of a key next to each other, cut into
 * runs anywhere, also between two duplicates. Runs come from the reference
 * writer or the engine's encoder, and some are empty. The engine's encoder
 * keeps the last duplicate, so only a reference run holds a key twice.
 */
function source(r: Rng, seq: { next: number }): Source {
  const entries: SstEntry[] = [];
  let k = r.below(30);
  const n = r.chance(0.1) ? 0 : 1 + r.below(r.chance(0.2) ? 500 : 40);
  for (let i = 0; i < n; i++) {
    if (i > 0 && !r.chance(0.2)) k += 1 + r.below(3);
    const key = utf(`key/${String(k).padStart(5, "0")}`);
    const size = r.chance(0.01) ? 70_000 : r.chance(0.05) ? 3_000 : r.below(40);
    entries.push(
      r.chance(0.2)
        ? { kind: "del", key, seq: asSeq(seq.next++) }
        : { kind: "put", key, value: new Uint8Array(size).fill(k & 0xff), seq: asSeq(seq.next++) },
    );
  }
  const cuts = [...new Set(Array.from({ length: r.below(4) }, () => r.below(n + 1)))].sort((a, b) => a - b);
  const pieces: SstEntry[][] = [];
  let from = 0;
  for (const cut of [...cuts, n]) {
    pieces.push(entries.slice(from, cut));
    from = cut;
  }
  if (r.chance(0.1)) pieces.splice(r.below(pieces.length + 1), 0, []);
  const runs = pieces.map((p) => (r.chance(0.5) ? encodeRunRef(p).body : encodeRunIn(wasm, p).body));
  return { runs, entries };
}

/**
 * Up to three range deletes over the `key/` keys, each through a seq
 * of the case, so some winners are covered and some are just past it.
 */
function randomMarks(r: Rng, seqs: number): Marks {
  const marks: Mark[] = [];
  for (let i = r.below(4); i > 0; i--) {
    const from = r.below(60);
    const through = 1 + r.below(seqs);
    const end = r.chance(0.2) ? undefined : utf(`key/${String(from + 1 + r.below(40)).padStart(5, "0")}${r.chance(0.3) ? "!" : ""}`);
    marks.push({ start: utf(`key/${String(from).padStart(5, "0")}`), ...(end === undefined ? {} : { endExclusive: end }), through: asSeq(through), at: asSeq(through + 1) });
  }
  return marks;
}

/**
 * The newest-wins fold: oldest source first, so newer sources and later
 * duplicates overwrite. A winner a mark covers is gone.
 */
function fold(sources: readonly Source[], drop: boolean, marks: Marks): SstEntry[] {
  const byKey = new Map<string, SstEntry>();
  for (let i = sources.length - 1; i >= 0; i--) for (const e of sources[i]!.entries) byKey.set(keyToString(e.key), e);
  const entries: SstEntry[] = [];
  for (const e of [...byKey.values()].sort((a, b) => compareBytes(a.key, b.key))) {
    const through = throughAt(marks, e.key);
    if (through > 0 && e.seq <= through) continue;
    if (!(drop && e.kind === "del")) entries.push(e);
  }
  return entries;
}

/** `entries` cut where a run's `entryRecordSize`s reach `target`, as a merge cuts them. */
function cut(entries: readonly SstEntry[], target: number): SstEntry[][] {
  const runs: SstEntry[][] = [];
  let run: SstEntry[] = [];
  let size = 0;
  for (const e of entries) {
    run.push(e);
    size += entryRecordSize(e);
    if (size >= target) {
      runs.push(run);
      run = [];
      size = 0;
    }
  }
  if (run.length > 0) runs.push(run);
  return runs;
}

const plain = (entries: readonly SstEntry[]) =>
  entries.map((e) => `${e.kind} ${keyToString(e.key)} ${e.seq} ${e.kind === "put" ? keyToString(e.value) : ""}`);

const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(b);

type Merged = { runs: { meta: Omit<RunMeta, "level" | "marksThrough">; body: Uint8Array }[] };

/** Pump a session opened by `open` over the runs at `paths`, writing to `out/<label>.<i>.sst`. */
async function merge(
  fs: MemoryFs,
  open: (spec: MergeSpec) => MergeCore,
  spec: MergeSpec,
  paths: readonly (readonly string[])[],
  label: string,
  wrapFs: (fs: AsyncFs) => AsyncFs = (f) => f,
  wrapFile: (file: OpenFile) => OpenFile = (f) => f,
  ahead = spec.chunkBytes,
): Promise<Merged> {
  const inputs = await Promise.all(paths.map((runs) => Promise.all(runs.map(async (p) => wrapFile((await fs.open(p))!)))));
  const core = open(spec);
  try {
    const outputs = await pumpMerge(wrapFs(fs), core, inputs, (i) => `out/${label}.${i}.sst`, () => ahead);
    const runs = await Promise.all(outputs.map(async (meta) => ({ meta, body: (await fs.read(meta.path, 0, Infinity))! })));
    return { runs };
  } finally {
    core.close();
    for (const file of inputs.flat()) file.close();
  }
}

const openWasm = (spec: MergeSpec): MergeCore => openMergeIn(wasm, spec);

type Case = { fs: MemoryFs; sources: Source[]; paths: string[][]; spec: MergeSpec };

async function makeCase(r: Rng): Promise<Case> {
  const fs = new MemoryFs();
  const seq = { next: 1 };
  // Oldest first, so newer sources hold higher seqs, as in a database.
  const sources = Array.from({ length: 1 + r.below(5) }, () => source(r, seq)).reverse();
  const paths = sources.map((s, i) => s.runs.map((_, j) => `in/${i}.${j}.sst`));
  for (const [i, s] of sources.entries()) for (const [j, run] of s.runs.entries()) await publish(fs, paths[i]![j]!, run);
  const spec: MergeSpec = {
    sources: sources.map((s) => s.runs.map(mergeInput)),
    dropTombstones: r.chance(0.5),
    targetBytes: r.pick([1, 40, 120, 1000, 64 * 1024, Number.MAX_SAFE_INTEGER]),
    chunkBytes: r.pick([1, 37, 512, 4096, 64 * 1024]),
    tailBytes: r.pick([0, SST_FOOTER_BYTES, SST_FOOTER_BYTES + 1, 100, 1000, 4096, 128 * 1024]),
    yieldBytes: r.pick([1, 1000, Number.MAX_SAFE_INTEGER]),
    marks: r.chance(0.5) ? NO_MARKS : randomMarks(r, seq.next),
  };
  return { fs, sources, paths, spec };
}

describe("the TypeScript and wasm merge sessions, through the compaction driver", () => {
  it(
    "merge the same runs to the newest-wins fold, cut at the same keys, in the same bytes",
    async () => {
      const r = rng(SEED);
      for (let c = 0; c < CASES; c++) {
        const { fs, sources, paths, spec } = await makeCase(r);
        const expected = fold(sources, spec.dropTombstones, spec.marks);
        const ts = await merge(fs, openMergeTs, spec, paths, "ts");
        const w = await merge(fs, openWasm, spec, paths, "wasm");
        for (const out of [ts, w]) {
          expect(out.runs.map((run) => plain(decodeSst(run.body)))).toEqual(cut(expected, spec.targetBytes).map(plain));
          for (const run of out.runs) {
            expect(run.meta.bytes).toBe(run.body.byteLength);
            expect(run.meta.range).toEqual(sstKeyRange(run.body));
            expect(run.meta.index).toEqual(indexBlob(sstBlockIndex(run.body)));
          }
        }
        expect(w.runs.length).toBe(ts.runs.length);
        for (const [i, run] of w.runs.entries()) expect(same(run.body, ts.runs[i]!.body)).toBe(true);
      }
    },
    120_000,
  );

  it(
    "never finish over a run with a flipped byte",
    async () => {
      const r = rng(SEED + 1);
      let flipped = 0;
      for (let c = 0; c < CASES; c++) {
        const { fs, paths, spec } = await makeCase(r);
        const runs = paths.flat();
        const path = r.pick(runs);
        const bytes = (await fs.read(path, 0, Infinity))!;
        bytes[r.below(bytes.byteLength)]! ^= 1 + r.below(255);
        await publish(fs, path, bytes);
        flipped++;
        for (const [label, open] of [["ts", openMergeTs], ["wasm", openWasm]] as const) {
          await expect(merge(fs, open, spec, paths, label)).rejects.toThrow(CorruptDatabaseError);
        }
        expect(fs.publishedPaths().filter((p) => p.startsWith("out/"))).toEqual([]);
      }
      expect(flipped).toBe(CASES);
    },
    120_000,
  );
});

describe("what a CRC cannot catch, both sessions refuse", () => {
  const puts = (...keys: string[]): SstEntry[] => keys.map((k, i) => ({ kind: "put", key: utf(k), value: utf("v"), seq: asSeq(i + 1) }));
  const footer = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset + b.byteLength - SST_FOOTER_BYTES, SST_FOOTER_BYTES);

  /** What each session ends with over one source of `runs`, each with the index its bytes give or the one of `indexes`: the error it threw, or "done". */
  async function ends(runs: Uint8Array[], indexes: Uint8Array[] = []): Promise<unknown[]> {
    const fs = new MemoryFs();
    const paths = [runs.map((_, j) => `in/0.${j}.sst`)];
    for (const [j, run] of runs.entries()) await publish(fs, paths[0]![j]!, run);
    const spec: MergeSpec = {
      sources: [runs.map((run, j) => ({ ...mergeInput(run), ...(indexes[j] && { index: indexes[j] }) }))],
      dropTombstones: false,
      marks: NO_MARKS,
      targetBytes: Number.MAX_SAFE_INTEGER,
      chunkBytes: 64,
      tailBytes: 64,
      yieldBytes: Number.MAX_SAFE_INTEGER,
    };
    const out: unknown[] = [];
    for (const [label, open] of [["ts", openMergeTs], ["wasm", openWasm]] as const) {
      out.push(await merge(fs, open, spec, paths, label).then(() => "done", (err: unknown) => err));
    }
    return out;
  }
  const bothRefuse = [expect.any(CorruptDatabaseError), expect.any(CorruptDatabaseError)];

  /** A run with no data blocks, which no encoder writes (an empty run gets one empty block): bloom bits and a footer. */
  function blockless(): Uint8Array {
    const bloom = 8;
    const run = new Uint8Array(bloom + SST_FOOTER_BYTES);
    const f = footer(run);
    [0, 0, 7].forEach((v, i) => f.setUint32(4 * i, v, true));
    f.setUint32(16, 4, true);
    f.setUint32(20, 0x4f4c5354, true);
    fixSstCrc(run);
    return run;
  }

  it("every single flipped byte of a run, empty or not, whatever part of it the tail holds", async () => {
    const fs = new MemoryFs();
    await publish(fs, "in/blockless.sst", blockless());
    const intact = (tailBytes: number): MergeSpec => ({
      sources: [[mergeInput(blockless())]],
      dropTombstones: false,
      marks: NO_MARKS,
      targetBytes: Number.MAX_SAFE_INTEGER,
      chunkBytes: 16,
      tailBytes,
      yieldBytes: Number.MAX_SAFE_INTEGER,
    });
    for (const [label, open] of [["ts", openMergeTs], ["wasm", openWasm]] as const) {
      for (const tailBytes of [SST_FOOTER_BYTES, 60]) expect((await merge(fs, open, intact(tailBytes), [["in/blockless.sst"]], label)).runs).toEqual([]);
    }

    const runs = [blockless(), encodeRunRef([]).body, encodeRunRef(puts("a", "b", "c")).body, encodeRunIn(wasm, puts("a", "b", "c")).body];
    for (const run of runs) {
      const input = mergeInput(run);
      for (let at = 0; at < run.byteLength; at++) {
        const bad = run.slice();
        bad[at]! ^= 0x10;
        const fs = new MemoryFs();
        await publish(fs, "in/0.0.sst", bad);
        for (const tailBytes of [SST_FOOTER_BYTES, SST_FOOTER_BYTES + 1, run.byteLength - 1, run.byteLength]) {
          const spec: MergeSpec = {
            sources: [[input]],
            dropTombstones: false,
            marks: NO_MARKS,
            targetBytes: Number.MAX_SAFE_INTEGER,
            chunkBytes: 16,
            tailBytes,
            yieldBytes: Number.MAX_SAFE_INTEGER,
          };
          for (const [label, open] of [["ts", openMergeTs], ["wasm", openWasm]] as const) {
            await expect(merge(fs, open, spec, [["in/0.0.sst"]], label)).rejects.toThrow(CorruptDatabaseError);
          }
        }
      }
    }
  });

  it("a source whose keys go back from one run to the next", async () => {
    expect(await ends([encodeRunRef(puts("b", "d")).body, encodeRunRef(puts("c", "e")).body])).toEqual(bothRefuse);
  });

  it("a footer that miscounts its entries", async () => {
    const run = encodeRunRef(puts("a", "b", "c")).body;
    footer(run).setUint32(0, 4, true);
    fixSstCrc(run);
    expect(await ends([run])).toEqual(bothRefuse);
  });

  it("every single flipped byte of a run's index", async () => {
    const run = encodeRunRef(puts(...Array.from({ length: 40 }, (_, i) => `key/${String(i).padStart(4, "0")}`)), 256);
    expect(sstBlockIndex(run.body).sepEnd.length).toBeGreaterThan(2);
    expect(await ends([run.body], [run.end.index])).toEqual(["done", "done"]);
    for (let at = 0; at < run.end.index.byteLength; at++) {
      const bad = run.end.index.slice();
      bad[at]! ^= 0x10;
      expect(await ends([run.body], [bad])).toEqual(bothRefuse);
    }
  });

  it("an index, under its own CRC, whose blocks are not the run's", async () => {
    const run = encodeRunRef(puts(...Array.from({ length: 40 }, (_, i) => `key/${String(i).padStart(4, "0")}`)), 256).body;
    const index = sstBlockIndex(run);
    const blocks = index.sepEnd.length;
    // The first block ends a byte late and the second starts there: the lengths still add up to the data.
    const moved = { ...index, blockStart: index.blockStart.map((start, b) => (b === 1 ? start + 1 : start)) };
    const short = { sepBytes: index.sepBytes.subarray(0, index.sepEnd[blocks - 2]!), sepEnd: index.sepEnd.subarray(0, -1), blockStart: index.blockStart.subarray(0, -1), puts: index.puts.subarray(0, -1) };
    const other = encodeRunRef(puts("a", "b", "c")).body;
    for (const bad of [indexBlob(moved), indexBlob(short), sstRunEnd(other).index]) expect(await ends([run], [bad])).toEqual(bothRefuse);
  });
});

describe("a session's protocol, in both sessions", () => {
  it("takes a feed only for a listed demand of its length, and refuses a pump before every demand is fed", async () => {
    const a = encodeRunRef([{ kind: "put", key: utf("a"), value: utf("1"), seq: asSeq(1) }]).body;
    const b = encodeRunRef([{ kind: "put", key: utf("b"), value: utf("2"), seq: asSeq(2) }]).body;
    const spec: MergeSpec = {
      sources: [[mergeInput(a)], [mergeInput(b)]],
      dropTombstones: false,
      marks: NO_MARKS,
      targetBytes: Number.MAX_SAFE_INTEGER,
      chunkBytes: 1024,
      tailBytes: 1024,
      yieldBytes: Number.MAX_SAFE_INTEGER,
    };
    for (const open of [openMergeTs, openWasm]) {
      const core = open(spec);
      try {
        const stop = stopOf(core.pump());
        if (stop.kind !== "need") throw new Error(`expected need, got ${stop.kind}`);
        expect(stop.demands.map((d) => [d.source, d.run, d.offset, d.length])).toEqual([
          [0, 0, 0, a.byteLength],
          [1, 0, 0, b.byteLength],
        ]);
        expect(() => core.feed(0, a.subarray(1))).toThrow(/no unfed demand/);
        expect(() => core.feed(2, a)).toThrow(/no unfed demand/);
        core.feed(0, a);
        expect(() => core.feed(0, a)).toThrow(/no unfed demand/);
        // A host bug, not corrupt data, and the session goes on once it is fed.
        expect(() => core.pump()).toThrow(/a demand was not fed/);
        expect(() => core.pump()).not.toThrow(CorruptDatabaseError);
        core.feed(1, b);
        const stops: string[] = [];
        for (let s = stopOf(core.pump()); s.kind !== "done"; s = stopOf(core.pump())) stops.push(s.kind);
        expect(stops).toEqual(["write", "run-end"]);
      } finally {
        core.close();
        core.close();
      }
    }
  });

  it("keeps a closed wasm handle away from the session opened after it", () => {
    const a = encodeRunRef([{ kind: "put", key: utf("a"), value: utf("1"), seq: asSeq(1) }]).body;
    const spec: MergeSpec = {
      sources: [[mergeInput(a)]],
      dropTombstones: false,
      marks: NO_MARKS,
      targetBytes: Number.MAX_SAFE_INTEGER,
      chunkBytes: 1024,
      tailBytes: 1024,
      yieldBytes: Number.MAX_SAFE_INTEGER,
    };
    const first = openWasm(spec);
    first.close();
    const second = openWasm(spec);
    try {
      first.close();
      expect(() => first.pump()).toThrow(/merge session closed/);
      expect(() => first.feed(0, a)).toThrow(/merge session closed/);
      // The module's one session is still the second handle's.
      expect(stopOf(second.pump()).kind).toBe("need");
      second.feed(0, a);
      const stops: string[] = [];
      for (let s = stopOf(second.pump()); s.kind !== "done"; s = stopOf(second.pump())) stops.push(s.kind);
      expect(stops).toEqual(["write", "run-end"]);
    } finally {
      second.close();
    }
  });
});

describe("the compaction driver", () => {
  /** Fails the `at`-th read, create, write or finish. */
  class Faults {
    private n = 0;
    readonly seen: string[] = [];
    constructor(private readonly at: number) {}
    tick(what: string): void {
      this.seen.push(what);
      if (++this.n === this.at) throw new Error(`injected: ${what}`);
    }
  }

  it("removes every output it wrote when a read, create, write or finish fails", async () => {
    const r = rng(SEED + 2);
    const seq = { next: 1 };
    const sources = [source(r, seq), source(r, seq), source(r, seq)];
    const fs = new MemoryFs();
    const paths = sources.map((s, i) => s.runs.map((_, j) => `in/${i}.${j}.sst`));
    for (const [i, s] of sources.entries()) for (const [j, run] of s.runs.entries()) await publish(fs, paths[i]![j]!, run);
    const spec: MergeSpec = {
      sources: sources.map((s) => s.runs.map(mergeInput)),
      dropTombstones: false,
      marks: NO_MARKS,
      targetBytes: 200,
      chunkBytes: 300,
      tailBytes: 100,
      yieldBytes: 1000,
    };
    for (const [label, open] of [["ts", openMergeTs], ["wasm", openWasm]] as const) {
      const kinds = new Set<string>();
      const clear = async () => {
        for (const p of fs.publishedPaths().filter((p) => p.startsWith("out/"))) await fs.remove(p);
      };
      const whole = (await merge(fs, open, spec, paths, label)).runs.map((run) => run.body);
      await clear();
      let unasked = 0;
      for (let at = 1; ; at++) {
        const faults = new Faults(at);
        const wrapFs = (inner: AsyncFs): AsyncFs => ({
          read: (...a) => inner.read(...a),
          open: (p) => inner.open(p),
          list: (d) => inner.list(d),
          remove: (p) => inner.remove(p),
          removeUnlessOpen: (p) => inner.removeUnlessOpen(p),
          create: async (path): Promise<FileWriter> => {
            faults.tick("create");
            const w = await inner.create(path);
            return {
              write: async (b) => (faults.tick("write"), w.write(b)),
              finish: async () => (faults.tick("finish"), w.finish()),
              abort: () => w.abort(),
            };
          },
        });
        const wrapFile = (file: OpenFile): OpenFile => ({
          size: file.size,
          read: async (o, l) => (faults.tick("read"), file.read(o, l)),
          close: () => file.close(),
        });
        const done = await merge(fs, open, spec, paths, label, wrapFs, wrapFile).then(
          (merged) => merged,
          (err: Error) => {
            expect(err.message).toMatch(/^injected/);
            return undefined;
          },
        );
        if (done) {
          if (faults.seen.length < at) break;
          // The read that failed was ahead of the session, which never asked for those bytes.
          expect(faults.seen[at - 1]).toBe("read");
          expect(done.runs.map((run) => run.body)).toEqual(whole);
          unasked += 1;
          await clear();
          continue;
        }
        kinds.add(faults.seen[at - 1]!);
        const left = fs.publishedPaths().filter((p) => p.startsWith("out/"));
        expect(left).toEqual([]);
        // Every writer was finished or aborted: a path left staging could not be created again.
        for (let i = 0; i < 20; i++) await (await fs.create(`out/${label}.${i}.sst`)).abort();
      }
      expect([...kinds].sort()).toEqual(["create", "finish", "read", "write"]);
      expect(unasked).toBeGreaterThan(0);
      await clear();
    }
  });
});

describe("the compaction driver's file waits", () => {
  /** The reads that started while an output write was in flight, and the reads that asked for bytes past what the session had asked for. */
  async function overlap(ahead: number): Promise<{ duringWrite: number; ahead: number; asked: number; bodies: Uint8Array[] }> {
    // Three sources of 20,000 puts each, newest first, on interleaved keys: about 70 blocks a source, read two at
    // a time, since the host's smallest chunk is two blocks.
    const runs = [2, 1, 0].map((n) =>
      encodeRunRef(
        Array.from({ length: 20_000 }, (_, i): SstEntry => ({
          kind: "put",
          key: utf(`key/${String(i * 3 + n).padStart(5, "0")}`),
          value: new Uint8Array(100).fill(i & 0xff),
          seq: asSeq(n * 20_000 + i + 1),
        })),
      ).body,
    );
    const fs = new MemoryFs();
    const paths = runs.map((_, i) => [`in/${i}.sst`]);
    for (const [i, run] of runs.entries()) await publish(fs, paths[i]![0]!, run);
    const spec: MergeSpec = {
      sources: runs.map((run) => [mergeInput(run)]),
      dropTombstones: false,
      marks: NO_MARKS,
      targetBytes: 1_000_000,
      chunkBytes: 64 * 1024,
      tailBytes: 64 * 1024,
      yieldBytes: 1_000_000,
    };
    let writes = 0;
    const seen = { duringWrite: 0, reads: 0 };
    const wrapFs = (inner: AsyncFs): AsyncFs => ({
      read: (...a) => inner.read(...a),
      open: (p) => inner.open(p),
      list: (d) => inner.list(d),
      remove: (p) => inner.remove(p),
      removeUnlessOpen: (p) => inner.removeUnlessOpen(p),
      create: async (path): Promise<FileWriter> => {
        const w = await inner.create(path);
        return {
          write: async (b) => {
            writes += 1;
            const copy = b.slice();
            await new Promise((resolve) => setTimeout(resolve, 0));
            await w.write(copy);
            writes -= 1;
          },
          finish: () => w.finish(),
          abort: () => w.abort(),
        };
      },
    });
    const wrapFile = (file: OpenFile): OpenFile => ({
      size: file.size,
      read: (o, l) => {
        seen.reads += 1;
        if (writes > 0) seen.duringWrite += 1;
        return file.read(o, l);
      },
      close: () => file.close(),
    });
    const plainReads = { n: 0 };
    const countFile = (file: OpenFile): OpenFile => ({ size: file.size, read: (o, l) => (plainReads.n++, file.read(o, l)), close: () => file.close() });
    await merge(fs, openWasm, spec, paths, "plain", undefined, countFile, 0);
    const merged = await merge(fs, openWasm, spec, paths, `ahead${ahead}`, wrapFs, wrapFile, ahead);
    return { duringWrite: seen.duringWrite, ahead: seen.reads - plainReads.n, asked: plainReads.n, bodies: merged.runs.map((run) => run.body) };
  }

  it("come one at a time for a step that no flush waits for", async () => {
    const alone = await overlap(0);
    expect(alone.duringWrite).toBe(0);
    expect(alone.ahead).toBe(0);
  });

  it("overlap for a step a flush waits for, which writes the same runs", async () => {
    const alone = await overlap(0);
    const awaited = await overlap(64 * 1024);
    expect(awaited.duringWrite).toBeGreaterThan(0);
    expect(awaited.ahead).toBeGreaterThan(0);
    // A read ahead that the session never took would add a read to each of its own.
    expect(awaited.ahead).toBeLessThan(awaited.asked / 4);
    expect(awaited.bodies).toEqual(alone.bodies);
  });
});

describe("a compaction step at full size", () => {
  const ROWS = 20_000;
  const put = (i: number, run: number, seq: number): SstEntry => ({
    kind: "put",
    key: utf(`todo/${String(i).padStart(7, "0")}`),
    value: utf(`{"title":"buy milk ${i % 13}","run":${run}}`),
    seq: asSeq(seq),
  });

  /** Five overlapping L0 runs over one L1 run, about 7 MB in all: two output runs, many reads and writes. */
  async function database(fs: AsyncFs): Promise<SstEntry[][]> {
    const sources: SstEntry[][] = [];
    let seq = 1;
    const l1 = Array.from({ length: ROWS }, (_, i) => put(i * 3, 9, seq++));
    for (let run = 0; run < 5; run++) {
      sources.unshift(
        Array.from({ length: ROWS }, (_, i): SstEntry => {
          const k = i * 5 + run * 7;
          return i % 17 === 0 ? { kind: "del", key: utf(`todo/${String(k).padStart(7, "0")}`), seq: asSeq(seq++) } : put(k, run, seq++);
        }),
      );
    }
    const metas: RunMeta[] = [];
    for (const [i, entries] of sources.entries()) {
      const { body, end } = encodeRunRef(entries);
      await publish(fs, `l0/${10 - i}.sst`, body);
      metas.push({ path: `l0/${10 - i}.sst`, level: 0, ...end, marksThrough: asSeq(0) });
    }
    const { body, end } = encodeRunRef(l1);
    await publish(fs, "l1/c1.0.sst", body);
    metas.push({ path: "l1/c1.0.sst", level: 1, ...end, marksThrough: asSeq(0) });
    await publishGeneration(fs, { generation: asGeneration(1), runs: metas, through: asSeq(0), marks: NO_MARKS });
    return [...sources, l1];
  }

  it(
    "streams windows of each input and writes each run in several writes",
    async () => {
      const reads: number[] = [];
      const writes = new Map<string, number>();
      const base = new MemoryFs();
      const watched: AsyncFs = {
        read: (...a) => base.read(...a),
        list: (d) => base.list(d),
        remove: (p) => base.remove(p),
        removeUnlessOpen: (p) => base.removeUnlessOpen(p),
        open: async (path) => {
          const file = await base.open(path);
          return file && { size: file.size, read: (o, l) => (reads.push(l), file.read(o, l)), close: () => file.close() };
        },
        create: async (path) => {
          const w = await base.create(path);
          return { ...w, write: (b) => (writes.set(path, (writes.get(path) ?? 0) + 1), w.write(b)) };
        },
      };
      const sources = await database(watched);
      const budget = hostBudget(COMPACTION_MEMORY_BYTES);
      const step = (await nextStep(watched, budget, (await loadLatestGeneration(watched))!, asGeneration(0), () => true))!;

      const sizes = await Promise.all(step.inputs.map(async (p) => (await base.read(p, 0, Infinity))!.byteLength));
      const inputBytes = sizes.reduce((a, b) => a + b, 0);
      expect(step.inputs).toHaveLength(6);
      expect(step.outputs.length).toBeGreaterThanOrEqual(2);
      expect(Math.max(...reads)).toBeLessThanOrEqual(budget.chunkBytes);
      expect(reads.reduce((a, b) => a + b)).toBeGreaterThanOrEqual(inputBytes);
      expect(writes.get(step.outputs[0]!.path)).toBeGreaterThanOrEqual(8);

      const expected = fold(sources.map((entries) => ({ runs: [], entries })), true, NO_MARKS);
      const bodies = await Promise.all(step.outputs.map(async (o) => (await base.read(o.path, 0, Infinity))!));
      expect(plain(bodies.flatMap((b) => decodeSst(b)))).toEqual(plain(expected));
    },
    60_000,
  );

  it(
    "reads ahead only when a flush waits for it or it starts with over half the sources a step takes",
    async () => {
      const budget = hostBudget(COMPACTION_MEMORY_BYTES);
      /** The bytes one step of the database above reads. */
      async function bytesRead(maxSources: number, awaited: boolean): Promise<number> {
        let read = 0;
        const base = new MemoryFs();
        const watched: AsyncFs = {
          read: (...a) => base.read(...a),
          list: (d) => base.list(d),
          remove: (p) => base.remove(p),
          removeUnlessOpen: (p) => base.removeUnlessOpen(p),
          create: (p) => base.create(p),
          open: async (path) => {
            const file = await base.open(path);
            return file && { size: file.size, read: (o, l) => ((read += l), file.read(o, l)), close: () => file.close() };
          },
        };
        await database(watched);
        const step = (await nextStep(watched, { ...budget, maxSources }, (await loadLatestGeneration(watched))!, asGeneration(0), () => awaited))!;
        expect(step.inputs).toHaveLength(6);
        return read;
      }
      // The step has six sources.
      const alone = await bytesRead(12, false);
      expect(await bytesRead(12, true)).toBeGreaterThan(alone);
      expect(await bytesRead(11, false)).toBeGreaterThan(alone);
      expect(await bytesRead(budget.maxSources, false)).toBe(alone);
    },
    60_000,
  );
});
