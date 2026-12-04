/**
 * Decoder targets for the corruption suite (docs/research/corruption-hardening-test-suite.md,
 * technique 7). The fast-check properties (`fuzz/*.test.ts`) and the
 * Jazzer.js targets (`fuzz/jazzer/`) call these on arbitrary bytes. Each
 * one runs a decoder the way the engine runs it and throws `RuleBroken` when
 * the outcome breaks the rules of the note's "Decisions":
 *
 * - Everywhere: no hang, no endless cursor, no allocation sized by a length
 *   field, and no error but the documented one. A `RangeError` from a
 *   `DataView` is an out-of-bounds read the runtime caught, so it breaks the
 *   rule too.
 * - Where the engine checks a CRC (`decodeSst`, which the SharedWorker runs
 *   before compacting; `decodeGeneration`): changed bytes must throw
 *   `CorruptDatabaseError`, never decode.
 * - Where it does not (a tab's `SstReader`, block scans, WAL rows): any
 *   answer is allowed, within the rules above. A tab reads a run file with
 *   what its manifest entry records, which the manifest's CRC covers.
 */
import { compareBytes } from "../src/bytes.js";
import { CommitError, CorruptDatabaseError } from "../src/errors.js";
import { decodeOps } from "../src/idb/wal.js";
import { crc32 } from "../src/store/crc32.js";
import { Miss, valueOf, type LayerCursor, type LayerEntry, type Maybe } from "../src/store/cursor.js";
import { decodeGeneration, type GenerationMeta } from "../src/store/generation.js";
import { asSeq } from "../src/seq.js";
import { bloomHash } from "../src/store/bloom.js";
import { DEFAULT_CACHE_BYTES, PageCache } from "../src/store/page-cache.js";
import { SstReader } from "../src/store/sst-reader.js";
import { decodeIndex, SST_FOOTER_BYTES, type RunEnd, type SstEntry } from "../src/store/sst.js";
import { blockLength, decodeSst } from "../tests/oracle/sst-ref.js";
import { bytesFile, loadsDone, ownedEntry } from "../tests/runs.js";

export class RuleBroken extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuleBroken";
  }
}

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};

/** Wall time one target call may take. A healthy call takes well under 50 ms. */
const TIME_LIMIT_MS = Number(env.KV_FUZZ_TIME_LIMIT_MS ?? 2000);
/** Bytes one target call may allocate in ArrayBuffers or wasm memory. */
const ALLOC_LIMIT = 64 << 20;

const u32 = (b: Uint8Array, o: number): number | undefined =>
  o >= 0 && o + 4 <= b.byteLength ? new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(o, true) : undefined;

/** Rewrite an SST footer's CRC so a decoder reaches the structure behind it. */
export function fixSstCrc(buf: Uint8Array): void {
  if (buf.byteLength < SST_FOOTER_BYTES) return;
  const at = buf.byteLength - 12;
  new DataView(buf.buffer, buf.byteOffset, buf.byteLength).setUint32(at, crc32(buf.subarray(0, at)), true);
}

/**
 * How much of a mutated run to repair so a decoder gets past its first
 * checks: nothing, the CRC, or the version, magic and CRC.
 */
export type Repair = "none" | "crc" | "trailer";

export function repairSst(buf: Uint8Array, how: Repair): void {
  if (how === "trailer" && buf.byteLength >= SST_FOOTER_BYTES) {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    view.setUint32(buf.byteLength - 8, 3, true);
    view.setUint32(buf.byteLength - 4, 0x4f4c5354, true);
  }
  if (how !== "none") fixSstCrc(buf);
}

/**
 * Rewrite a manifest's CRC. It ends the head, whose size the u32 at byte 24
 * records; the runs' block indexes follow it. A size past the bytes rewrites
 * the last four.
 */
export function fixManifestCrc(buf: Uint8Array): void {
  if (buf.byteLength < 4) return;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const head = buf.byteLength >= 28 ? view.getUint32(24, true) : 0;
  const at = (head >= 4 && head <= buf.byteLength ? head : buf.byteLength) - 4;
  view.setUint32(at, crc32(buf.subarray(0, at)), true);
}

/** Rewrite the CRC a run's index ends with, so a decoder reaches the structure behind it. */
export function fixIndexCrc(index: Uint8Array): void {
  if (index.byteLength < 4) return;
  const at = index.byteLength - 4;
  new DataView(index.buffer, index.byteOffset, index.byteLength).setUint32(at, crc32(index.subarray(0, at)), true);
}

