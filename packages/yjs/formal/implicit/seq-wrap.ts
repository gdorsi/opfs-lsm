/**
 * Y2, the sibling of Y1 (session-unique.ts) within one session. The key's
 * seq is a u32, so a persistence that used all 2^32 of a session's seqs
 * claims a new session: the next update cannot replace the session's first.
 * Every write takes a seq, each update and each merge.
 *
 * No public call reaches it in practice: it takes 4,294,967,296 writes of one
 * persistence instance. The script sets the private counter to 2^32 to stand
 * in for them. Exits 1 if the reloaded doc misses "a", the first update, and
 * so holds "b" only as pending.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/seq-wrap.ts
 */
import "fake-indexeddb/auto";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import * as Y from "yjs";
import { KvPersistence } from "../../src/index.ts";

const db = await openHarnessDb({ name: `cexyseq${process.pid}`, forceMemory: true });
const doc = new Y.Doc();
const p = new KvPersistence(db, "d", doc);
await p.whenSynced;
doc.getText("t").insert(0, "a");
await p.flush();
(p as unknown as { seq: number }).seq = 2 ** 32;
doc.getText("t").insert(1, "b");
await p.destroy();

const again = new Y.Doc();
const q = new KvPersistence(db, "d", again);
await q.whenSynced;
await q.destroy();
const text = again.getText("t").toString();
await db.close();
if (text !== "ab") {
  console.log(`Y2 COUNTEREXAMPLE: after 2^32 writes the next update replaced the first, and the reload reads ${JSON.stringify(text)}, not "ab"`);
  process.exit(1);
}
console.log("Y2 holds: after 2^32 writes the reload reads \"ab\"");
