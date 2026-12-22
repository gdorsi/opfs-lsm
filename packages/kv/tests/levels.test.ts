import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openHarnessDb, __resetMemoryFsForTests, ingest, MemoryFs } from "../src/testing.js";
import type { RunMeta } from "../src/store/generation.js";
import { loadLatestGeneration } from "./latest-generation.js";
import { planCompaction, QUIET_L0_RUNS, replaceRuns, type CompactionPlan, type MergePlan } from "../src/store/levels.js";
import { NO_MARKS, type Marks } from "../src/store/marks.js";
import { decodeSst } from "./oracle/sst-ref.js";
import { asSeq } from "../src/seq.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

const run = (path: string, bytes: number, smallest?: string, largest?: string): RunMeta => {
  const head: RunMeta = { path, level: Number(path[1]), bytes, marksThrough: asSeq(0), index: new Uint8Array(0), refs: new Uint8Array(0) };
  return smallest === undefined ? head : { ...head, range: { smallest: enc.encode(smallest), largest: enc.encode(largest ?? smallest) } };
};
const manifest = (runs: readonly RunMeta[], marks: Marks = NO_MARKS) => ({ runs, marks });
const paths = (plan: CompactionPlan | undefined) => plan?.inputs.map((r) => r.path);
const at = (r: RunMeta, marksThrough: number): RunMeta => ({ ...r, marksThrough: asSeq(marksThrough) });
/** The plan of a manifest whose next step is a merge. */
function merge(runs: readonly RunMeta[], maxSources: number, marks: Marks = NO_MARKS): MergePlan | undefined {
  const plan = planCompaction(manifest(runs, marks), maxSources);
  expect(plan?.kind ?? "merge").toBe("merge");
  return plan as MergePlan | undefined;
}

