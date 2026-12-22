import { checkDbName, type DbName } from "../check.js";
import { openExistingWal, recordedGeneration } from "../idb/wal.js";
import { CountingFs, emptyIoCounters, type IoCounters } from "../opfs/counting-fs.js";
import { GENERATION_NONE, type Generation } from "../seq.js";
import { engineMemoryBytes, watchEngine } from "../store/engine.js";
import { loadGeneration } from "../store/generation.js";
import { destroyed, EngineHost, type FsFactory, type HostOptions, type HostSizes, type Meter } from "./engine-host.js";
import type { HostStats } from "./protocol.js";

/** What this context's engine dropped, recycled and reserved since this module loaded. */
const engineFigures = { droppedPeakBytes: 0, mergeReservedBytes: 0, recycles: 0 };
watchEngine({
  dropped(bytes) {
    engineFigures.droppedPeakBytes = Math.max(engineFigures.droppedPeakBytes, bytes);
  },
  recycled() {
    engineFigures.recycles += 1;
  },
  reserved(bytes) {
    engineFigures.mergeReservedBytes = Math.max(engineFigures.mergeReservedBytes, bytes);
  },
});

/** This context's wasm engine, shared by every database it serves, for `HostStats.memory`. */
export function engineMemory(): HostStats["memory"] {
  const wasmBytes = engineMemoryBytes();
  const { droppedPeakBytes, mergeReservedBytes, recycles } = engineFigures;
  return { wasmBytes, wasmPeakBytes: Math.max(droppedPeakBytes, wasmBytes), mergeReservedBytes, recycles };
}

/** What a meter counted for one database. */
type Counts = Pick<HostStats, "flushes" | "l0Stops" | "compactionSteps" | "foldedBytes"> & { readonly io: IoCounters };

const zero = (): Counts => ({ io: emptyIoCounters(), flushes: 0, l0Stops: 0, compactionSteps: 0, foldedBytes: 0 });

function countingMeter(counted: Map<DbName, Counts>): Meter {
  const of = (name: DbName) => {
    let counts = counted.get(name);
    if (!counts) counted.set(name, (counts = zero()));
    return counts;
  };
  return {
    fs: (name, inner) => new CountingFs(inner, of(name).io),
    flushed(name, chunk) {
      const counts = of(name);
      if (chunk.kind === "stopped") counts.l0Stops += 1;
      if (chunk.kind === "folded") counts.flushes += 1;
      counts.foldedBytes += chunk.foldedBytes;
    },
    compacted(name) {
      of(name).compactionSteps += 1;
    },
  };
}

/**
 * The host of tests, benches and the metered SharedWorker: the shipped host
 * with a meter, so `stats` answers. It keeps no reserve unless given
 * `reserveBytes`, so a test or a bench writes no file it did not ask for. `@opfs-lsm/kv/testing` exports it as `EngineHost`.
 */
export class MeteredHost extends EngineHost {
  private readonly counted: Map<DbName, Counts>;

  constructor(fsFactory: FsFactory, options?: HostOptions) {
    const counted = new Map<DbName, Counts>();
    super(fsFactory, { reserveBytes: 0, ...options }, countingMeter(counted));
    this.counted = counted;
  }

  /**
   * What this host counted for `name` since it started. `generation` and
   * `layout` describe the recorded generation; their manifest read bypasses
   * the counters.
   */
  override async stats(name: string): Promise<HostStats> {
    const dbName = checkDbName(name);
    const wal = await openExistingWal(dbName);
    if (!wal) throw destroyed();
    let recorded: Generation;
    try {
      recorded = recordedGeneration(await wal.meta());
    } finally {
      wal.close();
    }
    // Reads only, so it asks for an fs that writes nothing.
    const fs = await this.fsFactory(dbName, "none");
    if (!fs) throw destroyed();
    const latest = await loadGeneration(fs, recorded);
    const byLevel = new Map<number, HostStats["layout"][number]>();
    for (const run of latest?.runs ?? []) {
      const level = run.level;
      const entry = byLevel.get(level) ?? { level, runs: 0, bytes: 0 };
      entry.runs += 1;
      entry.bytes += run.bytes;
      byLevel.set(level, entry);
    }
    const { io, ...counts } = this.counted.get(dbName) ?? zero();
    return structuredClone({
      fs: io,
      ...counts,
      ...(this.options.writes ? { fileWrites: this.options.writes } : {}),
      generation: latest?.generation ?? GENERATION_NONE,
      layout: [...byLevel.values()].sort((a, b) => a.level - b.level),
      memory: engineMemory(),
    });
  }
}

/** The name of the metered worker that serves database `name` with `sizes`. */
export const meteredName = (name: DbName, sizes: HostSizes): string => `opfs-lsm:${name}#${JSON.stringify(sizes)}`;

/** The sizes in a `meteredName`. */
export const sizesOf = (workerName: string): HostSizes => JSON.parse(workerName.slice(workerName.lastIndexOf("#") + 1)) as HostSizes;
