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
import { isObject } from "./derive.js";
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

function checkField(field: unknown, where: string): string {
  const segments = typeof field === "string" ? field.split(".") : [];
  if (typeof field !== "string" || segments.includes("") || segments.length > MAX_SEGMENTS || field.includes(ARRAY_MARK)) {
    badSchema(
      `${where}: ${JSON.stringify(field)} is not a field such as "a.b" of up to ${MAX_SEGMENTS} segments, and only the first field of by can end in ${ARRAY_MARK}`,
    );
  }
  return field;
}

function checkInclude(include: unknown, where: string): readonly string[] {
  if (
    !Array.isArray(include) ||
    include.length === 0 ||
    include.length > MAX_INCLUDE ||
    new Set(include).size !== include.length ||
    // A copy, so a hole is checked as undefined: `some` skips it.
    [...include].some((f) => typeof f !== "string" || f === "" || f.includes(".") || f.includes(ARRAY_MARK))
  ) {
    badSchema(`${where}: include takes 1 to ${MAX_INCLUDE} different top-level fields`);
  }
  return [...include];
}

/** The catalog keeps names as object keys, so a declared name `Object.prototype` holds, such as `toString`, is refused. A drop may still name one, which an older version could store. */
function checkName(name: string, what: string): void {
  if (!NAME.test(name) || name in Object.prototype) badSchema(`${what}: the name must match ${NAME} and not name an Object.prototype member`);
}

export function normalizeSchema(decl: Schema): DeclaredSchema {
  if (!Number.isInteger(decl.version) || decl.version < 1) badSchema("version must be an integer >= 1");
  // A literal `__proto__` key sets the prototype instead of declaring a collection.
  const proto: unknown = isObject(decl.collections) && Object.getPrototypeOf(decl.collections);
  if (proto !== Object.prototype && proto !== null) badSchema("collections must be a plain object: a __proto__ key is not a collection name");
  const collections = new Map<string, Map<string, IndexInfo>>();
  const validators = new Map<string, StandardSchemaV1>();
  for (const [name, coll] of Object.entries(decl.collections)) {
    checkName(name, `collection "${name}"`);
    const indexes: unknown = coll?.indexes;
    if (!isObject(indexes)) badSchema(`collection "${name}" was not made by collection()`);
    const specs = new Map<string, IndexInfo>();
    for (const [index, d] of Object.entries(indexes)) {
      const where = `index "${index}" of "${name}"`;
      checkName(index, where);
      if (!isObject(d)) badSchema(`${where} must be an object`);
      for (const key of Object.keys(d)) {
        if (!OPTIONS.includes(key)) badSchema(`${where}: unknown option "${key}", expected ${OPTIONS.join(", ")}`);
      }
      if (d["by"] === undefined) badSchema(`${where}: by is required`);
      const by: unknown[] = Array.isArray(d["by"]) ? [...d["by"]] : [d["by"]];
      if (by.length === 0 || by.length > MAX_FIELDS) badSchema(`${where}: by takes 1 to ${MAX_FIELDS} fields`);
      const first = by[0];
      const multi = typeof first === "string" && first.endsWith(ARRAY_MARK);
      const paths = by.map((f, i) => checkField(multi && i === 0 ? withoutArrayMark(first) : f, where));
      if (new Set(paths).size !== paths.length) badSchema(`${where}: by repeats a field`);
      const { unique = false, text, include } = d;
      if (typeof unique !== "boolean") badSchema(`${where}: unique is a boolean`);
      const fields = paths.map((p, i) => (multi && i === 0 ? p + ARRAY_MARK : p));
      if (text === undefined) {
        // A unique entry's value is its id, so it has no room for fields.
        if (unique && include !== undefined) badSchema(`${where}: a unique index cannot include fields`);
        specs.set(index, { kind: multi ? "multi" : "sorted", by: fields, unique, ...(include === undefined ? {} : { include: checkInclude(include, where) }) });
      } else {
        if (unique || multi || include !== undefined) badSchema(`${where}: a text index cannot be unique, start with an array field or include fields`);
        specs.set(index, { kind: "text", by: fields, unique, text: checkField(text, where) });
      }
    }
    collections.set(name, specs);
    if (coll.validator) validators.set(name, coll.validator);
  }
  const drop: unknown = decl.drop === undefined ? [] : decl.drop;
  if (!Array.isArray(drop) || [...drop].some((name) => typeof name !== "string" || !NAME.test(name))) badSchema(`drop must be an array of collection names matching ${NAME}`);
  for (const name of drop) if (collections.has(name)) badSchema(`"${name}" is both declared and dropped`);
  return { version: decl.version, collections, validators, drop: new Set(drop) };
}

