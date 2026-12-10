/**
 * IMP-CATALOG: the catalog survives every schema change. For every catalog
 * reachable by opens at higher versions, backfills settling an index ready or
 * failed, and clears, starting from no catalog:
 * - collection ids are distinct and below nextCollectionId, index ids are
 *   distinct within their collection and below its nextIndexId, and an id
 *   that appears is above every id its counter handed out before, so a
 *   (collection id, index id) never names a second definition in a lineage;
 * - an index kept by name and definition keeps its id and state; a new one is
 *   building in a stored collection and ready in a new one;
 * - the prefixes an edit deletes are exactly those of the collections it
 *   drops or clears and of the indexes it removes, redefines or fails, never
 *   the catalog key and never an index that is still live after a schema change;
 * - opening again with the same schema writes nothing, a lower version writes
 *   nothing, and any other schema at the stored version throws "schema";
 * - the stored bytes parse back to the same catalog, and `bind` maintains
 *   exactly the indexes that are not failed.
 *
 * Exhaustive: every sequence of DEPTH steps (default 3) over two collections,
 * two index names, two definitions per index and every drop list, with
 * every settle and clear the state allows.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/catalog-transitions.ts [DEPTH]
 */
import { bind, clearCollection, encodeCatalog, normalizeSchema, parseCatalog, reconcile, settleIndex, type Edit, type StoredCatalog } from "../../src/catalog.js";
import { collectionPrefix, indexPrefix, CATALOG_KEY, compareBytes, hasPrefix, type CollectionId, type IndexId } from "../../src/keys.js";

const DEPTH = Number(process.argv[2] ?? 3);
const SPECS: Record<string, object> = { S1: { by: "f" }, S2: { by: "f", unique: true } };
const COLLS = ["a", "b"];

type Decl = { version: number; collections: Record<string, Record<string, string>>; drop: string[] };

/** Every shape a declaration can take over the universe; the version is set per open. */
function shapes(): Omit<Decl, "version">[] {
  const perColl: (Record<string, string> | undefined)[] = [undefined];
  for (const i of [undefined, "S1", "S2"]) for (const j of [undefined, "S1", "S2"]) {
    const m: Record<string, string> = {};
    if (i) m["i"] = i;
    if (j) m["j"] = j;
    perColl.push(m);
  }
  const out: Omit<Decl, "version">[] = [];
  for (const ca of perColl) for (const cb of perColl) {
    const collections: Record<string, Record<string, string>> = {};
    if (ca) collections["a"] = ca;
    if (cb) collections["b"] = cb;
    const free = COLLS.filter((c) => !collections[c]);
    for (let mask = 0; mask < 1 << free.length; mask++) out.push({ collections, drop: free.filter((_, k) => mask & (1 << k)) });
  }
  return out;
}
const SHAPES = shapes();

const normalized = new Map<string, ReturnType<typeof normalizeSchema>>();
const normalize = (d: Decl) => {
  const key = JSON.stringify(d);
  let n = normalized.get(key);
  if (!n) normalized.set(key, (n = declare(d)));
  return n;
};
const declare = (d: Decl) =>
  normalizeSchema({
    version: d.version,
    collections: Object.fromEntries(Object.entries(d.collections).map(([c, ix]) => [c, { indexes: Object.fromEntries(Object.entries(ix).map(([n, s]) => [n, SPECS[s]])) }])),
    drop: d.drop,
  } as never);

const show = (v: unknown) => JSON.stringify(v, (_, x) => (x instanceof Uint8Array ? Array.from(x) : x));
class Violation extends Error {}
const check = (ok: boolean, what: string, ctx: unknown) => {
  if (!ok) throw new Violation(`${what}: ${show(ctx)}`);
};
const codeOf = (f: () => unknown): string => {
  try {
    f();
    return "no error";
  } catch (err) {
    return (err as { code?: string }).code ?? String(err);
  }
};

type Step = { label: string; edit: Edit | undefined; kind: "open" | "settle" | "clear"; settled?: { cid: number; iid: number; to: string } };
const live = (c: StoredCatalog) => Object.entries(c.collections).flatMap(([name, coll]) => Object.entries(coll.indexes).map(([n, i]) => ({ name, cid: coll.id, index: n, ...i })));
const prefixOf = (cid: number, iid?: number) => (iid === undefined ? collectionPrefix(cid as CollectionId) : indexPrefix(cid as CollectionId, iid as IndexId));
const sameBytes = (a: Uint8Array, b: Uint8Array) => compareBytes(a, b) === 0;

