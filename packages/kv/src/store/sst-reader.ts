import { compareBytes, viewOf } from "../bytes.js";
import { throwCorrupt } from "../errors.js";
import type { Seq } from "../seq.js";
import { bloomMightContain, type BloomFilter } from "./bloom.js";
import { Miss, NO_ENTRIES, type BlockEntry, type LayerCursor, type Maybe, type ScanBounds } from "./cursor.js";
import type { OpenFile } from "../opfs/async-fs.js";
import type { RunMeta } from "./generation.js";
import type { LargeOf } from "./memtable.js";
import { ADMIT_MAIN, ADMIT_META, ADMIT_PROBATION, metaKey, pageKey, type Admit, type PageCache, type Sized } from "./page-cache.js";
import {
  blockBytes,
  blockEntries,
  compareAt,
  decodeIndex,
  findInBlock,
  readFooter,
  reverseBlockEntries,
  SST_FOOTER_BYTES,
  type BlockBytes,
  type BlockIndex,
  type BlockScan,
  type KeyRange,
  type RecordWalker,
  type RunEnd,
} from "./sst.js";

/** Blocks a scan asks for past the one it enters, at most: 1 MiB of full blocks, the longest span one read covers. */
const MAX_READ_AHEAD = 32;

/** An immutable run file of known size. */
export type RunFile = Omit<OpenFile, "close">;

/**
 * A run read on demand. It knows where every block is from the index its
 * manifest entry records, so no read waits for anything but the block it
 * needs. It holds no bytes of the file itself: its blocks and its Bloom
 * filter are entries in `cache`, looked up per call, so the cache's budget
 * covers them. Every read is sync while its bytes are resident and returns
 * a `Miss` otherwise.
 */
export class SstReader {
  readonly #runId: number;
  /** Undefined for a run with no keys. */
  readonly range: KeyRange | undefined;
  #decoded: BlockIndex | undefined;
  /** Whether `file` is the size the manifest records. */
  readonly #sized: boolean;
  readonly #file: RunFile;
  readonly #cache: PageCache;
  readonly #run: RunEnd & Pick<RunMeta, "marksThrough">;
  readonly #largeOf: LargeOf | undefined;

  /** The run holds no version past it, so an infinite one claims nothing and no mark lets a scan pass the run unread. */
  readonly marksThrough: Seq;

  /**
   * `run` is what the run's manifest entry records. `largeOf` loads the
   * values of the run's large puts (`BlockBytes.large`).
   */
  constructor(
    file: RunFile,
    cache: PageCache,
    run: RunEnd & Pick<RunMeta, "marksThrough">,
    largeOf?: LargeOf,
  ) {
    this.#file = file;
    this.#cache = cache;
    this.#run = run;
    this.#largeOf = largeOf;
    this.marksThrough = run.marksThrough;
    this.#runId = cache.nextRunId();
    this.range = run.range;
    this.#sized = file.size === run.bytes;
  }

  /** The run's block index, checked when first needed: opening a tab reads no run's. */
  get #index(): BlockIndex {
    return (this.#decoded ??= decodeIndex(this.#run.index, this.#run.bytes));
  }

  /**
   * The record for `key`, where it is in its block, as `findInBlock` gives
   * it. Misses once on a cold run, on that block. The Bloom filter is asked
   * only when it is resident, and a Miss says when it was not. `hash` is
   * `bloomHash(key)`, which a read of several runs computes once. `key` is
   * inside the run's range: a level asks only the run whose range holds it.
   */
  get(key: Uint8Array, hash: number): Maybe<RecordWalker | undefined> {
    const index = this.#index;
    const bloom = this.#bloom();
    if (bloom && !bloomMightContain(bloom, hash)) return undefined;
    const b = findBlock(index, key);
    if (b < 0) return undefined;
    const block = this.#block(b, ADMIT_MAIN);
    if (block instanceof Miss) return bloom ? block : new Miss(block.ready, true);
    return findInBlock(block, key);
  }

