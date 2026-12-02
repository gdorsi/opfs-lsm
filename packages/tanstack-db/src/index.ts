import type { Collection, CollectionChange, DocChange, JsonDoc } from "@opfs-lsm/docstore";
import { ClosedError } from "@opfs-lsm/kv";
import { withCollectionConfigFactory } from "@tanstack/db";
import type {
  BaseCollectionConfig,
  ChangeMessageOrDeleteKeyMessage,
  CollectionConfig,
  LoadSubsetOptions,
  PendingMutation,
  SyncAppliedReceipt,
  SyncConfig,
  UtilsRecord,
} from "@tanstack/db";
import { compile, planLoad, type Order } from "./plan.js";
import { atOrBefore, boundaryOf, read, type Boundary, type Snapshot } from "./read.js";

const closedError = (reason: "close" | "destroyed") => new ClosedError(reason === "destroyed" ? "database was destroyed" : "database is closed");

/**
 * A TanStack collection config without the parts this adapter owns: it keys
 * rows by their `id`, persists every mutation itself and takes the sync mode
 * from `syncMode`.
 */
export interface DocstoreCollectionConfig<T extends JsonDoc, Ix>
  extends Omit<
    BaseCollectionConfig<T, string, never>,
    "getKey" | "onInsert" | "onUpdate" | "onDelete" | "syncMode" | "utils" | "schema"
  > {
  /** A docstore collection. The caller owns its kv handle and DocStore, and many TanStack collections can share them. */
  collection: Collection<T, Ix>;
  /**
   * `"eager"` (the default) loads every document on start. `"on-demand"`
   * loads only what live queries ask for, read through the collection's
   * indexes.
   */
  syncMode?: "eager" | "on-demand";
}

export interface DocstoreCollectionUtils<T extends JsonDoc = JsonDoc> extends UtilsRecord {
  /**
   * Persist a manual transaction's mutations in one kv transaction: those
   * of every collection created from these options, so one call is enough.
   * Call it from `createTransaction({ mutationFn })`.
   */
  acceptMutations(transaction: { mutations: ReadonlyArray<PendingMutation<any>> }): Promise<void>;
  /**
   * Read `ids` and write them in one kv transaction, so no other write lands
   * between the read and the write, from this tab or another. `merge` gets the
   * stored documents in the order of `ids` (undefined = absent) and returns one
   * entry per id: a document to store, `null` to delete, `undefined` to leave
   * as is. `merge` may run more than once, the first time on what this tab
   * last saw, so it must be pure and accept any stored state. Resolves once
   * this collection shows the write, when it will show it: always for an eager
   * collection, and for an on-demand one when a loaded query keeps the
   * document. While another transaction on the collection is persisting, it
   * resolves before the collection shows the write: TanStack applies the
   * synced row once that transaction settles. Rejects
   * with DocStoreError "document", writing nothing, when
   * `merge` returns the wrong number of entries or a document under another id.
   */
  transact(
    ids: readonly string[],
    merge: (docs: ReadonlyArray<T | undefined>) => ReadonlyArray<T | null | undefined>,
  ): Promise<void>;
}

type Options<T extends JsonDoc> = CollectionConfig<T, string, never, DocstoreCollectionUtils<T>> & {
  id: string;
  utils: DocstoreCollectionUtils<T>;
  schema?: never;
};

type Docs = Collection<JsonDoc, unknown>;

