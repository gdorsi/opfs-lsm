import fc from "fast-check";
import { expect, it } from "vitest";
import { defineSchema, openDocStore } from "../src/index.js";
import { freshName, openKv } from "./harness.js";
import { build, expected, rowsArb, rowsDef, runs, specArb } from "./query-model.js";

it("docs and count return what a filter and a sort over every document return", async () => {
  let queries = 0;
  const plans = new Map<string, number>();
  await fc.assert(
    fc.asyncProperty(rowsArb(24), fc.array(specArb, { minLength: 1, maxLength: 12 }), async (docs, specs) => {
      const kv = await openKv(freshName());
      try {
        const rows = (await openDocStore(kv, defineSchema({ version: 1, collections: { rows: rowsDef } }))).collection("rows");
        await rows.putMany(docs);
        for (const spec of specs) {
          const query = build(rows, spec);
          const { docs: plan, count } = query.explain();
          const want = expected(spec, docs);
          try {
            expect(await query.docs()).toEqual(want.docs);
            expect(await query.count()).toBe(want.count);
            expect(await query.first()).toEqual(want.docs[0]);
          } catch (cause) {
            throw new Error(`${JSON.stringify(spec)} planned as ${JSON.stringify(plan)}`, { cause });
          }
          const kind = plan.kind === "index" ? `${plan.index}${plan.ordered ? " ordered" : ""}${plan.exact ? " exact" : ""}` : plan.kind;
          const shapes = [kind, ..."each" in plan && plan.each ? ["an open field"] : [], ..."or" in plan && plan.or ? ["another plan to turn to"] : [], ..."each" in count && count.each ? ["a count with an open field"] : []];
          for (const shape of shapes) plans.set(shape, (plans.get(shape) ?? 0) + 1);
          queries++;
        }
      } finally {
        await kv.close();
      }
    }),
    runs(1000),
  );
  // Every kind of plan and every index must have run, or the property says nothing of it.
  expect([...new Set([...plans.keys()].map((kind) => kind.split(" ")[0]))].sort()).toEqual(
    ["a", "an", "another", "byA", "byAB", "byBC", "byCBA", "byNested", "byTag", "byU", "byUA", "covered", "ids", "none", "scan", "search"].sort(),
  );
  console.log(`query property: ${queries} queries, ${JSON.stringify(Object.fromEntries([...plans].sort()))}`);
}, 30 * 60_000);
