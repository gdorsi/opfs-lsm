/**
 * Jazzer.js entry points, one per decoder. `run.ts` bundles this file and
 * runs one entry under libFuzzer; a `RuleBroken` (or any other throw) is a
 * finding. The checks are the ones the fast-check properties run
 * (`../targets.ts`). These cover the TypeScript decoders; the wasm engine
 * has its own targets (`engine-entries.ts`). `sstRead` loads the shipped
 * engine, which scans a tab's blocks.
 */
import { readFile } from "node:fs/promises";
import { compareBytes, containsAll } from "../../src/bytes.js";
import { CorruptDatabaseError } from "../../src/errors.js";
import { asSeq } from "../../src/seq.js";
import { keyOf, valueOf } from "../../src/store/cursor.js";
import { engineMemoryBytes, preloadEngine, readEngineWith } from "../../src/store/engine.js";
import type { LargeOf } from "../../src/store/memtable.js";
import { blockBytes, blockEntries, decodeIndex, OFFSET_STRIDE, RecordWalker, reverseBlockEntries, type BlockBytes, type BlockIndex, type BlockScan, type SstEntry } from "../../src/store/sst.js";
import { encodeSstRef, sstBlockIndex } from "../../tests/oracle/sst-ref.js";
import {
  checkDecodeSst,
  checkManifest,
  checkRunRead,
  checkWalRow,
  fixManifestCrc,
  repairSst,
  RuleBroken,
  type Repair,
  watchWasmMemory,
} from "../targets.js";

readEngineWith((url) => readFile(url));
watchWasmMemory(engineMemoryBytes);
let engine: Promise<void> | undefined;

const REPAIRS: readonly Repair[] = ["none", "crc", "trailer", "trailer"];
const PATTERN = new TextEncoder().encode(" hot");
const FIXED_KEYS = ["", "todo/000005", "t/a", "zzzz"].map((k) => new TextEncoder().encode(k));

/** The separators of the first blocks the index names: keys at the edges of those blocks. */
function indexKeys({ sepBytes, sepEnd }: BlockIndex): Uint8Array[] {
  const keys: Uint8Array[] = [];
  for (let b = 0; b < Math.min(sepEnd.length, 8); b++) {
    const from = b === 0 ? 0 : sepEnd[b - 1]!;
    if (sepEnd[b]! - from > 256) break;
    keys.push(sepBytes.slice(from, sepEnd[b]!));
  }
  return keys;
}

/** `file` repaired as bits 0-1 of `flags` pick: not at all, its CRC, or its trailer. */
function repaired(file: Uint8Array, flags: number): Uint8Array {
  repairSst(file, REPAIRS[flags & 3]!);
  return file;
}

/**
 * A tab's reads of one run: `SstReader` get, scans and filtered scan. Byte 0
 * picks the file's repair, a u16 gives the length of a manifest, and the
 * file follows. The run's entry is the manifest's first, read as a tab reads
 * it: through `decodeGeneration`, with the head CRC rewritten so that
 * mutations of the head reach a read. A mutation inside the run's index
 * still fails that index's own CRC. The reader fails every read of a file that is
 * not the size its entry records, so the entry takes the file's size when
 * its blocks end inside the file.
 */
export async function sstRead(data: Uint8Array): Promise<void> {
  if (data.byteLength < 3) return;
  const fileAt = 3 + (data[1]! | (data[2]! << 8));
  const manifest = data.slice(3, fileAt);
  fixManifestCrc(manifest);
  const run = (await checkManifest(manifest, false))?.runs[0];
  const buf = repaired(data.slice(fileAt), data[0]!);
  if (!run) return;
  const index = decodeIndex(run.index, run.bytes);
  if (index.blockStart[index.sepEnd.length]! > buf.byteLength) return;
  await (engine ??= preloadEngine());
  const keys = [...indexKeys(index), ...(run.range ? [run.range.smallest, run.range.largest] : []), ...FIXED_KEYS];
  await checkRunRead(buf, { keys, run: { ...run, bytes: buf.byteLength }, pattern: PATTERN });
}

