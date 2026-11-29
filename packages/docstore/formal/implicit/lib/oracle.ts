/**
 * The documented semantics of docstore, written from packages/docstore/README.md
 * ("Indexes", "Queries", "Order", "Changes") and not from src/. Every check in
 * this directory compares the real package against these functions.
 */
export type Scalar = null | boolean | number | string;
export type Doc = { readonly id: string; readonly [field: string]: unknown };

/** One declared index. A multi index reads `by[0]` as an array field; `unique` gives each value one document. */
export type ModelIndex = {
  readonly kind: "sorted" | "multi" | "text";
  readonly by: readonly string[];
  readonly unique?: boolean;
  readonly text?: string;
  readonly include?: readonly string[];
};

/** One entry: the values the index orders by, its document, and what the entry's value holds. */
export type Hit = { readonly id: string; readonly values: readonly Scalar[]; readonly doc: Doc };

export type Query = {
  readonly index?: string;
  readonly eq?: readonly (Scalar | readonly Scalar[])[];
  readonly gt?: Scalar;
  readonly gte?: Scalar;
  readonly lt?: Scalar;
  readonly lte?: Scalar;
  readonly startsWith?: string;
  readonly match?: string;
  readonly reverse?: boolean;
  readonly offset?: number;
  readonly limit?: number;
};

export const stored = <D>(doc: D): D => JSON.parse(JSON.stringify(doc)) as D;

/** "strings order by UTF-8 bytes", which is code point order. */
export function compareCodePoints(a: string, b: string): number {
  const x = Array.from(a, (c) => c.codePointAt(0)!);
  const y = Array.from(b, (c) => c.codePointAt(0)!);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return x.length - y.length;
}

const rank = (v: Scalar) => (v === null ? 0 : v === false ? 1 : v === true ? 2 : typeof v === "number" ? 3 : 4);

/** "null < false < true < numbers < strings, and -0 equals 0". */
export function compareScalar(a: Scalar, b: Scalar): number {
  const r = rank(a) - rank(b);
  if (r !== 0) return r;
  if (typeof a === "number" && typeof b === "number") return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === "string" && typeof b === "string") return compareCodePoints(a, b);
  return 0;
}