/**
 * The bytes of each block of a run's data, found front to back as a reader
 * with no index finds them, without trusting them: the walk ends where the
 * footer says the data does, or at the first block that does not parse.
 */
export function blocksOf(buf: Uint8Array): Uint8Array[] {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const end = Math.min(u32(buf, buf.byteLength - SST_FOOTER_BYTES + 4) ?? 0, buf.byteLength);
  const out: Uint8Array[] = [];
  try {
    for (let o = 0; o < end && out.length < 4096; o += out[out.length - 1]!.byteLength) {
      out.push(buf.subarray(o, o + blockLength(buf, view, o, end)));
    }
  } catch (err) {
    if (!(err instanceof CorruptDatabaseError)) throw err;
  }
  return out;
}

/** How often each target ran, for `KV_FUZZ_REPORT=1`. */
export const tally = new Map<string, number>();
const count = (what: string) => tally.set(what, (tally.get(what) ?? 0) + 1);

/** Wasm memory in bytes, when a test registers the module's memory. */
let wasmBytes: () => number = () => 0;
export function watchWasmMemory(read: () => number): void {
  wasmBytes = read;
}

function arrayBufferBytes(): number {
  const p = (globalThis as { process?: { memoryUsage?: () => { arrayBuffers: number } } }).process;
  return p?.memoryUsage?.().arrayBuffers ?? 0;
}

/**
 * Run `fn` and check the bounds every target shares: wall time, and bytes
 * allocated in ArrayBuffers and wasm memory. GC during the call can only
 * hide bytes, so a report is never false.
 */
export async function bounded<T>(what: string, fn: () => Promise<T> | T): Promise<T> {
  count(what);
  const t0 = performance.now();
  const ab0 = arrayBufferBytes();
  const wasm0 = wasmBytes();
  const out = await fn();
  const ms = performance.now() - t0;
  if (ms > TIME_LIMIT_MS) throw new RuleBroken(`${what} took ${ms.toFixed(0)} ms`);
  const grew = Math.max(arrayBufferBytes() - ab0, wasmBytes() - wasm0);
  if (grew > ALLOC_LIMIT) throw new RuleBroken(`${what} allocated ${grew} bytes`);
  return out;
}

const describe = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : `a thrown ${typeof err} (${String(err)})`);

/** `err` must be the documented error, else the rule is broken. */
function expectCorrupt(what: string, err: unknown): void {
  if (err instanceof RuleBroken) throw err;
  if (err instanceof CorruptDatabaseError) return;
  throw new RuleBroken(`${what} threw ${describe(err)}, not CorruptDatabaseError`);
}

/** Re-run a sync read until it stops missing, at most `tries` times. */
async function settleBounded<T>(what: string, attempt: () => Maybe<T>, tries = 64): Promise<T> {
  for (let i = 0; i < tries; i++) {
    const r = attempt();
    if (!(r instanceof Miss)) return r;
    await r.ready;
  }
  throw new RuleBroken(`${what} kept missing`);
}

/** Every entry of `cursor`, failing when it yields more than `max`. */
async function drainBounded(what: string, cursor: LayerCursor, max: number): Promise<LayerEntry[]> {
  const out: LayerEntry[] = [];
  let misses = 0;
  for (;;) {
    const e = cursor.peek();
    if (e instanceof Miss) {
      if (++misses > 4096) throw new RuleBroken(`${what} kept missing`);
      await e.ready;
      continue;
    }
    if (!e) return out;
    out.push(e.kind === "put" ? { key: e.key, kind: e.kind, value: valueOf(e), seq: e.seq } : { key: e.key, kind: e.kind, seq: e.seq });
    if (out.length > max) throw new RuleBroken(`${what} yielded more than ${max} entries`);
    cursor.next();
  }
}

export type ReadProbe = {
  /** Keys to get. */
  readonly keys: readonly Uint8Array[];
  /** What the manifest records for the run: the size, key range and block index its writer reported. */
  readonly run: RunEnd;
  /** One pattern for `scanContains`. */
  readonly pattern: Uint8Array;
};

