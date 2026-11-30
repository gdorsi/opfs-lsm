import { defineWorkload, type PhaseContext } from "../../core/types.ts";
import { permutation } from "../../page/model.ts";
import { fillPhase, getIds, getMisses, kvParams, settlePhase, uniform, warmPhase } from "../kv-lib.ts";

/** Single puts an event handler fires before it awaits any of them. */
const BURST = 10;

/** N/100 single puts (at least 100) of distinct keys from the whole key range, built before the first call. */
function singlePuts(ctx: PhaseContext<"kv">) {
  const ids = permutation(ctx.params.entries, ctx.rng).subarray(0, Math.max(100, ctx.params.entries / 100));
  const puts = Array.from(ids, (id): [Uint8Array, Uint8Array] => [ctx.model.key(id), ctx.model.nextValue(id)]);
  /** After the last timed call: the fill overwrites every key, so nothing later reads these writes. */
  const check = async (store: { get(key: Uint8Array): Promise<Uint8Array | undefined> }) => {
    for (const [i, id] of ids.entries()) ctx.model.verify(id, await store.get(puts[i]![0]));
  };
  return { puts, check };
}

/** Values a page of the scan over fresh tombstones reads. */
const PAGE_DELETED = 100;

/**
 * db_bench order on one database: N/100 single puts each awaited on the empty
 * store (fillsync), as many again fired 10 at a time (putburst), random fill,
 * reads while compaction still runs, then reads and misses over warm pages once it has settled, a cold open in a fresh tab
 * after the SharedWorker has exited, the same reads over that tab's cold
 * pages, then deletes of a random tenth, reads and a cursor-paged scan over those fresh tombstones,
 * and the space compaction gives back.
 */
export default defineWorkload({
  family: "kv",
  title: "single awaited puts, bursts of single puts, random fill, random reads during compaction, then warm, misses, cold open, cold reads, random deletes, reads and pages over the tombstones",
  owns: ["kv-single-put", "kv-put-burst", "kv-random-fill", "kv-point-get", "kv-cold-open", "kv-delete", "kv-read-deleted"],
  params: (size) => kvParams(size),
  phases: [
    {
      name: "fillsync",
      page: "same",
      timed: true,
      async run(ctx) {
        const { keyBytes, valueBytes } = ctx.params;
        const { puts, check } = singlePuts(ctx);
        const store = await ctx.store();
        for (const kv of puts) await ctx.time("put", keyBytes + valueBytes, () => store.putMany([kv]));
        await check(store);
      },
    },
    {
      name: "putburst",
      page: "same",
      timed: true,
      async run(ctx) {
        const { keyBytes, valueBytes } = ctx.params;
        const { puts, check } = singlePuts(ctx);
        const bursts: [Uint8Array, Uint8Array][][] = [];
        for (let i = 0; i < puts.length; i += BURST) bursts.push(puts.slice(i, i + BURST));
        const store = await ctx.store();
        for (const burst of bursts) {
          await ctx.time("burst", burst.length * (keyBytes + valueBytes), () => Promise.all(burst.map((kv) => store.putMany([kv]))), burst.length);
        }
        await check(store);
      },
    },
    fillPhase("fillrandom", "random"),
    {
      name: "readrandom-unsettled",
      page: "same",
      timed: true,
      run: (ctx) => getIds(ctx, ctx.params.ops, uniform(ctx, ctx.params.entries)),
    },
    settlePhase(),
    warmPhase(),
    {
      name: "readrandom",
      page: "same",
      timed: true,
      run: (ctx) => getIds(ctx, ctx.params.ops, uniform(ctx, ctx.params.entries)),
    },
    {
      name: "readmissing",
      page: "same",
      timed: true,
      run: (ctx) => getMisses(ctx, ctx.params.ops, uniform(ctx, ctx.params.entries)),
    },
    {
      name: "coldopen",
      page: "fresh",
      rounds: 5,
      timed: true,
      footprint: true,
      async run(ctx) {
        await getIds(ctx, 1, uniform(ctx, ctx.params.entries), "first get"); // the store opens inside, timed as "open"
      },
    },
    {
      name: "readrandom-cold",
      page: "same",
      timed: true,
      run: (ctx) => getIds(ctx, ctx.params.ops, uniform(ctx, ctx.params.entries)),
    },
    {
      name: "deleterandom",
      page: "same",
      timed: true,
      async run(ctx) {
        const ids = permutation(ctx.params.entries, ctx.rng).subarray(0, Math.floor(ctx.params.entries / 10));
        const { batch, keyBytes } = ctx.params;
        const batches: Uint8Array[][] = [];
        for (let i = 0; i < ids.length; i += batch) {
          const slice = ids.subarray(i, i + batch);
          for (const id of slice) ctx.model.remove(id);
          batches.push([...slice].map((id) => ctx.model.key(id)));
        }
        const store = await ctx.store();
        for (const keys of batches) await ctx.time("deleteMany", keys.length * keyBytes, () => store.deleteMany(keys), keys.length);
      },
    },
    {
      name: "readrandom-deleted",
      page: "same",
      timed: true,
      run: (ctx) => getIds(ctx, ctx.params.ops, uniform(ctx, ctx.params.entries)),
    },
    {
      name: "pagedeleted",
      page: "same",
      timed: true,
      async run(ctx) {
        const limit = PAGE_DELETED;
        // The model knows where a cursor would stand: each page starts after the last id of the one before.
        const pages: { start: Uint8Array; ids: number[] }[] = [];
        let from = 0;
        let want = ctx.model.nextLive(0);
        while (pages.length < Math.ceil(ctx.params.ops / limit) && want !== undefined) {
          const ids: number[] = [];
          for (; ids.length < limit && want !== undefined; want = ctx.model.nextLive(want + 1)) ids.push(want);
          pages.push({ start: ctx.model.key(from), ids });
          from = ids.at(-1)! + 1;
        }
        const store = await ctx.store();
        const got: Uint8Array[][] = [];
        for (const { start } of pages) got.push(await ctx.time("page", 0, () => store.range(start, undefined, limit), 1));
        pages.forEach(({ ids }, page) => {
          ctx.check(got[page]!.length === ids.length, `page ${page}: ${got[page]!.length} values, want ${ids.length}`);
          ids.forEach((id, k) => ctx.model.verify(id, got[page]![k]));
        });
      },
    },
    {
      name: "settle-deleted",
      page: "same",
      timed: false,
      footprint: true,
      async run(ctx) {
        await (await ctx.store()).settle();
        // Untimed: a tenth of the keys are gone, and every read must say so.
        await getIds(ctx, ctx.params.ops / 10, uniform(ctx, ctx.params.entries));
      },
    },
  ],
});
