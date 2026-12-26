/**
 * Random documents and random `where` queries over every kind of index, and
 * what each query must return: a filter and a sort over every document,
 * written from the README ("Queries") and not from src/.
 */
import fc from "fast-check";
import { collection, type Collection, type CollectionDecl, type Query } from "../src/index.js";
import type { Json, Scalar } from "../src/schema.js";
import { compareScalar } from "./order.js";

/** Fields of every type an index orders, each of which a document may lack. `x` has no index and holds any JSON. */
export type Row = {
  id: string;
  a?: Scalar;
  b?: Scalar;
  c?: number | null;
  u?: string | null;
  t?: string | null;
  n?: { m?: Scalar };
  tags?: Scalar[];
  x?: Json;
};

export const rowsDef = collection<Row>()
  .index("byA", "a")
  .index("byAB", ["a", "b"])
  .index("byBC", ["b", "c"])
  .index("byCBA", ["c", "b", "a"])
  .index("byNested", "n.m")
  .unique("byU", "u")
  .unique("byUA", ["u", "a"])
  .text("search", ["c", "a"], "t")
  .index("byTag", ["tags[]", "b"])
  .index("covered", ["b", "a"], { include: ["t"] });

export type Rows = Collection<Row, (typeof rowsDef)["indexes"]>;
export type RowIndex = keyof (typeof rowsDef)["indexes"];

/** What `rowsDefWith` redefines each index to: one of the same name and kind over other fields, which any `Row` fits. */
const REDEFINED = collection<Row>()
  .index("byA", "b")
  .index("byAB", ["b", "a"])
  .index("byBC", ["c", "b"])
  .index("byCBA", ["a", "b", "c"])
  .index("byNested", "a")
  .unique("byU", ["u", "b"])
  .unique("byUA", "u")
  .text("search", ["a", "c"], "t")
  .index("byTag", ["tags[]", "a"])
  .index("covered", ["a", "b"], { include: ["t"] }).indexes;

export type IndexFates = { readonly [N in RowIndex]?: "dropped" | "redefined" };

/** `rowsDef` as another version of the app declares it. */
export function rowsDefWith(fates: IndexFates): CollectionDecl<Row, any> {
  const indexes = Object.entries(rowsDef.indexes).filter(([name]) => fates[name as RowIndex] !== "dropped");
  return { ...rowsDef, indexes: Object.fromEntries(indexes.map(([name, options]) => [name, fates[name as RowIndex] === "redefined" ? REDEFINED[name as RowIndex] : options])) };
}

/** U+FFFF sorts before U+1F600 by code point and after it by UTF-16 unit. */
const SCALARS: Scalar[] = [null, false, true, -1, 0, 1, 1.5, 2, "", "a", "b", "é", "￿", "\u{1F600}"];
const scalar = fc.constantFrom(...SCALARS);
const small: fc.Arbitrary<number | null> = fc.constantFrom(null, 0, 1, 2, 3);
const WORDS = ["fix", "Login", "page", "ΟΔΟΣ", "café", "café", "e", "x_y", "50%", "İstanbul", "J̌", "a b"];
const text: fc.Arbitrary<string | null> = fc.oneof(
  { weight: 1, arbitrary: fc.constant(null) },
  { weight: 6, arbitrary: fc.array(fc.constantFrom(...WORDS), { maxLength: 3 }).map((w) => w.join(" ")) },
);
const anything: fc.Arbitrary<Json> = fc.oneof(
  { weight: 4, arbitrary: scalar },
  { weight: 2, arbitrary: fc.array(scalar, { maxLength: 3 }) },
  { weight: 1, arbitrary: fc.constantFrom<Json>({ k: 1 }, [["a"]], [{ k: 1 }, "a"], "fix login") },
);

const IDS = Array.from({ length: 24 }, (_, i) => `r${String(i).padStart(2, "0")}`);
export const anyId = fc.constantFrom(...IDS);

