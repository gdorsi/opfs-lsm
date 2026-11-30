import type { Db } from "@opfs-lsm/kv";
import { afterEach, describe, expect, it } from "vitest";
import { collection, defineSchema, openDocStore } from "../src/index.js";
import { freshName, openKv } from "./harness.js";

const open: Db[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((kv) => kv.close()));
});

type Doc = { id: string; a?: string };

describe("a rows bound whose key is exactly kv's 8 KiB limit", () => {
  it("reads like any other bound, as an index bound at the limit does", async () => {
    const kv = await openKv(freshName());
    open.push(kv);
    const c = (await openDocStore(kv, defineSchema({ version: 1, collections: { docs: collection<Doc>().index("byA", "a") } }))).collection("docs");
    await c.putMany([
      { id: "a", a: "a" },
      { id: "y", a: "y" },
    ]);
    // A row key is 4 prefix bytes then the id's UTF-8, so this bound makes a key of exactly 8,192 bytes.
    const atLimit = "x".repeat(8 * 1024 - 4);
    // The index side at the same limit: a sorted key is 4 prefix bytes, a tag, the string and a terminator.
    const indexAtLimit = "x".repeat(8 * 1024 - 6);
    expect((await c.queryIds({ index: "byA", gt: indexAtLimit })).ids).toEqual(["y"]);
    expect((await c.queryIds({ index: "byA", lte: indexAtLimit })).ids).toEqual(["a"]);
    // A prefix has no terminator, so one more character reaches the limit.
    expect((await c.queryIds({ index: "byA", startsWith: `${indexAtLimit}x` })).ids).toEqual([]);

    expect((await c.queryIds({ gt: atLimit })).ids).toEqual(["y"]);
    expect((await c.queryIds({ lte: atLimit })).ids).toEqual(["a"]);
    expect((await c.queryIds({ eq: [atLimit] })).ids).toEqual([]);
    expect((await c.queryIds({ startsWith: atLimit })).ids).toEqual([]);
    expect(await c.count({ gt: atLimit })).toBe(1);
  });
});
