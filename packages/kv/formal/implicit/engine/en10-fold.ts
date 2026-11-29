/**
 * EN10. encode_sst takes a flush's entries in write order and any key order
 * and keeps each key's last entry (abi.md). engine/sst.ts gets "last" from
 * two facts no test states: its merge sort is stable (ties take the left
 * run, insertion sort for 16 or fewer), and the fold keeps an entry only
 * when the next sorted entry has another key. On the shipped engine:
 *
 * - exhaustive: every sequence of 0..5 entries over keys {"", a, ab}, each
 *   a put or a delete (9 331 sequences), so every tie order of the
 *   insertion sort;
 * - property: 3 000 sequences of 17..400 entries over 24 keys (the merge
 *   sort, with its sorted-halves shortcut), seed 0xf01d;
 * decoded with the reference decoder: sorted, one entry per key, the last
 * one written, with the run head's count and first and last key.
 *
 *   npx tsx formal/implicit/engine/en10-fold.ts
 */
import { compareBytes } from "../../../src/bytes.js";
import { encodeRunIn } from "../../../src/store/engine.js";
import type { SstEntry } from "../../../src/store/sst.js";
import { asSeq } from "../../../src/seq.js";
import { decodeSst } from "../../../tests/oracle/sst-ref.js";
import { fail, shipped } from "./harness.ts";

const engine = shipped();
const enc = (s: string) => new TextEncoder().encode(s);
const show = (e: SstEntry) => `${Buffer.from(e.key).toString("hex")}:${e.kind}:${e.seq}:${e.kind === "put" ? Buffer.from(e.value).toString("hex") : ""}`;

function check(written: SstEntry[], what: unknown): void {
  const last = new Map<string, SstEntry>();
  for (const e of written) last.set(Buffer.from(e.key).toString("hex"), e);
  const kept = [...last.values()].sort((a, b) => compareBytes(a.key, b.key));
  const want = kept.map(show);
  const run = encodeRunIn(engine, written);
  const got = decodeSst(run.body).map(show);
  if (got.join() !== want.join()) fail("en10 the run is not each key's last entry, in key order", { what, got, want });
  const range = run.end.range;
  const ends = kept.length === 0 ? range === undefined : !!range && compareBytes(range.smallest, kept[0]!.key) === 0 && compareBytes(range.largest, kept.at(-1)!.key) === 0;
  if (!ends) fail("en10 the run head's keys are not the first and last key", { what });
}

const KEYS = ["", "a", "ab"].map(enc);
let sequences = 0;
function explore(prefix: SstEntry[]): void {
  check(prefix, prefix.map(show));
  sequences++;
  if (prefix.length === 5) return;
  for (const key of KEYS) {
    const seq = asSeq(prefix.length + 1);
    explore([...prefix, { kind: "put", key, value: Uint8Array.of(prefix.length), seq }]);
    explore([...prefix, { kind: "del", key, seq }]);
  }
}
explore([]);

let seed = 0xf01d;
const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
const many = Array.from({ length: 24 }, (_, i) => enc(`k${String.fromCharCode(97 + (i % 6))}${i}`));
for (let r = 0; r < 3000; r++) {
  const n = 17 + (rand() % 384);
  const sorted = r % 7 === 0;
  const written: SstEntry[] = Array.from({ length: n }, (_, i) => {
    const key = sorted ? many[Math.floor((i * many.length) / n)]! : many[rand() % many.length]!;
    return rand() % 4 ? { kind: "put", key, value: Uint8Array.of(i & 0xff, i >> 8), seq: asSeq(i + 1) } : { kind: "del", key, seq: asSeq(i + 1) };
  });
  check(written, { run: r });
}
console.log(`en10 ok: ${sequences} exhaustive sequences and 3000 random ones (seed 0xf01d) keep each key's last write`);
