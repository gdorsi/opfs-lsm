import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { Db } from "../src/index.js";
import {
  openHarnessDb,
  __resetMemoryFsForTests,
  ingest,
  MeteredHost,
  MemoryFs,
  createLocalIngestClient,
  type AsyncFs,
  readStats,
} from "../src/testing.js";
import { checkDbName, checkKey, checkValue, flushBytes } from "../src/check.js";
import { openTabWal, measureUningested } from "../src/idb/wal.js";
import { listUningested } from "./uningested.js";
import { compactLock, ingestLock } from "../src/locks.js";
import { advance } from "./advance.js";
import { loadLatestGeneration } from "./latest-generation.js";
import { MiB, valueKeys } from "./large.js";
import { checkDatabase, deleteWal, walStore } from "./sim/check-database.js";
import { asSeq } from "../src/seq.js";

const enc = new TextEncoder();
const utf = (s: string) => enc.encode(s);
const NAME = "policy";
const WAIT = { timeout: 2000, interval: 5 };
const uningestedBytes = async (wal: Parameters<typeof measureUningested>[0], cap: number) => (await measureUningested(wal, cap)).bytes;
/** A failed test leaves tabs open, and their host would ingest the next test's WAL. */
const opened: Db[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const db of opened.splice(0)) await db.close();
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(`opfs-lsm-wal/${NAME}`);
    req.onsuccess = req.onerror = req.onblocked = () => resolve();
  });
  __resetMemoryFsForTests(NAME);
});

async function open(host: MeteredHost, fs: AsyncFs) {
  const db = await openHarnessDb({
    name: NAME,
    fs,
    ingest: createLocalIngestClient(host),
  });
  opened.push(db);
  return db;
}

async function twoTabs(maxWalBytes: number) {
  const fs = new MemoryFs();
  const host = new MeteredHost(() => fs, { maxWalBytes });
  const a = await open(host, fs);
  const b = await open(host, fs);
  return { fs, a, b };
}

/** Resolves once the host has published a generation. */
function flushed(fs: AsyncFs): Promise<void> {
  return vi.waitFor(async () => expect(await loadLatestGeneration(fs)).toBeDefined(), WAIT);
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
}

/** Takes Web Lock `name` and resolves with its release, standing in for another SharedWorker. */
function holdLock(name: string): Promise<() => void> {
  return new Promise((granted) => {
    void navigator.locks.request(name, () => new Promise<void>((release) => granted(release)));
  });
}

async function someoneWaitsFor(name: string): Promise<boolean> {
  return ((await navigator.locks.query()).pending ?? []).some((lock) => lock.name === name);
}

/** MemoryFs whose L0 writes can be held or made to fail. */
function l0Fs() {
  const inner = new MemoryFs();
  const state = {
    fail: false,
    hold: undefined as Promise<void> | undefined,
    started: 0,
    inFlight: 0,
    maxInFlight: 0,
  };
  const fs: AsyncFs = {
    read: (path, offset, length) => inner.read(path, offset, length),
    list: (dir) => inner.list(dir),
    remove: (path) => inner.remove(path),
    open: (path) => inner.open(path),
    removeUnlessOpen: (path) => inner.removeUnlessOpen(path),
    create: async (path) => {
      if (!path.startsWith("l0/")) return inner.create(path);
      if (state.fail) throw new Error("disk full");
      state.started += 1;
      state.inFlight += 1;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      await state.hold;
      const w = await inner.create(path);
      return {
        write: (bytes) => w.write(bytes),
        finish: async () => {
          await w.finish();
          state.inFlight -= 1;
        },
        abort: () => w.abort(),
      };
    },
  };
  return { fs, state };
}

