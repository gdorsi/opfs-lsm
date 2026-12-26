import { ClosedError, CorruptDatabaseError, type ChangeEvent, type ChangeOp, type Db } from "@opfs-lsm/kv";
import { destroyHarnessDb } from "@opfs-lsm/kv/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collection, defineSchema, openDocStore, type Query } from "../src/index.js";
import { freshName, holdViews, openKv, until, wrap } from "./harness.js";

type Issue = { id: string; title: string; status: number; modified: number; tags?: string[]; owner?: string };

const schema = defineSchema({
  version: 1,
  collections: {
    issues: collection<Issue>()
      .text("byModified", "modified", "title")
      .index("byStatus", ["status", "modified"])
      .index("byTag", "tags[]")
      .index("byOwner", "owner", { include: ["title"] }),
  },
});

const open: Db[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  // A test may have closed or destroyed its kv already.
  await Promise.all(open.splice(0).map((kv) => kv.close().catch(() => {})));
});

async function openIssues(name = freshName()) {
  const kv = await openKv(name);
  open.push(kv);
  const views = holdViews(kv);
  return { kv, views, issues: (await openDocStore({ db: views.db, ...schema })).collection("issues") };
}

const issue = (n: number, over: Partial<Issue> = {}): Issue => ({ id: `i${n}`, title: `Issue ${n}`, status: 1, modified: n, ...over });
const ids = (docs: readonly { id: string }[] | undefined) => docs?.map((d) => d.id);
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

/** What a watch was called with. */
function watching<V>(start: (next: (value: V) => void, error: (err: unknown) => void) => () => void) {
  const values: V[] = [];
  const errors: unknown[] = [];
  const stop = start(
    (value) => values.push(value),
    (err) => errors.push(err),
  );
  return { values, errors, stop };
}
const watch = (q: Query<Issue>) => watching<Issue[]>((next, error) => q.watch(next, error));
const watchCount = (q: Query<Issue>) => watching<number>((next, error) => q.watchCount(next, error));