export type ReadResult = {
  /** Each probe key's get on the fresh reader, which starts the Bloom filter's load and does not wait for it. */
  readonly first: (SstEntry | undefined | "error")[];
  /** The same gets once that load has ended. */
  readonly gets: (SstEntry | undefined | "error")[];
  readonly scan: LayerEntry[] | "error";
  readonly seek: LayerEntry[] | "error";
  readonly contains: LayerEntry[] | "error";
  readonly reverse: LayerEntry[] | "error";
  readonly reverseSeek: LayerEntry[] | "error";
  readonly reverseContains: LayerEntry[] | "error";
};

/**
 * A tab's read of one run file, as `SstReader` does it: get each probe key
 * twice, the second time once the Bloom filter's load has ended, scan it
 * all, scan from the middle key, and a filtered scan, then the three scans
 * again from the largest key down. No CRC is
 * checked, so any answer is allowed; each read may throw only
 * `CorruptDatabaseError`, and must end in bounded time and memory.
 */
export async function checkRunRead(buf: Uint8Array, probe: ReadProbe): Promise<ReadResult> {
  return bounded("a tab read of a run", async () => {
    const cache = new PageCache(DEFAULT_CACHE_BYTES);
    const reader = new SstReader(bytesFile(buf), cache, { ...probe.run, marksThrough: asSeq(Number.POSITIVE_INFINITY) });
    const max = buf.byteLength;
    const one = async <T>(what: string, run: () => Promise<T>): Promise<T | "error"> => {
      try {
        return await run();
      } catch (err) {
        expectCorrupt(what, err);
        return "error";
      }
    };
    const get = (key: Uint8Array) => one("SstReader.get", () => settleBounded("SstReader.get", () => ownedEntry(reader.get(key, bloomHash(key)), key)));
    const first: ReadResult["gets"] = [];
    for (const key of probe.keys) first.push(await get(key));
    await loadsDone(cache);
    const gets: ReadResult["gets"] = [];
    for (const key of probe.keys) gets.push(await get(key));
    const scan = await one("SstReader.cursor", () => drainBounded("SstReader.cursor", reader.cursor(), max));
    const mid = probe.keys[probe.keys.length >> 1];
    const seek = await one("SstReader.cursor (seek)", () =>
      drainBounded("SstReader.cursor (seek)", reader.cursor(mid ? { start: mid } : undefined), max),
    );
    const contains = await one("SstReader.scanContains", () =>
      drainBounded("SstReader.scanContains", reader.scanContains([probe.pattern]), max),
    );
    const reverse = await one("SstReader.cursor (reverse)", () =>
      drainBounded("SstReader.cursor (reverse)", reader.cursor(undefined, true), max),
    );
    const reverseSeek = await one("SstReader.cursor (reverse seek)", () =>
      drainBounded("SstReader.cursor (reverse seek)", reader.cursor(mid ? { endExclusive: mid } : undefined, true), max),
    );
    const reverseContains = await one("SstReader.scanContains (reverse)", () =>
      drainBounded("SstReader.scanContains (reverse)", reader.scanContains([probe.pattern], undefined, true), max),
    );
    reader.close();
    return { first, gets, scan, seek, contains, reverse, reverseSeek, reverseContains };
  });
}

/** What a reader of an intact run must return for `probe`. */
export function expectedRead(entries: readonly SstEntry[], probe: ReadProbe): ReadResult {
  const sorted = [...entries].sort((a, b) => compareBytes(a.key, b.key));
  const layer = (e: SstEntry): LayerEntry =>
    e.kind === "put" ? { key: e.key, kind: "put", value: e.value, seq: e.seq } : { key: e.key, kind: "del", seq: e.seq };
  const mid = probe.keys[probe.keys.length >> 1];
  const holds = (v: Uint8Array) => {
    const p = probe.pattern;
    if (p.byteLength === 0) return true;
    outer: for (let i = 0; i + p.byteLength <= v.byteLength; i++) {
      for (let j = 0; j < p.byteLength; j++) if (v[i + j] !== p[j]) continue outer;
      return true;
    }
    return false;
  };
  // A run's scan cannot judge a large put, whose bytes are stored apart: it is a candidate whatever the pattern.
  const contains = sorted.filter((e) => e.kind === "put" && (e.large || holds(e.value))).map(layer);
  const gets = probe.keys.map((k) => sorted.find((e) => compareBytes(e.key, k) === 0));
  return {
    first: gets,
    gets,
    scan: sorted.map(layer),
    seek: sorted.filter((e) => !mid || compareBytes(e.key, mid) >= 0).map(layer),
    contains,
    reverse: sorted.map(layer).reverse(),
    reverseSeek: sorted.filter((e) => !mid || compareBytes(e.key, mid) < 0).map(layer).reverse(),
    reverseContains: [...contains].reverse(),
  };
}

