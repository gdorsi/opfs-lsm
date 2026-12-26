/**
 * One database driven through the public API next to an in-memory model of
 * it. `run` applies a command to both; `check` compares every kv key under
 * 0x64, every read and the change feed with what the model says.
 */
import "fake-indexeddb/auto";
import type { Db } from "@opfs-lsm/kv";
import { ingest, openHarnessDb } from "@opfs-lsm/kv/testing";
import { decodeTuple } from "@opfs-lsm/kv/tuple";
import { BEFORE, type Change } from "../../../src/changes.js";
import { openDocStore, type CollectionChange, type DocStore } from "../../../src/index.js";
import { whenIdle } from "../../../src/internal.js";
import { compareTuple, oracleEntries, entryOf, entryValue, results, stored, uniqueClash, type Doc } from "./oracle.js";
import { INDEXES, KEY_ONLY, schemaAt } from "./schema.js";

export type Cmd =
  | { readonly kind: "putMany"; readonly docs: readonly Doc[] }
  | { readonly kind: "modify"; readonly id: string; readonly fn: (d: Doc) => Doc }
  | { readonly kind: "modifyMany"; readonly ids: readonly string[]; readonly fn: (ds: readonly (Doc | undefined)[]) => readonly (Doc | null | undefined)[] }
  | { readonly kind: "deleteMany"; readonly ids: readonly string[] }
  | { readonly kind: "clear" }
  | { readonly kind: "reopen" }
  | { readonly kind: "ingest" }
  /** `during`: puts the handle on the version before makes while the new one backfills. They leave `u` and `ut` alone, so a unique backfill fails or not whatever they do. */
  | { readonly kind: "upgrade"; readonly names: readonly string[]; readonly during?: readonly Doc[] };
export type Labeled = Cmd & { readonly label: string };

export type IndexState = "ready" | "failed";
type Store = DocStore<any>;
type Coll = ReturnType<Store["collection"]>;

export class Violation extends Error {}
const fail = (what: string, got: unknown, want: unknown): never => {
  throw new Violation(`${what}\n  got:  ${show(got)}\n  want: ${show(want)}`);
};
const show = (v: unknown) => JSON.stringify(v, (_, x) => (x instanceof Uint8Array ? `bytes(${Array.from(x).join(",")})` : x));
const same = (a: unknown, b: unknown) => show(a) === show(b);
const fromUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const codeOf = async (p: Promise<unknown>): Promise<string | { ok: unknown }> => {
  try {
    return { ok: await p };
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
    throw err;
  }
};

let dbs = 0;

/** The model of what a write does: the documents after it, or the error code it must throw. */
function outcome(catalog: ReadonlyMap<string, IndexState>, docs: ReadonlyMap<string, Doc>, next: ReadonlyMap<string, Doc>): "document" | "unique" | undefined {
  const maintained = [...catalog].filter(([, s]) => s !== "failed").map(([n]) => INDEXES[n]!);
  for (const [id, d] of next) {
    if (same(docs.get(id), d)) continue;
    if (maintained.some((ix) => oracleEntries(d, ix) === "unindexable")) return "document";
  }
  return maintained.some((ix) => ix.unique && uniqueClash(next.values(), ix)) ? "unique" : undefined;
}

export class World {
  docs = new Map<string, Doc>();
  catalog = new Map<string, IndexState>();
  version = 1;
  names: readonly string[];
  readonly dbName = `implicit-${process.pid}-${++dbs}`;
  kv!: Db;
  store!: Store;
  private mirror!: Mirror;
  /** The documents after each command, at the seq a view read right after it. */
  readonly log: { seq: number; docs: ReadonlyMap<string, Doc>; catalog: ReadonlyMap<string, IndexState> }[] = [];
  /** Sync kv before the view that marks a state, for a handle that may lag another tab's writes. */
  syncMarks = false;
  private befores: { seq: number; id: string; index: string; got: unknown }[] = [];
  /** While an upgrade runs, which catalog a change was written under depends on timing, so `before` goes unchecked. */
  private upgrading = false;

  constructor(names: readonly string[]) {
    this.names = names;
  }

  get c(): Coll {
    return this.store.collection("d");
  }

  async open(): Promise<void> {
    this.kv = await openHarnessDb({ name: this.dbName, forceMemory: true, maxWalBytes: 1 << 30 });
    this.store = await openDocStore({ db: this.kv, ...schemaAt(this.version, this.names) });
    if (this.catalog.size === 0) for (const n of this.names) this.catalog.set(n, "ready");
    await this.follow();
  }

  async close(): Promise<void> {
    this.mirror?.stop();
    if (this.store) await whenIdle(this.store);
    await this.kv?.close();
  }

