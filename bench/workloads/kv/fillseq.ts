import { defineWorkload, type PhaseContext } from "../../core/types.ts";
import { permutation } from "../../page/model.ts";
import { type Bounded, boundedAll, fillPhase, getIds, kvParams, type Scan, scanAll, settlePhase, uniform, warmPhase } from "../kv-lib.ts";

/** The page a count-free read asks for. */
const PAGE = 50;
/** The values one page of the full scan reads. */
const READ_PAGE = 1_000;
/** The key set is cut into this many slots, and `deleterange` deletes a tenth of them, one range each. */
const SLOTS = 1_000;

type Ctx = PhaseContext<"kv">;

/** Random gets, a tenth of them in a deleted range. */
const getDeleted = (ctx: Ctx) => getIds(ctx, Math.ceil(ctx.params.ops / 10), uniform(ctx, ctx.params.entries));

/** A page from the start of each deleted range, which must begin at the first live key past it. */
async function pageDeleted(ctx: Ctx): Promise<void> {
  const span = ctx.params.entries / SLOTS;
  const deleted = Array.from({ length: SLOTS }, (_, slot) => slot * span).filter((from) => ctx.model.version(from) === 0);
  await scanAll(ctx, deleted.map((from): Scan => ({ from, limit: PAGE, op: "page", count: 1 })));
}

/**
 * Untimed: around each of up to 20 deleted ranges, a count over three slots centred on it, and reads that start half a
 * page before the range, forward and reverse, with and without an offset, so each crosses the tombstones. Each is checked
 * against the model, so a tombstone that counts as a live or skipped key fails the run.
 */
async function aroundDeleted(ctx: Ctx): Promise<void> {
  const { entries } = ctx.params;
  const span = entries / SLOTS;
  const half = PAGE / 2;
  const slots = Array.from({ length: SLOTS }, (_, slot) => slot).filter((slot) => ctx.model.version(slot * span) === 0).slice(0, 20);
  const store = await ctx.store();
  for (const slot of slots) {
    const lo = Math.max(0, (slot - 1) * span);
    const hi = Math.min(entries, (slot + 2) * span);
    let live = 0;
    for (let id = lo; id < hi; id++) if (ctx.model.version(id) > 0) live++;
    const n = await store.count(ctx.model.key(lo), ctx.model.key(hi));
    ctx.check(n === live, `count of [${lo}, ${hi}) around a deleted range: ${n}, want ${live}`);
  }
  await boundedAll(
    ctx,
    slots.flatMap((slot): Bounded[] => {
      const lo = Math.max(0, (slot - 1) * span);
      const hi = Math.min(entries, (slot + 2) * span);
      // An offset that passes over all but half a page of the live slot before the range in scan order.
      const offset = Math.max(1, span - half);
      return [
        { lo: Math.max(lo, slot * span - half), hi, limit: PAGE, op: "check" },
        { lo, hi: Math.min(hi, (slot + 1) * span + half), limit: PAGE, op: "check", reverse: true },
        { lo, hi, limit: PAGE, op: "check", offset },
        { lo, hi, limit: PAGE, op: "check", reverse: true, offset },
      ];
    }),
  );
}

/** Run file bytes the host read since it started, or undefined for a contender with no engine. */
async function runBytesRead(ctx: Ctx): Promise<number | undefined> {
  const stats = await (await ctx.store()).stats();
  if (!stats) return undefined;
  return Object.entries(stats.host.fs.read).reduce((sum, [dir, io]) => (/^l\d+$/.test(dir) ? sum + io.bytes : sum), 0);
}

