import { viewOf } from "../bytes.js";
import type { FolderFs } from "../opfs/async-fs.js";
import { throwCorrupt, CorruptDatabaseError } from "../errors.js";
import { asGeneration, GENERATION_NONE, SEQ_ZERO, type Generation, type Seq } from "../seq.js";
import { crc32 } from "./crc32.js";
import { seqIn } from "./cursor.js";
import { decodeMarks, encodeMarks, NO_MARKS, type Marks } from "./marks.js";
import { REF_BYTES, type RunEnd } from "./sst.js";

const utf8Enc = /* @__PURE__ */ new TextEncoder();
const utf8Dec = /* @__PURE__ */ new TextDecoder("utf-8", { ignoreBOM: true });

/** Magic ASCII "OLGN". */
const GEN_MAGIC = 0x4f4c474e;
/** Version 8: a head that names the runs, then each run's block index, with the puts of each block, and references. */
const GEN_VERSION = 8;

/**
 * A run of the generation: what the encoder reported when it wrote the file
 * (`RunEnd`), and where the file is.
 */
export type RunMeta = RunEnd & {
  /** Relative to the db root: `l<n>/<name>.sst`. */
  readonly path: string;
  /** The `n` of the path's `l<n>/` directory. Every run path is under one. */
  readonly level: number;
  /**
   * Every range delete whose record is at or below this seq was applied
   * when the run was written: it holds no version one of them covers. It
   * holds no version past this seq either.
   */
  readonly marksThrough: Seq;
};

export type GenerationMeta = {
  readonly generation: Generation;
  /** L0 newest first, then each level's runs in key order. */
  readonly runs: readonly RunMeta[];
  /**
   * The runs hold every seq of the log up to this one and none past it: the
   * manifest is the fold of one log prefix (design.md, "Recovery").
   */
  readonly through: Seq;
  /**
   * The range deletes of seqs `1..through`, joined, less the marks no run
   * listed can still hold a covered version for (`retireMarks`).
   */
  readonly marks: Marks;
};

/** The empty database: no runs, no seqs, no marks. */
export const EMPTY_MANIFEST: GenerationMeta = { generation: GENERATION_NONE, runs: [], through: SEQ_ZERO, marks: NO_MARKS };

/** The manifest file of `generation`, relative to the db root. */
export function manifestPath(generation: Generation): string {
  return `m/${String(generation).padStart(16, "0")}.mft`;
}

/** Where a manifest's head says how many bytes it is. */
const HEAD_BYTES_AT = 24;

/** The manifest file of `meta`: its head, then each run's block index and its references, in run order. */
export function encodeGeneration(meta: GenerationMeta): Uint8Array {
  const paths = meta.runs.map((r) => utf8Enc.encode(r.path));
  const marks = encodeMarks(meta.marks);
  let head = 36 + marks.length;
  let indexes = 0;
  meta.runs.forEach((r, i) => {
    head += 23 + paths[i]!.length;
    if (r.range) head += 8 + r.range.smallest.length + r.range.largest.length;
    indexes += r.index.length + r.refs.length;
  });
  const out = new Uint8Array(head + indexes);
  const view = new DataView(out.buffer);
  let at = head;
  let o = 0;
  const u32 = (v: number) => {
    view.setUint32(o, v, true);
    o += 4;
  };
  const u64 = (v: number) => {
    view.setBigUint64(o, BigInt(v), true);
    o += 8;
  };
  const put = (b: Uint8Array) => {
    out.set(b, o);
    o += b.length;
  };
  u32(GEN_MAGIC);
  u32(GEN_VERSION);
  u64(meta.generation);
  u64(meta.through);
  u32(head);
  put(marks);
  u32(paths.length);
  meta.runs.forEach((r, i) => {
    const p = paths[i]!;
    view.setUint16(o, p.length, true);
    o += 2;
    put(p);
    u32(r.bytes);
    out[o++] = r.range ? 1 : 0;
    for (const key of r.range ? [r.range.smallest, r.range.largest] : []) {
      u32(key.length);
      put(key);
    }
    u64(r.marksThrough);
    u32(r.index.length);
    u32(r.refs.length / REF_BYTES);
    out.set(r.index, at);
    at += r.index.length;
    out.set(r.refs, at);
    at += r.refs.length;
  });
  view.setUint32(o, crc32(out.subarray(0, o)), true);
  return out;
}

/**
 * The head of a manifest file, copied: the bytes IndexedDB keeps. It names
 * the runs and leaves out their block indexes, so its size follows the count
 * of runs, not of blocks.
 */
export function manifestHead(file: Uint8Array): Uint8Array {
  return file.slice(0, viewOf(file).getUint32(HEAD_BYTES_AT, true));
}

/** A run as the manifest head names it: all of `RunMeta` but the block index and the references. */
type RunHead = Omit<RunMeta, "index" | "refs">;

/**
 * Decode a manifest file, or with `whole` false its head alone: its fields,
 * and `run` of each run's head and where the file holds its index, which
 * ends at `indexEnd`, and after it its references, which end at `refsEnd`.
 */
