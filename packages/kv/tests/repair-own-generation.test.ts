import { afterEach, describe, expect, it, vi } from "vitest";
import { checkDbName } from "../src/check.js";
import { holdingFiles } from "../src/locks.js";
import { openExistingWal } from "../src/idb/wal.js";
import { CorruptDatabaseError, StorageUnavailableError, type Db } from "../src/index.js";
import { loadGeneration } from "../src/store/generation.js";
import { createLocalIngestClient, EngineHost, MemoryFs, openHarnessDb } from "../src/testing.js";

/** A tab that finds the recorded generation broken has the host recover, and what the app hears when that cannot finish. */
const enc = new TextEncoder();
const utf = (s: string) => enc.encode(s);
const opened: Db[] = [];

async function drain(entries: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of entries);
}

/** Every kind of read a handle and a view have. */
const reads: [string, (db: Db) => Promise<unknown>][] = [
  ["get", (db) => db.get(utf("k0"))],
  ["getMany", (db) => db.getMany([utf("k0")])],
  ["count", (db) => db.count({})],
  ["range", (db) => drain(db.range({}))],
  ["update", (db) => db.update([utf("k0")], () => undefined)],
  ["view get", (db) => db.view((snap) => snap.get(utf("k0")))],
  ["view getMany", (db) => db.view((snap) => snap.getMany([utf("k0")]))],
  ["view count", (db) => db.view((snap) => snap.count({}))],
  ["view range", (db) => db.view((snap) => drain(snap.range({})))],
  ["view rangeValues", (db) => db.view((snap) => snap.rangeValues({}, (value) => value.length))],
  ["view rangeJoin", (db) => db.view((snap) => snap.rangeJoin({}, (entry) => entry.key))],
];

afterEach(async () => {
  for (const db of opened.splice(0)) await db.close();
});

describe("a host that published the recorded generation itself", () => {
  it.each(reads)("checks it again when a tab's %s finds a run gone, and records the manifest that can stand in for the next open", async (kind, read) => {
    const name = `repair-own-generation-${kind.replace(" ", "-")}`;
    const fs = new MemoryFs();
    const host = new EngineHost(() => fs, { maxWalBytes: 1 << 30 });
    const open = async () => {
      const db = await openHarnessDb({ name, fs, ingest: createLocalIngestClient(host) });
      opened.push(db);
      return db;
    };
    const first = await open();

    // A tab that holds the reclaim lock: the host removes nothing, so the manifest before the merge and its runs stay.
    let release!: () => void;
    let granted!: () => void;
    const held = new Promise<void>((resolve) => (granted = resolve));
    const holding = holdingFiles(name, () => {
      granted();
      return new Promise<void>((resolve) => (release = resolve));
    });
    await held;
    for (let i = 0; i < 4; i++) {
      await first.put(utf(`k${i}`), utf(`v${i}`));
      await host.ingest(name, true);
    }
    await first.close();
    opened.splice(0);

    const wal = (await openExistingWal(checkDbName(name)))!;
    const before = await wal.meta();
    const merged = (await loadGeneration(fs, before.generation!))!;
    const output = merged.runs.find((run) => run.level === 1)!;
    expect(merged.runs, "the host merged the four flushes into L1").toEqual([output]);
    // The run goes, while the host that wrote it lives on.
    await fs.remove(output.path);

    const broken = await open();
    release();
    await holding;
    await expect(read(broken)).rejects.toBeInstanceOf(CorruptDatabaseError);

    const second = await open();
    for (let i = 0; i < 4; i++) expect(await second.get(utf(`k${i}`))).toEqual(utf(`v${i}`));
    const after = await wal.meta();
    wal.close();
    expect(after.generation).toBeLessThan(before.generation!);
    expect(after.ingestedThrough).toBe(before.ingestedThrough);
    expect(after.head).toBe(before.head);

    // The host builds on what it recorded: a flush and its merge land, and no row is lost.
    await second.put(utf("k4"), utf("v4"));
    await host.ingest(name, true);
    await second.sync();
    for (let i = 0; i < 5; i++) expect(await second.get(utf(`k${i}`))).toEqual(utf(`v${i}`));
  });
});

describe("an open over a lost manifest, while another tab keeps writing", () => {
  it("rejects as unavailable, not corrupt, and resolves once the writes pause", async () => {
    const name = "repair-busy";
    const fs = new MemoryFs();
    const host = new EngineHost(() => fs, { maxWalBytes: 1 << 30 });
    const open = async () => {
      const db = await openHarnessDb({ name, fs, ingest: createLocalIngestClient(host) });
      opened.push(db);
      return db;
    };
    const writer = await open();
    await writer.put(utf("k"), utf("v"));
    await host.ingest(name, true);
    await writer.sync();
    for (const path of fs.publishedPaths()) if (path.startsWith("m/")) await fs.remove(path);

    // Recovery looks for the lost manifest between its read of the WAL and its write: a put lands there every time.
    let puts = 0;
    const read = fs.read.bind(fs);
    const busy = vi.spyOn(fs, "read").mockImplementation(async (path, offset, length) => {
      if (path.startsWith("m/")) await writer.put(utf("w"), utf(`${++puts}`));
      return read(path, offset, length);
    });
    await expect(open()).rejects.toBeInstanceOf(StorageUnavailableError);
    expect(puts).toBeGreaterThan(0);

    busy.mockRestore();
    const reopened = await open();
    expect(await reopened.get(utf("w"))).toEqual(utf(`${puts}`));
  });
});
