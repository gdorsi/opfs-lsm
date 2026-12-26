import { afterEach, describe, expect, it, vi } from "vitest";
import { checkDbName } from "../src/check.js";
import { holdingFiles } from "../src/locks.js";
import { openExistingWal } from "../src/idb/wal.js";
import { createPortIngestClient } from "../src/host/port-client.js";
import type { IngestClient } from "../src/host/protocol.js";
import { CorruptDatabaseError, StorageUnavailableError, type Db } from "../src/index.js";
import { loadGeneration } from "../src/store/generation.js";
import { attachEngineHostPort, createLocalIngestClient, MeteredHost, MemoryFs, openHarnessDb } from "../src/testing.js";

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
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const db of opened.splice(0)) await db.close();
});

/** A database, its host, and `open`, whose handles `afterEach` closes. */
function hosted(name: string) {
  const fs = new MemoryFs();
  const host = new MeteredHost(() => fs, { maxWalBytes: 1 << 30 });
  const open = async (ingest: IngestClient = createLocalIngestClient(host)) => {
    const db = await openHarnessDb({ name, fs, ingest });
    opened.push(db);
    return db;
  };
  return { fs, host, open };
}

/**
 * A database of k0=v0 to k3=v3 whose recorded generation lists one run, which is gone. The manifest before it and
 * its runs are on disk and hold the same rows. `broken` is a handle, over `client`, that has not read the run yet.
 * With `damaged` the run is there, and its first block does not decode.
 */
async function lostRun(name: string, client?: (host: MeteredHost) => IngestClient, damaged = false) {
  const { fs, host, open } = hosted(name);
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

  const wal = (await openExistingWal(checkDbName(name)))!;
  const before = await wal.meta();
  wal.close();
  const merged = (await loadGeneration(fs, before.generation!))!;
  const output = merged.runs.find((run) => run.level === 1)!;
  expect(merged.runs, "the host merged the four flushes into L1").toEqual([output]);
  // The run goes, while the host that wrote it lives on.
  const bytes = (await fs.read(output.path, 0, Number.POSITIVE_INFINITY))!.slice();
  await fs.remove(output.path);
  if (damaged) {
    const writer = await fs.create(output.path);
    await writer.write(bytes.fill(0xff, 1, 24));
    await writer.finish();
  }

  const broken = await open(client?.(host));
  release();
  await holding;
  return { fs, host, open, before, broken };
}

/** Until the returned function runs, `writer` puts between each read of the WAL that recovery makes and its write. */
function keepWriting(fs: MemoryFs, writer: Db): () => void {
  const read = fs.read.bind(fs);
  const busy = vi.spyOn(fs, "read").mockImplementation(async (path, offset, length) => {
    // Recovery reads a manifest there.
    if (path.startsWith("m/")) await writer.put(utf("w"), utf("w"));
    return read(path, offset, length);
  });
  return () => busy.mockRestore();
}

async function expectRows(db: Db): Promise<void> {
  for (let i = 0; i < 4; i++) expect(await db.get(utf(`k${i}`))).toEqual(utf(`v${i}`));
}

describe("a host that published the recorded generation itself", () => {
  it.each(reads)("checks it again when a tab's %s finds a run gone, and records the manifest that can stand in for the next open", async (kind, read) => {
    const name = `repair-own-generation-${kind.replace(" ", "-")}`;
    const { host, open, before, broken } = await lostRun(name);
    await expect(read(broken)).rejects.toBeInstanceOf(CorruptDatabaseError);

    const second = await open();
    await expectRows(second);
    const wal = (await openExistingWal(checkDbName(name)))!;
    const after = await wal.meta();
    wal.close();
    expect(after.generation).toBeLessThan(before.generation!);
    expect(after.ingestedThrough).toBe(before.ingestedThrough);
    expect(after.head).toBe(before.head);

    // The host builds on what it recorded: a flush and its merge land, and no row is lost.
    await second.put(utf("k4"), utf("v4"));
    await host.ingest(name, true);
    await second.sync();
    await expectRows(second);
    expect(await second.get(utf("k4"))).toEqual(utf("v4"));
  });
});

