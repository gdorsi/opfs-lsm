/**
 * The catalog: the one stored copy of the schema, under CATALOG_KEY. Every
 * writer in every tab derives entries from it, not from its own code, so a
 * tab on an older app version maintains indexes it never declared.
 *
 * Everything here is pure except the random revision `encodeCatalog` draws
 * and the random lineage `initialCatalog` draws.
 * store.ts reads and writes the key; this module
 * decides what the bytes mean and what the next catalog is.
 */
import { isObject, sameJson } from "./derive.js";
import { badSchema, DocStoreError } from "./errors.js";
import { collectionPrefix, fromUtf8, indexPrefix, rowPrefix, utf8, type CollectionId, type IndexId, type IndexTarget, type ScanTarget } from "./keys.js";
import type { IndexInfo, Schema } from "./schema.js";
import type { StandardSchemaV1 } from "./standard-schema.js";

/** Bumped when stored bytes change meaning. */
const FORMAT = 6;
const MAX_COLLECTION_ID = 0xffff;
const MAX_INDEX_ID = 0xff;
const MAX_FIELDS = 8;
const MAX_INCLUDE = 16;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Ends the first field of `by` when it holds an array. */
const ARRAY_MARK = "[]";
/** The path of a field of `by`. */
export const withoutArrayMark = (field: string): string => (field.endsWith(ARRAY_MARK) ? field.slice(0, -ARRAY_MARK.length) : field);
const OPTIONS = ["by", "unique", "text", "include"];

export type StoredCatalog = {
  readonly format: typeof FORMAT;
  /** The app version that last changed the catalog. Only a higher declared version may change definitions. */
  readonly version: number;
  /**
   * Drawn when a database gets its first catalog, and kept by every catalog
   * after it. A range delete that removes the catalog ends the lineage: the
   * next catalog starts ids over under a new one.
   */
  readonly lineage: string;
  /** Every new collection takes the next id. Never reused within the lineage. */
  readonly nextCollectionId: number;
  readonly collections: { readonly [name: string]: StoredCollection };
};

type StoredCollection = {
  readonly id: CollectionId;
  /** Every new index of the collection takes the next id. Never reused. */
  readonly nextIndexId: number;
  readonly indexes: { readonly [name: string]: StoredIndex };
};

/** `spec` is the index as `indexes` describes it. */
type StoredIndex = { readonly id: IndexId; readonly spec: IndexInfo; readonly state: IndexState };

/**
 * building: written by every writer, read by nobody, filled by backfill.
 * ready: written and read.
 * failed: the backfill met data the index cannot hold. Not written, not
 *   read, its entries deleted. The next version bump rebuilds it.
 */
export type IndexState =
  | { readonly kind: "building" }
  | { readonly kind: "ready" }
  | { readonly kind: "failed"; readonly reason: "unique" | "value"; readonly ids: readonly string[] };

/**
 * A catalog to store, and the key prefixes the same batch deletes: `64 CC CC`
 * for a cleared or dropped collection, `64 CC CC II` for a removed, redefined
 * or failed index.
 */
export type Edit = { readonly catalog: StoredCatalog; readonly drop: readonly Uint8Array[] };

export type DeclaredSchema = {
  readonly version: number;
  readonly collections: ReadonlyMap<string, ReadonlyMap<string, IndexInfo>>;
  /** The validator of each collection that has one. */
  readonly validators: ReadonlyMap<string, StandardSchemaV1>;
  /** Collections whose documents and indexes a higher version deletes. */
  readonly drop: ReadonlySet<string>;
};

/** The deepest dot path the types of `by` accept. */
const MAX_SEGMENTS = 4;

/** `some` with the holes of a sparse array tested too, as undefined. */
function hasBad(arr: readonly unknown[], bad: (v: unknown) => boolean): boolean {
  for (let i = 0; i < arr.length; i++) if (bad(arr[i])) return true;
  return false;
}

const indexWhere = (coll: string, index: string) => `index "${index}" of "${coll}"`;

function checkField(field: unknown, fail: (m: string) => never): string {
  const segments = typeof field === "string" ? field.split(".") : [];
  if (typeof field !== "string" || segments.includes("") || segments.length > MAX_SEGMENTS || field.includes(ARRAY_MARK)) {
    fail(`bad field ${JSON.stringify(field)}`);
  }
  return field;
}

function checkInclude(include: unknown, fail: (m: string) => never): readonly string[] {
  if (
    !Array.isArray(include) ||
    include.length === 0 ||
    include.length > MAX_INCLUDE ||
    new Set(include).size !== include.length ||
    hasBad(include, (f) => typeof f !== "string" || f === "" || f.includes(".") || f.includes(ARRAY_MARK))
  ) {
    fail("bad include");
  }
  return [...include];
}

