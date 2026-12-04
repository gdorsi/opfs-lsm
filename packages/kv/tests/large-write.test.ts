import { afterEach, describe, expect, it } from "vitest";
import { ConstraintError, type ChangeEvent, type Db } from "../src/index.js";
import { CheckedBatch, checkDbName, flushBytes } from "../src/check.js";
import { decodeOps, encodeOps, openTabWal } from "../src/idb/wal.js";
import { asSeq } from "../src/seq.js";
import { createLocalIngestClient, EngineHost, MemoryFs } from "../src/testing.js";
import { refuseWalAppends } from "./sim/byte-budget.js";
import { bytesOf, freshName, INLINE_MAX, MiB, openLarge, recordSeqs, same, utf, valueKeys, withWalStore } from "./large.js";

const opened: Db[] = [];
const cleanups: (() => void)[] = [];
afterEach(async () => {
  for (const db of opened.splice(0)) await db.close();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function open(name: string, fs = new MemoryFs(), writerId?: string): Promise<Db> {
  const db = await openLarge(name, fs, writerId ? { writerId } : {});
  opened.push(db);
  return db;
}

const storedValue = (name: string, seq: number, at: number) => withWalStore<Uint8Array | undefined>(name, "readonly", (store) => store.get([seq, at]));

describe("the WAL row of a batch with large puts", () => {
  it("holds each large put's key and no value byte, and numbers them in batch order", () => {
    const batch = new CheckedBatch();
    batch.add({ type: "put", key: utf("small"), value: utf("v") });
    batch.add({ type: "put", key: utf("first"), value: bytesOf(INLINE_MAX + 1, 1) });
    batch.add({ type: "del", key: utf("gone") });
    batch.add({ type: "put", key: utf("second"), value: bytesOf(2 * MiB, 2) });
    const row = encodeOps(batch.ops);
    expect(row.byteLength).toBeLessThan(100);
    expect(decodeOps(row, asSeq(7))).toEqual([
      { type: "put", key: utf("small"), value: utf("v") },
      { type: "putLarge", key: utf("first"), at: 0 },
      { type: "del", key: utf("gone") },
      { type: "putLarge", key: utf("second"), at: 1 },
    ]);
    expect(batch.large.map((value) => value.byteLength)).toEqual([INLINE_MAX + 1, 2 * MiB]);
  });

  it("keeps a copy of a large value, so the caller may change its buffer after the put", () => {
    const batch = new CheckedBatch();
    const value = bytesOf(INLINE_MAX + 1, 3);
    batch.add({ type: "put", key: utf("k"), value });
    value.fill(0);
    expect(same(batch.large[0], bytesOf(INLINE_MAX + 1, 3))).toBe(true);
  });

  it("counts a large put toward a flush by its key and a fixed share, never by its value", () => {
    const batch = new CheckedBatch();
    batch.add({ type: "put", key: utf("k"), value: bytesOf(8 * MiB) });
    expect(flushBytes(batch.ops)).toBe(1 + MiB / 8);
  });
});

describe("a large put", () => {
  it("stores a value of 1 MiB in its record, and one byte more beside it under [seq, at]", async () => {
    const name = freshName("large-write");
    const db = await open(name);
    const inline = await db.put(utf("inline"), bytesOf(INLINE_MAX, 1));
    expect(await valueKeys(name)).toEqual([]);
    const apart = await db.put(utf("apart"), bytesOf(INLINE_MAX + 1, 2));
    expect(await valueKeys(name)).toEqual([[apart, 0]]);
    expect(same(await storedValue(name, apart, 0), bytesOf(INLINE_MAX + 1, 2))).toBe(true);
    expect(await recordSeqs(name)).toEqual([inline, apart]);
  });

  it("stores every large value of a batch in the batch's transaction, numbered from 0", async () => {
    const name = freshName("large-write");
    const db = await open(name);
    const seq = await db.batch((tx) => {
      tx.put(utf("a"), bytesOf(INLINE_MAX + 1, 1));
      tx.put(utf("small"), utf("v"));
      tx.put(utf("b"), bytesOf(INLINE_MAX + 2, 2));
    });
    expect(await valueKeys(name)).toEqual([[seq, 0], [seq, 1]]);
    expect(same(await storedValue(name, seq, 1), bytesOf(INLINE_MAX + 2, 2))).toBe(true);
  });

  it("leaves the seqs gapless: the next write takes the next seq, and a reopen reads the head", async () => {
    const name = freshName("large-write");
    const fs = new MemoryFs();
    const db = await open(name, fs);
    const first = await db.put(utf("a"), bytesOf(INLINE_MAX + 1));
    expect(await db.put(utf("b"), utf("v"))).toBe(first + 1);
    expect(await db.put(utf("c"), bytesOf(INLINE_MAX + 1))).toBe(first + 2);
    await db.close();
    const wal = await openTabWal(checkDbName(name), undefined, async () => {});
    expect((await wal.meta()).head).toBe(first + 2);
    expect((await wal.tail(asSeq(0))).records.map((record) => record.seq)).toEqual([first, first + 1, first + 2]);
    wal.close();
    const again = await open(name, fs);
    expect(await again.put(utf("d"), utf("v"))).toBe(first + 3);
  });

  it("stores the large value an update writes, under the seq the update took", async () => {
    const name = freshName("large-write");
    const fs = new MemoryFs();
    const db = await open(name, fs, "w1");
    const other = await open(name, fs, "w2");
    await db.put(utf("n"), utf("0"));
    // The other handle writes first, so the update's row loses its seq and it writes in a transaction of its own.
    await Promise.all([other.put(utf("x"), utf("y")), db.update([utf("n")], (_values, tx) => tx.put(utf("big"), bytesOf(INLINE_MAX + 5, 9)))]);
    const wal = await openTabWal(checkDbName(name), undefined, async () => {});
    const { records } = await wal.tail(asSeq(0));
    wal.close();
    const written = records.filter((record) => record.ops.some((op) => op.type === "putLarge"));
    expect(written).toHaveLength(1);
    expect(await valueKeys(name)).toContainEqual([written[0]!.seq, 0]);
    expect(same(await storedValue(name, written[0]!.seq, 0), bytesOf(INLINE_MAX + 5, 9))).toBe(true);
  });
});

describe("the limits of large values", () => {
  it("takes a value of 64 MiB and refuses one byte more, before it copies it", async () => {
    const db = await open(freshName("large-limit"));
    await expect(db.put(utf("k"), new Uint8Array(64 * MiB + 1))).rejects.toBeInstanceOf(ConstraintError);
    await expect(db.put(utf("k"), new Uint8Array(64 * MiB))).resolves.toBeGreaterThan(0);
  });

  it("refuses a batch whose large values pass 64 MiB together, and commits none of it", async () => {
    const name = freshName("large-limit");
    const db = await open(name);
    const half = new Uint8Array(32 * MiB + 1);
    await expect(
      db.batch((tx) => {
        tx.put(utf("a"), half);
        tx.put(utf("b"), half);
      }),
    ).rejects.toThrow(/batch holds over 67108864 bytes of large values/);
    expect(await valueKeys(name)).toEqual([]);
    expect(await recordSeqs(name)).toEqual([]);
  });

  it("counts a large value toward the 64 MiB and not toward the 8 MiB of the batch", async () => {
    const name = freshName("large-limit");
    const db = await open(name);
    const seq = await db.batch((tx) => {
      for (let i = 0; i < 63; i++) tx.put(utf(`k${i}`), new Uint8Array(INLINE_MAX + 1));
      for (let i = 0; i < 7; i++) tx.put(utf(`inline${i}`), new Uint8Array(INLINE_MAX));
    });
    expect(await valueKeys(name)).toHaveLength(63);
    expect((await valueKeys(name))[62]).toEqual([seq, 62]);
  });
});

describe("a large put the browser refuses", () => {
  const origin = { free: 0 };

  /** A handle whose host keeps no reserve: `makeRoom` stands for the room a release would make. */
  async function openRefusing(name: string, makeRoom: () => void): Promise<Db> {
    const fs = new MemoryFs();
    cleanups.push(refuseWalAppends(name, origin));
    const client = createLocalIngestClient(new EngineHost(() => fs));
    const db = await openLarge(name, fs, { ingest: { ...client, makeRoom: async () => makeRoom() } });
    opened.push(db);
    return db;
  }

  it("commits neither its record nor its value when the transaction aborts", async () => {
    const name = freshName("large-refused");
    origin.free = 1 << 30;
    // No room is made, so the retry is refused too.
    const db = await openRefusing(name, () => undefined);
    const kept = await db.put(utf("kept"), utf("v"));
    origin.free = 0;
    await expect(db.put(utf("big"), bytesOf(INLINE_MAX + 1))).rejects.toThrow(/storage is full/);
    expect(await recordSeqs(name)).toEqual([kept]);
    expect(await valueKeys(name)).toEqual([]);
  });

  it("commits both on the retry once there is room", async () => {
    const name = freshName("large-refused");
    origin.free = 0;
    const db = await openRefusing(name, () => void (origin.free = 1 << 30));
    const seq = await db.put(utf("big"), bytesOf(INLINE_MAX + 1, 4));
    expect(await recordSeqs(name)).toEqual([seq]);
    expect(await valueKeys(name)).toEqual([[seq, 0]]);
    expect(same(await storedValue(name, seq, 0), bytesOf(INLINE_MAX + 1, 4))).toBe(true);
  });
});

describe("the change event of a large put", () => {
  it("names the key and carries no value, in the writer and in another handle", async () => {
    const name = freshName("large-changes");
    const fs = new MemoryFs();
    const writer = await open(name, fs, "w1");
    const reader = await open(name, fs, "w2");
    const seen: Record<string, ChangeEvent[]> = { writer: [], reader: [] };
    writer.changes((event) => seen.writer!.push(event));
    reader.changes((event) => seen.reader!.push(event));
    const seq = await writer.batch((tx) => {
      tx.put(utf("big"), bytesOf(INLINE_MAX + 1));
      tx.put(utf("small"), utf("v"));
    });
    await reader.sync();
    for (const events of [seen.writer!, seen.reader!]) {
      expect(events).toHaveLength(1);
      const event = events[0] as Extract<ChangeEvent, { kind: "append" }>;
      expect(event.seq).toBe(seq);
      expect(event.ops.map((op) => op.type)).toEqual(["putLarge", "put"]);
      expect(event.ops[0]).toMatchObject({ type: "putLarge", key: utf("big") });
      expect("value" in event.ops[0]!).toBe(false);
    }
  });
});
