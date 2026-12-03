import type { CollectionChange } from "./changes.js";
import { badQuery } from "./keys.js";
import { watchCount, watchDocs } from "./live.js";
import { planQuery, summarize, type Plan, type ReadPlan } from "./plan.js";
import { readCount, readDocs, type Compiled, type Reads } from "./run.js";
import type { At, Field, IndexInfo, JsonDoc, Scalar } from "./schema.js";
import { comparator, matcher, orderKey, parseWhere, type Dir, type QuerySpec } from "./where.js";

/** A value, or a list of the values the field can have. `null` also stands for a field the document lacks. */
type Equal<V> = V | null | readonly (V | null)[];

/**
 * What a field must hold: a value or a list of values, a range between
 * bounds of one type, or, on a string field, the words to find in it.
 */
export type Cond<V extends Scalar> =
  | Equal<V>
  | {
      readonly gt?: Exclude<V, null> | undefined;
      readonly gte?: Exclude<V, null> | undefined;
      readonly lt?: Exclude<V, null> | undefined;
      readonly lte?: Exclude<V, null> | undefined;
    }
  | (V extends string ? { readonly match: string | undefined } : never);

/** One condition per field or dot path, none when undefined. On an array field, the values one of its elements can have. */
export type Where<T> = {
  readonly [P in Field<T>]?: (At<T, P> extends readonly (infer E)[] ? Equal<E> : Cond<Extract<At<T, P>, Scalar>>) | undefined;
};

/**
 * A query of one collection: what to keep, in which order, and which part.
 * Building one reads nothing. Each method that builds returns a new query
 * and leaves this one as it is, so a page and its total can share a base.
 */
export interface Query<T extends JsonDoc> {
  /**
   * Also keep only the documents that fit `where`. A field named in two
   * calls keeps both conditions. Throws DocStoreError "query" for a
   * condition with no value, list, bound or `match`, `match` with a bound,
   * bounds of two types, or a value an index cannot hold.
   */
  where(where: Where<T>): Query<T>;
  /**
   * Order by a field, then by the fields of later calls, then by id. The id
   * order is descending only when every field is. Without it, id order.
   */
  orderBy(field: Field<T>, dir?: Dir): Query<T>;
  /** At most `n` documents: an integer of at least 0. */
  limit(n: number): Query<T>;
  /** Pass over the first `n` documents: an integer of at least 0. */
  offset(n: number): Query<T>;
  /** The documents, from one snapshot. */
  docs(): Promise<T[]>;
  /** The first document, or undefined. */
  first(): Promise<T | undefined>;
  /** How many documents fit `where`, whatever the order, `limit` and `offset`. */
  count(): Promise<number>;
  /**
   * `next` gets the documents after the first read, then each time they
   * change, never synchronously. A document whose stored JSON did not change
   * is the same object as in the result before. `error` gets what ended the
   * watch, a ClosedError when kv closed, and nothing is called after it.
   * Returns the function that stops every call, a read in flight included.
   */
  watch(next: (docs: T[]) => void, error?: (err: unknown) => void): () => void;
  /** As `watch`, for `count()`: `next` gets each count that differs from the one before. */
  watchCount(next: (n: number) => void, error?: (err: unknown) => void): () => void;
  /** How `docs` and `count` read: the index each picked, and whether it reads in order and only what it returns. */
  explain(): { readonly docs: Plan; readonly count: Plan };
}

/** What a query takes of its collection. */
export type Source = {
  readonly indexes: ReadonlyMap<string, IndexInfo>;
  /** A read of one snapshot. With `afterReads`, it starts after the reads asked with it, once none is in flight on the handle. */
  view<R>(body: (snap: Reads) => Promise<R>, afterReads?: boolean): Promise<R>;
  /** `changes`, through one listener for every watcher of the collection handle. */
  follow(listener: (event: CollectionChange<JsonDoc>) => void): () => void;
};

function whole(n: number, what: string): number {
  if (!Number.isInteger(n) || n < 0) badQuery(`${what} takes an integer of at least 0`);
  return n;
}

const NO_ORDER = orderKey([]);

/** The one implementation, over stored documents: the interface above carries the types an app sees. */
export class QueryImpl implements Query<JsonDoc> {
  constructor(
    private readonly source: Source,
    private readonly spec: QuerySpec = { where: [], order: [] },
  ) {}

  private with(change: Partial<QuerySpec>): QueryImpl {
    return new QueryImpl(this.source, { ...this.spec, ...change });
  }

  where(where: object): QueryImpl {
    return this.with({ where: [...this.spec.where, ...parseWhere(where)] });
  }

  orderBy(field: string, dir: Dir = "asc"): QueryImpl {
    if (typeof field !== "string" || (dir !== "asc" && dir !== "desc")) badQuery('orderBy takes a field, then "asc" or "desc"');
    return this.with({ order: [...this.spec.order, [field, dir]] });
  }

  limit(n: number): QueryImpl {
    return this.with({ limit: whole(n, "limit") });
  }

  offset(n: number): QueryImpl {
    return this.with({ offset: whole(n, "offset") });
  }

  private compiled(): Compiled {
    const order = orderKey(this.spec.order);
    return { spec: this.spec, plan: planQuery(this.spec, order, this.source.indexes, false), matches: matcher(this.spec.where), compare: comparator(order) };
  }

  private countPlan(): ReadPlan {
    return planQuery(this.spec, NO_ORDER, this.source.indexes, true);
  }

  docs(): Promise<JsonDoc[]> {
    const q = this.compiled();
    return this.source.view((snap) => readDocs(snap, q));
  }

  async first(): Promise<JsonDoc | undefined> {
    return (await this.limit(Math.min(this.spec.limit ?? 1, 1)).docs())[0];
  }

  count(): Promise<number> {
    const plan = this.countPlan();
    const matches = matcher(this.spec.where);
    return this.source.view((snap) => readCount(snap, plan, matches), true);
  }

  watch(next: (docs: JsonDoc[]) => void, error?: (err: unknown) => void): () => void {
    return watchDocs(this.source, this.compiled(), next, error);
  }

  watchCount(next: (n: number) => void, error?: (err: unknown) => void): () => void {
    return watchCount(this.source, this.countPlan(), matcher(this.spec.where), next, error);
  }

  explain(): { docs: Plan; count: Plan } {
    return { docs: summarize(this.compiled().plan), count: summarize(this.countPlan()) };
  }
}
