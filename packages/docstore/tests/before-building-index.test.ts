import type { Db } from "@opfs-lsm/kv";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Change } from "../src/changes.js";
import { collection, defineSchema, openDocStore } from "../src/index.js";
import { codeOf, freshName, gate, openKv } from "./harness.js";

const open: Db[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((kv) => kv.close()));
});

async function kvOf(name: string): Promise<Db> {
  const kv = await openKv(name);
  open.push(kv);
  return kv;
}

type Doc = { id: string; a?: number };

describe("before on a building index", () => {
  it("gives the entries before the change while a query on the index throws schema", async () => {
    const name = freshName();
    const kv = await kvOf(name);
    const byA = collection<Doc>().index("byA", "a");
    const v1 = defineSchema({ version: 1, collections: { docs: collection<Doc>() } });
    const v2 = defineSchema({ version: 2, collections: { docs: byA } });
    const v3 = defineSchema({ version: 3, collections: { docs: byA } });
    // 600 rows, so the backfill takes two steps; one value an index cannot hold fails byA in v2.
    await (await openDocStore({ db: kv, ...v1 }))
      .collection("docs")
      .putMany(Array.from({ length: 600 }, (_, i) => ({ id: `d${String(i).padStart(3, "0")}`, a: i === 0 ? ({ not: "scalar" } as never) : i })));
    const old = (await openDocStore({ db: kv, ...v2 })).collection("docs");
    expect(await codeOf(old.queryIds({ index: "byA" }))).toBe("index-failed");
    await old.put({ id: "d000", a: 0 });

    // v3 declares byA again with the same spec: it rebuilds, and the old handle declares it as stored.
    const held = gate(await kvOf(name), "range", 1);
    const opening = openDocStore({ db: held.db, ...v3 });
    await held.arrived(2);
    await kv.sync();
    expect(await codeOf(old.queryIds({ index: "byA" }))).toBe("schema");

    const seen: unknown[] = [];
    const stop = old.changes((e) => {
      if (e.kind !== "append") return;
      for (const ch of e.changes) {
        try {
          seen.push([ch.id, (ch as Change<Doc>).before("byA")]);
        } catch (err) {
          seen.push([ch.id, (err as { code?: string }).code]);
        }
      }
    });
    await old.put({ id: "new", a: 1000 });
    await old.modify("new", (d) => ({ ...d, a: 1001 }));
    await old.delete("new");
    await vi.waitFor(() => expect(seen).toHaveLength(3), { timeout: 2_000, interval: 5 });
    expect(seen).toEqual([
      ["new", []],
      ["new", [{ id: "new", values: [1000] }]],
      ["new", [{ id: "new", values: [1001] }]],
    ]);
    stop();

    held.release();
    await opening;
    await kv.sync();
    expect((await old.queryIds({ index: "byA", gte: 598 })).ids).toEqual(["d598", "d599"]);
  });
});
