/**
 * Compaction merge (newest-first sources) preserves per-key visibility.
 * Mirrors pointGetSst (newest level first) and the merge session's pick
 * (the smallest head key; on a tie the earlier, newer source).
 *
 * Tombstones: a merge drops a winning delete only when no run below its
 * output overlaps its inputs, so no older version of the key comes back.
 *
 * Range deletes: a merge drops a winner the base manifest's marks cover,
 * and its output claims the base manifest's marks only. Every reader at or
 * past the install, whose marks join the base's and any later ones and
 * retire what no run can still hold, reads what it read before.
 *
 * Large puts: a merge judges a large put as it judges a put, and an output
 * run's references are exactly the large puts it holds.
 *
 * Sync: latestSstEntry walks levels newest-first; the merge session and its
 * TypeScript oracle keep the earlier source on a tie (`a < b` in engine/merge.ts,
 * `< 0` in tests/oracle/merge-ts.ts); compact.ts passes `plan.bottom` as
 * `dropTombstones`, and levels.ts sets it only when no deeper run overlaps.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

type Entry = { kind: "put"; value: number } | { kind: "del" } | undefined;

/** One SST run: map key → put/del. Keys are "a"|"b". */
type Run = Record<string, Entry>;

const KEYS = ["a", "b"] as const;

function layerGet(runsNewestFirst: readonly Run[], key: string): Entry {
  for (const run of runsNewestFirst) {
    const e = run[key];
    if (e !== undefined) return e;
  }
  return undefined;
}

/**
 * The merge session: each source's head is its smallest unmerged key. A
 * later source takes the pick over when `takesOver(cmp)` holds; the key goes
 * out once and every source at that key moves on.
 */
function sessionMerge(runsNewestFirst: readonly Run[], takesOver: (cmp: number) => boolean): Run {
  const heads = runsNewestFirst.map((run) => KEYS.filter((k) => run[k] !== undefined));
  const out: Run = {};
  for (;;) {
    let winner = -1;
    for (const [s, keys] of heads.entries()) {
      const key = keys[0];
      if (key !== undefined && (winner < 0 || takesOver(key.localeCompare(heads[winner]![0]!)))) winner = s;
    }
    if (winner < 0) return out;
    const key = heads[winner]![0]!;
    out[key] = runsNewestFirst[winner]![key];
    for (const keys of heads) if (keys[0] === key) keys.shift();
  }
}

/** Only a smaller key takes over, so a tie stays with the newer source. */
const mergeCorrect = (runs: readonly Run[]) => sessionMerge(runs, (cmp) => cmp < 0);

/** Broken: a tie hands the key to the older source, losing newer puts. */
const mergeBroken = (runs: readonly Run[]) => sessionMerge(runs, (cmp) => cmp <= 0);

function newestFirstInSource(): boolean {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const read = (rel: string) => fs.readFileSync(path.resolve(here, rel), "utf8");
  const merge = read("../../src/store/read.ts");
  const session = read("../../tests/oracle/merge-ts.ts");
  const engine = read("../../engine/merge.ts");
  // latestSstEntry: for (const level of levels), levels are newest-first
  // merge-ts.ts: for (const s of this.sources) ... compareBytes(e.key, entry.key) < 0
  // engine/merge.ts: order == 0 && a < b
  return (
    /function latestSstEntry[\s\S]*?for\s*\(\s*const\s+level\s+of\s+levels\s*\)/.test(merge) &&
    /for\s*\(\s*const\s+s\s+of\s+this\.sources\s*\)\s*\{\s*const\s+e\s*=\s*s\.settled\(\);[^}]*?compareBytes\(\s*e\.key\s*,\s*entry\.key\s*\)\s*<\s*0\s*\)/.test(
      session,
    ) &&
    /order\s*<\s*0\s*\|\|\s*\(\s*order\s*==\s*0\s*&&\s*a\s*<\s*b\s*\)/.test(engine)
  );
}

function mergeFn(): (runs: readonly Run[]) => Run {
  return newestFirstInSource() ? mergeCorrect : mergeBroken;
}