/** A document may lack any field but `id`. Its unique value is its own, or missing, and only the first id may hold null. */
export const rowArb = (id: fc.Arbitrary<string> = anyId): fc.Arbitrary<Row> =>
  fc
    .record(
      {
        id,
        a: scalar,
        b: scalar,
        c: small,
        t: text,
        n: fc.record({ m: scalar }, { requiredKeys: [], noNullPrototype: true }),
        tags: fc.oneof(fc.array(scalar, { maxLength: 3 }), scalar as fc.Arbitrary<never>),
        x: anything,
        unique: fc.constantFrom("own", "own", "missing", "null"),
      },
      { requiredKeys: ["id", "unique"], noNullPrototype: true },
    )
    .map(({ unique, ...row }): Row => {
      if (unique === "missing") return row;
      return { ...row, u: unique === "null" && row.id === IDS[0] ? null : `u-${row.id}` };
    });

/** Fields an update sets. `m` stands for `n.m`. */
export type Patch = { a?: Scalar; b?: Scalar; c?: number | null; t?: string | null; x?: Json; m?: Scalar; tags?: Scalar[] };
export const patchArb: fc.Arbitrary<Patch> = fc.record(
  { a: scalar, b: scalar, c: small, t: text, x: anything, m: scalar, tags: fc.array(scalar, { maxLength: 3 }) },
  { requiredKeys: [], noNullPrototype: true },
);

export function patched(row: Row, { m, ...fields }: Patch): Row {
  return { ...row, ...fields, ...(m !== undefined && { n: { m } }) };
}

/** Rows with distinct ids: any number up to `max`, since a read takes a second page only past the few documents of its first. */
export const rowsArb = (max: number): fc.Arbitrary<Row[]> =>
  fc.uniqueArray(anyId, { maxLength: max, size: "max" }).chain((ids) => (ids.length === 0 ? fc.constant([]) : fc.tuple(...ids.map((id) => rowArb(fc.constant(id))))));

type Field = "a" | "b" | "c" | "u" | "t" | "x" | "id" | "n.m" | "tags";
const FIELDS: Field[] = ["a", "b", "c", "u", "t", "x", "id", "n.m", "tags"];
type Bounds = { gt?: Scalar; gte?: Scalar; lt?: Scalar; lte?: Scalar };

/** A condition as data, so that fast-check can print and shrink it. */
export type Cond =
  | { readonly field: Field; readonly eq: Scalar }
  | { readonly field: Field; readonly in: readonly Scalar[] }
  | { readonly field: Field; readonly range: Bounds }
  | { readonly field: Field; readonly match: string };

/** Each condition is one `where` call, so a field can be named twice. */
export type Spec = {
  readonly where: readonly Cond[];
  readonly orderBy: readonly { readonly field: Field; readonly desc: boolean }[];
  readonly offset: number | undefined;
  readonly limit: number | undefined;
};

const value = (field: Field): fc.Arbitrary<Scalar> =>
  field === "id"
    ? fc.oneof(anyId, fc.constantFrom<Scalar>("", "r1", null, 5))
    : field === "u"
      ? fc.oneof(anyId.map((id) => `u-${id}`), scalar)
      : field === "t"
        ? fc.oneof(text, scalar)
        : scalar;

/** Bounds of one type, as a range takes them: an id and a unique value among their own strings. */
const rangeArb = (field: Field): fc.Arbitrary<Bounds> => {
  const strings = field === "id" ? IDS : field === "u" ? IDS.map((id) => `u-${id}`) : ["", "a", "b", "é", "￿", "\u{1F600}"];
  const pool = fc.constantFrom<Scalar[]>([false, true], [-1, 0, 1, 1.5, 2], strings).chain((values) => fc.constantFrom(...values));
  return fc
    .tuple(pool, fc.constantFrom("gt", "gte", undefined), fc.constantFrom("lt", "lte", undefined))
    .chain(([first, lower, upper]) =>
      fc.constantFrom(...SCALARS.concat(strings).filter((v) => typeof v === typeof first)).map((second): Bounds => {
        return lower || upper ? { ...(lower && { [lower]: first }), ...(upper && { [upper]: second }) } : { gte: first };
      }),
    );
};

