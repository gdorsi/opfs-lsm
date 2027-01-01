import { containsAllIn, viewOf } from "../bytes.js";
import { throwCorrupt } from "../errors.js";
import type { Seq } from "../seq.js";
import { crc32 } from "./crc32.js";
import { BlockEntry, NO_PREFIX, seqIn, type LayerCursor } from "./cursor.js";
import type { LargeOf, LoadLarge } from "./memtable.js";

/** Magic ASCII "OLST" (opfs-lsm SST). Version and magic sit in the last 8 bytes. */
const SST_MAGIC = 0x4f4c5354;
const VERSION = 4;
export const SST_FOOTER_BYTES = 24;
/**
 * The most Bloom hashes a footer may name. The encoder writes 7; a get
 * loops once per hash, so a corrupt count must not set its cost.
 */
const MAX_BLOOM_HASHES = 32;

export const TAG_PUT = 1;
export const TAG_DEL = 2;
/** A put whose value is stored apart (design.md, "Large values"): the record's value is the u32 `at` of its reference. */
export const TAG_LARGE = 3;

/**
 * A block stores the offset of every `OFFSET_STRIDE`th record after
 * the first, so a get binary-searches them and walks at most
 * `OFFSET_STRIDE - 1` records. `packages/kv/engine/sst.ts` uses the
 * same stride.
 */
export const OFFSET_STRIDE = 4;

/**
 * Bytes of a block's offset table: a u16 per sampled record. Only a
 * block of one record can pass the u16 range, and it has no table.
 */
function offsetTableBytes(count: number): number {
  return count > 1 ? 2 * Math.floor((count - 1) / OFFSET_STRIDE) : 0;
}

/** `seq` is the WAL seq that wrote the entry. Seqs start at 1. */
export type SstEntry =
  | { readonly kind: "put"; readonly key: Uint8Array; readonly value: Uint8Array; readonly seq: Seq }
  /** A put whose value is stored apart, under the reference `[seq, at]`. */
  | { readonly kind: "putLarge"; readonly key: Uint8Array; readonly at: number; readonly seq: Seq }
  | { readonly kind: "del"; readonly key: Uint8Array; readonly seq: Seq };

/** The smallest and largest key of a run. */
export type KeyRange = {
  readonly smallest: Uint8Array;
  readonly largest: Uint8Array;
};

/**
 * Where a run's blocks are and which keys each holds: all a reader needs to
 * pick the block of a key. Flat arrays, with no object per block. Block i
 * holds keys in `[sep(i), sep(i + 1))`.
 */
export type BlockIndex = {
  /** `sep(i)` is `sepBytes[sepEnd[i - 1] ?? 0, sepEnd[i])`: the shortest prefix of block i's first key above block i-1's last key. */
  readonly sepBytes: Uint8Array;
  readonly sepEnd: Uint32Array;
  /** File offset of block i; `blockStart[blocks]` is the end of the data, where the Bloom filter starts. */
  readonly blockStart: Uint32Array;
  /** How many records of block i are puts. */
  readonly puts: Uint32Array;
};

/** Bytes of one reference of `RunEnd.refs`. */
export const REF_BYTES = 12;

/**
 * What an encoder reports when a run ends, and what the manifest records, so
 * nobody reads a run back for its size, its keys or its blocks.
 */
export type RunEnd = {
  /** Bytes of the whole run file. */
  readonly bytes: number;
  /** Undefined for an empty run, which has no keys. */
  readonly range?: KeyRange;
  /**
   * The run's block index, the only one there is: the run file holds none.
   * It is u32 blocks, each block's separator length, byte length and count
   * of puts as varints, the separators, then a CRC-32 of all of it: `BlockIndex` less
   * its prefix sums. A reader checks it with `decodeIndex` when it first
   * needs it.
   */
  readonly index: Uint8Array;
  /** The large values the run refers to, in key order: a u64 seq and a u32 `at` each. */
  readonly refs: Uint8Array;
};

/**
 * The `BlockIndex` of the index an encoder reported for a run of `bytes`
 * bytes. A manifest holds it as bytes it has not read, so every check is
 * here: the CRC, the block count the bytes can hold, varints, blocks that end
 * inside the run, and nothing after the separators. Throws
 * `CorruptDatabaseError`.
 */