/** All small run lists: 0–3 runs, each key miss/put1/put2/del. */
const CELL: Entry[] = [
  undefined,
  { kind: "put", value: 1 },
  { kind: "put", value: 2 },
  { kind: "del" },
];

function* allRuns(maxRuns: number): Generator<Run[]> {
  function* rec(n: number, acc: Run[]): Generator<Run[]> {
    if (n === 0) {
      yield acc;
      return;
    }
    for (const a of CELL) {
      for (const b of CELL) {
        const run: Run = {};
        if (a !== undefined) run.a = a;
        if (b !== undefined) run.b = b;
        yield* rec(n - 1, [...acc, run]);
      }
    }
  }
  for (let n = 0; n <= maxRuns; n++) yield* rec(n, []);
}

let cases = 0;
const merge = mergeFn();

for (const runs of allRuns(2)) {
  cases++;
  const merged = merge(runs);
  for (const key of KEYS) {
    const before = layerGet(runs, key);
    const after = merged[key];
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      console.error("FAIL CompactPreserve");
      console.error(`key=${key} before=${JSON.stringify(before)} after=${JSON.stringify(after)}`);
      console.error(`runs=${JSON.stringify(runs)}`);
      console.error(
        "\nHarm: compaction / SST merge drops or resurrects a key — reads disagree before vs after compact.",
      );
      process.exit(1);
    }
  }
}

// --- Tombstones. A run below the output keeps older versions the merge
// never reads. A merge drops a winning delete only when it is a bottom
// merge: no run below it overlaps the key span of its inputs.

const visible = (e: Entry) => (e?.kind === "put" ? e.value : undefined);

function tombstoneCounterexample(drop: (bottom: boolean) => boolean): string | undefined {
  for (const runs of allRuns(2)) {
    const span = KEYS.filter((k) => runs.some((r) => r[k] !== undefined));
    const merged = mergeCorrect(runs);
    for (const [below] of allRuns(1)) {
      if (!below) continue;
      const bottom = !KEYS.some((k) => below[k] !== undefined && k >= span[0]! && k <= span.at(-1)!);
      const out: Run = {};
      for (const k of KEYS) {
        const e = merged[k];
        if (e !== undefined && !(e.kind === "del" && drop(bottom))) out[k] = e;
      }
      for (const k of KEYS) {
        const before = visible(layerGet([...runs, below], k));
        const after = visible(layerGet([out, below], k));
        if (before !== after) return `key=${k} runs=${JSON.stringify(runs)} below=${JSON.stringify(below)} before=${before} after=${after}`;
      }
      if (drop === dropAtBottom) cases++;
    }
  }
  return undefined;
}

const dropAtBottom = (bottom: boolean) => bottom;
const tombstoneBug = tombstoneCounterexample(dropAtBottom);
if (tombstoneBug) {
  console.error(`FAIL CompactPreserve (tombstones): ${tombstoneBug}`);
  process.exit(1);
}
if (!tombstoneCounterexample(() => true)) {
  console.error("FAIL CompactPreserve (tombstones): broken variant not caught: a merge with a run below it drops a delete");
  process.exit(1);
}
console.log("  broken variant caught: a merge with a run below it drops a delete");

// --- Range deletes.
//
// One key, three versions: two merge inputs and an older run the merge does
// not take, seqs 1 (below) to 3 (newest). The base manifest's `through` is 3
// and its mark covers seqs up to `base`. A flush between the merge and its
// install adds a later mark (at 4) covering seqs up to `late`. The merge
// drops a winner its base mark covers; its output claims `marksThrough`; the
// install joins both marks and retires the mark once every run holding the
// key claims its `at`. Every read at or past the install must agree with a
// read of the inputs under both marks. Per-key marks retire at least as
// eagerly as key ranges, which overlap more runs.

type Held = { readonly v: Entry; readonly seq: number; readonly marksThrough: number };

const BASE_THROUGH = 3;
const LATE_AT = 4;
const VERSIONS: Entry[] = [undefined, { kind: "put", value: 1 }, { kind: "del" }];

