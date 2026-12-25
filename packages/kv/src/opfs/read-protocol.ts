/**
 * What a tab and its read worker say to each other. Messages arrive in the
 * order they were sent, so a read sent after the `open` of its file waits
 * for that open in the worker.
 */
export type ToReader =
  /**
   * Open `path` of database `db` for read fs `fs`, and answer `opened`. The
   * message's `id` numbers the file from then on. With `sync` false, as
   * after the fs quiesced, the file gets no sync access handle. With
   * `bytes`, its size, the file is known to be there: it is held at once, and
   * opened by its first read or once no `open` waits.
   */
  | { readonly kind: "open"; readonly id: number; readonly fs: number; readonly sync: boolean; readonly db: string; readonly path: string; readonly bytes?: number | undefined }
  /**
   * Read a batch, then let go of the files in `close`: each one's handle,
   * then its run lock. `at` holds a triple per read, file number, offset and
   * length. Answered by one `read` with the same `id`.
   */
  | { readonly kind: "read"; readonly id: number; readonly at: Float64Array; readonly close: readonly number[] }
  /** Close every sync handle of read fs `fs`, whose files keep reading the async way, then answer `done`. */
  | { readonly kind: "quiesce"; readonly id: number; readonly fs: number }
  /** Let go of every file, answer every message before this one, then exit. */
  | { readonly kind: "end" };

export type OpenedReply = { readonly id: number; readonly size: number; readonly error?: unknown };
export type ReadReply = { readonly id: number; readonly bytes: readonly unknown[] };
export type DoneReply = { readonly id: number };
export type FromReader = OpenedReply | ReadReply | DoneReply;