export function decodeIndex(blob: Uint8Array, bytes: number): BlockIndex {
  const view = viewOf(blob);
  const end = blob.length - 4;
  const bad = (): never => throwCorrupt("sst index");
  if (end < 4 || crc32(blob.subarray(0, end)) !== view.getUint32(end, true)) bad();
  const blocks = view.getUint32(0, true);
  // A block takes three bytes at least, so a count the bytes cannot hold sizes no array.
  if (blocks * 3 > end - 4) bad();
  let o = 4;
  // A read past the bytes gives no byte, which ends no varint.
  const varint = (): number => {
    let v = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const b = blob[o++]!;
      v += (b & 0x7f) * 2 ** shift;
      if (b < 0x80) return v;
    }
    return bad();
  };
  const sepEnd = new Uint32Array(blocks);
  const blockStart = new Uint32Array(blocks + 1);
  const puts = new Uint32Array(blocks);
  let seps = 0;
  let start = 0;
  for (let b = 0; b < blocks; b++) {
    sepEnd[b] = seps += varint();
    blockStart[b + 1] = start += varint();
    puts[b] = varint();
  }
  if (start > bytes || o + seps !== end) bad();
  return { sepBytes: blob.subarray(o, end), sepEnd, blockStart, puts };
}

/** A run's bytes and its `RunEnd`. */
export type EncodedRun = {
  readonly body: Uint8Array;
  readonly end: RunEnd;
};

/**
 * Walks the records of one block in place. `next` reads the record at `o`
 * into the fields, so a reader copies out only what it keeps. Keys are the
 * block's `prefixLen` bytes at `prefixAt`, then the record's suffix.
 */
export class RecordWalker {
  tag = 0;
  keyAt = 0;
  keyLen = 0;
  readonly count: number;
  readonly prefixAt: number;
  readonly prefixLen: number;
  /** Where the records end and the offset table starts. */
  readonly end: number;
  o: number;

  #seqAt = 0;
  #valAt = 0;
  #valLen = 0;
  #prefix: Uint8Array | undefined = undefined;
  readonly #largeOf: LargeOf | undefined;
  readonly #buf: Uint8Array;
  readonly #view: DataView;
  readonly #start: number;
  readonly #allPuts: boolean;

  /** One block: u32 count, varint prefix length, prefix, then records. */
  constructor(b: BlockBytes) {
    if (b.end - b.start < 4) throwCorrupt("sst block short");
    this.#buf = b.buf;
    this.#view = b.view;
    this.#largeOf = b.large;
    this.#start = b.start;
    this.o = b.start + 4;
    this.count = b.view.getUint32(b.start, true);
    this.#allPuts = b.puts === this.count;
    this.end = b.end - offsetTableBytes(this.count);
    this.prefixLen = this.#len();
    this.prefixAt = this.o;
    if ((this.o += this.prefixLen) > this.end) throwCorrupt("sst prefix OOB");
  }

  /** Where record `j * OFFSET_STRIDE` starts: the first after the prefix, any other from the block's offset table. */
  sampleAt(j: number): number {
    if (j === 0) return this.prefixAt + this.prefixLen;
    const o = this.#start + this.#view.getUint16(this.end + 2 * (j - 1), true);
    if (o <= this.prefixAt + this.prefixLen) throwCorrupt("sst offset OOB");
    return o;
  }

  /** Reads the record at `o`. Gets walk a block with this, so 1-byte lengths skip `#len`. */
  next(): void {
    const buf = this.#buf;
    let o = this.o;
    const tag = buf[o]!;
    this.#seqAt = o + 1;
    o += 9;
    let n = buf[o]!;
    if (n < 0x80) o++;
    else {
      this.o = o;
      n = this.#len();
      o = this.o;
    }
    this.keyAt = o;
    this.keyLen = n;
    o += n;
    if (tag === TAG_PUT || tag === TAG_LARGE) {
      n = buf[o]!;
      if (n < 0x80) o++;
      else {
        this.o = o;
        n = this.#len();
        o = this.o;
      }
      this.#valAt = o;
      this.#valLen = n;
      o += n;
    } else if (tag === TAG_DEL) {
      this.#valLen = 0;
    }
    // A large put's value is its u32 `at`, which `large` reads.
    if (tag > TAG_LARGE || !tag || (tag === TAG_LARGE && n !== 4)) throwCorrupt(`bad sst tag ${tag}`);
    if (o > this.end) throwCorrupt("sst record OOB");
    this.tag = tag;
    this.o = o;
  }

