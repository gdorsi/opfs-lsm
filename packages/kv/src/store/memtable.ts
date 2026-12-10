import { compareBytes } from "../bytes.js";
import { ROW_OVERHEAD, type ResolvedOp } from "../check.js";
import { nextSeq, SEQ_ZERO, type Seq } from "../seq.js";
import { lowerBoundKeys, type LayerCursor, type Maybe, type ScanBounds } from "./cursor.js";
import { NO_MARKS, type Marks } from "./marks.js";

/** Loads a large value (design.md, "Large values"): its bytes, or a Miss whose load has started. */
export type LoadLarge = () => Maybe<Uint8Array>;

/** The loader of the large value stored under `[seq, at]`. A handle has one, over its page cache. */
export type LargeOf = (seq: Seq, at: number) => LoadLarge;

/** The latest op for one user key, and the WAL seq that wrote it. */
export type MemRow = {
  readonly key: Uint8Array;
  readonly seq: Seq;
  readonly kind: "put" | "del";
  /** Present iff kind === "put" and the row holds the value. */
  readonly value?: Uint8Array;
  /** Present iff kind === "put" and the value is stored apart. The row then holds no byte of it. */
  readonly large?: LoadLarge;
};

export type WalRecord = {
  readonly seq: Seq;
  readonly ops: readonly ResolvedOp[];
};

/** Reads over rows in key order, live or pinned. */
export interface MemRows {
  get(key: Uint8Array): MemRow | undefined;
  /** The rows inside `bounds`, as they are now. Later writes don't change what it reads. */
  range(bounds?: ScanBounds): MemRange;
}

/** Rows per chunk after a split. A chunk splits when it passes twice this. */
const CHUNK_ROWS = 512;

function rowBytes(row: MemRow): number {
  return ROW_OVERHEAD + row.key.byteLength + (row.value?.byteLength ?? 0);
}

/**
 * The chunk that holds `key` or would. `firsts[i]` is the first key of
 * chunk `i`, and chunk 0 also takes every key before `firsts[1]`.
 */
function chunkFor(firsts: readonly Uint8Array[], key: Uint8Array): number {
  let lo = 1;
  let hi = firsts.length;
  // As `lowerBoundKeys`: a compare starts past the bytes both bounds share with `key`.
  let below = 0;
  let above = 0;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const k = firsts[mid]!;
    const n = Math.min(k.length, key.length);
    let i = below < above ? below : above;
    while (i < n && k[i] === key[i]) i++;
    if (i < n ? k[i]! < key[i]! : k.length <= key.length) {
      lo = mid + 1;
      below = i;
    } else {
      hi = mid;
      above = i;
    }
  }
  return lo - 1;
}

/** Sorted rows split into chunks, so an insert moves at most one chunk. */
class Chunks implements MemRows {
  constructor(
    protected chunks: MemRow[][],
    protected firsts: Uint8Array[],
  ) {}

  get(key: Uint8Array): MemRow | undefined {
    const rows = this.chunks[chunkFor(this.firsts, key)]!;
    const row = rows[lowerBoundKeys(rows, key)];
    return row && compareBytes(row.key, key) === 0 ? row : undefined;
  }

  range(bounds?: ScanBounds): MemRange {
    const { chunks, firsts } = this;
    const start = bounds?.start;
    const end = bounds?.endExclusive;
    const c = start ? chunkFor(firsts, start) : 0;
    let d = end ? chunkFor(firsts, end) : chunks.length - 1;
    const lo = start ? lowerBoundKeys(chunks[c]!, start) : 0;
    let hi = end ? lowerBoundKeys(chunks[d]!, end) : chunks[d]!.length;
    // An end at the first key of a chunk reads none of it, so the range does not share it.
    if (hi === 0 && d > c) hi = chunks[--d]!.length;
    if (d < c || (d === c && hi <= lo)) return NO_ROWS;
    this.share(c, d);
    return new MemRange(chunks.slice(c, d + 1), firsts.slice(c, d + 1), lo, hi);
  }