/** A read under a mark of `through` (0: none): the newest version, unless it is a delete or covered. */
function readUnder(runs: readonly Held[], through: number): number | undefined {
  const newest = runs.find((r) => r.v !== undefined);
  return newest?.v?.kind === "put" && newest.seq > through ? newest.v.value : undefined;
}

type MergeRule = (winner: Held, base: number, bottom: boolean) => Entry;

/** engine/merge.ts `nextKey`: a winner the base mark covers is gone; a delete drops at the bottom. */
const markCorrect: MergeRule = (w, base, bottom) => (w.seq <= base ? undefined : bottom && w.v?.kind === "del" ? undefined : w.v);
/** Broken: covers one seq past the mark, so a live winner is dropped and the older version comes back. */
const markOneTooHigh: MergeRule = (w, base, bottom) => (w.seq <= base + 1 ? undefined : markCorrect(w, base, bottom));

function marksCounterexample(rule: MergeRule, claim: number): string | undefined {
  for (const v0 of VERSIONS) {
    for (const v1 of VERSIONS) {
      for (const vb of VERSIONS) {
        for (const base of [0, 1, 2]) {
          for (const late of [0, 1, 2, 3]) {
            for (const belowThrough of [0, BASE_THROUGH]) {
              // A run that claims the base mark holds no version it covers.
              if (belowThrough >= BASE_THROUGH && vb !== undefined && base >= 1) continue;
              const inputs: Held[] = [
                { v: v0, seq: 3, marksThrough: 0 },
                { v: v1, seq: 2, marksThrough: 0 },
              ];
              const below: Held = { v: vb, seq: 1, marksThrough: belowThrough };
              const winner = inputs.find((r) => r.v !== undefined);
              const out = winner && { v: rule(winner, base, vb === undefined), seq: winner.seq, marksThrough: claim };
              // the larger through judges the key, with its at.
              const piece = late > base ? { through: late, at: LATE_AT } : { through: base, at: base > 0 ? BASE_THROUGH : 0 };
              const after = [...(out?.v ? [out] : []), below];
              const blocked = after.some((r) => r.v !== undefined && r.marksThrough < piece.at);
              const retired = blocked ? piece.through : 0;
              const before = readUnder([...inputs, below], piece.through);
              const got = readUnder(after, retired);
              if (before !== got) {
                return `versions=${JSON.stringify([v0, v1, vb])} base=${base} late=${late} below.marksThrough=${belowThrough} before=${before} after=${got}`;
              }
              if (rule === markCorrect && claim === BASE_THROUGH) cases++;
            }
          }
        }
      }
    }
  }
  return undefined;
}

const marksBug = marksCounterexample(markCorrect, BASE_THROUGH);
if (marksBug) {
  console.error(`FAIL CompactPreserve (range deletes): ${marksBug}`);
  process.exit(1);
}
for (const [name, rule, claim] of [
  ["a merge drops a winner one seq past its mark", markOneTooHigh, BASE_THROUGH],
  ["an output claims a mark the merge never saw", markCorrect, LATE_AT],
] as const) {
  if (!marksCounterexample(rule, claim)) {
    console.error(`FAIL CompactPreserve (range deletes): broken variant not caught: ${name}`);
    process.exit(1);
  }
  console.log(`  broken variant caught: ${name}`);
}

