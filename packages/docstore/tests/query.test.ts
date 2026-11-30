import type { Db } from "@opfs-lsm/kv";
import { afterEach, describe, expect, it } from "vitest";
import { collection, defineSchema, DocStoreError, openDocStore } from "../src/index.js";
import { freshName, openKv } from "./harness.js";

type Todo = {
  id: string;
  title?: string | null;
  done?: boolean;
  due?: number | null;
  owner?: string | null;
  tags?: string[];
  meta?: { rank?: number };
  note?: string | number | string[];
};

const schema = defineSchema({
  version: 1,
  collections: {
    todos: collection<Todo>().index("open", ["done", "due"]).index("byTag", "tags[]").text("search", "due", "title").unique("byOwner", "owner"),
  },
});

const open: Db[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((kv) => kv.close()));
});

const TODOS: Todo[] = [
  { id: "a", title: "Buy milk", done: false, due: 3, owner: "ann", tags: ["home", "shop"], meta: { rank: 2 } },
  { id: "b", title: "Fix window", done: true, due: 1, owner: "bob", tags: [], meta: { rank: 1 } },
  { id: "c", title: "Call mom", done: false, due: 2, tags: ["home"] },
  { id: "d", title: null, done: false, due: null, owner: null },
  { id: "e" },
];

async function todos(docs: readonly Todo[] = TODOS) {
  const kv = await openKv(freshName());
  open.push(kv);
  const c = (await openDocStore(kv, schema)).collection("todos");
  await c.putMany(docs);
  return c;
}

const ids = (docs: readonly { id: string }[]) => docs.map((d) => d.id);