describe("watch", () => {
  it("gets the result after the first read, never synchronously, then each result that differs", async () => {
    const { issues } = await openIssues();
    await issues.putMany([issue(1), issue(2), issue(3, { status: 2 })]);
    const seen = watch(issues.where({ status: 1 }).orderBy("modified", "desc").limit(2));
    expect(seen.values).toEqual([]);
    await until(() => seen.values.length === 1);
    expect(ids(seen.values[0])).toEqual(["i2", "i1"]);

    await issues.put(issue(4));
    await until(() => seen.values.length === 2);
    expect(ids(seen.values[1])).toEqual(["i4", "i2"]);

    await issues.modify("i4", (doc) => ({ ...doc, status: 2 }));
    await until(() => seen.values.length === 3);
    expect(ids(seen.values[2])).toEqual(["i2", "i1"]);

    await issues.delete("i2");
    await until(() => seen.values.length === 4);
    expect(ids(seen.values[3])).toEqual(["i1"]);
    expect(seen.errors).toEqual([]);
  });

  it("is not called, and does not read, for a change that cannot alter the result", async () => {
    const { issues, views } = await openIssues();
    await issues.putMany([issue(1), issue(2), issue(3), issue(7, { status: 2 })]);
    const seen = watch(issues.where({ status: 1 }).orderBy("modified", "desc").limit(2));
    await until(() => seen.values.length === 1);
    expect(ids(seen.values[0])).toEqual(["i3", "i2"]);
    const reads = views.views();

    await issues.modify("i7", (doc) => ({ ...doc, title: "Not in the list" }));
    await issues.delete("i7");
    await issues.modify("i1", (doc) => ({ ...doc, status: 2 }));
    await issues.put(issue(8, { status: 3 }));
    await tick();
    expect(views.views()).toBe(reads);
    expect(seen.values).toHaveLength(1);
  });

  it("reads again, and is not called, for a change that leaves the result equal", async () => {
    const { issues, views } = await openIssues();
    await issues.putMany([issue(1), issue(2), issue(3)]);
    const seen = watch(issues.where({ status: 1 }).orderBy("modified", "desc").limit(2));
    await until(() => seen.values.length === 1);
    const reads = views.views();

    await issues.put(issue(0));
    await until(() => views.views() > reads);
    await tick();
    expect(seen.values).toHaveLength(1);
    await issues.put(issue(9));
    await until(() => seen.values.length === 2);
    expect(seen.values.map(ids)).toEqual([["i3", "i2"], ["i9", "i3"]]);
  });

  it("hands out the same object for a document that did not change", async () => {
    const { issues } = await openIssues();
    await issues.putMany([issue(1), issue(2), issue(3)]);
    const seen = watch(issues.orderBy("modified"));
    await until(() => seen.values.length === 1);

    await issues.modify("i2", (doc) => ({ ...doc, title: "Changed" }));
    await until(() => seen.values.length === 2);
    const [first, second] = seen.values as [Issue[], Issue[]];
    expect(second[0]).toBe(first[0]);
    expect(second[1]).not.toBe(first[1]);
    expect(second[1]).toEqual(issue(2, { title: "Changed" }));
    expect(second[2]).toBe(first[2]);
    expect(second).not.toBe(first);
  });

  it("stops at once when stopped, a read in flight included", async () => {
    const { issues, views } = await openIssues();
    await issues.put(issue(1));
    const all = issues.where({});
    views.hold();
    const early = watch(all);
    await until(() => views.views() > 0);
    early.stop();
    views.release();
    const late = watch(all);
    await until(() => late.values.length === 1);
    late.stop();
    late.stop();
    await issues.put(issue(2));
    expect(await all.count()).toBe(2);
    await tick();
    expect(early.values).toEqual([]);
    expect(late.values).toHaveLength(1);
  });

  it("lets a callback that throws keep its watch, and the others theirs", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { issues } = await openIssues();
    const all = issues.where({});
    let calls = 0;
    all.watchCount(() => {
      calls++;
      throw new Error("from a callback");
    });
    const seen = watchCount(all);
    await until(() => seen.values.length === 1);
    await issues.put(issue(1));
    await until(() => seen.values.length === 2);
    expect(seen.values).toEqual([0, 1]);
    expect(calls).toBe(2);
    expect(logged).toHaveBeenCalledTimes(2);
  });

  it("reads once for a burst of writes, and once more for the writes that land during a read", async () => {
    const { issues, views } = await openIssues();
    await issues.put(issue(1));
    const page = watch(issues.orderBy("modified", "desc").limit(3));
    await until(() => page.values.length === 1);
    // The first read, and the one read of the change feed that tells it where the collection is.
    expect(views.views()).toBe(2);

    await issues.putMany([issue(2), issue(3)]);
    await until(() => page.values.length === 2);
    expect(views.views()).toBe(3);

    views.hold();
    for (const n of [4, 5, 6, 7]) await issues.put(issue(n));
    views.release();
    await until(() => ids(page.values.at(-1))?.join() === "i7,i6,i5");
    expect(views.views()).toBe(5);
  });

  it("shares one change feed between the watchers of a collection handle", async () => {
    const { issues, views } = await openIssues();
    const seen = [watch(issues.where({})), watch(issues.where({ status: 1 })), watchCount(issues.where({ status: 2 }).where({ title: { match: "x" } }))];
    await until(() => seen.every((s) => s.values.length === 1));
    expect(views.views()).toBe(4);
    for (const s of seen) s.stop();
    const again = watch(issues.where({}));
    await until(() => again.values.length === 1);
    expect(views.views()).toBe(6);
  });

  it("reads again after the collection is cleared", async () => {
    const { issues } = await openIssues();
    await issues.putMany([issue(1), issue(2)]);
    const all = watch(issues.where({}));
    const total = watchCount(issues.where({ status: 1 }));
    await until(() => all.values.length === 1 && total.values.length === 1);
    await issues.clear();
    await until(() => all.values.length === 2 && total.values.length === 2);
    expect(all.values[1]).toEqual([]);
    expect(total.values).toEqual([2, 0]);
    await issues.put(issue(3));
    await until(() => all.values.length === 3 && total.values.length === 3);
    expect(ids(all.values[2])).toEqual(["i3"]);
    expect(total.values).toEqual([2, 0, 1]);
  });

  it("ends on the right result when a clear lands while a read is in flight", async () => {
    const { issues, views } = await openIssues();
    await issues.putMany([issue(1), issue(2)]);
    const all = watch(issues.orderBy("modified"));
    await until(() => all.values.length === 1);

    const reads = views.views();
    views.hold();
    await issues.put(issue(3));
    await until(() => views.views() > reads);
    await issues.clear();
    await issues.put(issue(4));
    views.release();
    await until(() => ids(all.values.at(-1))?.join() === "i4");
    // The read in flight saw the collection before the clear.
    expect(all.values.slice(1).map(ids)).toEqual([["i1", "i2", "i3"], ["i4"]]);
  });

  it("follows the writes of another handle on the same database", async () => {
    const name = freshName();
    const here = await openIssues(name);
    const there = await openIssues(name);
    await here.issues.put(issue(1));
    const seen = watch(there.issues.where({ modified: { gt: 0 } }).orderBy("modified"));
    const total = watchCount(there.issues.where({ status: 1 }));
    const shows = (...want: string[]) => until(() => ids(seen.values.at(-1))?.join() === want.join() && total.values.at(-1) === want.length, () => `${want.join()}, last ${JSON.stringify(seen.values.at(-1))}`);
    await shows("i1");
    await here.issues.put(issue(2));
    await shows("i1", "i2");
    await here.issues.modify("i1", (doc) => ({ ...doc, modified: 5 }));
    await shows("i2", "i1");
    await here.issues.delete("i2");
    await shows("i1");
    expect(seen.errors).toEqual([]);
  });

  it("follows the documents a where names by id, and reads for no other", async () => {
    const { issues, views } = await openIssues();
    await issues.putMany([issue(1), issue(2), issue(3)]);
    const seen = watch(issues.where({ id: ["i1", "i2", "i4"] }).where({ status: 1 }));
    await until(() => seen.values.length === 1);
    expect(ids(seen.values[0])).toEqual(["i1", "i2"]);
    const reads = views.views();

    await issues.modify("i3", (doc) => ({ ...doc, title: "Not named" }));
    await tick();
    expect(views.views()).toBe(reads);
    await issues.modify("i2", (doc) => ({ ...doc, status: 2 }));
    await until(() => seen.values.length === 2);
    await issues.put(issue(4));
    await until(() => seen.values.length === 3);
    expect(seen.values.map(ids)).toEqual([["i1", "i2"], ["i1"], ["i1", "i4"]]);
  });

  it("shows nothing, and reads nothing, for a limit of 0", async () => {
    const { issues, views } = await openIssues();
    const seen = watch(issues.where({}).limit(0));
    await until(() => seen.values.length === 1);
    const reads = views.views();
    await issues.put(issue(1));
    await tick();
    expect(seen.values).toEqual([[]]);
    expect(views.views()).toBe(reads);
  });
});

