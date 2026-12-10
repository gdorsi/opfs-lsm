import { afterEach, describe, expect, it } from "vitest";
import type { HostBudget } from "../src/host/budget.js";
import { engineMemory } from "../src/host/metered-host.js";
import {
  encodeRun,
  preloadEngine,
  openMerge,
  recycleEngine,
  type MergeSpec,
} from "../src/store/engine.js";
import { NO_MARKS } from "../src/store/marks.js";
import { NO_BLOCKS } from "./runs.js";
import {
  __resetMemoryFsForTests,
  openHarnessDb,
  readStats,
  ingest,
  EngineHost,
  MemoryFs,
  createLocalIngestClient,
} from "../src/testing.js";
import { drain, readerOfBytes } from "./runs.js";
import { asSeq } from "../src/seq.js";

const MiB = 1024 * 1024;
const enc = new TextEncoder();
const utf = (s: string) => enc.encode(s);
const dec = new TextDecoder();

/** A run whose one value is 3 MiB, so encoding or scanning it grows the instance that does. */
const bigRun = () => encodeRun([{ kind: "put", key: utf("big"), value: new Uint8Array(3 * MiB).fill(7), seq: asSeq(1) }]).then((run) => run.body);

describe("recycleEngine", () => {
  it("replaces an instance past the threshold with a fresh one", async () => {
    await preloadEngine();
    await bigRun();
    const grown = engineMemory();
    expect(grown.wasmBytes).toBeGreaterThan(4 * MiB);

    expect(recycleEngine(grown.wasmBytes - 1)).toBe(true);

    const after = engineMemory();
    expect(after.wasmBytes).toBeLessThan(2 * MiB);
    expect(after.wasmPeakBytes).toBeGreaterThanOrEqual(grown.wasmBytes);
    expect(after.recycles).toBe(grown.recycles + 1);
  });

  it("leaves an instance at or under the threshold alone", async () => {
    await preloadEngine();
    const { wasmBytes, recycles } = engineMemory();

    expect(recycleEngine(wasmBytes)).toBe(false);

    expect(engineMemory()).toMatchObject({ wasmBytes, recycles });
  });

  describe("with a merge session", () => {
    const spec: MergeSpec = {
      sources: [[{ size: 1000, index: NO_BLOCKS }]],
      dropTombstones: false,
      marks: NO_MARKS,
      targetBytes: 4 * MiB,
      chunkBytes: 64 * 1024,
      tailBytes: 64 * 1024,
      yieldBytes: MiB,
    };

    it("waits for the session to close, since it lives in the instance", async () => {
      await preloadEngine();
      await bigRun();
      const { recycles } = engineMemory();
      const session = await openMerge(spec);

      expect(recycleEngine(0)).toBe(false);
      expect(engineMemory().recycles).toBe(recycles);

      session.close();
      expect(recycleEngine(0)).toBe(true);
      expect(engineMemory().recycles).toBe(recycles + 1);
    });

    it("reports the most a session was asked to reserve: a window per source and one for the output", async () => {
      await preloadEngine();
      const wide: MergeSpec = { ...spec, sources: Array.from({ length: 9 }, () => [{ size: 1000, index: NO_BLOCKS }]), chunkBytes: MiB };

      (await openMerge(wide)).close();
      (await openMerge(spec)).close();

      expect(engineMemory().mergeReservedBytes).toBeGreaterThanOrEqual(10 * MiB);
    });
  });

  it("keeps the block scanner on the current instance", async () => {
    await preloadEngine();
    const run = await bigRun();

    recycleEngine(0);
    const freshForScan = engineMemory().wasmBytes;
    const hits = await drain(readerOfBytes(run).scanContains([new Uint8Array([7, 7, 7])]));
    expect(hits.map((h) => dec.decode(h.key))).toEqual(["big"]);
    // The 3 MiB block it scanned went into the new instance. A hook that kept the old one would leave this at its fresh size.
    expect(engineMemory().wasmBytes).toBeGreaterThan(freshForScan + 2 * MiB);
  });
});

describe("the host's recycle points", () => {
  const NAME = "engine-recycle";

  afterEach(async () => {
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase(`opfs-lsm-wal/${NAME}`);
      req.onsuccess = req.onerror = req.onblocked = () => resolve();
    });
    __resetMemoryFsForTests(NAME);
  });

  /**
   * `rounds` flushes of `perFlush` puts of 40,000 bytes on a fresh instance, each followed by the
   * compaction it triggers. Nothing runs after the last `ingest`, so the instance is as the last
   * recycle point left it.
   */
  async function workload(overrides: Partial<HostBudget>, perFlush: number, rounds: number) {
    await preloadEngine();
    recycleEngine(0);
    const recyclesBefore = engineMemory().recycles;
    const fs = new MemoryFs();
    const host = new EngineHost(() => fs, overrides);
    const db = await openHarnessDb({
      name: NAME,
      fs,
      ingest: createLocalIngestClient(host),
      maxWalBytes: 1 << 30,
    });
    for (let round = 0; round < rounds; round++) {
      for (let i = 0; i < perFlush; i++) await db.put(utf(`k${round}-${i}`), new Uint8Array(40_000));
      await ingest(db);
    }
    const { host: stats } = await readStats(db);
    await db.close();
    return { stats, recycled: stats.memory.recycles - recyclesBefore };
  }

  it("recycles after a flush chunk that grew the instance past the threshold", async () => {
    // One backlog of three chunks, one run short of a compaction. The pass after a fold would
    // recycle once, so only a recycle between chunks makes it more than one.
    // A 1 MiB chunk takes the instance past 2 MiB: its input and its run.
    const kept = await workload({ flushRunBytes: MiB, wasmRecycleBytes: Number.POSITIVE_INFINITY }, 60, 1);
    const recycled = await workload({ flushRunBytes: MiB, wasmRecycleBytes: 2 * MiB }, 60, 1);

    expect(recycled.stats.flushes).toBe(3);
    expect(recycled.stats.compactionSteps).toBe(0);
    expect(kept.recycled).toBe(0);
    expect(kept.stats.memory.wasmBytes).toBeGreaterThan(2 * MiB);
    expect(recycled.recycled).toBeGreaterThanOrEqual(2);
    expect(recycled.stats.memory.wasmBytes).toBeLessThanOrEqual(2 * MiB);
    expect(recycled.stats.memory.wasmPeakBytes).toBeGreaterThan(2 * MiB);
  });

  it("recycles after a compaction step that grew the instance past the threshold", async () => {
    // Flushes of one put stay under the threshold. The step reserves a 4 MiB output buffer.
    const budget = { chunkBytes: 4 * MiB };
    const kept = await workload({ ...budget, wasmRecycleBytes: Number.POSITIVE_INFINITY }, 1, 4);
    const recycled = await workload({ ...budget, wasmRecycleBytes: 3 * MiB }, 1, 4);

    expect(kept.stats.compactionSteps).toBeGreaterThanOrEqual(1);
    expect(kept.recycled).toBe(0);
    expect(kept.stats.memory.wasmBytes).toBeGreaterThan(3 * MiB);
    expect(recycled.stats.compactionSteps).toBeGreaterThanOrEqual(1);
    expect(recycled.recycled).toBeGreaterThan(0);
    expect(recycled.stats.memory.wasmBytes).toBeLessThanOrEqual(3 * MiB);
    expect(recycled.stats.memory.mergeReservedBytes).toBeGreaterThanOrEqual(2 * 4 * MiB);
  });
});