function invariants(prev: StoredCatalog | undefined, step: Step, next: StoredCatalog, decl: Decl | undefined): void {
  const ctx = { step: step.label, prev, next };
  // Ids.
  const cids = Object.values(next.collections).map((c) => c.id);
  check(new Set(cids).size === cids.length, "collection ids distinct", ctx);
  for (const coll of Object.values(next.collections)) {
    check(coll.id >= 1 && coll.id <= 0xffff && coll.id < next.nextCollectionId, "collection id in range and below the counter", ctx);
    const iids = Object.values(coll.indexes).map((i) => i.id);
    check(new Set(iids).size === iids.length, "index ids distinct in a collection", ctx);
    for (const iid of iids) check(iid >= 1 && iid <= 0xff && iid < coll.nextIndexId, "index id in range and below the counter", ctx);
  }
  check(!prev || next.nextCollectionId >= prev.nextCollectionId, "nextCollectionId never decreases", ctx);
  check(!prev || next.lineage === prev.lineage, "every step keeps the lineage", ctx);
  // Freshness: what is new in `next` got an id its counter had not handed out.
  for (const [name, coll] of Object.entries(next.collections)) {
    const was = prev && Object.values(prev.collections).find((c) => c.id === coll.id);
    if (!was) {
      check(!prev || coll.id >= prev.nextCollectionId, "a new collection id is fresh", ctx);
      continue;
    }
    check(prev!.collections[name] === was, "a collection id keeps its name", ctx);
    check(coll.nextIndexId >= was.nextIndexId, "nextIndexId never decreases", ctx);
    for (const [n, i] of Object.entries(coll.indexes)) {
      const old = Object.entries(was.indexes).find(([, j]) => j.id === i.id);
      if (!old) check(i.id >= was.nextIndexId, "a new index id is fresh", ctx);
      else check(old[0] === n && show(old[1].spec) === show(i.spec), "an index id keeps its name and definition", ctx);
    }
  }
  // States and drops of each kind of step.
  const drop = step.edit?.drop ?? [];
  check(!drop.some((p) => hasPrefix(CATALOG_KEY, p)), "no drop covers the catalog key", ctx);
  const covered = (cid: number, iid: number) => drop.some((p) => hasPrefix(prefixOf(cid, iid), p));
  const before = prev ? live(prev) : [];
  const after = live(next);
  if (step.kind === "open" && step.edit) {
    for (const i of after) {
      const was = before.find((b) => b.cid === i.cid && b.id === i.id);
      if (was) check(show(was.state) === show(i.state), "a kept index keeps its state", ctx);
      else check(i.state.kind === (prev && Object.values(prev.collections).some((c) => c.id === i.cid) ? "building" : "ready"), "a new index builds in a stored collection, is ready in a new one", ctx);
      check(!covered(i.cid, i.id), "an open never deletes the entries of a live index", ctx);
    }
    for (const b of before) {
      const gone = !after.some((i) => i.cid === b.cid && i.id === b.id);
      if (gone && b.state.kind !== "failed") check(covered(b.cid, b.id), "an open deletes the entries of every index it removes or redefines", ctx);
    }
    for (const [name, coll] of Object.entries(prev?.collections ?? {})) {
      const dropped = !Object.values(next.collections).some((c) => c.id === coll.id);
      check(dropped === decl!.drop.includes(name), "a collection leaves the catalog iff it is dropped", ctx);
      check(dropped === drop.some((p) => sameBytes(p, prefixOf(coll.id))), "a dropped collection's prefix is deleted", ctx);
    }
    for (const p of drop) {
      const isColl = p.length === 3;
      const known = isColl ? Object.values(prev?.collections ?? {}).some((c) => sameBytes(prefixOf(c.id), p)) : before.some((b) => sameBytes(prefixOf(b.cid, b.id), p) && b.state.kind !== "failed");
      check(known, "an open deletes only prefixes of stored collections and of indexes that are not failed", ctx);
    }
  }
  if (step.kind === "settle") {
    const { cid, iid, to } = step.settled!;
    for (const i of after) {
      const was = before.find((b) => b.cid === i.cid && b.id === i.id)!;
      check(was !== undefined, "a settle adds no index", ctx);
      check(show(i.state.kind) === show(i.cid === cid && i.id === iid ? to : was.state.kind), "a settle changes only its index", ctx);
    }
    check(show(drop) === show(to === "failed" ? [prefixOf(cid, iid)] : []), "a failed index loses its entries, a ready one keeps them", ctx);
  }
  if (step.kind === "clear") {
    check(drop.length === 1 && drop[0]!.length === 3, "a clear deletes one collection prefix", ctx);
    for (const i of after) {
      const was = before.find((b) => b.cid === i.cid && b.id === i.id)!;
      const cleared = sameBytes(drop[0]!, prefixOf(i.cid));
      check(i.state.kind === (cleared && was.state.kind !== "failed" ? "ready" : was.state.kind), "a clear makes the collection's live indexes ready and keeps the failed ones", ctx);
    }
  }
  // Round trip, idempotence, and the reads of a handle.
  check(show(parseCatalog(encodeCatalog(next))) === show(next), "the stored bytes parse back to the catalog", ctx);
  if (decl) {
    const d = normalize(decl);
    check(codeOf(() => reconcile(next, d)) === "no error" && reconcile(next, d) === undefined, "opening again with the same schema writes nothing", ctx);
    if (decl.version > 1) check(reconcile(next, normalize({ ...decl, version: decl.version - 1 })) === undefined, "a lower version writes nothing", ctx);
    const b = bind(encodeCatalog(next), next, d);
    for (const [name, coll] of b.collections) {
      const stored = next.collections[name]!;
      const want = Object.entries(stored.indexes).filter(([, i]) => i.state.kind !== "failed").map(([n]) => n).sort();
      check(show(coll.maintained.map((p) => p.name).sort()) === show(want), "bind maintains exactly the indexes that are not failed", ctx);
    }
  }
}

