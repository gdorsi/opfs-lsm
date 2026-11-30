/**
 * The index a query picks, as `explain()` shows it. What each plan returns is
 * the subject of query.test.ts and query-property.test.ts.
 */
import type { Db } from "@opfs-lsm/kv";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { collection, defineSchema, openDocStore, type Collection, type Query } from "../src/index.js";
import { freshName, openKv } from "./harness.js";

type Issue = {
  id: string;
  title: string;
  status: number;
  priority: number;
  created: number;
  modified: number;
  assignee: string | null;
  key: string;
  done: boolean;
  tags: string[];
  meta?: { due?: number };
};

/** The indexes of the LinearLite example, and a few more kinds. */
const issuesDef = collection<Issue>()
  .text("byModified", "modified", "title")
  .index("byCreated", "created")
  .index("byStatus", ["status", "priority", "modified"])
  .index("byPriority", ["priority", "status", "modified"])
  .unique("byKey", "key")
  .index("byTag", ["tags[]", "modified"])
  .index("byDue", "meta.due");

/** One index, whose second field has no index of its own. */
const tasksDef = collection<Issue>().index("byStatus", ["status", "priority"]);

let kv: Db;
let issues: Collection<Issue, (typeof issuesDef)["indexes"]>;
let tasks: Collection<Issue, (typeof tasksDef)["indexes"]>;
beforeAll(async () => {
  kv = await openKv(freshName());
  const docs = await openDocStore(kv, defineSchema({ version: 1, collections: { issues: issuesDef, tasks: tasksDef } }));
  issues = docs.collection("issues");
  tasks = docs.collection("tasks");
});
afterAll(() => kv.close());

const index = (name: string, ranges: number, ordered: boolean, exact: boolean, more: { each?: string[]; or?: object } = {}) => ({ kind: "index", index: name, ranges, ordered, exact, ...more });
const scan = (ordered: boolean, exact: boolean) => ({ kind: "scan", ranges: 1, ordered, exact });

describe("the lists of LinearLite", () => {
  type Sort = "status" | "priority" | "modified";
  const sortBy = (q: Query<Issue>, fields: readonly Sort[], dir: "asc" | "desc" = "desc") => fields.reduce((b, field) => b.orderBy(field, dir), q);

  it("reads an unfiltered page from the index of its sort, offset and limit included", () => {
    expect(issues.orderBy("modified", "desc").offset(100).limit(50).explain().docs).toEqual(index("byModified", 1, true, true));
  });

  it("reads a status filter sorted by status as one range per status", () => {
    const filtered = issues.where({ status: [2, 1] });
    expect(sortBy(filtered, ["status", "priority", "modified"], "asc").limit(50).explain().docs).toEqual(index("byStatus", 2, true, true));
    expect(sortBy(filtered, ["status", "priority", "modified"]).limit(50).explain().docs).toEqual(index("byStatus", 2, true, true));
  });

  it("reads a status and priority filter sorted by priority as one range per pair, from the index that pins both first", () => {
    const both = issues.where({ status: [1, 2], priority: [0, 3] });
    expect(sortBy(both, ["priority", "status", "modified"], "asc").limit(50).explain().docs).toEqual(index("byStatus", 4, true, true));
    const prioritiesOnly = issues.where({ priority: [0, 3] });
    expect(sortBy(prioritiesOnly, ["priority", "status", "modified"], "asc").limit(50).explain().docs).toEqual(index("byPriority", 2, true, true));
  });

  it("reads a status filter sorted by modified from the status index, once it knows the priorities it holds", () => {
    const filtered = index("byModified", 1, true, false, { or: index("byStatus", 1, false, true) });
    expect(issues.where({ status: [1, 2] }).orderBy("modified", "desc").limit(50).explain().docs).toEqual(index("byStatus", 1, true, true, { each: ["priority"], or: filtered }));
    expect(issues.where({ priority: 0 }).orderBy("modified").offset(500).limit(50).explain().docs).toMatchObject({ index: "byPriority", ordered: true, exact: true, each: ["status"] });
  });

  it("reads a status filter sorted by priority as one range per priority it finds and status", () => {
    const q = sortBy(issues.where({ status: [1, 2] }), ["priority", "status", "modified"]).limit(50);
    expect(q.explain().docs).toMatchObject({ index: "byStatus", ranges: 2, ordered: true, exact: true, each: ["priority"], or: { index: "byPriority", ordered: true, exact: false } });
  });

  it("reads a search through the words of the text index, which answer it alone", () => {
    const search = issues.where({ title: { match: "Fix login" } });
    expect(search.orderBy("modified", "desc").limit(50).explain().docs).toEqual(index("byModified", 1, true, true));
    expect(search.where({ status: 1 }).orderBy("modified", "desc").limit(50).explain().docs).toEqual(index("byModified", 1, true, false, { or: index("byStatus", 1, false, false) }));
  });

  it("reads a search in another order from the index of the order, which it can leave for the words", () => {
    const search = sortBy(issues.where({ title: { match: "Fix login" } }), ["status", "priority", "modified"]);
    expect(search.limit(50).explain().docs).toEqual(index("byStatus", 1, true, false, { or: index("byModified", 1, false, true) }));
    // Under a status too: the status index reads in order and narrows the most, and the words are the other way in.
    expect(search.where({ status: 1 }).limit(50).explain().docs).toEqual(index("byStatus", 1, true, false, { or: index("byModified", 1, false, false) }));
    // No index to leave for when none narrows the read, and none is named for a read that takes every match.
    expect(issues.where({ assignee: "ada" }).orderBy("created").limit(50).explain().docs).toEqual(index("byCreated", 1, true, false));
    expect(search.explain().docs).toEqual(index("byModified", 1, false, true));
  });

  it("without a limit prefers the index that reads only matches to the one that reads in order", () => {
    const filtered = issues.where({ status: 1 }).orderBy("created");
    expect(filtered.explain().docs).toEqual(index("byStatus", 1, false, true));
    expect(filtered.limit(10).explain().docs).toEqual(index("byCreated", 1, true, false, { or: index("byStatus", 1, false, true) }));
  });
});

