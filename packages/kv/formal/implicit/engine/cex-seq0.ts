/**
 * cex-seq0 (internal). The engine and its TypeScript oracle disagree on
 * which winners a mark drops when an entry's seq is 0:
 *
 *   engine/merge.ts covered:      through > 0 && seq <= through
 *   tests/oracle/merge-ts.ts emit: marks.length > 0 && seq <= throughAt(...)
 *
 * throughAt is 0 for a key no mark holds, so with any mark listed the oracle
 * drops a seq-0 entry outside every mark and the engine keeps it. No
 * public path writes seq 0 (src/seq.ts: WAL seqs start at 1, 0 is "before
 * the first batch"), so the divergence is outside the domain both claim.
 * It matters only if a differential test or a fuzzer ever feeds seq 0: the
 * two would disagree for a reason that is not a bug in either. Exits 1
 * while they disagree.
 *
 *   npx tsx formal/implicit/engine/cex-seq0.ts
 */
import { encodeRunIn, openMergeIn, type MergeCore, type MergeSpec } from "../../../src/store/engine.js";
import { asSeq } from "../../../src/seq.js";
import type { EncodedRun } from "../../../src/store/sst.js";
import { decodeSst } from "../../../tests/oracle/sst-ref.js";
import { openMergeTs } from "../../../tests/oracle/merge-ts.js";
import { shipped } from "./harness.ts";

const engine = shipped();
const z = new TextEncoder().encode("z");
const run = encodeRunIn(engine, [{ kind: "put", key: z, value: Uint8Array.of(1), seq: asSeq(0) }]);
const spec: MergeSpec = {
  sources: [[{ size: run.end.bytes, index: run.end.index }]],
  dropTombstones: false,
  marks: [{ start: new TextEncoder().encode("a"), endExclusive: new TextEncoder().encode("b"), through: asSeq(5), at: asSeq(6) }],
  targetBytes: Number.MAX_SAFE_INTEGER,
  chunkBytes: 1 << 16,
  tailBytes: 1 << 16,
  yieldBytes: 1 << 30,
};

function drain(core: MergeCore, input: EncodedRun): number {
  let written: Uint8Array[] = [];
  let entries = 0;
  for (;;) {
    const stop = core.pump();
    if (stop.kind === "need") for (const d of stop.demands) core.feed(d.source, input.body.subarray(d.offset, d.offset + d.length));
    if (stop.kind === "write") written.push(stop.bytes);
    if (stop.kind === "run-end") {
      entries += decodeSst(new Uint8Array(Buffer.concat(written))).length;
      written = [];
    }
    if (stop.kind === "done") break;
  }
  core.close();
  return entries;
}

const wasm = drain(openMergeIn(engine, spec), run);
const oracle = drain(openMergeTs(spec), run);
console.log(`key "z" at seq 0, one mark over [a, b) through 5: engine keeps ${wasm} entry, oracle keeps ${oracle}`);
if (wasm !== oracle) {
  console.error("COUNTEREXAMPLE internal: the wasm merge and its oracle disagree on a seq-0 entry no mark holds");
  process.exit(1);
}