/** Whole words, parts of words a text index finds inside one (next to a combining mark, in another case, around a sigma), and no word at all. */
const pattern = fc.oneof(
  fc.array(fc.constantFrom("fix", "LOG", "og", "pag", "ΟΔΟΣ", "οδοσ", "é", "e", "caf", "x", "50", "İ", "J̌", "ǰ", " ", "%"), { maxLength: 3 }).map((p) => p.join(" ")),
  fc.constantFrom(...WORDS),
  fc.constantFrom("E", "cafe", "LO", "σ", "ς", "Σ", "ο", "i", "y", "5", "a", "b", "", " - "),
);

const condOn = (field: fc.Arbitrary<Field>): fc.Arbitrary<Cond> =>
  field.chain((f) =>
    fc.oneof(
      { weight: 4, arbitrary: value(f).map((eq): Cond => ({ field: f, eq })) },
      { weight: 2, arbitrary: fc.array(value(f), { maxLength: 4 }).map((values): Cond => ({ field: f, in: values })) },
      { weight: 3, arbitrary: rangeArb(f).map((range): Cond => ({ field: f, range })) },
    ),
  );
const condArb: fc.Arbitrary<Cond> = fc.oneof(
  { weight: 8, arbitrary: condOn(fc.constantFrom(...FIELDS)) },
  { weight: 2, arbitrary: fc.record({ field: fc.constantFrom<Field>("t", "t", "t", "x", "a"), match: pattern }) },
);

/** Small windows, so that a result is often full and often starts past rows a write can change. */
const window = {
  offset: fc.option(fc.integer({ min: 0, max: 4 }), { nil: undefined, freq: 3 }),
  limit: fc.option(fc.oneof({ weight: 1, arbitrary: fc.constant(0) }, { weight: 12, arbitrary: fc.integer({ min: 1, max: 6 }) }), { nil: undefined, freq: 3 }),
};

const anySpec: fc.Arbitrary<Spec> = fc.record({
  where: fc.array(condArb, { maxLength: 3 }),
  orderBy: fc.array(fc.record({ field: fc.constantFrom(...FIELDS), desc: fc.boolean() }), { maxLength: 3 }),
  ...window,
});

/** A query cut to an index: its first fields pinned or left open, a bound on the next, a search on a text index, and an order the index can yield. */
const indexedSpec: fc.Arbitrary<Spec> = fc
  .record({
    by: fc.constantFrom<readonly Field[]>(["a"], ["a", "b"], ["b", "c"], ["c", "b", "a"], ["n.m"], ["u"], ["u", "a"], ["c", "a"], ["tags", "b"], ["b", "a"]),
    pinned: fc.integer({ min: 0, max: 3 }),
    open: fc.array(fc.constantFrom(false, false, true), { minLength: 3, maxLength: 3 }),
    desc: fc.boolean(),
    orderSeed: fc.array(fc.nat(), { minLength: 3, maxLength: 3 }),
    bounded: fc.boolean(),
    search: fc.option(pattern, { nil: undefined, freq: 4 }),
    extra: fc.array(condArb, { maxLength: 1 }),
  })
  .chain(({ by, pinned, open, desc, orderSeed, bounded, search, extra }) => {
    const k = Math.min(pinned, by.length);
    const pins = fc.tuple(...by.slice(0, k).map((field) => fc.uniqueArray(value(field), { minLength: 1, maxLength: 3 }).map((values): Cond => ({ field, in: values }))));
    const bound = bounded && k < by.length ? rangeArb(by[k]!).map((range): Cond => ({ field: by[k]!, range })) : fc.constant(undefined);
    return fc.record({ pins, bound, ...window }).map(({ pins, bound, ...rest }): Spec => {
      const shuffled = by.slice(0, k).map((field, i) => ({ field, at: orderSeed[i]! })).sort((x, y) => x.at - y.at).map((x) => x.field);
      const orderBy = [...shuffled.filter((_, i) => i % 2 === 0 || k === 1), ...by.slice(k)].map((field) => ({ field, desc }));
      const match: Cond[] = search === undefined ? [] : [{ field: "t", match: search }];
      return { where: [...pins.filter((_, i) => !open[i]), ...(bound ? [bound] : []), ...match, ...extra], orderBy, ...rest };
    });
  });