  seq(): Seq {
    return seqIn(this.#buf, this.#seqAt);
  }

  /** The block's prefix as one view, made once for all its records. */
  #prefixBytes(): Uint8Array {
    return (this.#prefix ??= this.prefixLen === 0 ? NO_PREFIX : this.#buf.subarray(this.prefixAt, this.prefixAt + this.prefixLen));
  }

  /** Whether the record is a put, large or not. */
  isPut(): boolean {
    return this.tag !== TAG_DEL;
  }

  /** The value where it is in the block. For a large put it is the `at` of its reference. */
  valueInPlace(): Uint8Array {
    return this.#buf.subarray(this.#valAt, this.#valAt + this.#valLen);
  }

  /** The loader of the record's value when it is a large put. */
  get large(): LoadLarge | undefined {
    return this.tag === TAG_LARGE ? this.#largeOf?.(this.seq(), this.#view.getUint32(this.#valAt, true)) : undefined;
  }

  /** The record as a scan entry: its key and its value left where they are in the block. */
  inPlace(): BlockEntry {
    return new BlockEntry(
      this.#buf,
      this.tag === TAG_DEL ? "del" : "put",
      this.#seqAt,
      this.#valAt,
      this.#valLen,
      this.#prefixBytes(),
      this.keyAt,
      this.keyLen,
      this.large,
    );
  }

  /** A length past `end` moves `o` past it, which the caller's bound check then refuses. */
  #len(): number {
    const buf = this.#buf;
    let v = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const b = buf[this.o++]!;
      v += (b & 0x7f) * 2 ** shift;
      if (b < 0x80) return v;
    }
    throwCorrupt("sst bad varint");
  }

  #matches(patterns: readonly Uint8Array[]): boolean {
    return this.tag !== TAG_DEL && (this.tag === TAG_LARGE || containsAllIn(this.#buf, this.#valAt, this.#valLen, patterns));
  }

  /**
   * Moves this walker to the first record whose suffix is not below `key` from
   * `prefixLen` on, and returns its number, `count` when there is none. With
   * `above` 1 it is the first record past `key`.
   */
  #seekSuffix(key: Uint8Array, above: 0 | 1 = 0): number {
    const p = this.prefixLen;
    let i = 0;
    if (this.count > OFFSET_STRIDE) {
      let lo = 0;
      let hi = ((this.count - 1) / OFFSET_STRIDE) | 0;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        this.o = this.sampleAt(mid);
        this.next();
        if (compareAt(this.#buf, this.keyAt, this.keyLen, key, p) < above) lo = mid;
        else hi = mid - 1;
      }
      this.o = this.sampleAt(lo);
      i = lo * OFFSET_STRIDE;
    }
    for (; i < this.count; i++) {
      const at = this.o;
      this.next();
      if (compareAt(this.#buf, this.keyAt, this.keyLen, key, p) >= above) {
        this.o = at;
        break;
      }
    }
    return i;
  }

  /** Like `#seekSuffix`, for a `key` that may share no more than `skip` bytes with the block's prefix. */
  #seekInBlock(key: Uint8Array, above?: 0 | 1, skip = 0): number {
    const p = this.prefixLen;
    const n = Math.min(p, key.length);
    for (let i = skip; i < n; i++) {
      const d = this.#buf[this.prefixAt + i]! - key[i]!;
      if (d !== 0) return d > 0 ? 0 : this.count;
    }
    return key.length < p ? 0 : this.#seekSuffix(key, above);
  }

  static find(b: BlockBytes, key: Uint8Array): RecordWalker | undefined {
    const w = new RecordWalker(b);
    const p = w.prefixLen;
    if (key.length < p) return undefined;
    for (let i = 0; i < p; i++) if (w.#buf[w.prefixAt + i] !== key[i]) return undefined;
    if (w.#seekSuffix(key) === w.count) return undefined;
    w.next();
    return compareAt(w.#buf, w.keyAt, w.keyLen, key, p) === 0 ? w : undefined;
  }

  /** Moves to record `i`. */
  #to(i: number): void {
    this.o = this.sampleAt((i / OFFSET_STRIDE) | 0);
    this.#puts(i % OFFSET_STRIDE);
  }

  /** Reads the next `n` records and returns how many are puts. */
  #puts(n: number): number {
    let puts = 0;
    for (; n > 0; n--) {
      this.next();
      if (this.isPut()) puts++;
    }
    return puts;
  }

  static forward(b: BlockBytes, seek?: Uint8Array, stop?: Uint8Array, patterns?: readonly Uint8Array[]): BlockScan {
    const w = new RecordWalker(b);
    /** The records left are `[at, end)`. */
    const end = stop ? new RecordWalker(b).#seekInBlock(stop) : w.count;
    let at = seek ? w.#seekInBlock(seek) : 0;
    return [
      () => {
        while (at < end) {
          at++;
          w.next();
          if (!patterns || w.#matches(patterns)) return w.inPlace();
        }
        return undefined;
      },
      (until, max, skip) => {
        const n = Math.min(until ? new RecordWalker(b).#seekInBlock(until, 0, skip) : end, at + max) - at;
        // Below zero only in a corrupt block, whose keys are out of order: a scan never goes back.
        if (n <= 0) return 0;
        at += n;
        if (!w.#allPuts) return w.#puts(n);
        if (at < end) w.#to(at);
        return n;
      },
      () => at >= end,
    ];
  }

  static reverse(b: BlockBytes, seek?: Uint8Array, stop?: Uint8Array, patterns?: readonly Uint8Array[]): BlockScan {
    const w = new RecordWalker(b);
    /** The records left are `group`, then `[floor, end)` from its end. */
    const floor = stop ? new RecordWalker(b).#seekInBlock(stop) : 0;
    let end = seek ? w.#seekInBlock(seek) : w.count;
    const group: BlockEntry[] = [];
    return [
      () => {
        while (group.length === 0 && end > floor) {
          const from = (end - 1) & -OFFSET_STRIDE;
          w.#to(from);
          for (let i = from; i < end; i++) {
            w.next();
            if (i >= floor && (!patterns || w.#matches(patterns))) group.push(w.inPlace());
          }
          end = from;
        }
        return group.pop();
      },
      (until, max, skip) => {
        const left = Math.max(end, floor) + group.length;
        // A record that holds `until` itself stays.
        const n = left - Math.max(until ? new RecordWalker(b).#seekInBlock(until, 1, skip) : 0, floor, left - max);
        if (n <= 0) return 0;
        // A record of `group` that stays is read again.
        group.length = 0;
        end = left - n;
        if (w.#allPuts) return n;
        w.#to(end);
        return w.#puts(n);
      },
      () => group.length === 0 && end <= floor,
    ];
  }
}

/** What a scan does with the records of one block: takes the next one, or passes some as `LayerCursor.pass` does. `done` says that none is left. */
export type BlockScan = readonly [take: () => BlockEntry | undefined, pass: NonNullable<LayerCursor["pass"]>, done: () => boolean];

export type SstFooter = {
  /** Data blocks are `[0, dataLen)`; the Bloom bits run from here to the footer. */
  dataLen: number;
  bloomHashCount: number;
};

/**
 * Where a run keeps its Bloom filter. The footer is u32 entry count, data
 * length and Bloom hash count, then CRC, version, and magic. Rejects any
 * other version. `tail` is the last `tail.length` bytes of a run. The
 * caller checks that the data ends where its block index says.
 */
export function readFooter(tail: Uint8Array): SstFooter {
  if (tail.length < SST_FOOTER_BYTES) throwCorrupt("sst too short");
  const view = viewOf(tail);
  const magic = view.getUint32(tail.length - 4, true);
  if (magic !== SST_MAGIC) throwCorrupt(`bad sst magic ${magic.toString(16)}`);
  const version = view.getUint32(tail.length - 8, true);
  if (version !== VERSION) throwCorrupt(`unsupported sst version ${version}`);
  const at = tail.length - SST_FOOTER_BYTES;
  // The first field, the entry count, is for a merge, which reads every entry.
  const dataLen = view.getUint32(at + 4, true);
  const bloomHashCount = view.getUint32(at + 8, true);
  if (bloomHashCount > MAX_BLOOM_HASHES) throwCorrupt(`sst bloom hash count ${bloomHashCount}`);
  return { dataLen, bloomHashCount };
}

/**
 * One block's bytes: a u32 record count at `start`, then records up to `end`.
 * `large` loads the values of its large puts. Without it such a record
 * reads as a put of its `at`, which is what a reader of bare bytes wants.
 * `puts` is how many of its records are puts, when the reader knows it.
 */
export type BlockBytes = { buf: Uint8Array; view: DataView; start: number; end: number; large?: LargeOf | undefined; puts?: number | undefined };

export function blockBytes(buf: Uint8Array, view: DataView, start: number, length: number, large?: LargeOf, puts?: number): BlockBytes {
  return { buf, view, start, end: start + length, large, puts };
}

/** `buf[at, at + len)` compared with `key` from `from` on, like `compareBytes`. */
export function compareAt(buf: Uint8Array, at: number, len: number, key: Uint8Array, from: number): number {
  const keyLen = key.length - from;
  const n = Math.min(len, keyLen);
  for (let i = 0; i < n; i++) {
    const d = buf[at + i]! - key[from + i]!;
    if (d !== 0) return d;
  }
  return len - keyLen;
}

export const findInBlock = RecordWalker.find;
export const blockEntries = RecordWalker.forward;
export const reverseBlockEntries = RecordWalker.reverse;