  /** Chunks `c..d` are now read by a range: a pin never writes, so nothing to do. */
  protected share(_c: number, _d: number): void {}
}

/**
 * The rows of chunks that are never written again, from `lo` in the first
 * to `hi` in the last. A scan reads them in place, so `range({ limit })`
 * copies chunk references, not rows. `get` answers for keys inside the
 * bounds it was taken with.
 */
export class MemRange extends Chunks {
  constructor(
    chunks: MemRow[][],
    firsts: Uint8Array[],
    private readonly lo: number,
    private readonly hi: number,
  ) {
    super(chunks, firsts);
  }

  cursor(reverse = false): LayerCursor {
    const { chunks, lo, hi } = this;
    const last = chunks.length - 1;
    const step = reverse ? -1 : 1;
    let c = reverse ? last : 0;
    let i = reverse ? hi - 1 : lo;
    return {
      peek() {
        for (;;) {
          const rows = chunks[c];
          if (!rows) return undefined;
          if (i >= (c === 0 ? lo : 0) && i < (c === last ? hi : rows.length)) return rows[i];
          c += step;
          i = reverse ? (chunks[c]?.length ?? 0) - 1 : 0;
        }
      },
      next() {
        i += step;
      },
    };
  }
}

/** A range with no rows. */
export const NO_ROWS = new MemRange([[]], [new Uint8Array(0)], 0, 0);

/**
 * One tab's in-memory view of the WAL: the records above the installed
 * SST generation's ingestedThrough, up to appliedThrough, folded to one row
 * per key, in key order, under their own range deletes. Records must be
 * applied in seq order with no gaps, so every read sees the state after one
 * WAL prefix.
 *
 * A row a range delete covers is removed when that record applies, so no
 * row held is covered by `marks`, and a manifest's marks, whose `through`
 * is below its own `through`, cover none either.
 *
 * A pin and a range share chunks with the live table. The live table
 * copies a shared chunk before it writes to it, so either costs one array
 * of chunk references. Once the last `hold` ends, no pin or range is read
 * and the table writes every chunk in place again.
 */
export class Memtable extends Chunks {
  /** `owned[i]` is false while a pin or a range may still read chunk `i`. */
  private owned: boolean[] = [true];
  private holds = 0;
  private applied = SEQ_ZERO;
  private ingested = SEQ_ZERO;
  private live = 0;
  /** The range deletes of the records held, oldest first. Replaced, never mutated. */
  private held: Marks = NO_MARKS;

  /** `largeOf` loads the values of the large puts applied. */
  constructor(private readonly largeOf: LargeOf) {
    super([[]], [new Uint8Array(0)]);
  }

  get appliedThrough(): Seq {
    return this.applied;
  }

  /** The seq `advanceTo` last moved to: the installed generation holds every seq up to it. */
  get ingestedThrough(): Seq {
    return this.ingested;
  }

  /** Key, value and `ROW_OVERHEAD` bytes of every row, moved by each write instead of counted by a scan. */
  get bytes(): number {
    return this.live;
  }

  /** The range deletes of the records held. */
  get marks(): Marks {
    return this.held;
  }

  protected override share(c: number, d: number): void {
    this.owned.fill(false, c, d + 1);
  }

  /**
   * Keeps every pin and range taken so far readable until the returned
   * release. When the last hold ends the table writes its chunks in place
   * again, so a caller that holds takes each pin and range under a hold.
   */
  hold(): () => void {
    this.holds++;
    return () => {
      if (--this.holds === 0) this.owned.fill(true);
    };
  }

  /** The rows as they are now. Later writes don't change what it reads. */
  pin(): MemRows {
    this.owned.fill(false);
    return new Chunks(this.chunks.slice(), this.firsts.slice());
  }

