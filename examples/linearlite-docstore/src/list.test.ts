import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Db } from "@opfs-lsm/kv";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { anyIssue, issueOf, PAGE, pageOf, totalOf } from "./list.ts";
import { DEFAULT_FILTER, SORTS, type Filter, type Issue } from "./model.ts";
import { generate } from "./seed.ts";
import { createIssue, deleteAll, detailOf, editIssue, openStore, writeIssues, type Store } from "./store.ts";

/** Two handles on one database, as two tabs have. */
let dbs: Db[] = [];
let here: Store;
let there: Store;
before(async () => {
  const name = `linearlite-docstore-${process.pid}`;
  dbs = [await openHarnessDb({ name, forceMemory: true }), await openHarnessDb({ name, forceMemory: true })];
  [here, there] = (await Promise.all(dbs.map((db) => openStore({ db })))) as [Store, Store];
  const issues = [...generate(400, 3)];
  issues[0] = { ...issues[0]!, title: "Fix the CSV-export of tabs" };
  issues[1] = { ...issues[1]!, title: "Exporting tables is slow" };
  await there.issues.putMany(issues);
  await here.db.sync();
});
after(() => Promise.all(dbs.map((db) => db.close())));

const words = (text: string) => text.toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);

/** The list under `filter`, from every issue `store` holds: what the queries must give. */
async function expected({ issues }: Store, filter: Filter): Promise<Issue[]> {
  const fields = { modified: ["modified"], created: ["created"], status: ["status", "priority", "modified"], priority: ["priority", "status", "modified"] } as const;
  const order = [...fields[filter.sort], "id"] as const;
  const sign = filter.dir === "desc" ? -1 : 1;
  const query = words(filter.q);
  return (await issues.query({})).docs
    .filter((i) => filter.status.length === 0 || filter.status.includes(i.status))
    .filter((i) => filter.priority.length === 0 || filter.priority.includes(i.priority))
    .filter((i) => query.every((w) => words(i.title).some((t) => t.includes(w))))
    .sort((a, b) => {
      for (const field of order) if (a[field] !== b[field]) return a[field] < b[field] ? -sign : sign;
      return 0;
    });
}

const filters: [string, Filter][] = [
  ["with no filter", DEFAULT_FILTER],
  ["under a status filter", { ...DEFAULT_FILTER, status: [1, 2] }],
  ["under a priority filter", { ...DEFAULT_FILTER, priority: [0] }],
  ["under both filters", { ...DEFAULT_FILTER, status: [0, 1, 2], priority: [1, 3] }],
  ["under a search", { ...DEFAULT_FILTER, q: "lorem" }],
  ["under a search of two word parts, in another case", { ...DEFAULT_FILTER, q: "EXPORT tab" }],
  ["under a search that finds nothing", { ...DEFAULT_FILTER, q: "zzz" }],
  ["under a filter and a search", { ...DEFAULT_FILTER, priority: [0, 4], q: "ipsum" }],
];

