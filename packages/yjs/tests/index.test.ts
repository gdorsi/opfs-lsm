import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Db } from "@opfs-lsm/kv";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import * as Y from "yjs";
import { KvPersistence, type KvPersistenceOptions } from "../src/index.ts";
import { storedUpdates } from "./stored.ts";

function dbName(): string {
  return `yjs${randomUUID().replaceAll("-", "").slice(0, 20)}`;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function reopen(db: Db, name: string, options?: KvPersistenceOptions) {
  const doc = new Y.Doc();
  const p = new KvPersistence(db, name, doc, options);
  await p.whenSynced;
  return { doc, p };
}

test("updates round-trip and documents stay apart", async () => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  const a = await reopen(db, "a");
  const ab = await reopen(db, "a/b");
  a.doc.getText("t").insert(0, "hello");
  a.doc.getText("t").insert(5, " world");
  ab.doc.getText("t").insert(0, "other");
  await a.p.destroy();
  await ab.p.destroy();

  const again = await reopen(db, "a");
  assert.equal(again.doc.getText("t").toString(), "hello world");
  assert.equal(await storedUpdates(db, "a"), 2);
  const other = await reopen(db, "a/b");
  assert.equal(other.doc.getText("t").toString(), "other");
  await db.close();
});

test("a name with a lone surrogate throws and never reaches the doc UTF-8 would turn it into", async (t) => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  t.after(() => db.close());
  const replaced = await reopen(db, "doc�");
  replaced.doc.getText("t").insert(0, "other doc");
  await replaced.p.destroy();

  for (const name of ["doc\ud800", "doc\udc00"]) {
    const doc = new Y.Doc();
    doc.getText("t").insert(0, "mine ");
    assert.throws(() => new KvPersistence(db, name, doc), /lone surrogate/);
    doc.getText("t").insert(0, "later ");
  }
  const again = await reopen(db, "doc�");
  assert.equal(again.doc.getText("t").toString(), "other doc");
});

test("content the doc held before the persistence was attached is stored", async (t) => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  t.after(() => db.close());
  const seed = await reopen(db, "a");
  seed.doc.getMap("m").set("stored", 1);
  await seed.p.destroy();

  const doc = new Y.Doc();
  doc.getMap("m").set("before", 1);
  const p = new KvPersistence(db, "a", doc);
  await p.whenSynced;
  await p.destroy();

  const again = await reopen(db, "a");
  assert.deepEqual(again.doc.getMap("m").toJSON(), { before: 1, stored: 1 });
});

test("an update made while the persistence loads is stored next to the loaded ones", async (t) => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  t.after(() => db.close());
  const seed = await reopen(db, "a");
  seed.doc.getMap("m").set("stored", 1);
  await seed.p.destroy();

  const doc = new Y.Doc();
  const p = new KvPersistence(db, "a", doc);
  doc.getMap("m").set("during", 1);
  await p.whenSynced;
  assert.deepEqual(doc.getMap("m").toJSON(), { during: 1, stored: 1 });
  await p.destroy();

  const again = await reopen(db, "a");
  assert.deepEqual(again.doc.getMap("m").toJSON(), { during: 1, stored: 1 });
});

test("a doc loaded at the trim size merges its updates into one once it goes quiet", async () => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  const first = await reopen(db, "doc", { trimSize: 10 });
  for (let i = 0; i < 12; i++) first.doc.getText("t").insert(i, "x");
  await first.p.destroy();
  assert.equal(await storedUpdates(db, "doc"), 12);

  const doc = new Y.Doc();
  const second = new KvPersistence(db, "doc", doc, { trimSize: 10, trimDelayMs: 20 });
  await second.whenSynced;
  await sleep(40);
  await second.flush();
  const third = await reopen(db, "doc", { trimSize: 10 });
  assert.equal(await storedUpdates(db, "doc"), 1);
  assert.equal(third.doc.getText("t").toString(), "x".repeat(12));
  await db.close();
});

