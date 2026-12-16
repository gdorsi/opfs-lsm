/**
 * PR1: the bytes `pumpMerge` feeds the merge session for each demand are the
 * input file's bytes at that offset and length, also when it answers a
 * demand of the last source from the read ahead it started after the
 * previous one, whatever `ahead()` says at each read.
 *
 * Bound (exhaustive): two input files of 6 bytes (source 0, and source 1,
 * the last, which reads ahead), every sequence of up to 3 needs, each one
 * demand of source 1 at any offset and positive length inside the file, or
 * one demand of each source; `ahead()` fixed at 0, 1, 3 or 8, or
 * alternating 0 and 4. A demand of 0 bytes is out of the bound: the engine
 * never asks for one (cex-pump-zero.ts shows what happens if it does).
 *
 *   npx tsx formal/implicit/store/pump-read.ts
 */
import { pumpMerge } from "../../../src/host/compact.js";
import type { OpenFile } from "../../../src/opfs/async-fs.js";
import { MemoryFs } from "../../../src/opfs/memory-fs.js";
import type { MergeCore, MergeStop } from "../../../src/store/engine.js";
import { mergeStop, type Demand } from "../../../tests/oracle/stops.js";

const SIZE = 6;
const content = (s: number) => Uint8Array.from({ length: SIZE }, (_, i) => 16 * (s + 1) + i);

function fail(msg: string): never {
  console.error(`VIOLATION ${msg}`);
  process.exit(1);
}

async function openInputs(): Promise<{ fs: MemoryFs; files: OpenFile[][] }> {
  const fs = new MemoryFs();
  const files: OpenFile[][] = [];
  for (const s of [0, 1]) {
    const w = await fs.create(`in/${s}.sst`);
    await w.write(content(s));
    await w.finish();
    files.push([(await fs.open(`in/${s}.sst`))!]);
  }
  return { fs, files };
}

/** A session that asks for `needs` in turn, then ends with no output. */
function scripted(needs: readonly (readonly Demand[])[], fed: { source: number; bytes: Uint8Array; want: Demand }[]): MergeCore {
  let i = 0;
  let last: readonly Demand[] = [];
  return {
    pump(): MergeStop {
      if (i < needs.length) {
        last = needs[i++]!;
        return mergeStop({ kind: "need", demands: last });
      }
      return mergeStop({ kind: "done" });
    },
    feed(source, bytes) {
      const want = last.find((d) => d.source === source)!;
      fed.push({ source, bytes: bytes.slice(), want });
    },
    close() {},
  };
}

const spans: [number, number][] = [];
for (let o = 0; o < SIZE; o++) for (let n = 1; o + n <= SIZE; n++) spans.push([o, n]);
const needOptions: Demand[][] = [
  ...spans.map(([offset, length]) => [{ source: 1, run: 0, offset, length }]),
  [
    { source: 0, run: 0, offset: 1, length: 2 },
    { source: 1, run: 0, offset: 2, length: 3 },
  ],
];
const aheads: (() => () => number)[] = [0, 1, 3, 8].map((n) => () => () => n);
aheads.push(() => {
  let k = 0;
  return () => (k++ % 2 === 0 ? 0 : 4);
});

let runs = 0;
const walk = async (needs: Demand[][]): Promise<void> => {
  if (needs.length > 0) {
    for (const [ai, ahead] of aheads.entries()) {
      const { fs, files } = await openInputs();
      const fed: { source: number; bytes: Uint8Array; want: Demand }[] = [];
      runs++;
      await pumpMerge(fs, scripted(needs, fed), files, (i) => `out/${i}.sst`, ahead());
      if (fed.length !== needs.flat().length) fail(`PR1: ${fed.length} feeds for ${needs.flat().length} demands`);
      for (const { source, bytes, want } of fed) {
        const disk = content(source).subarray(want.offset, want.offset + want.length);
        if (bytes.length !== disk.length || bytes.some((b, i) => b !== disk[i])) {
          fail(`PR1: needs ${JSON.stringify(needs)} ahead #${ai}: demand ${JSON.stringify(want)} fed [${[...bytes]}], the file holds [${[...disk]}]`);
        }
      }
    }
  }
  if (needs.length === 3) return;
  for (const n of needOptions) await walk([...needs, n]);
};
await walk([]);
console.log(`pump-read: PR1 holds over ${runs} merges`);