describe("the documents a watch hands out again", () => {
  /** Issues over a kv whose announcements `deliver` passes on, holds or rewrites. */
  async function feedOf(deliver: (event: ChangeEvent, listener: (event: ChangeEvent) => void) => void) {
    const kv = await openKv(freshName());
    open.push(kv);
    const db = wrap(kv, { changes: (listener) => kv.changes((event) => deliver(event, listener)) });
    const store = await openDocStore({ db, ...schema });
    const issues = store.collection("issues");
    await issues.putMany([issue(1), issue(2), issue(3)]);
    const seen = watch(issues.orderBy("modified"));
    await until(() => seen.values.length === 1);
    return { issues, seen };
  }
  const title = (docs: Issue[] | undefined, id: string) => docs?.find((doc) => doc.id === id)?.title;

  it("are read again when the snapshot holds a record the feed has yet to show", async () => {
    let heldBySeq: Map<number, (() => void)[]> | undefined;
    const { issues, seen } = await feedOf((event, listener) => {
      if (!heldBySeq || event.kind !== "append") return listener(event);
      heldBySeq.set(event.seq, [...(heldBySeq.get(event.seq) ?? []), () => listener(event)]);
    });
    heldBySeq = new Map();
    await issues.modify("i3", (doc) => ({ ...doc, title: "Shown" }));
    await issues.modify("i2", (doc) => ({ ...doc, title: "Not shown yet" }));
    const held = heldBySeq;
    heldBySeq = undefined;
    const [shown, notShownYet] = held.keys();
    const announce = (seq: number) => held.get(seq)!.forEach((deliver) => deliver());
    announce(shown!);
    await until(() => seen.values.length === 2);
    announce(notShownYet!);
    await tick();
    expect(seen.values.map((docs) => [title(docs, "i2"), title(docs, "i3")])).toEqual([
      ["Issue 2", "Issue 3"],
      ["Not shown yet", "Shown"],
    ]);
  });

  it("are read again after a gap", async () => {
    let skip = false;
    const { issues, seen } = await feedOf((event, listener) => listener(skip && event.kind === "append" ? { kind: "gap", through: event.seq } : event));
    skip = true;
    await issues.modify("i2", (doc) => ({ ...doc, title: "Behind a gap" }));
    skip = false;
    await until(() => seen.values.length === 2);
    expect(title(seen.values[1], "i2")).toBe("Behind a gap");
  });

  it("are the same objects while writes land in another collection, one of the same id included", async () => {
    const two = defineSchema({ version: 1, collections: { issues: collection<Issue>(), people: collection<{ id: string; name: string }>() } });
    const kv = await openKv(freshName());
    open.push(kv);
    const store = await openDocStore({ db: kv, ...two });
    const issues = store.collection("issues");
    const people = store.collection("people");
    await issues.putMany([issue(1), issue(2), issue(3)]);
    const seen = watch(issues.orderBy("modified"));
    await until(() => seen.values.length === 1);

    await people.put({ id: "i1", name: "Ann" });
    await issues.modify("i2", (doc) => ({ ...doc, title: "Changed" }));
    await people.put({ id: "i3", name: "Bo" });
    await until(() => seen.values.length === 2);
    await tick();
    const [first, second] = seen.values as [Issue[], Issue[]];
    expect(seen.values).toHaveLength(2);
    expect(second[0]).toBe(first[0]);
    expect(second[1]).toEqual(issue(2, { title: "Changed" }));
    expect(second[2]).toBe(first[2]);
  });
});

