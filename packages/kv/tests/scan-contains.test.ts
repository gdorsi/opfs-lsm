import { beforeAll, describe, expect, it } from "vitest";
import { asSeq } from "../src/seq.js";
import { containsAll } from "../src/bytes.js";
import { CorruptDatabaseError } from "../src/errors.js";
import { encodeRun, preloadEngine } from "../src/store/engine.js";
import { RunLevel } from "../src/store/read.js";
import { NO_MARKS } from "../src/store/marks.js";
import type { SstEntry } from "../src/store/sst.js";
import { DEFAULT_CACHE_BYTES, PageCache } from "../src/store/page-cache.js";
import { SstReader } from "../src/store/sst-reader.js";
import type { LayerCursor } from "../src/store/cursor.js";
import { bytesFile, drain, readerOfBytes } from "./runs.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

const entries: SstEntry[] = [
  ...Array.from({ length: 600 }, (_, i) => ({
    kind: "put" as const,
    key: enc.encode(`k/${String(i).padStart(5, "0")}`),
    value: enc.encode(` w${i % 7} c${i % 3}`),
    seq: i + 1,
  })),
  { kind: "del", key: enc.encode("k/00007z"), seq: 999 },
];

const pats = (...s: string[]) => s.map((x) => enc.encode(x));
const keys = async (c: LayerCursor) => (await drain(c)).map((r) => dec.decode(r.key));

async function expected(reader: SstReader, patterns: Uint8Array[], bounds?: { start?: Uint8Array; endExclusive?: Uint8Array }) {
  return (await drain(reader.cursor(bounds)))
    .filter((e) => e.kind === "put" && containsAll(e.value!, patterns))
    .map((e) => dec.decode(e.key));
}

const allBounds = [
  undefined,
  { start: enc.encode("k/00100") },
  { endExclusive: enc.encode("k/00450") },
  { start: enc.encode("k/00123"), endExclusive: enc.encode("k/00321") },
  { start: enc.encode("k/00000"), endExclusive: enc.encode("k/00001") },
  { start: enc.encode("k/00599") },
  { endExclusive: enc.encode("k/00000") },
  { start: enc.encode("k/00300"), endExclusive: enc.encode("k/00300") },
];

beforeAll(async () => {
  await preloadEngine();
});

describe("SstReader.scanContains", () => {
  it("matches what the cursor filter gives, over several blocks and bounds", async () => {
    const reader = readerOfBytes((await encodeRun(entries)).body);
    for (const patterns of [pats(" w3"), pats(" w3", " c0"), pats(" nope"), pats(" w")]) {
      for (const bounds of [undefined, { start: enc.encode("k/00100") }, { endExclusive: enc.encode("k/00450") }, { start: enc.encode("k/00123"), endExclusive: enc.encode("k/00321") }]) {
        expect(await keys(reader.scanContains(patterns, bounds))).toEqual(await expected(reader, patterns, bounds));
      }
    }
    expect(await keys(reader.scanContains(pats(" w0")))).not.toContain("k/00007z");
  });

  it("gives the forward hits backward", async () => {
    const reader = readerOfBytes((await encodeRun(entries)).body);
    for (const patterns of [pats(" w3"), pats(" w3", " c0"), pats(" nope"), pats(" w")]) {
      for (const bounds of allBounds) {
        const forward = await keys(reader.scanContains(patterns, bounds));
        expect(await keys(reader.scanContains(patterns, bounds, true))).toEqual([...forward].reverse());
      }
    }
  });

  it("reports a corrupt block as CorruptDatabaseError", async () => {
    const { body, end } = await encodeRun(entries);
    const head = new DataView(body.buffer, body.byteOffset);
    head.setUint32(0, head.getUint32(0, true) + 1, true);
    // The run's manifest entry is its encoder's: only the file changed.
    const reader = new SstReader(bytesFile(body), new PageCache(DEFAULT_CACHE_BYTES), { ...end, marksThrough: asSeq(Number.POSITIVE_INFINITY) });
    await expect(drain(reader.scanContains(pats(" w3")))).rejects.toThrow(CorruptDatabaseError);
  });

  it("walks every run of a level in key order", async () => {
    const half = entries.length >> 1;
    const lo = readerOfBytes((await encodeRun(entries.slice(0, half))).body);
    const hi = readerOfBytes((await encodeRun(entries.slice(half))).body);
    const level = new RunLevel([lo, hi]);
    const bounds = { start: enc.encode("k/00200"), endExclusive: enc.encode("k/00400") };
    expect(await keys(level.scanContains(pats(" w3"), bounds, false, NO_MARKS))).toEqual(
      (await expected(lo, pats(" w3"), bounds)).concat(await expected(hi, pats(" w3"), bounds)),
    );
    for (const b of allBounds) {
      const forward = await keys(level.scanContains(pats(" w3"), b, false, NO_MARKS));
      expect(await keys(level.scanContains(pats(" w3"), b, true, NO_MARKS))).toEqual([...forward].reverse());
    }
  });
});