export function docstoreCollectionOptions<T extends JsonDoc, Ix>(config: DocstoreCollectionConfig<T, Ix>): Options<T> {
  const { collection, syncMode = "eager", ...base } = config;
  const docs = collection as unknown as Docs;
  const id = base.id ?? `opfs-lsm:${collection.name}`;
  // Every collection created from these options shares their handlers and utils.
  const owners = new Set<unknown>();
  // An on-demand run applies every change as it arrives, so only an eager
  // run can hold a write back while it loads.
  const runs = new Set<EagerRun>();

  const sync: SyncConfig<JsonDoc, string>["sync"] = (params) => {
    owners.add(params.collection);
    if (syncMode === "on-demand") {
      const run = new DemandRun(docs, params);
      run.start();
      return { cleanup: () => run.stop(), loadSubset: (options) => run.load(options), unloadSubset: (options) => run.unload(options) };
    }
    const run = new EagerRun(docs, params);
    runs.add(run);
    run.start();
    return () => {
      run.stop();
      runs.delete(run);
    };
  };

  const settled = () => Promise.all([...runs].map((run) => run.settled()));

  const persist = async (mutations: ReadonlyArray<PendingMutation<any>>): Promise<void> => {
    const last = new Map<string, PendingMutation<any>>();
    for (const m of mutations) if (owners.has(m.collection)) last.set(String(m.key), m);
    if (last.size === 0) return;
    const writes = [...last.values()];
    const deletes = writes.filter((m) => m.type === "delete");
    if (deletes.length === 0) await docs.putMany(writes.map((m) => m.modified as JsonDoc));
    else if (deletes.length === writes.length) await docs.deleteMany([...last.keys()]);
    else await docs.modifyMany([...last.keys()], () => writes.map((m) => (m.type === "delete" ? null : (m.modified as JsonDoc))));
    // docstore reported the write before it resolved, so a live run already
    // committed it. A loading run commits it with its snapshot; wait for that,
    // so the optimistic row is not dropped before the synced one shows.
    await settled();
  };

  const transact: DocstoreCollectionUtils<T>["transact"] = async (ids, merge) => {
    await collection.modifyMany(ids, merge);
    await settled();
  };

  const handler = ({ transaction }: { transaction: { mutations: ReadonlyArray<PendingMutation<any>> } }) =>
    persist(transaction.mutations);

  const options: Options<T> = {
    ...base,
    id,
    getKey: (doc) => doc.id,
    syncMode,
    sync: { sync: sync as unknown as SyncConfig<T, string>["sync"], rowUpdateMode: "full" },
    onInsert: handler,
    onUpdate: handler,
    onDelete: handler,
    utils: { acceptMutations: (transaction) => persist(transaction.mutations), transact },
  };
  // Each DbClient materializes its own options.
  return withCollectionConfigFactory(options, () => docstoreCollectionOptions({ ...config, id }));
}

type SyncParams = Parameters<SyncConfig<JsonDoc, string>["sync"]>[0];
type Append = Extract<CollectionChange<JsonDoc>, { kind: "append" }>;
type Message = ChangeMessageOrDeleteKeyMessage<JsonDoc, string>;

/** Reads in flight from one snapshot. The events that arrive meanwhile are replayed once it lands. */
type Load = { readonly buffer: Append[]; readonly done: PromiseWithResolvers<void> };

type Loading = { readonly kind: "loading" } & Load;
type Phase = Loading | { readonly kind: "live" } | { readonly kind: "stopped" };

/** Eager: every document, read from one snapshot, then the change feed. */
class EagerRun {
  private phase: Phase = { kind: "stopped" };
  private syncedThrough = 0;
  private unsubscribe: (() => void) | undefined;

  constructor(
    private readonly docs: Docs,
    private readonly p: SyncParams,
  ) {}

  start(): void {
    try {
      this.unsubscribe = this.docs.changes((event) => this.onChange(event));
    } catch (err) {
      this.p.fail(err);
      return;
    }
    this.load();
  }

  stop(): void {
    const was = this.phase;
    this.phase = { kind: "stopped" };
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (was.kind === "loading") was.done.resolve();
  }

  settled(): Promise<void> {
    return this.phase.kind === "loading" ? this.phase.done.promise : Promise.resolve();
  }

  private fail(err: unknown): void {
    this.stop();
    this.p.fail(err);
  }

  private onChange(event: CollectionChange<JsonDoc>): void {
    switch (event.kind) {
      case "append":
        if (this.phase.kind === "loading") this.phase.buffer.push(event);
        else if (event.seq > this.syncedThrough) this.commit(undefined, [event]);
        return;
      case "gap":
        this.load();
        return;
      case "closed":
        this.fail(closedError(event.reason));
        return;
    }
  }

  /** A snapshot replaces the synced rows, so the first load, a gap and a restarted run all read the same way. */
  private load(): void {
    const prev = this.phase.kind === "loading" ? this.phase : undefined;
    const mine: Loading = { kind: "loading", buffer: prev?.buffer ?? [], done: prev?.done ?? Promise.withResolvers() };
    this.phase = mine;
    void this.docs.view(async (snap) => ({ at: snap.seq, docs: (await snap.query({})).docs })).then(
      (snapshot) => {
        if (this.phase !== mine) return;
        this.commit(
          snapshot,
          mine.buffer.filter((e) => e.seq > snapshot.at),
        );
        if (this.phase !== mine) return;
        this.phase = { kind: "live" };
        this.p.markReady();
        mine.done.resolve();
      },
      (err: unknown) => {
        if (this.phase !== mine) return;
        this.fail(err);
      },
    );
  }

