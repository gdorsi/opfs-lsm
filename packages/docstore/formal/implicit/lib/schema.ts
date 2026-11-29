import { collection, defineSchema, type Schema } from "../../../src/index.js";
import type { ModelIndex } from "./oracle.js";

/** One table drives both the declaration the package gets and the model the oracle reads. */
export const INDEXES: Readonly<Record<string, ModelIndex>> = {
  one: { kind: "sorted", by: ["a"] },
  two: { kind: "sorted", by: ["a", "b"] },
  tags: { kind: "multi", by: ["tags", "b"] },
  uniq: { kind: "sorted", by: ["u"], unique: true },
  utag: { kind: "multi", by: ["ut"], unique: true },
  search: { kind: "text", by: ["b"], text: "t" },
  cov: { kind: "sorted", by: ["b"], include: ["a", "t"] },
};
export const ALL = Object.keys(INDEXES);
/** Sorted and multi indexes that are not unique and include no field: the ones `before` reads. */
export const KEY_ONLY = ALL.filter((n) => INDEXES[n]!.kind !== "text" && !INDEXES[n]!.unique && !INDEXES[n]!.include);

type Loose = { readonly [K in "index" | "unique" | "text"]: (...args: unknown[]) => Loose };

/** Collection "d" with the indexes `names`, declared through `collection()` as an app declares it. */
export function schemaAt(version: number, names: readonly string[]): Schema {
  let d = collection() as unknown as Loose;
  for (const n of names) {
    const ix = INDEXES[n]!;
    const by = ix.kind === "multi" ? [`${ix.by[0]}[]`, ...ix.by.slice(1)] : [...ix.by];
    const field = by.length === 1 ? by[0] : by;
    if (ix.unique) d = d.unique(n, field);
    else if (ix.text !== undefined) d = d.text(n, field, ix.text);
    else if (ix.include) d = d.index(n, field, { include: ix.include });
    else d = d.index(n, field);
  }
  return defineSchema({ version, collections: { d: d as never } });
}
