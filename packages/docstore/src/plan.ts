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
import { isDocId, MAX_RANGES } from "./keys.js";
import type { IndexInfo, QueryInput, Scalar } from "./schema.js";
import { compareValues, sameValue, type Bound, type Clause, type OrderKey, type QuerySpec, type RangeType } from "./where.js";

type Index = { readonly name: string; readonly info: IndexInfo };

/** Ranges of `index`, or of the rows in id order without one, which is how a scan is expressed. */
export type Ranges = {
  readonly kind: "ranges";
  readonly index?: Index;
  /** The values of each of the first fields of the index. Undefined for a field the `where` leaves open: a run reads the values it has. */
  readonly eq: readonly (readonly Scalar[] | undefined)[];
  /** The slots of `eq` read one value at a time, in the query's order: one range per combination. One index query merges the lists of the others. */
  readonly split: readonly number[];
  /** What every range shares: the index, the bound on the field after `eq`, the words and the direction. */
  readonly rest: QueryInput;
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
 * - `none`: no document can pass the `where`, or the limit is 0.
 * - `ids`: the `where` names the ids. Those rows are read, then filtered and sorted.
 * - `ranges`: its ranges are read one after the other.
 */
export type ReadPlan = { readonly kind: "none" } | { readonly kind: "ids"; readonly ids: readonly string[] } | Ranges;

/** How a read goes, as `explain()` shows it. */
export type Plan =
  | { readonly kind: "none" }
  | { readonly kind: "ids"; readonly ids: readonly string[] }
  | {
      readonly kind: "scan" | "index";
      readonly index?: string;
      readonly ranges: number;
      readonly ordered: boolean;
      readonly exact: boolean;
      readonly each?: readonly string[];
      readonly or?: Plan;
    };

const enum K {
  /** A query whose key passes 8 KiB is refused. A string this short stays under it on an index of 8 fields, and a longer one is left to the filter. */
  MAX_STRING_UNITS = 256,
}
export const queryable = (v: Scalar): boolean => typeof v !== "string" || v.length <= K.MAX_STRING_UNITS;

/** The values of one type between two bounds. */
type Band = { readonly type: RangeType; readonly lower?: Bound; readonly upper?: Bound; readonly from: readonly number[] };

/** What the clauses say about each field, by dot path. `from` names the clauses a fact stands for. */
type Facts = {
  readonly pins: Map<string, { readonly values: readonly Scalar[]; readonly from: number }>;
  readonly bands: Map<string, Band>;
  readonly words: Map<string, { readonly words: readonly string[]; readonly from: readonly number[] }>;
  readonly clauses: number;
  /** No document can pass. */
  readonly empty: boolean;
};

/** `band` with one more bound: the tighter of the two on that side. */
function tighten(band: Band, side: "lower" | "upper", next: Bound): Band {
  const had = band[side];
  const c = had ? compareValues(next.value, had.value) * (side === "lower" ? 1 : -1) : 1;
  return c > 0 || (c === 0 && !next.inclusive) ? { ...band, [side]: next } : band;
}

function factsOf(where: readonly Clause[]): Facts {
  const pins: Facts["pins"] = new Map();
  const bands: Facts["bands"] = new Map();
  const words: Facts["words"] = new Map();
  let empty = false;
  where.forEach((clause, i) => {
    const { path } = clause;
    if (clause.kind === "in") {
      if (clause.values.length === 0) empty = true;
      // An array can hold a value of each of two lists, so two lists on one field do not intersect: the filter keeps the second.
      // An id may be any scalar: one no document has reads nothing.
      else if (!pins.has(path) && (path === "id" || clause.values.every(queryable))) pins.set(path, { values: clause.values, from: i });
    } else if (clause.kind === "match") {
      const had = words.get(path);
      words.set(path, { words: [...(had?.words ?? []), ...clause.words], from: [...(had?.from ?? []), i] });
    } else {
      let band = bands.get(path) ?? { type: clause.type, from: [] };
      // Two types on one field, or an id that is no string, hold for nothing.
      if (band.type !== clause.type || (path === "id" && clause.type !== "string")) empty = true;
      const bounds = [clause.lower, clause.upper];
      bounds.forEach((bound, side) => {
        if (bound && queryable(bound.value)) band = tighten(band, side === 0 ? "lower" : "upper", bound);
      });
      // A clause with a bound too long for a key is only partly in the band, so the filter still runs.
      if (bounds.every((bound) => !bound || queryable(bound.value))) band = { ...band, from: [...band.from, i] };
      bands.set(path, band);
    }
  });
  for (const { lower, upper } of bands.values()) {
    const c = lower && upper ? compareValues(lower.value, upper.value) : -1;
    if (c > 0 || (c === 0 && !(lower!.inclusive && upper!.inclusive))) empty = true;
  }
  return { pins, bands, words, clauses: where.length, empty };
}

/** Where the values of each type lie in the index order: past the greatest value of the type before, short of the least of the type after. */
const EXTENT: Record<RangeType, { readonly lower: Bound; readonly upper?: Bound }> = {
  boolean: { lower: { value: false, inclusive: true }, upper: { value: true, inclusive: true } },
  number: { lower: { value: true, inclusive: false }, upper: { value: "", inclusive: false } },
  string: { lower: { value: "", inclusive: true } },
};

/** A band as an index range. An index holds every type in one order, so a side the query leaves open ends where the type does. */
function boundsOf({ type, lower, upper }: Band): QueryInput {
  const from = lower ?? EXTENT[type].lower;
  const to = upper ?? EXTENT[type].upper;
  return { [from.inclusive ? "gte" : "gt"]: from.value, ...(to && { [to.inclusive ? "lte" : "lt"]: to.value }) };
}

type Candidate = Ranges & { readonly open: number; readonly first: readonly number[]; readonly every: readonly number[] };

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
function candidate(index: Index | undefined, k: number, facts: Facts, order: OrderKey, count: boolean): Candidate | undefined {
  const info = index?.info;
  const multi = info?.kind === "multi";
  const by = info ? info.by.map((field, i) => (multi && i === 0 ? field.slice(0, -2) : field)) : ["id"];
  const { pins, bands } = facts;

  // The index must hold every document the `where` accepts. A unique index lacks a document without one of its fields,
  // and a multi index one without an element: a value that is not null, or a range, on the field rejects those.
  const present = (field: string) => pins.get(field)?.values.every((v) => v !== null) ?? false;
  if (info?.unique && !by.every((field) => present(field) || bands.has(field))) return undefined;
  if (multi && !present(by[0]!)) return undefined;

  const pinned = by.slice(0, k);
  const eq = pinned.map((field) => pins.get(field)?.values);
  const open = eq.filter((slot) => !slot).length;
  // A unique index takes one value per field: two of its entries equal after `eq` are two documents.
  if (eq.some((slot) => info!.unique && slot?.length !== 1) || eq.reduce((n, slot) => n * (slot?.length ?? 1), 1) > MAX_RANGES) return undefined;
  const bound = k < by.length ? bands.get(by[k]!) : undefined;
  const words = info?.text === undefined ? undefined : facts.words.get(info.text);

  // Only a field the index keeps as a scalar has one value across the documents a pin accepts: elsewhere an array passes too.
  const scalar = (field: string) => by.includes(field) && !(multi && field === by[0]);
  const constant = (field: string) => scalar(field) && pins.get(field)?.values.length === 1;
  // `id` ends every order, and nothing after an `id` in the index orders anything.
  const fields = order.paths.slice(0, -1).filter((field) => !constant(field));
  const split = fields.filter((field) => pinned.includes(field));
  const rest = by.slice(k);
  const yields = (rest.includes("id") ? rest.slice(0, rest.indexOf("id")) : rest).filter((field) => !constant(field));
  const desc = order.desc[0]!;
  const ordered =
    order.desc.every((d) => d === desc) &&
    fields.every(scalar) &&
    fields.length === split.length + yields.length &&
    fields.every((field, i) => field === [...split, ...yields][i]);

  const consumed = new Set([...pinned.flatMap((field) => pins.get(field)?.from ?? []), ...(bound?.from ?? []), ...(words?.from ?? [])]);
  const exact = consumed.size === facts.clauses;
  // A count this index answers alone, from entries that are their key: no row is read, and a change tells whether it moves the count.
  const entries = count && exact && keyOnly(info);
  if (info && k === open && !bound && !words && !ordered && !entries) return undefined;
  // Fewer open fields come first, then open fields after the pinned ones, whose ranges lie together in the index.
  const every = [+exact, -open, eq.indexOf(undefined), k - open, bound ? 1 : 0, words ? 1 : 0, +entries, +ordered, -by.length];
  return {
    kind: "ranges",
    ...(index && { index }),
    eq,
    split: ordered ? split.map((field) => by.indexOf(field)) : [],
    rest: { ...(index && { index: index.name }), ...(bound && boundsOf(bound)), ...(words && { match: words.words }), ...(desc && ordered && { reverse: true }) },
    ordered,
    exact,
    open,
    first: [+ordered, ...every],
    every,
  };
}

/**
 * The index queries of a plan whose fields have the values `eq`: one per combination of the values of its split
 * fields, in the order of the combinations. Without `eq`, of a plan that leaves no field open.
 */
export function rangesOf({ eq: fixed, split, rest }: Ranges, eq = fixed as readonly (readonly Scalar[])[]): QueryInput[] {
  let combos = [eq];
  for (const i of split) combos = combos.flatMap((combo) => combo[i]!.map((v) => combo.with(i, [v])));
  if (rest.reverse) combos.reverse();
  return combos.map((combo) => ({ ...rest, ...(combo.length > 0 && { eq: combo.map((slot) => (slot.length === 1 ? slot[0]! : slot)) }) }));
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
  if (facts.empty || (!count && spec.limit === 0)) return { kind: "none" };
  const ids = facts.pins.get("id");
  if (ids) return { kind: "ids", ids: ids.values.filter(isDocId) };
  const all = [candidate(undefined, 0, facts, order, count)!];
  for (const [name, info] of indexes) {
    for (let k = 0; k <= info.by.length; k++) {
      const c = candidate({ name, info }, k, facts, order, count);
      if (c) all.push(c);
    }
  }
  const wantsFirst = spec.limit !== undefined && !count;
  const top = (from: readonly Candidate[], key: "first" | "every" = wantsFirst ? "first" : "every") => from.reduce((a, b) => (higher(b[key], a[key]) ? b : a));
  const fixed = all.filter((c) => !c.open);
  let plan: Ranges = top(fixed);
  // A read in order that filters may leave for an index that narrows the read and yields no order: the one that holds
  // the fewest documents that do not pass.
  const others = fixed.filter((c) => c.index && !c.ordered);
  if (wantsFirst && plan.ordered && !plan.exact && others.length) plan = { ...plan, or: top(others, "every") };
  const best = top(all);
  return best.open ? { ...best, or: plan } : plan;
}

function higher(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return false;
}

export function summarize(plan: ReadPlan): Plan {
  if (plan.kind !== "ranges") return plan;
  const { index, eq, split, ordered, exact, or } = plan;
  const each = index?.info.by.filter((_, i) => i < eq.length && !eq[i]);
  return {
    kind: index ? "index" : "scan",
    ...(index && { index: index.name }),
    ranges: split.reduce((n, i) => n * (eq[i]?.length ?? 1), 1),
    ordered,
    exact,
    ...(each?.length ? { each } : {}),
    ...(or && { or: summarize(or) }),
  };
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

/** Whether a change can tell the entries a document had in this index: `before` reads only an index whose entries are their key. */
export function keyOnly(info: IndexInfo | undefined): info is IndexInfo {
  return info !== undefined && info.kind !== "text" && !info.unique && info.include === undefined;
}
