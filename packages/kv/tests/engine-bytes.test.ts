import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { asSeq } from "../src/seq.js";
import { encodeRunIn } from "../src/store/engine.js";
import { valueOf } from "../src/store/cursor.js";
import { blockBytes, blockEntries, type SstEntry } from "../src/store/sst.js";
import { blocksOf } from "../fuzz/targets.js";
import { loadWasm, type FlatEngine } from "../fuzz/wasm.js";

/**
 * The bytes the engine writes and the hits `blockEntries` scans, over a fixed
 * corpus, as one digest. A run on disk must read the same after an engine
 * change, so the digest only changes with the SST format, and DATA_VERSION
 * with it.
 */
const DIGEST = "1881e1f9c6fe3c140fc829904bc3b249af557a45b32a418c3cc5269a8b7fcf87";

let wasm: FlatEngine;

beforeAll(async () => {
  wasm = await loadWasm();
});

/** xorshift32: the same corpus on every machine. */
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  const next = () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 0x1_0000_0000;
  };
  return { below: (n: number) => Math.floor(next() * n), chance: (p: number) => next() < p };
}

type Rng = ReturnType<typeof rng>;

/** Bytes from a small alphabet, so substrings repeat, with the bytes a word scan treats specially. */
const ALPHABET = [0x00, 0x01, 0x22, 0x2f, 0x61, 0x62, 0x63, 0x6c, 0x6f, 0x7f, 0x80, 0x81, 0xfe, 0xff];

function bytes(r: Rng, n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = ALPHABET[r.below(ALPHABET.length)]!;
  return out;
}

/** Entries in write order: shared key prefixes, repeated keys, tombstones, large puts, and values that fill a block alone. */
function entries(r: Rng, count: number): SstEntry[] {
  const prefixes = Array.from({ length: 1 + r.below(4) }, () => bytes(r, r.below(40)));
  const keys = Array.from({ length: Math.max(1, Math.ceil(count * 0.8)) }, () => {
    const prefix = prefixes[r.below(prefixes.length)]!;
    const key = new Uint8Array(prefix.byteLength + r.below(r.chance(0.05) ? 300 : 24));
    key.set(prefix);
    key.set(bytes(r, key.byteLength - prefix.byteLength), prefix.byteLength);
    return key;
  });
  const out: SstEntry[] = [];
  for (let seq = 1; seq <= count; seq++) {
    const key = keys[r.below(keys.length)]!;
    const roll = r.below(20);
    if (roll === 0) out.push({ kind: "del", key, seq: asSeq(seq) });
    else if (roll === 1) out.push({ kind: "put", key, value: Uint8Array.of(r.below(256), 0, 0, 0), seq: asSeq(seq), large: true });
    else out.push({ kind: "put", key, value: bytes(r, r.chance(0.01) ? 40_000 : r.below(r.chance(0.2) ? 2_000 : 120)), seq: asSeq(seq) });
  }
  return out;
}

function patternLists(r: Rng): Uint8Array[][] {
  const lists: Uint8Array[][] = [[], [new Uint8Array(0)], [Uint8Array.of(0x00)], [Uint8Array.of(0x80)], [Uint8Array.of(0xff, 0xff)], [bytes(r, 300)]];
  for (let i = 0; i < 12; i++) lists.push(Array.from({ length: 1 + r.below(3) }, () => bytes(r, 1 + r.below(i < 6 ? 3 : 12))));
  return lists;
}

describe("engine bytes", () => {
  it("encodes and scans a fixed corpus to the bytes the SST format pins", () => {
    const r = rng(609);
    const digest = createHash("sha256");
    const length = new DataView(new ArrayBuffer(4));
    const add = (b: Uint8Array) => {
      length.setUint32(0, b.byteLength, true);
      digest.update(new Uint8Array(length.buffer));
      digest.update(b);
    };
    const counts = [0, 1, 2, 15, 16, 17, 33, 100, 1_000, 5_000, 20_000];
    for (const count of counts) {
      for (const sorted of [false, true]) {
        const list = entries(r, count);
        if (sorted) list.sort((a, b) => Buffer.compare(a.key, b.key) || a.seq - b.seq);
        const run = encodeRunIn(wasm, list);
        add(run.body);
        if (run.end.range) {
          add(run.end.range.smallest);
          add(run.end.range.largest);
        }
        add(run.end.index);
        add(run.end.refs);
        const lists = patternLists(r);
        for (const block of blocksOf(run.body)) {
          const b = blockBytes(block, new DataView(block.buffer, block.byteOffset, block.byteLength), 0, block.byteLength, (_seq, at) => () => {
            const raw = new Uint8Array(4);
            new DataView(raw.buffer).setUint32(0, at, true);
            return raw;
          });
          for (const patterns of lists) {
            const next = blockEntries(b, undefined, undefined, patterns);
            const parts: Uint8Array[] = [];
            let total = 0;
            for (let h = next(); h; h = next()) {
              const key = h.key;
              const val = h.large ? (h.large() as Uint8Array) : valueOf(h);
              const rec = new Uint8Array(16 + key.byteLength + val.byteLength);
              const view = new DataView(rec.buffer);
              view.setUint32(0, key.byteLength, true);
              view.setUint32(4, h.large ? (val.byteLength | 0x80000000) >>> 0 : val.byteLength, true);
              view.setBigUint64(8, BigInt(h.seq), true);
              rec.set(key, 16);
              rec.set(val, 16 + key.byteLength);
              parts.push(rec);
              total += rec.byteLength;
            }
            const joined = new Uint8Array(total);
            let o = 0;
            for (const p of parts) { joined.set(p, o); o += p.byteLength; }
            add(joined);
          }
        }
      }
    }
    expect(digest.digest("hex")).toBe(DIGEST);
  });
});
