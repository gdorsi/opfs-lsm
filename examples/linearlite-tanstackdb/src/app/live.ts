import {
  createLiveQueryCollection,
  createLiveQueryObserver,
  isCollection,
  Query,
  type Collection,
  type Context,
  type InferResultType,
  type InitialQueryBuilder,
  type LiveQuerySnapshot,
  type NonSingleResult,
  type QueryBuilder,
  type SingleResult,
} from "@tanstack/db";
import { createMemo, createProjection, from, type Accessor } from "solid-js";

/**
 * `useLiveQuery` for Solid 2. `@tanstack/solid-db` still needs Solid 1, and its Solid 2 release is in
 * https://github.com/TanStack/db/pull/1728. This one has the same call and the same result, so the swap is the import:
 * `query()` returns the rows, and `query.isReady` is true once the first load has settled. The first load may still be
 * on its way when a screen reads the rows, and they are empty until it lands.
 *
 * The rows are a store, matched by `key` (`id`, unless the rows have another): a row that a change leaves unchanged
 * keeps its identity, and a row with one new field notifies only what reads that field. `@tanstack/solid-db` has no
 * `key` option, since it matches rows by the key of the live query's result.
 */
export type Live<Rows> = Accessor<Rows> & { readonly isReady: boolean };

/** A live query over the builder `query` runs. Signals it reads rebuild the query when they change. */
export function useLiveQuery<TContext extends Context>(
  query: (q: InitialQueryBuilder) => QueryBuilder<TContext>,
  options?: { readonly key?: string },
): Live<InferResultType<TContext>>;
/** The rows of a live query collection built elsewhere, such as a window the screen moves with `setWindow`. */
export function useLiveQuery<Row extends object>(collection: () => Collection<Row, any, any> & NonSingleResult, options?: { readonly key?: string }): Live<Row[]>;
export function useLiveQuery<Row extends object>(collection: () => Collection<Row, any, any> & SingleResult, options?: { readonly key?: string }): Live<Row | undefined>;
export function useLiveQuery(input: (q: InitialQueryBuilder) => unknown, { key = "id" }: { readonly key?: string } = {}): Live<unknown> {
  const collection = createMemo(() => {
    const built = input(new Query());
    // TanStack keeps an unwatched live query 5 s by default, loading rows and filtering every change for no one.
    const live = isCollection(built) ? built : createLiveQueryCollection({ query: built as QueryBuilder<Context>, gcTime: 1 });
    live.startSyncImmediate();
    return live;
  });

  // The observer is the contract TanStack's own adapters read a live query through. It is marked internal, so the
  // app pins `@tanstack/db` to one version. `from` closes the observer when the collection changes and when the owner
  // is disposed. It delivers what the observer emitted while subscribing without a loading frame, so a result is never
  // read before it exists.
  const snapshot = createMemo(() => {
    const live = collection();
    return from<LiveQuerySnapshot<object, string | number>>((next) => {
      const observer = createLiveQueryObserver(live, { mode: "wholesale" });
      const unsubscribe = observer.subscribe(() => next(observer.getSnapshot()));
      next(observer.getSnapshot());
      return () => {
        unsubscribe();
        observer.dispose();
      };
    });
  });

  const rows = createProjection<object[]>(() => {
    const { data } = snapshot();
    return Array.isArray(data) ? data : data ? [data] : [];
  }, [], { key });
  const single = createMemo(() => !Array.isArray(snapshot().data));
  const isReady = createMemo(() => snapshot().isReady);
  return Object.defineProperty(() => (single() ? rows[0] : rows), "isReady", { get: isReady }) as Live<unknown>;
}