describe("where", () => {
  it("keeps the documents whose field equals the value, or one of a list", async () => {
    const c = await todos();
    expect(ids(await c.where({ done: false }).docs())).toEqual(["a", "c", "d"]);
    expect(ids(await c.where({ due: [1, 3, 9] }).docs())).toEqual(["a", "b"]);
    expect(await c.where({ due: [] }).docs()).toEqual([]);
    expect(ids(await c.where({ id: ["e", "a", "zz"] }).docs())).toEqual(["a", "e"]);
  });

  it("reads null as null or missing", async () => {
    const c = await todos();
    expect(ids(await c.where({ due: null }).docs())).toEqual(["d", "e"]);
    expect(ids(await c.where({ owner: null }).docs())).toEqual(["c", "d", "e"]);
    expect(ids(await c.where({ due: [null, 2] }).docs())).toEqual(["c", "d", "e"]);
    expect(ids(await c.where({ "meta.rank": null }).docs())).toEqual(["c", "d", "e"]);
  });

  it("keeps the values of the bounds' type between them, and no null", async () => {
    const c = await todos();
    expect(ids(await c.where({ due: { gte: 2 } }).docs())).toEqual(["a", "c"]);
    expect(ids(await c.where({ due: { gt: 1, lt: 3 } }).docs())).toEqual(["c"]);
    expect(ids(await c.where({ due: { lte: 1 } }).docs())).toEqual(["b"]);
    expect(ids(await c.where({ done: { lt: true } }).docs())).toEqual(["a", "c", "d"]);
    expect(ids(await c.where({ id: { gt: "b", lte: "d" } }).docs())).toEqual(["c", "d"]);
    expect(ids(await c.where({ "meta.rank": { gte: 2 } }).docs())).toEqual(["a"]);
  });

  it("keeps a number between fractional bounds only when it lies between them", async () => {
    const c = await todos([{ id: "one", due: 1 }, { id: "mid", due: 1.75 }, { id: "two", due: 2 }]);
    expect(ids(await c.where({ due: { gte: 1.5, lt: 2 } }).docs())).toEqual(["mid"]);
    expect(ids(await c.where({ due: { gt: 1, lte: 1.75 } }).where({ done: null }).docs())).toEqual(["mid"]);
    expect(await c.where({ due: { gte: 1.5, lt: 2 } }).where({ id: ["one", "mid"] }).count()).toBe(1);
  });

  it("matches the words of a string field as a text index does, with or without one", async () => {
    const c = await todos([...TODOS, { id: "f", title: "milkshake", note: "Buy MILK today" }, { id: "g", note: 5 }]);
    expect(ids(await c.where({ title: { match: "MI bu" } }).docs())).toEqual(["a"]);
    expect(ids(await c.where({ title: { match: "milk" } }).docs())).toEqual(["a", "f"]);
    expect(ids(await c.where({ note: { match: "ilk tod" } } as never).docs())).toEqual(["f"]);
    expect(await c.where({ title: { match: " - " } }).count()).toBe(7);
    expect(c.where({ title: { match: "milk" } }).orderBy("due").explain().docs).toMatchObject({ kind: "index", index: "search", exact: true });
  });

  it("matches an array field that holds the value, and an array never lies in a range", async () => {
    const c = await todos([...TODOS, { id: "f", note: ["home", "x"] }, { id: "g", note: "home" }]);
    expect(ids(await c.where({ tags: "home" }).docs())).toEqual(["a", "c"]);
    expect(ids(await c.where({ tags: ["shop", "home"] }).docs())).toEqual(["a", "c"]);
    expect(await c.where({ tags: ["shop", "home"] }).count()).toBe(2);
    expect(ids(await c.where({ tags: null }).docs())).toEqual(["d", "e", "f", "g"]);
    expect(ids(await c.where({ note: "home" } as never).docs())).toEqual(["f", "g"]);
    expect(ids(await c.where({ note: { gte: "a" } } as never).docs())).toEqual(["g"]);
  });

  it("keeps both conditions of a field named in two calls", async () => {
    const c = await todos();
    expect(ids(await c.where({ tags: "home" }).where({ tags: "shop" }).docs())).toEqual(["a"]);
    expect(await c.where({ tags: "home" }).where({ tags: "shop" }).count()).toBe(1);
    expect(await c.where({ due: [1, 2] }).where({ due: [2, 3] }).count()).toBe(1);
    expect(ids(await c.where({ due: { gte: 2 } }).where({ due: { lt: 3 } }).docs())).toEqual(["c"]);
    expect(await c.where({ due: { gt: 2 } }).where({ due: { lt: 2 } }).docs()).toEqual([]);
  });

  it("reads every document for no condition", async () => {
    const c = await todos();
    expect(await c.where({}).count()).toBe(5);
    expect(ids(await c.where({}).docs())).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("returns the stored documents", async () => {
    const c = await todos([{ id: "a", due: -0, title: "t" }]);
    const [doc] = await c.where({ due: 0 }).docs();
    expect(doc).toEqual({ id: "a", due: 0, title: "t" });
    expect(Object.is(doc!.due, 0)).toBe(true);
  });
});

describe("orderBy", () => {
  it("orders by each field in turn, then by id, with null first and each type after the one before", async () => {
    const c = await todos();
    expect(ids(await c.orderBy("due").docs())).toEqual(["d", "e", "b", "c", "a"]);
    expect(ids(await c.orderBy("done").orderBy("due", "desc").docs())).toEqual(["e", "a", "c", "d", "b"]);
    expect(ids(await c.orderBy("title").docs())).toEqual(["d", "e", "a", "c", "b"]);
    const mixed = await todos([{ id: "n", note: 2 }, { id: "s", note: "1" }, { id: "l", note: ["0"] }, { id: "z" }]);
    expect(ids(await mixed.orderBy("note" as never).docs())).toEqual(["z", "n", "s", "l"]);
  });

  it("orders ties by id, descending only when every field is", async () => {
    const c = await todos([{ id: "a", done: true, due: 1 }, { id: "b", done: true, due: 1 }, { id: "c", done: false, due: 1 }]);
    expect(ids(await c.orderBy("due").docs())).toEqual(["a", "b", "c"]);
    expect(ids(await c.orderBy("due", "desc").docs())).toEqual(["c", "b", "a"]);
    expect(ids(await c.orderBy("done", "desc").orderBy("due", "desc").docs())).toEqual(["b", "a", "c"]);
    expect(ids(await c.orderBy("done", "desc").orderBy("due").docs())).toEqual(["a", "b", "c"]);
    expect(ids(await c.orderBy("id", "desc").docs())).toEqual(["c", "b", "a"]);
  });

  it("orders strings by code point", async () => {
    const c = await todos([{ id: "1", title: "\u{1F600}" }, { id: "2", title: "￿" }, { id: "3", title: "a" }]);
    expect(ids(await c.orderBy("title").docs())).toEqual(["3", "2", "1"]);
    expect(ids(await c.where({ title: { gt: "￿" } }).docs())).toEqual(["1"]);
  });

  it("orders a field pinned to one value when its documents hold it in different shapes", async () => {
    const c = await todos([{ id: "1", note: ["x"] }, { id: "2", note: "x" }, { id: "3", note: ["y", "x"] }]);
    const pinned = c.where({ note: "x" } as never).orderBy("note" as never);
    expect(ids(await pinned.docs())).toEqual(["2", "1", "3"]);
    expect(ids(await pinned.limit(1).docs())).toEqual(["2"]);
  });
});

describe("limit, offset, first and count", () => {
  it("returns a window of the ordered result, through an index or after a sort", async () => {
    const c = await todos();
    const byDue = c.where({ done: false }).orderBy("due", "desc");
    expect(byDue.explain().docs).toMatchObject({ kind: "index", index: "open", ordered: true, exact: true });
    expect(ids(await byDue.docs())).toEqual(["a", "c", "d"]);
    expect(ids(await byDue.limit(2).docs())).toEqual(["a", "c"]);
    expect(ids(await byDue.offset(1).limit(5).docs())).toEqual(["c", "d"]);
    expect(await byDue.offset(3).docs()).toEqual([]);
    expect(await byDue.limit(0).docs()).toEqual([]);

    const byTitle = c.where({ done: false }).orderBy("title");
    expect(byTitle.explain().docs).toMatchObject({ ordered: false });
    expect(ids(await byTitle.offset(1).limit(1).docs())).toEqual(["a"]);
  });

  it("gives the first document, or undefined", async () => {
    const c = await todos();
    expect((await c.orderBy("due", "desc").first())?.id).toBe("a");
    expect((await c.orderBy("due", "desc").offset(1).first())?.id).toBe("c");
    expect(await c.where({ due: 99 }).first()).toBeUndefined();
    expect(await c.orderBy("due").limit(0).first()).toBeUndefined();
  });

  it("counts what fits where, whatever the order and the window", async () => {
    const c = await todos();
    const notDone = c.where({ done: false });
    expect(await notDone.count()).toBe(3);
    expect(await notDone.orderBy("title", "desc").offset(2).limit(1).count()).toBe(3);
    expect(await notDone.limit(0).count()).toBe(3);
    expect(await c.where({ title: { match: "m" } }).where({ tags: "home" }).count()).toBe(2);
  });

  it("leaves a query as it was, so a page and its total share a base", async () => {
    const c = await todos();
    const base = c.where({ done: false });
    const page = base.orderBy("due").limit(1);
    const next = page.offset(1);
    const narrowed = base.where({ tags: "shop" });
    expect(ids(await page.docs())).toEqual(["d"]);
    expect(ids(await next.docs())).toEqual(["c"]);
    expect(ids(await narrowed.docs())).toEqual(["a"]);
    expect(ids(await base.docs())).toEqual(["a", "c", "d"]);
    expect(await base.count()).toBe(3);
  });
});

describe("the index a query reads", () => {
  it("is one that holds every document the where accepts", async () => {
    const c = await todos();
    // byOwner lacks the documents with no owner, which `owner: null` accepts.
    expect(c.where({ owner: null }).explain().docs).toEqual({ kind: "scan", ranges: 1, ordered: true, exact: false });
    expect(c.where({ owner: "ann" }).explain().docs).toEqual({ kind: "index", index: "byOwner", ranges: 1, ordered: true, exact: true });
    expect(c.where({ owner: { gte: "b" } }).explain().docs).toMatchObject({ kind: "index", index: "byOwner", exact: true });
    expect(c.orderBy("owner").limit(2).explain().docs).toMatchObject({ kind: "scan" });
    expect(ids(await c.orderBy("owner").limit(4).docs())).toEqual(["c", "d", "e", "a"]);
    // byTag lacks the documents with no tag.
    expect(c.where({ tags: null }).explain().docs).toMatchObject({ kind: "scan" });
    expect(c.where({ tags: "home" }).explain().docs).toEqual({ kind: "index", index: "byTag", ranges: 1, ordered: true, exact: true });
    expect(c.where({ due: null }).explain().docs).toMatchObject({ kind: "index", index: "search", exact: true });
  });

  it("reads the rows for a list too long to pin on the array field of a multi index", async () => {
    const c = await todos();
    const many = Array.from({ length: 65 }, (_, i) => `t${i}`).concat("home");
    expect(c.where({ tags: many }).explain().docs).toMatchObject({ kind: "scan", exact: false });
    expect(ids(await c.where({ tags: many }).docs())).toEqual(["a", "c"]);
    expect(await c.where({ tags: many }).count()).toBe(2);
  });

  it("returns each document once when a range on the array field reads the multi index by element", async () => {
    const c = await todos([{ id: "scalar", tags: "home" as never }, { id: "array", tags: ["home", "hobby"] }]);
    const many = Array.from({ length: 65 }, (_, i) => `t${i}`).concat("home", "hobby");
    const q = c.where({ tags: many }).where({ tags: { gte: "h" } } as never);
    expect(q.explain().docs).toMatchObject({ kind: "index", index: "byTag", exact: false });
    expect(ids(await q.docs())).toEqual(["scalar"]);
    expect(await q.count()).toBe(1);
  });

  it("is none for a where no document can pass, and the rows by id for a where that names ids", async () => {
    const c = await todos();
    expect(c.where({ due: [] }).explain().docs).toEqual({ kind: "none" });
    expect(c.where({ due: { gt: 3, lt: 3 } }).explain().docs).toEqual({ kind: "none" });
    expect(c.where({ due: { gt: 1 } }).where({ due: { lt: "a" } as never }).explain().docs).toEqual({ kind: "none" });
    expect(c.orderBy("due").limit(0).explain().docs).toEqual({ kind: "none" });
    expect(c.where({ id: ["b", "", "a"] }).where({ done: true }).explain().docs).toEqual({ kind: "ids", ids: ["a", "b"] });
    expect(ids(await c.where({ id: ["b", "", "a"] }).where({ done: true }).docs())).toEqual(["b"]);
  });

  it("leaves to the filter a string too long for an index key", async () => {
    const long = "x".repeat(300);
    const c = await todos([{ id: "a", owner: long }, { id: "b", owner: "y" }]);
    expect(c.where({ owner: long }).explain().docs).toMatchObject({ kind: "scan", exact: false });
    expect(ids(await c.where({ owner: long }).docs())).toEqual(["a"]);
    expect(ids(await c.where({ owner: { gte: "a", lt: long } }).docs())).toEqual([]);
    expect(ids(await c.where({ owner: { gt: long } }).docs())).toEqual(["b"]);
  });
});

describe("reads asked together on one handle", () => {
  it("answer the documents before the count, whichever was asked first", async () => {
    const c = await todos();
    const answered: string[] = [];
    await Promise.all([
      c.where({ done: false }).count().then(() => answered.push("count")),
      c.where({ done: false }).limit(2).docs().then(() => answered.push("docs")),
      c.orderBy("due").first().then(() => answered.push("first")),
    ]);
    expect(answered.toSorted()).toEqual(["count", "docs", "first"]);
    expect(answered[2]).toBe("count");

    const told: string[] = [];
    await new Promise<void>((done) => {
      const stopCount = c.where({ done: false }).watchCount(() => {
        told.push("count");
        stopCount();
        stopDocs();
        done();
      });
      const stopDocs = c.where({ done: false }).limit(2).watch(() => told.push("docs"));
    });
    expect(told).toEqual(["docs", "count"]);
  });
});

describe("a query that cannot be built", () => {
  const code = (build: () => unknown) => {
    try {
      build();
    } catch (err) {
      if (err instanceof DocStoreError) return err.code;
      throw err;
    }
    return "no error";
  };

  it("throws query from the call that got the mistake", async () => {
    const c = await todos();
    const mistakes: [string, () => unknown][] = [
      ["a condition with no key", () => c.where({ due: {} })],
      ["an unknown key", () => c.where({ due: { eq: 1 } as never })],
      ["match with a bound", () => c.where({ title: { match: "a", gt: "a" } as never })],
      ["a match that is no string", () => c.where({ title: { match: 5 } as never })],
      ["gt and gte together", () => c.where({ due: { gt: 1, gte: 1 } })],
      ["bounds of two types", () => c.where({ due: { gt: 1, lt: "2" } as never })],
      ["a null bound", () => c.where({ due: { gt: null } as never })],
      ["an undefined value", () => c.where({ due: undefined } as never)],
      ["NaN", () => c.where({ due: Number.NaN })],
      ["Infinity in a list", () => c.where({ due: [1, Number.POSITIVE_INFINITY] })],
      ["a lone surrogate", () => c.where({ title: "\uD800" })],
      ["an object as a value in a list", () => c.where({ due: [{}] as never })],
      ["a where that is no object", () => c.where(null as never)],
      ["a negative limit", () => c.where({}).limit(-1)],
      ["a fractional limit", () => c.where({}).limit(1.5)],
      ["a negative offset", () => c.where({}).offset(-1)],
      ["a direction that is neither", () => c.orderBy("due", "down" as never)],
    ];
    expect(mistakes.map(([what, build]) => [what, code(build)])).toEqual(mistakes.map(([what]) => [what, "query"]));
  });

  it("takes -0 as 0 and an undefined bound as no bound", async () => {
    const c = await todos([{ id: "a", due: 0 }, { id: "b", due: 5 }]);
    expect(ids(await c.where({ due: -0 }).docs())).toEqual(["a"]);
    expect(ids(await c.where({ due: { gte: 1, lt: undefined } as never }).docs())).toEqual(["b"]);
  });
});

describe("a query on an index this handle cannot read", () => {
  it("rejects with the error a read of that index gives", async () => {
    const kv = await openKv(freshName());
    open.push(kv);
    const v1 = defineSchema({ version: 1, collections: { todos: collection<Todo>() } });
    await (await openDocStore(kv, v1)).collection("todos").putMany([{ id: "a", owner: "x" }, { id: "b", owner: "x" }]);
    const v2 = defineSchema({ version: 2, collections: { todos: collection<Todo>().unique("byOwner", "owner") } });
    const c = (await openDocStore(kv, v2)).collection("todos");
    await expect(c.where({ owner: "x" }).docs()).rejects.toMatchObject({ code: "index-failed" });
    expect(ids(await c.where({ owner: null }).docs())).toEqual([]);
  });
});
