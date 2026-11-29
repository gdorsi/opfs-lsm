import type { Db } from "@opfs-lsm/kv";
import { watchList } from "../app/marks.ts";
import { PRIORITY_LABELS, STATUS_LABELS } from "../domain/model.ts";
import type { IssueFilter } from "../model/filter.ts";
import type { Linearlite } from "../model/index.ts";
import { record, report, type Kpi } from "./telemetry.ts";

/**
 * What the app and the docs site's home page, which frames it, post to each other (`site/.vitepress/theme/HomeDemo.vue`
 * reads them). Every time is in milliseconds. `opened` and `first-rows` start at the call that opens the database, once
 * kv's wasm module is loaded. `first-rows` and `filter` end when the list has drawn its rows.
 */
const SOURCE = "linearlite-demo";

type FromDemo =
  | { readonly type: "opened"; readonly ms: number; readonly issues: number }
  | { readonly type: "first-rows"; readonly ms: number }
  | { readonly type: "progress"; readonly written: number; readonly total: number }
  | { readonly type: "generated"; readonly count: number; readonly writeMs: number }
  | { readonly type: "filter"; readonly label: string; readonly rowsMs: number }
  | { readonly type: "deleted" }
  | { readonly type: "failed"; readonly message: string };

type ToDemo = { readonly type: "delete" };

/** The Everr event each message becomes. A message type with no entry fails the type check. */
const KPIS: { readonly [T in FromDemo["type"]]: ((message: Extract<FromDemo, { type: T }>) => Kpi) | null } = {
  opened: (m) => ({ name: "linearlite.open", ms: m.ms, attributes: { "linearlite.issues": m.issues } }),
  "first-rows": (m) => ({ name: "linearlite.first_rows", ms: m.ms, attributes: {} }),
  filter: (m) => ({ name: "linearlite.filter", ms: m.rowsMs, attributes: {} }),
  generated: (m) => ({ name: "linearlite.write", ms: m.writeMs, attributes: { "linearlite.count": m.count } }),
  progress: null,
  deleted: null,
  failed: null,
};

function post(message: FromDemo): void {
  const kpi = (KPIS[message.type] as ((message: FromDemo) => Kpi) | null)?.(message);
  if (kpi) record(kpi);
  if (parent !== window) parent.postMessage({ source: SOURCE, ...message }, location.origin);
}

export const failed = (err: unknown) => {
  console.error(err);
  report(err);
  post({ type: "failed", message: err instanceof Error ? err.message : String(err) });
};

const join = (codes: readonly number[], labels: readonly string[]) => codes.map((c) => labels[c]).join(", ");

function describe(filter: IssueFilter, before: IssueFilter): string {
  const parts: string[] = [];
  if (String(filter.status) !== String(before.status)) parts.push(filter.status.length ? `Status: ${join(filter.status, STATUS_LABELS)}` : "Status cleared");
  if (String(filter.priority) !== String(before.priority)) parts.push(filter.priority.length ? `Priority: ${join(filter.priority, PRIORITY_LABELS)}` : "Priority cleared");
  if (filter.q !== before.q) parts.push(filter.q ? `Search "${filter.q}"` : "Search cleared");
  if (filter.sort !== before.sort || filter.dir !== before.dir) parts.push(`Sorted by ${filter.sort}, ${filter.dir === "asc" ? "ascending" : "descending"}`);
  return parts.join(" · ");
}

/**
 * Tells the page how the app opened (`at` is when it began) and how its first sync goes: the issues it holds, then the
 * issues written as the sync brings them in. Times the list's first rows, and each filter after them. A `delete` from
 * the page destroys the database.
 */
export async function connect(app: Linearlite, db: Db, at: number, total: number): Promise<void> {
  // The page reads `first-rows` as a reopen or a return unless `opened` told it the app is writing, so it comes second.
  const announced = Promise.withResolvers<void>();
  let shown: { readonly filter: IssueFilter; readonly key: string } | undefined;
  let asked: { readonly key: string; readonly at: number } | undefined;
  watchList({
    asked(key) {
      if (asked?.key !== key) asked = { key, at: performance.now() };
    },
    shown(filter, key) {
      if (shown?.key === key) return;
      const before = shown;
      shown = { filter, key };
      if (!before) {
        const ms = performance.now() - at;
        return void announced.promise.then(() => post({ type: "first-rows", ms }));
      }
      if (asked?.key === key) post({ type: "filter", label: describe(filter, before.filter), rowsMs: performance.now() - asked.at });
    },
  });
  addEventListener("message", (e: MessageEvent<ToDemo & { source?: string }>) => {
    if (e.origin !== location.origin || e.data?.source !== SOURCE || e.data.type !== "delete") return;
    db.dangerousDestroy().then(() => post({ type: "deleted" }), failed);
  });
  const sync = app.collections.sync;
  await sync.toArrayWhenReady();
  const state = sync.get("sync");
  post({ type: "opened", ms: performance.now() - at, issues: state?.caughtUp.issues ? total : 0 });
  announced.resolve();
  if (state?.caughtUp.issues) return;
  const start = performance.now();
  const watch = sync.subscribeChanges(() => {
    const now = sync.get("sync");
    if (!now || now.head === 0) return;
    if (now.caughtUp.issues) {
      watch.unsubscribe();
      post({ type: "generated", count: total, writeMs: performance.now() - start });
    } else post({ type: "progress", written: Math.round((now.cursors.issues / now.head) * total), total });
  });
}
