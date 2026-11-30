import { afterEach, expect, it } from "vitest";
import type { ChangeEvent, Db } from "../src/index.js";
import { createLocalIngestClient, EngineHost, ingest, MemoryFs, openHarnessDb, type IngestClient } from "../src/testing.js";

// A manifest mark with `through` 0 fails to decode, so one that reached a flush would make every later open throw.
const enc = new TextEncoder();
const dec = new TextDecoder();
const opened: Db[] = [];
afterEach(async () => {
  for (const d of opened.splice(0)) await d.close();
});

let n = 0;
function backing() {
  const fs = new MemoryFs();
  const host = new EngineHost(() => fs);
  return { fs, host, ingest: createLocalIngestClient(host) as IngestClient, name: `db-${process.pid}-${n++}` };
}
async function open(b: ReturnType<typeof backing>, writerId: string): Promise<Db> {
  const d = await openHarnessDb({ name: b.name, fs: b.fs, ingest: b.ingest, maxWalBytes: 1e12, writerId });
  opened.push(d);
  return d;
}
const all = async (d: Db) => {
  const out: string[] = [];
  for await (const e of d.range()) out.push(`${dec.decode(e.key)}=${dec.decode(e.value)}`);
  return out;
};

it("a range delete with `through: 0` removes nothing, reports through 0, and survives flush, compaction and a fresh open", async () => {
  const b = backing();
  const d = await open(b, "w1");
  await d.put(enc.encode("a"), enc.encode("1"));
  await d.put(enc.encode("b"), enc.encode("2"));
  const events: ChangeEvent[] = [];
  d.changes((e) => events.push(e));
  const seq = await d.batch((tx) => tx.deleteRange({}, { through: 0 }));
  expect(events).toEqual([{ kind: "append", seq, ops: [{ type: "deleteRange", start: new Uint8Array(0), through: 0 }] }]);
  expect(await all(d)).toEqual(["a=1", "b=2"]);

  await ingest(d);
  await b.host.ingest(b.name, true);
  expect(await all(d)).toEqual(["a=1", "b=2"]);
  const fresh = await open(b, "w2");
  expect(await all(fresh)).toEqual(["a=1", "b=2"]);
});

it("a default range delete in a database's first record resolves to through 0, and a fresh handle opens after it is flushed", async () => {
  const b = backing();
  const d = await open(b, "w1");
  const first = await d.batch((tx) => {
    tx.deleteRange({ start: enc.encode("a") });
    tx.put(enc.encode("a"), enc.encode("kept"));
  });
  expect(first).toBe(1);
  await d.put(enc.encode("b"), enc.encode("2"));
  await ingest(d);
  await b.host.ingest(b.name, true);
  const fresh = await open(b, "w2");
  expect(await all(fresh)).toEqual(["a=kept", "b=2"]);
});