function decode<R>(
  buf: Uint8Array,
  run: (head: RunHead, indexAt: number, indexEnd: number, refsEnd: number) => R,
  whole: boolean,
): Omit<GenerationMeta, "runs"> & { runs: R[] } {
  if (buf.length < 40) throwCorrupt("generation too short");
  const view = viewOf(buf);
  if (view.getUint32(0, true) !== GEN_MAGIC) throwCorrupt("bad generation magic");
  if (view.getUint32(4, true) !== GEN_VERSION) throwCorrupt("bad generation version");
  const generation = asGeneration(seqIn(buf, 8));
  const through = seqIn(buf, 16);
  let indexAt = view.getUint32(HEAD_BYTES_AT, true);
  if (indexAt < 40 || indexAt > buf.length) throwCorrupt("generation truncated");
  const crcOff = indexAt - 4;
  if (crc32(buf.subarray(0, crcOff)) !== view.getUint32(crcOff, true)) throwCorrupt("generation crc mismatch");
  const { marks, end } = decodeMarks(buf, HEAD_BYTES_AT + 4);
  let o = end;
  const runs: R[] = [];
  // Past the CRC only bytes our encoder wrote reach here, so the reads trust them.
  const take = (n: number): number => (o += n) - n;
  const u32 = (): number => view.getUint32(take(4), true);
  /** A `u32` length and that many bytes, copied. */
  const span = (): Uint8Array => {
    const len = u32();
    const at = take(len);
    return buf.slice(at, at + len);
  };
  for (let i = u32(); i > 0; i--) {
    const len = view.getUint16(take(2), true);
    const at = take(len);
    const path = utf8Dec.decode(buf.subarray(at, at + len));
    const level = /^l(\d+)\//.exec(path)![1]!;
    const bytes = u32();
    const range = buf[take(1)] === 1 ? { smallest: span(), largest: span() } : undefined;
    const marksThrough = seqIn(buf, take(8));
    const head = { path, level: Number(level), bytes, marksThrough };
    runs.push(run(range ? { ...head, range } : head, indexAt, (indexAt += u32()), (indexAt += REF_BYTES * u32())));
  }
  // The file's length is outside the CRC: a whole file ends where its last run's references do.
  if (whole && indexAt !== buf.length) throwCorrupt("generation trailing");
  return { generation, runs, through, marks };
}

/** The manifest a whole manifest file holds. A run's index is not read here: `decodeIndex` checks it. */
export function decodeGeneration(buf: Uint8Array): GenerationMeta {
  // A copy: a reader keeps its run's index, and a view would keep this whole file with it.
  return decode(buf, (run, at, to, end): RunMeta => ({ ...run, index: buf.slice(at, to), refs: buf.slice(to, end) }), true);
}

/** What a manifest head names: its generation, and its run files. */
type ManifestHead = {
  readonly generation: Generation;
  readonly runs: readonly NamedRun[];
};

/** What a tab opens a run by. */
type NamedRun = Pick<RunMeta, "path" | "bytes">;

/** The head of a manifest file, which may end with its head (`manifestHead`). */
export function decodeManifestHead(buf: Uint8Array): ManifestHead {
  return decode(buf, ({ path, bytes }) => ({ path, bytes }), false);
}

/**
 * The run files of `generation` from IndexedDB's copy of its manifest head.
 * Undefined when the copy is another generation's or does not decode: the
 * manifest file decides then.
 */
export function runsOfCopy(copy: Uint8Array | undefined, generation: Generation): readonly NamedRun[] | undefined {
  if (!(copy instanceof Uint8Array)) return undefined;
  try {
    const head = decodeManifestHead(copy);
    return head.generation === generation ? head.runs : undefined;
  } catch (err) {
    if (err instanceof CorruptDatabaseError) return undefined;
    throw err;
  }
}

/** The numbers of the manifest files in `m/`, newest first. */
export async function manifestNumbers(fs: FolderFs): Promise<Generation[]> {
  const gens: Generation[] = [];
  for (const name of await fs.list("m")) {
    const n = Number(name.replace(/\.mft$/, ""));
    if (Number.isSafeInteger(n)) gens.push(asGeneration(n));
  }
  return gens.sort((a, b) => b - a);
}

/**
 * Manifest `generation`; "missing" when the file is gone or empty (created
 * and never closed), which a power loss can leave; "corrupt" when it is
 * there and does not decode, which a power loss cannot (OPFS publishes a
 * file whole).
 */
export async function readManifest(
  fs: FolderFs,
  generation: Generation,
): Promise<GenerationMeta | "missing" | "corrupt"> {
  try {
    return (await loadGeneration(fs, generation)) ?? "missing";
  } catch (err) {
    if (err instanceof CorruptDatabaseError) return "corrupt";
    throw err;
  }
}

/** The manifest of `generation`, or undefined when a newer publish removed it. One that does not decode throws. */
export async function loadGeneration(
  fs: FolderFs,
  generation: Generation,
): Promise<GenerationMeta | undefined> {
  if (generation === GENERATION_NONE) return EMPTY_MANIFEST;
  const buf = await fs.read(manifestPath(generation), 0, Infinity);
  return buf?.length ? decodeGeneration(buf) : undefined;
}

/** `loadGeneration` of a recorded generation, which nothing may remove: a manifest that is gone throws. */
export async function loadRecorded(fs: FolderFs, recorded: Generation): Promise<GenerationMeta> {
  return (await loadGeneration(fs, recorded)) ?? throwCorrupt(`manifest ${recorded} is gone`);
}

/** The key `[seq, at]` of every large value the runs refer to (`RunEnd.refs`). */
export function refsOf(runs: readonly Pick<RunMeta, "refs">[]): [seq: number, at: number][] {
  const out: [number, number][] = [];
  for (const { refs } of runs) {
    const view = viewOf(refs);
    for (let o = 0; o < refs.length; o += REF_BYTES) out.push([seqIn(refs, o), view.getUint32(o + 8, true)]);
  }
  return out;
}

/**
 * True when every run `meta` lists is on disk and not empty. A manifest
 * other than the recorded one is intact only when the large values it lists
 * are stored too, which the host checks (`reconcile`).
 */
export async function isIntact(fs: FolderFs, meta: GenerationMeta): Promise<boolean> {
  for (const run of meta.runs) {
    const head = await fs.read(run.path, 0, 1);
    if (!head?.length) return false;
  }
  return true;
}