describe("a watched window that starts past rows", () => {
  /** The documents `i1` to `i6` and one of status 2, which no window reads. */
  async function opened(dir: "asc" | "desc", offset: number, docs = [...[1, 2, 3, 4, 5, 6].map((n) => issue(n)), issue(7, { status: 2 })]) {
    const ctx = await openIssues();
    await ctx.issues.putMany(docs);
    const window = ctx.issues.where({ status: 1 }).orderBy("modified", dir).offset(offset).limit(2);
    expect(window.explain().docs).toMatchObject({ kind: "index", index: "byStatus", exact: true });
    const seen = watch(window);
    await until(() => seen.values.length === 1);
    /** A change the window cannot see: no read, and no call. */
    const quiet = async (change: Promise<unknown>) => {
      const reads = ctx.views.views();
      await change;
      await tick();
      expect(ctx.views.views()).toBe(reads);
      expect(seen.values).toHaveLength(1);
    };
    return { ...ctx, seen, quiet };
  }

  it("reads again when a document leaves the rows it passes over, and not for one that was never among its matches", async () => {
    const { issues, seen, quiet } = await opened("asc", 2);
    expect(ids(seen.values[0])).toEqual(["i3", "i4"]);
    await quiet(issues.modify("i7", (doc) => ({ ...doc, modified: 0 })));
    await quiet(issues.delete("i7"));
    await issues.modify("i1", (doc) => ({ ...doc, status: 2 }));
    await until(() => seen.values.length === 2);
    expect(ids(seen.values[1])).toEqual(["i4", "i5"]);
    await issues.delete("i2");
    await until(() => seen.values.length === 3);
    expect(ids(seen.values[2])).toEqual(["i5", "i6"]);
  });

  it("does the same in a descending order", async () => {
    const { issues, seen } = await opened("desc", 1);
    expect(ids(seen.values[0])).toEqual(["i5", "i4"]);
    await issues.modify("i6", (doc) => ({ ...doc, status: 2 }));
    await until(() => seen.values.length === 2);
    expect(ids(seen.values[1])).toEqual(["i4", "i3"]);
  });

  it("reads again for every change when the index of its plan cannot say where the document was", async () => {
    const { issues, views } = await openIssues();
    await issues.putMany([1, 2, 3, 4].map((n) => issue(n)));
    const window = issues.orderBy("modified").offset(1).limit(2);
    expect(window.explain().docs).toMatchObject({ kind: "index", index: "byModified" });
    const seen = watch(window);
    await until(() => seen.values.length === 1);
    const reads = views.views();
    await issues.delete("i4");
    await until(() => views.views() === reads + 1);
    await issues.delete("i1");
    await until(() => seen.values.length === 2);
    expect(ids(seen.values[1])).toEqual(["i3"]);
  });
});

