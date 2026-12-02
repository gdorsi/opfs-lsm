import { beforeAll, describe, expect, it } from "vitest";
import { CorruptDatabaseError } from "../src/errors.js";
import { asSeq } from "../src/seq.js";
import { encodeRun, preloadEngine, packPatterns, scanBlockContainsIn, unpackHits, type MergeSpec } from "../src/store/engine.js";
import type { SstEntry } from "../src/store/sst.js";
import { loadWasm, type FlatEngine } from "../fuzz/wasm.js";
import { blocksOf } from "../fuzz/targets.js";
import { openMergeTs } from "./oracle/merge-ts.js";
import { decodeSst, encodeRunRef, entryRefs } from "./oracle/sst-ref.js";
import { mergeRuns } from "./runs.js";

const utf = (s: string) => new TextEncoder().encode(s);
const put = (key: string, value: string, seq: number): SstEntry => ({ kind: "put", key: utf(key), value: utf(value), seq: asSeq(seq) });
const large = (key: string, at: number, seq: number): SstEntry => ({ kind: "put", key: utf(key), value: Uint8Array.of(at, 0, 0, 0), seq: asSeq(seq), large: true });
const del = (key: string, seq: number): SstEntry => ({ kind: "del", key: utf(key), seq: asSeq(seq) });
/** The references as `[seq, at]` pairs. */
const pairs = (refs: Uint8Array): [number, number][] => {
  const view = new DataView(refs.buffer, refs.byteOffset, refs.byteLength);
  return Array.from({ length: refs.byteLength / 12 }, (_, i) => [Number(view.getBigUint64(12 * i, true)), view.getUint32(12 * i + 8, true)]);
};

let wasm: FlatEngine;
beforeAll(async () => {
  await preloadEngine();
  wasm = await loadWasm();
});

describe("a large put in a run", () => {
  it("is written by a flush with its tag, and listed in the run's references in key order", async () => {
    const entries = [put("a", "small", 1), large("c", 2, 7), large("b", 0, 2 ** 40), del("d", 4)];
    const run = await encodeRun(entries);
    expect(run.body).toEqual(encodeRunRef(entries).body);
    expect(decodeSst(run.body).filter((e) => e.kind === "put" && e.large).map((e) => new TextDecoder().decode(e.key))).toEqual(["b", "c"]);
    expect(pairs(run.end.refs)).toEqual([[2 ** 40, 0], [7, 2]]);
    expect(run.end.refs).toEqual(entryRefs(decodeSst(run.body)));
  });

  it("is not listed when a later write of its key in the same flush replaced it", async () => {
    const run = await encodeRun([large("k", 0, 3), put("k", "small", 4), put("j", "small", 5), large("j", 1, 6)]);
    expect(pairs(run.end.refs)).toEqual([[6, 1]]);
    expect(run.end.refs).toEqual(entryRefs(decodeSst(run.body)));
  });

  it("lists nothing for a run with no large put", async () => {
    expect((await encodeRun([put("a", "1", 1), del("b", 2)])).end.refs).toEqual(new Uint8Array(0));
    expect((await encodeRun([])).end.refs).toEqual(new Uint8Array(0));
  });

  it("is refused by the encoder when its value is not a u32", async () => {
    const bad: SstEntry = { kind: "put", key: utf("k"), value: Uint8Array.of(1, 2, 3), seq: asSeq(1), large: true };
    await expect(encodeRun([bad])).rejects.toThrow(CorruptDatabaseError);
  });

  it("is a hit of a block scan whatever the patterns, marked as large", async () => {
    const run = await encodeRun([put("a", "has needle", 1), put("b", "has none", 2), large("c", 5, 3)]);
    const block = blocksOf(run.body)[0]!;
    const hits = [...unpackHits(scanBlockContainsIn(wasm, block, packPatterns([utf("needle")])))];
    expect(hits.map((h) => new TextDecoder().decode(h.key))).toEqual(["a", "c"]);
    const raw = scanBlockContainsIn(wasm, block, packPatterns([utf("needle")]));
    const lengths: number[] = [];
    for (let o = 0; o < raw.byteLength; ) {
      const view = new DataView(raw.buffer, raw.byteOffset + o);
      lengths.push(view.getUint32(4, true));
      o += 16 + view.getUint32(0, true) + (view.getUint32(4, true) & 0x7fffffff);
    }
    expect(lengths).toEqual([10, 0x80000004]);
  });
});

describe.each([
  ["wasm", undefined],
  ["TypeScript", openMergeTs],
] as const)("a merge of runs that hold large puts (%s)", (_name, open) => {
  const merge = async (sources: SstEntry[][], options: { dropTombstones?: boolean; marks?: MergeSpec["marks"] } = {}) => {
    const bodies = await Promise.all(sources.map(async (entries) => [(await encodeRun(entries)).body]));
    const { runs } = await mergeRuns(bodies, { ...options, ...(open && { open }) });
    return runs;
  };

  it("keeps a large put that wins, with its tag and its reference", async () => {
    const [out] = await merge([[put("a", "new", 9)], [large("b", 3, 5), put("a", "old", 1)]]);
    expect(decodeSst(out!.body)).toEqual([put("a", "new", 9), large("b", 3, 5)]);
    expect(pairs(out!.end.refs)).toEqual([[5, 3]]);
  });

  it("drops the reference of a large put a newer source shadows, by a put or by a delete", async () => {
    const [out] = await merge([[put("a", "small", 9), del("b", 8), large("c", 0, 7)], [large("a", 1, 2), large("b", 2, 3), large("c", 4, 4)]]);
    expect(decodeSst(out!.body)).toEqual([put("a", "small", 9), del("b", 8), large("c", 0, 7)]);
    expect(pairs(out!.end.refs)).toEqual([[7, 0]]);
  });

  it("drops the reference of a large put a mark covers, and keeps one past the mark", async () => {
    const marks = [{ start: utf("a"), endExclusive: utf("c"), through: asSeq(5), at: asSeq(6) }];
    const [out] = await merge([[large("a", 0, 5), large("b", 1, 6)], [large("c", 2, 1)]], { marks });
    expect(decodeSst(out!.body)).toEqual([large("b", 1, 6), large("c", 2, 1)]);
    expect(pairs(out!.end.refs)).toEqual([[6, 1], [1, 2]]);
  });

  it("lists exactly the large puts each output run holds", async () => {
    const entries = Array.from({ length: 400 }, (_, i) => (i % 3 === 0 ? large(`k${String(i).padStart(4, "0")}`, i % 60, i + 1) : put(`k${String(i).padStart(4, "0")}`, "v".repeat(40), i + 1)));
    const bodies = [[(await encodeRun(entries)).body]];
    const { runs } = await mergeRuns(bodies, { targetBytes: 2048, ...(open && { open }) });
    expect(runs.length).toBeGreaterThan(3);
    for (const run of runs) expect(run.end.refs).toEqual(entryRefs(decodeSst(run.body)));
    expect(runs.flatMap((run) => pairs(run.end.refs))).toEqual(entries.filter((e) => e.kind === "put" && e.large).map((e) => [e.seq, e.value![0]]));
  });
});