describe("the choice of a plan", () => {
  it("scans the rows when no index serves, in order only when the order is the id", () => {
    expect(issues.where({}).explain().docs).toEqual(scan(true, true));
    expect(issues.orderBy("id", "desc").explain().docs).toEqual(scan(true, true));
    expect(issues.where({ assignee: "ada" }).explain().docs).toEqual(scan(true, false));
    expect(issues.orderBy("assignee").explain().docs).toEqual(scan(false, true));
    expect(issues.where({ id: { gte: "m" } }).orderBy("id", "desc").explain().docs).toEqual(scan(true, true));
  });

  it("drops from the order a field its index pins to one value", () => {
    const q = issues.where({ status: 1, priority: 0 }).orderBy("status").orderBy("modified").limit(10);
    expect(q.explain().docs).toEqual(index("byStatus", 1, true, true));
  });

  it("keeps the list of a pinned field the order does not name, which one index query merges", () => {
    expect(issues.where({ status: 1, priority: [3, 0] }).orderBy("modified").limit(10).explain().docs).toEqual(index("byStatus", 1, true, true));
  });

  it("is not ordered when the directions differ, and orders ties by id only through every value of the fields between", () => {
    expect(issues.orderBy("status").orderBy("priority", "desc").orderBy("modified").limit(10).explain().docs).toMatchObject({ ordered: false });
    const byStatus = issues.where({ status: [1, 2] }).orderBy("status");
    expect(byStatus.explain().docs).toEqual(index("byStatus", 1, false, true));
    expect(byStatus.limit(10).explain().docs).toEqual(index("byStatus", 2, true, true, { each: ["priority", "modified"], or: index("byStatus", 1, false, true) }));
  });

  it("leaves a field open only for a plan that is more ordered or more exact than any without it", () => {
    expect(issues.where({ status: 1 }).orderBy("status").orderBy("priority").orderBy("modified").limit(10).explain().docs).toEqual(index("byStatus", 1, true, true));
    expect(issues.orderBy("modified").limit(10).explain().docs).toEqual(index("byModified", 1, true, true));
    expect(issues.where({ priority: 0 }).explain().docs).toEqual(index("byPriority", 1, false, true));
    expect(issues.where({ key: "K-1" }).orderBy("modified").limit(10).explain().docs).toEqual(index("byModified", 1, true, false, { or: index("byKey", 1, false, true) }));
    expect(issues.where({ tags: "bug" }).orderBy("created").limit(10).explain().docs).toMatchObject({ index: "byCreated", exact: false, or: { index: "byTag", exact: true } });
  });

  it("bounds the field after the pinned ones, inside the type of the bound", () => {
    expect(issues.where({ created: { gt: 5 } }).explain().docs).toEqual(index("byCreated", 1, false, true));
    expect(issues.where({ status: 1, priority: { gt: 2 } }).explain().docs).toEqual(index("byStatus", 1, false, true));
    expect(issues.where({ "meta.due": { lte: 5 } }).orderBy("meta.due").explain().docs).toEqual(index("byDue", 1, true, true));
  });

  it("gives a unique index one value per field, and reads it only for a where that needs the field", () => {
    expect(issues.where({ key: "K-1" }).explain().docs).toEqual(index("byKey", 1, true, true));
    expect(issues.where({ key: ["K-1", "K-2"] }).explain().docs).toEqual(scan(true, false));
    expect(issues.where({ key: { gte: "K" } }).orderBy("key").explain().docs).toEqual(index("byKey", 1, true, true));
    expect(issues.orderBy("key").limit(10).explain().docs).toEqual(scan(false, true));
  });

  it("reads a multi index for a value of its array field, merged for a list", () => {
    expect(issues.where({ tags: "bug" }).orderBy("modified", "desc").limit(10).explain().docs).toEqual(index("byTag", 1, true, true));
    expect(issues.where({ tags: ["bug", "ui"] }).orderBy("modified").limit(10).explain().docs).toEqual(index("byTag", 1, true, true));
    expect(issues.where({ tags: "bug" }).orderBy("tags").orderBy("modified").limit(10).explain().docs).toMatchObject({ ordered: false });
    expect(issues.orderBy("tags").limit(10).explain().docs).toEqual(scan(false, true));
  });

  it("pins both fields at 64 ranges, the most one index query reads, and fewer past it", () => {
    const eight = Array.from({ length: 8 }, (_, n) => n);
    const nine = [...eight, 8];
    expect(issues.where({ status: eight, priority: eight }).explain().docs).toEqual(index("byStatus", 1, false, true));
    expect(issues.where({ status: nine, priority: nine }).explain().docs).toEqual(index("byStatus", 1, false, false));
  });
});

