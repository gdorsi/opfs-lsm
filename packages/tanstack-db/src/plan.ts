import type { IndexInfo, JsonDoc, Scalar } from "@opfs-lsm/docstore";
import { and, compileSingleRowExpression, toBooleanPredicate, type IR, type LoadSubsetOptions } from "@tanstack/db";

type BasicExpression<T = any> = IR.BasicExpression<T>;

/** One docstore query without its page fields: an index, the values of its first components, and one bound. */
export type DocstoreQuery = {
  readonly index: string;
  readonly eq: readonly Scalar[];
  readonly gt?: Scalar;
  readonly gte?: Scalar;
  readonly lt?: Scalar;
  readonly lte?: Scalar;
  readonly match?: string;
  readonly reverse?: boolean;
};

/**
 * TanStack's order of one path: values in index order, `reverse` for desc,
 * null and missing values first or last. Without `lexical`, strings compare
 * by a collation the index does not hold; other values still compare in
 * index order.
 */
export type Order = {
  readonly path: string;
  readonly reverse: boolean;
  readonly nulls: "first" | "last";
  readonly lexical: boolean;
};

/**
 * Where a read finds its rows. A plan may reach rows the `where` rejects,
 * never miss one it accepts: every row is filtered by the `where` after.
 *
 * - `ids`: the `where` pins `id`; read those documents.
 * - `ranges`: each query's rows. With `first`, only the first `limit` rows
 *   in `order` that pass the `where` are owed, so each range is read in
 *   pages until it has that many. If those rows hold a string the index
 *   cannot order, the ranges are read whole.
 * - `scan`: every document.
 */
export type Plan =
  | { readonly kind: "ids"; readonly ids: readonly string[] }
  | {
      readonly kind: "ranges";
      readonly ranges: readonly DocstoreQuery[];
      readonly first?: { readonly order: Order; readonly limit: number };
    }
  | { readonly kind: "scan" };

/** One read of a load: the rows `plan` reaches that pass `where`. */
type Read = { readonly where: BasicExpression<boolean> | undefined; readonly plan: Plan };

/** Past this many ranges, an index pins fewer of its components. */
export const MAX_RANGES = 64;

/**
 * The reads that serve one `loadSubset` request. A request with a cursor is
 * two reads: the first `limit` rows after the cursor, and every row tied with
 * it. The cursor replaces the offset. The reads and their `where`s depend on
 * `options` alone, so a later plan over other indexes keeps their positions.
 */
export function planLoad(options: LoadSubsetOptions, indexes: ReadonlyMap<string, IndexInfo>): Read[] {
  const { where, orderBy, cursor } = options;
  // `limit(Infinity)` is TanStack's way to show every row.
  const limit = options.limit === undefined || options.limit === Infinity ? undefined : options.limit + (cursor ? 0 : (options.offset ?? 0));
  if (!cursor) return [{ where, plan: planRead(where, orderBy?.[0], limit, indexes) }];
  const from = where ? and(where, cursor.whereFrom) : cursor.whereFrom;
  const current = where ? and(where, cursor.whereCurrent) : cursor.whereCurrent;
  return [
    { where: from, plan: planRead(from, orderBy?.[0], limit, indexes) },
    { where: current, plan: planRead(current, undefined, undefined, indexes) },
  ];
}

type Bound = { readonly value: Scalar; readonly inclusive: boolean };

/** What the top-level conjuncts of a `where` say about each dot path. Anything else is residual. */
type Facts = {
  /** eq and in: the values the path may hold. An empty list matches nothing. */
  readonly pins: Map<string, Scalar[]>;
  readonly lower: Map<string, Bound>;
  readonly upper: Map<string, Bound>;
  /** like and ilike: the words their patterns hold, per path. */
  readonly words: Map<string, string[]>;
};

