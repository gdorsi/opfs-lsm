import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import * as SQLite from "@journeyapps/wa-sqlite";
import SQLiteESMFactory from "@journeyapps/wa-sqlite/dist/wa-sqlite.mjs";
import { sqliteLive } from "../contenders/tanstack-live/sqlite.ts";
import { sqliteOnDemand } from "../contenders/tanstack-ondemand/sqlite.ts";
import { sqliteTracker } from "../contenders/tracker/sqlite.ts";
import { SCREENS, type LiveScreen } from "../core/families.ts";
import { TRACKER } from "../datasets/tracker/index.ts";
import type { TrackerSpec } from "../datasets/tracker/types.ts";
import { seedOf } from "../page/model.ts";
import { differ, picker } from "../workloads/goals-lib.ts";
import { checkQueries, ROWS } from "./ondemand-queries.ts";
import { tanstackWarnings } from "./tanstack-warnings.ts";

const CARD_JOINS = [
  "SEARCH u USING INDEX sqlite_autoindex_users_1 (id=?) LEFT-JOIN",
  "CORRELATED SCALAR SUBQUERY 1",
  "SEARCH il USING PRIMARY KEY (issueId=?)",
  "SEARCH l USING INDEX sqlite_autoindex_labels_1 (id=?)",
];
const PROJECT = "SEARCH p USING INDEX sqlite_autoindex_projects_1 (id=?)";
const THREAD_ISSUE = ["SEARCH p USING INDEX sqlite_autoindex_projects_2 (key=?)", "SEARCH i USING INDEX issues_number (projectId=? AND number=?)"];
const STATUS_PAGE = [PROJECT, "SEARCH i USING INDEX issues_project_status (projectId=? AND status=?)", ...CARD_JOINS];

/**
 * The plan of each goal's statements, in the order the goal runs them. SQLite has no statistics here, so a plan depends
 * on the schema alone, at every size. A sort shows as "USE TEMP B-TREE" and a table scan as "SCAN <table>" with no index.
 */
const PLANS: Record<keyof TrackerSpec, readonly string[]> = {
  statusCounts: ["SEARCH issues USING COVERING INDEX issues_project_status (projectId=?)"],
  statusPage: STATUS_PAGE,
  drainedPage: STATUS_PAGE,
  deepWindow: [PROJECT, "SEARCH i USING INDEX issues_number (projectId=?)"],
  issueThread: [
    ...THREAD_ISSUE,
    ...CARD_JOINS,
    "SEARCH c USING INDEX comments_issue (issueId=?)",
    "SCALAR SUBQUERY 1",
    ...THREAD_ISSUE,
    "SEARCH u USING INDEX sqlite_autoindex_users_1 (id=?)",
  ],
  triagePage: [PROJECT, "SEARCH i USING INDEX issues_triage (projectId=?)", "CORRELATED SCALAR SUBQUERY 1", "SEARCH c USING COVERING INDEX comments_issue (issueId=?)"],
  labelPage: [PROJECT, "SEARCH i USING INDEX issues_project_updated (projectId=?)", "SEARCH lab USING PRIMARY KEY (issueId=? AND labelId=?)", ...CARD_JOINS],
  myIssues: ["SEARCH i USING INDEX issues_assignee (assigneeId=?)", PROJECT, ...CARD_JOINS],
  recentActivity: ["SCAN i USING INDEX issues_updated", PROJECT, ...CARD_JOINS],
  // The one sort: 10 names by their count, which no index holds.
  assigneeLoad: ["SEARCH i USING COVERING INDEX issues_project_assignee (projectId=?)", "SEARCH u USING INDEX sqlite_autoindex_users_1 (id=?)", "USE TEMP B-TREE FOR ORDER BY"],
  search: [PROJECT, "SEARCH i USING INDEX issues_project_updated (projectId=?)"],
};

/** The SQLite build the contender's adapter ships to Chrome, in memory, with a log of the plan of each query. */
async function openMemory() {
  const wasmBinary = readFileSync(createRequire(import.meta.url).resolve("@tanstack/browser-db-sqlite-persistence/wa-sqlite.wasm"));
  const sqlite3 = SQLite.Factory(await SQLiteESMFactory({ wasmBinary }));
  const db = await sqlite3.open_v2(":memory:");
  const run = async <T>(text: string, params: readonly unknown[]) => {
    const rows: T[] = [];
    for await (const statement of sqlite3.statements(db, text)) {
      sqlite3.bind_collection(statement, params as SQLiteCompatibleType[]);
      const columns = sqlite3.column_names(statement);
      while ((await sqlite3.step(statement)) === SQLite.SQLITE_ROW) rows.push(Object.fromEntries(sqlite3.row(statement).map((v, i) => [columns[i], v])) as T);
    }
    return rows;
  };
  // One entry per query, in call order: a goal may start two statements in one task.
  const plans: string[][] = [];
  return {
    plans,
    async execute<T>(text: string, params: readonly unknown[] = []) {
      if (/^\s*(SELECT|WITH)\b/.test(text)) {
        const plan: string[] = [];
        plans.push(plan);
        plan.push(...(await run<{ detail: string }>(`EXPLAIN QUERY PLAN ${text}`, params)).map((r) => r.detail));
      }
      return run<T>(text, params);
    },
    close: () => sqlite3.close(db).then(() => {}),
  };
}