/** The SharedWorker's full decode of a run, in TypeScript. Byte 0 picks the repair. */
export async function sstDecode(data: Uint8Array): Promise<void> {
  if (data.byteLength > 0) await checkDecodeSst(repaired(data.slice(1), data[0]!), false);
}

/** `decodeGeneration`. Byte 0 bit 0 rewrites the CRC. */
export async function manifest(data: Uint8Array): Promise<void> {
  if (data.byteLength < 1) return;
  const buf = data.slice(1);
  if (data[0]! & 1) fixManifestCrc(buf);
  await checkManifest(buf, false);
}

/** `decodeOps` on one WAL row. */
export async function walRow(data: Uint8Array): Promise<void> {
  await checkWalRow(data.slice().buffer);
}

const STUB_LARGE: LargeOf = (_seq, at) => () => Promise.resolve(new Uint8Array([at & 0xff]));

type ScanRow = { key: Uint8Array; value: Uint8Array; kind: "put" | "del"; seq: number; large: boolean };

function drainBlock([step]: BlockScan, limit: number): ScanRow[] {
  const out: ScanRow[] = [];
  for (let e = step(); e; e = step()) {
    if (out.length >= limit) throw new RuleBroken("blockEntries exceeded record limit");
    out.push({ key: keyOf(e), value: valueOf(e), kind: e.kind, seq: e.seq, large: e.large !== undefined });
  }
  return out;
}

const putsIn = (rows: readonly ScanRow[]): number => rows.filter((e) => e.kind === "put").length;

/**
 * The puts a scan gives before the key `until`, when it takes one row and passes at most `max` puts, in turn. It goes on
 * past `until`, where a pass must neither pass anything nor, in a corrupt block, go back.
 */
function countBlock([step, pass]: BlockScan, dir: 1 | -1, until: Uint8Array | undefined, max: number, cap: number): number {
  let puts = 0;
  for (let e = step(), rows = 0; e; e = step(), rows++) {
    if (rows >= cap) throw new RuleBroken("a scan that passes entries exceeded the record limit");
    if (e.kind === "put" && !(until && compareBytes(keyOf(e), until) * dir >= 0)) puts++;
    puts += pass(until, max, 0);
  }
  return puts;
}

function sameRows(a: readonly ScanRow[], b: readonly ScanRow[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.kind !== y.kind || x.seq !== y.seq || x.large !== y.large || compareBytes(x.key, y.key) !== 0 || compareBytes(x.value, y.value) !== 0) {
      return false;
    }
  }
  return true;
}

/**
 * Whether the block's offset table points where a walk from its first record
 * finds every `OFFSET_STRIDE`th one. A reverse scan and a bounded seek jump
 * through the table, and a plain forward scan never reads it, so only then
 * must the scans agree. A run's CRC rejects a block whose table is wrong.
 */
function tableMatches(block: BlockBytes): boolean {
  try {
    const w = new RecordWalker(block);
    for (let i = 0; i < w.count; i++) {
      if (i > 0 && i % OFFSET_STRIDE === 0 && w.sampleAt(i / OFFSET_STRIDE) !== w.o) return false;
      w.next();
    }
    return true;
  } catch (err) {
    if (err instanceof CorruptDatabaseError) return false;
    throw err;
  }
}

