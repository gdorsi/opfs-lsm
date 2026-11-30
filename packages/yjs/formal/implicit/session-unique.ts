/**
 * Y1. Every stored update has a key no other update has. A key is
 * `<doc prefix><session u64><seq u32>`; seq counts per persistence, and each
 * persistence claims its session from a counter kv updates atomically, so
 * two persistences of one db never share one, whatever Math.random draws.
 *
 * Math.random is fixed for the two constructions, the draw that collided
 * when the session was random: the later session's first `put` replaced an
 * update the earlier one stored, a later load missed it, and Yjs held every
 * update built on it as pending. Exits 1 if the fresh load misses an update.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/session-unique.ts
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
console.log("Y1 holds: two persistences that draw the same random number keep every update");