const sameList = (a: readonly string[] = [], b: readonly string[] = []) => a.length === b.length && a.every((p, i) => p === b[i]);

function sameSpec(a: IndexInfo, b: IndexInfo): boolean {
  return a.kind === b.kind && sameList(a.by, b.by) && a.unique === b.unique && a.text === b.text && sameList(a.include, b.include);
}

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
  if (c.format !== FORMAT) badSchema(`the stored catalog has format ${String(c.format)}; this library reads format ${FORMAT}`);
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
    const same =
      indexes !== undefined &&
      Object.keys(indexes).length === specs.size &&
      [...specs].every(([index, spec]) => indexes[index] !== undefined && sameSpec(indexes[index].spec, spec));
    if (!same) {
      badSchema(`version ${declared.version} is stored with a different "${name}"; bump the version to change it`);
    }
  }
  for (const name of declared.drop) {
    if (Object.hasOwn(stored.collections, name)) badSchema(`version ${declared.version} is stored with "${name}"; bump the version to drop it`);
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
  const found = Object.entries(c.collections).find(([, coll]) => coll.id === collection);
  const entry = found && Object.entries(found[1].indexes).find(([, i]) => i.id === index);
  if (!entry || entry[1].state.kind !== "building") return undefined;
  const [collName, coll] = found;
  const [name, was] = entry;
  return {
    catalog: { ...c, collections: { ...c.collections, [collName]: { ...coll, indexes: { ...coll.indexes, [name]: { ...was, state } } } } },
    drop: state.kind === "failed" ? [indexPrefix(collection, index)] : [],
  };
}

/**
 * Every document and entry deleted, the collection id kept, every index that
 * is not failed ready: the collection is empty, so there is nothing to build,
 * and a backfill finds its index settled. Two clears are two clears.
 */
export function clearCollection(c: StoredCatalog, collection: string): Edit {
  const coll = c.collections[collection];
  if (!coll) badSchema(`the catalog has no collection "${collection}"`);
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
  if (ix.building) badSchema(`a newer schema is building index "${index}" of "${coll.name}"`);
  return ix.target;
}

/** Declared `index`, ready or building. Throws why writes do not maintain it under the declared spec. */
export function declaredIndex(coll: BoundCollection, index: string): BoundIndex {
  const r = coll.declared.get(index);
  if (r === undefined) badSchema(`"${coll.name}" has no index "${index}" in this schema`);
  if (!("kind" in r)) return r;
  const where = `index "${index}" of "${coll.name}"`;
  switch (r.kind) {
    case "missing":
      return badSchema(`the stored catalog has no ${where}`);
    case "spec-changed":
      return badSchema(`a newer schema redefined ${where}`);
    case "failed":
      throw new DocStoreError("index-failed", `${where} cannot hold the stored data (${r.reason})`, r.ids);
  }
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
      if (i.state.kind !== "failed") maintained.set(index, compile(id, rows, index, i));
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

function compile(collection: CollectionId, rows: Uint8Array, name: string, i: StoredIndex): BoundIndex {
  const { spec } = i;
  const paths = spec.by.map((f) => withoutArrayMark(f).split("."));
  const target = { ...spec, prefix: indexPrefix(collection, i.id), rowPrefix: rows };
  return { name, id: i.id, building: i.state.kind === "building", target, paths, text: spec.text?.split(".") };
}
