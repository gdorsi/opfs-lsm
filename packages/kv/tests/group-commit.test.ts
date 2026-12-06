import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ingest, MemoryFs, openHarnessDb, __resetMemoryFsForTests } from "../src/testing.js";
import { checkDbName, checkKey, checkValue, type CheckedOp } from "../src/check.js";
import { asSeq } from "../src/seq.js";
import { adopt, openTabWal } from "../src/idb/wal.js";
import { watchWalGroups } from "./wal-groups.js";

const NAME = "group-commit";
const IDB = `opfs-lsm-wal/${NAME}`;
const enc = new TextEncoder();
const dec = new TextDecoder();
const utf = (s: string) => enc.encode(s);
const text = (b: Uint8Array | undefined) => (b ? dec.decode(b) : undefined);
const maxWalBytes = 1 << 30;

function put(i: number): CheckedOp[] {
  return [{ type: "put", key: checkKey(utf(`k${i}`)), value: checkValue(utf(`v${i}`)) }];
}

function wipe(): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(IDB);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();
  });
}

/** Move the head `by` seqs past the records, as a recovery that found those seqs in a manifest does. */
async function raiseHead(by: number): Promise<number> {
  const wal = await openTabWal(checkDbName(NAME), undefined, async () => {});
  const meta = await wal.meta();
  expect(await adopt(wal, { expect: meta, generation: meta.generation ?? 0, through: meta.ingestedThrough, floor: meta.head + by, top: meta.generation ?? 0 })).toBe(true);
  wal.close();
  return meta.head + by;
}

beforeEach(async () => {
  __resetMemoryFsForTests(NAME);
  await wipe();
});
afterEach(() => {
  vi.restoreAllMocks();
  __resetMemoryFsForTests(NAME);
});

