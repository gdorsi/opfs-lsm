import assert from "node:assert/strict";
import { OWNERS, type OnDemandStore, type TodoQuery } from "../core/families.ts";
import { ownerOf, todoId, todoRow } from "../page/tanstack.ts";

/** The rows the index tests insert: two pages of 50 per owner, version 1. */
export const ROWS = Array.from({ length: 2 * OWNERS * 50 }, (_, i) => todoRow(i, 1));

/** One query of each kind and the ids of the rows it must answer, in order for the page. */
const QUERIES: readonly (readonly [TodoQuery, readonly number[]])[] = [
  [{ kind: "owner", owner: ownerOf(1) }, ROWS.flatMap((_, i) => (i % OWNERS === 1 ? [i] : []))],
  [{ kind: "page", owner: ownerOf(2), from: 400, limit: 50 }, ROWS.flatMap((_, i) => (i % OWNERS === 2 && i >= 400 ? [i] : [])).slice(0, 50)],
  [{ kind: "ids", ids: [todoId(3), todoId(700)] }, [3, 700]],
];

/** Runs each query on `store`, which holds `ROWS`, and checks it answers exactly its rows; a page also in createdAt order. */
export async function checkQueries(store: OnDemandStore): Promise<void> {
  for (const [q, want] of QUERIES) {
    const held = await store.hold(q);
    try {
      // A row of a live query also carries TanStack's virtual `$` fields.
      const rows = held.rows.map(({ id, title, done, owner, createdAt }) => ({ id, title, done, owner, createdAt }));
      assert.deepEqual(q.kind === "page" ? rows : rows.sort((a, b) => a.createdAt - b.createdAt), want.map((i) => ROWS[i]), q.kind);
    } finally {
      await held.release();
    }
  }
}