test("an open doc merges its updates once it has trimSize of them and goes quiet", async () => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  const open = await reopen(db, "doc", { trimSize: 10, trimDelayMs: 20 });
  for (let i = 0; i < 12; i++) open.doc.getText("t").insert(i, "x");
  await open.p.flush();
  await sleep(40);
  await open.p.flush();
  open.doc.getText("t").insert(12, "y");
  await open.p.destroy();

  const again = await reopen(db, "doc", { trimSize: 10 });
  assert.equal(await storedUpdates(db, "doc"), 2, "the merged state and the update after it");
  assert.equal(again.doc.getText("t").toString(), "x".repeat(12) + "y");
  await db.close();
});

test("a merge that starts while this doc's own updates are in flight replaces every one of them", async (t) => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  // Closed even when an assert fails: an open db keeps the test process alive.
  t.after(() => db.close());
  const open = await reopen(db, "doc", { trimSize: 1000, trimDelayMs: 0 });
  for (let i = 0; i < 500; i++) open.doc.getText("t").insert(i, "x");
  await open.p.flush();
  // The last update makes the merge due. It fires on the next macrotask, before these 500 puts land.
  for (let i = 500; i < 1000; i++) open.doc.getText("t").insert(i, "x");
  // This timer is set after the merge's, so it fires after the merge started. The flush then waits for the merge,
  // which a destroy would cut off.
  await sleep(0);
  await open.p.flush();
  await open.p.destroy();

  const again = await reopen(db, "doc", { trimSize: 1_000_000 });
  assert.equal(await storedUpdates(db, "doc"), 1, "only the merged state");
  assert.equal(again.doc.getText("t").toString(), "x".repeat(1000));
});

test("a merge while open keeps the updates another tab stored after this one loaded", async () => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  const mine = await reopen(db, "doc", { trimSize: 10, trimDelayMs: 20 });
  const theirs = await reopen(db, "doc", { trimSize: 10 });
  theirs.doc.getMap("m").set("theirs", 1);
  await theirs.p.flush();
  for (let i = 0; i < 10; i++) mine.doc.getMap("m").set(`k${i}`, i);
  await mine.p.flush();
  await sleep(40);
  await mine.p.flush();
  await mine.p.destroy();
  await theirs.p.destroy();

  const again = await reopen(db, "doc", { trimSize: 10 });
  assert.equal(await storedUpdates(db, "doc"), 1, "the merge replaced both tabs' updates");
  assert.equal(again.doc.getMap("m").get("theirs"), 1);
  assert.equal(again.doc.getMap("m").size, 11);
  await db.close();
});

test("a merge keeps an update another tab stores between the merge's read and its write", async () => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  const seed = await reopen(db, "doc", { trimSize: 1000 });
  for (let i = 0; i < 12; i++) seed.doc.getText("t").insert(i, "x");
  await seed.p.destroy();

  const theirs = await reopen(db, "doc", { trimSize: 1000 });
  const late = async () => {
    theirs.doc.getMap("m").set("late", 1);
    await theirs.p.flush();
  };
  const racing = new Proxy(db, {
    get(target, key) {
      if (key === "batch") return async (build: Parameters<Db["batch"]>[0]) => (await late(), target.batch(build));
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const mine = new KvPersistence(racing, "doc", new Y.Doc(), { trimSize: 10, trimDelayMs: 20 });
  await mine.whenSynced;
  await sleep(40);
  await mine.flush();
  await mine.destroy();
  await theirs.p.destroy();

  const again = await reopen(db, "doc", { trimSize: 1000 });
  assert.equal(await storedUpdates(db, "doc"), 2, "the merged state and the update stored during the merge");
  assert.equal(again.doc.getText("t").toString(), "x".repeat(12));
  assert.equal(again.doc.getMap("m").get("late"), 1);
  await db.close();
});

test("destroy cancels a merge that is waiting for the doc to go quiet", async () => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  const open = await reopen(db, "doc", { trimSize: 10, trimDelayMs: 20 });
  for (let i = 0; i < 12; i++) open.doc.getText("t").insert(i, "x");
  await open.p.destroy();
  await sleep(40);

  assert.equal(await storedUpdates(db, "doc"), 12);
  await db.close();
});

test("clearData empties one document and leaves the others on the same db", async () => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  const a = await reopen(db, "a");
  const ab = await reopen(db, "a/b");
  a.doc.getText("t").insert(0, "gone");
  ab.doc.getText("t").insert(0, "kept");
  await a.p.flush();
  await ab.p.flush();
  a.doc.getText("t").insert(4, " unflushed");

  await a.p.clearData();
  a.doc.getText("t").insert(0, "after ");
  await a.p.flush();
  await ab.p.destroy();

  const clearedAgain = await reopen(db, "a");
  assert.equal(clearedAgain.doc.getText("t").toString(), "");
  assert.equal(await storedUpdates(db, "a"), 0);
  const keptAgain = await reopen(db, "a/b");
  assert.equal(keptAgain.doc.getText("t").toString(), "kept");
  assert.equal(await storedUpdates(db, "a/b"), 1);
  await db.close();
});

