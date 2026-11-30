import { afterEach, describe, expect, it, vi } from "vitest";
import { CorruptDatabaseError, type Db, type Entry } from "../src/index.js";
import { MemoryFs } from "../src/testing.js";
import { bytesOf, freshName, INLINE_MAX, MiB, openLarge, same, utf, valueKeys, watchValueReads, withWalStore } from "./large.js";

const opened: Db[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const db of opened.splice(0)) await db.close();
});

async function open(name = freshName("large-read"), fs = new MemoryFs(), writerId?: string): Promise<Db> {
  const db = await openLarge(name, fs, writerId ? { writerId } : {});
  opened.push(db);
  return db;
}

const LARGE = INLINE_MAX + 1;
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const keysOf = (entries: readonly Entry[]) => entries.map((e) => text(e.key));

async function collect(scan: AsyncIterable<Entry>): Promise<Entry[]> {
  const out: Entry[] = [];
  for await (const entry of scan) out.push(entry);
  return out;
}

/** Keys `a` to `e`: `b` and `d` hold large values, the others small ones. */
async function mixed(db: Db): Promise<void> {
  await db.batch((tx) => {
    tx.put(utf("a"), utf("small a"));
    tx.put(utf("b"), bytesOf(LARGE, 2));
    tx.put(utf("c"), utf("small c"));
    tx.put(utf("d"), bytesOf(LARGE + 7, 4));
    tx.put(utf("e"), utf("small e"));
  });
}

describe("get of a large value", () => {
  it.each([
    ["1 MiB, the longest a record holds", INLINE_MAX],
    ["1 MiB and a byte", INLINE_MAX + 1],
    ["64 MiB, the longest a value may be", 64 * MiB],
  ])("reads back %s, before and after a reopen", async (_what, bytes) => {
    const name = freshName("large-read");
    const fs = new MemoryFs();
    const db = await open(name, fs);
    const value = bytesOf(bytes, 5);
    await db.put(utf("k"), value);
    expect(same(await db.get(utf("k")), value)).toBe(true);
    await db.close();
    const again = await open(name, fs);
    expect(same(await again.get(utf("k")), value)).toBe(true);
  });

  it("hands out a copy each time: changing one changes no later read", async () => {
    const db = await open();
    await db.put(utf("k"), bytesOf(LARGE, 1));
    const [first, second] = await Promise.all([db.get(utf("k")), db.get(utf("k"))]);
    expect(first!.buffer).not.toBe(second!.buffer);
    first!.fill(0);
    expect(same(second, bytesOf(LARGE, 1))).toBe(true);
    expect(same(await db.get(utf("k")), bytesOf(LARGE, 1))).toBe(true);
  });

  it("reads the newest of several writes of a key, large over small and small over large", async () => {
    const db = await open();
    await db.put(utf("k"), utf("small"));
    await db.put(utf("k"), bytesOf(LARGE, 1));
    expect(same(await db.get(utf("k")), bytesOf(LARGE, 1))).toBe(true);
    await db.put(utf("k"), bytesOf(LARGE, 2));
    expect(same(await db.get(utf("k")), bytesOf(LARGE, 2))).toBe(true);
    await db.put(utf("k"), utf("small again"));
    expect(text((await db.get(utf("k")))!)).toBe("small again");
    await db.delete(utf("k"));
    expect(await db.get(utf("k"))).toBeUndefined();
  });

  it("is read by a second handle after its sync", async () => {
    const name = freshName("large-read");
    const fs = new MemoryFs();
    const writer = await open(name, fs, "w1");
    const reader = await open(name, fs, "w2");
    await writer.put(utf("k"), bytesOf(LARGE, 3));
    await reader.sync();
    expect(same(await reader.get(utf("k")), bytesOf(LARGE, 3))).toBe(true);
  });

  it("rejects with CorruptDatabaseError when the stored value is gone, at the read and not at the open", async () => {
    const name = freshName("large-read");
    const fs = new MemoryFs();
    const db = await open(name, fs);
    await db.put(utf("small"), utf("v"));
    const seq = await db.put(utf("k"), bytesOf(LARGE));
    await db.close();
    await withWalStore(name, "readwrite", (store) => store.delete([seq, 0]));
    const again = await open(name, fs);
    expect(text((await again.get(utf("small")))!)).toBe("v");
    await expect(again.get(utf("k"))).rejects.toBeInstanceOf(CorruptDatabaseError);
  });
});

