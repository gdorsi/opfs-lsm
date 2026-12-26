/*
 * From a query to index reads. Pure: the query and the collection's indexes
 * in, a plan out.
 *
 * What a run and a watcher rely on:
 * - A plan reaches every document the `where` accepts. An index is read only
 *   when it holds each of them: a sorted index that is not unique and a text
 *   index hold every document, and any other index is read only when the
 *   `where` rejects the documents it lacks. Each range is implied by the
 *   clauses it came from.
 * - `exact`: the plan reaches only documents the `where` accepts.
 * - `ordered`: the plan yields documents in the query's order.
 */
import { withoutArrayMark } from "./catalog.js";
import { isDocId, MAX_RANGES } from "./keys.js";
import { keyOnly, type IndexInfo, type QueryInput, type Scalar } from "./schema.js";
import { compareValues, sameValue, type Bound, type Clause, type OrderKey, type QuerySpec, type RangeType } from "./where.js";

type Index = readonly [name: string, info: IndexInfo];

/** Ranges of `index`, or of the rows in id order without one, which is how a scan is expressed. */
export type Ranges = {
  readonly kind: "ranges";
  readonly index: Index | undefined;
  /** The values of each of the first fields of the index. Undefined for a field the `where` leaves open: a run reads the values it has. */
  readonly eq: readonly (readonly Scalar[] | undefined)[];
  /** The slots of `eq` read one value at a time, in the query's order: one range per combination. One index query merges the lists of the others. */
  readonly split: readonly number[];
  /** What every range shares: the bound on the field after `eq`, the words and the direction. */
  readonly rest: Omit<QueryInput, "index">;
  readonly ordered: boolean;
  readonly exact: boolean;
  /**
   * The plan a run turns to, which leaves no field open. Of a plan with an
   * open field: when the values of its fields have more than MAX_RANGES
   * combinations. Of a read in order that filters: an index that yields no
   * order, when it holds fewer documents than the read has left.
   */
  readonly or?: Ranges;
};

/**
 * Where a run finds its documents.
 *
 * - `undefined`: no document can pass the `where`, or the limit is 0.
 * - `ids`: the `where` names the ids. Those rows are read, then filtered and sorted.
 * - `ranges`: its ranges are read one after the other.
 */
export type ReadPlan = undefined | { readonly kind: "ids"; readonly ids: readonly string[] } | Ranges;

/** How a read goes, as `explain()` shows it: `scan` reads the rows, `index` the entries of `index`. */
export type Plan =
  | { readonly kind: "none" }
  | { readonly kind: "ids"; readonly ids: readonly string[] }
  | ({ readonly kind: "scan" } & RangesPlan)
  | ({ readonly kind: "index"; readonly index: string; readonly each?: readonly string[] } & RangesPlan);

type RangesPlan = { readonly ranges: number; readonly ordered: boolean; readonly exact: boolean; readonly or?: Plan };

/** A query whose key passes 8 KiB is refused. A string this short stays under it on an index of 8 fields, and a longer one is left to the filter. */
const MAX_STRING_UNITS = 256;
export const queryable = (v: Scalar): boolean => typeof v !== "string" || v.length <= MAX_STRING_UNITS;

/** The values of one type between two bounds. */
type Band = [type: RangeType, lower: Bound | undefined, upper: Bound | undefined, from: number[]];

/** What the clauses say about each field, by dot path. `from` names the clauses a fact stands for. */
type Facts = readonly [
  pins: Map<string, readonly [values: readonly Scalar[], from: number]>,
  bands: Map<string, Band>,
  words: Map<string, readonly [words: string[], from: number[]]>,
  clauses: number,
  /** No document can pass every clause. */
  empty: boolean,
];

/** `band` with one more bound: the tighter of the two on that side. */
function tighten(band: Band, side: 1 | 2, next: Bound): void {
  const had = band[side];
  const c = had ? compareValues(next[0], had[0]) * (side === 1 ? 1 : -1) : 1;
  if (c > 0 || (c === 0 && !next[1])) band[side] = next;
}