/** Ascending fill, then a full forward scan, random seeks of 10 and 100 keys, reverse seeks, bounded scans, counts, pages an offset deep in both directions, reads of many keys, then range deletes and reads across them, then one delete of every key. */
export default defineWorkload({
  family: "kv",
  title: "ascending fill, full scan, random seeks of 10 and 100 keys, reverse seeks, bounded scans, counts, offsets, reads of many keys, range deletes and a delete of every key",
  owns: ["kv-seq-fill", "kv-delete-range", "kv-scan", "kv-count", "kv-offset", "kv-multi-get"],
  params: (size) => kvParams(size),
  phases: [
    fillPhase("fillseq", "seq"),
    settlePhase(),
    warmPhase(),
    {
      name: "readseq",
      page: "same",
      timed: true,
      async run(ctx) {
        const { entries } = ctx.params;
        const pages = Array.from({ length: Math.ceil(entries / READ_PAGE) }, (_, i): Scan => ({ from: i * READ_PAGE, limit: READ_PAGE, op: "range page" }));
        const total = (await scanAll(ctx, pages)).reduce((sum, n) => sum + n, 0);
        ctx.check(total === entries, `readseq saw ${total} of ${entries} keys`);
      },
    },
    ...[10, 100].map((nexts) => ({
      name: `seekrandom-${nexts}`,
      page: "same" as const,
      timed: true,
      async run(ctx: Parameters<typeof scanAll>[0]) {
        const seeks = Math.ceil(ctx.params.ops / 10);
        await scanAll(ctx, Array.from({ length: seeks }, () => ({ from: Math.floor(ctx.rng() * ctx.params.entries), limit: nexts, op: "seek", count: 1 })));
      },
    })),
    {
      name: "seekreverse",
      page: "same",
      timed: true,
      async run(ctx) {
        const { entries, ops } = ctx.params;
        const reads = Array.from({ length: Math.ceil(ops / 10) }, (): Bounded => ({ lo: 0, hi: 1 + Math.floor(ctx.rng() * (entries - 1)), limit: 100, op: "seek", count: 1, reverse: true }));
        await boundedAll(ctx, reads);
      },
    },
    {
      name: "scanbounded",
      page: "same",
      timed: true,
      async run(ctx) {
        const { entries } = ctx.params;
        const reads = Array.from({ length: 200 }, (): Bounded => {
          const lo = Math.floor(ctx.rng() * (entries - PAGE + 1));
          return { lo, hi: lo + PAGE, limit: 2 * PAGE, op: "bounded", count: 1 };
        });
        (await boundedAll(ctx, reads)).forEach((n, i) => ctx.check(n === PAGE, `bounded scan from ${reads[i]!.lo} read ${n} of ${PAGE} values`));
      },
    },
    {
      name: "count",
      page: "same",
      timed: true,
      async run(ctx) {
        const { entries } = ctx.params;
        const span = Math.ceil(entries / 10);
        const bounds = Array.from({ length: 200 }, () => {
          const from = Math.floor(ctx.rng() * (entries - span + 1));
          return { from, lo: ctx.model.key(from), hi: ctx.model.key(from + span) };
        });
        const store = await ctx.store();
        const counts: number[] = [];
        for (const { lo, hi } of bounds) counts.push(await ctx.time("count", 0, () => store.count(lo, hi)));
        bounds.forEach(({ from }, i) => ctx.check(counts[i] === span, `count from ${from} saw ${counts[i]} of ${span} keys`));
      },
    },
    {
      name: "skip",
      page: "same",
      timed: true,
      async run(ctx) {
        const { entries } = ctx.params;
        const offset = Math.ceil(entries / 100);
        const skips = Array.from({ length: 200 }, () => ({ from: Math.floor(ctx.rng() * (entries - offset - PAGE + 1)), limit: PAGE, op: "skip", count: 1, offset }));
        (await scanAll(ctx, skips)).forEach((n, i) => ctx.check(n === PAGE, `skip from ${skips[i]!.from} read ${n} of ${PAGE} values`));
      },
    },
    {
      name: "skipreverse",
      page: "same",
      timed: true,
      async run(ctx) {
        const { entries } = ctx.params;
        const offset = Math.ceil(entries / 100);
        const reads = Array.from({ length: 200 }, (): Bounded => {
          const hi = offset + PAGE + Math.floor(ctx.rng() * (entries - offset - PAGE + 1));
          return { lo: 0, hi, limit: PAGE, op: "skip", count: 1, reverse: true, offset };
        });
        (await boundedAll(ctx, reads)).forEach((n, i) => ctx.check(n === PAGE, `reverse skip below ${reads[i]!.hi} read ${n} of ${PAGE} values`));
      },
    },
    {
      name: "getmany",
      page: "same",
      timed: true,
      async run(ctx) {
        const batches = Array.from({ length: 200 }, () => {
          const ids = Array.from({ length: PAGE }, () => Math.floor(ctx.rng() * ctx.params.entries));
          return { ids, keys: ids.map((id) => ctx.model.key(id)) };
        });
        const store = await ctx.store();
        const got: (Uint8Array | undefined)[][] = [];
        for (const { keys } of batches) got.push(await ctx.time("getMany", 0, () => store.getMany(keys)));
        batches.forEach(({ ids }, i) => ids.forEach((id, j) => ctx.model.verify(id, got[i]![j])));
      },
    },
    {
      name: "deleterange",
      page: "same",
      timed: true,
      async run(ctx) {
        const { entries, keyBytes } = ctx.params;
        const span = entries / SLOTS;
        const slots = [...permutation(SLOTS, ctx.rng).subarray(0, SLOTS / 10)];
        const bounds = slots.map((slot) => [ctx.model.key(slot * span), ctx.model.key((slot + 1) * span)] as const);
        for (const slot of slots) for (let id = slot * span; id < (slot + 1) * span; id++) ctx.model.remove(id);
        const store = await ctx.store();
        for (const [lo, hi] of bounds) await ctx.time("deleteRange", 2 * keyBytes, () => store.deleteRange(lo, hi), 1);
      },
    },
    { name: "readdeleted", page: "same", timed: true, run: getDeleted },
    { name: "pagedeleted", page: "same", timed: true, run: pageDeleted },
    { name: "check-around-deleted", page: "same", timed: false, run: aroundDeleted },
    settlePhase("settle-deleted"),
    {
      name: "check-deleted",
      page: "same",
      timed: false,
      async run(ctx) {
        await getDeleted(ctx);
        await pageDeleted(ctx);
        await aroundDeleted(ctx);
      },
    },
    {
      name: "delete-all",
      page: "same",
      timed: true,
      footprint: true,
      async run(ctx) {
        for (let id = 0; id < ctx.params.entries; id++) ctx.model.remove(id);
        const store = await ctx.store();
        const before = await runBytesRead(ctx);
        await ctx.time("deleteAll", 0, () => store.deleteAll(), 1);
        await ctx.time("settle", 0, () => store.settle(), 0);
        const after = await runBytesRead(ctx);
        if (before !== undefined && after !== undefined) ctx.progress(`delete-all: the host read ${after - before} run bytes to settle`);
      },
    },
    {
      name: "check-deleted-all",
      page: "same",
      timed: false,
      async run(ctx) {
        await getDeleted(ctx);
        await pageDeleted(ctx);
        await aroundDeleted(ctx);
      },
    },
  ],
});
