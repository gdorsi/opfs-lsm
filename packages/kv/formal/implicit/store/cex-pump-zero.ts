/**
 * PR1 counterexample (internal): `pumpMerge` answers a demand of the last
 * source from its read ahead when the demand starts where the previous one
 * ended and `size >= length`. A demand of 0 bytes passes that test even when
 * no read ahead ran (`ahead()` was 0), and the read awaits `bytes`, which is
 * still unset: the merge fails with a TypeError instead of feeding 0 bytes.
 * After a read ahead that failed, the same demand would fail with that old
 * error.
 *
 * The engine never asks for 0 bytes (a tail read takes at least the
 * footer, a data read at least one block), so no public call reaches it.
 * Exits 1 while a 0-byte demand fails the merge.
 *
 *   npx tsx formal/implicit/store/cex-pump-zero.ts
 */
import { pumpMerge } from "../../../src/host/compact.js";
import { MemoryFs } from "../../../src/opfs/memory-fs.js";
import type { MergeCore, MergeStop } from "../../../src/store/engine.js";
import { mergeStop, type Demand } from "../../../tests/oracle/stops.js";

const fs = new MemoryFs();
const w = await fs.create("in/0.sst");
await w.write(Uint8Array.of(1, 2, 3, 4));
await w.finish();
const file = (await fs.open("in/0.sst"))!;
const needs: Demand[][] = [[{ source: 0, run: 0, offset: 0, length: 2 }], [{ source: 0, run: 0, offset: 2, length: 0 }]];
let i = 0;
const core: MergeCore = {
  pump(): MergeStop {
    return mergeStop(i < needs.length ? { kind: "need", demands: needs[i++]! } : { kind: "done" });
  },
  feed() {},
  close() {},
};
try {
  await pumpMerge(fs, core, [[file]], (n) => `out/${n}.sst`, () => 0);
  console.log("a 0-byte demand was fed: no failure");
} catch (err) {
  console.error(`COUNTEREXAMPLE PR1: demands ${JSON.stringify(needs)} with ahead() = 0: the merge fails with ${String(err)}`);
  process.exit(1);
}