describe("getMany with large values", () => {
  it("returns large and small values and missing keys in the order of the keys", async () => {
    const db = await open();
    await mixed(db);
    const values = await db.getMany([utf("d"), utf("zz"), utf("a"), utf("b")]);
    expect(same(values[0], bytesOf(LARGE + 7, 4))).toBe(true);
    expect(values[1]).toBeUndefined();
    expect(text(values[2]!)).toBe("small a");
    expect(same(values[3], bytesOf(LARGE, 2))).toBe(true);
  });

  it("gives decode the bytes of each value once, a large one included", async () => {
    const db = await open();
    await mixed(db);
    const seen: number[] = [];
    const lengths = await db.getMany([utf("a"), utf("b"), utf("d")], (value) => {
      seen.push(value.byteLength);
      return value.byteLength;
    });
    expect(lengths).toEqual([7, LARGE, LARGE + 7]);
    expect(seen).toEqual([7, LARGE, LARGE + 7]);
  });

  it("lets decode read another database whose large value sits at the same seq, and get that database's bytes", async () => {
    const a = await open();
    const b = await open();
    expect(await a.put(utf("k"), bytesOf(LARGE, 1))).toBe(await b.put(utf("k"), bytesOf(LARGE, 2)));
    let fromB: Promise<Uint8Array | undefined> | undefined;
    await a.getMany([utf("k")], (value) => {
      fromB ??= b.get(utf("k"));
      return value.byteLength;
    });
    expect(same(await fromB, bytesOf(LARGE, 2))).toBe(true);
  });

  it("reads each large value from IndexedDB once per call", async () => {
    const db = await open();
    await mixed(db);
    const reads = watchValueReads(vi.spyOn);
    await db.getMany([utf("b"), utf("d"), utf("b")]);
    expect(reads.count).toBe(2);
    await db.get(utf("b"));
    expect(reads.count).toBe(3);
  });
});

describe("a scan over large values", () => {
  it("yields large and small values in key order, forward and in reverse", async () => {
    const db = await open();
    await mixed(db);
    const forward = await collect(db.range());
    expect(keysOf(forward)).toEqual(["a", "b", "c", "d", "e"]);
    expect(same(forward[1]!.value, bytesOf(LARGE, 2))).toBe(true);
    expect(same(forward[3]!.value, bytesOf(LARGE + 7, 4))).toBe(true);
    const reverse = await collect(db.range({ reverse: true }));
    expect(keysOf(reverse)).toEqual(["e", "d", "c", "b", "a"]);
    expect(same(reverse[1]!.value, bytesOf(LARGE + 7, 4))).toBe(true);
  });

  it("loads only the large values it hands out: none past its limit, none it skips by offset", async () => {
    const db = await open();
    await mixed(db);
    const reads = watchValueReads(vi.spyOn);
    expect(keysOf(await collect(db.range({ limit: 2 })))).toEqual(["a", "b"]);
    expect(reads.count).toBe(1);
    expect(keysOf(await collect(db.range({ offset: 2, limit: 2 })))).toEqual(["c", "d"]);
    expect(reads.count).toBe(2);
    expect(keysOf(await collect(db.range({ start: utf("c"), endExclusive: utf("d") })))).toEqual(["c"]);
    expect(reads.count).toBe(2);
  });

  it("counts entries without reading one large value", async () => {
    const db = await open();
    await mixed(db);
    const reads = watchValueReads(vi.spyOn);
    expect(await db.count()).toBe(5);
    expect(await db.count({ start: utf("b"), limit: 3 })).toBe(3);
    expect(await db.view((snap) => snap.count())).toBe(5);
    expect(reads.count).toBe(0);
  });

  it("answers concurrent next() calls in order while values load", async () => {
    const db = await open();
    await mixed(db);
    const iterator = db.range()[Symbol.asyncIterator]();
    const steps = await Promise.all([iterator.next(), iterator.next(), iterator.next(), iterator.next(), iterator.next(), iterator.next()]);
    expect(steps.map((step) => (step.done ? "end" : text(step.value.key)))).toEqual(["a", "b", "c", "d", "e", "end"]);
    expect(same((steps[3]!.value as Entry).value, bytesOf(LARGE + 7, 4))).toBe(true);
  });
});

