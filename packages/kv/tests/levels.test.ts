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
  // Sizes are set against the 40 MiB target of L4, 10 runs of TARGET_RUN_BYTES.
  const MiB = 2 ** 20;
  const sources = (plan: MergePlan | undefined) => plan?.sources.map((s) => s.map((r) => r.path));

  it("leaves fewer than four L0 runs alone", () => {
    expect(planCompaction(manifest([...l0(3), run("l4/c1.sst", 100, "a", "z")]), maxSources)).toBeUndefined();
  });

  it("merges two L0 runs of a quiet database, and leaves one alone", () => {
    const l4 = run("l4/c1.sst", 100, "a", "z");
    expect(paths(planCompaction(manifest([...l0(2), l4]), maxSources, QUIET_L0_RUNS))).toEqual(["l0/10.sst", "l0/9.sst", "l4/c1.sst"]);
    expect(planCompaction(manifest([...l0(1), l4]), maxSources, QUIET_L0_RUNS)).toBeUndefined();
  });

  it("merges four L0 runs with only the runs they overlap", () => {
    const l4 = [run("l4/a.sst", 100, "a", "b"), run("l4/b.sst", 100, "d", "e"), run("l4/c.sst", 100, "x", "z")];
    const plan = merge([...l0(4), ...l4], maxSources);
    expect(paths(plan)).toEqual([...l0(4).map((r) => r.path), "l4/b.sst"]);
    expect(plan?.outputLevel).toBe(4);
    expect(plan?.bottom).toBe(true);
  });

  it("is a bottom merge only when no deeper run overlaps the inputs", () => {
    const l4 = run("l4/a.sst", 100, "c", "d");
    expect(merge([...l0(4), l4, run("l5/a.sst", 900, "x", "z")], maxSources)?.bottom).toBe(true);
    expect(merge([...l0(4), l4, run("l5/a.sst", 900, "e", "g")], maxSources)?.bottom).toBe(false);
    expect(merge([...l0(4), l4, run("l5/a.sst", 900)], maxSources)?.bottom).toBe(false);
  });

  it("takes an L0 step down to L4 while all it reads fits the target of L4, however few bytes the new runs hold", () => {
    expect(merge(l0(4), maxSources)?.outputLevel).toBe(4);
    const levels = [run("l2/a.sst", 9 * MiB, "a", "z"), run("l4/a.sst", 30 * MiB, "a", "z")];
    expect(sources(merge([...l0(4), ...levels], maxSources))?.slice(4)).toEqual([["l2/a.sst"], ["l4/a.sst"]]);
  });

  describe("past the target of L4, takes an L0 step down while the next level holds no more than the step", () => {
    /** 32 MiB of new runs. Eight score 2, so a level of up to twice its target does not go first. */
    const l0 = (n: number) => Array.from({ length: n }, (_, i) => run(`l0/${10 - i}.sst`, (32 * MiB) / n, "c", "f"));

    it("stops above a level that holds more, and leaves that level's runs where they are", () => {
      const plan = merge([...l0(4), run("l3/a.sst", 33 * MiB, "a", "z"), run("l4/a.sst", MiB, "a", "z")], maxSources);
      expect(paths(plan)).toEqual(l0(4).map((r) => r.path));
      expect(plan?.outputLevel).toBe(2);
      expect(plan?.bottom).toBe(false);
    });

    it("counts what it took on the way", () => {
      const levels = [run("l2/a.sst", 4 * MiB, "a", "z"), run("l3/a.sst", 36 * MiB, "a", "z"), run("l4/a.sst", 73 * MiB, "a", "z")];
      const plan = merge([...l0(8), ...levels], maxSources);
      expect(sources(plan)?.slice(8)).toEqual([["l2/a.sst"], ["l3/a.sst"]]);
      expect(plan?.outputLevel).toBe(3);
    });

    it("counts only the runs it overlaps", () => {
      const l4 = [run("l4/a.sst", 35 * MiB, "a", "b"), run("l4/b.sst", 4 * MiB, "d", "e")];
      expect(merge([...l0(4), ...l4], maxSources)?.outputLevel).toBe(4);
    });

    it("takes L1 whatever it holds, so the output has a level to go to", () => {
      const plan = merge([...l0(8), run("l1/a.sst", 39 * MiB, "a", "z"), run("l2/a.sst", 72 * MiB, "a", "z")], maxSources);
      expect(sources(plan)?.slice(8)).toEqual([["l1/a.sst"]]);
      expect(plan?.outputLevel).toBe(1);
    });

    it("meets the runs a wider run it took overlaps, so no older version stays above the output", () => {
      const runs = [run("l1/a.sst", 100, "a", "z"), run("l2/a.sst", 100, "a", "b"), run("l2/b.sst", 100, "x", "z")];
      expect(sources(merge([...l0(4), ...runs], maxSources))?.slice(4)).toEqual([["l1/a.sst"], ["l2/a.sst", "l2/b.sst"]]);
    });
  });

  describe("once L0 has no step, moves the runs above L4 down to it", () => {
    it("moves one run a step, with the runs it overlaps, however many bytes those hold", () => {
      const runs = [run("l2/a.sst", 100, "a", "f"), run("l2/b.sst", 100, "g", "m"), run("l3/a.sst", 100, "a", "b"), run("l4/a.sst", 9000, "e", "h"), run("l4/b.sst", 9000, "i", "z")];
      const plan = merge([...l0(3), ...runs], maxSources);
      expect(sources(plan)).toEqual([["l2/a.sst"], ["l3/a.sst"], ["l4/a.sst"]]);
      expect(plan?.outputLevel).toBe(4);
    });

    it("ends with nothing in L1 to L3, and at most one L0 run in a quiet database", () => {
      const quiet = (runs: RunMeta[]) => planCompaction(manifest(runs), maxSources, QUIET_L0_RUNS) as MergePlan | undefined;
      let runs = [...l0(5), run("l1/a.sst", 9000, "a", "e"), run("l1/b.sst", 9000, "f", "z"), run("l2/a.sst", 90000, "a", "z"), run("l3/a.sst", 900000, "a", "z")];
      let steps = 0;
      for (let step = quiet(runs); step; step = quiet(runs)) {
        const { smallest, largest } = step.inputs.reduce(
          (a, { range }) => ({ smallest: dec.decode(range!.smallest) < a.smallest ? dec.decode(range!.smallest) : a.smallest, largest: dec.decode(range!.largest) > a.largest ? dec.decode(range!.largest) : a.largest }),
          { smallest: "~", largest: "" },
        );
        runs = replaceRuns(runs, step.inputs.map((r) => r.path), [run(`l${step.outputLevel}/o${++steps}.sst`, step.inputs.reduce((n, r) => n + r.bytes, 0), smallest, largest)]);
        expect(steps).toBeLessThan(10);
      }
      expect(runs.map((r) => r.level)).toEqual([4]);
    });
  });

  it("pushes the oversized level's run with the least overlap below it", () => {
    const runs = [
      run("l4/a.sst", 24 * MiB, "a", "f"),
      run("l4/b.sst", 24 * MiB, "g", "m"),
      run("l5/a.sst", 200 * MiB, "a", "c"),
      run("l5/b.sst", 4 * MiB, "h", "i"),
      run("l5/c.sst", 4 * MiB, "j", "k"),
    ];
    const plan = merge(runs, maxSources);
    expect(paths(plan)).toEqual(["l4/b.sst", "l5/b.sst", "l5/c.sst"]);
    expect(plan?.outputLevel).toBe(5);
    expect(planCompaction(manifest(runs.slice(1)), maxSources)).toBeUndefined();
  });

  it("gives each level above L4 the budget of L4, and pushes its runs straight there", () => {
    const l2 = Array.from({ length: 11 }, (_, i) => run(`l2/${i}.sst`, 4 * MiB, String.fromCharCode(97 + i)));
    const plan = merge([...l2, run("l3/a.sst", 4 * MiB, "a", "j"), run("l4/a.sst", 4 * MiB, "a", "j")], maxSources);
    expect(sources(plan)).toEqual([["l2/10.sst"]]);
    expect(plan?.outputLevel).toBe(4);
    // At its target, it empties from its first run on, as any level above L4.
    expect(sources(merge(l2.slice(1), maxSources))).toEqual([["l2/1.sst"]]);
  });

  it("reads each L0 run as a source of its own and the runs it overlaps in a level as one, newest first", () => {
    const l4 = [run("l4/a.sst", 100, "a", "b"), run("l4/b.sst", 100, "c", "d"), run("l4/c.sst", 100, "e", "z")];
    const plan = merge([...l0(4), ...l4], maxSources);
    expect(sources(plan)).toEqual([...l0(4).map((r) => [r.path]), ["l4/b.sst", "l4/c.sst"]]);
    expect(paths(plan)).toEqual(plan?.sources.flat().map((r) => r.path));
  });

  it.each([49, 17])("takes the oldest L0 runs, so a step reads at most %i sources", (maxSources) => {
    const levels = [1, 2, 3, 4].map((level) => run(`l${level}/a.sst`, 100, "a", "z"));
    const runs = [...l0(53), ...levels];
    const plan = merge(runs, maxSources)!;
    const taken = maxSources - 4;
    expect(sources(plan)).toEqual([...l0(53).slice(53 - taken).map((r) => [r.path]), ...levels.map((r) => [r.path])]);
    expect(plan.sources).toHaveLength(maxSources);
    // The newest stay in L0, in front of the step's output.
    const after = replaceRuns(runs, paths(plan)!, [run("l4/c9.0.sst", 100, "a", "z")]);
    expect(after.map((r) => r.path)).toEqual([...l0(53 - taken).map((r) => r.path), "l4/c9.0.sst"]);
  });

  it("reads the pushed run as one source and the runs it overlaps below as another", () => {
    const runs = [run("l4/a.sst", 60 * MiB, "a", "f"), run("l5/a.sst", 4 * MiB, "a", "c"), run("l5/b.sst", 4 * MiB, "d", "e"), run("l5/c.sst", 4 * MiB, "x", "z")];
    expect(sources(merge(runs, maxSources))).toEqual([["l4/a.sst"], ["l5/a.sst", "l5/b.sst"]]);
    expect(sources(merge([run("l4/a.sst", 60 * MiB, "a", "f")], maxSources))).toEqual([["l4/a.sst"]]);
  });

  it("compacts the level furthest over its target first", () => {
    const l4 = [run("l4/a.sst", 60 * MiB, "a", "b"), run("l4/b.sst", 60 * MiB, "c", "f")];
    expect(merge([...l0(4), ...l4], maxSources)?.outputLevel).toBe(5);
    expect(merge([...l0(16), ...l4], maxSources)?.outputLevel).toBe(3);
  });

  it("serves an L0 over half full before a level above L4, however large, so a flush never waits for that level to empty", () => {
    const l3 = run("l3/a.sst", 2000 * MiB, "a", "z");
    expect(merge([...l0(24), l3], maxSources)?.inputs).toEqual([l3]);
    expect(paths(merge([...l0(25), l3], maxSources))).toEqual(l0(25).map((r) => r.path));
    // L4 still goes first, or it would grow past its target.
    expect(merge([...l0(25), run("l4/a.sst", 2000 * MiB, "a", "z")], maxSources)?.outputLevel).toBe(5);
  });

  describe("once the levels are in shape, rewrites a run that holds back a mark", () => {
    // A range delete over [m, n) in the record at seq 7.
    const marks: Marks = [{ start: enc.encode("m"), endExclusive: enc.encode("n"), through: asSeq(6), at: asSeq(7) }];
    const plan = (runs: RunMeta[]) => merge(runs, maxSources, marks);

    it("rewrites a level's run alone, in its level", () => {
      const step = plan([at(run("l4/a.sst", 100, "a", "f"), 0), at(run("l5/a.sst", 100, "a", "c"), 0), at(run("l5/b.sst", 100, "k", "p"), 6)]);
      expect(step?.sources.map((s) => s.map((r) => r.path))).toEqual([["l5/b.sst"]]);
      expect(step?.outputLevel).toBe(5);
    });

    it("leaves a run that absorbed the mark or does not reach it", () => {
      expect(plan([at(run("l5/b.sst", 100, "k", "p"), 7), at(run("l5/c.sst", 100, "n", "p"), 0), at(run("l4/a.sst", 100, "a", "lz"), 0)])).toBeUndefined();
      expect(planCompaction(manifest([at(run("l5/b.sst", 100, "k", "p"), 0)]), maxSources)).toBeUndefined();
    });

    it("takes the L0 step for an L0 run, however few", () => {
      const step = plan([at(run("l0/2.sst", 100, "x", "z"), 7), at(run("l0/1.sst", 100, "l", "m"), 5), at(run("l4/a.sst", 100, "a", "z"), 7)]);
      expect(paths(step)).toEqual(["l0/2.sst", "l0/1.sst", "l4/a.sst"]);
      expect(step?.outputLevel).toBe(4);
    });

    it("comes after a level over its target", () => {
      expect(paths(plan([at(run("l4/a.sst", 60 * MiB, "a", "f"), 7), at(run("l5/b.sst", 4 * MiB, "k", "p"), 0)]))).toEqual(["l4/a.sst"]);
    });

    it("ends: each step's output absorbs every mark, so the next plan is undefined", () => {
      let runs = [at(run("l0/1.sst", 100, "l", "m"), 0), at(run("l4/a.sst", 100, "a", "z"), 0), at(run("l5/a.sst", 900, "l", "q"), 0)];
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
      const runs = [newest!, ...older, at(run("l4/a.sst", 100, "a", "z"), 5)];
      expect(plan(runs, all)).toEqual({ kind: "drop", inputs: runs.slice(1) });
      expect(plan(replaceRuns(runs, paths(plan(runs, all))!, []), all)).toBeUndefined();
    });

    it("drops a covered run of a deep level, where a mark step would rewrite it", () => {
      const covered = at(run("l5/b.sst", 100, "m", "mz"), 6);
      const runs = [at(run("l4/a.sst", 100, "a", "f"), 0), at(run("l5/a.sst", 100, "a", "c"), 0), covered, at(run("l5/c.sst", 100, "n", "p"), 0)];
      expect(plan(runs, some)).toEqual({ kind: "drop", inputs: [covered] });
    });

    it("keeps a run whose marksThrough is past the mark's through: it may hold a version the delete does not cover", () => {
      // The delete asked for `through` 3, so a version at seq 4 or 5 of this run outlives it.
      const early: Marks = [{ ...some[0]!, through: asSeq(3) }];
      const rewritten = plan([at(run("l4/a.sst", 100, "m", "mz"), 5)], early);
      expect(rewritten?.kind).toBe("merge");
      expect(paths(rewritten)).toEqual(["l4/a.sst"]);
      // Written with the delete applied.
      expect(plan([at(run("l4/a.sst", 100, "m", "mz"), 7)], some)).toBeUndefined();
    });

    it("keeps a run that reaches past the delete's range, and a run with no key range", () => {
      for (const [smallest, largest] of [["l", "mz"], ["m", "n"]] as const) {
        expect(plan([at(run("l4/a.sst", 100, smallest, largest), 6)], some)?.kind).toBe("merge");
      }
      expect(plan([at(run("l4/a.sst", 100), 0)], all)).toBeUndefined();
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
    // Past the 40 MiB budget of L4, so its first run, which holds "a", moves down to L5.
    await db.put(enc.encode("a"), enc.encode("1"));
    const value = new Uint8Array(1 << 20);
    for (let i = 0; i < 44; i++) await db.put(enc.encode(`b${String(i).padStart(2, "0")}`), value);
    await ingest(db);
    const holdsA = (runs: readonly RunMeta[], level: string) =>
      runs.filter((r) => r.path.startsWith(level) && r.range && dec.decode(r.range.smallest) <= "a" && dec.decode(r.range.largest) >= "a");
    expect(holdsA((await loadLatestGeneration(fs))!.runs, "l5/")).toHaveLength(1);

    // Four L0 runs make an L0 step into L4, with the L5 run of "a" below it: not a bottom merge.
    for (let i = 0; i < 4; i++) {
      await db.delete(enc.encode("a"));
      await ingest(db);
    }
    const runs = (await loadLatestGeneration(fs))!.runs;
    expect(runs.filter((r) => r.path.startsWith("l0/"))).toEqual([]);
    expect(holdsA(runs, "l5/")).toHaveLength(1);
    expect(await db.get(enc.encode("a"))).toBeUndefined();
    expect(await db.count({ endExclusive: enc.encode("b") })).toBe(0);
    await db.close();
  });
});
