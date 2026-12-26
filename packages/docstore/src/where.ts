/*
 * What a query means: its conditions as clauses, and the one filter and the
 * one order made from them. The planner maps clauses onto index ranges, a run
 * filters and sorts with these functions, and a watcher tests each change
 * with them, so the three cannot disagree.
 */
import { isObject, readPath } from "./derive.js";
import { badQuery } from "./errors.js";
import { checkQueryValue, textOf, wordsOf } from "./keys.js";
import type { Scalar } from "./schema.js";

export type Bound = readonly [value: Scalar, inclusive: boolean];
/** The types a range compares. A value of another type, null included, is outside every range. */
export type RangeType = "boolean" | "number" | "string";

/** One condition on the field at dot path `path`. */
export type Clause =
  /** Equal to one of `values`, which are distinct and in value order. An array holds one of them. */
  | readonly [0, path: string, values: readonly Scalar[]]
  | readonly [1, path: string, type: RangeType, lower?: Bound | undefined, upper?: Bound | undefined]
  /** Every word lies inside a word of the text, as a text index matches. At least one word. */
  | readonly [2, path: string, words: readonly string[]];

export type Dir = "asc" | "desc";

/** A query, as data. `where` holds when every clause does. */
export type QuerySpec = {
  readonly where: readonly Clause[];
  readonly order: readonly (readonly [path: string, dir: Dir])[];
  readonly limit?: number;
  readonly offset?: number;
};

const BOUNDS = ["gt", "gte", "lt", "lte"] as const;

function boundOf(cond: Record<string, unknown>, open: "gt" | "lt", closed: "gte" | "lte"): Bound | undefined {
  const inclusive = cond[closed] !== undefined;
  if (inclusive && cond[open] !== undefined) badQuery(`${open} and ${closed} together`);
  const value = cond[inclusive ? closed : open];
  if (value === undefined) return undefined;
  if (value === null) badQuery("null bound");
  return [checkQueryValue(value), inclusive];
}

/** The clauses of a `where` object. An undefined field, and a `match` with no words, hold for every document, so they give none. */
export function parseWhere(where: unknown): Clause[] {
  if (!isObject(where)) badQuery("bad where");
  const out: Clause[] = [];
  for (const [path, cond] of Object.entries(where)) {
    if (cond === undefined) continue;
    if (!isObject(cond)) {
      const values = (Array.isArray(cond) ? cond : [cond]).map(checkQueryValue).sort(compareValues);
      out.push([0, path, values.filter((v, i) => i === 0 || compareValues(v, values[i - 1]) !== 0)]);
      continue;
    }
    const keys = Object.keys(cond).filter((key) => cond[key] !== undefined);
    if (keys.length === 0 && Object.keys(cond).length > 0) continue;
    if (keys.length === 0 || keys.some((key) => key !== "match" && !BOUNDS.includes(key as never))) {
      badQuery(`bad condition on "${path}"`);
    }
    const { match } = cond;
    if (match !== undefined) {
      if (keys.length > 1 || typeof match !== "string") badQuery("bad match");
      const words = wordsOf(match);
      if (words.length > 0) out.push([2, path, words]);
      continue;
    }
    const lower = boundOf(cond, "gt", "gte");
    const upper = boundOf(cond, "lt", "lte");
    const type = typeof (lower ?? upper)![0] as RangeType;
    if (lower && upper && typeof upper[0] !== type) badQuery(`mixed bounds on "${path}"`);
    out.push([1, path, type, lower, upper]);
  }
  return out;
}

const rank = (v: unknown): number =>
  v === null || v === undefined ? 0 : typeof v === "boolean" ? 1 : typeof v === "number" ? 2 : typeof v === "string" ? 3 : 4;

/**
 * The order of the indexes: null, false, true, numbers, strings by code
 * point, with -0 equal to 0. Arrays and objects come after strings and tie
 * with each other.
 */
export function compareValues(a: unknown, b: unknown): number {
  const d = rank(a) - rank(b);
  if (d !== 0) return d;
  if (typeof a === "string") return compareStrings(a, b as string);
  return typeof a === "boolean" || typeof a === "number" ? Number(a) - Number(b) : 0;
}

/** Code point order, which is UTF-8 byte order. `<` compares UTF-16 units, which differs past U+FFFF. */
function compareStrings(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    let x = a.charCodeAt(i);
    let y = b.charCodeAt(i);
    if (x === y) continue;
    if (x >= 0xd800 && y >= 0xd800) {
      x += x >= 0xe000 ? -0x800 : 0x2000;
      y += y >= 0xe000 ? -0x800 : 0x2000;
    }
    return x - y;
  }
  return a.length - b.length;
}

export const sameValue = (a: unknown, b: unknown): boolean => compareValues(a, b) === 0;

/** Whether `v`, a value of the bounds' type, lies between them. */
function inBounds(v: unknown, lower: Bound | undefined, upper: Bound | undefined): boolean {
  const low = lower ? compareValues(v, lower[0]) : 1;
  const high = upper ? compareValues(v, upper[0]) : -1;
  return (low > 0 || (low === 0 && lower![1])) && (high < 0 || (high === 0 && upper![1]));
}

export type Matcher = (doc: unknown) => boolean;

function clauseTest(clause: Clause): Matcher {
  const path = clause[1].split(".");
  if (clause[0] === 0) {
    // A missing field reads as null. No array or object equals a scalar.
    const has = (v: unknown) => clause[2].some((x) => sameValue(v ?? null, x));
    return (doc) => {
      const v = readPath(doc, path);
      return Array.isArray(v) ? v.some(has) : has(v);
    };
  }
  if (clause[0] === 1) {
    return (doc) => {
      const v = readPath(doc, path);
      return typeof v === clause[2] && inBounds(v, clause[3], clause[4]);
    };
  }
  return (doc) => {
    const v = readPath(doc, path);
    if (typeof v !== "string") return false;
    const text = textOf(v);
    return clause[2].every((word) => text.includes(word));
  };
}

/** The filter of a `where`: true for a document every clause holds for. */
export function matcher(where: readonly Clause[]): Matcher {
  const tests = where.map(clauseTest);
  return (doc) => tests.every((test) => test(doc));
}

/** The order of a query's rows: its fields, each ascending or descending, with `id` last so that no two rows tie. */
export type OrderKey = readonly [paths: readonly string[], desc: readonly boolean[]];

/** `id` follows the `orderBy` fields, descending only when every one of them is. A field named twice, or after `id`, orders nothing. */
export function orderKey(order: QuerySpec["order"]): OrderKey {
  const paths: string[] = [];
  const desc: boolean[] = [];
  for (const [path, dir] of order) {
    if (paths.includes(path)) continue;
    paths.push(path);
    desc.push(dir === "desc");
    if (path === "id") return [paths, desc];
  }
  return [[...paths, "id"], [...desc, desc.length > 0 && !desc.includes(false)]];
}

/** The order of two documents under `key`. Zero only for two documents of one id. */
export function comparator([paths, desc]: OrderKey): (a: unknown, b: unknown) => number {
  const segments = paths.map((path) => path.split("."));
  return (a, b) => {
    for (let i = 0; i < segments.length; i++) {
      const c = compareValues(readPath(a, segments[i]!), readPath(b, segments[i]!));
      if (c !== 0) return desc[i] ? -c : c;
    }
    return 0;
  };
}