function planRead(
  where: BasicExpression<boolean> | undefined,
  clause: IR.OrderByClause | undefined,
  limit: number | undefined,
  indexes: ReadonlyMap<string, IndexInfo>,
): Plan {
  const facts = factsOf(where);
  if ([...facts.pins.values()].some((values) => values.length === 0)) return { kind: "ranges", ranges: [] };
  const ids = facts.pins.get("id");
  if (ids) return { kind: "ids", ids: ids.filter((id): id is string => typeof id === "string" && isId(id)) };
  const order = limit === undefined ? undefined : orderOf(clause);
  if (order) {
    if (limit === 0) return { kind: "ranges", ranges: [] };
    const ordered = orderedRanges(facts, order, indexes);
    if (ordered) return { kind: "ranges", ranges: ordered, first: { order, limit: limit! } };
  }
  return unorderedRanges(facts, indexes) ?? { kind: "scan" };
}

function orderOf(clause: IR.OrderByClause | undefined): Order | undefined {
  if (!clause) return undefined;
  const path = pathOf(clause.expression);
  const { direction, nulls, stringSort } = clause.compareOptions;
  if (path === undefined) return undefined;
  return { path, reverse: direction === "desc", nulls, lexical: stringSort === "lexical" };
}

/**
 * Whether an index holds every document the `where` accepts. A sorted index that is not unique and a text index hold
 * every document, a missing field read as null. A unique index lacks a document without one of its fields, so it is
 * read only when the `where` pins each of them to a value or bounds it, which rejects those documents.
 */
const usable = (info: IndexInfo, facts: Facts) =>
  info.kind !== "multi" && (!info.unique || info.by.every((f) => facts.pins.has(f) || facts.lower.has(f) || facts.upper.has(f)));

function matchOf(info: IndexInfo, facts: Facts): string | undefined {
  const words = info.text === undefined ? undefined : facts.words.get(info.text);
  return words && words.length > 0 ? words.join(" ") : undefined;
}

/** How many leading components of `by` are pinned, keeping the product of their values within MAX_RANGES. */
function pinnedPrefix(by: readonly string[], facts: Facts, upTo: number): number {
  let k = 0;
  let product = 1;
  while (k < upTo) {
    const values = facts.pins.get(by[k]!);
    if (!values || product * values.length > MAX_RANGES) break;
    product *= values.length;
    k++;
  }
  return k;
}

function combos(by: readonly string[], k: number, facts: Facts): Scalar[][] {
  let out: Scalar[][] = [[]];
  for (let i = 0; i < k; i++) {
    const values = facts.pins.get(by[i]!)!;
    out = out.flatMap((prefix) => values.map((v) => [...prefix, v]));
  }
  return out;
}

type Choice = {
  readonly name: string;
  readonly info: IndexInfo;
  readonly k: number;
  readonly match: string | undefined;
  readonly score: readonly number[];
};

function best(choices: readonly Choice[]): Choice | undefined {
  let top: Choice | undefined;
  for (const c of choices) {
    if (!top || compareScores(c.score, top.score) > 0) top = c;
  }
  return top;
}

function compareScores(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
}

function boundsOn(path: string, facts: Facts): Pick<DocstoreQuery, "gt" | "gte" | "lt" | "lte"> {
  const lower = facts.lower.get(path);
  const upper = facts.upper.get(path);
  return {
    ...(lower && (lower.inclusive ? { gte: lower.value } : { gt: lower.value })),
    ...(upper && (upper.inclusive ? { lte: upper.value } : { lt: upper.value })),
  };
}

/**
 * An index whose `by` is [pinned fields..., order field, ...], with the
 * longest pinned prefix. One range per combination of pinned values (the
 * order path's own pins included), read in order and merged.
 *
 * The index puts null before every value. When TanStack wants nulls on the
 * other side, each range splits into its null rows and the rest, and the
 * merge puts them where TanStack does. A bound on the order path excludes
 * null rows, so it needs no split.
 */