describe("a read that finds a run gone, when the host cannot finish its look", () => {
  it("rejects as unavailable while another tab keeps writing, and the handle's next failed read has the host look again", async () => {
    const { fs, open, broken } = await lostRun("repair-read-busy");
    const writer = await open();
    const pause = keepWriting(fs, writer);
    await expect(broken.get(utf("k0"))).rejects.toBeInstanceOf(StorageUnavailableError);
    await expect(broken.view((snap) => snap.get(utf("k0")))).rejects.toBeInstanceOf(StorageUnavailableError);

    pause();
    await expect(broken.get(utf("k0"))).rejects.toBeInstanceOf(CorruptDatabaseError);
    await expectRows(await open());
  });

  it("rejects as unavailable when the host worker failed", async () => {
    const { port1, port2 } = new MessageChannel();
    const worker = new EventTarget();
    const { open, broken } = await lostRun("repair-read-dead-host", (host) => {
      attachEngineHostPort(port1, host);
      return createPortIngestClient({ port: port2, addEventListener: worker.addEventListener.bind(worker) });
    });
    worker.dispatchEvent(new Event("error"));
    await expect(broken.get(utf("k0"))).rejects.toBeInstanceOf(StorageUnavailableError);
    port1.close();

    // A tab with a live host still recovers the rows.
    await expect((await open()).get(utf("k0"))).rejects.toBeInstanceOf(CorruptDatabaseError);
    await expectRows(await open());
  });

  it.each(reads)("rejects a %s as unavailable when the host worker died without an error and never answers", async (kind, read) => {
    const { port1, port2 } = new MessageChannel();
    const { open, broken } = await lostRun(`repair-read-silent-${kind.replace(" ", "-")}`, () => createPortIngestClient(port2));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const asked = new Promise<void>((resolve) => {
      port1.onmessage = (ev: MessageEvent<{ method: string }>) => {
        if (ev.data.method === "repair") resolve();
      };
    });
    const outcome = read(broken).then(
      () => "the read resolved",
      (err: unknown) => err,
    );
    await asked;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await outcome).toBeInstanceOf(StorageUnavailableError);
    vi.useRealTimers();
    port1.close();

    // A tab with a live host still recovers the rows.
    await expect((await open()).get(utf("k0"))).rejects.toBeInstanceOf(CorruptDatabaseError);
    await expectRows(await open());
  });

  it("rejects every read of a damaged block as unavailable, also once the block is in memory", async () => {
    const { port1, port2 } = new MessageChannel();
    const worker = new EventTarget();
    const dead = () => createPortIngestClient({ port: port2, addEventListener: worker.addEventListener.bind(worker) });
    const { broken } = await lostRun("repair-read-damaged", dead, true);
    worker.dispatchEvent(new Event("error"));
    for (let i = 0; i < 2; i++) await expect(broken.get(utf("k0"))).rejects.toBeInstanceOf(StorageUnavailableError);
    port1.close();
  });

  it("rejects as unavailable, not with a plain Error, when the browser refuses the host a call", async () => {
    const { port1, port2 } = new MessageChannel();
    const { fs, open, broken } = await lostRun("repair-read-refused", (host) => {
      attachEngineHostPort(port1, host);
      return createPortIngestClient(port2);
    });
    const refused = vi.spyOn(fs, "list").mockRejectedValue(new DOMException("the disk is gone", "UnknownError"));
    await expect(broken.get(utf("k0"))).rejects.toBeInstanceOf(StorageUnavailableError);

    refused.mockRestore();
    await expect(broken.get(utf("k0"))).rejects.toBeInstanceOf(CorruptDatabaseError);
    await expectRows(await open());
    port1.close();
  });

  it("rejects as corrupt, naming the file, when the host finds no manifest that can stand in", async () => {
    const { fs, open, broken } = await lostRun("repair-read-refusal");
    for (const path of fs.publishedPaths()) if (path.startsWith("l0/")) await fs.remove(path);
    await expect(broken.get(utf("k0"))).rejects.toThrow("run is gone");
    await expect((await open()).get(utf("k0"))).rejects.toBeInstanceOf(CorruptDatabaseError);
  });
});

describe("an open over a lost manifest, while another tab keeps writing", () => {
  it("rejects as unavailable, not corrupt, and resolves once the writes pause", async () => {
    const name = "repair-busy";
    const { fs, host, open } = hosted(name);
    const writer = await open();
    await writer.put(utf("k"), utf("v"));
    await host.ingest(name, true);
    await writer.sync();
    for (const path of fs.publishedPaths()) if (path.startsWith("m/")) await fs.remove(path);

    const pause = keepWriting(fs, writer);
    await expect(open()).rejects.toBeInstanceOf(StorageUnavailableError);
    pause();
    expect(await (await open()).get(utf("w"))).toEqual(utf("w"));
  });
});
