/**
 * Every key length a write accepts (0..8192 bytes, the key limit) and every
 * value length 0..20000 (past the 2-byte varint at 16384), each in a run the
 * real wasm encoder writes, read back by the real reader. `RecordWalker.next`
 * decodes a length under 128 in one byte and one under 16384 in two without
 * its general varint loop, so every length on both sides of each width is
 * read through the path a get takes.
 *
 * S-LEN  RecordWalker and SstReader.get read back each record's key, value
 *        and seq, for each length
 *
 *   npx tsx formal/implicit/formats/sst-lengths.ts
 */
import "../../../src/testing.js";
import { bloomHash } from "../../../src/store/bloom.js";
import { compareBytes } from "../../../src/bytes.js";
import { untilHit } from "../../../src/store/cursor.js";
import { encodeRun } from "../../../src/store/engine.js";
import { DEFAULT_CACHE_BYTES, PageCache } from "../../../src/store/page-cache.js";
import { blockBytes, decodeIndex, RecordWalker, type SstEntry } from "../../../src/store/sst.js";
import { SstReader } from "../../../src/store/sst-reader.js";
import { asSeq, type Seq } from "../../../src/seq.js";
import { bytesFile, ownedEntry } from "../../../tests/runs.js";
import { fail, pass } from "./lib.ts";

const KEY_LIMIT = 8 * 1024;
const VALUE_MAX = 20_000;
const cache = new PageCache(DEFAULT_CACHE_BYTES);

async function check(entries: SstEntry[], what: string): Promise<void> {
  const run = await encodeRun(entries);
  const index = decodeIndex(run.end.index, run.end.bytes);
  const body = run.body;
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const read: SstEntry[] = [];
  for (let b = 0; b < index.sepEnd.length; b++) {
    const w = new RecordWalker(blockBytes(body, view, index.blockStart[b]!, index.blockStart[b + 1]! - index.blockStart[b]!));
    const prefix = body.subarray(w.prefixAt, w.prefixAt + w.prefixLen);
    for (let i = 0; i < w.count; i++) {
      w.next();
      const key = Uint8Array.from([...prefix, ...body.subarray(w.keyAt, w.keyAt + w.keyLen)]);
      read.push(w.isPut() ? { kind: "put", key, value: w.valueInPlace().slice(), seq: w.seq() } : { kind: "del", key, seq: w.seq() });
    }
  }
  const reader = new SstReader(bytesFile(body), cache, { ...run.end, marksThrough: asSeq(Number.POSITIVE_INFINITY) });
  for (let i = 0; i < entries.length; i++) {
    const want = entries[i]!;
    for (const got of [read[i], await untilHit(() => ownedEntry(reader.get(want.key, bloomHash(want.key)), want.key))]) {
      const same =
        got !== undefined &&
        got.kind === want.kind &&
        got.seq === want.seq &&
        compareBytes(got.key, want.key) === 0 &&
        (want.kind === "del" || (got.kind === "put" && compareBytes(got.value, want.value) === 0));
      if (!same) fail(`S-LEN: ${what}`, { entry: i, keyLength: want.key.length, got: got && { kind: got.kind, keyLength: got.key.length, seq: got.seq } });
    }
  }
  reader.close();
}

const fill = (n: number, at: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + at) & 0xff);

for (let n = 0; n <= KEY_LIMIT; n++) {
  // The two keys share no byte, so the block has no prefix and each record holds its whole key.
  const long = Uint8Array.from([0x00, ...fill(Math.max(0, n - 1), n)]).subarray(0, n);
  const entries: SstEntry[] = [
    { kind: "put", key: long, value: fill(n % 300, 1), seq: (n + 1) as Seq },
    { kind: "del", key: Uint8Array.of(0xff), seq: 2 ** 40 as Seq },
  ];
  await check(entries, `key of ${n} bytes`);
}
pass(`S-LEN keys (exhaustive, every key length 0..${KEY_LIMIT})`);

for (let n = 0; n <= VALUE_MAX; n++) {
  await check(
    [
      { kind: "put", key: Uint8Array.of(0x01), value: fill(n, 7), seq: 7 as Seq },
      { kind: "put", key: Uint8Array.of(0x02), value: fill(n % 200, 3), seq: 8 as Seq },
    ],
    `value of ${n} bytes`,
  );
}
pass(`S-LEN values (exhaustive, every value length 0..${VALUE_MAX})`);
