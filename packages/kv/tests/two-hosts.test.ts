import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkDbName } from "../src/check.js";
import type { Db } from "../src/index.js";
import type { BusMessage } from "../src/host/protocol.js";
import { RESERVE_PATH } from "../src/host/reserve.js";
import { openExistingWal, saveReserve } from "../src/idb/wal.js";
import { layersChannel } from "../src/locks.js";
import type { AsyncFs } from "../src/opfs/async-fs.js";
import { createLocalIngestClient, EngineHost, ingest, MemoryFs, openHarnessDb, readStats, settle } from "../src/testing.js";
import { BudgetFs } from "./sim/byte-budget.js";
import { walMeta } from "./sim/check-database.js";

const KiB = 1024;
const RESERVE = 256 * KiB;
const enc = new TextEncoder();
const key = (i: number) => enc.encode(`k${String(i).padStart(5, "0")}`);

let n = 0;
let name = "";
let fs: MemoryFs;
const opened: Db[] = [];

beforeEach(() => {
  name = `two-hosts-${++n}`;
  fs = new MemoryFs();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  for (const db of opened.splice(0)) await db.close();
  vi.restoreAllMocks();
});

/** A handle on a host of its own, which writes to `folder`. */
async function open(folder: AsyncFs, options: { reserveBytes?: number; l0StopRuns?: number } = {}): Promise<Db> {
  const host = new EngineHost(() => folder, options.l0StopRuns === undefined ? {} : { l0StopRuns: options.l0StopRuns });
  const db = await openHarnessDb({ name, fs, ingest: createLocalIngestClient(host), maxWalBytes: 1 << 30, reserveBytes: options.reserveBytes ?? 0 });
  opened.push(db);
  return db;
}

async function keysOf(db: Db): Promise<string[]> {
  await db.sync();
  const keys: string[] = [];
  for await (const e of db.range()) keys.push(new TextDecoder().decode(e.key));
  return keys;
}

const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => new TextDecoder().decode(key(from + i)));

async function putRows(db: Db, from: number, to: number): Promise<void> {
  await db.batch((tx) => {
    for (let i = from; i < to; i++) tx.put(key(i), new Uint8Array(KiB).fill(i));
  });
}

// Cross-host exclusion is the Web Lock, which Node has from 24.
const NO_LOCKS = !navigator.locks;

describe.skipIf(NO_LOCKS)("a flush stopped on a full L0", () => {
  it("resumes after the pass of another host that compacts", async () => {
    let lift!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => (lift = resolve));
    const merging = new Promise<void>((resolve) => (reached = resolve));
    /** The folder of the host that compacts: its merge waits at its first output. */
    const slow: AsyncFs = {
      read: (path, offset, length) => fs.read(path, offset, length),
      open: (path) => fs.open(path),
      list: (dir) => fs.list(dir),
      remove: (path) => fs.remove(path),
      removeUnlessOpen: (path) => fs.removeUnlessOpen(path),
      create: async (path) => {
        if (path.startsWith("l1/")) {
          reached();
          await gate;
        }
        return fs.create(path);
      },
    };
    const stopping = await open(fs, { l0StopRuns: 4 });
    const compacting = await open(slow);

    let fourth: Promise<unknown> | undefined;
    for (let run = 0; run < 4; run++) {
      await putRows(compacting, run * 10, run * 10 + 10);
      fourth = ingest(compacting);
      if (run < 3) await fourth;
    }
    await merging;

    await putRows(stopping, 40, 50);
    const resumed = ingest(stopping);
    const state = await Promise.race([resumed.then(() => "flushed"), new Promise((resolve) => setTimeout(() => resolve("waiting"), 100))]);
    expect(state).toBe("waiting");

    lift();
    await fourth;
    await resumed;
    const { head, ingestedThrough } = await walMeta(name);
    expect(ingestedThrough).toBe(head);
    expect((await readStats(stopping)).host).toMatchObject({ l0Stops: 1, compactionSteps: 0 });
    expect((await readStats(compacting)).host.compactionSteps).toBe(1);
    expect(await keysOf(stopping)).toEqual(range(0, 50));
  });
});