export function compareTuple(a: readonly Scalar[], b: readonly Scalar[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const d = compareScalar(a[i]!, b[i]!);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

const isScalar = (v: unknown): v is Scalar =>
  v === null || typeof v === "boolean" || typeof v === "number" || (typeof v === "string" && v.isWellFormed());

/** A dot path; no path enters an array. */
export function at(doc: unknown, path: string): unknown {
  let v = doc;
  for (const k of path.split(".")) {
    if (typeof v !== "object" || v === null || Array.isArray(v) || !Object.hasOwn(v, k)) return undefined;
    v = (v as Record<string, unknown>)[k];
  }
  return v;
}

/**
 * "a word ends at every character that is not a letter, a combining mark or a
 * digit", lowercased. NFC and the final sigma folded to σ are the package's
 * reading of "lowercased words" (tests/text-sigma.test.ts).
 */
export function wordsOf(text: string): string[] {
  return text
    .normalize("NFC")
    .toLowerCase()
    .replaceAll("ς", "σ")
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter((w) => w !== "");
}

/** The document's entries in `ix`, or "unindexable" when a value at a path cannot be one value of a key. */
export function entriesOf(doc: Doc, ix: ModelIndex): Hit[] | "unindexable" {
  const values = ix.by.map((p) => at(doc, p));
  if (values.some((v) => v === undefined)) return [];
  const firsts = ix.kind === "multi" && Array.isArray(values[0]) ? (values[0] as unknown[]) : [values[0]];
  if (!firsts.every(isScalar) || !values.slice(1).every(isScalar)) return "unindexable";
  if (ix.text !== undefined) {
    const text = at(doc, ix.text);
    if (text === undefined) return [];
    if (text !== null && typeof text !== "string") return "unindexable";
  }
  const distinct: Scalar[] = [];
  for (const v of firsts) if (!distinct.some((d) => compareScalar(d, v) === 0)) distinct.push(v);
  return distinct.map((v) => ({ id: doc.id, values: [v, ...(values.slice(1) as Scalar[])], doc }));
}

/** What the entry's value must hold, as text: the id of a unique entry, the words of a text entry, the JSON of the included fields. */
export function entryValue(hit: Hit, ix: ModelIndex): string {
  if (ix.unique) return hit.id;
  if (ix.text !== undefined) return wordsOf((at(hit.doc, ix.text) as string | null) ?? "").join(" ");
  if (ix.include) return JSON.stringify(Object.fromEntries(ix.include.filter((f) => Object.hasOwn(hit.doc, f)).map((f) => [f, hit.doc[f]])));
  return "";
}

/** Two documents share a value of a unique index. */
export function uniqueClash(docs: Iterable<Doc>, ix: ModelIndex): boolean {
  const seen = new Set<string>();
  for (const d of docs) {
    const es = entriesOf(d, ix);
    if (es === "unindexable") continue;
    for (const e of es) {
      const k = JSON.stringify(e.values.map((v) => (Object.is(v, -0) ? 0 : v)));
      if (seen.has(k)) return true;
      seen.add(k);
    }
  }
  return false;
}

function inBound(v: Scalar, q: Query): boolean {
  if (q.startsWith !== undefined) return typeof v === "string" && v.startsWith(q.startsWith);
  if (q.gt !== undefined && compareScalar(v, q.gt) <= 0) return false;
  if (q.gte !== undefined && compareScalar(v, q.gte) < 0) return false;
  if (q.lt !== undefined && compareScalar(v, q.lt) >= 0) return false;
  if (q.lte !== undefined && compareScalar(v, q.lte) > 0) return false;
  return true;
}

/**
 * Every result of `q`, without `offset` and `limit`, in result order: the
 * values after `eq`, then the id. With a list in `eq` a document found under
 * two combinations comes once, with its entry of the smaller combination
 * going forward and of the larger going back ("Several values of a field").
 */
export function results(docs: Iterable<Doc>, ix: ModelIndex | undefined, q: Query): Hit[] {
  const all: Hit[] = [];
  for (const doc of docs) {
    if (!ix) all.push({ id: doc.id, values: [doc.id], doc });
    else {
      const es = entriesOf(doc, ix);
      if (es !== "unindexable") all.push(...es);
    }
  }
  const eq = q.eq ?? [];
  const words = q.match === undefined ? [] : wordsOf(q.match);
  const kept = all.filter((h) => {
    if (eq.some((slot, i) => !(Array.isArray(slot) ? slot : [slot]).some((v) => compareScalar(h.values[i]!, v) === 0))) return false;
    if (eq.length < h.values.length && !inBound(h.values[eq.length]!, q)) return false;
    if (words.length === 0 || ix?.text === undefined) return true;
    const have = wordsOf((at(h.doc, ix.text) as string | null) ?? "");
    return words.every((w) => have.some((word) => word.includes(w)));
  });
  const tail = (h: Hit) => h.values.slice(eq.length);
  const head = (h: Hit) => h.values.slice(0, eq.length);
  kept.sort((a, b) => compareTuple(tail(a), tail(b)) || compareCodePoints(a.id, b.id) || compareTuple(head(a), head(b)));
  const same = (a: Hit, b: Hit | undefined) => b !== undefined && a.id === b.id && compareTuple(tail(a), tail(b)) === 0;
  const once = kept.filter((h, i) => !same(h, kept[i + (q.reverse ? 1 : -1)]));
  return q.reverse ? once.reverse() : once;
}

/** The page `query` returns for `q` with its `offset` and `limit`, as hits. */
export function page(docs: Iterable<Doc>, ix: ModelIndex | undefined, q: Query): { hits: Hit[]; more: boolean } {
  const rest = results(docs, ix, q).slice(q.offset ?? 0);
  return q.limit === undefined ? { hits: rest, more: false } : { hits: rest.slice(0, q.limit), more: rest.length > q.limit };
}

/** The entry `queryEntries` returns for a hit. */
export function entryOf(hit: Hit, ix: ModelIndex | undefined): object {
  if (!ix?.include) return { id: hit.id, values: hit.values };
  return { id: hit.id, values: hit.values, fields: JSON.parse(entryValue(hit, ix)) as object };
}
