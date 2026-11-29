/** The random histories of model-random.ts and model-tabs.ts: three ids, nine values per field, Unicode words, upgrades to any subset of the indexes. */
import fc from "fast-check";
import type { Doc } from "./oracle.js";
import { ALL } from "./schema.js";
import type { Labeled } from "./world.js";

export const IDS = ["x", "y", "z"];

const value = fc.constantFrom(1, "a", null, true, 0, "", "a\u0000", "é", -1.5);
const text = fc.array(fc.constantFrom("a", "B", "ab", "é", "é", "Σ", "ΑΣ", "x1", "-", " "), { maxLength: 4 }).map((ws) => ws.join(" "));
const fields = {
  a: value,
  b: value,
  tags: fc.array(value, { maxLength: 3 }),
  u: value,
  ut: fc.array(value, { maxLength: 2 }),
  t: fc.option(text, { nil: null }),
};
const body = fc.oneof(
  { weight: 9, arbitrary: fc.record(fields, { requiredKeys: [] }) },
  { weight: 1, arbitrary: fc.constantFrom<Record<string, unknown>>({ u: [1] }, { ut: [[1]] }, { u: {} }) },
);
const id = fc.constantFrom(...IDS);
const patch = fc.record({ a: fields.a, b: fields.b, tags: fields.tags, t: fields.t }, { requiredKeys: [] });

export const cmd: fc.Arbitrary<Labeled> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.uniqueArray(fc.record({ id, body }), { selector: (d) => d.id, minLength: 1, maxLength: 3 }).map((ds) => {
      const docs = ds.map((d) => ({ id: d.id, ...d.body }) as Doc);
      return { kind: "putMany" as const, docs, label: `putMany ${JSON.stringify(docs)}` };
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({ id, p: fc.record({ ...fields }, { requiredKeys: [] }) }).map(({ id, p }) => ({
      kind: "modify" as const,
      id,
      fn: (d: Doc) => ({ ...d, ...p, id: d.id }),
      label: `modify ${id} ${JSON.stringify(p)}`,
    })),
  },
  {
    weight: 3,
    arbitrary: fc
      .uniqueArray(fc.record({ id, act: fc.constantFrom("set", "delete", "leave"), p: fc.record(fields, { requiredKeys: [] }) }), { selector: (s) => s.id, minLength: 1, maxLength: 3 })
      .map((slots) => ({
        kind: "modifyMany" as const,
        ids: slots.map((s) => s.id),
        fn: (ds: readonly (Doc | undefined)[]) =>
          slots.map((s, i) => (s.act === "leave" ? undefined : s.act === "delete" ? null : ({ ...ds[i], ...s.p, id: s.id } as Doc))),
        label: `modifyMany ${JSON.stringify(slots)}`,
      })),
  },
  { weight: 2, arbitrary: fc.array(id, { minLength: 1, maxLength: 3 }).map((ids) => ({ kind: "deleteMany" as const, ids, label: `deleteMany ${ids}` })) },
  { weight: 1, arbitrary: fc.constant({ kind: "clear" as const, label: "clear" }) },
  { weight: 1, arbitrary: fc.constant({ kind: "reopen" as const, label: "reopen" }) },
  { weight: 1, arbitrary: fc.constant({ kind: "ingest" as const, label: "ingest" }) },
  {
    weight: 2,
    arbitrary: fc
      .record({ names: fc.subarray(ALL), during: fc.array(fc.record({ id, p: patch }), { maxLength: 3 }) })
      .map(({ names, during }) => {
        const docs = during.map((d) => ({ id: d.id, ...d.p }) as Doc);
        return { kind: "upgrade" as const, names, during: docs, label: `upgrade ${JSON.stringify(names)} during ${JSON.stringify(docs)}` };
      }),
  },
);