describe.skipIf(NO_LOCKS)("two writing hosts on a full origin", () => {
  /**
   * Two handles with a reserve, each on its own host, both settled over the
   * reserve file, then a limit that the next flush does not fit under. Both
   * hosts flush at once, as they do when they hear the same rows.
   */
  async function refuseBoth(budget: BudgetFs): Promise<[Db, Db]> {
    const a = await open(budget, { reserveBytes: RESERVE });
    const b = await open(budget, { reserveBytes: RESERVE });
    await putRows(a, 0, 8);
    await settle(a);
    await settle(b);
    expect(budget.sizeOf(RESERVE_PATH)).toBe(RESERVE);
    budget.limit = budget.used + 16 * KiB;
    await putRows(a, 8, 72);
    await putRows(b, 72, 136);
    return [a, b];
  }

  const flushBoth = (dbs: readonly Db[]) => Promise.all(dbs.map((db) => ingest(db).catch(() => undefined)));

  it("lose no acked write, and the reserve is written again", async () => {
    const budget = new BudgetFs(fs, 1 << 30);
    const dbs = await refuseBoth(budget);
    for (const db of dbs) db.onStorageFull(async () => void (budget.limit += 2 * RESERVE));
    await flushBoth(dbs);
    expect(budget.refused).toBeGreaterThan(0);
    await vi.waitFor(() => expect(budget.sizeOf(RESERVE_PATH)).toBe(RESERVE), { timeout: 10_000 });

    for (const db of dbs) expect(await keysOf(db)).toEqual(range(0, 136));
    await Promise.all(opened.splice(0).map((db) => db.close()));
    expect(await keysOf(await open(budget))).toEqual(range(0, 136));
    expect(budget.sizeOf(RESERVE_PATH)).toBe(RESERVE);
  });

  // The browser refuses both hosts' writes, and the second host to handle its refusal finds the offer out.
  it("call onStorageFull again only once a flush holds what the handlers wrote", async () => {
    const budget = new BudgetFs(fs, 1 << 30);
    const dbs = await refuseBoth(budget);
    const calls: { readonly flushed: Promise<{ ingestedThrough: number }>; readonly wrote: Promise<number> }[] = [];
    for (const db of dbs) {
      db.onStorageFull(async () => {
        budget.limit += 2 * RESERVE;
        calls.push({ flushed: walMeta(name), wrote: db.put(key(90_000 + calls.length), enc.encode("freed")) });
      });
    }
    await flushBoth(dbs);
    await vi.waitFor(() => expect(budget.sizeOf(RESERVE_PATH)).toBe(RESERVE), { timeout: 10_000 });
    await Promise.all(dbs.map((db) => settle(db)));

    expect(calls.length).toBeGreaterThan(0);
    for (let i = 1; i < calls.length; i++) {
      expect((await calls[i]!.flushed).ingestedThrough, `call ${i + 1}`).toBeGreaterThanOrEqual(await calls[i - 1]!.wrote);
    }
  });

  it("keep the largest reserveBytes any open handle passed", async () => {
    const budget = new BudgetFs(fs, 1 << 30);
    const kept = await open(budget, { reserveBytes: RESERVE });
    await putRows(kept, 0, 8);
    await settle(kept);
    expect(budget.sizeOf(RESERVE_PATH)).toBe(RESERVE);

    const none = await open(budget, { reserveBytes: 0 });
    await putRows(none, 8, 16);
    await settle(none);
    await settle(kept);
    expect(budget.sizeOf(RESERVE_PATH)).toBe(RESERVE);
  });

  it("drop the reserveBytes of a host that ended, and never list the locks, which evicts cached pages in Chrome", async () => {
    const query = vi.spyOn(navigator.locks, "query");
    const budget = new BudgetFs(fs, 1 << 30);
    const none = await open(budget, { reserveBytes: 0 });
    const kept = await open(budget, { reserveBytes: RESERVE });
    await putRows(kept, 0, 8);
    await settle(kept);
    await putRows(none, 8, 16);
    await settle(none);
    expect(budget.sizeOf(RESERVE_PATH)).toBe(RESERVE);

    await kept.close();
    opened.splice(opened.indexOf(kept), 1);
    await putRows(none, 16, 24);
    await settle(none);
    expect(budget.sizeOf(RESERVE_PATH) ?? 0).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });
});