describe("ingest policy", () => {
  it("the host ingests once the waiting WAL passes maxWalBytes, whichever tab wrote", async () => {
    const { fs, a, b } = await twoTabs(100);
    await a.put(utf("a"), new Uint8Array(60));
    await settle();
    expect(await loadLatestGeneration(fs)).toBeUndefined();
    await b.put(utf("b"), new Uint8Array(60));
    await b.put(utf("c"), new Uint8Array(1));
    await flushed(fs);
    await settle();
    const gen = await loadLatestGeneration(fs);
    expect(gen?.runs).toHaveLength(1);
    expect((await a.get(utf("c")))?.byteLength).toBe(1);
    await a.close();
    await b.close();
  });

  it("a tab that asked for no flush loads the generation another tab's flush published", async () => {
    const { a, b } = await twoTabs(1e12);
    await a.put(utf("k"), utf("v"));
    const manifestReads = async () => (await readStats(b)).tab.fs!.read.m?.calls ?? 0;
    const before = await manifestReads();
    await ingest(a);
    await vi.waitFor(async () => expect(await manifestReads()).toBeGreaterThan(before), WAIT);
  });

  it("a reopened database uses the stored WAL size", async () => {
    const fs = new MemoryFs();
    const idle = new MeteredHost(() => fs, { maxWalBytes: 1 << 30 });
    const host = new MeteredHost(() => fs, { maxWalBytes: 100 });
    const writer = await open(idle, fs);
    await writer.put(utf("a"), new Uint8Array(40));
    await writer.close();

    const under = await open(host, fs);
    await settle();
    expect(await loadLatestGeneration(fs)).toBeUndefined();
    expect((await under.get(utf("a")))?.byteLength).toBe(40);
    await under.close();

    const more = await open(idle, fs);
    await more.put(utf("b"), new Uint8Array(80));
    await more.close();
    const over = await open(new MeteredHost(() => fs, { maxWalBytes: 50 }), fs);
    await vi.waitFor(
      async () => expect((await loadLatestGeneration(fs))?.runs).toHaveLength(1),
      WAIT,
    );
    expect((await over.get(utf("a")))?.byteLength).toBe(40);
    expect((await over.get(utf("b")))?.byteLength).toBe(80);
    await over.close();
  });

  it("measures the WAL from the records above ingestedThrough", async () => {
    // Its own database: a host from an earlier test may still be ingesting
    // NAME, and recovery would pair that host's manifests with this WAL.
    const name = `${NAME}-counter`;
    onTestFinished(
      () =>
        new Promise<void>((resolve) => {
          const req = indexedDB.deleteDatabase(`opfs-lsm-wal/${name}`);
          req.onsuccess = req.onerror = req.onblocked = () => resolve();
        }),
    );
    const wal = await openTabWal(checkDbName(name), undefined, async () => {});
    expect(await uningestedBytes(wal, 1 << 30)).toBe(0);
    const first = {
      type: "put" as const,
      key: checkKey(utf("a")),
      value: checkValue(new Uint8Array(40)),
    };
    const second = {
      type: "put" as const,
      key: checkKey(utf("b")),
      value: checkValue(new Uint8Array(34)),
    };
    const { seq } = await wal.append([first], []);
    expect(seq).toBe(1);
    expect(await uningestedBytes(wal, 1 << 30)).toBe(flushBytes([first]));
    const { seq: next } = await wal.append([second], []);
    expect(next).toBe(2);
    await advance(wal, { through: seq ?? 0, generation: 1 });
    expect(await uningestedBytes(wal, 1 << 30)).toBe(flushBytes([second]));
    expect((await listUningested(wal, { maxBytes: 1 << 30 })).map((record) => record.seq)).toEqual([2]);
    await wal.append([first], []);
    const secondBytes = flushBytes([second]);
    const bothBytes = secondBytes + flushBytes([first]);
    expect(await uningestedBytes(wal, 1 << 20), "under the cap: exact").toBe(bothBytes);
    // Seq 2 is 35 bytes and seq 3 is 41. A cap of 35 stops after seq 2 with
    // bytes == cap, so it cannot tell a partial sum from the cap itself.
    expect(secondBytes).toBe(35);
    expect(await uningestedBytes(wal, 38), "early stop, bytes under the cap").toBe(38);
    expect(await uningestedBytes(wal, 34), "early stop, the first record past the cap").toBe(secondBytes);
    expect(bothBytes).toBeGreaterThan(38);
    wal.close();
  });

  it("reports the cap once the total passes it, and the exact total at or under it", async () => {
    const name = `${NAME}-bytes`;
    onTestFinished(() => deleteWal(name));
    const wal = await openTabWal(checkDbName(name), undefined, async () => {});
    const op = (n: number) => [
      {
        type: "put" as const,
        key: checkKey(utf("k")),
        value: checkValue(new Uint8Array(n)),
      },
    ];
    const size = (n: number) => flushBytes(op(n));
    await wal.append(op(50), []);
    await wal.append(op(48), []);
    await wal.append(op(40), []);
    const full = size(50) + size(48) + size(40);
    expect(full).toBe(141);
    expect(await uningestedBytes(wal, 1 << 30)).toBe(full);
    expect(await uningestedBytes(wal, full + 1), "one over the total: exact").toBe(full);
    expect(await uningestedBytes(wal, full), "exactly the total").toBe(full);
    expect(await uningestedBytes(wal, full - 1), "one under the total: the cap").toBe(full - 1);
    expect(await uningestedBytes(wal, size(50)), "cap on a record boundary, with more left").toBe(size(50));
    const pastFirst = await uningestedBytes(wal, size(50) - 1);
    expect(pastFirst, "a record larger than the cap still says the WAL is over it").toBeGreaterThanOrEqual(size(50) - 1);
    expect(pastFirst).toBeLessThan(full);
    await advance(wal, { through: 1, generation: 1 });
    const rest = size(48) + size(40);
    expect(await uningestedBytes(wal, 1 << 30), "ingested rows are not counted").toBe(rest);
    expect(await uningestedBytes(wal, rest)).toBe(rest);
    expect(await uningestedBytes(wal, rest - 1)).toBe(rest - 1);
    wal.close();
  });

  it("ingests on open exactly when the waiting WAL reaches maxWalBytes", async () => {
    const limit = 80;
    const key = utf("k");
    // Key "k" is one byte, so a value of n bytes counts as n + 1. Each op is past the 32 bytes an op counts at least.
    const cases = [
      { id: "under", values: [70], total: 71, ingests: false },
      { id: "exact", values: [79], total: 80, ingests: true },
      { id: "over", values: [80], total: 81, ingests: true },
      { id: "two-under", values: [40, 37], total: 79, ingests: false },
      { id: "two-exact", values: [40, 38], total: 80, ingests: true },
      // The first record is under the limit. The capped read has to notice the second.
      { id: "two-over", values: [40, 50], total: 92, ingests: true },
    ];
    for (const c of cases) onTestFinished(() => deleteWal(`${NAME}-cap-${c.id}`));
    for (const { id, values, total, ingests } of cases) {
      const name = `${NAME}-cap-${id}`;
      let got = 0;
      for (const n of values) {
        got += flushBytes([{ type: "put", key: checkKey(key), value: checkValue(new Uint8Array(n)) }]);
      }
      expect(got).toBe(total);
      const fs = new MemoryFs();
      const writer = await openHarnessDb({
        name,
        fs,
        ingest: createLocalIngestClient(new MeteredHost(() => fs, { maxWalBytes: 1 << 30 })),
      });
      opened.push(writer);
      for (const n of values) await writer.put(key, new Uint8Array(n));
      await writer.close();
      const reader = await openHarnessDb({
        name,
        fs,
        ingest: createLocalIngestClient(new MeteredHost(() => fs, { maxWalBytes: limit })),
      });
      opened.push(reader);
      if (ingests) {
        await vi.waitFor(async () => expect(await loadLatestGeneration(fs)).toBeDefined(), WAIT);
      } else {
        for (let i = 0; i < 40; i++) {
          expect(await loadLatestGeneration(fs)).toBeUndefined();
          await new Promise((r) => setTimeout(r, 25));
        }
      }
      expect((await reader.get(key))?.byteLength).toBe(values[values.length - 1]);
      await reader.close();
    }
  });

  it("opens a database that still stores meta.pendingBytes", async () => {
    const name = `${NAME}-legacy`;
    onTestFinished(() => deleteWal(name));
    const first = {
      type: "put" as const,
      key: checkKey(utf("a")),
      value: checkValue(utf("1")),
    };
    const second = {
      type: "put" as const,
      key: checkKey(utf("a")),
      value: checkValue(utf("2")),
    };
    const wal = await openTabWal(checkDbName(name), undefined, async () => {});
    await wal.append([first], []);
    await wal.append([second], []);
    await wal.close();
    // An older build wrote `meta.head` on each append and kept `pendingBytes`.
    // This build reads neither: the stored head is behind the last key, and
    // the counter is wrong.
    await walStore(name, "readwrite", (_wal, meta) => {
      meta.put(1, "head");
      meta.put(123_456, "pendingBytes");
    });
    const again = await openTabWal(checkDbName(name), undefined, async () => {});
    expect((await again.meta()).head).toBe(2);
    expect((await again.tail(asSeq(0))).records.map((r) => r.seq)).toEqual([1, 2]);
    expect(await uningestedBytes(again, 1 << 30)).toBe(flushBytes([first]) + flushBytes([second]));
    again.close();

    const fs = new MemoryFs();
    const host = new MeteredHost(() => fs, { maxWalBytes: 1 << 30 });
    const db = await openHarnessDb({
      name,
      fs,
      ingest: createLocalIngestClient(host),
    });
    opened.push(db);
    const dec = new TextDecoder();
    expect(dec.decode(await db.get(utf("a")))).toBe("2");
    await db.put(utf("b"), utf("3"));
    expect(dec.decode(await db.get(utf("b")))).toBe("3");
    await ingest(db);
    await db.close();
    expect((await checkDatabase(fs, name)).problems).toEqual([]);
    const reopened = await openHarnessDb({
      name,
      fs,
      ingest: createLocalIngestClient(host),
    });
    opened.push(reopened);
    expect(dec.decode(await reopened.get(utf("a")))).toBe("2");
    expect(dec.decode(await reopened.get(utf("b")))).toBe("3");
    await reopened.close();
  });

  it("flushes asked for together publish one run", async () => {
    const fs = new MemoryFs();
    const host = new MeteredHost(() => fs, { maxWalBytes: 1e9 });
    const db = await open(host, fs);
    await db.put(utf("a"), utf("1"));
    const flushes = await Promise.all([host.ingest(NAME), host.ingest(NAME)]);
    expect(flushes.map((f) => f.generation)).toEqual([1, 1]);
    expect((await loadLatestGeneration(fs))?.runs).toHaveLength(1);
    await db.close();
  });

  it("counts overwrites of one key, which leave the memtable the same size", async () => {
    // An op counts as at least 32 bytes: two stay under the limit, the third passes it.
    const { fs, a, b } = await twoTabs(80);
    await a.put(utf("k"), utf("1".repeat(8)));
    await b.put(utf("k"), utf("2".repeat(8)));
    await settle();
    expect(await loadLatestGeneration(fs)).toBeUndefined();
    await a.put(utf("k"), utf("3".repeat(8)));
    await vi.waitFor(async () => expect((await loadLatestGeneration(fs))?.runs).toHaveLength(1), WAIT);
    await b.sync();
    expect(new TextDecoder().decode(await b.get(utf("k")))).toBe("3".repeat(8));
    await a.close();
    await b.close();
  });

  for (const [what, write] of [
    ["range deletes of everything", (db: Db) => db.batch((tx) => tx.deleteRange({}))],
    ["puts of an empty key and value", (db: Db) => db.put(new Uint8Array(0), new Uint8Array(0))],
  ] as const) {
    it(`counts ${what} toward maxWalBytes, though their ops hold no byte`, async () => {
      const fs = new MemoryFs();
      const db = await open(new MeteredHost(() => fs, { maxWalBytes: 256 }), fs);
      for (let i = 0; i < 20; i++) await write(db);
      await flushed(fs);
      expect((await loadLatestGeneration(fs))?.through, "seqs the flush folded").toBeGreaterThan(0);
    });
  }

  it("keeps the waiting WAL under the limit plus one batch, for overwrites and deletes", async () => {
    const limit = 4_000;
    const { a, b } = await twoTabs(limit);
    const keys = Array.from({ length: 50 }, (_, i) => utf(`key/${String(i).padStart(4, "0")}`));
    const wal = await openTabWal(checkDbName(NAME), undefined, async () => {});
    const waiting = async () => (await wal.tail(asSeq(0))).records.reduce((n, r) => n + flushBytes(r.ops), 0);
    for (let round = 0; round < 40; round++) {
      await a.batch((tx) => {
        for (const k of keys) {
          if (round % 2) tx.delete(k);
          else tx.put(k, new Uint8Array(40));
        }
      });
      await vi.waitFor(async () => expect(await waiting()).toBeLessThanOrEqual(limit + 50 * 48), WAIT);
    }
    // The last batch starts an ingest. Let it finish before the next test deletes the database.
    await settle();
    wal.close();
    expect(await b.get(keys[0]!)).toBeUndefined();
    await a.close();
    await b.close();
  });

  it("ingests a WAL left over the limit when the database opens again", async () => {
    const fs = new MemoryFs();
    const before = await open(new MeteredHost(() => fs, { maxWalBytes: 1e9 }), fs);
    await before.put(utf("k"), new Uint8Array(150));
    await before.close();
    await settle();
    expect(await loadLatestGeneration(fs)).toBeUndefined();

    const reloaded = await open(new MeteredHost(() => fs, { maxWalBytes: 100 }), fs);
    await vi.waitFor(async () => expect((await loadLatestGeneration(fs))?.runs).toHaveLength(1), WAIT);
    expect((await reloaded.get(utf("k")))?.byteLength).toBe(150);
    await reloaded.close();
  });

  it("ingests writes from a tab that closes right after them", async () => {
    const fs = new MemoryFs();
    const host = new MeteredHost(() => fs, { maxWalBytes: 100 });
    const reader = await open(host, fs);
    const writer = await open(host, fs);
    // Let the open's WAL measurement finish, so only the append can trigger.
    await settle();
    await writer.put(utf("k"), new Uint8Array(150));
    await writer.close();
    await flushed(fs);
    await reader.sync();
    expect((await reader.get(utf("k")))?.byteLength).toBe(150);
    expect((await loadLatestGeneration(fs))?.runs).toHaveLength(1);
    await reader.close();
  });

  it("runs one ingest at a time and folds what arrived meanwhile into the next", async () => {
    const { fs, state } = l0Fs();
    let release!: () => void;
    state.hold = new Promise<void>((r) => (release = r));
    const db = await open(new MeteredHost(() => fs, { maxWalBytes: 100 }), fs);
    await db.put(utf("k0"), new Uint8Array(150));
    await vi.waitFor(() => expect(state.started).toBe(1), WAIT);
    for (let i = 1; i <= 4; i++) await db.put(utf(`k${i}`), new Uint8Array(150));
    await settle();
    expect(state.started).toBe(1);

    state.hold = undefined;
    release();
    const wal = await openTabWal(checkDbName(NAME), undefined, async () => {});
    await vi.waitFor(async () => expect((await wal.meta()).ingestedThrough).toBe(5), WAIT);
    wal.close();
    expect(state.started).toBe(2);
    expect(state.maxInFlight).toBe(1);
    await db.close();
  });

  it("counts the rows written while an ingest finds nothing left to fold", async () => {
    const fs = new MemoryFs();
    const host = new MeteredHost(() => fs, { maxWalBytes: 100, idleFlushMs: 60_000 });
    const db = await open(host, fs);
    await db.put(utf("a"), new Uint8Array(60));
    await settle();
    // Another SharedWorker compacts throughout, and holds the ingest lock.
    const releaseCompaction = await holdLock(compactLock(NAME));
    let releaseIngest = await holdLock(ingestLock(NAME));
    onTestFinished(() => {
      releaseIngest();
      releaseCompaction();
    });
    // A tab's flush notes head 1, then waits for the lock.
    const flush = host.ingest(NAME);
    await vi.waitFor(async () => expect(await someoneWaitsFor(ingestLock(NAME))).toBe(true), WAIT);
    // Past maxWalBytes: the host's own ingest waits for that flush.
    await db.put(utf("b"), new Uint8Array(60));
    await settle();
    const relock = holdLock(ingestLock(NAME));
    releaseIngest();
    releaseIngest = await relock;
    expect((await flush).generation, "the tab's flush folded seqs 1 and 2").toBe(1);
    // The host's ingest noted head 2 and waits for the lock, with nothing left to fold.
    await vi.waitFor(async () => expect(await someoneWaitsFor(ingestLock(NAME))).toBe(true), WAIT);
    await db.put(utf("c"), new Uint8Array(60));
    await db.put(utf("d"), new Uint8Array(60));
    await settle();
    releaseIngest();
    releaseCompaction();
    await vi.waitFor(async () => expect((await loadLatestGeneration(fs))?.through).toBe(4), WAIT);
    await db.close();
  });

  it("ingests once, not in a loop, when another host folded every row it heard", async () => {
    const fs = new MemoryFs();
    const host = new MeteredHost(() => fs, { maxWalBytes: 100, idleFlushMs: 60_000 });
    const other = new MeteredHost(() => fs);
    const db = await open(host, fs);
    const releaseIngest = await holdLock(ingestLock(NAME));
    onTestFinished(releaseIngest);
    await db.put(utf("a"), new Uint8Array(60));
    await settle();
    // The other host's flush is first in line for the lock.
    const flush = other.ingest(NAME);
    await vi.waitFor(async () => expect(await someoneWaitsFor(ingestLock(NAME))).toBe(true), WAIT);
    // Past maxWalBytes: the host's own ingest queues behind that flush, having heard both rows.
    await db.put(utf("b"), new Uint8Array(60));
    await settle();
    releaseIngest();
    expect((await flush).generation, "the other host folded seqs 1 and 2").toBe(1);
    await vi.waitFor(async () => expect(await someoneWaitsFor(ingestLock(NAME))).toBe(false), WAIT);
    await settle();
    // Under maxWalBytes again: a host that still counted the folded rows would flush this one.
    await db.put(utf("c"), new Uint8Array(60));
    await settle();
    expect((await loadLatestGeneration(fs))?.through).toBe(2);
    await db.close();
  });

  it("logs a failed ingest and retries once another maxWalBytes is waiting", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { fs, state } = l0Fs();
    state.fail = true;
    const db = await open(new MeteredHost(() => fs, { maxWalBytes: 100 }), fs);
    await db.put(utf("a"), new Uint8Array(120));
    await vi.waitFor(() => expect(errors).toHaveBeenCalledTimes(1), WAIT);

    state.fail = false;
    await db.put(utf("b"), new Uint8Array(50));
    await settle();
    expect(errors).toHaveBeenCalledTimes(1);
    expect(await loadLatestGeneration(fs)).toBeUndefined();

    await db.put(utf("c"), new Uint8Array(60));
    await vi.waitFor(async () => expect((await loadLatestGeneration(fs))?.runs).toHaveLength(1), WAIT);
    expect(errors).toHaveBeenCalledTimes(1);
    await db.close();
  });

  it("flushes at maxWalBytes again once a flush lands after a failed one", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { fs, state } = l0Fs();
    state.fail = true;
    const db = await open(new MeteredHost(() => fs, { maxWalBytes: 100 }), fs);
    await db.put(utf("a"), new Uint8Array(120));
    await vi.waitFor(() => expect(errors).toHaveBeenCalledTimes(1), WAIT);

    state.fail = false;
    await db.put(utf("b"), new Uint8Array(120));
    await vi.waitFor(async () => expect((await loadLatestGeneration(fs))?.through).toBe(2), WAIT);

    await db.put(utf("c"), new Uint8Array(120));
    await vi.waitFor(async () => expect((await loadLatestGeneration(fs))?.through).toBe(3), WAIT);
    expect(errors).toHaveBeenCalledTimes(1);
    await db.close();
  });

  it("flushes a quiet database once an eighth of maxWalBytes waits", async () => {
    const fs = new MemoryFs();
    const db = await open(new MeteredHost(() => fs, { maxWalBytes: 800, idleFlushMs: 20 }), fs);
    await db.put(utf("a"), new Uint8Array(120));
    await flushed(fs);
    expect((await loadLatestGeneration(fs))?.through).toBe(1);
    await db.close();
  });

  it("merges the L0 runs of a quiet database, and the deletes in them go", async () => {
    const fs = new MemoryFs();
    const db = await open(new MeteredHost(() => fs, { maxWalBytes: MiB, idleFlushMs: 300 }), fs);
    await db.batch((tx) => {
      for (let i = 0; i < 10; i++) tx.put(utf(`k${i}`), utf("v"));
    });
    await ingest(db);
    await db.batch((tx) => {
      for (let i = 0; i < 9; i++) tx.delete(utf(`k${i}`));
    });
    await ingest(db);
    expect((await loadLatestGeneration(fs))?.runs.map((r) => r.level)).toEqual([0, 0]);
    await vi.waitFor(async () => expect((await loadLatestGeneration(fs))?.runs.map((r) => r.level)).toEqual([1]), WAIT);
    const [merged] = (await loadLatestGeneration(fs))!.runs;
    expect(merged!.range).toEqual({ smallest: utf("k9"), largest: utf("k9") });
    expect(await db.get(utf("k0"))).toBeUndefined();
    expect(await db.get(utf("k9"))).toEqual(utf("v"));
  });

  it("flushes a database whose writer never pauses, once a row has waited the due time", async () => {
    const fs = new MemoryFs();
    const db = await open(new MeteredHost(() => fs, { maxWalBytes: 800, idleFlushMs: 60_000, idleFlushDueMs: 100 }), fs);
    let generation: Awaited<ReturnType<typeof loadLatestGeneration>>;
    for (let i = 0; i < 30 && !(generation = await loadLatestGeneration(fs)); i++) {
      await db.put(utf(`k${i}`), new Uint8Array(20));
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(generation, "flushed while the writer was still writing").toBeDefined();
    await db.close();
  });

  it("starts no compaction pass when the due time passes with too little waiting to flush", async () => {
    const fs = new MemoryFs();
    // A name of its own: the host of the test before may still be starting the pass that follows its flush.
    const name = `${NAME}-due`;
    onTestFinished(() => deleteWal(name));
    const compactions = vi.fn<() => void>();
    const request = navigator.locks.request.bind(navigator.locks);
    vi.spyOn(navigator.locks, "request").mockImplementation(((lock: string, ...rest: unknown[]) => {
      if (lock === compactLock(name)) compactions();
      return (request as (...args: unknown[]) => Promise<unknown>)(lock, ...rest);
    }) as typeof navigator.locks.request);
    // The reserve is still unwritten, which is when the idle flush starts a pass.
    const db = await openHarnessDb({
      name,
      fs,
      ingest: createLocalIngestClient(new MeteredHost(() => fs, { maxWalBytes: 8000, reserveBytes: 4096, idleFlushMs: 60_000, idleFlushDueMs: 30 })),
    });
    opened.push(db);
    for (let i = 0; i < 20; i++) {
      await db.put(utf(`k${i}`), new Uint8Array(2));
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await loadLatestGeneration(fs), "nothing was flushed").toBeUndefined();
    expect(compactions).not.toHaveBeenCalled();
    await db.close();
  });

  it("leaves a quiet database alone below that share", async () => {
    const fs = new MemoryFs();
    const db = await open(new MeteredHost(() => fs, { maxWalBytes: 800, idleFlushMs: 20 }), fs);
    await db.put(utf("a"), new Uint8Array(50));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await loadLatestGeneration(fs)).toBeUndefined();
    await db.close();
  });

  it("leaves a quiet database alone after range deletes that cover no whole run", async () => {
    const fs = new MemoryFs();
    const db = await open(new MeteredHost(() => fs, { maxWalBytes: 800, idleFlushMs: 20 }), fs);
    await db.batch((tx) => {
      tx.put(utf("a/1"), new Uint8Array(60));
      tx.put(utf("b/1"), new Uint8Array(60));
    });
    await flushed(fs);
    await db.batch((tx) => tx.deleteRange({ start: utf("c/"), endExclusive: utf("d/") }));
    await db.batch((tx) => tx.deleteRange({ start: utf("a/"), endExclusive: utf("b/") }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await loadLatestGeneration(fs))?.through).toBe(1);
    expect(await db.get(utf("a/1"))).toBeUndefined();
    await db.close();
  });

  it("starts no flush at a quiet point for a range delete a flush already folded", async () => {
    const fs = new MemoryFs();
    const host = new MeteredHost(() => fs, { maxWalBytes: 800, idleFlushMs: 20 });
    const db = await open(host, fs);
    await db.put(utf("a"), new Uint8Array(120));
    await flushed(fs);
    const releaseCompaction = await holdLock(compactLock(NAME));
    try {
      await db.batch((tx) => tx.deleteRange({}));
      await host.ingest(NAME, false);
      const { through } = (await loadLatestGeneration(fs))!;
      await db.put(utf("b"), new Uint8Array(8));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect((await loadLatestGeneration(fs))?.through, "the put waits for more writes").toBe(through);
    } finally {
      releaseCompaction();
      await ingest(db);
    }
  });

  it("frees the large values a lone range delete hides on a quiet database", async () => {
    const fs = new MemoryFs();
    const db = await open(new MeteredHost(() => fs, { maxWalBytes: MiB, idleFlushMs: 20, valueGraceMs: 0 }), fs);
    for (let i = 0; i < 3; i++) await db.put(utf(`img/${i}`), new Uint8Array(MiB + 1));
    await vi.waitFor(async () => expect((await loadLatestGeneration(fs))?.through).toBe(3), WAIT);
    await db.batch((tx) => tx.deleteRange({}));
    await vi.waitFor(async () => {
      expect((await loadLatestGeneration(fs))?.runs, "the runs that refer to 3 MiB of values").toEqual([]);
      expect(await valueKeys(NAME)).toEqual([]);
    }, WAIT);
  });

  it("adds up range deletes heard a quiet point apart", async () => {
    const fs = new MemoryFs();
    const writer = await open(new MeteredHost(() => fs, { maxWalBytes: 16_000 }), fs);
    await writer.put(utf("a/1"), new Uint8Array(1200));
    await ingest(writer);
    await writer.put(utf("b/1"), new Uint8Array(1200));
    await ingest(writer);
    await writer.close();
    const db = await open(new MeteredHost(() => fs, { maxWalBytes: 16_000, idleFlushMs: 20, quietL0Runs: 4 }), fs);
    const { through } = (await loadLatestGeneration(fs))!;
    await db.batch((tx) => tx.deleteRange({ start: utf("a/"), endExclusive: utf("b/") }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await loadLatestGeneration(fs))?.through, "one run is under an eighth of the limit").toBe(through);
    await db.batch((tx) => tx.deleteRange({ start: utf("b/"), endExclusive: utf("c/") }));
    await vi.waitFor(async () => expect((await loadLatestGeneration(fs))?.runs).toEqual([]), WAIT);
  });

  it("frees the runs of a range delete whose tab closed before the quiet point, once a tab opens", async () => {
    const fs = new MemoryFs();
    const host = new MeteredHost(() => fs, { maxWalBytes: MiB, idleFlushMs: 20 });
    const db = await open(host, fs);
    await db.put(utf("k"), new Uint8Array(200 * 1024));
    await vi.waitFor(async () => expect((await loadLatestGeneration(fs))?.runs).toHaveLength(1), WAIT);
    await db.batch((tx) => tx.deleteRange({}));
    await db.close();
    const again = await open(host, fs);
    await vi.waitFor(async () => expect((await loadLatestGeneration(fs))?.runs).toEqual([]), WAIT);
    expect(await again.get(utf("k"))).toBeUndefined();
  });

  it("waits for another maxWalBytes after a failed flush, whatever range deletes hide", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { fs, state } = l0Fs();
    const db = await open(new MeteredHost(() => fs, { maxWalBytes: 800, idleFlushMs: 20 }), fs);
    await db.put(utf("a"), new Uint8Array(790));
    await flushed(fs);
    state.fail = true;
    await db.put(utf("b"), new Uint8Array(120));
    await vi.waitFor(() => expect(errors).toHaveBeenCalledTimes(1), WAIT);
    for (let i = 0; i < 5; i++) {
      await db.batch((tx) => {
        tx.deleteRange({});
        tx.put(utf("c"), new Uint8Array(8));
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it("waits for another maxWalBytes after a failed flush, however quiet the database", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { fs, state } = l0Fs();
    state.fail = true;
    const db = await open(new MeteredHost(() => fs, { maxWalBytes: 800, idleFlushMs: 20 }), fs);
    await db.put(utf("a"), new Uint8Array(120));
    await vi.waitFor(() => expect(errors).toHaveBeenCalledTimes(1), WAIT);

    state.fail = false;
    await db.put(utf("b"), new Uint8Array(120));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await loadLatestGeneration(fs)).toBeUndefined();

    await db.put(utf("c"), new Uint8Array(700));
    await flushed(fs);
    expect(errors).toHaveBeenCalledTimes(1);
    await db.close();
  });

  it("runs a failed flush again at the next openDb, with no further write", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { fs, state } = l0Fs();
    state.fail = true;
    const host = new MeteredHost(() => fs, { maxWalBytes: 100 });
    const db = await open(host, fs);
    await db.put(utf("a"), new Uint8Array(120));
    await vi.waitFor(() => expect(errors).toHaveBeenCalledTimes(1), WAIT);

    state.fail = false;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await loadLatestGeneration(fs)).toBeUndefined();
    await open(host, fs);
    await vi.waitFor(async () => expect((await loadLatestGeneration(fs))?.through).toBe(1), WAIT);
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it("flushes the tail an open finds, once the database is quiet", async () => {
    const fs = new MemoryFs();
    const first = await open(new MeteredHost(() => fs, { maxWalBytes: 800 }), fs);
    await first.put(utf("a"), new Uint8Array(120));
    await first.close();
    opened.length = 0;
    expect(await loadLatestGeneration(fs)).toBeUndefined();
    const db = await open(new MeteredHost(() => fs, { maxWalBytes: 800, idleFlushMs: 20 }), fs);
    await flushed(fs);
    expect(new Uint8Array((await db.get(utf("a")))!)).toHaveLength(120);
    await db.close();
  });

  it("merges the run an idle flush adds in that flush's own pass, with no second quiet wait", async () => {
    const idleFlushMs = 4321;
    const set = globalThis.setTimeout;
    let goQuiet = () => {};
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      if (ms === idleFlushMs) goQuiet = fn;
      return set(fn, ms);
    }) as typeof setTimeout);
    const fs = new MemoryFs();
    const db = await open(new MeteredHost(() => fs, { maxWalBytes: 800, idleFlushMs }), fs);
    await db.put(utf("a"), new Uint8Array(8));
    await ingest(db);
    await db.put(utf("b"), new Uint8Array(120));
    await settle();
    expect((await loadLatestGeneration(fs))?.runs.map((r) => r.level)).toEqual([0]);
    goQuiet();
    await vi.waitFor(async () => expect((await loadLatestGeneration(fs))?.runs.map((r) => r.level)).toEqual([1]), WAIT);
  });

  /** The timers of `ms` still scheduled. A failed test leaves none behind. */
  function scheduled(ms: number): ReadonlySet<unknown> {
    const waiting = new Set<unknown>();
    const set = globalThis.setTimeout;
    const clear = globalThis.clearTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, wait?: number) => {
      const timer = set(fn, wait);
      if (wait === ms) waiting.add(timer);
      return timer;
    }) as typeof setTimeout);
    vi.spyOn(globalThis, "clearTimeout").mockImplementation((timer) => {
      waiting.delete(timer);
      clear(timer);
    });
    onTestFinished(() => {
      for (const timer of waiting) clear(timer as ReturnType<typeof setTimeout>);
    });
    return waiting;
  }

  it("leaves no idle wait scheduled once the last tab has closed", async () => {
    const idleFlushMs = 4321;
    const waiting = scheduled(idleFlushMs);
    const fs = new MemoryFs();
    const db = await open(new MeteredHost(() => fs, { maxWalBytes: 800, idleFlushMs }), fs);
    // The host is still measuring the WAL when the tab leaves.
    await db.close();
    await settle();
    expect(waiting.size).toBe(0);
  });

  it("leaves no idle wait scheduled when the last tab closes during an ingest", async () => {
    const idleFlushMs = 4321;
    const waiting = scheduled(idleFlushMs);
    const { fs, state } = l0Fs();
    let release!: () => void;
    state.hold = new Promise<void>((resolve) => (release = resolve));
    const db = await open(new MeteredHost(() => fs, { maxWalBytes: 100, idleFlushMs }), fs);
    await db.put(utf("a"), new Uint8Array(120));
    await vi.waitFor(() => expect(state.started).toBe(1), WAIT);
    await db.close();
    release();
    await flushed(fs);
    await settle();
    expect(waiting.size).toBe(0);
  });
});
