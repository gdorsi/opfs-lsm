import { afterEach, expect, it } from "vitest";
import type { Db } from "../src/index.js";
import { encodeTuple, tupleBounds } from "../src/tuple.js";
import { successor } from "../src/bytes.js";
import { createLocalIngestClient, MeteredHost, MemoryFs, openHarnessDb } from "../src/testing.js";

const enc = new TextEncoder();
let db: Db | undefined;
afterEach(async () => {
  await db?.close();
  db = undefined;
});

async function open(): Promise<Db> {
  const fs = new MemoryFs();
  db = await openHarnessDb({ name: `db-${process.pid}`, fs, ingest: createLocalIngestClient(new MeteredHost(() => fs, { maxWalBytes: 1e12 })) });
  return db;
}

it("tupleBounds of a stored 8 KiB key reads and deletes that key", async () => {
  const d = await open();
  const key = encodeTuple(["x".repeat(8192 - 2)]); // tag, 8190 bytes, terminator
  expect(key.byteLength).toBe(8192);
  await d.put(key, enc.encode("v"));

  expect(await d.count({ start: key, endExclusive: successor(key)! })).toBe(1);

  const bounds = tupleBounds(key);
  expect(await d.count(bounds)).toBe(1);
  await d.batch((tx) => tx.deleteRange(bounds));
  expect(await d.get(key)).toBeUndefined();
});