  private commit(snapshot: { readonly at: number; readonly docs: readonly JsonDoc[] } | undefined, events: readonly Append[]): void {
    try {
      const writes: Message[] = [];
      for (const doc of snapshot?.docs ?? []) writes.push({ type: "update", value: doc });
      for (const event of events) {
        for (const c of event.changes) writes.push(c.deleted ? { type: "delete", key: c.id } : { type: "update", value: c.doc! });
      }
      this.p.begin(snapshot ? { snapshot: true } : undefined);
      for (const write of writes) this.p.write(write);
      this.p.commit();
    } catch (err) {
      this.fail(err);
      return;
    }
    this.syncedThrough = Math.max(this.syncedThrough, snapshot?.at ?? 0, events.at(-1)?.seq ?? 0);
  }
}

type Match = (doc: JsonDoc) => boolean;

/** A read that owes only the first `limit` rows in `order` among those `match` keeps. */
type First = { readonly order: Order; readonly limit: number; readonly match: Match };

type DemandState =
  | { readonly kind: "loading"; readonly load: Load }
  | { readonly kind: "loaded"; readonly at: number; readonly boundary: Boundary | undefined }
  | { readonly kind: "released" };

/**
 * One `loadSubset` request. While it lives, it keeps the rows that pass
 * `match` in memory, following writes. A loaded ordered demand with a
 * boundary keeps only the rows at or before it.
 *
 * `first` is the window of the request as planned over the declared indexes.
 * A load may read another index, or every document, when the one serving
 * the order is not ready, and the window still trims what the load held.
 */
type Demand = {
  readonly options: LoadSubsetOptions;
  readonly match: Match;
  /** The `where` of each read `planLoad` makes of `options`, compiled, by position. */
  readonly matches: readonly Match[];
  readonly first: First | undefined;
  state: DemandState;
};

/** A row TanStack holds, and the seq of the state it holds. Changes at or below that seq are already in it. */
type Synced = { readonly seq: number; readonly doc: JsonDoc };

type DemandPhase =
  | {
      readonly kind: "live";
      readonly demands: Map<LoadSubsetOptions, Demand>;
      readonly synced: Map<string, Synced>;
      readonly loads: Set<Load>;
    }
  | { readonly kind: "stopped" };
type Live = Extract<DemandPhase, { kind: "live" }>;

/** The sync writes of one TanStack transaction, applied to `synced` as they are made. */
class Batch {
  readonly messages: Message[] = [];
  constructor(private readonly synced: Map<string, Synced>) {}

  put(doc: JsonDoc, seq: number): void {
    this.synced.set(doc.id, { seq, doc });
    this.messages.push({ type: "update", value: doc });
  }

  /** A delete of a row TanStack does not hold would name a key it does not know, so it is dropped. */
  remove(id: string): void {
    if (this.synced.delete(id)) this.messages.push({ type: "delete", key: id });
  }
}

/** On-demand: the rows live queries ask for, read through the collection's indexes. */
class DemandRun {
  private phase: DemandPhase = { kind: "stopped" };
  private unsubscribe: (() => void) | undefined;
  /** Fetches whose promise has not settled. */
  private unsettled = 0;
  /** Whether a change was committed while some fetch was unsettled. */
  private changedMidLoad = false;
  /** Whether rows no live demand keeps may be held, for `evict` to drop. */
  private evictOwed = false;

  constructor(
    private readonly docs: Docs,
    private readonly p: SyncParams,
  ) {}

  start(): void {
    try {
      this.unsubscribe = this.docs.changes((event) => this.onChange(event));
    } catch (err) {
      this.p.fail(err);
      return;
    }
    this.phase = { kind: "live", demands: new Map(), synced: new Map(), loads: new Set() };
    this.p.markReady();
  }

  stop(): void {
    const was = this.phase;
    this.phase = { kind: "stopped" };
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (was.kind === "stopped") return;
    for (const load of was.loads) load.done.resolve();
  }

  private fail(err: unknown): void {
    this.stop();
    this.p.fail(err);
  }