describe("a watch whose index a newer schema changes in another tab", () => {
  type Row = { id: string; a: number; b: number };
  const v1 = defineSchema({ version: 1, collections: { rows: collection<Row>().index("byA", "a") } });

  it.each([
    ["dropped", defineSchema({ version: 2, collections: { rows: collection<Row>() } })],
    ["redefined", defineSchema({ version: 2, collections: { rows: collection<Row>().index("byA", "b") } })],
  ])("goes on with the right result: %s", async (_, v2) => {
    const name = freshName();
    const [here, there] = [await openKv(name), await openKv(name)];
    open.push(here, there);
    const rows = (await openDocStore({ db: here, ...v1 })).collection("rows");
    await rows.putMany([
      { id: "x", a: 1, b: 9 },
      { id: "y", a: 2, b: 8 },
    ]);
    const query = rows.where({ a: { gte: 1 } }).orderBy("a");
    const list = watching<Row[]>((next, error) => query.watch(next, error));
    const page = watching<Row[]>((next, error) => query.offset(1).limit(1).watch(next, error));
    const total = watching<number>((next, error) => query.watchCount(next, error));
    const shows = async (...want: string[]) => {
      const last = () => [ids(list.values.at(-1)), ids(page.values.at(-1)), total.values.at(-1)];
      const wanted = [want, want.slice(1, 2), want.length];
      await until(
        () => [list, page, total].some((w) => w.errors.length > 0) || JSON.stringify(last()) === JSON.stringify(wanted),
        () => `${JSON.stringify(wanted)}, last ${JSON.stringify(last())}`,
      );
      expect([list.errors, page.errors, total.errors]).toEqual([[], [], []]);
    };
    await shows("x", "y");
    expect(query.explain().count).toMatchObject({ kind: "index", index: "byA" });

    const upgraded = (await openDocStore({ db: there, ...v2 })).collection("rows");
    await upgraded.put({ id: "z", a: 3, b: 0 });
    await shows("x", "y", "z");
    await upgraded.put({ id: "x", a: 4, b: 9 });
    await shows("y", "z", "x");
    await upgraded.put({ id: "y", a: 0, b: 8 });
    await shows("z", "x");
    await upgraded.delete("z");
    await shows("x");
    expect(query.explain().count).toMatchObject({ kind: "scan" });
  });

  it("reads through the index of its snapshot when the schema changes while a count waits to read", async () => {
    const name = freshName();
    const [here, there] = [await openKv(name), await openKv(name)];
    open.push(here, there);
    const views = holdViews(here);
    const rows = (await openDocStore({ db: views.db, ...v1 })).collection("rows");
    await rows.put({ id: "x", a: 1, b: 9 });
    const query = rows.where({ a: { gte: 1 } });
    const before = views.views();
    views.hold();
    const docs = query.docs();
    const count = query.count();
    await until(() => views.views() > before);
    await openDocStore({ db: there, version: 2, collections: { rows: collection<Row>() } });
    await here.sync();
    views.release();
    expect([ids(await docs), await count]).toEqual([["x"], 1]);
  });
});

