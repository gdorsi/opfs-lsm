/**
 * Counterexample, internal. decodeGeneration reads the u64 `generation`,
 * `through` and per-run `marksThrough` with `Number(getBigUint64(..))` and no
 * range check, so a manifest whose CRC matches and whose `through` is
 * 2^53 + 1 decodes to through 2^53: a number that is not on disk, where its
 * own comment says every read past the CRC is checked and throws
 * CorruptDatabaseError. The marks block (`marks seq out of range`) and a WAL
 * row (`corrupt wal row`) refuse the same value.
 *
 * Exits 1 while the decoder accepts it.
 *
 *   npx tsx formal/implicit/formats/cex-G1.ts
 */
import { CorruptDatabaseError } from "../../../src/errors.js";
import { crc32 } from "../../../src/store/crc32.js";
import { decodeGeneration, encodeGeneration } from "../../../src/store/generation.js";
import type { Generation, Seq } from "../../../src/seq.js";

const file = encodeGeneration({ generation: 1 as Generation, through: 5 as Seq, marks: [], runs: [] });
const view = new DataView(file.buffer);
const head = view.getUint32(24, true);
const stored = 2n ** 53n + 1n;
view.setBigUint64(16, stored, true);
view.setUint32(head - 4, crc32(file.subarray(0, head - 4)), true);

try {
  const meta = decodeGeneration(file);
  console.error(`COUNTEREXAMPLE: the manifest stores through ${stored}, decodeGeneration returns ${meta.through} and no error`);
  process.exit(1);
} catch (err) {
  if (!(err instanceof CorruptDatabaseError)) throw err;
  console.log("fixed: decodeGeneration refuses a u64 past 2^53 - 1");
}