test("every tracker goal of the SQLite contender answers as the oracle and reads through its index, and every index it declares serves a goal", async () => {
  const database = await openMemory();
  const store = await sqliteTracker(database);
  const oracle = TRACKER.oracle();
  const history = TRACKER.history("tiny", 1);
  for (const tx of [...history.load, ...history.recent()]) {
    await store.apply(tx);
    oracle.apply(tx);
  }
  for (const goal of Object.keys(PLANS) as (keyof TrackerSpec)[]) {
    const ask = store.goals[goal] as (params: object) => Promise<unknown>;
    const want = oracle.goals[goal] as (params: object) => unknown;
    for (const binding of TRACKER.goals[goal].curate(oracle, picker(seedOf(1, goal)))) {
      database.plans.length = 0;
      assert.equal(differ((await ask(binding)) as never, want(binding) as never), undefined, `${goal} ${JSON.stringify(binding)}`);
      assert.deepEqual(database.plans.flat(), PLANS[goal], goal);
    }
  }
  // An index the schema declares has SQL; SQLite's own, for PRIMARY KEY and UNIQUE columns, has none.
  const declared = await database.execute<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL");
  const used = new Set(Object.values(PLANS).flatMap((lines) => lines.flatMap((l) => [...l.matchAll(/USING (?:COVERING )?INDEX (\S+)/g)].map((m) => m[1]))));
  assert.deepEqual(declared.map((i) => i.name).filter((n) => !used.has(n)), [], "declared indexes no goal reads");
  await database.close();
});

test("every index the tanstack-live SQLite contender declares serves a load, no load scans the issues, and TanStack DB warns of nothing", async () => {
  const warnings = await tanstackWarnings(async () => {
    const database = await openMemory();
    const store = await sqliteLive(database);
    const oracle = TRACKER.oracle();
    // The screens read no comments, so the workload leaves their events out.
    const history = [...TRACKER.history("tiny", 1).load].map((tx) => ({ ...tx, events: tx.events.filter((e) => e.entity !== "comments") }));
    const imports = history.filter((tx) => tx.kind === "import");
    for (const tx of imports) {
      await store.apply(tx);
      oracle.apply(tx);
    }
    const bindings = SCREENS.map((s) => [s, TRACKER.goals[s].curate(oracle, picker(seedOf(1, s)))[0]!] as const);
    database.plans.length = 0;
    const screens: LiveScreen[] = [];
    for (const [s, binding] of bindings) screens.push(await store.open(s, binding as never));
    for (const tx of history.slice(imports.length)) {
      await store.apply(tx);
      oracle.apply(tx);
    }
    bindings.forEach(([s, binding], k) => assert.equal(differ(screens[k]!.answer() as never, oracle.goals[s](binding as never) as never), undefined, s));
    for (const screen of screens) await screen.close();

    // The adapter's own indexes are named after their table; each one createIndex declares is named idx_c_….
    const declared = (await database.execute<{ name: string; table: string }>("SELECT name, tbl_name AS \"table\" FROM sqlite_master WHERE type = 'index'")).filter((i) => i.name.startsWith("idx_c_"));
    assert.equal(declared.length, 6, "projectId, assigneeId and updatedAt of issues; id of issues, users and projects");
    const lines = database.plans.flat();
    const used = new Set(lines.flatMap((l) => [...l.matchAll(/USING (?:COVERING )?INDEX (\S+)/g)].map((m) => m[1])));
    assert.deepEqual(declared.map((i) => i.name).filter((n) => !used.has(n)), [], "declared indexes no load uses");
    // TanStack names each collection's table by a hash: the issues' is the one with an index on projectId.
    const issues = declared.find((i) => i.name.includes("projecti"))!.table;
    assert.deepEqual(lines.filter((l) => l === `SCAN ${issues}`), [], "loads that scan every issue");
    await store.close();
  });
  assert.deepEqual(warnings, [], "TanStack DB warnings");
});

test("every load of the tanstack-ondemand SQLite contender answers exactly its rows, scans no table, every index it declares serves a load, and TanStack DB warns of nothing", async () => {
  const warnings = await tanstackWarnings(async () => {
    const database = await openMemory();
    const store = await sqliteOnDemand(database);
    await store.insertMany(ROWS);
    database.plans.length = 0;
    await checkQueries(store);
    const lines = database.plans.flat();
    const declared = (await database.execute<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'")).filter((i) => i.name.startsWith("idx_c_"));
    assert.equal(declared.length, 3, "owner, createdAt and id");
    const used = new Set(lines.flatMap((l) => [...l.matchAll(/USING (?:COVERING )?INDEX (\S+)/g)].map((m) => m[1])));
    assert.deepEqual(declared.map((i) => i.name).filter((n) => !used.has(n)), [], `declared indexes no load uses; plans: ${JSON.stringify(lines)}`);
    assert.deepEqual(lines.filter((l) => /^SCAN \S+$/.test(l)), [], "loads that scan every todo");
    await store.close();
  });
  assert.deepEqual(warnings, [], "TanStack DB warnings");
});