  load(options: LoadSubsetOptions): Promise<void> {
    if (this.phase.kind === "stopped") return Promise.reject(new Error("the sync run has stopped"));
    let demand: Demand;
    try {
      const reads = planLoad(options, this.docs.indexes);
      const matches = reads.map((r) => compile(r.where));
      const { plan } = reads[0]!;
      const first = plan.kind === "ranges" && plan.first ? { ...plan.first, match: matches[0]! } : undefined;
      demand = { options, match: options.cursor ? compile(options.where) : matches[0]!, matches, first, state: { kind: "released" } };
    } catch (err) {
      return Promise.reject(err);
    }
    const replaced = this.phase.demands.get(options);
    if (replaced) replaced.state = { kind: "released" };
    this.phase.demands.set(options, demand);
    return this.fetch(this.phase, [demand], false);
  }

  unload(options: LoadSubsetOptions): void {
    if (this.phase.kind === "stopped") return;
    const { demands } = this.phase;
    const demand = demands.get(options);
    if (!demand) return;
    demands.delete(options);
    demand.state = { kind: "released" };
    this.evict();
  }

  private onChange(event: CollectionChange<JsonDoc>): void {
    if (this.phase.kind === "stopped") return;
    switch (event.kind) {
      case "append": {
        const live = this.phase;
        for (const load of live.loads) load.buffer.push(event);
        const batch = new Batch(live.synced);
        for (const change of event.changes) this.decide(live, batch, change, event.seq);
        const bounded = this.bound(live);
        this.apply(batch);
        if (bounded) this.evict();
        return;
      }
      case "gap":
        // Writes may have been missed: read every demand again, and every row TanStack holds.
        // Rows that read fails to refresh could be stale, so the collection fails rather than keep them as ready.
        // A load in flight lacks the missed writes, so replaying its buffer could put back a row they changed.
        for (const load of this.phase.loads) load.buffer.length = 0;
        void this.fetch(this.phase, [...this.phase.demands.values()], true).catch((err: unknown) => {
          if (this.phase.kind === "stopped") return;
          this.fail(err);
        });
        return;
      case "closed":
        this.fail(closedError(event.reason));
        return;
    }
  }

  /**
   * Whether some live demand keeps a row. A loading demand keeps every row it
   * matches; a loaded one the rows at or before its boundary, so a row that
   * moves past every boundary leaves memory. TanStack fills a window from the
   * rows it holds, and a row past the boundary may sort after a row no load
   * returned. For a row TanStack does not hold, `seq` skips the demands
   * whose snapshot already decided on it.
   */
  private wants(live: Live, doc: JsonDoc, seq?: number): boolean {
    for (const d of live.demands.values()) {
      if (d.state.kind === "released" || !d.match(doc)) continue;
      if (d.state.kind === "loading") return true;
      if (seq !== undefined && seq <= d.state.at) continue;
      if (!d.state.boundary || atOrBefore(doc, d.state.boundary)) return true;
    }
    return false;
  }

  /**
   * A limited demand whose load found fewer rows than its limit has no
   * boundary, so it keeps every row it matches, and it has taken each one
   * written since. Once those reach its limit, it takes the boundary a load
   * would set now, and the rows past it can go. Returns whether one did.
   */
  private bound(live: Live): boolean {
    let bounded = false;
    for (const d of live.demands.values()) {
      const { first } = d;
      if (d.state.kind !== "loaded" || d.state.boundary || !first) continue;
      const held: JsonDoc[] = [];
      for (const row of live.synced.values()) if (first.match(row.doc)) held.push(row.doc);
      const boundary = boundaryOf(held, first);
      if (!boundary) continue;
      d.state = { ...d.state, boundary };
      bounded = true;
    }
    return bounded;
  }

  private decide(live: Live, batch: Batch, change: DocChange<JsonDoc>, seq: number): void {
    const row = live.synced.get(change.id);
    if (row ? row.seq >= seq : live.demands.size === 0) return;
    if (change.deleted) return batch.remove(change.id);
    const doc = change.doc!;
    if (this.wants(live, doc, row ? undefined : seq)) batch.put(doc, seq);
    else batch.remove(change.id);
  }

