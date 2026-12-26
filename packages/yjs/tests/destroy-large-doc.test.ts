import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import * as Y from "yjs";
import { KvPersistence } from "../src/index.ts";

test("destroy stores an update that went pending while attached, on a doc whose state is over 8 MiB", async (t) => {
  const db = await openHarnessDb({ name: `yjs${randomUUID().replaceAll("-", "").slice(0, 20)}`, forceMemory: true });
  t.after(() => db.close());

  const source = new Y.Doc();
  const updates: Uint8Array[] = [];
  source.on("update", (u: Uint8Array) => updates.push(u));
  source.getText("r").insert(0, "a");
  source.getText("r").insert(1, "b");
  const [first, second] = updates as [Uint8Array, Uint8Array];

  const doc = new Y.Doc();
  const p = new KvPersistence(db, "big", doc, { trimSize: 1_000_000 });
  await p.whenSynced;
  // Nine 1 MiB updates: each fits a kv batch, the whole doc does not.
  for (let i = 0; i < 9; i++) doc.getText("t").insert(0, String(i).repeat(1 << 20));
  await p.flush();

  Y.applyUpdate(doc, second, "provider");
  assert.ok(doc.store.pendingStructs);
  await p.destroy();

  const again = new Y.Doc();
  const q = new KvPersistence(db, "big", again, { trimSize: 1_000_000 });
  await q.whenSynced;
  assert.equal(again.getText("t").length, 9 << 20);
  Y.applyUpdate(again, first);
  assert.equal(again.getText("r").toString(), "ab");
  await q.destroy();
});
