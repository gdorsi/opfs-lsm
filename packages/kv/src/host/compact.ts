import type { IdbWal } from "../idb/wal.js";
import { raiseGeneration } from "../idb/wal.js";
import type { AsyncFs, FileWriter, OpenFile } from "../opfs/async-fs.js";
import { reconcile, type Trusted } from "../recover.js";
import { nextGeneration, type Generation } from "../seq.js";
import { NEED, openMerge, RUN_END, WRITE, YIELD, type MergeCore } from "../store/engine.js";
import { loadRecorded, manifestNumbers, type GenerationMeta, type RunMeta } from "../store/generation.js";
import {
  levelRunPath,
  planCompaction,
  replaceRuns,
  TARGET_RUN_BYTES,
  type MergePlan,
} from "../store/levels.js";
import { publishGeneration } from "./publish.js";
import { retireMarks } from "../store/marks.js";
import type { HostBudget } from "./budget.js";
import { inMergeSlot } from "./merge-slot.js";

/** A run the merge wrote, before it is given its level and a `marksThrough`. */
type MergedRun = Omit<RunMeta, "level" | "marksThrough">;

/** A step to install: `inputs` leave the recorded generation, and `outputs`, merged runs written to OPFS and not yet in any generation, take their place. */
type CompactionOutput = {
  readonly inputs: readonly string[];
  readonly outputs: readonly RunMeta[];
};

/**
 * Plan one step on `base`, the recorded generation, merge its inputs, and
 * write the output runs. A drop step opens no file and has no output. Needs
 * no ingest lock: a flush meanwhile only adds L0 runs in front of the
 * inputs, which stay contiguous and keep their bottom status, and a mark
 * stays in the manifest while a run it covers does. Outputs are named
 * past every manifest number in use (`base.generation`, `knownTop`, which
 * is IndexedDB's `topGeneration`, and `m/`), so they never overwrite a run one may list.
 * The merge waits for its turn in the context's one merge slot, so another
 * database's step already running finishes first. `awaited` says whether a
 * flush waits for this step now (see `pumpMerge`), and `l0Runs` is `planCompaction`'s.
 */
export async function nextStep(
  fs: AsyncFs,
  budget: HostBudget,
  base: GenerationMeta,
  knownTop: Generation,
  awaited: () => boolean,
  l0Runs?: number,
): Promise<CompactionOutput | undefined> {
  const plan = planCompaction(base, budget.maxSources, l0Runs);
  if (!plan) return undefined;
  const inputs = plan.inputs.map((r) => r.path);
  if (plan.kind === "drop") return { inputs, outputs: [] };
  const top = Math.max(base.generation, knownTop, (await manifestNumbers(fs))[0] ?? 0);
  const name = (i: number) => levelRunPath(plan.outputLevel, `c${top + 1}.${i}`);
  // Only an L0 step has more than two sources. One that starts with half the runs of the stop ends after L0 is full.
  const ahead = () => (plan.sources.length > budget.maxSources / 2 || awaited() ? budget.chunkBytes : 0);
  const merged = await inMergeSlot(() => writeStep(fs, plan, name, budget, base, ahead));
  return {
    inputs,
    // The merge applied every mark of `base`. One the manifest gains before
    // the install is past `base.through`, so the output claims none of it.
    outputs: merged.map((run) => ({ ...run, level: plan.outputLevel, marksThrough: base.through })),
  };
}

async function writeStep(
  fs: AsyncFs,
  plan: MergePlan,
  name: (i: number) => string,
  budget: HostBudget,
  base: GenerationMeta,
  ahead: () => number,
): Promise<MergedRun[]> {
  const inputs: OpenFile[][] = [];
  let merge: MergeCore | undefined;
  try {
    for (const source of plan.sources) {
      const files: OpenFile[] = [];
      inputs.push(files);
      for (const { path } of source) {
        const file = await fs.open(path);
        if (!file) throw new Error(`compaction missing input ${path}`);
        files.push(file);
      }
    }
    merge = await openMerge({
      sources: plan.sources.map((source, s) => source.map(({ index }, r) => ({ size: inputs[s]![r]!.size, index }))),
      dropTombstones: plan.bottom,
      marks: base.marks,
      targetBytes: TARGET_RUN_BYTES,
      chunkBytes: budget.chunkBytes,
      tailBytes: budget.tailBytes,
      yieldBytes: budget.yieldBytes,
    });
    return await pumpMerge(fs, merge, inputs, name, ahead);
  } finally {
    merge?.close();
    for (const file of inputs.flat()) file.close();
  }
}

