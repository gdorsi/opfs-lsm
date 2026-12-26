import { afterEach, describe, expect, it } from "vitest";
import { checkDbName } from "../src/check.js";
import { holdingFiles } from "../src/locks.js";
import { openExistingWal } from "../src/idb/wal.js";
import { CorruptDatabaseError, type Db } from "../src/index.js";
import { loadGeneration } from "../src/store/generation.js";
import { createLocalIngestClient, EngineHost, MemoryFs, openHarnessDb } from "../src/testing.js";

/** A host skips the check of a generation it published itself: a tab's request must make it look again. */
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
