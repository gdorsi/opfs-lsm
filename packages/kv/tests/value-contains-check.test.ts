import { afterEach, expect, it } from "vitest";
import { ConstraintError, type Db, type Range } from "../src/index.js";
import { createLocalIngestClient, MeteredHost, ingest, MemoryFs, openHarnessDb } from "../src/testing.js";

const enc = new TextEncoder();
let db: Db | undefined;
afterEach(async () => {
  await db?.close();
  db = undefined;
});

it("rejects a valueContains that is not an array of byte arrays with ConstraintError, before and after a flush", async () => {
  const fs = new MemoryFs();
  db = await openHarnessDb({ name: `db-${process.pid}`, fs, ingest: createLocalIngestClient(new MeteredHost(() => fs, { maxWalBytes: 1e12 })) });
  await db.put(enc.encode("a"), enc.encode("Ada"));
  await db.put(enc.encode("b"), enc.encode("Grace"));
  const bad: Range[] = [
    { valueContains: enc.encode("Grace") as unknown as Uint8Array[] }, // one pattern, not wrapped in an array
    { valueContains: ["Grace"] as unknown as Uint8Array[] }, // a string pattern
  ];
  const outcome = async () =>
    Promise.all(bad.map((range) => db!.count(range).then((n) => `count ${n}`, (err: unknown) => (err instanceof ConstraintError ? "ConstraintError" : String(err)))));

  const before = await outcome();
  await ingest(db);
  const after = await outcome();
  expect({ before, after }).toEqual({
    before: ["ConstraintError", "ConstraintError"],
    after: ["ConstraintError", "ConstraintError"],
  });
});
