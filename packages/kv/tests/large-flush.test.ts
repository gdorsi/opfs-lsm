import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db, Entry } from "../src/index.js";
import { createLocalIngestClient, MeteredHost, ingest, MemoryFs, openHarnessDb, settle, type AsyncFs } from "../src/testing.js";
import type { GenerationMeta } from "../src/store/generation.js";
import { loadLatestGeneration } from "./latest-generation.js";
import { checkDatabase } from "./sim/check-database.js";
import { bytesOf, freshName, INLINE_MAX, openLarge, same, utf, watchValueReads, withWalStore } from "./large.js";

const opened: Db[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const db of opened.splice(0)) await db.close();
});

const LARGE = INLINE_MAX + 1;
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

async function open(name: string, fs: AsyncFs, host = new MeteredHost(() => fs)): Promise<Db> {
  const db = await openLarge(name, fs as MemoryFs, { ingest: createLocalIngestClient(host) });
  opened.push(db);
  return db;
}

async function collect(scan: AsyncIterable<Entry>): Promise<Entry[]> {
  const out: Entry[] = [];
  for await (const entry of scan) out.push(entry);
  return out;
}

/** The references each run of `meta` lists, as `[seq, at]` pairs, in run order. */
function refsOf(meta: GenerationMeta | undefined): [number, number][][] {
  return (meta?.runs ?? []).map((run) => {
    const view = new DataView(run.refs.buffer, run.refs.byteOffset, run.refs.byteLength);
    return Array.from({ length: run.refs.byteLength / 12 }, (_, i): [number, number] => [Number(view.getBigUint64(12 * i, true)), view.getUint32(12 * i + 8, true)]);
  });
}

