/**
 * A4. `loadRange([])` and `removeRange([])` read the byte range below 0x20
 * instead of the whole db, which two facts make exact:
 *
 * - every key the adapter can store starts below 0x20: the first byte is the
 *   high byte of the first segment's length, and kv refuses a key over 8,192
 *   bytes, so that segment holds at most 8,190 bytes (0x1FFE);
 * - every key the other packages store starts at 0x20 or above: docstore
 *   0x64, yjs 0x79.
 *
 * VERIFIED. The first fact for every first-segment length 0 to 65,535 against
 * the real `encodeKey`, and against a real kv put at the lengths around the
 * limit, alone and with a second segment. The second fact over every key the
 * real packages write into one shared kv: docstore documents and index
 * entries of two collections, yjs updates and a merged state, and automerge
 * chunks of two documents. Then `loadRange([])` returns
 * exactly the automerge chunks, `removeRange([])` removes exactly them, and
 * the other packages read back what they stored.
 */
import "fake-indexeddb/auto";
import { ConstraintError } from "@opfs-lsm/kv";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { kvStorage } from "../../src/index.ts";
import { encodeKey } from "../../src/key.ts";
import { collection, defineSchema, openDocStore } from "../../../docstore/src/index.ts";
import { KvPersistence } from "../../../yjs/src/index.ts";
import * as Y from "../../../yjs/node_modules/yjs/dist/yjs.mjs";

function fail(message: string, detail: unknown = {}): never {
  console.error(`A4 violated: ${message}`, JSON.stringify(detail));
  process.exit(1);
}

const KV_KEY_BYTES = 8 * 1024;
let lengths = 0;
for (let n = 0; n <= 65_535; n++) {
  lengths++;
  const key = encodeKey(["x".repeat(n)]);
  if (key.byteLength === 2 + n && key[0] !== n >> 8) fail("the first byte is not the first segment's length high byte", { n });
  if (key.byteLength <= KV_KEY_BYTES && key[0]! >= 0x20) fail("a key within kv's limit starts at 0x20 or above", { n });
}

const db = await openHarnessDb({ name: `implicitshared${process.pid}`, forceMemory: true, maxWalBytes: 1 << 30 });
const storage = kvStorage(db);
let puts = 0;
for (let n = 8_180; n <= 8_200; n++) {
  for (const key of [["x".repeat(n)], ["x".repeat(n), "y"]]) {
    puts++;
    const bytes = encodeKey(key);
    let stored = true;
    try {
      await storage.save(key, Uint8Array.of(1));
    } catch (err) {
      if (!(err instanceof ConstraintError)) throw err;
      stored = false;
    }
    if (stored !== bytes.byteLength <= KV_KEY_BYTES) fail("kv's key limit is not 8,192 bytes", { n, segments: key.length, stored });
    if (stored && bytes[0]! >= 0x20) fail("kv stored an automerge key starting at 0x20 or above", { n });
  }
}
await storage.removeRange([]);
if ((await db.count()) !== 0) fail("removeRange([]) left a key the limit probe stored");

type Task = { id: string; title: string; done: boolean };
const schema = defineSchema({
  version: 1,
  collections: {
    tasks: collection<Task>().index("byDone", "done").text("search", "done", "title"),
    notes: collection<{ id: string; body: string }>(),
  },
});
const store = await openDocStore({ db, ...schema });
const tasks = store.collection("tasks");
const notes = store.collection("notes");
const taskDocs = Array.from({ length: 30 }, (_, i) => ({ id: `t${i}`, title: `task ${i} ${"é".repeat(i % 3)}`, done: i % 2 === 0 }));
await tasks.putMany(taskDocs);
await notes.putMany([{ id: "\u{1F600}", body: "astral id" }, { id: "\u0000", body: "nul id" }]);

const ydoc = new Y.Doc();
const yjs = new KvPersistence(db, "shared doc", ydoc, 4);
yjs.trimDelayMs = 0;
await yjs.whenSynced;
for (let i = 0; i < 10; i++) ydoc.getArray<number>("a").push([i]);
await yjs.flush();
await new Promise((r) => setTimeout(r, 20));
await yjs.flush();
const ystate = JSON.stringify(ydoc.getArray("a").toJSON());

const chunks = new Map<string, Uint8Array>();
for (const key of [["doc1", "snapshot", "h1"], ["doc1", "incremental", "h2"], ["doc2", "sync-state", "peer"], ["storage-adapter-id"], ["", ""], ["\u{1F600}"]]) {
  const data = Uint8Array.of(key.length, 7);
  await storage.save(key, data);
  chunks.set(JSON.stringify(key), data);
}

let keys = 0;
const firstBytes = new Map<number, number>();
for await (const entry of db.range()) {
  keys++;
  firstBytes.set(entry.key[0]!, (firstBytes.get(entry.key[0]!) ?? 0) + 1);
}
const others = [...firstBytes.keys()].filter((b) => b >= 0x20);
if (others.some((b) => ![0x64, 0x79].includes(b))) fail("a package wrote a key outside its namespace", [...firstBytes]);
if (others.length !== 2) fail("a package wrote no key", [...firstBytes]);

const loaded = await storage.loadRange([]);
const got = new Map(loaded.map((c) => [JSON.stringify(c.key), c.data]));
if (got.size !== chunks.size || [...chunks].some(([k, v]) => got.get(k)?.join() !== v.join())) {
  fail("loadRange([]) differs from the chunks stored", { stored: [...chunks.keys()], got: [...got.keys()] });
}
const before = keys;
await storage.removeRange([]);
const after = await db.count();
if (after !== before - chunks.size) fail("removeRange([]) removed other than the automerge chunks", { before, after, chunks: chunks.size });

if ((await tasks.query({})).docs.length !== taskDocs.length) fail("docstore lost documents");
if ((await tasks.query({ index: "byDone", eq: [true] })).docs.length !== 15) fail("docstore lost index entries");
if ((await tasks.query({ index: "search", eq: [true], match: "task" })).docs.length !== 15) fail("docstore lost text entries");
if ((await notes.getMany(["\u{1F600}", "\u0000"])).some((d) => !d)) fail("docstore lost a note");
await yjs.destroy();
const reread = new Y.Doc();
const yjs2 = new KvPersistence(db, "shared doc", reread);
await yjs2.whenSynced;
if (JSON.stringify(reread.getArray("a").toJSON()) !== ystate) fail("yjs lost updates");
await yjs2.destroy();
await db.close();

console.log(
  `A4 shared db: VERIFIED for every first-segment length 0..65535, ${puts} kv puts at the limit, and ${before} keys of three packages in one db (first bytes ${[...firstBytes.keys()].map((b) => `0x${b.toString(16)}`).join(", ")})`,
);
