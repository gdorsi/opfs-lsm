/**
 * The key's seq is a u32 that `nextKey` writes with `setUint32(this.seq++)`,
 * so after 2^32 writes of one persistence it wraps to 0 and the next update
 * replaces the session's first one: the sibling of cex-session-collision.ts
 * within one session. Every write takes a seq, each update and each merge.
 *
 * No public call reaches it in practice: it takes 4,294,967,296 writes of one
 * persistence instance. The script sets the private counter to 2^32 to stand
 * in for them, then shows the loss: the reloaded doc holds "b" only as
 * pending, since "a", which it builds on, was overwritten. Exits 1 while the
 * seq wraps, 0 once fixed.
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
  console.log(`COUNTEREXAMPLE: after 2^32 writes the next update replaced the first, and the reload reads ${JSON.stringify(text)}, not "ab"`);
  process.exit(1);
}
console.log("fixed: the reload reads \"ab\"");