describe("the end of a watch", () => {
  it("is a ClosedError when kv closes, and nothing is called after it", async () => {
    const { kv, issues, views } = await openIssues();
    await issues.put(issue(1));
    const all = issues.where({});
    const settled = watch(all);
    const count = watchCount(all);
    await until(() => settled.values.length === 1 && count.values.length === 1);
    views.hold();
    const reading = watch(all);
    await until(() => views.views() > 3);

    await kv.close();
    views.release();
    await until(() => reading.errors.length === 1);
    for (const seen of [settled, count, reading]) {
      expect(seen.errors).toHaveLength(1);
      expect(seen.errors[0]).toBeInstanceOf(ClosedError);
    }
    expect(reading.values).toEqual([]);
    await tick();
    expect(settled.values).toHaveLength(1);
    expect(count.values).toEqual([1]);
    expect(settled.errors).toHaveLength(1);
  });

  it("is a ClosedError for a watch started on a closed kv, after watch returns", async () => {
    const { kv, issues } = await openIssues();
    await kv.close();
    const late = watch(issues.where({}));
    const count = watchCount(issues.where({}));
    expect(late.errors).toEqual([]);
    await until(() => late.errors.length === 1 && count.errors.length === 1);
    expect(late.errors[0]).toBeInstanceOf(ClosedError);
    expect(count.errors[0]).toBeInstanceOf(ClosedError);
    expect(late.values).toEqual([]);
  });

  it("is a ClosedError when the database is destroyed under it", async () => {
    const name = freshName();
    const { issues } = await openIssues(name);
    const seen = watch(issues.where({}));
    await until(() => seen.values.length === 1);
    await destroyHarnessDb({ name, forceMemory: true });
    await until(() => seen.errors.length === 1);
    expect(seen.errors[0]).toBeInstanceOf(ClosedError);
  });

  it("is the failure of a read that fails, and later writes call nothing", async () => {
    const { issues, views } = await openIssues();
    const all = issues.where({}).limit(10);
    const seen = watch(all);
    await until(() => seen.values.length === 1);
    views.fail(new CorruptDatabaseError("a block failed its checksum"));
    await issues.put(issue(1));
    await until(() => seen.errors.length === 1);
    expect(seen.errors[0]).toBeInstanceOf(CorruptDatabaseError);

    views.fail(undefined);
    await issues.put(issue(2));
    expect(await all.count()).toBe(2);
    await tick();
    expect(seen.values).toHaveLength(1);
    expect(seen.errors).toHaveLength(1);
  });

  it("is logged when it has no error callback, unless kv closed", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { kv, issues, views } = await openIssues();
    const all = issues.where({});
    const values: Issue[][] = [];
    all.watch((docs) => values.push(docs));
    all.watch(() => {});
    await until(() => values.length === 1);
    views.fail(new CorruptDatabaseError("a block failed its checksum"));
    await issues.put(issue(1));
    await until(() => logged.mock.calls.length === 2);
    expect(logged.mock.calls[0]?.[1]).toBeInstanceOf(CorruptDatabaseError);

    views.fail(undefined);
    all.watch(() => {});
    await tick();
    await kv.close();
    await tick();
    expect(logged).toHaveBeenCalledTimes(2);
  });
});