/** `db` whose `put` rejects while `failing()` is true. */
function flaky(db: Db, failing: () => boolean): Db {
  return new Proxy(db, {
    get(target, key) {
      if (key === "put" && failing()) return () => Promise.reject(new Error("disk full"));
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

test("a flush after a failed write stores that update again", async () => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  let fail = false;
  const doc = new Y.Doc();
  const p = new KvPersistence(flaky(db, () => fail), "a", doc);
  await p.whenSynced;
  doc.getText("t").insert(0, "one ");
  fail = true;
  doc.getText("t").insert(4, "two ");
  fail = false;
  doc.getText("t").insert(8, "three");
  await p.flush();
  await p.destroy();

  const again = await reopen(db, "a");
  assert.equal(again.doc.getText("t").toString(), "one two three");
  await db.close();
});

test("a doc whose state is over 8 MiB stores an update whose write failed once", async (t) => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  t.after(() => db.close());
  let fail = false;
  const doc = new Y.Doc();
  const p = new KvPersistence(flaky(db, () => fail), "big", doc, { trimSize: 1_000_000 });
  await p.whenSynced;
  for (let i = 0; i < 9; i++) doc.getText("t").insert(0, String(i).repeat(1 << 20));
  await p.flush();
  fail = true;
  doc.getMap("m").set("edit", "kept");
  fail = false;
  await p.flush();
  await p.destroy();

  const again = await reopen(db, "big", { trimSize: 1_000_000 });
  assert.equal(again.doc.getText("t").length, 9 << 20);
  assert.equal(again.doc.getMap("m").get("edit"), "kept");
});

test("flush rejects while the repair write fails, and resolves once it lands", async () => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  let fail = true;
  const doc = new Y.Doc();
  const p = new KvPersistence(flaky(db, () => fail), "a", doc);
  await p.whenSynced;
  doc.getText("t").insert(0, "lost");
  await assert.rejects(p.flush(), /disk full/);
  await assert.rejects(p.flush(), /disk full/);
  fail = false;
  await p.flush();
  await p.flush();
  await p.destroy();

  const again = await reopen(db, "a");
  assert.equal(again.doc.getText("t").toString(), "lost");
  await db.close();
});

test("every flush running when the repair write fails rejects", async () => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  const doc = new Y.Doc();
  const p = new KvPersistence(flaky(db, () => true), "a", doc);
  await p.whenSynced;
  doc.getText("t").insert(0, "lost");
  const results = await Promise.allSettled([p.flush(), p.flush()]);
  await db.close();
  assert.deepEqual(results.map((r) => r.status), ["rejected", "rejected"]);
});