describe("WAL group commit", () => {
  it("packs appends issued in one turn into one row, in call order", async () => {
    const wal = await openTabWal(checkDbName(NAME), undefined, async () => {});
    const groups = watchWalGroups();
    const rows = await Promise.all([1, 2, 3, 4, 5].map((i) => wal.append(put(i))));
    expect(rows.map((r) => r.seq)).toEqual([1, 1, 1, 1, 1]);
    expect(new Set(rows).size).toBe(1);
    expect(groups).toEqual([1]);
    const tail = await wal.tail(0);
    expect(tail.records.map((r) => [r.seq, r.ops.map((op) => text(op.key))])).toEqual([[1, ["k1", "k2", "k3", "k4", "k5"]]]);
    wal.close();
  });

  it("starts the commit before the adds' results reach the tab", async () => {
    const wal = await openTabWal(checkDbName(NAME), undefined, async () => {});
    const commit = vi.spyOn(IDBTransaction.prototype, "commit");
    const first = wal.append(put(1));
    await Promise.resolve();
    expect(commit).toHaveBeenCalledTimes(1);
    expect((await first).seq).toBe(1);
    wal.close();
  });

  it("groups the appends that arrive while a group commits into the next one", async () => {
    const wal = await openTabWal(checkDbName(NAME), undefined, async () => {});
    const groups = watchWalGroups();
    const first = wal.append(put(1));
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    const rest = [2, 3, 4].map((i) => wal.append(put(i)));
    expect((await Promise.all([first, ...rest])).map((r) => r.seq)).toEqual([1, 2, 2, 2]);
    // The first group's commit started at the end of its turn, so the rest form the next group, in one row.
    expect(groups).toEqual([1, 1]);
    wal.close();
  });

  it("starts a new row past 64 KiB, so no row is stored as a blob", async () => {
    const wal = await openTabWal(checkDbName(NAME), undefined, async () => {});
    const value = checkValue(new Uint8Array(1000));
    const rows = await Promise.all(Array.from({ length: 200 }, (_, i) => wal.append([{ type: "put", key: checkKey(utf(`k${i}`)), value }])));
    const distinct = [...new Set(rows)];
    expect(distinct.map((r) => r.seq)).toEqual(Array.from({ length: distinct.length }, (_, i) => i + 1));
    expect(distinct.length).toBeGreaterThan(1);
    for (const row of distinct) expect(row.record.byteLength).toBeLessThan(64 * 1024);
    const tail = await wal.tail(0);
    expect(tail.records.flatMap((r) => r.ops.map((op) => text(op.key)))).toEqual(Array.from({ length: 200 }, (_, i) => `k${i}`));
    wal.close();
  });

  it("gives an append with a header a row of its own", async () => {
    const wal = await openTabWal(checkDbName(NAME), undefined, async () => {});
    const rows = await Promise.all([wal.append(put(1)), wal.append(put(2), [], asSeq(2)), wal.append(put(3)), wal.append(put(4), [], asSeq(3))]);
    expect(rows.map((r) => [r.seq, r.ops.length])).toEqual([
      [1, 1],
      [2, 1],
      [3, 1],
      [4, 0],
    ]);
    const tail = await wal.tail(0);
    expect(tail.records.map((r) => [r.seq, r.ops.map((op) => text(op.key))])).toEqual([
      [1, ["k1"]],
      [2, ["k2"]],
      [3, ["k3"]],
      [4, []],
    ]);
    wal.close();
  });

  it("gives a batch with a large value a row of its own, and every value its key", async () => {
    const fs = new MemoryFs();
    const db = await openHarnessDb({ name: NAME, writerId: "a", fs, forceMemory: true, maxWalBytes });
    const big = (fill: number) => new Uint8Array(1024 * 1024 + 1).fill(fill);
    const seqs = await Promise.all([db.put(utf("a"), big(1)), db.put(utf("b"), big(2)), db.put(utf("c"), utf("small"))]);
    expect(seqs).toEqual([1, 2, 3]);
    const read = async (handle: typeof db) => Promise.all(["a", "b"].map(async (k) => (await handle.get(utf(k)))?.[0]));
    expect(await read(db)).toEqual([1, 2]);
    const other = await openHarnessDb({ name: NAME, writerId: "b", fs, forceMemory: true, maxWalBytes });
    expect(await read(other)).toEqual([1, 2]);
    await other.close();
    await db.close();
  });

  it("keeps the last of two puts of a key in one row, in the memtable, the tail and a run", async () => {
    const fs = new MemoryFs();
    const db = await openHarnessDb({ name: NAME, writerId: "a", fs, forceMemory: true, maxWalBytes });
    const seqs = await Promise.all(["1", "2", "3"].map((v) => db.put(utf("k"), utf(v))));
    expect(new Set(seqs).size).toBe(1);
    expect(text(await db.get(utf("k")))).toBe("3");
    const other = await openHarnessDb({ name: NAME, writerId: "b", fs, forceMemory: true, maxWalBytes });
    expect(text(await other.get(utf("k")))).toBe("3");
    await ingest(db);
    await other.sync();
    expect(text(await other.get(utf("k")))).toBe("3");
    await other.close();
    await db.close();
  });

  it("starts a row at a range delete, so it covers the writes issued before it", async () => {
    const fs = new MemoryFs();
    const db = await openHarnessDb({ name: NAME, writerId: "a", fs, forceMemory: true, maxWalBytes });
    const seqs = await Promise.all([
      db.put(utf("a"), utf("1")),
      db.batch((tx) => tx.deleteRange({})),
      db.put(utf("b"), utf("2")),
    ]);
    expect(seqs).toEqual([1, 2, 2]);
    const read = async (handle: typeof db) => [text(await handle.get(utf("a"))), text(await handle.get(utf("b")))];
    expect(await read(db)).toEqual([undefined, "2"]);
    const other = await openHarnessDb({ name: NAME, writerId: "b", fs, forceMemory: true, maxWalBytes });
    expect(await read(other)).toEqual([undefined, "2"]);
    await ingest(db);
    await other.sync();
    expect(await read(other)).toEqual([undefined, "2"]);
    await other.close();
    await db.close();
  });

  it("rejects every caller of an aborted group and consumes no seq", async () => {
    const wal = await openTabWal(checkDbName(NAME), undefined, async () => {});
    const proto = IDBDatabase.prototype;
    const real = proto.transaction;
    let armed = true;
    vi.spyOn(proto, "transaction").mockImplementation(function (this: IDBDatabase, ...args) {
      const tx = real.apply(this, args as Parameters<typeof real>);
      if (armed && args[1] === "readwrite") {
        armed = false;
        tx.commit = () => tx.abort();
      }
      return tx;
    });
    const outcomes = await Promise.allSettled([1, 2, 3].map((i) => wal.append(put(i))));
    expect(outcomes.map((o) => o.status)).toEqual(["rejected", "rejected", "rejected"]);
    expect((await wal.append(put(4))).seq).toBe(1);
    const tail = await wal.tail(0);
    expect(tail.records.map((r) => [r.seq, text(r.ops[0]!.key)])).toEqual([[1, "k4"]]);
    wal.close();
  });

  it("gives the appends after a raised head the seqs past it", async () => {
    const head = await raiseHead(10);
    const wal = await openTabWal(checkDbName(NAME), undefined, async () => {});
    expect((await wal.append(put(1))).seq).toBe(head + 1);
    const seqs = (await Promise.all([2, 3].map((i) => wal.append(put(i))))).map((r) => r.seq);
    expect(seqs).toEqual([head + 2, head + 2]);
    const tail = await wal.tail(0);
    expect(tail.head).toBe(head + 2);
    expect(tail.records.map((r) => r.seq)).toEqual([head + 1, head + 2]);
    wal.close();
  });

  it("lands every write after a raised head past it, in call order", async () => {
    const fs = new MemoryFs();
    const db = await openHarnessDb({ name: NAME, writerId: "a", fs, forceMemory: true, maxWalBytes });
    await db.put(utf("k0"), utf("v0"));
    await ingest(db);
    const head = await raiseHead(10);
    const seqs = await Promise.all([1, 2, 3].map((i) => db.put(utf(`k${i}`), utf(`v${i}`))));
    expect(seqs).toEqual([head + 1, head + 1, head + 1]);
    for (const i of [0, 1, 2, 3]) expect(text(await db.get(utf(`k${i}`)))).toBe(`v${i}`);
    await db.close();
  });

  it("lands a packed row once, before any of its writes resolves", async () => {
    const fs = new MemoryFs();
    const db = await openHarnessDb({ name: NAME, writerId: "a", fs, forceMemory: true, maxWalBytes });
    const seen: [number, number][] = [];
    db.changes((event) => {
      if (event.kind === "append") seen.push([event.seq, event.ops.length]);
    });
    const posted = vi.spyOn(BroadcastChannel.prototype, "postMessage");
    const writes = Array.from({ length: 8 }, (_, i) => db.put(utf(`k${i}`), utf(`v${i}`)).then(async (seq) => [seq, text(await db.get(utf(`k${i}`)))]));
    expect(await Promise.all(writes)).toEqual(Array.from({ length: 8 }, (_, i) => [1, `v${i}`]));
    expect(seen).toEqual([[1, 8]]);
    // Close posts the rows that wait: other tabs and the host hear the row once.
    await db.close();
    const rows = posted.mock.calls.flatMap(([message]) => ((message as { kind: string }).kind === "rows" ? (message as { rows: { seq: number }[] }).rows : []));
    expect(rows.map((row) => row.seq)).toEqual([1]);
  });

  it("a put issued before close still commits", async () => {
    const fs = new MemoryFs();
    let db = await openHarnessDb({ name: NAME, writerId: "a", fs, forceMemory: true, maxWalBytes });
    const first = db.put(utf("a"), utf("1"));
    await new Promise((r) => setTimeout(r, 0));
    const second = db.put(utf("b"), utf("2"));
    const closed = db.close();
    expect(await Promise.all([first, second])).toEqual([1, 2]);
    await closed;
    db = await openHarnessDb({ name: NAME, writerId: "a", fs, forceMemory: true, maxWalBytes });
    expect(text(await db.get(utf("b")))).toBe("2");
    await db.close();
  });
});