/** Both merge sessions drop a covered winner before anything else, and an output claims the base manifest's through. */
function appliesMarksInSource(): boolean {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const read = (rel: string) => fs.readFileSync(path.resolve(here, rel), "utf8");
  const engine = read("../../engine/merge.ts");
  const session = read("../../tests/oracle/merge-ts.ts");
  const compact = read("../../src/host/compact.ts");
  return (
    /if\s*\(\s*this\.covered\(key,\s*keyLen,\s*winner\.seq\)\s*\)\s*\{\s*this\.retire\(w\);\s*return\s+0;\s*\}\s*const\s+put\s*=\s*winner\.tag\s*!=\s*TAG_DEL;\s*if\s*\(\s*put\s*\|\|\s*!this\.dropTombstones\s*\)/.test(engine) &&
    // A key is in a mark from its start up to its end exclusive, and the highest `through` of those marks judges it.
    /compareBytes\(marks \+ start, end - start, key, keyLen\) <= 0 &&\s*\(!hasEnd \|\| compareBytes\(key, keyLen, stop, stopLen\) < 0\)\s*\)\s*\{[^}]*through = max\(through, load<u64>\(marks \+ next\)\);\s*\}[\s\S]*?return\s+through\s*>\s*0\s*&&\s*seq\s*<=\s*through;/.test(engine) &&
    /private\s+emit\(e:\s*SstEntry\):\s*void\s*\{\s*const\s+through\s*=\s*throughAt\(\s*this\.marks\s*,\s*e\.key\s*\);\s*if\s*\(\s*through\s*>\s*0\s*&&\s*e\.seq\s*<=\s*through\s*\)\s*return;/.test(session) &&
    /marksThrough:\s*base\.through\s*\}/.test(compact)
  );
}
if (!appliesMarksInSource()) {
  console.error("FAIL CompactPreserve — engine/merge.ts / merge-ts.ts / compact.ts no longer drop a covered winner first and claim base.through");
  process.exit(1);
}

/** A merge drops a delete only when its plan is bottom: no deeper run overlaps the inputs. */
function dropsTombstonesAtBottomInSource(): boolean {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const read = (rel: string) => fs.readFileSync(path.resolve(here, rel), "utf8");
  return (
    /dropTombstones:\s*plan\.bottom\s*[,}]/.test(read("../../src/host/compact.ts")) &&
    // The range is of every input, and the runs it is held against are every run that is no input and not above the output.
    /const\s+range\s*=\s*span\(inputs\);\s*const\s+(\w+)\s*=\s*runs\.filter\(\(r\)\s*=>\s*r\.level\s*>=?\s*outputLevel\s*&&\s*!inputs\.includes\(r\)\);[\s\S]*?bottom:\s*!\1\.some\(\(r\)\s*=>\s*overlaps\(r\.range,\s*range\)\)/.test(
      read("../../src/store/levels.ts"),
    ) &&
    /const put = winner\.tag != TAG_DEL;\s*if \(put \|\| !this\.dropTombstones\)/.test(read("../../engine/merge.ts")) &&
    /if \(e\.kind === "del" && this\.dropTombstones\)/.test(read("../../tests/oracle/merge-ts.ts"))
  );
}
if (!dropsTombstonesAtBottomInSource()) {
  console.error("FAIL CompactPreserve — compact.ts / levels.ts / engine/merge.ts / merge-ts.ts no longer drop a delete only in a bottom merge");
  process.exit(1);
}

// --- Large puts (design.md, "Large values"). A large put's bytes are stored
// apart, under a reference its run lists. A merge judges it as it judges a
// put, and an output run lists exactly the large puts it holds: with one
// reference too few, garbage collection frees a value a read still reaches,
// and with one too many the value is never freed.

type Kind = "put" | "large" | "del";
type Ver = { readonly kind: Kind; readonly seq: number };
type RefRule = (inputs: readonly (Ver | undefined)[], out: Ver | undefined) => number[];

/** engine/sst.ts `Writer.push`: a reference joins the run's list when its record is written. */
const refsOfOutput: RefRule = (_inputs, out) => (out?.kind === "large" ? [out.seq] : []);
/** Broken: listed when a source reads the record, so a shadowed or covered version stays listed. */
const refsOfInputs: RefRule = (inputs) => inputs.flatMap((v) => (v?.kind === "large" ? [v.seq] : []));
/** Broken: listed only for the newest source's records. */
const refsOfNewest: RefRule = (inputs, out) => (out?.kind === "large" && out === inputs[0] ? [out.seq] : []);