/**
 * The SharedWorker's full decode of a run (TypeScript). It checks
 * the CRC, so when `changed` (the bytes differ from what the encoder wrote
 * and the CRC was not rewritten to match) it must throw.
 */
export async function checkDecodeSst(buf: Uint8Array, changed: boolean): Promise<SstEntry[] | undefined> {
  return bounded("decodeSst", () => {
    try {
      const entries = decodeSst(buf);
      if (changed) throw new RuleBroken("decodeSst accepted a run whose bytes changed under its CRC");
      return entries;
    } catch (err) {
      expectCorrupt("decodeSst", err);
      return undefined;
    }
  });
}

/** Whether the manifest head's CRC matches: past it the decoder trusts the bytes, so a `RangeError` or `TypeError` is allowed. */
function headCrcMatches(buf: Uint8Array): boolean {
  if (buf.byteLength < 40) return false;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const crcOff = view.getUint32(24, true) - 4;
  return crcOff >= 36 && crcOff + 4 <= buf.byteLength && crc32(buf.subarray(0, crcOff)) === view.getUint32(crcOff, true);
}

/**
 * `decodeGeneration`: CRC-checked, so the same rules as `checkDecodeSst`,
 * except that bytes under a matching head CRC may throw any error. A tab
 * decodes a run's index when it first reads the run, so each is decoded
 * here too, and a manifest with one that does not decode is refused.
 */
export async function checkManifest(buf: Uint8Array, changed: boolean): Promise<GenerationMeta | undefined> {
  return bounded("decodeGeneration", () => {
    try {
      const meta = decodeGeneration(buf);
      for (const run of meta.runs) decodeIndex(run.index, run.bytes);
      if (changed) throw new RuleBroken("decodeGeneration accepted a manifest whose bytes changed under its CRC");
      return meta;
    } catch (err) {
      if (!((err instanceof RangeError || err instanceof TypeError) && headCrcMatches(buf))) expectCorrupt("decodeGeneration", err);
      return undefined;
    }
  });
}

/** A seq past every safe `through`, at which a range delete decodes to the `through` it stored. */
const SEQ_PAST_EVERY_THROUGH = 2 ** 53;

/**
 * The ops of the row `raw` at `seq`, or undefined when the row is corrupt:
 * an op no encoder writes (`CommitError("corrupt wal op ...")`), a `RangeError`
 * from the row's `DataView` where it ends in a length, or a `TypeError` where
 * it is not bytes.
 */
function rowOps(raw: unknown, seq: number): ReturnType<typeof decodeOps> | undefined {
  try {
    return decodeOps(raw, seq);
  } catch (err) {
    if (err instanceof RangeError || err instanceof TypeError) return undefined;
    if (err instanceof CommitError && /corrupt wal op/.test(err.message)) return undefined;
    throw new RuleBroken(`decodeOps threw ${describe(err)}, not CommitError("corrupt wal op ..."), a RangeError or a TypeError`);
  }
}

