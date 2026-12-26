import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../src/index.js";
import { checkDbName } from "../src/check.js";
import { deleteValues, openExistingWal, storedValues } from "../src/idb/wal.js";
import { pinsOf } from "../src/locks.js";
import { asGeneration, asSeq } from "../src/seq.js";
import { createLocalIngestClient, MeteredHost, ingest, MemoryFs } from "../src/testing.js";
import { compactHost } from "./compact-host.js";
import { publish } from "./runs.js";
import { bytesOf, freshName, INLINE_MAX, openLarge, same, utf, valueKeys } from "./large.js";

const LARGE = INLINE_MAX + 1;
const GRACE = 60_000;
const WAIT = { timeout: 2000, interval: 5 };

const opened: Db[] = [];
const releases: (() => void)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const release of releases.splice(0)) release();
  for (const db of opened.splice(0)) await db.close();
});

/** A database on a host whose clock the test moves. */
function setup() {
  const name = freshName("large-gc");
  const fs = new MemoryFs();
  const clock = { now: 0 };
  const host = new MeteredHost(() => fs, { now: () => clock.now, valueGraceMs: GRACE });
  const open = async (): Promise<Db> => {
    const db = await openLarge(name, fs, { ingest: createLocalIngestClient(host) });
    opened.push(db);
    return db;
  };
  return { name, fs, clock, host, open };
}

/** A flush, then the pass that follows it: the host sweeps, and frees the values whose wait is over. */
const pass = (db: Db) => ingest(db);

/** Two writes of `k` in one flush: the first value is in no run, so nothing refers to it once it is flushed. */
async function overwritten(db: Db): Promise<{ old: number; live: number }> {
  const old = await db.put(utf("k"), bytesOf(LARGE, 1));
  const live = await db.put(utf("k"), bytesOf(LARGE, 2));
  await pass(db);
  return { old, live };
}

/** Holds Web Lock `name` shared until the test ends or the release is called, as a tab's pin is held. */
async function holdShared(name: string): Promise<() => void> {
  const release = await new Promise<() => void>((granted) => {
    void navigator.locks.request(name, { mode: "shared" }, () => new Promise<void>((done) => granted(done)));
  });
  releases.push(release);
  return release;
}

