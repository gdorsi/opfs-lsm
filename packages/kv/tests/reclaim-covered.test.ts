import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../src/index.js";
import { createLocalIngestClient, MeteredHost, ingest, MemoryFs, openHarnessDb, readStats, settle } from "../src/testing.js";
import { loadLatestGeneration } from "./latest-generation.js";
import { bytesOf, freshName, INLINE_MAX, MiB, same, utf, valueKeys } from "./large.js";

const VALUE_BYTES = 1024;
const ROWS = 8 * 1024;
const key = (i: number) => utf(`k${String(i).padStart(5, "0")}`);
const value = (i: number) => bytesOf(VALUE_BYTES, i + 1);

const opened: Db[] = [];
afterEach(async () => {
  for (const db of opened.splice(0)) await db.close();
});

async function open(): Promise<{ db: Db; fs: MemoryFs }> {
  const fs = new MemoryFs();
  const db = await openHarnessDb({ name: freshName("reclaim-covered"), fs, maxWalBytes: 1 << 30 });
  opened.push(db);
  return { db, fs };
}

async function flushRows(db: Db, from: number, to: number): Promise<void> {
  await db.batch((tx) => {
    for (let i = from; i < to; i++) tx.put(key(i), value(i));
  });
  await ingest(db);
}

/** 8 MiB of rows in key order: four flushes that the host merges into L1, then two that stay in L0. */
async function fill(db: Db, fs: MemoryFs): Promise<void> {
  for (let i = 0; i < 4; i++) await flushRows(db, i * 1536, (i + 1) * 1536);
  for (let i = 0; i < 2; i++) await flushRows(db, 6144 + i * 1024, 6144 + (i + 1) * 1024);
  const { runs } = (await loadLatestGeneration(fs))!;
  expect(runs.filter((r) => r.level === 0)).toHaveLength(2);
  expect(runs.filter((r) => r.level === 1).length).toBeGreaterThan(0);
  expect(runs.reduce((n, r) => n + r.bytes, 0)).toBeGreaterThan(8 * MiB);
}

const runFiles = (fs: MemoryFs) => fs.publishedPaths().filter((path) => /^l\d+\//.test(path));

/** Run file bytes the host read so far. */
async function hostRunBytesRead(db: Db): Promise<number> {
  let bytes = 0;
  for (const [kind, io] of Object.entries((await readStats(db)).host.fs.read)) {
    if (/^l\d+$/.test(kind)) bytes += io.bytes;
  }
  return bytes;
}

describe("a range delete that covers whole runs", () => {
  it("removes every run of a database it empties without reading one, and a later put reads back", async () => {
    const { db, fs } = await open();
    await fill(db, fs);
    const before = await hostRunBytesRead(db);

    await db.batch((tx) => tx.deleteRange({}));
    await settle(db);

    expect((await hostRunBytesRead(db)) - before).toBe(0);
    expect(runFiles(fs)).toEqual([]);
    expect(await db.count()).toBe(0);

    await db.put(key(7), utf("again"));
    await settle(db);
    expect(await db.get(key(7))).toEqual(utf("again"));
    expect(await db.count()).toBe(1);
  });

  it("drops the covered runs when the delete is flushed with rows written after it", async () => {
    const { db, fs } = await open();
    await fill(db, fs);
    const before = await hostRunBytesRead(db);

    await db.batch((tx) => tx.deleteRange({}));
    await db.put(key(7), utf("after"));
    await settle(db);

    expect((await hostRunBytesRead(db)) - before).toBe(0);
    expect(runFiles(fs)).toHaveLength(1);
    expect(await db.get(key(7))).toEqual(utf("after"));
    expect(await db.count()).toBe(1);
  });

  it("keeps the runs on disk for a view that started before the delete, until it ends", async () => {
    const { db, fs } = await open();
    await fill(db, fs);
    const filled = runFiles(fs);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const read = db.view(async (snap) => {
      await held;
      return { count: await snap.count(), last: await snap.get(key(ROWS - 1)) };
    });

    await db.batch((tx) => tx.deleteRange({}));
    await settle(db);
    expect(runFiles(fs)).toEqual(filled);
    expect(await db.count()).toBe(0);

    release();
    const seen = await read;
    expect(seen.count).toBe(ROWS);
    expect(same(seen.last, value(ROWS - 1))).toBe(true);
    await settle(db);
    expect(runFiles(fs)).toEqual([]);
  });
});

describe("a range delete that covers a run in part", () => {
  it("rewrites that run without the deleted rows, and leaves the other runs as they are", async () => {
    const { db, fs } = await open();
    await fill(db, fs);
    const filled = (await loadLatestGeneration(fs))!.runs;
    const holds = (i: number) => filled.filter((r) => Buffer.compare(r.range!.smallest, key(i)) <= 0 && Buffer.compare(key(i), r.range!.largest) <= 0);
    // Rows 100 to 199 sit inside one L1 run.
    const [partly] = holds(100);
    expect(holds(199)).toEqual([partly]);
    expect(holds(99)).toEqual([partly]);
    const before = await hostRunBytesRead(db);

    await db.batch((tx) => tx.deleteRange({ start: key(100), endExclusive: key(200) }));
    await settle(db);

    expect((await hostRunBytesRead(db)) - before).toBeGreaterThan(0);
    const after = (await loadLatestGeneration(fs))!;
    expect(after.marks).toEqual([]);
    const others = filled.filter((r) => r !== partly).map((r) => r.path);
    expect(after.runs.map((r) => r.path)).toEqual(expect.arrayContaining(others));
    const rewritten = after.runs.filter((r) => !others.includes(r.path));
    expect(rewritten).toHaveLength(1);
    expect(partly!.bytes - rewritten[0]!.bytes).toBeGreaterThan(90 * VALUE_BYTES);
    expect(runFiles(fs)).toEqual(after.runs.map((r) => r.path).sort());

    expect(await db.count()).toBe(ROWS - 100);
    expect(same(await db.get(key(99)), value(99))).toBe(true);
    expect(await db.get(key(100))).toBeUndefined();
    expect(await db.get(key(199))).toBeUndefined();
    expect(same(await db.get(key(200)), value(200))).toBe(true);
  });
});

describe("a large value of a dropped run", () => {
  const GRACE = 60_000;

  it("is freed once the grace period is over", async () => {
    const fs = new MemoryFs();
    const name = freshName("reclaim-covered-large");
    const clock = { now: 0 };
    const host = new MeteredHost(() => fs, { maxWalBytes: 1 << 30, now: () => clock.now, valueGraceMs: GRACE });
    const db = await openHarnessDb({ name, fs, ingest: createLocalIngestClient(host), rowPostMs: 0 });
    opened.push(db);
    const seq = await db.put(utf("large"), bytesOf(INLINE_MAX + 1));
    await ingest(db);
    expect(runFiles(fs)).toHaveLength(1);

    await db.batch((tx) => tx.deleteRange({}));
    await settle(db);
    expect(runFiles(fs)).toEqual([]);
    expect(await valueKeys(name)).toEqual([[seq, 0]]);

    clock.now = GRACE;
    await ingest(db);
    expect(await valueKeys(name)).toEqual([]);
  });
});