function checkBlockScan(block: BlockBytes, lo: Uint8Array | undefined, hi: Uint8Array | undefined, patterns: readonly Uint8Array[]): void {
  // A corrupt offset table can send a reverse scan to the same records twice, but never to more than the block says it holds.
  const cap = block.end - block.start < 4 ? 0 : block.view.getUint32(block.start, true);
  const table = tableMatches(block);
  let all: ScanRow[] | undefined;
  try {
    all = drainBlock(blockEntries(block, lo, hi), cap);
  } catch (err) {
    if (!(err instanceof CorruptDatabaseError)) throw err;
  }
  const run = (fn: () => ScanRow[]) => {
    try {
      return fn();
    } catch (err) {
      if ((all === undefined || !table) && err instanceof CorruptDatabaseError) return undefined;
      throw err;
    }
  };
  const fwd = run(() => drainBlock(blockEntries(block, lo, hi, patterns), cap));
  const rev = run(() => drainBlock(reverseBlockEntries(block, hi, lo, patterns), cap));
  const whole = run(() => drainBlock(blockEntries(block), cap));
  const known = { ...block, puts: whole ? putsIn(whole) : cap };
  const counts = (open: (b: BlockBytes) => BlockScan, dir: 1 | -1, until: Uint8Array | undefined) =>
    [block, known].flatMap((b) => [1, 3, Infinity].map((max) => run(() => countBlock(open(b), dir, until, max, cap))));
  const up = counts((b) => blockEntries(b, lo), 1, hi);
  const down = counts((b) => reverseBlockEntries(b, hi), -1, lo);
  if (all === undefined || !table) return;
  // Only in a block whose keys ascend does a key found by a search tell what is before it.
  if (whole?.every((e, i) => i === 0 || compareBytes(whole[i - 1]!.key, e.key) < 0)) {
    const above = all.filter((e) => !lo || compareBytes(e.key, lo) > 0);
    for (const [got, puts] of [[up, putsIn(all)], [down, putsIn(above)]] as const) {
      if (got.some((n) => n !== puts)) throw new RuleBroken(`passing counted ${got.join()} puts where a scan gives ${puts}`);
    }
  }
  const want = all.filter((e) => e.kind === "put" && (e.large || containsAll(e.value, patterns)));
  if (!fwd || !sameRows(fwd, want)) throw new RuleBroken("blockEntries(patterns) disagreed with reference filter");
  if (!rev || !sameRows(rev, [...want].reverse())) throw new RuleBroken("reverseBlockEntries(patterns) disagreed with forward scan");
}

/**
 * TypeScript `valueContains` block scanning (`blockEntries` and `reverseBlockEntries`
 * with `patterns`): differential checks over encoded SST blocks (including puts,
 * tombstones, large puts, shared prefixes, and bounds) plus corruption hardening
 * on arbitrary raw block bytes.
 */
export function engineScan(data: Uint8Array): void {
  if (data.byteLength < 2) return;
  let o = 0;
  const flags = data[o++]!;
  const take = (max: number) => {
    if (o >= data.byteLength) return new Uint8Array(0);
    const len = Math.min(data[o++]! & max, data.byteLength - o);
    const out = data.subarray(o, o + len);
    o += len;
    return out;
  };
  const patterns: Uint8Array[] = [];
  for (let i = 0; i < (flags & 3); i++) patterns.push(take(15));
  const lo = flags & 8 ? take(15) : undefined;
  const hi = flags & 16 ? take(15) : undefined;
  if (flags & 32) {
    const raw = data.subarray(o);
    checkBlockScan(blockBytes(raw, new DataView(raw.buffer, raw.byteOffset, raw.byteLength), 0, raw.byteLength, STUB_LARGE), lo, hi, patterns);
    return;
  }
  const entries: SstEntry[] = [];
  let seq = 1;
  while (o < data.byteLength && entries.length < 32) {
    const kind = data[o++]! % 3;
    const key = take(15);
    if (kind === 1) {
      entries.push({ kind: "del", key, seq: asSeq(seq++) });
    } else if (kind === 2) {
      entries.push({ kind: "putLarge", key, at: seq, seq: asSeq(seq++) });
    } else {
      entries.push({ kind: "put", key, value: take(63), seq: asSeq(seq++) });
    }
  }
  // Left as they came, the entries make a corrupt block that is out of order.
  if (!(flags & 64)) entries.sort((a, b) => compareBytes(a.key, b.key));
  const unique: SstEntry[] = [];
  for (const e of entries) if (unique.length === 0 || compareBytes(unique[unique.length - 1]!.key, e.key) !== 0) unique.push(e);
  if (unique.length === 0) return;
  const run = encodeSstRef(unique, 128);
  const view = new DataView(run.buffer, run.byteOffset, run.byteLength);
  const { blockStart } = sstBlockIndex(run);
  for (let i = 0; i + 1 < blockStart.length; i++) {
    const start = blockStart[i]!;
    checkBlockScan(blockBytes(run, view, start, blockStart[i + 1]! - start, STUB_LARGE), lo, hi, patterns);
  }
}