describe("planCompaction", () => {
  const l0 = (n: number) => Array.from({ length: n }, (_, i) => run(`l0/${10 - i}.sst`, 100, "c", "f"));
  const maxSources = 49;
  // Sizes are set against the 40 MiB L1 target, 10 runs of TARGET_RUN_BYTES.
  const MiB = 2 ** 20;

  it("leaves fewer than four L0 runs alone", () => {
    expect(planCompaction(manifest([...l0(3), run("l1/c1.sst", 100, "a", "z")]), maxSources)).toBeUndefined();
  });

  it("merges two L0 runs of a quiet database, and leaves one alone", () => {
    const l1 = run("l1/c1.sst", 100, "a", "z");
    expect(paths(planCompaction(manifest([...l0(2), l1]), maxSources, QUIET_L0_RUNS))).toEqual(["l0/10.sst", "l0/9.sst", "l1/c1.sst"]);
    expect(planCompaction(manifest([...l0(1), l1]), maxSources, QUIET_L0_RUNS)).toBeUndefined();
  });

  it("merges four L0 runs with only the L1 runs they overlap", () => {
    const l1 = [run("l1/a.sst", 100, "a", "b"), run("l1/b.sst", 100, "d", "e"), run("l1/c.sst", 100, "x", "z")];
    const plan = merge([...l0(4), ...l1], maxSources);
    expect(paths(plan)).toEqual([...l0(4).map((r) => r.path), "l1/b.sst"]);
    expect(plan?.outputLevel).toBe(1);
    expect(plan?.bottom).toBe(true);
  });

  it("is a bottom merge only when no deeper run overlaps the inputs", () => {
    const l1 = run("l1/a.sst", 100, "c", "d");
    expect(merge([...l0(4), l1, run("l2/a.sst", 900, "x", "z")], maxSources)?.bottom).toBe(true);
    expect(merge([...l0(4), l1, run("l2/a.sst", 900, "e", "g")], maxSources)?.bottom).toBe(false);
    expect(merge([...l0(4), l1, run("l2/a.sst", 900)], maxSources)?.bottom).toBe(false);
  });

  it("pushes the oversized level's run with the least overlap below it", () => {
    const runs = [
      run("l1/a.sst", 24 * MiB, "a", "f"),
      run("l1/b.sst", 24 * MiB, "g", "m"),
      run("l2/a.sst", 200 * MiB, "a", "c"),
      run("l2/b.sst", 4 * MiB, "h", "i"),
      run("l2/c.sst", 4 * MiB, "j", "k"),
    ];
    const plan = merge(runs, maxSources);
    expect(paths(plan)).toEqual(["l1/b.sst", "l2/b.sst", "l2/c.sst"]);
    expect(plan?.outputLevel).toBe(2);
    expect(planCompaction(manifest(runs.slice(1)), maxSources)).toBeUndefined();
  });

  it("reads each L0 run as a source of its own and the L1 runs it overlaps as one, newest first", () => {
    const l1 = [run("l1/a.sst", 100, "a", "b"), run("l1/b.sst", 100, "c", "d"), run("l1/c.sst", 100, "e", "z")];
    const plan = merge([...l0(4), ...l1], maxSources);
    expect(plan?.sources.map((s) => s.map((r) => r.path))).toEqual([
      ...l0(4).map((r) => [r.path]),
      ["l1/b.sst", "l1/c.sst"],
    ]);
    expect(paths(plan)).toEqual(plan?.sources.flat().map((r) => r.path));
  });

  it.each([49, 17])("takes the oldest L0 runs, so a step reads at most %i sources", (maxSources) => {
    const runs = [...l0(53), run("l1/a.sst", 100, "a", "z")];
    const plan = merge(runs, maxSources)!;
    const taken = maxSources - 1;
    expect(plan.sources).toHaveLength(maxSources);
    expect(plan.sources.slice(0, taken).map((s) => s.map((r) => r.path))).toEqual(l0(53).slice(53 - taken).map((r) => [r.path]));
    expect(plan.sources[taken]!.map((r) => r.path)).toEqual(["l1/a.sst"]);
    // The newest stay in L0, in front of the step's output.
    const after = replaceRuns(runs, paths(plan)!, [run("l1/c9.0.sst", 100, "a", "z")]);
    expect(after.map((r) => r.path)).toEqual([...l0(53 - taken).map((r) => r.path), "l1/c9.0.sst"]);
  });

  it("reads the pushed run as one source and the runs it overlaps below as another", () => {
    const runs = [run("l1/a.sst", 60 * MiB, "a", "f"), run("l2/a.sst", 4 * MiB, "a", "c"), run("l2/b.sst", 4 * MiB, "d", "e"), run("l2/c.sst", 4 * MiB, "x", "z")];
    expect(merge(runs, maxSources)?.sources.map((s) => s.map((r) => r.path))).toEqual([["l1/a.sst"], ["l2/a.sst", "l2/b.sst"]]);
    expect(merge([run("l1/a.sst", 60 * MiB, "a", "f")], maxSources)?.sources.map((s) => s.map((r) => r.path))).toEqual([["l1/a.sst"]]);
  });

  it("compacts the level furthest over its target first", () => {
    const l1 = [run("l1/a.sst", 60 * MiB, "a", "b"), run("l1/b.sst", 60 * MiB, "c", "f")];
    expect(merge([...l0(4), ...l1], maxSources)?.outputLevel).toBe(2);
    expect(merge([...l0(16), ...l1], maxSources)?.outputLevel).toBe(1);
  });

  describe("once the levels are in shape, rewrites a run that holds back a mark", () => {
    // A range delete over [m, n) in the record at seq 7.
    const marks: Marks = [{ start: enc.encode("m"), endExclusive: enc.encode("n"), through: asSeq(6), at: asSeq(7) }];
    const plan = (runs: RunMeta[]) => merge(runs, maxSources, marks);

    it("rewrites a level's run alone, in its level", () => {
      const step = plan([at(run("l1/a.sst", 100, "a", "f"), 0), at(run("l2/a.sst", 100, "a", "c"), 0), at(run("l2/b.sst", 100, "k", "p"), 6)]);
      expect(step?.sources.map((s) => s.map((r) => r.path))).toEqual([["l2/b.sst"]]);
      expect(step?.outputLevel).toBe(2);
    });

    it("leaves a run that absorbed the mark or does not reach it", () => {
      expect(plan([at(run("l2/b.sst", 100, "k", "p"), 7), at(run("l2/c.sst", 100, "n", "p"), 0), at(run("l1/a.sst", 100, "a", "lz"), 0)])).toBeUndefined();
      expect(planCompaction(manifest([at(run("l2/b.sst", 100, "k", "p"), 0)]), maxSources)).toBeUndefined();
    });

    it("takes the L0 step for an L0 run, however few", () => {
      const step = plan([at(run("l0/2.sst", 100, "x", "z"), 7), at(run("l0/1.sst", 100, "l", "m"), 5), at(run("l1/a.sst", 100, "a", "z"), 7)]);
      expect(paths(step)).toEqual(["l0/2.sst", "l0/1.sst", "l1/a.sst"]);
      expect(step?.outputLevel).toBe(1);
    });

    it("comes after a level over its target", () => {
      expect(paths(plan([at(run("l1/a.sst", 60 * MiB, "a", "f"), 7), at(run("l2/b.sst", 4 * MiB, "k", "p"), 0)]))).toEqual(["l1/a.sst"]);
    });

    it("ends: each step's output absorbs every mark, so the next plan is undefined", () => {
      let runs = [at(run("l0/1.sst", 100, "l", "m"), 0), at(run("l1/a.sst", 100, "a", "z"), 0), at(run("l2/a.sst", 100, "l", "q"), 0)];
      let steps = 0;
      for (let step = plan(runs); step; step = plan(runs)) {
        runs = replaceRuns(runs, step.inputs.map((r) => r.path), [at(run(`l${step.outputLevel}/c${++steps}.sst`, 100, "a", "z"), 7)]);
        expect(steps).toBeLessThan(10);
      }
      expect(steps).toBe(2);
    });
  });

  describe("drops the runs a range delete covers, before any merge", () => {
    // A range delete of every row, in the record at seq 9.
    const all: Marks = [{ start: new Uint8Array(0), through: asSeq(8), at: asSeq(9) }];
    // A range delete over [m, n) in the record at seq 7.
    const some: Marks = [{ start: enc.encode("m"), endExclusive: enc.encode("n"), through: asSeq(6), at: asSeq(7) }];
    const plan = (runs: RunMeta[], marks: Marks) => planCompaction(manifest(runs, marks), maxSources);

    it("drops the covered L0 runs where four L0 runs would merge, and leaves the run flushed after the delete", () => {
      const [newest, ...older] = l0(4).map((r, i) => at(r, 9 - i));
      const runs = [newest!, ...older, at(run("l1/a.sst", 100, "a", "z"), 5)];
      expect(plan(runs, all)).toEqual({ kind: "drop", inputs: runs.slice(1) });
      expect(plan(replaceRuns(runs, paths(plan(runs, all))!, []), all)).toBeUndefined();
    });

    it("drops a covered run of a deep level, where a mark step would rewrite it", () => {
      const covered = at(run("l2/b.sst", 100, "m", "mz"), 6);
      const runs = [at(run("l1/a.sst", 100, "a", "f"), 0), at(run("l2/a.sst", 100, "a", "c"), 0), covered, at(run("l2/c.sst", 100, "n", "p"), 0)];
      expect(plan(runs, some)).toEqual({ kind: "drop", inputs: [covered] });
    });

    it("keeps a run whose marksThrough is past the mark's through: it may hold a version the delete does not cover", () => {
      // The delete asked for `through` 3, so a version at seq 4 or 5 of this run outlives it.
      const early: Marks = [{ ...some[0]!, through: asSeq(3) }];
      const rewritten = plan([at(run("l1/a.sst", 100, "m", "mz"), 5)], early);
      expect(rewritten?.kind).toBe("merge");
      expect(paths(rewritten)).toEqual(["l1/a.sst"]);
      // Written with the delete applied.
      expect(plan([at(run("l1/a.sst", 100, "m", "mz"), 7)], some)).toBeUndefined();
    });

    it("keeps a run that reaches past the delete's range, and a run with no key range", () => {
      for (const [smallest, largest] of [["l", "mz"], ["m", "n"]] as const) {
        expect(plan([at(run("l1/a.sst", 100, smallest, largest), 6)], some)?.kind).toBe("merge");
      }
      expect(plan([at(run("l1/a.sst", 100), 0)], all)).toBeUndefined();
    });
  });
});