function orderedRanges(facts: Facts, order: Order, indexes: ReadonlyMap<string, IndexInfo>): DocstoreQuery[] | undefined {
  const choices: Choice[] = [];
  for (const [name, info] of indexes) {
    if (!usable(info, facts)) continue;
    const at = info.by.indexOf(order.path);
    if (at < 0 || pinnedPrefix(info.by, facts, at) < at) continue;
    const own = facts.pins.get(order.path)?.length ?? 1;
    if (combos(info.by, at, facts).length * own > MAX_RANGES) continue;
    const match = matchOf(info, facts);
    choices.push({ name, info, k: at, match, score: [at, match === undefined ? 0 : 1, info.kind === "sorted" ? 1 : 0, -info.by.length] });
  }
  const choice = best(choices);
  if (!choice) return undefined;
  const { name, info, k, match } = choice;
  const base = (eq: readonly Scalar[]): DocstoreQuery => ({
    index: name,
    eq,
    ...(match !== undefined && { match }),
    ...(order.reverse && { reverse: true }),
  });
  const pinned = facts.pins.get(order.path);
  const bounds = boundsOn(order.path, facts);
  const bounded = Object.keys(bounds).length > 0;
  const nullsInIndexOrder = (order.nulls === "first") !== order.reverse;
  return combos(info.by, k, facts).flatMap((eq): DocstoreQuery[] => {
    if (pinned) return pinned.map((v) => base([...eq, v]));
    if (bounded) return [{ ...base(eq), ...bounds }];
    if (nullsInIndexOrder) return [base(eq)];
    return [base([...eq, null]), { ...base(eq), gt: null }];
  });
}

/**
 * The index with the longest pinned prefix, then a bound on the next component, then a text match, then the fewest
 * components left unpinned: an index the `where` pins whole reads only the rows it matches.
 */
function unorderedRanges(facts: Facts, indexes: ReadonlyMap<string, IndexInfo>): Plan | undefined {
  const choices: Choice[] = [];
  for (const [name, info] of indexes) {
    if (!usable(info, facts)) continue;
    const k = pinnedPrefix(info.by, facts, info.by.length);
    const next = info.by[k];
    const bounded = next !== undefined && (facts.lower.has(next) || facts.upper.has(next)) ? 1 : 0;
    const match = matchOf(info, facts);
    if (k === 0 && !bounded && match === undefined) continue;
    choices.push({ name, info, k, match, score: [k, bounded, match === undefined ? 0 : 1, -info.by.length, info.kind === "sorted" ? 1 : 0] });
  }
  const choice = best(choices);
  if (!choice) return undefined;
  const { name, info, k, match } = choice;
  const next = info.by[k];
  const bounds = next === undefined ? {} : boundsOn(next, facts);
  const ranges = combos(info.by, k, facts).map(
    (eq): DocstoreQuery => ({ index: name, eq, ...bounds, ...(match !== undefined && { match }) }),
  );
  return { kind: "ranges", ranges };
}

const FLIP: Record<string, string> = { eq: "eq", gt: "lt", gte: "lte", lt: "gt", lte: "gte" };

function factsOf(where: BasicExpression<boolean> | undefined): Facts {
  const facts: Facts = { pins: new Map(), lower: new Map(), upper: new Map(), words: new Map() };
  for (const c of conjuncts(where)) {
    if (c.type !== "func" || c.args.length !== 2) continue;
    let [left, right] = c.args as [BasicExpression, BasicExpression];
    let name = c.name;
    if (left.type === "val" && right.type === "ref" && name in FLIP) {
      [left, right] = [right, left];
      name = FLIP[name]!;
    }
    const path = pathOf(left);
    if (path === undefined || right.type !== "val") continue;
    const value: unknown = right.value;
    switch (name) {
      case "eq":
        if (pinnable(path, value)) pin(facts, path, [value]);
        break;
      case "in":
        if (Array.isArray(value)) {
          const present = value.filter((v) => v !== null && v !== undefined);
          if (present.every((v) => pinnable(path, v))) pin(facts, path, present);
        }
        break;
      case "gt":
      case "gte":
        if (isBound(value) && !facts.lower.has(path)) facts.lower.set(path, { value, inclusive: name === "gte" });
        break;
      case "lt":
      case "lte":
        if (isBound(value) && !facts.upper.has(path)) facts.upper.set(path, { value, inclusive: name === "lte" });
        break;
      case "like":
      case "ilike":
        if (typeof value === "string") facts.words.set(path, [...(facts.words.get(path) ?? []), ...wordsOf(value)]);
        break;
    }
  }
  return facts;
}

function pin(facts: Facts, path: string, values: readonly Scalar[]): void {
  const distinct = [...new Map(values.map((v) => [`${typeof v}:${String(v)}`, v])).values()];
  const had = facts.pins.get(path);
  facts.pins.set(path, had ? had.filter((v) => distinct.some((w) => w === v)) : distinct);
}

