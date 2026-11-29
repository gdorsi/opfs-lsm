import type { Doc } from "./oracle.js";
import { ALL } from "./schema.js";
import type { Labeled, World } from "./world.js";

/**
 * Four bodies over two values per field (1 and "a"). Between any two of them
 * an index entry is added, removed, kept, moved, or rewritten in place (the
 * words of `search`, the included fields of `cov`). P and S share `u`, P and Q
 * share `tags` element 1, S repeats a tag, R has an empty array and a null text.
 */
export const BODIES: Readonly<Record<string, Omit<Doc, "id">>> = {
  P: { a: 1, b: 1, tags: [1, "a"], u: 1, ut: [1], t: "a b" },
  Q: { a: "a", b: 1, tags: [1], u: "a", ut: ["a"], t: "a" },
  R: { a: 1, tags: [], ut: [], t: null },
  S: { b: "a", tags: ["a", "a"], u: 1, t: "b" },
};
/** A value `uniq` cannot hold: refused while it is maintained, stored while it is not, and a failed backfill once it is declared again. */
export const BAD: Omit<Doc, "id"> = { u: [1] };

const toggleA = (d: Doc): Doc => ({ ...d, a: d["a"] === 1 ? "a" : 1 });
const swap = ([x, y]: readonly (Doc | undefined)[]) => [y ? { ...y, id: "x" } : null, x ? { ...x, id: "y" } : null];

const toggled = (w: World, n: string) => ALL.filter((m) => (m === n ? !w.names.includes(n) : w.names.includes(m)));

/** The command alphabet of the exhaustive run over ids x and y. Each entry builds its command from the world, as an upgrade toggles an index. */
export const ALPHABET: readonly ((w: World) => Labeled)[] = [
  ...["x", "y"].flatMap((id) =>
    Object.entries(BODIES).map(([b, body]) => () => ({ kind: "putMany" as const, docs: [{ id, ...body }], label: `put(${id}=${b})` })),
  ),
  () => ({ kind: "putMany", docs: [{ id: "x", ...BAD }], label: "put(x=Bad)" }),
  () => ({ kind: "putMany", docs: [{ id: "x", ...BODIES["Q"]! }, { id: "y", ...BODIES["P"]! }], label: "putMany(x=Q,y=P)" }),
  ...["x", "y"].map((id) => () => ({ kind: "modify" as const, id, fn: toggleA, label: `modify(${id},toggle a)` })),
  () => ({ kind: "modifyMany", ids: ["x", "y"], fn: swap, label: "modifyMany(swap x,y)" }),
  ...["x", "y"].map((id) => () => ({ kind: "deleteMany" as const, ids: [id], label: `delete(${id})` })),
  () => ({ kind: "deleteMany", ids: ["x", "y", "x"], label: "deleteMany(x,y,x)" }),
  () => ({ kind: "clear", label: "clear" }),
  () => ({ kind: "reopen", label: "reopen" }),
  () => ({ kind: "ingest", label: "ingest" }),
  (w) => ({ kind: "upgrade", names: toggled(w, "uniq"), label: "upgrade(toggle uniq)" }),
  (w) => ({ kind: "upgrade", names: toggled(w, "cov"), label: "upgrade(toggle cov)" }),
];