/** The catalog keeps names as object keys, so a declared name `Object.prototype` holds, such as `toString`, is refused. A drop may still name one, which an older version could store. */
function checkName(name: string, what: string): void {
  if (!NAME.test(name) || name in Object.prototype) badSchema(`${what}: bad name`);
}

export function normalizeSchema(decl: Schema): DeclaredSchema {
  if (!Number.isInteger(decl.version) || decl.version < 1) badSchema("version >= 1 required");
  // A literal `__proto__` key sets the prototype instead of declaring a collection.
  const proto: unknown = isObject(decl.collections) && Object.getPrototypeOf(decl.collections);
  if (proto !== Object.prototype && proto !== null) badSchema("collections must be a plain object");
  const collections = new Map<string, Map<string, IndexInfo>>();
  const validators = new Map<string, StandardSchemaV1>();
  for (const [name, coll] of Object.entries(decl.collections)) {
    checkName(name, name);
    const indexes: unknown = coll?.indexes;
    if (!isObject(indexes)) badSchema(`"${name}" not made by collection()`);
    const specs = new Map<string, IndexInfo>();
    for (const [index, d] of Object.entries(indexes)) {
      const where = indexWhere(name, index);
      const fail: (m: string) => never = (m) => badSchema(`${where}: ${m}`);
      checkName(index, where);
      if (!isObject(d)) fail("object required");
      for (const key of Object.keys(d)) {
        if (!OPTIONS.includes(key)) fail(`unknown "${key}" (${OPTIONS.join(", ")})`);
      }
      if (d["by"] === undefined) fail("by is required");
      const by: unknown[] = Array.isArray(d["by"]) ? [...d["by"]] : [d["by"]];
      if (by.length === 0 || by.length > MAX_FIELDS) fail(`1..${MAX_FIELDS} fields`);
      const first = by[0];
      const multi = typeof first === "string" && first.endsWith(ARRAY_MARK);
      const paths = by.map((f, i) => checkField(multi && i === 0 ? withoutArrayMark(first) : f, fail));
      if (new Set(paths).size !== paths.length) fail("duplicate field");
      const { unique = false, text, include } = d;
      if (typeof unique !== "boolean") fail("unique must be boolean");
      if (multi) paths[0] += ARRAY_MARK;
      if (text === undefined) {
        // A unique entry's value is its id, so it has no room for fields.
        if (unique && include !== undefined) fail("unique cannot include");
        specs.set(index, { kind: multi ? "multi" : "sorted", by: paths, unique, ...(include !== undefined && { include: checkInclude(include, fail) }) });
      } else {
        if (unique || multi || include !== undefined) fail("invalid text options");
        specs.set(index, { kind: "text", by: paths, unique, text: checkField(text, fail) });
      }
    }
    collections.set(name, specs);
    if (coll.validator) validators.set(name, coll.validator);
  }
  const drop: unknown = decl.drop ?? [];
  if (!Array.isArray(drop) || hasBad(drop, (name) => typeof name !== "string" || !NAME.test(name) || collections.has(name))) {
    badSchema("invalid drop");
  }
  return { version: decl.version, collections, validators, drop: new Set(drop) };
}

/** `normalizeSchema` writes no undefined option and no empty `include`, and the catalog's JSON keeps every key, so two specs are equal iff their JSON is. */
const sameSpec: (a: IndexInfo, b: IndexInfo) => boolean = sameJson;

/**
 * The stored bytes are a revision, then the JSON. Each encoding draws a new
 * random revision, so two catalogs with the same revision are the same write,
 * and a catalog written after a range delete that removed the catalog never
 * matches one a handle still holds.
 */
const REV_BYTES = 8;

/** A catalog of another format is a "schema" error: this library cannot read it. Only `encodeCatalog` writes one, so its shape is trusted. */
export function parseCatalog(bytes: Uint8Array): StoredCatalog {
  const c = JSON.parse(fromUtf8.decode(bytes.subarray(REV_BYTES))) as StoredCatalog;
  if (c.format !== FORMAT) badSchema(`catalog format ${String(c.format)} != ${FORMAT}`);
  return c;
}

export function encodeCatalog(catalog: StoredCatalog): Uint8Array {
  const json = utf8.encode(JSON.stringify(catalog));
  const out = new Uint8Array(REV_BYTES + json.length);
  crypto.getRandomValues(out.subarray(0, REV_BYTES));
  out.set(json, REV_BYTES);
  return out;
}

