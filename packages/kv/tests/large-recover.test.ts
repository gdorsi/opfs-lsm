import { afterEach, describe, expect, it, vi } from "vitest";
import { CorruptDatabaseError, type Db } from "../src/index.js";
import { manifestNumbers, manifestPath } from "../src/store/generation.js";
import { createLocalIngestClient, destroyHarnessDb, MeteredHost, ingest, MemoryFs } from "../src/testing.js";
import { deleteWal } from "./sim/check-database.js";
import { publish } from "./runs.js";
import { bytesOf, freshName, INLINE_MAX, openLarge, same, utf, valueKeys, withWalStore } from "./large.js";

const LARGE = INLINE_MAX + 1;
const GRACE = 60_000;

const opened: Db[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const db of opened.splice(0)) await db.close();
});

/** A database whose every open runs on a fresh host, as after a restart. `clock` is the hosts' clock. */
function setup() {
  const name = freshName("large-recover");
  const fs = new MemoryFs();
  const clock = { now: 0 };
  const open = async (): Promise<Db> => {
    const host = new MeteredHost(() => fs, { now: () => clock.now, valueGraceMs: GRACE });
    const db = await openLarge(name, fs, { ingest: createLocalIngestClient(host) });
    opened.push(db);
    return db;
  };
  const close = async (db: Db) => {
    await db.close();
    opened.splice(opened.indexOf(db), 1);
  };
  return { name, fs, clock, open, close };
}

/**
 * Two flushes, then the state a power loss leaves when OPFS lost the second:
 * the recorded manifest and its run are gone, and the manifest before it is
 * back. Returns the seqs of the two large puts.
 */
async function lostSecondFlush({ fs, open, close }: ReturnType<typeof setup>): Promise<{ a: number; b: number }> {
  const db = await open();
  const a = await db.put(utf("a"), bytesOf(LARGE, 1));
  await ingest(db);
  const [first] = await manifestNumbers(fs);
  const kept = (await fs.read(manifestPath(first!), 0, Infinity))!;
  const b = await db.put(utf("b"), bytesOf(LARGE, 2));
  await ingest(db);
  await close(db);
  const [second] = await manifestNumbers(fs);
  expect(second).toBeGreaterThan(first!);
  await fs.remove(manifestPath(second!));
  await publish(fs, manifestPath(first!), kept);
  return { a, b };
}

describe("recovery over large values", () => {
  it("adopts an older manifest whose values are stored, and replays the records after it", async () => {
    const world = setup();
    await lostSecondFlush(world);
    const db = await world.open();
    expect(same(await db.get(utf("a")), bytesOf(LARGE, 1))).toBe(true);
    expect(same(await db.get(utf("b")), bytesOf(LARGE, 2))).toBe(true);
  });

  it("skips an older manifest that lists a value IndexedDB no longer stores, and opens on the state before it", async () => {
    const world = setup();
    const { a } = await lostSecondFlush(world);
    // The delete of a freed value is the one write IndexedDB can keep while OPFS loses the manifest that dropped it.
    await withWalStore(world.name, "readwrite", (store) => store.delete([a, 0]));
    const db = await world.open();
    expect(await db.get(utf("a"))).toBeUndefined();
    expect(await db.get(utf("b"))).toBeUndefined();
    expect(await db.count()).toBe(0);
    const seq = await db.put(utf("c"), bytesOf(LARGE, 3));
    expect(same(await db.get(utf("c")), bytesOf(LARGE, 3))).toBe(true);

    // The values of the records recovery dropped are freed like any other that nothing refers to.
    await ingest(db);
    world.clock.now = GRACE;
    await ingest(db);
    expect(await valueKeys(world.name)).toEqual([[seq, 0]]);
  });

  it("does not adopt a manifest OPFS kept when IndexedDB lost the values it lists", async () => {
    const world = setup();
    const first = await world.open();
    await first.put(utf("small"), utf("v"));
    await first.put(utf("big"), bytesOf(LARGE, 1));
    await ingest(first);
    await world.close(first);
    // The browser threw the WAL database away: the manifest and its run are all that is left.
    await deleteWal(world.name);
    const db = await world.open();
    expect(await db.get(utf("big"))).toBeUndefined();
    expect(await db.get(utf("small"))).toBeUndefined();
    await db.put(utf("big"), bytesOf(LARGE, 2));
    await ingest(db);
    expect(same(await db.get(utf("big")), bytesOf(LARGE, 2))).toBe(true);
  });

  it("still adopts such a manifest when it lists no large value", async () => {
    const world = setup();
    const first = await world.open();
    await first.put(utf("small"), utf("v"));
    await ingest(first);
    await world.close(first);
    await deleteWal(world.name);
    const db = await world.open();
    expect(new TextDecoder().decode((await db.get(utf("small")))!)).toBe("v");
  });

  it("opens over a recorded manifest with a value gone, and fails only the read that needs it", async () => {
    const world = setup();
    const first = await world.open();
    await first.put(utf("small"), utf("v"));
    const seq = await first.put(utf("big"), bytesOf(LARGE, 1));
    await ingest(first);
    await world.close(first);
    await withWalStore(world.name, "readwrite", (store) => store.delete([seq, 0]));
    const db = await world.open();
    expect(new TextDecoder().decode((await db.get(utf("small")))!)).toBe("v");
    expect(await db.count()).toBe(2);
    await expect(db.get(utf("big"))).rejects.toBeInstanceOf(CorruptDatabaseError);
  });
});

describe("destroyDb over large values", () => {
  it("removes them with the database: a new one under the name stores none", async () => {
    const name = freshName("large-destroy");
    const fs = new MemoryFs();
    const host = new MeteredHost(() => fs);
    const db = await openLarge(name, fs, { ingest: createLocalIngestClient(host) });
    await db.put(utf("flushed"), bytesOf(LARGE, 1));
    await ingest(db);
    await db.put(utf("waiting"), bytesOf(LARGE, 2));
    await db.close();
    await destroyHarnessDb({ name, fs });
    const again = await openLarge(name, fs, { ingest: createLocalIngestClient(new MeteredHost(() => fs, { maxWalBytes: 1 << 30 })) });
    opened.push(again);
    expect(await valueKeys(name)).toEqual([]);
    expect(await again.get(utf("flushed"))).toBeUndefined();
    expect(await again.get(utf("waiting"))).toBeUndefined();
  });
});
