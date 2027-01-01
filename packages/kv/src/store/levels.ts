import { compareBytes } from "../bytes.js";
import type { GenerationMeta, RunMeta } from "./generation.js";
import { coversRun, retireMarks } from "./marks.js";
import type { KeyRange } from "./sst.js";

/**
 * Leveled layout. A generation lists the L0 runs newest first, then each
 * level's runs in key order. L0 runs may overlap each other. Runs in one
 * level from L1 down never overlap. Each run's level, byte size and key
 * range are in the manifest, so planning reads no files.
 */
const L0_RUNS_TO_COMPACT = 4;
/**
 * In a quiet database, where no write waits for the merge. Every read asks
 * each L0 run, and steps over the deletes they hold and the puts those hide.
 * One run is left alone, so a lone flush never rewrites the base level.
 */
export const QUIET_L0_RUNS = 2;
/**
 * L1 to the level above this one hold merged runs with too few bytes to
 * rewrite this level for. Each has the same target as this level, and each
 * level below it `LEVEL_RATIO` times the one before.
 */
const BASE_LEVEL = 4;
const LEVEL_RATIO = 10;
/** Compaction cuts its output into runs of about this size. */
export const TARGET_RUN_BYTES = 4 * 1024 * 1024;
const BASE_TARGET_BYTES = 10 * TARGET_RUN_BYTES;

/** One step. It takes `inputs` out of the manifest, and a merge puts its output in their place. */
export type CompactionPlan = MergePlan | DropPlan;

export type MergePlan = {
  readonly kind: "merge";
  /**
   * Newest first. A source is runs a merge reads back to back as one
   * key-ordered stream: each L0 run alone, and the runs of one deeper level
   * together, since they do not overlap each other.
   */
  readonly sources: readonly (readonly RunMeta[])[];
  /** The runs of `sources`, in manifest order, so newest first. */
  readonly inputs: readonly RunMeta[];
  readonly outputLevel: number;
  /** No run below the output level overlaps the inputs, so tombstones have nothing left to hide. */
  readonly bottom: boolean;
};

/**
 * A range delete covers every version each input holds (`coversRun`), so
 * the step reads none of them and writes no run. The mark stays in the
 * manifest while an older run can hold a version it covers, so no read
 * changes.
 */
type DropPlan = {
  readonly kind: "drop";
  /** In manifest order. */
  readonly inputs: readonly RunMeta[];
};

/** n for an `l<n>` directory name, undefined for any other name. */
export function levelOfDir(dir: string): number | undefined {
  const m = /^l(\d+)$/.exec(dir);
  return m ? Number(m[1]) : undefined;
}

export function levelRunPath(level: number, name: string): string {
  return `l${level}/${name}.sst`;
}

/** A missing range is unbounded. */
function overlaps(a: KeyRange | undefined, b: KeyRange | undefined): boolean {
  if (!a || !b) return true;
  return compareBytes(a.smallest, b.largest) <= 0 && compareBytes(b.smallest, a.largest) <= 0;
}

function span(runs: readonly RunMeta[]): KeyRange | undefined {
  let out: KeyRange | undefined;
  for (const { range } of runs) {
    if (!range) return undefined;
    out = out
      ? {
          smallest: compareBytes(range.smallest, out.smallest) < 0 ? range.smallest : out.smallest,
          largest: compareBytes(range.largest, out.largest) > 0 ? range.largest : out.largest,
        }
      : range;
  }
  return out;
}

/** The file bytes of `runs`. */
export function bytesOf(runs: readonly RunMeta[]): number {
  return runs.reduce((n, r) => n + r.bytes, 0);
}

/**
 * The next compaction step, or undefined when the layout is in shape and no
 * run holds back a mark. The runs a range delete covers go first, in one
 * drop step: it costs no read, and leaves the merges after it less to read.
 *
 * An L0 step goes down while the next level holds no more than the step has
 * taken, so a few new runs never rewrite a large level. It always takes L1,
 * which leaves a level free for its output, and it takes what fits the target
 * of the base level, so a small database is one level.
 *
 * Once L0 has no step and no level is over its target, the runs above
 * `BASE_LEVEL` move down to it, one run and what it overlaps a step: every
 * level costs each read. L0 is then planned again after each of those steps.
 * Last, a mark step rewrites a run that keeps a mark from retiring. Its output
 * absorbs every mark of the manifest, so the steps end.
 *
 * `maxSources` is the most sources a step reads. A step holds a window of
 * each, so its memory grows with the source count and not with the inputs'
 * size. The newest L0 runs wait for the next step when they and the levels
 * down to `BASE_LEVEL` would pass it. It is over `BASE_LEVEL`, as
 * `hostBudget` gives: at that figure the step would take every L0 run.
 * `l0Runs` is how many L0 runs start a step.
 */