function rowBytes(ops: ReturnType<typeof decodeOps>): Uint8Array {
  return encodeWalRow(
    ops.map((op): RowOp => {
      switch (op.type) {
        case "put":
          return { put: op.key, value: op.value };
        case "del":
          return { del: op.key };
        case "putLarge":
          return { putLarge: op.key };
        case "deleteRange":
          return { deleteRange: op.start, ...(op.endExclusive ? { end: op.endExclusive } : {}), through: op.through };
      }
    }),
  );
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.byteLength === b.byteLength && a.every((x, i) => x === b[i]);

/** The type byte and the u64 seq of a row's header. */
const ROW_HEADER_BYTES = 9;

/**
 * A WAL row (`decodeOps`). Rows have no checksum, and the decoder trusts
 * the lengths a writer wrote: a changed row may decode to other ops, or to
 * the same ops cut short. It throws only what `rowOps` lists. At any seq, a
 * range delete's `through` decodes below that seq. A header changes one
 * thing: at the seq it names the row has the ops that follow the header,
 * and at any other seq it has none. A row is corrupt at every seq or at none.
 * An `intact` row, one a writer wrote and nothing changed, decodes to ops that
 * encode back to the same bytes, so the decoder never invents or drops a byte.
 */
export async function checkWalRow(raw: unknown, intact = false): Promise<void> {
  await bounded("decodeOps", () => {
    const row = raw instanceof ArrayBuffer ? new Uint8Array(raw) : undefined;
    if (!row || row[0] !== 4 || row.byteLength < ROW_HEADER_BYTES) return checkOps(raw, intact);
    const validAt = new DataView(row.buffer).getBigUint64(1, true);
    const rest = row.slice(ROW_HEADER_BYTES);
    // A second header: corrupt at every seq. A seq past 2^53 - 1 names no seq a row has, so the row has no ops.
    const refused = rest[0] === 4;
    const past = validAt > BigInt(Number.MAX_SAFE_INTEGER);
    const seq = refused || past ? 5 : Number(validAt);
    const there = rowOps(raw, seq);
    const elsewhere = rowOps(raw, seq + 1);
    const alone = refused ? undefined : rowOps(rest.buffer, seq);
    if (!there !== !elsewhere || !there !== !alone) throw new RuleBroken("a header changed whether the row is corrupt");
    if (!there || !elsewhere || !alone) return;
    if (past) {
      if (there.length > 0 || elsewhere.length > 0) throw new RuleBroken("a header past every seq gave a row ops");
      return checkOps(rest.buffer, intact);
    }
    if (elsewhere.length > 0) throw new RuleBroken("a row has ops at a seq its header does not name");
    if (!sameBytes(rowBytes(there), rowBytes(alone))) throw new RuleBroken("a header changed the ops of its row");
    checkOps(rest.buffer, intact);
  });
}

function checkOps(raw: unknown, intact: boolean): void {
  const ops = rowOps(raw, SEQ_PAST_EVERY_THROUGH);
  if (!ops) return;
  if (intact && !sameBytes(rowBytes(ops), new Uint8Array(raw as ArrayBuffer))) {
    throw new RuleBroken("decodeOps returned ops that do not encode back to the row");
  }
  let large = 0;
  for (const op of decodeOps(raw, 5)) {
    if (op.type === "putLarge" && op.at !== large++) throw new RuleBroken("a large put is not counted by its place among the row's large puts");
    if (op.type === "deleteRange" && op.through > 4) throw new RuleBroken("a range delete reaches its own record");
  }
}

export type RowOp =
  | { readonly put: Uint8Array; readonly value: Uint8Array }
  | { readonly del: Uint8Array }
  /** A large put: its key alone. */
  | { readonly putLarge: Uint8Array }
  | { readonly deleteRange: Uint8Array; readonly end?: Uint8Array; readonly through: number };

/** A WAL row in the format of design.md, "WAL records", written by the harness. With `validAt`, it starts with the header. */
export function encodeWalRow(ops: readonly RowOp[], validAt?: number): Uint8Array {
  let size = validAt === undefined ? 0 : ROW_HEADER_BYTES;
  for (const op of ops) {
    if ("deleteRange" in op) size += 1 + 4 + op.deleteRange.byteLength + 1 + (op.end ? 4 + op.end.byteLength : 0) + 8;
    else size += "put" in op ? 9 + op.put.byteLength + op.value.byteLength : 5 + ("del" in op ? op.del : op.putLarge).byteLength;
  }
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  let o = 0;
  const bytes = (b: Uint8Array) => {
    view.setUint32(o, b.byteLength, true);
    out.set(b, o + 4);
    o += 4 + b.byteLength;
  };
  if (validAt !== undefined) {
    out[o++] = 4;
    view.setBigUint64(o, BigInt(validAt), true);
    o += 8;
  }
  for (const op of ops) {
    if ("deleteRange" in op) {
      out[o++] = 3;
      bytes(op.deleteRange);
      out[o++] = op.end ? 1 : 0;
      if (op.end) bytes(op.end);
      view.setBigUint64(o, BigInt(op.through), true);
      o += 8;
      continue;
    }
    out[o++] = "put" in op ? 0 : "del" in op ? 1 : 2;
    bytes("put" in op ? op.put : "del" in op ? op.del : op.putLarge);
    if ("put" in op) bytes(op.value);
  }
  return out;
}
