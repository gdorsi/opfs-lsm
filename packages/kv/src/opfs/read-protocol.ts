/**
 * What a tab and its read worker say to each other. Messages arrive in the
 * order they were sent, so a read sent after the `open` of its file finds
 * the handle open, or being opened, and waits for it in the worker.
 */
export type ToReader =
  /** Open `name` of `folder`, a path from the OPFS root, as file number `file`. */
  | { readonly kind: "open"; readonly file: number; readonly folder: string; readonly name: string }
  /** Close file `file`, then answer `closed` with `id`. */
  | { readonly kind: "close"; readonly id: number; readonly file: number }
  /**
   * Read a batch: `at` holds a triple per read, file number, offset and
   * length. Answered by one `read` with the same `id`.
   */
  | { readonly kind: "read"; readonly id: number; readonly at: Float64Array };

export type FromReader =
  /** Sent once, first: whether the worker can open a sync access handle read-only. */
  | { readonly kind: "ready"; readonly supported: boolean }
  | { readonly kind: "closed"; readonly id: number }
  /** A buffer per read of the batch, or null where that read failed and has to go the async way. */
  | { readonly kind: "read"; readonly id: number; readonly bytes: readonly (ArrayBuffer | null)[] };
