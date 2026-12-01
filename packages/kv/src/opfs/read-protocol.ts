/**
 * What a tab and its read worker say to each other. Messages arrive in the
 * order they were sent, so a read sent after the `open` of its file waits
 * for that open in the worker.
 */
export type ToReader =
  /** Open `path` of database `db` as file number `file`, and answer `opened`. */
  | { readonly kind: "open"; readonly id: number; readonly file: number; readonly db: string; readonly path: string }
  /** Let go of file `file`: its handle, then its run lock. */
  | { readonly kind: "close"; readonly file: number }
  /**
   * Read a batch: `at` holds a triple per read, file number, offset and
   * length. Answered by one `read` with the same `id`.
   */
  | { readonly kind: "read"; readonly id: number; readonly at: Float64Array }
  /** Close every sync handle of database `db`, whose files keep reading the async way, then answer `done`. */
  | { readonly kind: "quiesce"; readonly id: number; readonly db: string };

export type FromReader =
  /** The file's size, -1 when the file is gone, or why the open failed. */
  | { readonly kind: "opened"; readonly id: number; readonly size: number; readonly error?: unknown }
  /** A buffer per read of the batch, or the error that read failed with: errors survive structured clone. */
  | { readonly kind: "read"; readonly id: number; readonly bytes: readonly unknown[] }
  | { readonly kind: "done"; readonly id: number };