/** Whether `a` and `b` are the same catalog write. Reads the revisions only. */
export function sameCatalog(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  for (let i = 0; i < REV_BYTES; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** The catalog a database without one starts with. */
export function initialCatalog(declared: DeclaredSchema): Edit {
  return upgrade({ format: FORMAT, version: declared.version, lineage: crypto.randomUUID(), nextCollectionId: 1, collections: {} }, declared);
}

/**
 * What open does to the catalog: the catalog to write, or undefined to keep
 * the stored one. Runs inside `update([CATALOG_KEY])`, so two handles opening
 * at once see each other's result.
 */
export function reconcile(stored: StoredCatalog | undefined, declared: DeclaredSchema): Edit | undefined {
  if (!stored) return initialCatalog(declared);
  if (declared.version < stored.version) return undefined;
  if (declared.version > stored.version) return upgrade(stored, declared);
  for (const [name, specs] of declared.collections) {
    const indexes = stored.collections[name]?.indexes;
    if (!indexes || Object.keys(indexes).length !== specs.size || [...specs].some(([k, s]) => !indexes[k] || !sameSpec(indexes[k].spec, s))) {
      badSchema(`v${declared.version} "${name}" changed; bump version`);
    }
  }
  for (const name of declared.drop) {
    if (Object.hasOwn(stored.collections, name)) badSchema(`v${declared.version} drops "${name}"; bump version`);
  }
  return undefined;
}

function upgrade(stored: StoredCatalog, declared: DeclaredSchema): Edit {
  let nextCollectionId = stored.nextCollectionId;
  const collections = { ...stored.collections };
  const drop: Uint8Array[] = [];
  for (const name of declared.drop) {
    if (!Object.hasOwn(collections, name)) continue;
    drop.push(collectionPrefix(collections[name]!.id));
    delete collections[name];
  }
  for (const [name, specs] of declared.collections) {
    const old = collections[name];
    const id = old?.id ?? (nextCollectionId++ as CollectionId);
    if (id > MAX_COLLECTION_ID) badSchema("no collection ids left");
    let nextIndexId = old?.nextIndexId ?? 1;
    const indexes: Record<string, StoredIndex> = {};
    for (const [index, spec] of specs) {
      const was = old?.indexes[index];
      if (was && was.state.kind !== "failed" && sameSpec(was.spec, spec)) {
        indexes[index] = was;
        continue;
      }
      if (nextIndexId > MAX_INDEX_ID) badSchema(`"${name}" has no index ids left`);
      indexes[index] = { id: nextIndexId++ as IndexId, spec, state: old ? { kind: "building" } : { kind: "ready" } };
    }
    for (const [index, was] of Object.entries(old?.indexes ?? {})) {
      // A failed index lost its entries when it failed.
      if (indexes[index] !== was && was.state.kind !== "failed") drop.push(indexPrefix(id, was.id));
    }
    collections[name] = { id, nextIndexId, indexes };
  }
  return { catalog: { format: FORMAT, version: declared.version, lineage: stored.lineage, nextCollectionId, collections }, drop };
}

/**
 * An index by ids: a collection id is never reused within a lineage, while a
 * collection dropped and declared again reuses its name and its index ids.
 */
export type IndexRef = { readonly lineage: string; readonly collection: CollectionId; readonly index: IndexId };

/**
 * A building index leaves `building` for `state`. A failed one also drops its
 * entries. Anything else, or a catalog of another lineage, is already
 * settled: undefined.
 */
export function settleIndex(c: StoredCatalog, { lineage, collection, index }: IndexRef, state: Exclude<IndexState, { kind: "building" }>): Edit | undefined {
  if (c.lineage !== lineage) return undefined;
  for (const [collName, coll] of Object.entries(c.collections)) {
    if (coll.id !== collection) continue;
    for (const [name, was] of Object.entries(coll.indexes)) {
      if (was.id !== index || was.state.kind !== "building") continue;
      return {
        catalog: { ...c, collections: { ...c.collections, [collName]: { ...coll, indexes: { ...coll.indexes, [name]: { ...was, state } } } } },
        drop: state.kind === "failed" ? [indexPrefix(collection, index)] : [],
      };
    }
  }
  return undefined;
}

/**
 * Every document and entry deleted, the collection id kept, every index that
 * is not failed ready: the collection is empty, so there is nothing to build,
 * and a backfill finds its index settled. Two clears are two clears.
 */
export function clearCollection(c: StoredCatalog, collection: string): Edit {
  const coll = c.collections[collection];
  if (!coll) badSchema(`no collection "${collection}"`);
  const indexes: Record<string, StoredIndex> = {};
  for (const [name, i] of Object.entries(coll.indexes)) {
    indexes[name] = i.state.kind === "failed" ? i : { ...i, state: { kind: "ready" } };
  }
  return {
    catalog: { ...c, collections: { ...c.collections, [collection]: { ...coll, indexes } } },
    drop: [collectionPrefix(coll.id)],
  };
}

export type Path = readonly string[];

export type BoundIndex = {
  readonly name: string;
  readonly id: IndexId;
  /** Written by every writer and read by nobody until its backfill settles it. */
  readonly building: boolean;
  /** The stored definition, and where its entries are. */
  readonly target: IndexTarget;
  /** `by` as paths, without the array mark. */
  readonly paths: readonly Path[];
  /** The field a text index reads its words from. */
  readonly text: Path | undefined;
};

type Unreadable = { readonly kind: "missing" } | { readonly kind: "spec-changed" } | Extract<IndexState, { kind: "failed" }>;

export type BoundCollection = {
  readonly name: string;
  readonly id: CollectionId;
  readonly rows: Extract<ScanTarget, { readonly kind: "rows" }>;
  /** Every building or ready index in the catalog, declared by this handle or not. Writes derive entries for exactly these. */
  readonly maintained: readonly BoundIndex[];
  /** By declared index name: the index if writes maintain it under the declared spec, ready or building, else why not. */
  readonly declared: ReadonlyMap<string, BoundIndex | Unreadable>;
  /** The declared indexes that are ready under their declared spec, in declared order: what a query plans over. */
  readonly ready: ReadonlyMap<string, IndexInfo>;
};

export type BoundCatalog = {
  /** A write commits only if the stored catalog is still this write. */
  readonly bytes: Uint8Array;
  readonly catalog: StoredCatalog;
  readonly collections: ReadonlyMap<string, BoundCollection>;
};

export function readableTarget(coll: BoundCollection, index: string): ScanTarget {
  const ix = declaredIndex(coll, index);
  if (ix.building) badSchema(`${indexWhere(coll.name, index)} is building`);
  return ix.target;
}

/** Declared `index`, ready or building. Throws why writes do not maintain it under the declared spec. */
export function declaredIndex(coll: BoundCollection, index: string): BoundIndex {
  const r = coll.declared.get(index);
  const where = indexWhere(coll.name, index);
  if (r === undefined) badSchema(`no ${where}`);
  if (!("kind" in r)) return r;
  if (r.kind === "failed") throw new DocStoreError("index-failed", `${where} failed (${r.reason})`, r.ids);
  return badSchema(`${where}: ${r.kind}`);
}

/** Compile `catalog` for a handle that declared `declared`. A collection's `declared` map holds an index when its stored spec equals the declared one and it is ready or building. `readableTarget` refuses a building one. */
export function bind(bytes: Uint8Array, catalog: StoredCatalog, declared: DeclaredSchema): BoundCatalog {
  const collections = new Map<string, BoundCollection>();
  for (const [name, specs] of declared.collections) {
    const stored = catalog.collections[name];
    if (!stored) continue;
    const id = stored.id;
    const rows = rowPrefix(id);
    const maintained = new Map<string, BoundIndex>();
    for (const [index, i] of Object.entries(stored.indexes)) {
      if (i.state.kind === "failed") continue;
      const { spec } = i;
      maintained.set(index, {
        name: index,
        id: i.id,
        building: i.state.kind === "building",
        target: { ...spec, prefix: indexPrefix(id, i.id), rowPrefix: rows },
        paths: spec.by.map((f) => withoutArrayMark(f).split(".")),
        text: spec.kind === "text" ? spec.text.split(".") : undefined,
      });
    }
    const byName = new Map<string, BoundIndex | Unreadable>();
    const ready = new Map<string, IndexInfo>();
    for (const [index, spec] of specs) {
      const i = stored.indexes[index];
      if (!i) byName.set(index, { kind: "missing" });
      else if (!sameSpec(i.spec, spec)) byName.set(index, { kind: "spec-changed" });
      else {
        byName.set(index, i.state.kind === "failed" ? i.state : maintained.get(index)!);
        if (i.state.kind === "ready") ready.set(index, spec);
      }
    }
    collections.set(name, { name, id, rows: { kind: "rows", prefix: rows }, maintained: [...maintained.values()], declared: byName, ready });
  }
  return { bytes, catalog, collections };
}