function largeCounterexample(isPut: (kind: Kind) => boolean, refs: RefRule): string | undefined {
  const kinds: (Kind | undefined)[] = [undefined, "put", "large", "del"];
  for (const k0 of kinds) {
    for (const k1 of kinds) {
      for (const base of [0, 2, 3]) {
        for (const bottom of [true, false]) {
          const inputs = [k0 && { kind: k0, seq: 3 }, k1 && { kind: k1, seq: 2 }];
          const winner = inputs.find((v) => v !== undefined);
          // engine/merge.ts `nextKey`: a covered winner is gone, and a delete drops at the bottom.
          const out = winner && winner.seq > base && (isPut(winner.kind) || !bottom) ? winner : undefined;
          const before = winner && winner.kind !== "del" && winner.seq > base ? winner.seq : undefined;
          const after = out && out.kind !== "del" ? out.seq : undefined;
          const state = `inputs=${JSON.stringify(inputs)} base=${base} bottom=${bottom}`;
          if (before !== after) return `${state} read before=${before} after=${after}`;
          const listed = JSON.stringify(refs(inputs, out));
          const held = JSON.stringify(out?.kind === "large" ? [out.seq] : []);
          if (listed !== held) return `${state} references listed=${listed} held=${held}`;
          if (refs === refsOfOutput) cases++;
        }
      }
    }
  }
  return undefined;
}

const notDelete = (kind: Kind) => kind !== "del";
const largeBug = largeCounterexample(notDelete, refsOfOutput);
if (largeBug) {
  console.error(`FAIL CompactPreserve (large puts): ${largeBug}`);
  process.exit(1);
}
for (const [name, isPut, refs] of [
  ["a bottom merge drops a large put as it drops a delete", (kind: Kind) => kind === "put", refsOfOutput],
  ["an output lists the reference of a version it dropped", notDelete, refsOfInputs],
  ["an output lists no reference for a large put of an older source", notDelete, refsOfNewest],
] as const) {
  if (!largeCounterexample(isPut, refs)) {
    console.error(`FAIL CompactPreserve (large puts): broken variant not caught: ${name}`);
    process.exit(1);
  }
  console.log(`  broken variant caught: ${name}`);
}

/** Both sessions carry a winner's tag to the writer, which lists a large put's reference as it writes the record. */
function listsReferencesInSource(): boolean {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const read = (rel: string) => fs.readFileSync(path.resolve(here, rel), "utf8");
  const writer = read("../../engine/sst.ts");
  return (
    /this\.writer\.push\(key, keyLen, winner\.value\.ptr, valueLen, winner\.seq, winner\.tag, this\.out\)/.test(read("../../engine/merge.ts")) &&
    /push\(key: usize[^)]*tag: u8, out: Bytes\): i32 \{[\s\S]*?store<u32>\(r, tag, 20\);[\s\S]*?if \(tag == TAG_LARGE\) \{\s*this\.refs\.pushU64\(seq\);\s*this\.refs\.pushU32\(load<u32>\(value\)\);\s*\}/.test(writer) &&
    /end\.refs\.swap\(this\.refs\);/.test(writer) &&
    /out\.push\(<u8>load<u32>\(r, 20\)\);/.test(writer) &&
    // The oracle encodes the entries it gathered for the output run, and lists the large ones among them.
    /refs: entryRefs\(sorted\)/.test(read("../../tests/oracle/sst-ref.ts"))
  );
}
if (!listsReferencesInSource()) {
  console.error("FAIL CompactPreserve — engine/merge.ts / engine/sst.ts / sst-ref.ts no longer list a run's references as its large puts are written");
  process.exit(1);
}

if (!newestFirstInSource()) {
  console.error(
    "FAIL CompactPreserve — read.ts / engine/merge.ts / tests/oracle/merge-ts.ts no longer newest-first get / newer source wins a tie",
  );
  process.exit(1);
}

console.log(
  `PASS CompactPreserve — ${cases} run lists and range delete layouts, newest-first latestSstEntry, newer-wins merge sessions, deletes dropped only in a bottom merge, covered winners dropped and only the base marks claimed, large puts judged as puts and listed exactly`,
);
