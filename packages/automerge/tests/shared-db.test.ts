import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { kvStorage } from "../src/index.ts";

// Keys exactly as the other packages write them: yjs `79 <u16 len> <name> <session> <seq>`,
// tanstack-query `71 <storage key>`, docstore catalog `64 00 00`.
const enc = new TextEncoder();
const foreign = [
  Uint8Array.of(0x79, 0x00, 0x01, 0x61, 1, 2, 3, 4, 0, 0, 0, 0),
  Uint8Array.of(0x71, ...enc.encode('tanstack-query-["todos"]')),
  Uint8Array.of(0x64, 0x00, 0x00),
];

async function shared(body: (storage: ReturnType<typeof kvStorage>, db: Awaited<ReturnType<typeof openHarnessDb>>) => Promise<void>) {
  const db = await openHarnessDb({ name: `am${randomUUID().replaceAll("-", "").slice(0, 20)}`, forceMemory: true });
  const storage = kvStorage(db);
  try {
    for (const key of foreign) await db.put(key, Uint8Array.of(1));
    await storage.save(["doc", "snapshot", "h"], Uint8Array.of(7));
    await body(storage, db);
  } finally {
    await storage.close();
  }
}

test("on a db shared with the other packages, loadRange([]) returns only automerge chunks", () =>
  shared(async (storage) => {
    const all = await storage.loadRange([]);
    assert.deepEqual(all.map((chunk) => chunk.key), [["doc", "snapshot", "h"]]);
  }));

test("on a db shared with the other packages, removeRange([]) leaves their keys", () =>
  shared(async (storage, db) => {
    await storage.removeRange([]);
    assert.equal(await storage.load(["doc", "snapshot", "h"]), undefined);
    for (const key of foreign) assert.deepEqual(await db.get(key), Uint8Array.of(1));
  }));
