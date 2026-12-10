import type { Db } from "@opfs-lsm/kv";
import { afterEach, describe, expect, it } from "vitest";
import { collection, defineSchema, openDocStore } from "../src/index.js";
import { whenIdle } from "../src/internal.js";
import { codeOf, freshName, gate, openKv, until } from "./harness.js";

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

describe("a watch on an index that a newer schema builds again", () => {
  it("counts the writes made while the index builds", async () => {
    const name = freshName();
    const kv = await kvOf(name);
    const byA = collection<Doc>().index("byA", "a");
    const v1 = defineSchema({ version: 1, collections: { docs: byA } });
    const v2 = defineSchema({ version: 2, collections: { docs: collection<Doc>() } });
    const v3 = defineSchema({ version: 3, collections: { docs: byA } });
    const old = (await openDocStore({ db: kv, ...v1 })).collection("docs");
    // 600 rows, so the backfill takes two steps.
    await old.putMany(Array.from({ length: 600 }, (_, i) => ({ id: `d${String(i).padStart(3, "0")}`, a: i })));
    const counts: number[] = [];
    const errors: unknown[] = [];
    const stop = old.where({ a: 5 }).watchCount((n) => counts.push(n), (err) => errors.push(err));
    await until(() => counts.length === 1);

    // v2 drops byA and v3 declares it again: it builds, and the old handle declares it as stored.
    await whenIdle(await openDocStore({ db: await kvOf(name), ...v2 }));
    const held = gate(await kvOf(name), "range", 1);
    const opening = openDocStore({ db: held.db, ...v3 });
    await held.arrived(2);
    await kv.sync();
    expect(await codeOf(old.queryIds({ index: "byA" }))).toBe("schema");

    await old.put({ id: "new", a: 5 });
    await until(() => counts.length === 2);
    await old.modify("d005", (d) => ({ ...d, a: 6 }));
    await until(() => counts.length === 3);
    await old.delete("new");
    await until(() => counts.length === 4);
    expect(counts).toEqual([1, 2, 1, 0]);
    expect(errors).toEqual([]);
    stop();

    held.release();
    await opening;
    await kv.sync();
    expect(await old.where({ a: 5 }).count()).toBe(0);
    expect((await old.queryIds({ index: "byA", gte: 598 })).ids).toEqual(["d598", "d599"]);
  });
});