  private async follow(): Promise<void> {
    this.mirror?.stop();
    this.mirror = new Mirror(this.c, (e) => this.record(e));
    await this.mirror.ready();
    await this.mark();
  }

  private async mark(): Promise<void> {
    if (this.syncMarks) await this.kv.sync();
    const seq = await this.c.view(async (s) => s.seq);
    const last = this.log.at(-1);
    if (last && seq < last.seq) fail("kv seq went back", seq, `>= ${last.seq}`);
    this.log.push({ seq, docs: new Map(this.docs), catalog: new Map(this.catalog) });
  }

  /** `before` of every key-only index the model holds ready, read as the event arrives. */
  private record(e: CollectionChange<Doc>): void {
    if (e.kind !== "append" || this.upgrading) return;
    for (const ch of e.changes) {
      for (const index of KEY_ONLY) {
        if (this.catalog.get(index) !== "ready" || !this.names.includes(index)) continue;
        let got: unknown;
        try {
          got = (ch as Change<Doc>)[BEFORE](index);
        } catch (err) {
          got = { threw: String(err) };
        }
        this.befores.push({ seq: e.seq, id: ch.id, index, got });
      }
    }
  }

  async run(cmd: Cmd): Promise<void> {
    const c = this.c;
    switch (cmd.kind) {
      case "putMany": {
        const next = new Map(this.docs);
        for (const d of cmd.docs) next.set(d.id, stored(d));
        await this.write(next, c.putMany(cmd.docs as never));
        break;
      }
      case "modify": {
        const old = this.docs.get(cmd.id);
        if (!old) {
          const got = await codeOf(c.modify(cmd.id, cmd.fn as never));
          if (!same(got, { ok: undefined })) fail(`modify of a missing ${cmd.id}`, got, { ok: undefined });
          break;
        }
        const doc = stored(cmd.fn(old));
        const next = new Map(this.docs).set(cmd.id, doc);
        await this.write(next, c.modify(cmd.id, cmd.fn as never), doc);
        break;
      }
      case "modifyMany": {
        const out = cmd.fn(cmd.ids.map((id) => this.docs.get(id)));
        const next = new Map(this.docs);
        out.forEach((d, i) => {
          if (d === null) next.delete(cmd.ids[i]!);
          else if (d) next.set(cmd.ids[i]!, stored(d));
        });
        await this.write(next, c.modifyMany(cmd.ids, cmd.fn as never));
        break;
      }
      case "deleteMany": {
        const distinct = [...new Set(cmd.ids)];
        const want = distinct.filter((id) => this.docs.has(id)).length;
        const got = await c.deleteMany(cmd.ids);
        if (got !== want) fail("deleteMany count", got, want);
        for (const id of distinct) this.docs.delete(id);
        break;
      }
      case "clear":
        await c.clear();
        this.docs.clear();
        break;
      case "ingest":
        await ingest(this.kv);
        break;
      case "reopen":
        await this.close();
        await this.open();
        return;
      case "upgrade": {
        this.version++;
        const catalog = new Map<string, IndexState>();
        // A put while an index builds throws "document" for a value that index cannot hold, even one already stored, so whether such a put lands depends on timing.
        const writes = (cmd.during ?? []).filter((d) => cmd.names.every((n) => oracleEntries(stored({ ...this.docs.get(d.id), ...d }), INDEXES[n]!) !== "unindexable"));
        const before = new Map(this.docs);
        const after = new Map(this.docs);
        for (const d of writes) after.set(d.id, stored({ ...this.docs.get(d.id), ...d }));
        for (const n of cmd.names) {
          const kept = this.catalog.get(n) === "ready";
          const ix = INDEXES[n]!;
          // A put during the build can change any field but u and ut, so a field it rewrites decides a value failure as it lands.
          const bad = (docs: readonly Doc[]) => docs.some((d) => oracleEntries(d, ix) === "unindexable") || (ix.unique === true && uniqueClash(docs, ix));
          const failsBefore = bad([...before.values()]);
          if (!kept && failsBefore !== bad([...after.values()])) fail(`upgrade outcome of ${n} depends on timing`, cmd.names, "a schedule-free command");
          catalog.set(n, kept || !failsBefore ? "ready" : "failed");
        }
        const old = this.c;
        const opening = openDocStore({ db: this.kv, ...schemaAt(this.version, cmd.names) });
        const during = (async () => {
          for (const d of writes) {
            await new Promise((r) => setTimeout(r, 0));
            await old.put(stored({ ...this.docs.get(d.id), ...d }) as never);
          }
        })();
        this.upgrading = true;
        const [opened, wrote] = await Promise.allSettled([opening, during]);
        this.upgrading = false;
        if (opened.status === "rejected") throw opened.reason;
        if (wrote.status === "rejected") fail("a put during the upgrade", String(wrote.reason), "success");
        this.store = opened.value;
        this.docs = after;
        this.names = cmd.names;
        this.catalog = catalog;
        await this.follow();
        return;
      }
    }
    await this.mark();
  }