test("a failed write with no flush waiting is not an unhandled rejection", async () => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", record);
  try {
    const doc = new Y.Doc();
    const p = new KvPersistence(flaky(db, () => true), "a", doc);
    await p.whenSynced;
    doc.getText("t").insert(0, "x");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(unhandled, []);
    await assert.rejects(p.destroy(), /disk full/);
  } finally {
    process.off("unhandledRejection", record);
    await db.close();
  }
});

test("doc.destroy() after a failed write is not an unhandled rejection, and destroy() still rejects", async () => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", record);
  try {
    const doc = new Y.Doc();
    const p = new KvPersistence(flaky(db, () => true), "a", doc);
    await p.whenSynced;
    doc.getText("t").insert(0, "x");
    doc.destroy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(unhandled, []);
    await assert.rejects(p.destroy(), /disk full/);
  } finally {
    process.off("unhandledRejection", record);
    await db.close();
  }
});

test("clearData removes the doc after its final flush failed", async () => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  const seed = await reopen(db, "a");
  seed.doc.getText("t").insert(0, "stored");
  await seed.p.destroy();
  let fail = true;
  const doc = new Y.Doc();
  const p = new KvPersistence(flaky(db, () => fail), "a", doc);
  await p.whenSynced;
  doc.getText("t").insert(0, "x");
  await assert.rejects(p.destroy(), /disk full/);
  fail = false;
  await p.clearData();
  const empty = await reopen(db, "a");
  assert.equal(empty.doc.getText("t").toString(), "");
  await empty.p.destroy();
  await db.close();
});

test("clearData after a failed write removes the update its final flush stores again", async (t) => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  t.after(() => db.close());
  let fail = false;
  const doc = new Y.Doc();
  const p = new KvPersistence(flaky(db, () => fail), "a", doc);
  await p.whenSynced;
  doc.getText("t").insert(0, "stored ");
  fail = true;
  doc.getText("t").insert(7, "lost");
  fail = false;
  await p.clearData();
  await sleep(20);

  const again = await reopen(db, "a");
  assert.equal(await storedUpdates(db, "a"), 0);
  assert.equal(again.doc.getText("t").toString(), "");
});

test("clearData while the doc loads leaves nothing stored, though its stored updates reached the trim size", async (t) => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  t.after(() => db.close());
  const seed = await reopen(db, "doc", { trimSize: 1000 });
  for (let i = 0; i < 12; i++) seed.doc.getText("t").insert(i, "x");
  await seed.p.destroy();

  const doc = new Y.Doc();
  const p = new KvPersistence(db, "doc", doc, { trimSize: 10, trimDelayMs: 0 });
  await p.clearData();
  await p.whenSynced;
  await sleep(20);
  assert.equal(doc.getText("t").toString(), "", "a destroyed persistence applies nothing");

  const again = await reopen(db, "doc", { trimSize: 1000 });
  assert.equal(await storedUpdates(db, "doc"), 0);
  assert.equal(again.doc.getText("t").toString(), "");
});

test("persistences of one doc in two tabs keep every update, even when Math.random draws the same for each", async () => {
  const name = dbName();
  const tabs = [
    await openHarnessDb({ name, forceMemory: true }),
    await openHarnessDb({ name, forceMemory: true }),
  ];
  const random = Math.random;
  Math.random = () => 0.5;
  const open = Array.from({ length: 6 }, (_, i) => {
    const doc = new Y.Doc();
    const p = new KvPersistence(tabs[i % 2]!, "note", doc);
    doc.getMap("m").set(`k${i}`, i);
    return p;
  });
  Math.random = random;
  await Promise.all(open.map((p) => p.destroy()));

  await tabs[0]!.sync();
  const again = await reopen(tabs[0]!, "note");
  assert.deepEqual(again.doc.getMap("m").toJSON(), { k0: 0, k1: 1, k2: 2, k3: 3, k4: 4, k5: 5 });
  await Promise.all(tabs.map((db) => db.close()));
});