describe("freeing a large value nothing refers to", () => {
  it("keeps it until it has been unreferenced for the grace period, then frees it and nothing else", async () => {
    const { name, clock, open } = setup();
    const db = await open();
    const kept = await db.put(utf("other"), bytesOf(LARGE, 9));
    const { old, live } = await overwritten(db);
    expect(await valueKeys(name)).toEqual([[kept, 0], [old, 0], [live, 0]]);
    clock.now = GRACE - 1;
    await pass(db);
    expect(await valueKeys(name)).toEqual([[kept, 0], [old, 0], [live, 0]]);
    clock.now = GRACE;
    await pass(db);
    expect(await valueKeys(name)).toEqual([[kept, 0], [live, 0]]);
    expect(same(await db.get(utf("k")), bytesOf(LARGE, 2))).toBe(true);
    expect(same(await db.get(utf("other")), bytesOf(LARGE, 9))).toBe(true);
  });

  it("keeps the value of a record that is not flushed yet, however long it waits", async () => {
    const { name, clock, host, open } = setup();
    const db = await open();
    await db.put(utf("flushed"), utf("v"));
    await pass(db);
    const first = await db.put(utf("k"), bytesOf(LARGE, 1));
    const second = await db.put(utf("k"), bytesOf(LARGE, 2));
    // A pass with no flush before it: the two records stay in the WAL.
    await compactHost(host, name);
    clock.now = 10 * GRACE;
    await compactHost(host, name);
    expect(await valueKeys(name)).toEqual([[first, 0], [second, 0]]);
    await db.view(async (snap) => expect(same(await snap.get(utf("k")), bytesOf(LARGE, 2))).toBe(true));
  });

  it("frees the values a compaction dropped, and keeps the newest of each key", async () => {
    const { name, clock, open } = setup();
    const db = await open();
    const seqs: number[] = [];
    for (let round = 1; round <= 8; round++) {
      seqs.push(await db.put(utf("k"), bytesOf(LARGE, round)));
      await pass(db);
    }
    clock.now = GRACE;
    await pass(db);
    clock.now = 2 * GRACE;
    await pass(db);
    expect(await valueKeys(name)).toEqual([[seqs[7], 0]]);
    expect(same(await db.get(utf("k")), bytesOf(LARGE, 8))).toBe(true);
  });

  it("frees it by itself once the grace period ends, with no write to start a pass", async () => {
    const name = freshName("large-gc");
    const fs = new MemoryFs();
    const host = new MeteredHost(() => fs, { maxWalBytes: 1 << 30, valueGraceMs: 30 });
    const db = await openLarge(name, fs, { ingest: createLocalIngestClient(host) });
    opened.push(db);
    const { live } = await overwritten(db);
    await vi.waitFor(async () => expect(await valueKeys(name)).toEqual([[live, 0]]), WAIT);
  });

  it("frees it once a tab that held the reclaim lock across the due time lets go, with no write to start a pass", async () => {
    const name = freshName("large-gc");
    const fs = new MemoryFs();
    const db = await openLarge(name, fs, { ingest: createLocalIngestClient(new MeteredHost(() => fs, { maxWalBytes: 1 << 30, valueGraceMs: 30 })) });
    opened.push(db);
    const loading = await holdShared(`opfs-lsm-reclaim/${name}`);
    const { live } = await overwritten(db);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(await valueKeys(name)).toHaveLength(2);
    loading();
    await vi.waitFor(async () => expect(await valueKeys(name)).toEqual([[live, 0]]), WAIT);
  });

  it("frees it when it is due while other handles keep opening", async () => {
    const name = freshName("large-gc");
    const fs = new MemoryFs();
    const host = new MeteredHost(() => fs, { maxWalBytes: 1 << 30, valueGraceMs: 100 });
    const db = await openLarge(name, fs, { ingest: createLocalIngestClient(host) });
    opened.push(db);
    const { live } = await overwritten(db);
    // A pass that meets a handle mid-open waits another grace. The pauses differ, so the opens cannot keep in step with the passes.
    for (let i = 0; i < 40 && (await valueKeys(name)).length > 1; i++) {
      const other = await openLarge(name, fs, { ingest: createLocalIngestClient(host) });
      await other.close();
      await new Promise((resolve) => setTimeout(resolve, 20 + 13 * (i % 5)));
    }
    expect(await valueKeys(name)).toEqual([[live, 0]]);
  });

  it("frees what an earlier host left unreferenced, in a later session that only reads", async () => {
    const name = freshName("large-gc");
    const fs = new MemoryFs();
    const first = await openLarge(name, fs, { ingest: createLocalIngestClient(new MeteredHost(() => fs, { maxWalBytes: 1 << 30, valueGraceMs: GRACE })) });
    const { live } = await overwritten(first);
    await first.close();
    expect(await valueKeys(name)).toHaveLength(2);
    const reader = await openLarge(name, fs, { ingest: createLocalIngestClient(new MeteredHost(() => fs, { maxWalBytes: 1 << 30, valueGraceMs: 30 })) });
    opened.push(reader);
    await vi.waitFor(async () => expect(await valueKeys(name)).toEqual([[live, 0]]), WAIT);
    expect(await reader.get(utf("k"))).toBeDefined();
  });

  it("frees the values of a database emptied by a range delete of every key, once its runs are gone", async () => {
    const { name, clock, open } = setup();
    const db = await open();
    await db.put(utf("k"), bytesOf(LARGE, 1));
    await pass(db);
    await db.batch((tx) => tx.deleteRange({}));
    await pass(db);
    expect(await valueKeys(name)).toHaveLength(1);
    expect(await db.get(utf("k"))).toBeUndefined();
    clock.now = GRACE;
    await pass(db);
    expect(await valueKeys(name)).toEqual([]);
    const again = await db.put(utf("k"), bytesOf(LARGE, 3));
    expect(await valueKeys(name)).toEqual([[again, 0]]);
    expect(same(await db.get(utf("k")), bytesOf(LARGE, 3))).toBe(true);
  });
});

