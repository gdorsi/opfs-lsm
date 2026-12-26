import { isDeepStrictEqual } from "node:util";
import fc from "fast-check";
import { expect, it } from "vitest";
import { defineSchema, openDocStore } from "../src/index.js";
import { freshName, openKv, until } from "./harness.js";
import { anyId, build, expected, patchArb, patched, rowArb, rowsArb, rowsDef, rowsDefWith, runs, specArb, type IndexFates, type Patch, type Row, type RowIndex } from "./query-model.js";

/**
 * A step of one tab. `via` picks the handle that writes: the one the watchers read, or a second one on the same
 * database. A schema step opens the next version on the second one, and the steps after it do not wait for it.
 */
type Step =
  | ({ readonly via: 0 | 1 } & (
      | { readonly kind: "put"; readonly rows: readonly Row[] }
      | { readonly kind: "modify"; readonly id: string; readonly patch: Patch }
      | { readonly kind: "delete"; readonly ids: readonly string[] }
      | { readonly kind: "clear" }
    ))
  /** An index with no fate has the definition the watching handle declares, so a later step restores what an earlier one dropped or redefined. */
  | { readonly kind: "schema"; readonly fates: IndexFates };

const fate = fc.constantFrom("dropped" as const, "redefined" as const);
const fatesArb: fc.Arbitrary<IndexFates> = fc.record(
  Object.fromEntries(Object.keys(rowsDef.indexes).map((name) => [name, fate])) as Record<RowIndex, typeof fate>,
  { requiredKeys: [], noNullPrototype: true },
);

const via = fc.constantFrom<0 | 1>(0, 0, 1);
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ via, kind: fc.constant("put" as const), rows: rowsArb(3) }) },
  { weight: 2, arbitrary: fc.record({ via, kind: fc.constant("put" as const), rows: rowArb().map((row) => [row]) }) },
  { weight: 6, arbitrary: fc.record({ via, kind: fc.constant("modify" as const), id: anyId, patch: patchArb }) },
  { weight: 4, arbitrary: fc.record({ via, kind: fc.constant("delete" as const), ids: fc.array(anyId, { minLength: 1, maxLength: 3 }) }) },
  { weight: 1, arbitrary: fc.record({ via, kind: fc.constant("clear" as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("schema" as const), fates: fatesArb }) },
);

it("a watcher ends on the result of a fresh read after every write and schema change, is never called twice with one result, and keeps the rows that did not change", async () => {
  const totals = { watchers: 0, writes: 0, schemas: 0, calls: 0 };
  await fc.assert(
    fc.asyncProperty(
      rowsArb(16),
      fc.array(specArb, { minLength: 1, maxLength: 6 }),
      fc.array(fc.array(stepArb, { minLength: 1, maxLength: 3 }), { minLength: 1, maxLength: 10 }),
      async (initial, specs, bursts) => {
        const name = freshName();
        const kvs = [await openKv(name), await openKv(name)];
        try {
          let version = 1;
          const schema = defineSchema({ version, collections: { rows: rowsDef } });
          const [rows, other] = await Promise.all(kvs.map(async (kv) => (await openDocStore({ db: kv, ...schema })).collection("rows")));
          const model = new Map(initial.map((row) => [row.id, row]));
          await rows!.putMany(initial);

          const watchers = specs.flatMap((spec) => {
            const query = build(rows!, spec);
            const docs = { spec, want: () => expected(spec, [...model.values()]).docs as unknown, values: [] as unknown[], errors: [] as unknown[] };
            const count = { spec, want: () => expected(spec, [...model.values()]).count as unknown, values: [] as unknown[], errors: [] as unknown[] };
            query.watch(
              (value) => {
                const last = docs.values.at(-1) as Row[] | undefined;
                // A callback that throws is logged and skipped, so what it finds is kept for the end.
                for (const row of value) {
                  const had = last?.find((r) => r.id === row.id);
                  if (had && had !== row && isDeepStrictEqual(had, row)) docs.errors.push(new Error(`a new object for the unchanged row ${row.id}`));
                }
                docs.values.push(value);
              },
              (err) => docs.errors.push(err),
            );
            query.watchCount(
              (value) => count.values.push(value),
              (err) => count.errors.push(err),
            );
            return [docs, count];
          });
          totals.watchers += watchers.length;
          const settled = async (after: string) => {
            for (const w of watchers) {
              const want = w.want();
              await until(
                () => w.errors.length > 0 || (w.values.length > 0 && isDeepStrictEqual(w.values.at(-1), want)),
                () => `${JSON.stringify(w.spec)} to show ${JSON.stringify(want)} after ${after}, last ${JSON.stringify(w.values.at(-1))}`,
              );
              expect(w.errors).toEqual([]);
            }
          };
          await settled("the first read");

          for (const burst of bursts) {
            let opening: Promise<unknown> = Promise.resolve();
            for (const step of burst) {
              if (step.kind === "schema") {
                await opening;
                opening = openDocStore({ db: kvs[1]!, version: ++version, collections: { rows: rowsDefWith(step.fates) } });
                totals.schemas++;
                continue;
              }
              const c = step.via === 0 ? rows! : other!;
              if (step.kind === "put") {
                await c.putMany(step.rows);
                for (const row of step.rows) model.set(row.id, row);
              } else if (step.kind === "modify") {
                const { patch } = step;
                await c.modify(step.id, (row) => patched(row, patch));
                const had = model.get(step.id);
                if (had) model.set(step.id, patched(had, patch));
              } else if (step.kind === "delete") {
                await c.deleteMany(step.ids);
                for (const id of step.ids) model.delete(id);
              } else {
                await c.clear();
                model.clear();
              }
              totals.writes++;
            }
            await opening;
            await settled(JSON.stringify(burst));
          }
          for (const w of watchers) {
            const repeats = w.values.filter((value, i) => i > 0 && isDeepStrictEqual(value, w.values[i - 1])).length;
            if (repeats > 0) throw new Error(`${JSON.stringify(w.spec)} was called twice in a row with one result`);
            totals.calls += w.values.length;
          }
        } finally {
          await Promise.all(kvs.map((kv) => kv.close()));
        }
      },
    ),
    runs(300),
  );
  console.log(`watch property: ${JSON.stringify(totals)}`);
}, 30 * 60_000);
