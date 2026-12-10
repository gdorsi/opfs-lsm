import type { Db, Entry } from "@opfs-lsm/kv";
import { describe, expect, it } from "vitest";
import { collection, defineSchema, openDocStore } from "../src/index.js";
import { whenIdle } from "../src/internal.js";
import type { Schema } from "../src/schema.js";
import { docstoreKeys, freshName, gate, keysUnder, openKv, storedCatalog, storedPrefix } from "./harness.js";

type Row = { id: string; a: number; b?: string; tags: string[]; u?: number; t: string };

const ROWS = 1_600;
const rows: Row[] = Array.from({ length: ROWS }, (_, i) => ({
  id: `r${String(i).padStart(4, "0")}`,
  a: i % 7,
  ...(i % 3 ? { b: `b${i % 13}` } : {}),
  tags: [`t${i % 5}`, `t${i % 11}`],
  ...(i % 4 ? { u: i } : {}),
  t: `w${i % 17} x${i % 19}`,
}));

const byA = collection<Row>().index("byA", "a");
const v1 = defineSchema({ version: 1, collections: { rows: byA } });
const v2 = {
  sorted: defineSchema({ version: 2, collections: { rows: byA.index("added", ["b", "a"]) } }),
  multi: defineSchema({ version: 2, collections: { rows: byA.index("added", "tags[]") } }),
  unique: defineSchema({ version: 2, collections: { rows: byA.unique("added", "u") } }),
  text: defineSchema({ version: 2, collections: { rows: byA.text("added", "a", "t") } }),
};

/** 500 rows per chunk, then the empty scan that marks the index ready. */
const BACKFILL_SCANS = Math.ceil(ROWS / 500) + 1;
/** 1,000 keys per batch over the rows and their byA entries. */
const steps = (n: number) => Array.from({ length: n }, (_, k) => k);

async function loaded(): Promise<string> {
  const name = freshName();
  const kv = await openKv(name);
  const c = (await openDocStore({ db: kv, ...v1 })).collection("rows");
  for (let i = 0; i < ROWS; i += 400) await c.putMany(rows.slice(i, i + 400));
  await kv.close();
  return name;
}

/** Run `start` on a handle whose `method` holds every call after the first `k`, close that handle once one is held, and reopen. */
async function stopAt(name: string, method: "range" | "catalog-or-batch", k: number, start: (db: Db) => Promise<unknown>): Promise<Db> {
  const kv = await openKv(name);
  const held = gate(kv, method, k);
  const running = start(held.db).catch(() => undefined);
  await held.arrived(k + 1);
  await kv.close();
  held.release();
  await running;
  return openKv(name);
}

/** The keys an uninterrupted run leaves once idle. */
async function finished<S extends Schema>(schema: S, before: (kv: Db) => Promise<void> = async () => {}): Promise<Entry[]> {
  const kv = await openKv(await loaded());
  try {
    await before(kv);
    await whenIdle(await openDocStore({ db: kv, ...schema }));
    return await docstoreKeys(kv);
  } finally {
    await kv.close();
  }
}

describe("a backfill stopped between chunks", () => {
  describe.each(Object.keys(v2) as (keyof typeof v2)[])("of a %s index", (kind) => {
    const schema = v2[kind];
    let reference: Promise<Entry[]> | undefined;

    it.each(steps(BACKFILL_SCANS))("after %i scans leaves it building, and the next open ends where an uninterrupted one does", async (k) => {
      reference ??= finished(schema);
      const kv = await stopAt(await loaded(), "range", k, (db) => openDocStore({ db, ...schema }));
      try {
        expect((await storedCatalog(kv)).collections["rows"]!.indexes["added"]!.state).toEqual({ kind: "building" });
        await openDocStore({ db: kv, ...schema });
        expect((await storedCatalog(kv)).collections["rows"]!.indexes["added"]!.state).toEqual({ kind: "ready" });
        expect(await docstoreKeys(kv)).toEqual(await reference);
      } finally {
        await kv.close();
      }
    });
  });
});

describe("a backfill stopped, then resumed by a handle on the version before", () => {
  it("fails over a duplicate, and deletes the entries it wrote in the write that marks it failed", async () => {
    const name = await loaded();
    const writer = await openKv(name);
    await (await openDocStore({ db: writer, ...v1 })).collection("rows").put({ ...rows[1]!, id: "dup" });
    await writer.close();
    const kv = await stopAt(name, "range", 0, (db) => openDocStore({ db, ...v2.unique }));
    try {
      const prefix = await storedPrefix(kv, "rows", "added");
      expect((await storedCatalog(kv)).collections["rows"]!.indexes["added"]!.state).toEqual({ kind: "building" });
      await whenIdle(await openDocStore({ db: kv, ...v1 }));
      const catalog = await storedCatalog(kv);
      expect(catalog.collections["rows"]!.indexes["added"]!.state).toEqual({ kind: "failed", reason: "unique", ids: [rows[1]!.id, "dup"] });
      expect(await keysUnder(kv, prefix)).toBe(0);
    } finally {
      await kv.close();
    }
  });
});
