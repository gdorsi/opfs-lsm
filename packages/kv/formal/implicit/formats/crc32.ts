/**
 * The TypeScript CRC-32 that checks every manifest and every run index
 * (src/store/crc32.ts) against the bit-at-a-time definition of CRC-32/IEEE
 * (reflected, polynomial EDB88320, init and final XOR FFFFFFFF).
 *
 * C-DEF    crc32 is the definition on every one-byte input (which reads each
 *          of the 256 table entries once: with C-STEP in crc32.z3.py that
 *          makes it the definition on every input), on one pseudo-random
 *          input of each length 0..1100, and on the check value
 *          crc32("123456789") = CBF43926
 * C-SEED   crc32(b, crc32(a)) = crc32(a ++ b): a CRC carried as the seed
 *          continues the stream
 *
 * Agreement with the wasm engine's CRC (slicing-by-8 in four 64-byte lanes)
 * is S-CRC in sst-run.ts, on the files and indexes the engine writes.
 *
 *   npx tsx formal/implicit/formats/crc32.ts
 */
import fc from "fast-check";
import { crc32 } from "../../../src/store/crc32.js";
import { fail, hex, holds, pass } from "./lib.ts";

function definition(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of data) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

if (crc32(new TextEncoder().encode("123456789")) !== 0xcbf43926) fail("C-DEF: check value", crc32(new TextEncoder().encode("123456789")).toString(16));
for (let b = 0; b < 256; b++) if (crc32(Uint8Array.of(b)) !== definition(Uint8Array.of(b))) fail("C-DEF: one byte", b);
let x = 0x9e3779b9;
for (let n = 0; n <= 1100; n++) {
  const data = Uint8Array.from({ length: n }, () => (x = (Math.imul(x, 1664525) + 1013904223) >>> 0) >>> 24);
  if (crc32(data) !== definition(data)) fail("C-DEF", { n, data: hex(data.subarray(0, 32)) });
}
pass("C-DEF (every one-byte input, every length 0..1100, the check value)");

holds("C-SEED", fc.tuple(fc.uint8Array({ maxLength: 300 }), fc.uint8Array({ maxLength: 300 })), 10_000, ([a, b]) => {
  const whole = Uint8Array.from([...a, ...b]);
  return crc32(b, crc32(a)) === crc32(whole) ? undefined : `${crc32(b, crc32(a))} != ${crc32(whole)}`;
});