function conjuncts(where: BasicExpression<boolean> | undefined): BasicExpression<boolean>[] {
  if (!where) return [];
  if (where.type === "func" && where.name === "and") return where.args.flatMap((a) => conjuncts(a));
  return [where];
}

/**
 * The `where` as a predicate on stored documents. A conjunct on one of
 * TanStack's virtual `$` properties has no value in a stored document, so
 * it is left out and the predicate may keep more rows, never fewer.
 */
export function compile(where: BasicExpression<boolean> | undefined): (doc: JsonDoc) => boolean {
  const kept = conjuncts(where).filter((c) => !readsVirtual(c));
  if (kept.length === 0) return () => true;
  const evaluate = compileSingleRowExpression(kept.reduce((a, b) => and(a, b)));
  return (doc) => toBooleanPredicate(evaluate(doc));
}

function readsVirtual(e: BasicExpression): boolean {
  if (e.type === "func") return e.args.some(readsVirtual);
  return e.type === "ref" && isVirtual(ownPath(e));
}

/**
 * The dot path of a property ref, or undefined for anything an index cannot
 * name: other expressions, TanStack's virtual `$` properties, and segments
 * holding a dot.
 */
function pathOf(expression: BasicExpression): string | undefined {
  if (expression.type !== "ref") return undefined;
  const own = ownPath(expression);
  if (own.length === 0 || own.some((s) => s.includes(".")) || isVirtual(own)) return undefined;
  return own.join(".");
}

/** A ref's path inside its row, without the alias of the source it reads. */
function ownPath(ref: IR.PropRef): readonly string[] {
  const { path, sourceAlias } = ref;
  return sourceAlias !== undefined && path[0] === sourceAlias ? path.slice(1) : path;
}

/** Whether a path reads one of TanStack's virtual `$` properties. */
const isVirtual = (own: readonly string[]): boolean => own[0]?.startsWith("$") ?? false;

/**
 * docstore refuses a query whose key passes 8 KiB. A string this short
 * stays under it, at 3 bytes a unit, on an index of 8 fields. A longer one
 * is left to the filter.
 */
const MAX_STRING_UNITS = 256;

const utf8 = new TextEncoder();

/** An id a document can have. docstore refuses any other, and none is stored. */
const isId = (id: string): boolean => id !== "" && id.length <= 1024 && (id.length <= 341 || utf8.encode(id).length <= 1024);

/** An id pin becomes a lookup by id, so it takes a string of any length: `isId` drops what no document has. */
const pinnable = (path: string, v: unknown): v is Scalar => (path === "id" && typeof v === "string" ? v.isWellFormed() : isScalar(v));

/** A value docstore can put in an index key, and that a TanStack comparison does not treat as unknown. */
function isScalar(v: unknown): v is Scalar {
  if (typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  return typeof v === "string" && v.length <= MAX_STRING_UNITS && v.isWellFormed();
}

/**
 * The index orders strings by code point, TanStack by UTF-16 unit. The two
 * orders agree on any pair where one string has no unit from U+D800 up, so
 * such a string is a safe bound, and a window of such strings is in order.
 */
export const comparesAsUtf16 = (s: string): boolean => !/[\uD800-\uFFFF]/.test(s);

/** A scalar a range bound may hold: strings must compare in both orders alike. */
const isBound = (v: unknown): v is Scalar => isScalar(v) && (typeof v !== "string" || comparesAsUtf16(v));

/** docstore's word breaks, and σ and ς: a Σ lowercases to either by the letters around it, which a pattern does not hold. */
const NON_WORD = /[^\p{L}\p{M}\p{N}]+|[σς]/u;

/**
 * docstore's text words, cut at σ and ς. Each word of a like pattern occurs inside one word of every text the pattern matches.
 * A lowercase that composes with the mark after it (J̌ to ǰ) is left out: docstore would compose the word, which the text never holds.
 */
function wordsOf(text: string): string[] {
  return text
    .normalize("NFC")
    .toLowerCase()
    .split(NON_WORD)
    .filter((w) => w !== "" && w === w.normalize("NFC"));
}
