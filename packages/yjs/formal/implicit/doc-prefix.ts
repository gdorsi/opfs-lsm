/**
 * Y1. Each document's keys are `y` + u16 name length + UTF-8 name + 12 bytes,
 * and `load`, the merge's range delete and `clearData` read or delete
 * `prefixBound` of the first part. That reaches exactly one document's keys
 * only if no document's prefix is a byte prefix of another document's key.
 * The length field makes the prefixes a prefix code: "a" never reaches
 * "a/b", and a name never reaches one that continues it.
 *
 * VERIFIED over every ordered pair of 14 names chosen at the frame's edges
 * (empty, NUL, one name the prefix of another, a 255 and a 256 byte name whose
 * length takes the high byte, 2, 3 and 4 byte characters): each document
 * stores updates and a merged state in one shared kv, the keys are read back
 * from kv, and for each name `clearData` removes exactly its keys while every
 * other document reloads what it stored.
 */
import "fake-indexeddb/auto";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import * as Y from "yjs";
import { KvPersistence } from "../../src/index.ts";

const NAMES = ["", "a", "ab", "b", "a\u0000", "\u0000", "\u0000a", "é", "\u{1F600}", "￿", "x".repeat(255), "x".repeat(256), "x".repeat(255) + "y", "a/b"];

function fail(message: string, detail: unknown = {}): never {
  console.error(`Y1 violated: ${message}`, JSON.stringify(detail));
  process.exit(1);
}

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const startsWith = (k: Uint8Array, p: Uint8Array) => p.length <= k.length && p.every((x, i) => k[i] === x);

const db = await openHarnessDb({ name: `implicityprefix${process.pid}`, forceMemory: true, maxWalBytes: 1 << 30 });

async function keysNow(): Promise<Set<string>> {
  const out = new Set<string>();
  for await (const entry of db.range()) out.add(hex(entry.key));
  return out;
}

const keysOf = new Map<string, Uint8Array[]>();
const content = new Map<string, string>();
for (const [i, name] of NAMES.entries()) {
  const before = await keysNow();
  const doc = new Y.Doc();
  const p = new KvPersistence(db, name, doc, { trimSize: 3, trimDelayMs: 0 });
  await p.whenSynced;
  for (let j = 0; j <= i % 4 + 2; j++) doc.getArray<string>("a").push([`${i}:${j}`]);
  await p.flush();
  await new Promise((r) => setTimeout(r, 5));
  await p.destroy();
  content.set(name, JSON.stringify(doc.getArray("a").toJSON()));
  const mine: Uint8Array[] = [];
  for await (const entry of db.range()) if (entry.key.length > 1 && !before.has(hex(entry.key))) mine.push(entry.key.slice());
  if (mine.length === 0) fail("a document stored no key", { name });
  keysOf.set(name, mine);
}

let pairs = 0;
for (const a of NAMES) {
  const prefix = keysOf.get(a)![0]!.subarray(0, keysOf.get(a)![0]!.length - 12);
  for (const k of keysOf.get(a)!) if (!startsWith(k, prefix) || k.length !== prefix.length + 12) fail("a document's keys do not share one prefix", { a });
  for (const b of NAMES) {
    if (a === b) continue;
    pairs++;
    for (const k of keysOf.get(b)!) if (startsWith(k, prefix)) fail("one document's prefix reaches another's key", { a, b, key: hex(k) });
  }
}

async function reload(name: string): Promise<string> {
  const doc = new Y.Doc();
  const p = new KvPersistence(db, name, doc);
  await p.whenSynced;
  await p.destroy();
  return JSON.stringify(doc.getArray("a").toJSON());
}

let cleared = 0;
for (const name of NAMES) {
  const before = await keysNow();
  const p = new KvPersistence(db, name, new Y.Doc());
  await p.whenSynced;
  await p.clearData();
  const after = await keysNow();
  const gone = [...before].filter((k) => !after.has(k));
  const expected = new Set(keysOf.get(name)!.map(hex));
  if (gone.length !== expected.size || gone.some((k) => !expected.has(k))) fail("clearData removed other than its own keys", { name, gone, expected: [...expected] });
  if ((await reload(name)) !== "[]") fail("a cleared document reloads content", { name });
  cleared++;
  for (const other of NAMES) {
    if (keysOf.has(other) && other !== name && (await reload(other)) !== content.get(other)) fail("clearData of one document changed another", { name, other });
  }
  keysOf.delete(name);
}
await db.close();
console.log(`Y1 doc prefix: VERIFIED over ${NAMES.length} names, ${pairs} ordered pairs of prefix and key, ${cleared} clearData calls`);