  private async write(next: Map<string, Doc>, p: Promise<unknown>, returned?: Doc): Promise<void> {
    const want = outcome(this.catalog, this.docs, next);
    const got = await codeOf(p);
    if (want !== undefined) {
      if (got !== want) fail("write outcome", got, want);
      return;
    }
    if (typeof got === "string") fail("write outcome", got, "success");
    if (returned && !same((got as { ok: unknown }).ok, returned)) fail("modify result", (got as { ok: unknown }).ok, returned);
    this.docs = next;
  }

  /** Every check of the current state. `universe` is every id a command may name. */
  async check(universe: readonly string[]): Promise<void> {
    await whenIdle(this.store);
    await this.checkKeys();
    await this.checkReads(universe);
    await this.mirror.reaches(this.docs);
    this.checkBefores();
  }

  /** Every kv key under 0x64: the catalog, one row per document, and exactly the entries the model derives in each index that is not failed. */
  private async checkKeys(): Promise<void> {
    const keys: { key: Uint8Array; value: Uint8Array }[] = [];
    for await (const e of this.kv.range({ start: Uint8Array.of(0x64), endExclusive: Uint8Array.of(0x65) })) keys.push({ key: e.key.slice(), value: e.value.slice() });
    const cat = keys.find((e) => e.key.length === 3 && e.key[1] === 0 && e.key[2] === 0);
    if (!cat) fail("catalog key", undefined, "present");
    const catalog = JSON.parse(fromUtf8.decode(cat!.value.subarray(8))) as {
      collections: Record<string, { id: number; indexes: Record<string, { id: number; spec: { by: string[]; unique: boolean }; state: { kind: string } }> }>;
    };
    const coll = catalog.collections["d"]!;
    const states = Object.fromEntries(Object.entries(coll.indexes).map(([n, i]) => [n, i.state.kind]));
    if (!same(Object.keys(states).sort(), [...this.catalog.keys()].sort()) || Object.entries(states).some(([n, s]) => s !== this.catalog.get(n))) {
      fail("catalog index states", states, Object.fromEntries(this.catalog));
    }
    const byId = new Map(Object.entries(coll.indexes).map(([n, i]) => [i.id, { name: n, ...i }]));
    const got: string[] = [];
    for (const { key, value } of keys) {
      if (key === cat!.key) continue;
      if (key[0] !== 0x64 || ((key[1]! << 8) | key[2]!) !== coll.id || key.length < 4) fail("a key outside the collection", key, `64 ${coll.id}`);
      if (key[3] === 0) {
        got.push(`row ${fromUtf8.decode(key.subarray(4))} ${fromUtf8.decode(value)}`);
        continue;
      }
      const ix = byId.get(key[3]!);
      if (!ix || ix.state.kind === "failed") fail("an entry of no live index", key, [...byId.keys()]);
      const { values, end } = decodeTuple(key, ix!.spec.by.length, 4);
      const id = ix!.spec.unique ? (end === key.length ? fromUtf8.decode(value) : fail("unique key with a tail", key, "no tail")) : fromUtf8.decode(key.subarray(end));
      got.push(`${ix!.name} ${show(values)} ${id} ${ix!.spec.unique ? "" : fromUtf8.decode(value)}`);
    }
    const want: string[] = [];
    for (const d of this.docs.values()) want.push(`row ${d.id} ${JSON.stringify(d)}`);
    for (const [n, s] of this.catalog) {
      if (s === "failed") continue;
      const ix = INDEXES[n]!;
      for (const d of this.docs.values()) {
        const es = oracleEntries(d, ix);
        if (es === "unindexable") fail(`model holds ${d.id}, which ${n} cannot hold`, d, "indexable");
        for (const h of es as ReturnType<typeof results>) want.push(`${n} ${show(h.values)} ${h.id} ${ix.unique ? "" : entryValue(h, ix)}`);
      }
    }
    got.sort();
    want.sort();
    if (!same(got, want)) fail("kv keys under 0x64 (catalog left out)", diff(got, want), "no difference");
  }

