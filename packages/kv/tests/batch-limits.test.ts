import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConstraintError } from "../src/index.js";
import { openHarnessDb, __resetMemoryFsForTests, ingest } from "../src/testing.js";

const NAME = "batch-limits-test";
const enc = new TextEncoder();

function wipe(): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(`opfs-lsm-wal/${NAME}`);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();
  });
}

beforeEach(async () => {
  __resetMemoryFsForTests(NAME);
  await wipe();
});

afterEach(() => {
  __resetMemoryFsForTests(NAME);
});

const key = (i: number) => enc.encode(`k${String(i).padStart(6, "0")}`);

describe("batch limits", () => {
  it("commits a batch of 20,000 ops and reads every key before and after a flush", async () => {
    const db = await openHarnessDb({ name: NAME, forceMemory: true });
    const count = 20_000;
    await db.batch((tx) => {
      for (let i = 0; i < count; i++) tx.put(key(i), enc.encode(String(i)));
    });
    const scan = async () => {
      let n = 0;
      for await (const _ of db.range()) n++;
      return n;
    };
    expect(await scan()).toBe(count);
    await ingest(db);
    expect(await scan()).toBe(count);
    expect(await db.get(key(count - 1))).toEqual(enc.encode(String(count - 1)));
    await db.close();
  });

  it("counts 256 bytes per op: 40,000 one-byte deletes are over the limit, 30,000 are not", async () => {
    const db = await openHarnessDb({ name: NAME, forceMemory: true });
    const deletes = (count: number) =>
      db.batch((tx) => {
        for (let i = 0; i < count; i++) tx.delete(new Uint8Array([i & 255]));
      });
    await db.put(new Uint8Array([7]), enc.encode("kept"));
    const refused = await deletes(40_000).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(ConstraintError);
    expect((refused as Error).message).toContain("counting 256 per op");
    expect(await db.get(new Uint8Array([7]))).toEqual(enc.encode("kept"));
    await deletes(30_000);
    expect(await db.get(new Uint8Array([7]))).toBeUndefined();
    await db.close();
  });

  it("stores a key of 8 KiB, and rejects one a byte longer in every call that takes a key, or two bytes longer as a range bound", async () => {
    const db = await openHarnessDb({ name: NAME, forceMemory: true });
    const longest = new Uint8Array(8 * 1024).fill(0x6b);
    const over = new Uint8Array(8 * 1024 + 1).fill(0x6b);
    const overBound = new Uint8Array(8 * 1024 + 2).fill(0x6b);
    await db.put(longest, enc.encode("v"));
    const calls: Record<string, () => Promise<unknown>> = {
      put: () => db.put(over, enc.encode("v")),
      delete: () => db.delete(over),
      "deleteRange start": () => db.batch((tx) => tx.deleteRange({ start: overBound })),
      "deleteRange endExclusive": () => db.batch((tx) => tx.deleteRange({ endExclusive: overBound })),
      update: () => db.update([over], () => undefined),
      get: () => db.get(over),
      getMany: () => db.getMany([longest, over]),
      range: () => db.range({ start: overBound })[Symbol.asyncIterator]().next(),
      count: () => db.count({ endExclusive: overBound }),
    };
    for (const [name, call] of Object.entries(calls)) {
      const failed = await call().then(
        () => "resolved",
        (err: unknown) => (err instanceof ConstraintError ? "ConstraintError" : String(err)),
      );
      expect(`${name}: ${failed}`).toBe(`${name}: ConstraintError`);
    }
    expect(await db.count({ endExclusive: over })).toBe(1);
    expect(await db.get(longest)).toEqual(enc.encode("v"));
    await db.close();
  });

  it("stores a batch of exactly 8 MiB, counting 256 bytes per op, and rejects one byte more", async () => {
    const db = await openHarnessDb({ name: NAME, forceMemory: true });
    const limit = 8 * 1024 * 1024;
    const MiB = 1024 * 1024;
    // Eight puts of values that each stay in the record: seven of 1 MiB, and one that fills the batch.
    const last = limit - 8 * (256 + key(0).byteLength) - 7 * MiB;
    const fill = (extra: number) =>
      db.batch((tx) => {
        for (let i = 0; i < 7; i++) tx.put(key(i), new Uint8Array(MiB));
        tx.put(key(7), new Uint8Array(last + extra));
      });
    await expect(fill(1)).rejects.toBeInstanceOf(ConstraintError);
    expect(await db.get(key(7))).toBeUndefined();
    await fill(0);
    expect((await db.get(key(7)))?.byteLength).toBe(last);
    await db.close();
  });

  it("rejects a batch over 8 MiB of keys and values and writes none of it", async () => {
    const db = await openHarnessDb({ name: NAME, forceMemory: true });
    const value = new Uint8Array(1024 * 1024);
    await expect(
      db.batch((tx) => {
        for (let i = 0; i < 9; i++) tx.put(key(i), value);
      }),
    ).rejects.toBeInstanceOf(ConstraintError);
    expect(await db.get(key(0))).toBeUndefined();
    await db.close();
  });
});