describe("a flush of large puts", () => {
  it("leaves the values where the appends stored them, and reads them back through the run", async () => {
    const name = freshName("large-flush");
    const fs = new MemoryFs();
    const db = await open(name, fs);
    const seq = await db.batch((tx) => {
      tx.put(utf("a"), utf("small"));
      tx.put(utf("b"), bytesOf(LARGE, 1));
      tx.put(utf("c"), bytesOf(LARGE + 3, 2));
    });
    await ingest(db);
    const meta = await loadLatestGeneration(fs);
    expect(meta!.runs).toHaveLength(1);
    // The run holds the keys and a reference each, not the megabytes.
    expect(meta!.runs[0]!.bytes).toBeLessThan(1024);
    expect(refsOf(meta)).toEqual([[[seq, 0], [seq, 1]]]);

    expect(same(await db.get(utf("b")), bytesOf(LARGE, 1))).toBe(true);
    const [c, a] = await db.getMany([utf("c"), utf("a")]);
    expect(same(c, bytesOf(LARGE + 3, 2))).toBe(true);
    expect(text(a!)).toBe("small");
    const entries = await collect(db.range({ reverse: true }));
    expect(entries.map((e) => text(e.key))).toEqual(["c", "b", "a"]);
    expect(same(entries[0]!.value, bytesOf(LARGE + 3, 2))).toBe(true);

    await db.close();
    const again = await open(name, fs);
    expect(same(await again.get(utf("c")), bytesOf(LARGE + 3, 2))).toBe(true);
    expect(await again.count()).toBe(3);
  });

  it("reads a batch of 63 large puts back by key", async () => {
    const name = freshName("large-flush");
    const fs = new MemoryFs();
    const db = await open(name, fs);
    await db.batch((tx) => {
      for (let i = 0; i < 63; i++) tx.put(utf(`k${String(i).padStart(2, "0")}`), bytesOf(LARGE, i + 1));
    });
    for (const i of [0, 31, 62]) expect(same(await db.get(utf(`k${String(i).padStart(2, "0")}`)), bytesOf(LARGE, i + 1))).toBe(true);
    await ingest(db);
    for (const i of [0, 17, 62]) expect(same(await db.get(utf(`k${String(i).padStart(2, "0")}`)), bytesOf(LARGE, i + 1))).toBe(true);
    expect(refsOf(await loadLatestGeneration(fs))[0]).toHaveLength(63);
  });

  it("lists no reference for a large put that a later write of the chunk replaced or a range delete covered", async () => {
    const name = freshName("large-flush");
    const fs = new MemoryFs();
    const db = await open(name, fs);
    await db.put(utf("replaced"), bytesOf(LARGE, 1));
    await db.put(utf("covered"), bytesOf(LARGE, 2));
    const kept = await db.put(utf("kept"), bytesOf(LARGE, 3));
    await db.put(utf("replaced"), utf("small now"));
    await db.batch((tx) => tx.deleteRange({ start: utf("covered"), endExclusive: utf("covered0") }));
    await ingest(db);
    expect(refsOf(await loadLatestGeneration(fs))).toEqual([[[kept, 0]]]);
    expect(await db.get(utf("covered"))).toBeUndefined();
    expect(text((await db.get(utf("replaced")))!)).toBe("small now");
    expect(same(await db.get(utf("kept")), bytesOf(LARGE, 3))).toBe(true);
  });

  it("has IndexedDB put the appends on disk before the run exists, and only for a chunk with a large put", async () => {
    const name = freshName("large-flush");
    const fs = new MemoryFs();
    const steps: string[] = [];
    const recording = new Proxy(fs, {
      get(target, property, receiver) {
        if (property !== "create") return Reflect.get(target, property, receiver) as unknown;
        return (path: string) => {
          steps.push(`create ${path.split("/")[0]}`);
          return target.create(path);
        };
      },
    });
    const transaction = IDBDatabase.prototype.transaction;
    vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (this: IDBDatabase, ...args: Parameters<IDBDatabase["transaction"]>) {
      if (args[2]?.durability === "strict") steps.push("strict commit");
      return transaction.apply(this, args);
    });
    const db = await open(name, fs, new MeteredHost(() => recording));
    await db.put(utf("small"), utf("v"));
    await ingest(db);
    expect(steps).toEqual(["create l0", "create m"]);
    steps.length = 0;
    await db.put(utf("big"), bytesOf(LARGE));
    await ingest(db);
    expect(steps.slice(0, 3)).toEqual(["strict commit", "create l0", "create m"]);
  });
});

describe("a compaction of runs with large puts", () => {
  it("keeps the newest value of each key readable, and lists only the references its output holds", async () => {
    const name = freshName("large-compact");
    const fs = new MemoryFs();
    const db = await open(name, fs);
    let newest = 0;
    // Four L0 runs make a step, so eight flushes leave every run merged.
    for (let round = 1; round <= 8; round++) {
      newest = await db.batch((tx) => {
        tx.put(utf("hot"), bytesOf(LARGE, round));
        tx.put(utf(`cold${round}`), bytesOf(LARGE, 10 + round));
      });
      await ingest(db);
    }
    await settle(db);
    const meta = await loadLatestGeneration(fs);
    expect(meta!.runs.every((run) => run.level > 0)).toBe(true);
    const listed = refsOf(meta).flat();
    // One reference per live key: the seven overwritten values of `hot` are listed by no run.
    expect(listed).toHaveLength(9);
    expect(listed).toContainEqual([newest, 0]);
    expect(same(await db.get(utf("hot")), bytesOf(LARGE, 8))).toBe(true);
    for (let round = 1; round <= 8; round++) expect(same(await db.get(utf(`cold${round}`)), bytesOf(LARGE, 10 + round))).toBe(true);
  });

  it("drops the reference of a deleted large put in a bottom merge", async () => {
    const name = freshName("large-compact");
    const fs = new MemoryFs();
    const db = await open(name, fs);
    for (let round = 1; round <= 5; round++) {
      await db.put(utf("gone"), bytesOf(LARGE, round));
      await ingest(db);
    }
    await db.delete(utf("gone"));
    await db.put(utf("other"), utf("v"));
    await ingest(db);
    await settle(db);
    for (let round = 0; round < 6; round++) {
      await db.put(utf(`pad${round}`), utf("v"));
      await ingest(db);
    }
    await settle(db);
    expect(refsOf(await loadLatestGeneration(fs)).flat()).toEqual([]);
    expect(await db.get(utf("gone"))).toBeUndefined();
  });
});