  /**
   * Every entry in `bounds`, in key order, or from the largest key down with
   * `reverse`. With `patterns`, only the puts whose value holds every
   * pattern, and every large put, whose bytes the caller loads and judges.
   * Each block is walked in place, so a record left out allocates nothing.
   *
   * Scans admit blocks to probation. Only entering a block can miss, and a
   * miss leaves the cursor where it was.
   */
  cursor(bounds?: ScanBounds, reverse = false, patterns?: readonly Uint8Array[]): LayerCursor {
    const range = this.range;
    const index = this.#index;
    if (!range) return NO_ENTRIES;
    const open = reverse ? reverseBlockEntries : blockEntries;
    const blockCount = index.sepEnd.length;
    const start = bounds?.start;
    const end = bounds?.endExclusive;
    /** The bound the scan ends at. */
    const stopAt = reverse ? start : end;
    const step = reverse ? -1 : 1;
    /** Where the first block starts, undefined once the scan entered it. */
    let seek = reverse ? end : start;
    let b = reverse
      ? seek ? blockBelow(index, seek) : blockCount - 1
      : seek ? Math.max(0, findBlock(index, seek)) : 0;
    let entered = false;
    let scan: BlockScan | undefined;
    let cur: BlockEntry | undefined | null = null;
    let ahead: ReturnType<typeof readAhead> | undefined;
    /**
     * Whether block `b` may hold `key` or one past it. Every key of the block is at or after its separator and before
     * the next block's.
     */
    const mayReach = (key: Uint8Array): boolean =>
      reverse
        ? compareSepAt(index, b, key) <= 0
        : b + 1 < blockCount
          ? compareSepAt(index, b + 1, key) > 0
          : compareBytes(range.largest, key) >= 0;
    const peek = (): BlockEntry | undefined | Miss => {
      if (cur !== null) return cur;
      for (;;) {
        const e: BlockEntry | undefined = scan?.[0]();
        if (e) return (cur = e);
        scan = undefined;
        if (
          reverse
            ? b < 0 || (start && b + 1 < blockCount && compareSepAt(index, b + 1, start) <= 0)
            : b >= blockCount || (end && compareSepAt(index, b, end) >= 0)
        ) {
          cur = undefined;
          return cur;
        }
        // Not on the first block, so a scan that ends there reads no further.
        if (entered) {
          ahead ??= readAhead(
            (q) => this.#block(q, ADMIT_PROBATION),
            stopAt ? Math.max(0, reverse ? findBlock(index, stopAt) : blockBelow(index, stopAt)) : reverse ? 0 : blockCount - 1,
            step,
          );
          ahead[0](b);
        }
        const block = ahead?.[1](b) ?? this.#block(b, ADMIT_PROBATION);
        if (block instanceof Miss) return block;
        entered = true;
        // Only the block the scan ends in looks for `stopAt`.
        scan = open(block, seek, stopAt && mayReach(stopAt) ? stopAt : undefined, patterns);
        b += step;
        seek = undefined;
      }
    };
    return {
      peek,
      next() {
        if (cur) cur = null;
      },
      pass(until, max, skip) {
        const [, passed, done] = scan!;
        let puts = passed(until, max, skip);
        // The index counts a block that lies whole before both bounds, so it is not read. Past the last block it has no count, which is not `<=`.
        while (done() && index.puts[b]! <= max - puts && !(until && mayReach(until)) && !(stopAt && mayReach(stopAt))) {
          puts += index.puts[b]!;
          b += step;
        }
        return puts;
      },
    };
  }

  /** Drops this run's cached bytes. */
  close(): void {
    this.#cache.dropRun(this.#runId);
  }

  /**
   * The run's Bloom filter when it is resident. When it is not, its load
   * starts, and no read waits for it or fails with it: the next get asks
   * again.
   */
  #bloom(): BloomFilter | undefined {
    // One read of the rest of the file past the blocks: the filter and the footer.
    // Skips the CRC, which would cost a pass over the whole file: compaction checks it.
    const bloom = this.#cache.lookup(metaKey(this.#runId), ADMIT_META, async (): Promise<Sized<BloomFilter>> => {
      const { size } = this.#file;
      const from = this.#index.blockStart[this.#index.sepEnd.length]!;
      const tail = await this.#read(from, size - from);
      const { dataLen, bloomHashCount: hashCount } = readFooter(tail);
      if (dataLen !== from) throwCorrupt("sst bloom OOB");
      // A copy: the read may share its buffer with blocks, which the filter would keep alive past their eviction.
      const bits = tail.slice(0, tail.length - SST_FOOTER_BYTES);
      return { value: { bits, hashCount }, bytes: bits.length };
    });
    if (!(bloom instanceof Miss)) return bloom;
    bloom.ready.catch(() => undefined);
    return undefined;
  }

  #block(b: number, admit: Admit): Maybe<BlockBytes> {
    return this.#cache.lookup(pageKey(this.#runId, b), admit, async (): Promise<Sized<BlockBytes>> => {
      const { blockStart, puts } = this.#index;
      const from = blockStart[b]!;
      const bytes = blockStart[b + 1]! - from;
      const buf = await this.#read(from, bytes);
      return { value: blockBytes(buf, viewOf(buf), 0, bytes, this.#largeOf, puts[b]), bytes };
    });
  }

  /**
   * Every offset is the manifest's, and its blocks end inside the size it
   * records. A file of another size is not the run it describes, and a read
   * past its end would fail the reads that share its span.
   */
  #read(offset: number, length: number): Promise<Uint8Array> {
    if (!this.#sized) throwCorrupt("sst size");
    return this.#file.read(offset, length);
  }
}