function factsOf(where: readonly Clause[]): Facts {
  const pins = new Map<string, readonly [readonly Scalar[], number]>();
  const bands = new Map<string, Band>();
  const words = new Map<string, [string[], number[]]>();
  let empty = false;
  where.forEach((clause, i) => {
    const path = clause[1];
    if (clause[0] === 0) {
      const values = clause[2];
      if (values.length === 0) empty = true;
      // An array can hold a value of each of two lists, so two lists on one field do not intersect: the filter keeps the second.
      // An id may be any scalar: one no document has reads nothing.
      else if (!pins.has(path) && (path === "id" || values.every(queryable))) pins.set(path, [values, i]);
    } else if (clause[0] === 2) {
      const had = words.get(path);
      if (had) {
        had[0].push(...clause[2]);
        had[1].push(i);
      } else words.set(path, [[...clause[2]], [i]]);
    } else {
      const [, , type, lower, upper] = clause;
      let band = bands.get(path);
      if (!band) bands.set(path, (band = [type, undefined, undefined, []]));
      // Two types on one field, or an id that is no string, hold for nothing.
      if (band[0] !== type || (path === "id" && type !== "string")) empty = true;
      if (lower && queryable(lower[0])) tighten(band, 1, lower);
      if (upper && queryable(upper[0])) tighten(band, 2, upper);
      // A clause with a bound too long for a key is only partly in the band, so the filter still runs.
      if ((!lower || queryable(lower[0])) && (!upper || queryable(upper[0]))) band[3].push(i);
    }
  });
  for (const [, lower, upper] of bands.values()) {
    const c = lower && upper ? compareValues(lower[0], upper[0]) : -1;
    if (c > 0 || (c === 0 && !(lower![1] && upper![1]))) empty = true;
  }
  return [pins, bands, words, where.length, empty];
}

/** Where the values of each type lie in the index order: past the greatest value of the type before, short of the least of the type after. */
const EXTENT: Record<RangeType, readonly [Bound, Bound?]> = {
  boolean: [[false, true], [true, true]],
  number: [[true, false], ["", false]],
  string: [["", true]],
};

/** A band as an index range. An index holds every type in one order, so a side the query leaves open ends where the type does. */
function boundsOf([type, lower, upper]: Band): QueryInput {
  const from = lower ?? EXTENT[type][0];
  const to = upper ?? EXTENT[type][1];
  return { [from[1] ? "gte" : "gt"]: from[0], ...(to && { [to[1] ? "lte" : "lt"]: to[0] }) };
}

type Candidate = readonly [ranges: Ranges, open: number, first: readonly number[], every: readonly number[]];

/**
 * How the first `k` fields of `index`, or the rows without one, would serve
 * the query.
 *
 * Each of those fields takes the values the `where` pins it to, or stays
 * open, and a band on the next field becomes the bound. Within one index
 * query, a field is constant when it has one value, and when it has several
 * the entries of its values are merged by the fields after `eq`, then id. So
 * a query yields the order (fields after `eq`, id). It is the order of the
 * result when the order fields, less those pinned to one value, are those
 * fields. When the order starts with fields of `eq` that have several values,
 * their values split into one query per combination, read in the order of
 * the combinations.
 */
function candidate(index: Index | undefined, k: number, facts: Facts, [orderPaths, orderDesc]: OrderKey, count: boolean): Candidate | undefined {
  const info = index?.[1];
  const multi = info?.kind === "multi";
  const by = info ? info.by.map(withoutArrayMark) : ["id"];
  const [pins, bands, wordMap, clauses] = facts;

  // The index must hold every document the `where` accepts. A unique index lacks a document without one of its fields,
  // and a multi index one without an element: a value that is not null, or a range, on the field rejects those.
  const present = (field: string) => pins.get(field)?.[0].every((v) => v !== null) ?? false;
  if (info?.unique && !by.every((field) => present(field) || bands.has(field))) return undefined;
  if (multi && !present(by[0]!)) return undefined;

  const pinned = by.slice(0, k);
  const eq = pinned.map((field) => pins.get(field)?.[0]);
  const open = eq.filter((slot) => !slot).length;
  // A unique index takes one value per field: two of its entries equal after `eq` are two documents.
  if (eq.some((slot) => info!.unique && slot?.length !== 1) || eq.reduce((n, slot) => n * (slot?.length ?? 1), 1) > MAX_RANGES) return undefined;
  const bound = k < by.length ? bands.get(by[k]!) : undefined;
  const words = info?.kind === "text" ? wordMap.get(info.text) : undefined;

  // Only a field the index keeps as a scalar has one value across the documents a pin accepts: elsewhere an array passes too.
  const scalar = (field: string) => by.includes(field) && !(multi && field === by[0]);
  const constant = (field: string) => scalar(field) && pins.get(field)?.[0].length === 1;
  // `id` ends every order, and nothing after an `id` in the index orders anything.
  const fields = orderPaths.slice(0, -1).filter((field) => !constant(field));
  const split = fields.filter((field) => pinned.includes(field));
  const rest = by.slice(k);
  const idAt = rest.indexOf("id");
  const yields = (idAt < 0 ? rest : rest.slice(0, idAt)).filter((field) => !constant(field));
  const desc = orderDesc[0]!;
  const ordered =
    orderDesc.every((d) => d === desc) &&
    fields.every(scalar) &&
    fields.length === split.length + yields.length &&
    fields.every((field, i) => field === (i < split.length ? split[i] : yields[i - split.length]));

  const consumed = new Set([...pinned.flatMap((field) => pins.get(field)?.[1] ?? []), ...(bound?.[3] ?? []), ...(words?.[1] ?? [])]);
  const exact = consumed.size === clauses;
  // A count this index answers alone, from entries that are their key: no row is read, and a change tells whether it moves the count.
  const entries = count && exact && keyOnly(info);
  if (info && k === open && !bound && !words && !ordered && !entries) return undefined;
  // Fewer open fields come first, then open fields after the pinned ones, whose ranges lie together in the index.
  const every = [+exact, -open, eq.indexOf(undefined), k - open, bound ? 1 : 0, words ? 1 : 0, +entries, +ordered, -by.length];
  return [
    {
      kind: "ranges",
      index,
      eq,
      split: ordered ? split.map((field) => by.indexOf(field)) : [],
      rest: { ...(bound && boundsOf(bound)), ...(words && { match: words[0] }), ...(desc && ordered && { reverse: true }) },
      ordered,
      exact,
    },
    open,
    [+ordered, ...every],
    every,
  ];
}