describe("valueContains over runs with large puts", () => {
  it("judges a large value of a run by its loaded bytes, and never loads one a newer write shadows", async () => {
    const name = freshName("large-contains");
    const fs = new MemoryFs();
    const db = await open(name, fs);
    const needle = utf("needle");
    const withNeedle = (seed: number) => {
      const value = bytesOf(LARGE, seed);
      value.set(needle, 1000);
      return value;
    };
    await db.batch((tx) => {
      tx.put(utf("match"), withNeedle(1));
      tx.put(utf("miss"), bytesOf(LARGE, 2));
      tx.put(utf("shadowed"), withNeedle(3));
      tx.put(utf("deleted"), withNeedle(4));
    });
    await ingest(db);
    await db.put(utf("shadowed"), utf("small, no match"));
    await db.delete(utf("deleted"));
    await ingest(db);
    await db.close();

    const again = await open(name, fs);
    const reads = watchValueReads(vi.spyOn);
    const hits = await collect(again.range({ valueContains: [needle] }));
    expect(hits.map((e) => text(e.key))).toEqual(["match"]);
    expect(same(hits[0]!.value, withNeedle(1))).toBe(true);
    // `match` and `miss` are read to judge them. The two a newer run shadows are not.
    expect(reads.count).toBe(2);
    expect(await again.count({ valueContains: [needle] })).toBe(1);
  });
});

describe("the ingest trigger", () => {
  it("flushes a database that writes nothing but large values", async () => {
    const name = freshName("large-trigger");
    const fs = new MemoryFs();
    const db = await openHarnessDb({ name, fs, ingest: createLocalIngestClient(new MeteredHost(() => fs, { maxWalBytes: 1024 * 1024 })), rowPostMs: 0 });
    opened.push(db);
    // 1 MiB of waiting ops flushes: a large put counts an eighth of that, whatever its size.
    for (let i = 0; i < 9; i++) await db.put(utf("k"), bytesOf(LARGE, i + 1));
    await vi.waitFor(async () => expect((await loadLatestGeneration(fs))?.runs.length).toBeGreaterThan(0), { timeout: 2000, interval: 5 });
    await db.sync();
    expect(same(await db.get(utf("k")), bytesOf(LARGE, 9))).toBe(true);
  });
});

describe("the database checker over large values", () => {
  it("folds the stored values into the state it reads from the files, and reports a live one that is gone", async () => {
    const name = freshName("large-check");
    const fs = new MemoryFs();
    const db = await open(name, fs);
    await db.put(utf("flushed"), bytesOf(LARGE, 1));
    await db.put(utf("replaced"), bytesOf(LARGE, 2));
    await ingest(db);
    await db.put(utf("replaced"), utf("small"));
    const waiting = await db.put(utf("waiting"), bytesOf(LARGE, 3));
    const report = await checkDatabase(fs, name);
    expect(report.problems).toEqual([]);
    expect(report.state.map((e) => [text(e.key), e.value.byteLength])).toEqual([["flushed", LARGE], ["replaced", 5], ["waiting", LARGE]]);
    expect(same(report.state[2]!.value, bytesOf(LARGE, 3))).toBe(true);
    const entries = await collect(db.range());
    expect(entries.map((e) => [text(e.key), e.value.byteLength])).toEqual(report.state.map((e) => [text(e.key), e.value.byteLength]));

    await withWalStore(name, "readwrite", (store) => store.delete([waiting, 0]));
    expect((await checkDatabase(fs, name)).problems).toEqual([`the large value [${waiting}, 0] of a live key is not stored`]);
  });
});