  /** Apply `record` if it is the next seq. "applied" only when this call moved `appliedThrough`. */
  apply(record: WalRecord): "applied" | "already" | "gap" {
    if (record.seq <= this.applied) return "already";
    if (record.seq !== nextSeq(this.applied)) return "gap";
    for (const op of record.ops) {
      switch (op.type) {
        case "put":
          this.put({ key: op.key, seq: record.seq, kind: "put", value: op.value });
          break;
        case "putLarge":
          this.put({ key: op.key, seq: record.seq, kind: "put", large: this.largeOf(record.seq, op.at) });
          break;
        case "del":
          this.put({ key: op.key, seq: record.seq, kind: "del" });
          break;
        case "deleteRange": {
          // The rows' own seqs are below this record, so op order does not matter.
          if (op.through > 0) {
            this.removeCovered(op.start, op.endExclusive, op.through);
            this.held = [...this.held, { ...op, at: record.seq }];
          }
          break;
        }
      }
    }
    this.applied = record.seq;
    return "applied";
  }

  /**
   * Removes the rows in `[start, end)` at or below `through`. A chunk it
   * changes becomes a new array, so a pin keeps what it read, and one it
   * empties goes, except the first, whose first key is the empty key.
   */
  private removeCovered(start: Uint8Array, end: Uint8Array | undefined, through: Seq): void {
    const first = chunkFor(this.firsts, start);
    for (let c = end ? chunkFor(this.firsts, end) : this.chunks.length - 1; c >= first; c--) {
      const rows = this.chunks[c]!;
      const lo = lowerBoundKeys(rows, start);
      const hi = end ? lowerBoundKeys(rows, end) : rows.length;
      const keep: MemRow[] = [];
      for (const [i, row] of rows.entries()) {
        if (i < lo || i >= hi || row.seq > through) keep.push(row);
        else this.live -= rowBytes(row);
      }
      if (keep.length === rows.length) continue;
      if (keep.length === 0 && c > 0) {
        this.chunks.splice(c, 1);
        this.firsts.splice(c, 1);
        this.owned.splice(c, 1);
      } else {
        this.chunks[c] = keep;
        this.owned[c] = true;
      }
    }
  }

  private put(row: MemRow): void {
    const c = chunkFor(this.firsts, row.key);
    if (!this.owned[c]) {
      this.chunks[c] = this.chunks[c]!.slice();
      this.owned[c] = true;
    }
    const rows = this.chunks[c]!;
    const i = lowerBoundKeys(rows, row.key);
    const at = rows[i];
    if (at && compareBytes(at.key, row.key) === 0) {
      this.live += rowBytes(row) - rowBytes(at);
      rows[i] = row;
    } else {
      this.live += rowBytes(row);
      rows.splice(i, 0, row);
    }
    if (rows.length > 2 * CHUNK_ROWS) {
      const tail = rows.splice(CHUNK_ROWS);
      this.chunks.splice(c + 1, 0, tail);
      this.firsts.splice(c + 1, 0, tail[0]!.key);
      this.owned.splice(c + 1, 0, true);
    }
  }

  /**
   * The installed SST generation now holds every seq <= `through`. Drop the
   * rows and range deletes it covers, and jump past seqs this table never
   * read. True when it jumped.
   */
  advanceTo(through: Seq): boolean {
    if (through <= this.ingested) return false;
    this.ingested = through;
    const jumped = through > this.applied;
    if (this.held[0] && this.held[0].at <= through) this.held = this.held.filter((m) => m.at > through);
    if (jumped) this.applied = through;
    // No row is past `applied`, so an install that reaches it keeps none.
    this.rebuild(through >= this.applied ? [] : this.chunks.flat().filter((row) => row.seq > through));
    return jumped;
  }

  /** Replaces every chunk with `keep`, in fresh arrays, so a pin keeps what it read. */
  private rebuild(keep: readonly MemRow[]): void {
    this.chunks = [];
    this.firsts = [];
    this.live = 0;
    for (const row of keep) this.live += rowBytes(row);
    for (let i = 0; i < keep.length; i += CHUNK_ROWS) {
      const rows = keep.slice(i, i + CHUNK_ROWS);
      this.chunks.push(rows);
      this.firsts.push(rows[0]!.key);
    }
    if (this.chunks.length === 0) this.chunks.push([]);
    this.firsts[0] = new Uint8Array(0);
    this.owned = this.chunks.map(() => true);
  }
}