/**
 * The index queries of a plan whose fields have the values `eq`: one per combination of the values of its split
 * fields, in the order of the combinations. Without `eq`, of a plan that leaves no field open.
 */
export function rangesOf({ index, eq: fixed, split, rest }: Ranges, eq = fixed as readonly (readonly Scalar[])[]): QueryInput[] {
  let combos = [eq];
  for (const i of split) combos = combos.flatMap((combo) => combo[i]!.map((v) => combo.with(i, [v])));
  if (rest.reverse) combos.reverse();
  return combos.map((combo) => ({ ...(index && { index: index[0] }), ...rest, ...(combo.length > 0 && { eq: combo.map((slot) => (slot.length === 1 ? slot[0]! : slot)) }) }));
}

/**
 * The plan of a query whose documents come in `order`. With a limit, an
 * index that yields the order comes first, since the read then stops early.
 * A count and a query with no limit read every match, so the index that
 * reaches the fewest other documents comes first. A count that an index
 * answers alone counts its entries, so a count with no `where` reads an
 * index and not the rows. A plan that leaves a field open comes after one
 * that is as ordered and as exact without it, and before any other.
 */
export function planQuery(spec: QuerySpec, order: OrderKey, indexes: ReadonlyMap<string, IndexInfo>, count: boolean): ReadPlan {
  const facts = factsOf(spec.where);
  if (facts[4] || (!count && spec.limit === 0)) return undefined;
  const ids = facts[0].get("id");
  if (ids) return { kind: "ids", ids: ids[0].filter(isDocId) };
  const all = [candidate(undefined, 0, facts, order, count)!];
  for (const index of indexes) {
    for (let k = 0; k <= index[1].by.length; k++) {
      const c = candidate(index, k, facts, order, count);
      if (c) all.push(c);
    }
  }
  const wantsFirst = spec.limit !== undefined && !count;
  const top = (from: readonly Candidate[], key: 2 | 3 = wantsFirst ? 2 : 3) => from.reduce((a, b) => (higher(b[key], a[key]) ? b : a));
  const fixed = all.filter((c) => !c[1]);
  let plan = top(fixed)[0];
  // A read in order that filters may leave for an index that narrows the read and yields no order: the one that holds
  // the fewest documents that do not pass.
  const others = fixed.filter((c) => c[0].index && !c[0].ordered);
  if (wantsFirst && plan.ordered && !plan.exact && others.length) plan = { ...plan, or: top(others, 3)[0] };
  const best = top(all);
  return best[1] ? { ...best[0], or: plan } : plan;
}

function higher(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return false;
}

export function summarize(plan: ReadPlan): Plan {
  if (!plan) return { kind: "none" };
  if (plan.kind === "ids") return plan;
  const { index, eq, split, ordered, exact, or } = plan;
  const ranges = split.reduce((n, i) => n * (eq[i]?.length ?? 1), 1);
  const rest = or && { or: summarize(or) };
  if (!index) return { kind: "scan", ranges, ordered, exact, ...rest };
  const each = index[1].by.filter((_, i) => i < eq.length && !eq[i]);
  return { kind: "index", index: index[0], ranges, ordered, exact, ...(each.length ? { each } : {}), ...rest };
}

/** Whether an index entry with these values lies in the ranges of the plan. A `match` is not checked: it can only narrow a range. */
export function entryInRanges({ eq, rest: { gt, gte, lt, lte } }: Ranges, values: readonly Scalar[]): boolean {
  const v = values[eq.length];
  return (
    eq.every((slot, i) => !slot || slot.some((s) => sameValue(s, values[i]))) &&
    (gt === undefined || compareValues(v, gt) > 0) &&
    (gte === undefined || compareValues(v, gte) >= 0) &&
    (lt === undefined || compareValues(v, lt) < 0) &&
    (lte === undefined || compareValues(v, lte) <= 0)
  );
}