  /**
   * Read `demands` from one snapshot and commit their rows. With `resync`,
   * also read every row TanStack holds, which drops the rows deleted
   * meanwhile. The rows no demand keeps any more are left to `evict`. A
   * demand that a later fetch took over is left to it, and this fetch
   * resolves once that one does.
   */
  private fetch({ loads, synced }: Live, demands: readonly Demand[], resync: boolean): Promise<void> {
    const load: Load = { buffer: [], done: Promise.withResolvers() };
    loads.add(load);
    this.unsettled++;
    void load.done.promise.then(this.settle, this.settle);
    for (const d of demands) d.state = { kind: "loading", load };
    const held = resync ? [...synced.keys()] : [];
    void this.docs
      .view(async (snap) => {
        const found = await Promise.all(demands.map((d) => readDemand(snap, d)));
        return { at: snap.seq, found, current: resync ? await snap.getMany(held) : [] };
      })
      .then(({ at, found, current }) => {
        loads.delete(load);
        if (this.phase.kind === "stopped") return;
        const live = this.phase;
        const mine = demands.flatMap((d, i) => (d.state.kind === "loading" && d.state.load === load ? [i] : []));
        const later = demands.flatMap((d) => (d.state.kind === "loading" && d.state.load !== load ? [d.state.load.done.promise] : []));
        const batch = new Batch(synced);
        for (const i of mine) {
          demands[i]!.state = { kind: "loaded", at, boundary: found[i]!.boundary };
          for (const doc of found[i]!.docs) if ((synced.get(doc.id)?.seq ?? -1) < at) batch.put(doc, at);
        }
        held.forEach((id, i) => {
          if ((synced.get(id)?.seq ?? Infinity) >= at) return;
          const doc = current[i];
          if (doc) batch.put(doc, at);
          else batch.remove(id);
        });
        const loaded = batch.messages.length;
        for (const event of load.buffer) for (const change of event.changes) this.decide(live, batch, change, event.seq);
        this.bound(live);
        this.evictOwed = true;
        if (batch.messages.length > loaded) this.changedMidLoad = true;
        const receipt = this.commit(batch);
        load.done.resolve(Promise.all([receipt, ...later]).then(() => undefined));
        if (resync) void Promise.resolve(receipt).then(() => this.p.invalidateLoadedSubsets());
      })
      .catch((err: unknown) => {
        loads.delete(load);
        if (this.phase.kind === "live") {
          for (const d of demands) {
            if (d.state.kind !== "loading" || d.state.load !== load) continue;
            d.state = { kind: "released" };
            if (this.phase.demands.get(d.options) === d) this.phase.demands.delete(d.options);
          }
        }
        load.done.reject(err);
      });
    return load.done.promise;
  }

  /**
   * TanStack does not ask for more rows after a change that lands while one
   * of its loads is pending, so a window that change shortened stays short.
   * Invalidating the loaded subsets once every fetch settles makes each
   * ordered query repair its window.
   */
  private readonly settle = (): void => {
    if (--this.unsettled > 0) return;
    // TanStack takes each load's result in callbacks that run after this one, so the eviction waits a macrotask.
    if (this.evictOwed) setTimeout(() => this.evict());
    if (!this.changedMidLoad) return;
    this.changedMidLoad = false;
    if (this.phase.kind === "live") this.p.invalidateLoadedSubsets();
  };

  /**
   * Drops the rows no live demand keeps, or, while a fetch is unsettled, waits
   * until every fetch settles. TanStack hands a new query the rows it already
   * holds before that query's load lands; deleting one of them before the load
   * settles makes TanStack read the whole source for that query.
   */
  private evict(): void {
    if (this.phase.kind === "stopped") return;
    if (this.unsettled > 0) {
      this.evictOwed = true;
      return;
    }
    this.evictOwed = false;
    const batch = new Batch(this.phase.synced);
    for (const [id, row] of this.phase.synced) if (!this.wants(this.phase, row.doc)) batch.remove(id);
    this.apply(batch);
  }

  private apply(batch: Batch): void {
    if (batch.messages.length > 0 && this.unsettled > 0) this.changedMidLoad = true;
    try {
      this.commit(batch);
    } catch (err) {
      this.fail(err);
    }
  }

  private commit(batch: Batch): SyncAppliedReceipt {
    if (batch.messages.length === 0) return true;
    this.p.begin();
    for (const message of batch.messages) this.p.write(message);
    return this.p.commit();
  }
}

/**
 * Every read of a demand from one snapshot, planned over the indexes that
 * snapshot can read, so it never names one that is building, failed, or
 * redefined by a newer schema. Only the first read can be limited, so it
 * alone sets the boundary.
 */
async function readDemand(snap: Snapshot, demand: Demand): Promise<{ docs: JsonDoc[]; boundary: Boundary | undefined }> {
  const found = await Promise.all(planLoad(demand.options, snap.indexes).map((r, i) => read(snap, r.plan, demand.matches[i]!)));
  const byId = new Map<string, JsonDoc>();
  for (const f of found) for (const doc of f.docs) byId.set(doc.id, doc);
  return { docs: [...byId.values()], boundary: found[0]!.boundary };
}