/** The steps from `c`: an open of every shape at the next version, every settle of a building index, every clear. */
function steps(c: StoredCatalog | undefined): { step: Step; next: StoredCatalog; decl?: Decl }[] {
  const out: { step: Step; next: StoredCatalog; decl?: Decl }[] = [];
  const version = (c?.version ?? 0) + 1;
  for (const shape of SHAPES) {
    const decl = { ...shape, version };
    let edit: Edit | undefined;
    const code = codeOf(() => (edit = reconcile(c, normalize(decl))));
    if (code !== "no error") {
      check(code === "schema", "an open fails only with schema", { c, decl, code });
      continue;
    }
    out.push({ step: { label: `open ${show(decl)}`, edit, kind: "open" }, next: edit?.catalog ?? c!, decl });
  }
  if (!c) return out;
  for (const i of live(c)) {
    if (i.state.kind !== "building") continue;
    for (const to of ["ready", "failed"] as const) {
      const state = to === "ready" ? { kind: to } : { kind: to, reason: "unique" as const, ids: ["x"] };
      const ref = { lineage: c.lineage, collection: i.cid as CollectionId, index: i.id as IndexId };
      const edit = settleIndex(c, ref, state);
      check(edit !== undefined, "a building index settles", { c, i });
      check(settleIndex(edit!.catalog, ref, state) === undefined, "a settle is applied once", { c, i });
      out.push({ step: { label: `settle ${i.name}.${i.index} ${to}`, edit, kind: "settle", settled: { cid: i.cid, iid: i.id, to } }, next: edit!.catalog });
    }
  }
  for (const name of Object.keys(c.collections)) {
    const edit = clearCollection(c, name);
    out.push({ step: { label: `clear ${name}`, edit, kind: "clear" }, next: edit.catalog });
  }
  return out;
}

/** Any other shape at the stored version throws "schema" or writes nothing. */
function sameVersionChecks(c: StoredCatalog): void {
  for (const shape of SHAPES) {
    let edit: Edit | undefined;
    const code = codeOf(() => (edit = reconcile(c, normalize({ ...shape, version: c.version }))));
    check(code === "schema" || (code === "no error" && edit === undefined), "the stored version takes its own schema or throws schema", { c, shape, code });
  }
}

const t0 = performance.now();
let transitions = 0;
const trail: string[] = [];
/** Two paths to the same catalog under the same last schema have the same steps after them: explore one. Each first open draws its own lineage, which changes no later step. */
const seen = new Set<string>();
function walk(c: StoredCatalog | undefined, depth: number, decl: Decl | undefined): void {
  const key = `${depth} ${JSON.stringify(c && { ...c, lineage: undefined })} ${JSON.stringify(decl?.collections)} ${decl?.drop}`;
  if (seen.has(key)) return;
  seen.add(key);
  if (c) sameVersionChecks(c);
  if (depth === 0) return;
  for (const s of steps(c)) {
    trail.push(s.step.label);
    invariants(c, s.step, s.next, s.decl ?? (decl && { ...decl, version: s.next.version }));
    transitions++;
    walk(s.next, depth - 1, s.decl ?? decl);
    trail.pop();
  }
}
try {
  walk(undefined, DEPTH, undefined);
} catch (err) {
  console.error(`VIOLATION after ${trail.join(" ; ")}\n${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
console.log(`IMP-CATALOG VERIFIED: ${transitions} transitions (${seen.size} distinct states) to depth ${DEPTH} over ${SHAPES.length} schema shapes, ${((performance.now() - t0) / 1000).toFixed(1)} s`);