export function planCompaction(
  { runs, marks }: Pick<GenerationMeta, "runs" | "marks">,
  maxSources: number,
  l0Runs = L0_RUNS_TO_COMPACT,
): CompactionPlan | undefined {
  const covered = runs.filter(({ range, marksThrough }) => range !== undefined && coversRun(marks, { range, marksThrough }));
  if (covered.length > 0) return { kind: "drop", inputs: covered };

  const inLevel = (level: number) => runs.filter((r) => r.level === level);
  const plan = (sources: RunMeta[][], outputLevel: number): MergePlan => {
    const inputs = sources.flat();
    const range = span(inputs);
    const below = runs.filter((r) => r.level > outputLevel);
    return {
      kind: "merge",
      sources,
      inputs,
      outputLevel,
      bottom: !below.some((r) => overlaps(r.range, range)),
    };
  };
  /**
   * A step of `top`, runs of level `from`, and of the runs they meet in each
   * level down to `to`, or to the first level that `stops` it. It takes every
   * run its keys meet on the way, so no older version stays above its output.
   */
  const down = (top: RunMeta[][], from: number, to: number, stops?: (level: number, met: number, taken: number) => boolean): MergePlan => {
    const sources = [...top];
    let level = from;
    while (level < to) {
      const inputs = sources.flat();
      const range = span(inputs);
      const met = inLevel(level + 1).filter((r) => overlaps(r.range, range));
      if (stops?.(level + 1, bytesOf(met), bytesOf(inputs))) break;
      if (met.length > 0) sources.push(met);
      level++;
    }
    return plan(sources, level);
  };

  /** Moves `run` to the next level, or from above `BASE_LEVEL` to it. */
  const push = (run: RunMeta) => down([[run]], run.level, Math.max(run.level + 1, BASE_LEVEL));

  // The level furthest over its target goes first. If L0 always won, the
  // base level would grow past its target and every step that reaches it
  // would rewrite all of it.
  const l0 = inLevel(0);
  let bestLevel = -1;
  let bestScore = 0;
  if (l0.length >= l0Runs) {
    bestLevel = 0;
    bestScore = l0.length / L0_RUNS_TO_COMPACT;
  }
  const deepest = Math.max(0, ...runs.map((r) => r.level));
  // Once L0 is over half full, a flush will soon wait for its step. The
  // levels above `BASE_LEVEL` are then left for later, however large.
  for (let level = l0.length > maxSources / 2 ? BASE_LEVEL : 1; level <= deepest; level++) {
    const score = bytesOf(inLevel(level)) / (BASE_TARGET_BYTES * LEVEL_RATIO ** Math.max(0, level - BASE_LEVEL));
    if (score > 1 && score > bestScore) {
      bestLevel = level;
      bestScore = score;
    }
  }

  if (bestLevel < 0) {
    // The first run past L0, in the newest level that holds one.
    const waiting = runs.find((r) => r.level > 0);
    if (waiting && waiting.level < BASE_LEVEL) return push(waiting);
  }
  if (bestLevel < 0) {
    // A run holds back a mark when the mark survives retiring against that run alone.
    const stale = runs.find((r) => retireMarks(marks, [r]).length > 0);
    if (!stale) return undefined;
    if (stale.level > 0) return plan([[stale]], stale.level);
    bestLevel = 0;
  }
  if (bestLevel === 0) {
    // The oldest ones, so the L0 runs left behind stay newer than the output.
    const taken = l0.slice(-(maxSources - BASE_LEVEL)).map((r) => [r]);
    return down(taken, 0, BASE_LEVEL, (level, met, all) => level > 1 && met > all && met + all > BASE_TARGET_BYTES);
  }
  const next = inLevel(bestLevel + 1);
  const cost = (r: RunMeta) =>
    bytesOf(next.filter((n) => overlaps(n.range, r.range))) / r.bytes;
  return push(inLevel(bestLevel).reduce((a, r) => (cost(r) < cost(a) ? r : a)));
}

/**
 * `runs` without `inputs` and with `outputs`, in manifest order: L0 as it
 * was, then each level by smallest key.
 */
export function replaceRuns(
  runs: readonly RunMeta[],
  inputs: readonly string[],
  outputs: readonly RunMeta[],
): RunMeta[] {
  const kept = runs.filter((r) => !inputs.includes(r.path));
  const l0 = kept.filter((r) => r.level === 0);
  const leveled = [...kept.filter((r) => r.level !== 0), ...outputs];
  leveled.sort((a, b) => a.level - b.level || compareBytes(a.range!.smallest, b.range!.smallest));
  return [...l0, ...leveled];
}