describe("a count", () => {
  it("is planned apart from the page beside it, and shown beside it", async () => {
    await issues.putMany(
      [1, 2, 3, 4].map((n) => ({ id: `i${n}`, title: `Issue ${n}`, status: n % 2, priority: 0, created: n, modified: n, assignee: null, key: `K-${n}`, done: false, tags: [] })),
    );
    const open = issues.where({ status: [0, 1] }).orderBy("modified", "desc");
    expect(open.limit(2).explain()).toMatchObject({ docs: { index: "byStatus", ordered: true, each: ["priority"] }, count: index("byStatus", 1, false, true) });
    expect((await open.limit(2).docs()).map((d) => d.id)).toEqual(["i4", "i3"]);
    expect(await open.limit(2).count()).toBe(4);
    await issues.clear();
  });

  it("counts the entries of an index that answers it alone, and of the smallest sorted index with no where", () => {
    expect(issues.where({}).explain().count).toEqual(index("byCreated", 1, false, true));
    expect(issues.where({ status: 1, priority: [0, 1] }).orderBy("created").limit(5).explain().count).toEqual(index("byStatus", 1, false, true));
    expect(issues.where({ title: { match: "fix" } }).explain().count).toEqual(index("byModified", 1, false, true));
    expect(issues.where({ title: { match: "fix" }, status: 1 }).explain().count).toEqual(index("byStatus", 1, false, false));
  });

  it("counts the entries of an index whose first field the where leaves open, and leaves none open for a count that reads documents", () => {
    expect(tasks.where({ priority: [0, 1] }).explain()).toEqual({
      docs: index("byStatus", 1, true, true, { each: ["status"], or: scan(true, false) }),
      count: index("byStatus", 1, true, true, { each: ["status"], or: scan(true, false) }),
    });
    expect(tasks.where({ priority: 0, title: "x" }).explain().count).toEqual(scan(true, false));
  });
});