/** A window that starts past rows, cut to an index: whether a write shifted it is told by the entries the write held in the index. */
const offsetSpec: fc.Arbitrary<Spec> = fc
  .tuple(indexedSpec, fc.integer({ min: 1, max: 3 }), fc.integer({ min: 1, max: 4 }))
  .map(([spec, offset, limit]) => ({ ...spec, offset, limit }));

/**
 * A small window of an order one index yields, under a list of values on a field that index lacks and no index
 * joins to the order: a read in order that filters, page after page. A long list passes many documents, so the index
 * of its field often holds more of them than the read has left, and the read goes on. `x` has no index to leave for.
 */
const filteredSpec: fc.Arbitrary<Spec> = fc
  .record({
    pair: fc.constantFrom<readonly [Field, Field]>(["a", "n.m"], ["a", "c"], ["a", "tags"], ["a", "x"], ["n.m", "a"], ["n.m", "b"], ["n.m", "c"], ["n.m", "x"], ["id", "c"]),
    values: fc.uniqueArray(scalar, { minLength: 1, maxLength: 6 }),
    desc: fc.boolean(),
    offset: fc.constantFrom(undefined, 1),
    limit: fc.constantFrom(1, 2),
  })
  .map(({ pair: [order, field], values, desc, ...rest }) => ({ where: [{ field, in: values }], orderBy: [{ field: order, desc }], ...rest }));

/** Lists on the first and last field of byCBA and none on `b`, in id order or ordered by `b`: one range per combination of the three, which are more than one query takes when `b` has many values. */
const wideSpec: fc.Arbitrary<Spec> = fc
  .record({
    c: fc.uniqueArray(small, { minLength: 3, maxLength: 4 }),
    a: fc.uniqueArray(scalar, { minLength: 3, maxLength: 4 }),
    orderBy: fc.constantFrom<Spec["orderBy"]>([], [{ field: "b", desc: false }], [{ field: "b", desc: true }]),
    ...window,
  })
  .map(({ c, a, ...rest }) => ({ where: [{ field: "c", in: c }, { field: "a", in: a }], ...rest }));

export const specArb: fc.Arbitrary<Spec> = fc.oneof(
  { weight: 2, arbitrary: anySpec },
  { weight: 4, arbitrary: indexedSpec },
  { weight: 2, arbitrary: offsetSpec },
  { weight: 1, arbitrary: filteredSpec },
  { weight: 1, arbitrary: wideSpec },
);

const condition = (cond: Cond) => ("eq" in cond ? cond.eq : "in" in cond ? cond.in : "range" in cond ? cond.range : { match: cond.match });

/** The query of `spec` over `rows`, as an app would write it. */
export function build(rows: Rows, spec: Spec): Query<Row> {
  let q = rows.where({});
  for (const cond of spec.where) q = q.where({ [cond.field]: condition(cond) } as never);
  for (const { field, desc } of spec.orderBy) q = q.orderBy(field as never, desc ? "desc" : "asc");
  if (spec.offset !== undefined) q = q.offset(spec.offset);
  if (spec.limit !== undefined) q = q.limit(spec.limit);
  return q;
}

const isScalar = (v: unknown): v is Scalar => v === null || ["boolean", "number", "string"].includes(typeof v);

/** A field or a dot path, through own properties of objects and never into an array. "`null` matches a field that is `null` or missing." */
function at(doc: unknown, path: string): unknown {
  let v = doc;
  for (const key of path.split(".")) {
    if (typeof v !== "object" || v === null || Array.isArray(v) || !Object.hasOwn(v, key)) return null;
    v = (v as Record<string, unknown>)[key];
  }
  return v;
}