describe("watchCount", () => {
  it("moves an exact count over a sorted index by each change, and reads nothing", async () => {
    const { issues, views } = await openIssues();
    await issues.putMany([issue(1), issue(2), issue(3, { status: 2 })]);
    const open = issues.where({ status: 1 });
    expect(open.orderBy("modified").explain().docs).toMatchObject({ kind: "index", index: "byStatus", exact: true });
    const seen = watchCount(open);
    await until(() => seen.values.length === 1);
    const reads = views.reads();

    await issues.put(issue(4));
    await until(() => seen.values.length === 2);
    await issues.modify("i1", (doc) => ({ ...doc, status: 2 }));
    await until(() => seen.values.length === 3);
    // Neither moves the count: the entry stays inside the range, or keeps its place.
    await issues.modify("i2", (doc) => ({ ...doc, modified: 50 }));
    await issues.modify("i2", (doc) => ({ ...doc, title: "Renamed" }));
    await issues.delete("i4");
    await until(() => seen.values.length === 4);
    await issues.modify("i3", (doc) => ({ ...doc, status: 1 }));
    await until(() => seen.values.length === 5);
    await issues.putMany([issue(5), issue(6), issue(7, { status: 2 })]);
    await until(() => seen.values.length === 6);
    await issues.modifyMany(["i5", "i6", "i7"], ([, , seven]) => [null, undefined, { ...seven!, status: 1 }]);
    await issues.deleteMany(["i6", "i9"]);
    await until(() => seen.values.length === 7);
    await tick();
    expect(seen.values).toEqual([2, 3, 2, 1, 2, 4, 3]);
    expect(views.reads()).toBe(reads);
    expect(await open.count()).toBe(3);
  });

  it("follows a count of the whole collection, a list of values, and a range, with no read", async () => {
    const { issues, views } = await openIssues();
    await issues.putMany([issue(1), issue(2, { status: 2 }), issue(3, { status: 3 })]);
    const all = watchCount(issues.where({}));
    const some = watchCount(issues.where({ status: [1, 3] }));
    const between = watchCount(issues.where({ status: 1, modified: { gt: 2, lte: 5 } }));
    const within = watchCount(issues.where({ status: 1, modified: { gte: 2, lt: 5 } }));
    await until(() => [all, some, between, within].every((w) => w.values.length === 1));
    const reads = views.reads();

    await issues.modify("i2", (doc) => ({ ...doc, status: 3 }));
    await until(() => some.values.length === 2);
    await issues.delete("i1");
    await until(() => some.values.length === 3 && all.values.length === 2);
    await issues.put(issue(4, { status: 9 }));
    await until(() => all.values.length === 3);
    await issues.deleteMany(["i3", "i4"]);
    await until(() => all.values.length === 4 && some.values.length === 4);
    // Entries land on the bounds at 2 and 5, which `between` and `within` close on opposite sides, then cross them.
    await issues.putMany([issue(5), issue(6), issue(7, { modified: 2 })]);
    await until(() => between.values.length === 2);
    await issues.modify("i7", (doc) => ({ ...doc, modified: 3 }));
    await until(() => between.values.length === 3);
    await issues.modify("i5", (doc) => ({ ...doc, modified: 6 }));
    await until(() => between.values.length === 4);
    await tick();
    expect(all.values).toEqual([3, 2, 3, 1, 4]);
    expect(some.values).toEqual([2, 3, 2, 1, 4]);
    expect(between.values).toEqual([0, 1, 2, 1]);
    expect(within.values).toEqual([0, 1]);
    expect(views.reads()).toBe(reads);
  });

  it("is not called for a document that moves between two values of one list, or that was never counted", async () => {
    const { issues } = await openIssues();
    await issues.putMany([issue(1), issue(2), issue(3, { status: 2 }), issue(4, { status: 3 })]);
    const some = watchCount(issues.where({ status: [1, 3] }));
    await until(() => some.values.length === 1);

    await issues.modify("i1", (doc) => ({ ...doc, status: 3 }));
    await issues.modify("i4", (doc) => ({ ...doc, status: 1 }));
    await issues.delete("i3");
    await issues.put(issue(5, { status: 7 }));
    await issues.modify("i2", (doc) => ({ ...doc, status: 2 }));
    await until(() => some.values.length === 2);
    await tick();
    expect(some.values).toEqual([3, 2]);
  });

  it("reads again for a count its index cannot decide alone, and is called only when it moves", async () => {
    const { issues, views } = await openIssues();
    await issues.putMany([issue(1), issue(2, { tags: ["bug"] }), issue(3, { tags: ["bug", "ui"] })]);
    const titled = watchCount(issues.where({ status: 1, title: { match: "issue" } }));
    const tagged = watchCount(issues.where({ tags: ["bug", "ui"] }));
    await until(() => titled.values.length === 1 && tagged.values.length === 1);
    const reads = views.views();

    await issues.put(issue(4, { tags: ["ui"] }));
    await until(() => titled.values.length === 2 && tagged.values.length === 2);
    await issues.modify("i3", (doc) => ({ ...doc, tags: ["ui"] }));
    await issues.modify("i1", (doc) => ({ ...doc, title: "Renamed" }));
    await until(() => titled.values.length === 3);
    // In the range of the status index, and not counted: its delete moves nothing.
    await issues.delete("i1");
    await tick();
    expect(titled.values).toEqual([3, 4, 3]);
    expect(tagged.values).toEqual([2, 3]);
    expect(views.views()).toBeGreaterThan(reads);
  });

  it("reads again for an exact count on an index whose entries hold more than their key", async () => {
    const { issues, views } = await openIssues();
    await issues.putMany([issue(1, { owner: "ann" }), issue(2, { owner: "ann" }), issue(3, { owner: "bob" })]);
    const mine = issues.where({ owner: "ann" });
    expect(mine.explain().docs).toMatchObject({ kind: "index", index: "byOwner", exact: true });
    const seen = watchCount(mine);
    await until(() => seen.values.length === 1);
    const reads = views.views();

    await issues.modify("i3", (doc) => ({ ...doc, owner: "ann" }));
    await until(() => seen.values.length === 2);
    await issues.modify("i1", (doc) => ({ ...doc, owner: "bob" }));
    await until(() => seen.values.length === 3);
    await issues.put(issue(4, { owner: "cy" }));
    await tick();
    expect(seen.values).toEqual([2, 3, 2]);
    expect(views.views()).toBeGreaterThan(reads);
  });

  it("counts once a change that its snapshot already holds and that kv announces after the read", async () => {
    const kv = await openKv(freshName());
    open.push(kv);
    // kv announces each record only when told to, as it may after a view already sees it.
    let late: (() => void)[] | undefined;
    const db = wrap(kv, { changes: (listener) => kv.changes((event) => (late ? late.push(() => listener(event)) : listener(event))) });
    const issues = (await openDocStore({ db, ...schema })).collection("issues");
    await issues.put(issue(1));
    const all = watchCount(issues.where({}));
    await until(() => all.values.length === 1);

    late = [];
    await issues.put(issue(2));
    // This watch reads i2, then gets it from the feed the first watch opened.
    const total = watchCount(issues.where({ status: 1 }));
    await until(() => total.values.length === 1);
    for (const deliver of late.splice(0)) deliver();
    late = undefined;
    await issues.put(issue(3));
    await until(() => total.values.length === 2 && all.values.length === 3);
    await tick();
    expect(total.values).toEqual([2, 3]);
    expect(all.values).toEqual([1, 2, 3]);
  });

  it("is not called again once its callback stops it, whatever landed during its read", async () => {
    const { issues, views } = await openIssues();
    await issues.put(issue(1));
    const other = watchCount(issues.where({}));
    await until(() => other.values.length === 1);
    const values: number[] = [];
    const reads = views.views();
    views.hold();
    const stop = issues.where({ status: 1 }).watchCount((n) => {
      values.push(n);
      stop();
    });
    await until(() => views.views() > reads);
    await issues.putMany([issue(2), issue(3)]);
    await until(() => other.values.length === 2);
    views.release();
    await until(() => values.length === 1);
    await tick();
    expect(values).toEqual([1]);
  });

  it("reads again after a gap, and goes on from the new count with no read", async () => {
    const { issues, views } = await openIssues();
    await issues.putMany([issue(1), issue(2)]);
    const total = watchCount(issues.where({}));
    await until(() => total.values.length === 1);
    await issues.clear();
    await until(() => total.values.length === 2);
    await tick();
    const reads = views.reads();
    await issues.put(issue(3));
    await until(() => total.values.length === 3);
    expect(total.values).toEqual([2, 0, 1]);
    expect(views.reads()).toBe(reads);
  });

  it("counts the changes that land during a read once", async () => {
    const { issues, views } = await openIssues();
    await issues.putMany([issue(1), issue(2)]);
    // The watches share one change feed, which reads the catalog first: a write waits for that read, so it is not held.
    const other = watchCount(issues.where({ status: 2 }));
    await until(() => other.values.length === 1);
    const reads = views.views();
    views.hold();
    const total = watchCount(issues.where({ status: 1 }));
    await until(() => views.views() > reads);
    await issues.put(issue(3));
    await issues.delete("i1");
    await issues.put(issue(4));
    views.release();
    await until(() => total.values.at(-1) === 3);
    await tick();
    expect(total.values.at(-1)).toBe(3);
    expect(await issues.where({ status: 1 }).count()).toBe(3);
  });

  it("reads again when one record writes a document twice", async () => {
    const source = await openIssues();
    const ops: ChangeOp[] = [];
    source.kv.changes((event) => event.kind === "append" && ops.push(...event.ops));
    await source.issues.put(issue(1));
    await source.issues.modify("i1", (doc) => ({ ...doc, modified: 5 }));
    await source.issues.put(issue(2));
    await tick();

    const { kv, issues, views } = await openIssues();
    const total = watchCount(issues.where({ status: 1 }));
    await until(() => total.values.length === 1);
    const reads = views.views();
    await kv.batch((tx) => {
      for (const op of ops) {
        if (op.type === "put") tx.put(op.key, op.value);
        else if (op.type === "del") tx.delete(op.key);
      }
    });
    await until(() => total.values.length === 2);
    await tick();
    expect(total.values).toEqual([0, 2]);
    expect(views.views()).toBe(reads + 1);
  });

  it("follows the ids a where names, and counts nothing for a where no document can pass", async () => {
    const { issues } = await openIssues();
    await issues.put(issue(1));
    const named = watchCount(issues.where({ id: ["i1", "i2"] }));
    const none = watchCount(issues.where({ status: [] }));
    await until(() => named.values.length === 1 && none.values.length === 1);
    await issues.putMany([issue(2), issue(3)]);
    await until(() => named.values.length === 2);
    await tick();
    expect(named.values).toEqual([1, 2]);
    expect(none.values).toEqual([0]);
  });
});