  /** Reads through this handle, of every index in `names`: one the stored catalog lacks throws "schema". */
  async checkReads(universe: readonly string[], names: readonly string[] = this.names): Promise<void> {
    const c = this.c;
    const docs = [...this.docs.values()];
    const gotDocs = await c.getMany(universe);
    if (!same(gotDocs, universe.map((id) => this.docs.get(id)))) fail("getMany", gotDocs, universe.map((id) => this.docs.get(id)));
    const want = (index: string | undefined) => results(docs, index === undefined ? undefined : INDEXES[index], {}).map((h) => entryOf(h, index === undefined ? undefined : INDEXES[index]));
    for (const index of [undefined, ...names]) {
      const q = index === undefined ? {} : { index };
      if (index !== undefined && !this.catalog.has(index)) {
        const code = await codeOf(c.queryIds(q as never));
        if (code !== "schema") fail(`query of ${index}, which the stored catalog lacks`, code, "schema");
        continue;
      }
      if (index !== undefined && this.catalog.get(index) === "failed") {
        const code = await codeOf(c.queryIds(q as never));
        if (code !== "index-failed") fail(`query of failed ${index}`, code, "index-failed");
        continue;
      }
      const entries = (await c.queryEntries(q as never)).entries;
      if (!same(entries, want(index))) fail(`queryEntries ${index ?? "rows"}`, entries, want(index));
      const count = await c.count(q as never);
      if (count !== entries.length) fail(`count ${index ?? "rows"}`, count, entries.length);
    }
  }

  /** `before(index)` is the document's entries in the state just before its seq. */
  private checkBefores(): void {
    for (const b of this.befores) {
      const prev = this.log.findLast((l) => l.seq < b.seq);
      if (!prev) fail("an event at or before the first state", b.seq, `> ${this.log[0]?.seq}`);
      const doc = prev!.docs.get(b.id);
      const es = doc ? oracleEntries(doc, INDEXES[b.index]!) : [];
      const want = (es === "unindexable" ? [] : es).sort((x, y) => compareTuple(x.values, y.values)).map((h) => ({ id: h.id, values: h.values }));
      if (!same(b.got, want)) fail(`before("${b.index}") of ${b.id} at seq ${b.seq}`, b.got, want);
    }
    this.befores = [];
  }
}

function diff(got: string[], want: string[]): { extra: string[]; missing: string[] } {
  const w = new Map<string, number>();
  for (const s of want) w.set(s, (w.get(s) ?? 0) + 1);
  const extra: string[] = [];
  for (const s of got) {
    const n = w.get(s) ?? 0;
    if (n === 0) extra.push(s);
    else w.set(s, n - 1);
  }
  return { extra, missing: [...w].flatMap(([s, n]) => Array<string>(n).fill(s)) };
}

/** The reader README "Changes" describes: subscribe, read a snapshot, apply the events above its seq, read again on a gap. */
class Mirror {
  readonly docs = new Map<string, Doc>();
  private seen = 0;
  private held: CollectionChange<Doc>[] | undefined;
  private loading: Promise<void> = Promise.resolve();
  private readonly off: () => void;

  constructor(
    private readonly c: Coll,
    private readonly tap: (e: CollectionChange<Doc>) => void,
  ) {
    this.off = c.changes((e) => {
      this.tap(e as CollectionChange<Doc>);
      this.apply(e as CollectionChange<Doc>);
    });
    this.load();
  }

  stop(): void {
    this.off();
  }

  ready(): Promise<void> {
    return this.loading;
  }

  private load(): void {
    this.held = [];
    this.loading = this.c
      .view(async (snap) => {
        this.docs.clear();
        for (const d of (await snap.query({})).docs) this.docs.set((d as Doc).id, d as Doc);
        this.seen = snap.seq;
      })
      .then(() => {
        const replay = this.held!;
        this.held = undefined;
        for (const e of replay) this.apply(e);
      });
  }

  private apply(e: CollectionChange<Doc>): void {
    if (this.held) this.held.push(e);
    else if (e.kind === "gap") this.load();
    else if (e.kind === "append" && e.seq > this.seen) {
      for (const ch of e.changes) {
        if (ch.deleted) this.docs.delete(ch.id);
        else this.docs.set(ch.id, ch.doc as Doc);
      }
    }
  }

  async reaches(want: ReadonlyMap<string, Doc>): Promise<void> {
    for (let i = 0; i < 200; i++) {
      await this.loading;
      if (this.held === undefined && same(Object.fromEntries([...this.docs].sort()), Object.fromEntries([...want].sort()))) return;
      await new Promise((r) => setTimeout(r, 0));
    }
    fail("the change-feed mirror", Object.fromEntries(this.docs), Object.fromEntries(want));
  }
}
