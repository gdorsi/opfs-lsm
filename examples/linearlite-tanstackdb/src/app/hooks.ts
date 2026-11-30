import { createEffect, createMemo, createSignal, untrack, type Accessor } from "solid-js";
import type { Issue, StatusCode } from "../domain/model.ts";
import type { StatusCounts, Unsubscribe } from "../model/backend.ts";
import type { IssueFilter } from "../model/filter.ts";
import { located, place, TOP, windowOf, type Placement } from "../model/list.ts";
import { bodyOf, commentsOf, issueById, syncRow, windowQuery, type ListWindow } from "../model/query.ts";
import { pressureOf, syncStatus, type Pressure, type SyncStatus } from "../model/sync.ts";
import { threadOf, type Thread } from "../model/thread.ts";
import { useLiveQuery } from "./live.ts";
import { model } from "./open.ts";

const COLUMN_PAGE = 50;

/** The filter without its sort, which a count does not depend on: it is the same object until another field changes. */
function countedUnder(filter: Accessor<IssueFilter>): Accessor<IssueFilter> {
  const key = ({ status, priority, q }: IssueFilter) => JSON.stringify([status, priority, q]);
  return createMemo(filter, { equals: (a, b) => key(a) === key(b) });
}

/** What a backend watch last emitted for `source`, undefined until it emits. No source, no watch. */
function watched<S extends object, T>(source: Accessor<S | undefined>, watch: (source: S, emit: (value: T) => void) => Unsubscribe): Accessor<T | undefined> {
  const [seen, setSeen] = createSignal<{ readonly source: S; readonly value: T }>();
  createEffect(source, (source) => (source === undefined ? undefined : watch(source, (value) => setSeen({ source, value }))));
  return () => (seen()?.source === source() ? seen()?.value : undefined);
}

/**
 * A live query over `issues` under `filter` that holds one window of its rows. It is built once per filter and anchor,
 * and the window moves in it with `setWindow`: a new live query would load the rows above the window again.
 */
function useWindow(filter: Accessor<IssueFilter>, window: Accessor<ListWindow>, status?: StatusCode) {
  const { issues } = model().collections;
  const from = createMemo(() => window().from);
  const live = createMemo(() => windowQuery(issues, filter(), { ...untrack(window), from: from() }, status));
  createEffect(
    () => [live(), window().offset, window().limit] as const,
    ([collection, offset, limit]) => {
      const now = collection.utils.getWindow();
      if (now?.offset !== offset || now.limit !== limit) void collection.utils.setWindow({ offset, limit });
    },
  );
  return useLiveQuery(live);
}

/**
 * The list under `filter` from row `offset` on, and its total, which is undefined until counted. `setRange` asks for
 * other rows; a window deep in the list starts a live query at a sort value instead of loading every row above it.
 */
export function useIssueList(filter: Accessor<IssueFilter>) {
  const { index } = model();
  const key = createMemo(() => JSON.stringify(filter()));
  const anchoring = createMemo(() => index.anchor(filter()));
  const [state, setState] = createSignal<{ readonly key: string; readonly placement: Placement }>({ key: "", placement: TOP });
  const placement = createMemo(() => (state().key === key() ? state().placement : TOP));
  const anchor = createMemo(() => placement().anchor);
  const anchored = createMemo(() => (anchor() ? { anchoring: anchoring()!, value: anchor()!.value } : undefined), {
    equals: (a, b) => a?.anchoring === b?.anchoring && a?.value === b?.value,
  });
  const counted = watched(anchored, ({ anchoring, value }, emit: (base: number) => void) => anchoring.watchBase(value, emit));
  const base = () => (anchor() ? (counted() ?? anchor()!.base) : 0);
  const total = watched(countedUnder(filter), (filter, emit: (total: number) => void) => index.watchTotal(filter, emit));
  const rows = useWindow(filter, () => windowOf(placement()));

  let asked = 0;
  const setRange = (from: number, to: number) => {
    const ask = ++asked;
    // A screen calls this from an effect, which tracks nothing of what the call reads.
    const { at, locating, step } = untrack(() => ({
      at: key(),
      locating: anchoring(),
      step: place(placement(), from, to, { canAnchor: anchoring() !== undefined, base: base() }),
    }));
    const show = (next: (current: Placement) => Placement) =>
      setState((s) => {
        const current = s.key === at ? s.placement : TOP;
        const placed = next(current);
        return placed === current && s.key === at ? s : { key: at, placement: placed };
      });
    if (step.kind === "placed") return show(() => step.placement);
    locating!.locate(step.row).then(
      (found) => ask === asked && show((current) => located(current, step, found)),
      (err: unknown) => {
        console.warn("linearlite could not locate a row, loading the list from the top", err);
        if (ask === asked) show((current) => located(current, step, undefined));
      },
    );
  };

  return {
    get rows(): readonly Issue[] {
      return rows();
    },
    get offset() {
      return base() + placement().offset;
    },
    get total() {
      return total();
    },
    setRange,
  };
}