/**
 * The blocks a scan asks for before it reaches them, toward `last`, the last
 * block the scan can reach. When the blocks already asked for run within half
 * a window of the block the scan enters, it asks for every block up to a
 * window past that one. The window is one block, then twice as many each
 * time, up to `MAX_READ_AHEAD`, and one again after a pass went over more
 * than 3 blocks. What one turn asks for shares one file read.
 * The scan keeps what arrives, so entering such a block is not a cache hit
 * and one pass over the data still shows no reuse.
 */
function readAhead(load: (block: number) => Maybe<BlockBytes>, last: number, step: 1 | -1): readonly [extend: (b: number) => void, take: (b: number) => BlockBytes | undefined] {
  const blocks = new Map<number, BlockBytes>();
  let windowSize = 0;
  let asked = NaN;
  let entered = NaN;
  return [
    (b: number): void => {
      // A pass went over blocks, and may go over the next ones too. Up to 3 cost less to read than a round trip for the next one.
      if ((b - entered) * step > 4) windowSize = 0;
      entered = b;
      // The first call, or a pass went over every block asked for.
      if (!((asked - b) * step >= 0)) asked = b;
      if ((asked - b) * step > windowSize / 2) return;
      windowSize = Math.min(windowSize * 2 || 1, MAX_READ_AHEAD);
      const to = step > 0 ? Math.min(last, b + windowSize) : Math.max(last, b - windowSize);
      for (let q = asked + step; (to - q) * step >= 0; q += step) {
        const block = load(q);
        // A failed read is dropped here: the scan reads that block again when it reaches it.
        if (block instanceof Miss) block.ready.then((fills) => void blocks.set(q, fills[0]![1] as BlockBytes), () => undefined);
        else blocks.set(q, block);
        asked = q;
      }
    },
    (b: number): BlockBytes | undefined => {
      const block = blocks.get(b);
      // With it goes each block that a pass went over, which the scan never enters.
      for (const q of blocks.keys()) if ((b - q) * step >= 0) blocks.delete(q);
      return block;
    },
  ];
}

/**
 * The last block whose separator is <= `key`, or -1 when `key` sorts before
 * every block. Every separator between the two bounds shares with `key` the
 * bytes both bounds share with it, so a compare starts past them, as in
 * `lowerBoundKeys`.
 */
function findBlock(index: BlockIndex, key: Uint8Array): number {
  const { sepBytes, sepEnd } = index;
  let lo = 0;
  let hi = sepEnd.length;
  let below = 0;
  let above = 0;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const from = mid === 0 ? 0 : sepEnd[mid - 1]!;
    const len = sepEnd[mid]! - from;
    const n = Math.min(len, key.length);
    let i = below < above ? below : above;
    while (i < n && sepBytes[from + i] === key[i]) i++;
    if (i < n ? sepBytes[from + i]! < key[i]! : len <= key.length) {
      lo = mid + 1;
      below = i;
    } else {
      hi = mid;
      above = i;
    }
  }
  return lo - 1;
}

function blockBelow(index: BlockIndex, key: Uint8Array): number {
  const b = findBlock(index, key);
  return b >= 0 && compareSepAt(index, b, key) === 0 ? b - 1 : b;
}

function compareSepAt(index: BlockIndex, block: number, key: Uint8Array): number {
  const from = block === 0 ? 0 : index.sepEnd[block - 1]!;
  return compareAt(index.sepBytes, from, index.sepEnd[block]! - from, key, 0);
}
