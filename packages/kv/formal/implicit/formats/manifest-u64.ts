/**
 * G1: decodeGeneration refuses a u64 `generation` or `through` past
 * 2^53 - 1 as corrupt rather than round it to a number that is not on disk,
 * with the reader the marks block uses (`u64 out of range`), as a WAL row
 * (`corrupt wal row`) refuses the same value. Each manifest's CRC matches:
 * the value was written on purpose.
 *
 * Exits 1 if the decoder accepts one.
 *
 *   npx tsx formal/implicit/formats/manifest-u64.ts
 */
import { CorruptDatabaseError } from "../../../src/errors.js";
import { crc32 } from "../../../src/store/crc32.js";
import { decodeGeneration, encodeGeneration } from "../../../src/store/generation.js";
import type { Generation, Seq } from "../../../src/seq.js";

for (const [field, at] of [["generation", 8], ["through", 16]] as const) {
  const file = encodeGeneration({ generation: 1 as Generation, through: 5 as Seq, marks: [], runs: [] });
  const view = new DataView(file.buffer);
  const head = view.getUint32(24, true);
  const stored = 2n ** 53n + 1n;
  view.setBigUint64(at, stored, true);
  view.setUint32(head - 4, crc32(file.subarray(0, head - 4)), true);
  try {
    const meta = decodeGeneration(file);
    console.error(`VIOLATION G1: the manifest stores ${field} ${stored}, decodeGeneration returns ${meta[field]} and no error`);
    process.exit(1);
  } catch (err) {
    if (!(err instanceof CorruptDatabaseError)) throw err;
  }
}
console.log("G1 holds: decodeGeneration refuses a generation or through past 2^53 - 1");