/**
 * Pump `merge` until it is done. Answers each `need` with parallel reads of
 * `inputs` (by source, then run), streams each output run to `name(i)` as
 * its bytes come, and gives the event loop a turn at each `yield`. Returns
 * only after `done`, so only outputs whose inputs all checked out reach a
 * manifest. On any failure, removes every output it created and throws.
 *
 * A step waits on files longer than it computes. While `ahead()` is above 0,
 * two of those waits overlap the session's work: one output write stays in
 * flight while the session fills the next, and that many bytes are read
 * ahead after each read of the last source. That is the level the step
 * merges into when any of its runs overlap, which then holds most of the
 * step's bytes and is read front to back. So up to two windows more are in
 * flight. The overlap takes file time from the tabs, so the host asks for it
 * only when a flush waits for the step or soon will.
 */
export async function pumpMerge(
  fs: AsyncFs,
  merge: MergeCore,
  inputs: readonly (readonly OpenFile[])[],
  name: (i: number) => string,
  ahead: () => number,
): Promise<MergedRun[]> {
  const outputs: MergedRun[] = [];
  const created: string[] = [];
  let outPath: string | undefined;
  let outWriter: FileWriter | undefined;
  let writing: Promise<void> | undefined;
  // The bytes read ahead: `size` of them at `at` in `from`.
  let from: OpenFile | undefined;
  let at = 0;
  let size = 0;
  let bytes: Promise<Uint8Array>;
  // The engine never demands 0 bytes, which would pass the read-ahead test with none started.
  const read = (source: number, run: number, offset: number, length: number): Promise<Uint8Array> => {
    const file = inputs[source]![run]!;
    if (source < inputs.length - 1) return file.read(offset, length);
    const got = from === file && at === offset && size >= length ? bytes.then((b) => b.subarray(0, length)) : file.read(offset, length);
    from = file;
    at = offset + length;
    size = Math.min(ahead(), file.size - at);
    // A read ahead that fails throws only if the session asks for it.
    if (size > 0) (bytes = file.read(at, size)).catch(() => undefined);
    return got;
  };
  try {
    for (;;) {
      const [stop, got] = merge.pump();
      switch (stop) {
        case NEED: {
          const reads: Promise<Uint8Array>[] = [];
          for (let i = 0; i < got.length; i += 4) reads.push(read(got[i]!, got[i + 1]!, got[i + 2]!, got[i + 3]!));
          const fed = await Promise.all(reads);
          for (let i = 0; i < got.length; i += 4) merge.feed(got[i]!, fed[i / 4]!);
          break;
        }
        case WRITE:
          if (!outWriter) {
            outPath = name(outputs.length);
            created.push(outPath);
            outWriter = await fs.create(outPath);
          }
          await writing;
          // It throws at the next write or at the end of the run.
          (writing = outWriter.write(got)).catch(() => undefined);
          if (!ahead()) await writing;
          break;
        case RUN_END:
          // A run ends in its footer, so a write came first and opened the file.
          await writing;
          await outWriter!.finish();
          outputs.push({ path: outPath!, ...got });
          outWriter = undefined;
          break;
        case YIELD:
          await new Promise((resolve) => setTimeout(resolve, 0));
          break;
        // DONE: the engine has no other stop.
        default:
          return outputs;
      }
    }
  } catch (err) {
    await outWriter?.abort().catch(() => undefined);
    for (const path of created) await fs.remove(path).catch(() => undefined);
    throw err;
  }
}

/**
 * Swap the step's inputs for its output in the recorded generation and
 * record the result in IDB. The inputs and the old manifests stay on
 * disk: tabs may still read them, so the host retires them (see
 * `reclaim` in engine-host.ts). Run under the ingest lock.
 */
export async function installStep(
  fs: AsyncFs,
  wal: IdbWal,
  step: CompactionOutput,
  trusted: Trusted,
): Promise<Generation> {
  const base = await reconcile(wal, fs, trusted);
  const meta = await loadRecorded(fs, base.generation);
  const live = new Set(meta.runs.map((r) => r.path));
  if (!step.inputs.every((p) => live.has(p))) {
    throw new Error("compaction inputs left the recorded generation");
  }
  const runs = replaceRuns(meta.runs, step.inputs, step.outputs);
  const generation = nextGeneration(base.top);
  const manifest = await publishGeneration(fs, {
    generation,
    runs,
    through: meta.through,
    marks: retireMarks(meta.marks, runs),
  });
  await raiseGeneration(wal, generation, manifest);
  return generation;
}