const equal = (a: unknown, b: Scalar) => isScalar(a) && compareScalar(a, b) === 0;

/** The words of a text: "a word ends at every character that is not a letter, a combining mark or a digit", lowercased, in NFC, with the final sigma as σ. */
function wordsOf(text: string): string[] {
  return text
    .normalize("NFC")
    .toLowerCase()
    .replaceAll("ς", "σ")
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter((w) => w !== "");
}

function holds(doc: Row, cond: Cond): boolean {
  const v = at(doc, cond.field);
  if ("eq" in cond || "in" in cond) {
    const values = "eq" in cond ? [cond.eq] : cond.in;
    // "On an array field, a value matches a document whose array holds it."
    return (Array.isArray(v) ? v : [v]).some((element) => values.some((x) => equal(element, x)));
  }
  if ("range" in cond) {
    // "A range keeps the values of the type of its bounds, so `null`, a missing field and an array are in no range."
    const { gt, gte, lt, lte } = cond.range;
    const type = typeof (gt ?? gte ?? lt ?? lte);
    if (v === null || typeof v !== type) return false;
    const s = v as Scalar;
    return (
      (gt === undefined || compareScalar(s, gt) > 0) &&
      (gte === undefined || compareScalar(s, gte) >= 0) &&
      (lt === undefined || compareScalar(s, lt) < 0) &&
      (lte === undefined || compareScalar(s, lte) <= 0)
    );
  }
  // "Every word of the pattern occurs inside a word of the field." "A pattern with no words keeps every document", and "a field that is not a string matches no word".
  const words = wordsOf(cond.match);
  if (words.length === 0) return true;
  if (typeof v !== "string") return false;
  const have = wordsOf(v);
  return words.every((word) => have.some((w) => w.includes(word)));
}

/** "`null`, then `false`, `true`, numbers, and strings by UTF-8 bytes", "and an array or an object after every string". */
function compareAny(a: unknown, b: unknown): number {
  if (isScalar(a) && isScalar(b)) return compareScalar(a, b);
  return Number(!isScalar(a)) - Number(!isScalar(b));
}

/** By each `orderBy` field, then "in id order: descending, since every orderBy is "desc"". A field named twice, or after id, orders nothing. */
function order(orderBy: Spec["orderBy"]): (a: Row, b: Row) => number {
  const keys: { field: string; desc: boolean }[] = [];
  for (const key of orderBy) {
    if (keys.some((k) => k.field === key.field)) continue;
    keys.push(key);
    if (key.field === "id") break;
  }
  if (keys.at(-1)?.field !== "id") keys.push({ field: "id", desc: keys.length > 0 && keys.every((k) => k.desc) });
  return (a, b) => {
    for (const { field, desc } of keys) {
      const c = compareAny(at(a, field), at(b, field));
      if (c !== 0) return desc ? -c : c;
    }
    return 0;
  };
}

/** What the query of `spec` must return over `docs`, as stored: `count` ignores the order and the window. */
export function expected(spec: Spec, docs: readonly Row[]): { readonly docs: Row[]; readonly count: number } {
  const stored = docs.map((doc) => JSON.parse(JSON.stringify(doc)) as Row);
  const matching = stored.filter((doc) => spec.where.every((cond) => holds(doc, cond)));
  const offset = spec.offset ?? 0;
  return { docs: matching.sort(order(spec.orderBy)).slice(offset, spec.limit === undefined ? undefined : offset + spec.limit), count: matching.length };
}

/** `DOCSTORE_QUERY_RUNS` widens a property test, and `DOCSTORE_QUERY_SEED` replays the failure that printed it. */
export function runs(byDefault: number): { readonly numRuns: number; readonly seed?: number } {
  const { DOCSTORE_QUERY_RUNS: n, DOCSTORE_QUERY_SEED: seed } = process.env;
  return { numRuns: Number(n ?? byDefault), ...(seed !== undefined && { seed: Number(seed) }) };
}
