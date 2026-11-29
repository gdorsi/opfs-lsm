/**
 * One op of a WAL record. The bytes are the memtable's, and a value may share
 * its buffer with other stored values: read them, never write to or transfer
 * them. Switch on `type` exhaustively: a `deleteRange` has no `key`.
 */
export type ChangeOp =
  | { readonly type: "put"; readonly key: Uint8Array; readonly value: Uint8Array }
  /** A put of a value over 1 MiB, which the event does not carry: read the key when the value matters. */
  | { readonly type: "putLarge"; readonly key: Uint8Array }
  | { readonly type: "del"; readonly key: Uint8Array }
  /**
   * Every row in [start, endExclusive) last written at or before seq
   * `through` is gone. `through` is resolved: always below the event's seq.
   * A listener that does not know the seq of each row it holds reads the
   * range again.
   */
  | {
      readonly type: "deleteRange";
      readonly start: Uint8Array;
      readonly endExclusive?: Uint8Array;
      readonly through: number;
    };

/**
 * For every seq a handle applies, its listeners get exactly one `append`
 * with that seq, or one `gap` whose `through` covers it, in increasing seq
 * order, whichever path brought the record: this handle's write, another
 * tab's BroadcastChannel message, or a catch-up from the WAL. The event
 * fires once the state that includes the seq is readable, and a write's
 * promise resolves after its record was announced. An `append` can carry
 * no ops: the record of an `update` that ran again after another write.
 */
export type ChangeEvent =
  | { readonly kind: "append"; readonly seq: number; readonly ops: readonly ChangeOp[] }
  /** The handle's state moved to `through` past records it never announced. Read again. */
  | { readonly kind: "gap"; readonly through: number }
  /**
   * The last event: the handle closed. `reason` is "close" for its own
   * `close()`, and "destroyed" when `destroyDb`, the browser or DevTools
   * deleted its IndexedDB database, or the browser closed its connection
   * by force. An `openDb` after a destroy opens an empty database.
   */
  | { readonly kind: "closed"; readonly reason: "close" | "destroyed" };

export type ChangeKind = ChangeEvent["kind"];

export type ChangeListener = (event: ChangeEvent) => void;