describe("a reader of an older state", () => {
  it("keeps the value a view reads: the pass frees it only after the view returned", async () => {
    const { name, clock, open } = setup();
    const db = await open();
    const old = await db.put(utf("k"), bytesOf(LARGE, 1));
    let live = 0;
    await db.view(async (snap) => {
      live = await db.put(utf("k"), bytesOf(LARGE, 2));
      await pass(db);
      clock.now = GRACE;
      await pass(db);
      expect(await valueKeys(name)).toEqual([[old, 0], [live, 0]]);
      expect(same(await snap.get(utf("k")), bytesOf(LARGE, 1))).toBe(true);
    });
    await vi.waitFor(async () => expect(await pinsOf(name)).toHaveLength(1), WAIT);
    await pass(db);
    expect(await valueKeys(name)).toEqual([[live, 0]]);
  });

  it("keeps the value a range iterator still reads", async () => {
    const { name, clock, open } = setup();
    const db = await open();
    await db.put(utf("a"), utf("small"));
    const old = await db.put(utf("k"), bytesOf(LARGE, 1));
    const iterator = db.range()[Symbol.asyncIterator]();
    expect((await iterator.next()).done).toBe(false);
    const live = await db.put(utf("k"), bytesOf(LARGE, 2));
    await pass(db);
    clock.now = GRACE;
    await pass(db);
    expect(await valueKeys(name)).toEqual([[old, 0], [live, 0]]);
    const step = await iterator.next();
    expect(same(step.value!.value, bytesOf(LARGE, 1))).toBe(true);
    await iterator.return!();
    await vi.waitFor(async () => expect(await pinsOf(name)).toHaveLength(1), WAIT);
    await pass(db);
    expect(await valueKeys(name)).toEqual([[live, 0]]);
  });

  it.each([
    ["a tab on another state holds its pin", (name: string) => `opfs-lsm-pin/${name}/0.0`],
    ["a tab is inside openDb, which holds the open lock", (name: string) => `opfs-lsm-open/${name}`],
  ])("blocks the pass while %s", async (_what, lock) => {
    const { name, clock, open } = setup();
    const db = await open();
    const { old, live } = await overwritten(db);
    const release = await holdShared(lock(name));
    clock.now = GRACE;
    await pass(db);
    expect(await valueKeys(name)).toEqual([[old, 0], [live, 0]]);
    release();
    await vi.waitFor(async () => expect(await pinsOf(name)).toHaveLength(1), WAIT);
    await pass(db);
    expect(await valueKeys(name)).toEqual([[live, 0]]);
  });

  it("blocks the pass while a manifest other than the recorded one is in the folder", async () => {
    const { name, fs, clock, open } = setup();
    const db = await open();
    const { old, live } = await overwritten(db);
    await publish(fs, "m/0000000000000099.mft", Uint8Array.of(1, 2, 3));
    clock.now = GRACE;
    await pass(db);
    expect(await valueKeys(name)).toEqual([[old, 0], [live, 0]]);
    await fs.remove("m/0000000000000099.mft");
    await pass(db);
    expect(await valueKeys(name)).toEqual([[live, 0]]);
  });

  it("is read by a second handle that lagged behind two flushes", async () => {
    const { name, clock, open } = setup();
    const writer = await open();
    const reader = await open();
    await writer.put(utf("k"), bytesOf(LARGE, 1));
    await reader.sync();
    await reader.view(async (snap) => {
      await writer.put(utf("k"), bytesOf(LARGE, 2));
      await pass(writer);
      await writer.put(utf("k"), bytesOf(LARGE, 3));
      await pass(writer);
      clock.now = GRACE;
      await pass(writer);
      expect(same(await snap.get(utf("k")), bytesOf(LARGE, 1))).toBe(true);
    });
    await reader.sync();
    expect(same(await reader.get(utf("k")), bytesOf(LARGE, 3))).toBe(true);
    await vi.waitFor(async () => expect(new Set(await pinsOf(name)).size).toBe(1), WAIT);
    clock.now = 2 * GRACE;
    await pass(writer);
    clock.now = 3 * GRACE;
    await pass(writer);
    expect((await valueKeys(name)).length).toBeLessThan(3);
    expect(same(await writer.get(utf("k")), bytesOf(LARGE, 3))).toBe(true);
  });
});

describe("the delete of a pass", () => {
  it("deletes nothing when the recorded state is not the one the values were judged against", async () => {
    const { name, open } = setup();
    const db = await open();
    const { old, live } = await overwritten(db);
    const wal = (await openExistingWal(checkDbName(name)))!;
    const { generation, ingestedThrough } = await storedValues(wal);
    expect(await deleteValues(wal, asGeneration(generation + 1), ingestedThrough, [[old, 0]])).toBe(false);
    expect(await deleteValues(wal, generation, asSeq(ingestedThrough - 1), [[old, 0]])).toBe(false);
    expect(await valueKeys(name)).toEqual([[old, 0], [live, 0]]);
    expect(await deleteValues(wal, generation, ingestedThrough, [[old, 0]])).toBe(true);
    expect(await valueKeys(name)).toEqual([[live, 0]]);
    wal.close();
  });
});

describe("a handle's pins", () => {
  it("name the state it reads: the empty one, then each generation it installs, and none once it closed", async () => {
    const { name, open } = setup();
    const db = await open();
    await vi.waitFor(async () => expect(await pinsOf(name)).toEqual(["0.0"]), WAIT);
    const seq = await db.put(utf("k"), utf("v"));
    await pass(db);
    await vi.waitFor(async () => expect(await pinsOf(name)).toEqual([`1.${seq}`]), WAIT);
    const cleared = await db.batch((tx) => tx.deleteRange({}));
    await pass(db);
    const { generation, ingestedThrough } = await storedValues((await openExistingWal(checkDbName(name)))!);
    expect(ingestedThrough).toBe(cleared);
    await vi.waitFor(async () => expect(await pinsOf(name)).toEqual([`${generation}.${cleared}`]), WAIT);
    await db.close();
    opened.pop();
    await vi.waitFor(async () => expect(await pinsOf(name)).toEqual([]), WAIT);
  });

  it("cover an open from before it reads its first tail: the host counts openDb as a pin of no state", async () => {
    const { name, open } = setup();
    const first = await open();
    await first.put(utf("k"), bytesOf(LARGE, 1));
    await first.close();
    opened.pop();

    const during: Promise<string[] | undefined>[] = [];
    const getAll = IDBObjectStore.prototype.getAll;
    vi.spyOn(IDBObjectStore.prototype, "getAll").mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.name === "wal") during.push(pinsOf(name));
      return getAll.apply(this, args);
    });
    await open();
    expect(during.length).toBeGreaterThan(0);
    expect(await during[0]).toContain("open");
    await vi.waitFor(async () => expect(await pinsOf(name)).toEqual(["0.0"]), WAIT);
  });
});