/** A board column: the issues with `status` under `filter`, in board order, a page at a time. */
export function useBoardColumn(status: StatusCode, filter: Accessor<IssueFilter>) {
  const counted = countedUnder(filter);
  const [shown, setShown] = createSignal<{ readonly filter?: IssueFilter; readonly pages: number }>({ pages: 1 });
  const pages = () => (shown().filter === counted() ? shown().pages : 1);
  // A page more than the screen shows tells whether another page follows.
  // The board's order is its own, so a sort change keeps the column's live query.
  const loaded = useWindow(counted, () => ({ offset: 0, limit: pages() * COLUMN_PAGE + 1 }), status);
  const rows = createMemo(() => loaded().slice(0, pages() * COLUMN_PAGE));
  return {
    get rows(): readonly Issue[] {
      return rows();
    },
    get hasMore() {
      return loaded().length > pages() * COLUMN_PAGE;
    },
    showMore: () => setShown({ filter: counted(), pages: pages() + 1 }),
  };
}

/** Live issues under `filter` per status code; undefined until counted. */
export function useStatusCounts(filter: Accessor<IssueFilter>): Accessor<StatusCounts | undefined> {
  return watched(countedUnder(filter), (filter, emit: (counts: StatusCounts) => void) => model().index.watchCounts(filter, emit));
}

/** The issue as its live query reads it, or as the collection holds it, tombstone included, until that query is ready. */
export function useIssue(id: Accessor<string>): Accessor<Issue | undefined> {
  const { issues } = model().collections;
  const live = useLiveQuery((q) => issueById(issues, id())(q));
  return () => live() ?? issues.get(id());
}

/** The description and comments of issue `id`, from kv. A thread this replica lacks is fetched until the server answers. */
export function useIssueThread(id: Accessor<string>): Accessor<Thread> {
  const { collections, sync } = model();
  const body = useLiveQuery((q) => bodyOf(collections.bodies, id())(q));
  const comments = useLiveQuery((q) => commentsOf(collections.comments, id())(q), { key: "key" });
  const absent = createMemo(() => body.isReady && body() === undefined);
  const [answered, setAnswered] = createSignal<string>();
  createEffect(
    () => [id(), absent()] as const,
    ([id, absent]) => (absent ? sync.loadThread(id, () => setAnswered(id)) : undefined),
  );
  return createMemo(() => threadOf({ data: body(), isReady: body.isReady }, { data: comments(), isReady: comments.isReady }, answered() === id()));
}

/** Loads the bodies and comments of the issues on screen, once `ids` has held still for a moment. */
export function usePreloadDetails(ids: Accessor<readonly string[]>): void {
  const key = createMemo(() => ids().join(",")); // ids are [A-Za-z0-9_-]
  createEffect(key, (key) => {
    const leave = new AbortController();
    void model().sync.preload(key === "" ? [] : key.split(","), leave.signal);
    return () => leave.abort();
  });
}

export function useSyncStatus(): Accessor<SyncStatus> {
  const { collections, sync } = model();
  const state = useLiveQuery((q) => syncRow(collections.sync)(q));
  const issues = useLiveQuery(() => sync.outbox.issues);
  const unsent = useUnsent();
  return () => syncStatus(state(), issues().length + unsent());
}

export function usePressure(): Accessor<Pressure> {
  const state = useLiveQuery((q) => syncRow(model().collections.sync)(q));
  const unsent = useUnsent();
  return () => pressureOf(state(), unsent());
}

/** The count of bodies and comments with unsent edits. */
function useUnsent(): Accessor<number> {
  const { outbox } = model().sync;
  const bodies = useLiveQuery(() => outbox.bodies);
  const comments = useLiveQuery(() => outbox.comments);
  return () => bodies().length + comments().length;
}
