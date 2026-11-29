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

/**
 * Where a run finds its documents.
 *
 * - `none`: no document can pass the `where`, or the limit is 0.
 * - `ids`: the `where` names the ids. Those rows are read, then filtered and sorted.
 * - `ranges`: `ranges` are read one after the other on `index`. Without an
 *   index they read the rows in id order, which is how a scan is expressed.
 */
export type ReadPlan =
  | { readonly kind: "none" }
  | { readonly kind: "ids"; readonly ids: readonly string[] }
  | {
      readonly kind: "ranges";
      readonly index?: Index;
      readonly ranges: readonly QueryInput[];
      readonly ordered: boolean;
      readonly exact: boolean;
    };

/** How a query reads, as `explain()` shows it. */
export type Plan =
  | { readonly kind: "none" }
  | { readonly kind: "ids"; readonly ids: readonly string[] }
  | { readonly kind: "scan" | "index"; readonly index?: string; readonly ranges: number; readonly ordered: boolean; readonly exact: boolean };

/** A query whose key passes 8 KiB is refused. A string this short stays under it on an index of 8 fields, and a longer one is left to the filter. */
const MAX_STRING_UNITS = 256;
const queryable = (v: Scalar): boolean => typeof v !== "string" || v.length <= MAX_STRING_UNITS;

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

type Candidate = Extract<ReadPlan, { kind: "ranges" }> & { readonly score: readonly number[] };

/**
 * How `index`, or the rows without one, would serve the query.
 *
 * The first k fields of `by` that the `where` pins become `eq`, and a band
 * on the next field becomes the bound. Within one index query, a pinned
 * field is constant when it has one value, and when it has several the
 * entries of its values are merged by the fields after `eq`, then id. So a
 * query yields the order (fields after `eq`, id). It is the order of the
 * result when the order fields, less those pinned to one value, are those
 * fields. When the order starts with pinned fields of several values, their
 * values split into one query per combination, read in the order of the
 * combinations.
 */
function candidate(index: Index | undefined, facts: Facts, order: OrderKey, wantsFirst: boolean, count: boolean): Candidate | undefined {
  const info = index?.info;
  const multi = info?.kind === "multi";
  const by = info ? info.by.map((field, i) => (multi && i === 0 ? field.slice(0, -2) : field)) : ["id"];
  const { pins, bands } = facts;

  // The index must hold every document the `where` accepts. A unique index lacks a document without one of its fields,
  // and a multi index one without an element: a value that is not null, or a range, on the field rejects those.
  const present = (field: string) => pins.get(field)?.values.every((v) => v !== null) ?? false;
  if (info?.unique && !by.every((field) => present(field) || bands.has(field))) return undefined;
  if (multi && !present(by[0]!)) return undefined;

  let k = 0;
  for (let product = 1; info && k < by.length; k++) {
    const values = pins.get(by[k]!)?.values.length;
    if (values === undefined || (info.unique && values > 1) || product * values > MAX_RANGES) break;
    product *= values;
  }
  const pinned = by.slice(0, k);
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

  const consumed = new Set([...pinned.map((field) => pins.get(field)!.from), ...(bound?.from ?? []), ...(words?.from ?? [])]);
  const exact = consumed.size === facts.clauses;
  // A count this index answers alone, from entries that are their key: no row is read, and a change tells whether it moves the count.
  const entries = count && exact && keyOnly(info);
  if (info && k === 0 && !bound && !words && !ordered && !entries) return undefined;

  // One query per combination of the values the order starts with, in that order. Every other pinned field keeps its list.
  let combos: Map<string, Scalar>[] = [new Map()];
  for (const field of ordered ? split : []) combos = combos.flatMap((c) => pins.get(field)!.values.map((v) => new Map(c).set(field, v)));
  if (desc) combos.reverse();
  const ranges = combos.map((combo): QueryInput => {
    const eq = pinned.map((field) => {
      const { values } = pins.get(field)!;
      return combo.has(field) ? combo.get(field)! : values.length === 1 ? values[0]! : values;
    });
    return {
      ...(index && { index: index.name }),
      ...(k > 0 && { eq }),
      ...(bound && boundsOf(bound)),
      ...(words && { match: words.words }),
      ...(desc && ordered && { reverse: true }),
    };
  });
  const n = [k, bound ? 1 : 0, words ? 1 : 0];
  const score = wantsFirst ? [+ordered, +exact, ...n, -by.length] : [+exact, ...n, +entries, +ordered, -by.length];
  return { kind: "ranges", ...(index && { index }), ranges, ordered, exact, score };
}

/**
 * The plan of a query whose documents come in `order`. With a limit, an
 * index that yields the order comes first, since the read then stops early.
 * A count and a query with no limit read every match, so the index that
 * reaches the fewest other documents comes first. A count that an index
 * answers alone counts its entries, so a count with no `where` reads an
 * index and not the rows.
 */
export function planQuery(spec: QuerySpec, order: OrderKey, indexes: ReadonlyMap<string, IndexInfo>, count: boolean): ReadPlan {
  const facts = factsOf(spec.where);
  if (facts.empty || (!count && spec.limit === 0)) return { kind: "none" };
  const ids = facts.pins.get("id");
  if (ids) return { kind: "ids", ids: ids.values.filter(isDocId) };
  const wantsFirst = spec.limit !== undefined && !count;
  let best = candidate(undefined, facts, order, wantsFirst, count)!;
  for (const [name, info] of indexes) {
    const c = candidate({ name, info }, facts, order, wantsFirst, count);
    if (c && higher(c.score, best.score)) best = c;
  }
  const { score: _, ...plan } = best;
  return plan;
}

function higher(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return false;
}

export function summarize(plan: ReadPlan): Plan {
  if (plan.kind !== "ranges") return plan;
  const { index, ordered, exact } = plan;
  return { kind: index ? "index" : "scan", ...(index && { index: index.name }), ranges: plan.ranges.length, ordered, exact };
}

/** Whether an index entry with these values lies in one of the ranges. A `match` is not checked: it can only narrow a range. */
export function entryInRanges(ranges: readonly QueryInput[], values: readonly Scalar[]): boolean {
  return ranges.some(({ eq = [], gt, gte, lt, lte }) => {
    const v = values[eq.length];
    return (
      eq.every((slot, i) => (Array.isArray(slot) ? slot : [slot]).some((s) => sameValue(s, values[i]))) &&
      (gt === undefined || compareValues(v, gt) > 0) &&
      (gte === undefined || compareValues(v, gte) >= 0) &&
      (lt === undefined || compareValues(v, lt) < 0) &&
      (lte === undefined || compareValues(v, lte) <= 0)
    );
  });
}

/** Whether a change can tell the entries a document had in this index: `before` reads only an index whose entries are their key. */
export function keyOnly(info: IndexInfo | undefined): info is IndexInfo {
  return info !== undefined && info.kind !== "text" && !info.unique && info.include === undefined;
}