describe("valueContains over large values", () => {
  it("keeps a large value that holds the patterns and drops one that does not", async () => {
    const db = await open();
    const needle = utf("needle in a large value");
    const has = bytesOf(LARGE, 1);
    has.set(needle, LARGE - 100);
    await db.batch((tx) => {
      tx.put(utf("a"), utf("a small needle in a large value here"));
      tx.put(utf("b"), has);
      tx.put(utf("c"), bytesOf(LARGE, 3));
      tx.put(utf("d"), utf("no match"));
    });
    const hits = await collect(db.range({ valueContains: [needle] }));
    expect(keysOf(hits)).toEqual(["a", "b"]);
    expect(same(hits[1]!.value, has)).toBe(true);
    expect(await db.count({ valueContains: [needle] })).toBe(2);
    expect(keysOf(await collect(db.range({ valueContains: [needle], reverse: true })))).toEqual(["b", "a"]);
  });
});

describe("a view over large values", () => {
  it("reads the value it started with after the key is overwritten, by get, getMany and range", async () => {
    const db = await open();
    await db.put(utf("k"), bytesOf(LARGE, 1));
    await db.view(async (snap) => {
      await db.put(utf("k"), bytesOf(LARGE, 2));
      await db.put(utf("new"), bytesOf(LARGE, 3));
      expect(same(await snap.get(utf("k")), bytesOf(LARGE, 1))).toBe(true);
      expect(same((await snap.getMany([utf("k")]))[0], bytesOf(LARGE, 1))).toBe(true);
      const entries = await collect(snap.range());
      expect(keysOf(entries)).toEqual(["k"]);
      expect(same(entries[0]!.value, bytesOf(LARGE, 1))).toBe(true);
    });
    expect(same(await db.get(utf("k")), bytesOf(LARGE, 2))).toBe(true);
  });

  it("decodes large values in rangeValues and joins onto a large row in rangeJoin", async () => {
    const db = await open();
    await mixed(db);
    await db.put(utf("index/1"), utf("b"));
    await db.put(utf("index/2"), utf("c"));
    await db.view(async (snap) => {
      const lengths = await snap.rangeValues({ endExclusive: utf("f") }, (value) => value.byteLength);
      expect(lengths.map((row) => [text(row.key), row.value])).toEqual([["a", 7], ["b", LARGE], ["c", 7], ["d", LARGE + 7], ["e", 7]]);
      const joined = await snap.rangeJoin({ start: utf("index/"), endExclusive: utf("index0") }, (entry) => entry.value);
      expect(joined.map((row) => text(row.entry.key))).toEqual(["index/1", "index/2"]);
      expect(same(joined[0]!.joined, bytesOf(LARGE, 2))).toBe(true);
      expect(text(joined[1]!.joined!)).toBe("small c");
    });
  });
});

describe("update with large values", () => {
  it("gives the body a large value it reads through its keys and through tx.read, and stores the large value it writes", async () => {
    const name = freshName("large-read");
    const db = await open(name);
    await db.put(utf("src"), bytesOf(LARGE, 6));
    await db.put(utf("more"), bytesOf(LARGE + 1, 7));
    let runs = 0;
    const result = await db.update([utf("src")], ([src], tx) => {
      runs += 1;
      const [more] = tx.read([utf("more")]);
      const out = new Uint8Array(src!.byteLength + more!.byteLength);
      out.set(src!);
      out.set(more!, src!.byteLength);
      tx.put(utf("both"), out);
      return out.byteLength;
    });
    expect(result).toBe(2 * LARGE + 1);
    expect(runs).toBeGreaterThanOrEqual(2);
    const both = await db.get(utf("both"));
    expect(same(both!.subarray(0, LARGE), bytesOf(LARGE, 6))).toBe(true);
    expect(same(both!.subarray(LARGE), bytesOf(LARGE + 1, 7))).toBe(true);
    expect((await valueKeys(name)).length).toBeGreaterThanOrEqual(3);
  });

  it("increments a counter kept in a large value without losing a concurrent update", async () => {
    const db = await open();
    const start = bytesOf(LARGE, 1);
    start[0] = 0;
    await db.put(utf("n"), start);
    const bump = () =>
      db.update([utf("n")], ([value], tx) => {
        const next = value!.slice();
        next[0] = value![0]! + 1;
        tx.put(utf("n"), next);
      });
    await Promise.all([bump(), bump(), bump()]);
    expect((await db.get(utf("n")))![0]).toBe(3);
  });
});
