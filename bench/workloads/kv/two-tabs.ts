import { defineWorkload, type PhaseContext } from "../../core/types.ts";
import { permutation, rng } from "../../page/model.ts";
import { fillPhase, getIds, kvParams, putIds, settlePhase, uniform } from "../kv-lib.ts";

/** The tenth of the keys the first tab overwrites, the same for both phases that name it: only `seed` travels in `ctx.carry`. */
const writtenIds = (ctx: PhaseContext<"kv">, seed: number) =>
  permutation(ctx.params.entries, rng(seed)).subarray(0, Math.floor(ctx.params.entries / 10));

/**
 * One store, two tabs. The first tab fills and settles it and keeps it open.
 * The second tab opens it, then reads what the first tab writes after that:
 * puts, timed, then a few deletes of single keys and of a range, untimed.
 */
export default defineWorkload({
  family: "kv",
  title: "a second tab opens a store the first tab holds, then reads what the first tab just wrote",
  owns: ["kv-second-tab"],
  params: (size) => kvParams(size),
  phases: [
    { ...fillPhase("fill", "random"), timed: false },
    settlePhase(),
    {
      name: "open-second",
      page: "other",
      timed: true,
      async run(ctx) {
        await getIds(ctx, 1, uniform(ctx, ctx.params.entries), "first get"); // the store opens inside, timed as "open"
      },
    },
    {
      name: "write-first",
      page: "other",
      timed: false,
      async run(ctx) {
        const seed = Math.floor(ctx.rng() * 2 ** 32);
        ctx.carry.written = seed;
        await putIds(ctx, writtenIds(ctx, seed));
        // A few deletes too, of single keys and of a range: the second tab must see them as well as the puts.
        const { entries } = ctx.params;
        const single = Array.from({ length: 10 }, uniform(ctx, entries));
        const lo = Math.floor(ctx.rng() * (entries - 10));
        const store = await ctx.store();
        await store.deleteMany(single.map((id) => ctx.model.key(id)));
        await store.deleteRange(ctx.model.key(lo), ctx.model.key(lo + 10));
        for (const id of [...single, ...Array.from({ length: 10 }, (_, k) => lo + k)]) ctx.model.remove(id);
        ctx.carry.deleted = [...single, lo];
      },
    },
    {
      name: "read-second",
      page: "other",
      timed: true,
      async run(ctx) {
        const ids = writtenIds(ctx, ctx.carry.written as number);
        const reads = Math.min(ctx.params.ops, ids.length);
        let next = 0;
        const pick = () => ids[next++]!;
        // kv shows another tab's write a moment after its ack, and at once after `sync`: without it the check below races the first tab's message.
        // The keys are built before `sync`, so the gap between the catch-up and the first get holds no harness work.
        await getIds(ctx, reads, pick, "get", "first get", (store) => ctx.time("sync", 0, () => store.sync(), 0));
        // Untimed: the first tab's deletes, which must come back missing here.
        const deleted = ctx.carry.deleted as number[];
        const lo = deleted.at(-1)!;
        const store = await ctx.store();
        for (const id of [...deleted.slice(0, -1), ...Array.from({ length: 10 }, (_, k) => lo + k)]) ctx.model.verify(id, await store.get(ctx.model.key(id)));
        ctx.check((await store.count(ctx.model.key(lo), ctx.model.key(lo + 10))) === 0, `range [${lo}, ${lo + 10}) deleted in the first tab still counts keys`);
      },
    },
  ],
});
