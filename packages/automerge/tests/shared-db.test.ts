import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Repo } from "@automerge/automerge-repo";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { kvStorage } from "../src/index.ts";

// Keys exactly as the other packages write them: yjs `79 <u16 len> <name> <session> <seq>`,
// docstore catalog `64 00 00`.
const foreign = [
  Uint8Array.of(0x79, 0x00, 0x01, 0x61, 1, 2, 3, 4, 0, 0, 0, 0),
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
    await db.close();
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

test("on a db shared with the other packages, repo.shutdown() leaves it open for their writes", () =>
  shared(async (storage, db) => {
    const repo = new Repo({ storage, network: [] });
    repo.create({ items: [] });
    await repo.flush();
    await repo.shutdown();
    await db.put(foreign[0]!, Uint8Array.of(2));
    assert.deepEqual(await db.get(foreign[0]!), Uint8Array.of(2));
  }));
