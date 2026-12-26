/**
 * What a tab and its read worker say to each other. Messages arrive in the
 * order they were sent, so a read sent after the `open` of its file waits
 * for that open in the worker.
 */
export type ToReader =
  /**
   * Open `path` of database `db` for read fs `fs`, and answer an `OpenedReply`. The
   * message's `id` numbers the file from then on. With `sync` false, as
   * after the fs quiesced, the file gets no sync access handle. With
   * `bytes`, its size, the file is known to be there: it is held at once, and
   * opened by its first read or once no `open` waits.
   */
  | { readonly kind: "open"; readonly id: number; readonly fs: number; readonly sync: boolean; readonly db: string; readonly path: string; readonly bytes?: number | undefined }
  /**
   * Read a batch, then let go of the files in `close`: each one's handle,
   * then its run lock. `at` holds a triple per read, file number, offset and
   * length. Answered by a `ReadReply`.
   */
  | { readonly kind: "read"; readonly id: number; readonly at: Float64Array; readonly close: readonly number[] }
  /** Close every sync handle of read fs `fs`, whose files keep reading the async way, then answer a `DoneReply`. */
  | { readonly kind: "quiesce"; readonly id: number; readonly fs: number }
  /** Let go of every file, answer every message before this one, then exit. */
  | { readonly kind: "end" };

/** The size of the open file. Without one it did not open: `error` says why, and with neither the file is gone. */
export type OpenedReply = { readonly id: number } & ({ readonly size: number } | { readonly size?: undefined; readonly error: unknown });
/** For each read of the batch, in order, its bytes as a `Uint8Array`, or the error it failed with: errors survive structured clone. */
export type ReadReply = { readonly id: number; readonly bytes: readonly unknown[] };
export type DoneReply = { readonly id: number };
/** Each answer has the `id` of the message it answers. */
export type FromReader = OpenedReply | ReadReply | DoneReply;
