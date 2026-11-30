import type { Plan } from "@opfs-lsm/docstore";
import { createSignal } from "solid-js";
import { anyIssue, issueOf, pageOf, totalOf } from "./list.ts";
import type { Watch } from "./live.ts";
import { DEFAULT_FILTER, describe, type Filter, type Issue } from "./model.ts";
import { failed, post } from "./protocol.ts";
import { createIssue, detailOf, editIssue, writeIssues, type Draft, type Store } from "./store.ts";

/** A run of generated issues: the first ones into the empty database, or more beside the ones it holds. */
export type Generating = { readonly written: number; readonly count: number };

/**
 * A read the app times: the first page of a list and its total, from `from` until the store hands each over, before
 * it is drawn. Without a label it is the first list after the open.
 */
type Read = {
  readonly label: string | undefined;
  readonly from: number;
  plan?: Plan;
  rows?: { readonly n: number; readonly at: number };
  total?: { readonly n: number; readonly at: number };
};

/** `watch`, with `first` called on its first result. */
const firstOf =
  <T>(watch: Watch<T>, first: (value: T) => void): Watch<T> =>
  (next, error) => {
    let seen = false;
    return watch((value) => {
      if (!seen) first(value);
      seen = true;
      next(value);
    }, error);
  };

export type App = ReturnType<typeof createApp>;

/**
 * Everything the page does besides drawing: the filter and the open issue, the watches of the list, the writes and
 * the timings it posts. `opening` says when the database was asked to open and how long that took.
 */
export function createApp(store: Store, opening: { readonly from: number; readonly ms: number }) {
  const [filter, setFilter] = createSignal(DEFAULT_FILTER);
  const [opened, setOpened] = createSignal<string>();
  const [generating, setGenerating] = createSignal<Generating>();
  let read: Read | undefined = { label: undefined, from: opening.from };

  function landed(mine: Read) {
    if (read !== mine || !mine.rows) return;
    if (mine.label === undefined) {
      read = undefined;
      post({ type: "opened", ms: opening.ms, issues: mine.rows.n });
      if (mine.rows.n > 0) post({ type: "first-rows", ms: mine.rows.at - mine.from });
    } else if (mine.total && mine.plan) {
      read = undefined;
      post({ type: "filter", label: mine.label, plan: mine.plan, rowsMs: mine.rows.at - mine.from, total: mine.total.n, totalMs: mine.total.at - mine.from });
    }
  }

  return {
    filter,
    /** The id of the issue on the issue page, while the page is open. */
    opened,
    generating,

    /** Page `at` of the list under the filter. */
    page(at: number): Watch<Issue[]> {
      const query = pageOf(store.issues, filter(), at);
      const watch: Watch<Issue[]> = (next, error) => query.watch(next, error);
      const mine = read;
      if (at > 0 || !mine) return watch;
      mine.plan = query.explain().docs;
      return firstOf(watch, (rows) => {
        mine.rows = { n: rows.length, at: performance.now() };
        landed(mine);
      });
    },

    /** How many issues the list under the filter holds. */
    total(): Watch<number> {
      const query = totalOf(store.issues, filter());
      const watch: Watch<number> = (next, error) => query.watchCount(next, error);
      const mine = read;
      if (!mine) return watch;
      return firstOf(watch, (n) => {
        mine.total = { n, at: performance.now() };
        landed(mine);
      });
    },

    /** Whether the database holds no issue. */
    empty: (): Watch<boolean> => (next, error) => anyIssue(store.issues).watch((one) => next(one.length === 0), error),

    /** The issue `id`, or undefined once it is deleted. */
    issue: (id: string): Watch<Issue | undefined> => (next, error) => issueOf(store.issues, id).watch(([issue]) => next(issue), error),

    /** The issue's description and comments. */
    detail: (id: string) => detailOf(store, id),

    setFilter(patch: Partial<Filter>) {
      const next = { ...filter(), ...patch };
      read = { label: describe(next, filter()), from: performance.now() };
      setFilter(next);
    },

    open: (id: string) => void setOpened(id),
    close: () => void setOpened(undefined),

    edit(id: string, patch: Parameters<typeof editIssue>[2]) {
      editIssue(store, id, patch).catch(failed);
    },

    create(draft: Draft) {
      createIssue(store, crypto.randomUUID(), draft).catch(failed);
    },

    /** Writes `count` generated issues: the first ones into the empty database, or more beside the ones it holds. */
    async generate(count: number) {
      if (generating()) return;
      setGenerating({ written: 0, count });
      try {
        // The first issues are always the same ones. Later ones come from a seed of their own, so their ids are new.
        const empty = (await anyIssue(store.issues).first()) === undefined;
        const seed = empty ? 1 : crypto.getRandomValues(new Uint32Array(1))[0]! || 2;
        const { generateMs, writeMs } = await writeIssues(store, count, seed, (written) => {
          setGenerating({ written, count });
          post({ type: "progress", written, total: count });
        });
        post({ type: "generated", count, generateMs, writeMs });
      } finally {
        setGenerating(undefined);
      }
    },

    /** Deletes every issue. Other tabs then show an empty list. */
    destroy() {
      store.db.dangerousDestroy().then(() => {
        if (parent === window) location.reload();
        else post({ type: "deleted" });
      }, failed);
    },
  };
}