describe.skipIf(NO_LOCKS)("two hosts sharing a reserve", () => {
  /** What an offer the channel lost leaves: no file, and an offer no tab heard. */
  async function offerNoTabHeard(budget: BudgetFs): Promise<void> {
    const wal = (await openExistingWal(checkDbName(name)))!;
    try {
      await saveReserve(wal, { kind: "released", ask: { kind: "offered", head: (await wal.meta()).head } });
    } finally {
      wal.close();
    }
    await budget.remove(RESERVE_PATH);
  }

  async function heldOnBoth(budget: BudgetFs): Promise<[Db, Db]> {
    const dbs: [Db, Db] = [await open(budget, { reserveBytes: RESERVE }), await open(budget, { reserveBytes: RESERVE })];
    await putRows(dbs[0], 0, 8);
    for (const db of dbs) await settle(db);
    expect(budget.sizeOf(RESERVE_PATH)).toBe(RESERVE);
    return dbs;
  }

  it("offer once for a pull that every host hears, and write the reserve again", async () => {
    const budget = new BudgetFs(fs, 1 << 30);
    const [a, b] = await heldOnBoth(budget);
    await offerNoTabHeard(budget);
    const bus = new BroadcastChannel(layersChannel(name));
    let offers = 0;
    bus.onmessage = (ev: MessageEvent<BusMessage>) => void (ev.data.kind === "full" && offers++);
    let calls = 0;
    b.onStorageFull(async () => void calls++);
    await vi.waitFor(async () => {
      await ingest(a);
      expect(budget.sizeOf(RESERVE_PATH)).toBe(RESERVE);
    });
    bus.close();
    expect({ offers, calls }).toEqual({ offers: 1, calls: 1 });
  });

  it("offer at the next refused write after a host ended between its offer and its save", async () => {
    const budget = new BudgetFs(fs, 1 << 30);
    const [a, b] = await heldOnBoth(budget);
    // The offer went out and was answered before the state said offered: the state still says held, and the file is gone.
    await budget.remove(RESERVE_PATH);
    let calls = 0;
    b.onStorageFull(async () => {
      calls++;
      budget.limit += 2 * RESERVE;
    });
    budget.limit = budget.used + 16 * KiB;
    await putRows(a, 8, 72);
    await ingest(a).catch(() => undefined);
    await vi.waitFor(() => expect(budget.sizeOf(RESERVE_PATH)).toBe(RESERVE), { timeout: 10_000 });
    expect(calls).toBe(1);
    expect(await keysOf(b)).toEqual(range(0, 72));
  });

  it("keep an offer out while another host watches, and write the reserve in the next session, whose hosts start at once", async () => {
    const budget = new BudgetFs(fs, 1 << 30);
    const [leaving, staying] = await heldOnBoth(budget);
    await offerNoTabHeard(budget);
    await leaving.close();
    await putRows(staying, 8, 16);
    await settle(staying);
    expect(budget.sizeOf(RESERVE_PATH)).toBe(0);

    await staying.close();
    const next = await Promise.all([open(budget, { reserveBytes: RESERVE }), open(budget, { reserveBytes: RESERVE })]);
    await putRows(next[0], 16, 24);
    for (const db of next) await settle(db);
    expect(budget.sizeOf(RESERVE_PATH)).toBe(RESERVE);
  });
});

/**
 * Asks the handles in turn for a flush that waits for compaction, while each
 * of them, on a host of its own, keeps writing. What each flush did within 3 s.
 */
async function flushWhileWriting(hosts: number): Promise<string[]> {
  const dbs: Db[] = [];
  for (let i = 0; i < hosts; i++) {
    const host = new EngineHost(() => fs);
    const db = await openHarnessDb({ name, fs, ingest: createLocalIngestClient(host), maxWalBytes: KiB, reserveBytes: 0 });
    opened.push(db);
    dbs.push(db);
  }
  let writing = true;
  let n = 0;
  const writers = dbs.map(async (db) => {
    while (writing) await db.put(key(n++ % 500), new Uint8Array(300).fill(n));
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const answered: string[] = [];
  for (let i = 0; i < 3; i++) {
    answered.push(await Promise.race([ingest(dbs[i % hosts]!).then(() => "answered"), new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 3000))]));
  }
  writing = false;
  await Promise.all(writers);
  return answered;
}

describe.skipIf(NO_LOCKS)("two writing hosts", () => {
  /** Every flush that waits for compaction answers while both hosts' tabs keep writing. */
  it("answer a flush that waits for compaction while both write", async () => {
    expect(await flushWhileWriting(2)).toEqual(["answered", "answered", "answered"]);
  }, 20_000);
});

describe.skipIf(NO_LOCKS)("three writing hosts", () => {
  it("answer a flush that waits for compaction while all three write", async () => {
    expect(await flushWhileWriting(3)).toEqual(["answered", "answered", "answered"]);
  }, 20_000);
});