describe("the list", () => {
  for (const [label, base] of filters) {
    it(`gives each page and the total in every order, ${label}`, async () => {
      for (const sort of SORTS) {
        for (const dir of ["asc", "desc"] as const) {
          const filter = { ...base, sort, dir };
          const want = await expected(here, filter);
          assert.equal(await totalOf(here.issues, filter).count(), want.length, `${sort} ${dir}`);
          for (const page of new Set([0, 1, Math.floor(want.length / PAGE)])) {
            assert.deepEqual(await pageOf(here.issues, filter, page).docs(), want.slice(page * PAGE, (page + 1) * PAGE), `${sort} ${dir}, page ${page}`);
          }
        }
      }
    });
  }

  it("finds a title when every word of the search lies inside one of its words", async () => {
    const found = async (q: string) => (await pageOf(here.issues, { ...DEFAULT_FILTER, q }, 0).docs()).map((i) => i.title);
    assert.deepEqual((await found("export TAB")).sort(), ["Exporting tables is slow", "Fix the CSV-export of tabs"]);
    assert.deepEqual(await found("csv"), ["Fix the CSV-export of tabs"]);
    assert.deepEqual(await found("csv-export of"), ["Fix the CSV-export of tabs"]);
    assert.deepEqual(await found("csvexport"), [], "a word ends at a hyphen");
    assert.deepEqual(await found("export tables slow"), ["Exporting tables is slow"]);
  });

  it("follows another tab's writes in a watched page and its total", async (t) => {
    const filter: Filter = { ...DEFAULT_FILTER, status: [2], sort: "modified", dir: "desc" };
    const pages: Issue[][] = [];
    const totals: number[] = [];
    t.after(pageOf(here.issues, filter, 0).watch((rows) => pages.push(rows)));
    t.after(totalOf(here.issues, filter).watchCount((n) => totals.push(n)));
    const settled = async (want: () => Promise<[Issue[], number]>) => {
      const deadline = Date.now() + 2000;
      for (;;) {
        const [rows, total] = await want();
        try {
          assert.deepEqual([pages.at(-1), totals.at(-1)], [rows, total]);
          return;
        } catch (err) {
          if (Date.now() > deadline) throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    const now = async (): Promise<[Issue[], number]> => {
      const all = await expected(there, filter);
      return [all.slice(0, PAGE), all.length];
    };
    await settled(now);
    const before = totals.at(-1)!;

    const outside = (await there.issues.query({})).docs.find((i) => i.status !== 2)!;
    await editIssue(there, outside.id, { status: 2 });
    await settled(now);
    assert.equal(pages.at(-1)![0]!.id, outside.id, "an issue edited into the filter heads the list by modified");
    assert.equal(totals.at(-1), before + 1);

    await there.issues.delete(outside.id);
    await settled(now);
    assert.equal(totals.at(-1), before);
  });
});

describe("the writes", () => {
  it("edit an issue in one write that moves its modified time, and leave a deleted issue deleted", async () => {
    const [issue] = [...generate(1, 99)] as [Issue];
    await here.issues.put(issue);
    await editIssue(here, issue.id, { title: "Renamed", status: 3 });
    const [stored] = await issueOf(here.issues, issue.id).docs();
    assert.deepEqual({ ...stored, modified: 0 }, { ...issue, title: "Renamed", status: 3, modified: 0 });
    assert.ok(stored!.modified > issue.modified);

    await here.issues.delete(issue.id);
    assert.equal(await editIssue(here, issue.id, { title: "Back" }), undefined);
    assert.deepEqual(await issueOf(here.issues, issue.id).docs(), []);
  });

  it("create an issue with its description, and make a generated issue's description once", async () => {
    await createIssue(here, "new-issue", { title: "Written by hand", status: 1, priority: 4, description: "As typed" });
    assert.equal((await here.issues.get("new-issue"))?.title, "Written by hand");
    assert.deepEqual(await detailOf(here, "new-issue"), { id: "new-issue", description: "As typed", comments: [] });

    const [issue] = [...generate(1, 97)] as [Issue];
    await here.issues.put(issue);
    const made = await detailOf(here, issue.id);
    assert.ok(made!.description.length > 0);
    assert.deepEqual(await here.details.get(issue.id), made);
    assert.equal(await detailOf(here, "no-such-issue"), undefined);
  });

  it("find an issue in a database that holds one, and none in an empty one", async () => {
    const empty = await openStore({ db: await openHarnessDb({ name: `linearlite-docstore-empty-${process.pid}`, forceMemory: true }) });
    assert.equal(await anyIssue(empty.issues).first(), undefined);
    await empty.db.close();
    assert.notEqual(await anyIssue(here.issues).first(), undefined);
  });
});

/** Resolves once `done` holds, checking every 5 ms, or fails after 2 s with `what`. */
async function eventually(done: () => boolean, what: () => string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!done()) {
    assert.ok(Date.now() < deadline, what());
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Two tabs on a database of their own, and the total and first page that the second one watches. */
async function twoTabs(t: { after(fn: () => unknown): void }, name: string) {
  const tabs = [await openHarnessDb({ name, forceMemory: true }), await openHarnessDb({ name, forceMemory: true })];
  t.after(() => Promise.all(tabs.map((db) => db.close())));
  const [mine, other] = (await Promise.all(tabs.map((db) => openStore({ db })))) as [Store, Store];
  const totals: number[] = [];
  const pages: Issue[][] = [];
  t.after(totalOf(other.issues, DEFAULT_FILTER).watchCount((n) => totals.push(n)));
  t.after(pageOf(other.issues, DEFAULT_FILTER, 0).watch((rows) => pages.push(rows)));
  const reads = (total: number) => eventually(() => totals.at(-1) === total, () => `the other tab reads ${totals.at(-1)} issues, not ${total}`);
  return { mine, other, pages, reads };
}

describe("deleting the data", () => {
  it("empties the watched list of another tab, which then takes new issues", async (t) => {
    const { mine, other, pages, reads } = await twoTabs(t, `linearlite-docstore-delete-${process.pid}`);
    await mine.issues.putMany([...generate(120, 5)]);
    await reads(120);

    await deleteAll(mine);
    await reads(0);
    assert.deepEqual(pages.at(-1), []);
    assert.equal(await anyIssue(other.issues).first(), undefined);

    await createIssue(mine, "after", { title: "Written after", status: 0, priority: 0, description: "" });
    await reads(1);
    assert.deepEqual((pages.at(-1) ?? []).map((i) => i.id), ["after"]);
  });

  it("stops a generation, which writes no batch after the delete", async (t) => {
    const { mine, pages, reads } = await twoTabs(t, `linearlite-docstore-delete-generating-${process.pid}`);
    const all = [...generate(300, 7)];
    let next!: () => void;
    async function* batches(): AsyncGenerator<Issue[], number> {
      yield all.slice(0, 100);
      await new Promise<void>((resolve) => (next = resolve));
      yield all.slice(100, 200);
      yield all.slice(200);
      return 0;
    }
    const stop = new AbortController();
    let stored = 0;
    const writing = writeIssues(mine, batches(), (n) => (stored = n), stop.signal);
    await reads(100);

    stop.abort();
    next();
    await assert.rejects(writing, { name: "AbortError" });
    await deleteAll(mine);
    await reads(0);
    assert.equal(stored, 100);

    await createIssue(mine, "after", { title: "Written after", status: 0, priority: 0, description: "" });
    await reads(1);
    assert.deepEqual((pages.at(-1) ?? []).map((i) => i.id), ["after"]);
  });
});