describe("replaceRuns", () => {
  it("keeps L0 order, then sorts each level by key", () => {
    const runs = [run("l0/2.sst", 1, "a", "z"), run("l0/1.sst", 1, "a", "z"), run("l1/b.sst", 1, "m", "n"), run("l2/a.sst", 1, "a", "b")];
    const out = replaceRuns(runs, ["l0/1.sst"], [run("l1/a.sst", 1, "c", "d"), run("l1/c.sst", 1, "x", "y")]);
    expect(out.map((r) => r.path)).toEqual(["l0/2.sst", "l1/a.sst", "l1/b.sst", "l1/c.sst", "l2/a.sst"]);
  });
});

const NAME = "levels";

function wipe(): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(`opfs-lsm-wal/${NAME}`);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();
  });
}

describe("bottom compaction", () => {
  beforeEach(async () => {
    __resetMemoryFsForTests(NAME);
    await wipe();
  });
  afterEach(() => __resetMemoryFsForTests(NAME));

  it("leaves no tombstone on disk and deleted keys stay deleted", async () => {
    const fs = new MemoryFs();
    const db = await openHarnessDb({
      name: NAME,
      fs,
      maxWalBytes: 2 ** 40,
    });
    await db.put(enc.encode("a"), enc.encode("1"));
    await db.put(enc.encode("b"), enc.encode("1"));
    await ingest(db);
    for (let i = 0; i < 3; i++) {
      await db.delete(enc.encode("a"));
      await ingest(db);
    }
    const runs = (await loadLatestGeneration(fs))!.runs;
    expect(runs).toHaveLength(1);
    const file = (await fs.read(runs[0]!.path, 0, 1 << 30))!;
    expect(runs[0]!.bytes).toBe(file.byteLength);
    const entries = decodeSst(file);
    expect(entries.map((e) => e.kind)).toEqual(["put"]);
    expect(await db.get(enc.encode("a"))).toBeUndefined();
    expect(new TextDecoder().decode((await db.get(enc.encode("b")))!)).toBe("1");
    await db.close();
  });

  it("keeps a tombstone that a deeper run still shadows, so the deleted key stays deleted", async () => {
    const fs = new MemoryFs();
    const db = await openHarnessDb({ name: NAME, fs });
    // Past the 40 MiB budget of L1, so its first run, which holds "a", moves down to L2.
    await db.put(enc.encode("a"), enc.encode("1"));
    const value = new Uint8Array(1 << 20);
    for (let i = 0; i < 44; i++) await db.put(enc.encode(`b${String(i).padStart(2, "0")}`), value);
    await ingest(db);
    const holdsA = (runs: readonly RunMeta[], level: string) =>
      runs.filter((r) => r.path.startsWith(level) && r.range && dec.decode(r.range.smallest) <= "a" && dec.decode(r.range.largest) >= "a");
    expect(holdsA((await loadLatestGeneration(fs))!.runs, "l2/")).toHaveLength(1);

    // Four L0 runs make an L0 step into L1, with the L2 run of "a" below it: not a bottom merge.
    for (let i = 0; i < 4; i++) {
      await db.delete(enc.encode("a"));
      await ingest(db);
    }
    const runs = (await loadLatestGeneration(fs))!.runs;
    expect(runs.filter((r) => r.path.startsWith("l0/"))).toEqual([]);
    expect(holdsA(runs, "l2/")).toHaveLength(1);
    expect(await db.get(enc.encode("a"))).toBeUndefined();
    expect(await db.count({ endExclusive: enc.encode("b") })).toBe(0);
    await db.close();
  });
});
