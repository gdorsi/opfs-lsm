/**
 * Y1 counterexample. Every stored update has a key no other update has. A
 * key is `<doc prefix><session u32><seq u32>`; the session is a random u32
 * per KvPersistence and seq starts at 0 in each one. Two persistences of one
 * doc that draw the same session write the same keys, so the later one's
 * first `put` replaces an update the earlier one stored. A later load misses
 * that update, and Yjs holds every update that builds on it as pending, so
 * their content does not show either.
 *
 * Math.random is fixed for the two constructions only, to force the draw
 * that happens with probability 2^-32 per pair of persistences whose keys are
 * stored at once: up to about n^2 / 2^33 for n of them, and n grows until a
 * merge replaces them (500 stored updates by default). Exits 1 while a draw
 * can collide.
 */
import "fake-indexeddb/auto";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import * as Y from "yjs";
import { KvPersistence } from "../../src/index.ts";

const name = `yjcollide${process.pid}`;
const db = await openHarnessDb({ name, forceMemory: true });

function attach(doc: Y.Doc, draw?: number): KvPersistence {
  const random = Math.random;
  if (draw !== undefined) Math.random = () => draw;
  try {
    return new KvPersistence(db, "note", doc);
  } finally {
    Math.random = random;
  }
}

const first = new Y.Doc();
const p1 = attach(first, 0.5);
await p1.whenSynced;
first.getText("t").insert(0, "hello");
await p1.destroy();

// A later session of the same doc, in this tab or another, draws the same session.
const second = new Y.Doc();
const p2 = attach(second, 0.5);
await p2.whenSynced;
const loaded = second.getText("t").toString();
second.getText("t").insert(5, " world");
await p2.destroy();

const fresh = new Y.Doc();
const p3 = attach(fresh);
await p3.whenSynced;
const reloaded = fresh.getText("t").toString();
const pending = fresh.store.pendingStructs !== null;
await p3.destroy();
await db.close();

console.log(`second session loaded ${JSON.stringify(loaded)} and showed ${JSON.stringify(second.getText("t").toString())}`);
console.log(`a fresh load shows ${JSON.stringify(reloaded)}, pending updates: ${pending}`);
if (reloaded !== "hello world") {
  console.error('Y1 COUNTEREXAMPLE: two persistences that drew one session overwrote a stored update; expected "hello world"');
  process.exit(1);
}
console.log("Y1 holds on this run");
