import { ClosedError } from "@opfs-lsm/kv";
import type { ClosedReason } from "./changes.js";
import type { StandardIssue } from "./standard-schema.js";

/**
 * Every error this package throws on purpose. Callers branch on `code`.
 * kv's own errors pass through unchanged, and stored bytes this package
 * cannot read throw kv's CorruptDatabaseError too.
 */
export type DocStoreErrorCode =
  /** The schema or its options are malformed, or the stored catalog and this schema disagree in a way this handle cannot work with. */
  | "schema"
  /** A write would give two documents one value of a unique index. `ids` is [incoming, owner]. */
  | "unique"
  /** A query on an index whose backfill met data it cannot hold. `ids` names the documents. */
  | "index-failed"
  /** A malformed query or watch: a bad condition, bound, sort, limit or offset, or an index that cannot answer it. */
  | "query"
  /** `after` is not a cursor, is outside the query's range, or was made before its index was redefined. A `clear` leaves a cursor valid. */
  | "cursor"
  /**
   * A bad or repeated id, a value that is no JSON object or that an index
   * cannot hold, a document too large to delete, a `modify` fn that changed
   * the id or a `modifyMany` fn that returned the wrong number of entries,
   * or a batch used outside its synchronous body or writing one collection
   * twice. Nothing is stored.
   */
  | "document"
  /**
   * A validator rejected a document: `issues` says why, and `ids` names it if it had a string id.
   * Or the validator returned a Promise, and there are no `issues`. Nothing is stored.
   */
  | "invalid";

export class DocStoreError extends Error {
  constructor(
    readonly code: DocStoreErrorCode,
    message: string,
    /** Set for "unique", "index-failed" and "invalid". */
    readonly ids?: readonly string[],
    /** Set for "invalid", unless the validator returned a Promise: the validator's issues. */
    readonly issues?: readonly StandardIssue[],
  ) {
    super(message);
    this.name = "DocStoreError";
  }
}

export function badQuery(message: string): never {
  throw new DocStoreError("query", message);
}

export function badSchema(message: string): never {
  throw new DocStoreError("schema", message);
}

export function badDoc(message: string): never {
  throw new DocStoreError("document", message);
}

/** `v`, when it is an integer of at least `min`. Else a "query" error naming it `name`. */
export function intAtLeast(v: unknown, min: number, name: string): number {
  if (Number.isInteger(v) && (v as number) >= min) return v as number;
  return badQuery(`${name} >= ${min} required`);
}

/** What a read or a watch fails with once kv closed for `reason`. */
export const closedError = (reason: ClosedReason) => new ClosedError(reason === "destroyed" ? "database was destroyed" : "database is closed");
