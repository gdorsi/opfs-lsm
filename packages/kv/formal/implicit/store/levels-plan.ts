/**
 * LV1-LV5: the leveled layout that `planCompaction`, `replaceRuns` and
 * `retireMarks` keep, run for real over an abstract store.
 *
 * Each flush folds its waiting records with the real `foldRecords` into one
 * L0 run, as `ingestChunk` does (the L0 stop included). Each compaction step
 * asks the real `planCompaction`. A merge plan merges its sources newest
 * first as the merge session does (the newest version of a key wins, a winner
 * a mark of the base covers is dropped, a winning tombstone is dropped only
 * in a bottom plan) and cuts the output into runs of `cut` keys. A drop plan
 * has no output. The step installs as `installStep` does: real `replaceRuns`,
 * `marksThrough` of the base's `through`, real `retireMarks` against the new
 * runs. In race mode the next flush lands between a step's plan and its
 * install.
 *
 * After every flush and every step:
 *   LV1 Shape: L0 first, then each level from L1 in order, its runs sorted by
 *       smallest key and disjoint, and every run has a key range.
 *   LV2 Age: two runs that hold one key hold it at a lower seq in the run
 *       listed later, so manifest order is newest first for every key.
 *   LV3 Exact: reading each key through the manifest (first run that holds
 *       it, judged by the manifest's marks) gives the fold of the log up to
 *       `through`.
 * For every plan:
 *   LV4 Plan: a merge has at most `maxSources` sources, its inputs are the
 *       sources in manifest order, no run of the output level outside the
 *       inputs overlaps the inputs' span, and a bottom plan has no deeper run
 *       that holds a key of its inputs. A drop takes only runs of the
 *       manifest whose every version a mark of the manifest covers.
 * And from every state:
 *   LV5 Ends: steps reach a layout with no plan within 64 steps, and then L0
 *       is below the L0 stop, so a flush the stop held goes through, and L1
 *       to L3 hold no run. In a quiet database L0 then holds one run at most.
 *
 * Bound (exhaustive): every sequence of FORMAL_LEVELS_DEPTH (default 5)
 * single-op records over 3 keys (a put or a delete of each key, or a range
 * delete over each of the 6 key intervals), each flushed and compacted to a
 * fixpoint, and at the end to the fixpoint of a quiet database, and one
 * record less in a database that is quiet from the start; for maxSources 5
 * and 18, output runs of 1 or 2 keys, and entries of 16 MiB or 200 MiB (so
 * data reaches L5 or L6). The sequences start from an empty database, and
 * from one with a run in each of L1 to L4 at one record less. Race mode: 2 keys, every sequence of 5
 * records, each landing before or after the install of the step the previous
 * flush started. Then a fast-check property (evidence, not proof) over 6
 * keys, records of up to 3 ops, flushes that wait, steps that race a flush,
 * a database that is quiet between some records, and a host whose
 * maxSources changes between them (5, 18, 49), as when a host of a build
 * with a smaller budget compacts: only then can L0 hold more runs than one
 * step takes, so only the property reaches the case where taking the oldest
 * L0 runs matters.
 *
 * Must also catch 6 broken variants: a plan always bottom, an install that
 * appends outputs unsorted, outputs that claim the install's `through`
 * instead of the base's, an L0 step that takes the newest runs, a drop
 * of every run that holds a mark back, covered whole or not, and a merge
 * that writes past a level whose runs it leaves out.
 * FORMAL_LEVELS_SHOW=1 prints what catches each.
 *
 *   npx tsx formal/implicit/store/levels-plan.ts
 */
import fc from "fast-check";
import { compareBytes } from "../../../src/bytes.js";
import type { ResolvedOp } from "../../../src/check.js";
import { foldRecords } from "../../../src/store/fold.js";
import type { GenerationMeta, RunMeta } from "../../../src/store/generation.js";
import { planCompaction, QUIET_L0_RUNS, replaceRuns, type CompactionPlan, type MergePlan } from "../../../src/store/levels.js";
import { NO_MARKS, retireMarks, throughAt } from "../../../src/store/marks.js";
import type { WalRecord } from "../../../src/store/memtable.js";
import { asGeneration, asSeq, SEQ_ZERO } from "../../../src/seq.js";

type Version = { readonly seq: number; readonly kind: "put" | "del" };
type Content = ReadonlyMap<number, Version>;

type Op =
  | { readonly t: "put"; readonly k: number }
  | { readonly t: "del"; readonly k: number }
  | { readonly t: "dr"; readonly a: number; readonly b: number | undefined };

type Config = {
  readonly keys: number;
  readonly maxSources: number;
  readonly cut: number;
  readonly entryBytes: number;
  /** How many L0 runs start a step. */
  readonly l0Runs?: number | undefined;
};

const MiB = 1024 * 1024;
const STEP_CAP = 64;
/** A busy database, then a quiet one. */
const L0_RUNS = [undefined, QUIET_L0_RUNS] as const;
const keyOf = (k: number) => Uint8Array.of(0x61 + k);
const keyIndex = (key: Uint8Array) => key[0]! - 0x61;

/** The keys of each run, by run object: replaceRuns and planCompaction pass the objects through. */
const contents = new WeakMap<RunMeta, Content>();
let nextRun = 0;

function contentOf(run: RunMeta): Content {
  const c = contents.get(run);
  if (!c) throw new Error(`model: no content for ${run.path}`);
  return c;
}

function makeRun(level: number, content: Content, marksThrough: number, cfg: Config): RunMeta {
  const ks = [...content.keys()].sort((x, y) => x - y);
  const run: RunMeta = {
    path: `l${level}/r${nextRun++}.sst`,
    level,
    bytes: ks.length * cfg.entryBytes,
    range: { smallest: keyOf(ks[0]!), largest: keyOf(ks[ks.length - 1]!) },
    index: new Uint8Array(0),
    refs: new Uint8Array(0),
    marksThrough: asSeq(marksThrough),
  };
  contents.set(run, content);
  return run;
}

function withContent(run: RunMeta, from: RunMeta): RunMeta {
  contents.set(run, contentOf(from));
  return run;
}

function resolve(op: Op, seq: number): ResolvedOp {
  if (op.t === "put") return { type: "put", key: keyOf(op.k), value: Uint8Array.of(seq) } as ResolvedOp;
  if (op.t === "del") return { type: "del", key: keyOf(op.k) } as ResolvedOp;
  const start = op.a === 0 ? new Uint8Array(0) : keyOf(op.a);
  return {
    type: "deleteRange",
    start,
    ...(op.b === undefined ? {} : { endExclusive: keyOf(op.b) }),
    through: seq - 1,
  } as unknown as ResolvedOp;
}

/** The fold of `records` as a get reads it: the seq of each key's live put. */
function logical(records: readonly WalRecord[], keys: number): (number | undefined)[] {
  const rows = new Map<number, Version>();
  for (const r of records) {
    for (const op of r.ops) {
      if (op.type === "put") rows.set(keyIndex(op.key), { seq: r.seq, kind: "put" });
      else if (op.type === "del") rows.set(keyIndex(op.key), { seq: r.seq, kind: "del" });
      else if (op.type === "deleteRange") {
        for (const [k, v] of rows) {
          const key = keyOf(k);
          if (compareBytes(key, op.start) >= 0 && (!op.endExclusive || compareBytes(key, op.endExclusive) < 0) && v.seq <= op.through) rows.delete(k);
        }
      }
    }
  }
  return Array.from({ length: keys }, (_, k) => {
    const v = rows.get(k);
    return v?.kind === "put" ? v.seq : undefined;
  });
}

type State = {
  readonly meta: GenerationMeta;
  /** Every record of the log, in seq order. */
  readonly log: readonly WalRecord[];
  /** Records past `meta.through`, waiting for a flush. */
  readonly waiting: readonly WalRecord[];
};

const EMPTY: State = {
  meta: { generation: asGeneration(0), runs: [], through: SEQ_ZERO, marks: NO_MARKS },
  log: [],
  waiting: [],
};

class Violation extends Error {}

function fail(what: string, s: State, extra = ""): never {
  const runs = s.meta.runs.map((r) => `${r.path}@L${r.level}[${[...contentOf(r)].map(([k, v]) => `${k}:${v.kind}${v.seq}`).join(",")}] mt=${r.marksThrough}`);
  const marks = s.meta.marks.map((m) => `[${[...m.start]}..${m.endExclusive ? [...m.endExclusive] : "end"}) through ${m.through} at ${m.at}`);
  throw new Violation(`${what}\n  log: ${s.log.map((r) => `${r.seq}:${r.ops.map((o) => o.type).join("+")}`).join(" ")}\n  runs: ${runs.join(" | ")}\n  marks: ${marks.join("; ")}\n  ${extra}`);
}

function flush(s: State, cfg: Config): State {
  if (s.waiting.length === 0) return s;
  const l0Stop = cfg.maxSources - 1;
  if (s.meta.runs.filter((r) => r.level === 0).length >= l0Stop) return s;
  const folded = foldRecords(s.waiting);
  const last = s.waiting[s.waiting.length - 1]!.seq;
  // The encoder keeps the last write of each key.
  const content = new Map<number, Version>();
  for (const e of folded.entries) content.set(keyIndex(e.key), { seq: e.seq, kind: e.kind === "del" ? "del" : "put" });
  const runs = content.size > 0 ? [makeRun(0, content, last, cfg), ...s.meta.runs] : s.meta.runs;
  const meta: GenerationMeta = {
    generation: asGeneration(s.meta.generation + 1),
    runs,
    through: last,
    marks: retireMarks([...s.meta.marks, ...folded.marks], runs),
  };
  return { ...s, meta, waiting: [] };
}

function spanOf(runs: readonly RunMeta[]) {
  let lo: Uint8Array | undefined;
  let hi: Uint8Array | undefined;
  for (const r of runs) {
    if (!r.range) return undefined;
    if (!lo || compareBytes(r.range.smallest, lo) < 0) lo = r.range.smallest;
    if (!hi || compareBytes(r.range.largest, hi) > 0) hi = r.range.largest;
  }
  return lo && hi ? { lo, hi } : undefined;
}

function checkPlan(s: State, plan: CompactionPlan, cfg: Config): void {
  const { runs, marks } = s.meta;
  const order = plan.inputs.map((r) => runs.indexOf(r));
  if (order.some((i) => i < 0)) fail("LV4 Plan: an input is not in the manifest", s);
  if (order.some((i, j) => j > 0 && i <= order[j - 1]!)) fail("LV4 Plan: inputs out of manifest order", s);
  if (plan.kind === "drop") {
    for (const r of plan.inputs) {
      for (const [k, v] of contentOf(r)) {
        if (v.seq > throughAt(marks, keyOf(k))) fail(`LV4 Plan: drops ${r.path}, which holds key ${k} at seq ${v.seq} that no mark covers`, s);
      }
    }
    return;
  }
  if (plan.sources.length > cfg.maxSources) fail(`LV4 Plan: ${plan.sources.length} sources over maxSources ${cfg.maxSources}`, s);
  const flat = plan.sources.flat();
  if (flat.length !== plan.inputs.length || flat.some((r, i) => r !== plan.inputs[i])) fail("LV4 Plan: inputs are not the sources", s);
  if (plan.inputs.some((r) => r.level > plan.outputLevel)) fail("LV4 Plan: an input sits below the output level", s);
  const span = spanOf(plan.inputs);
  for (const r of runs) {
    if (plan.inputs.includes(r) || r.level !== plan.outputLevel || !span) continue;
    if (compareBytes(r.range!.smallest, span.hi) <= 0 && compareBytes(span.lo, r.range!.largest) <= 0) {
      fail(`LV4 Plan: ${r.path} of output level ${plan.outputLevel} overlaps the inputs' span and is not an input`, s);
    }
  }
  if (plan.bottom) {
    const inputKeys = new Set(plan.inputs.flatMap((r) => [...contentOf(r).keys()]));
    for (const r of runs) {
      if (plan.inputs.includes(r) || r.level <= plan.outputLevel) continue;
      for (const k of contentOf(r).keys()) if (inputKeys.has(k)) fail(`LV4 Plan: bottom plan, but deeper ${r.path} holds key ${k}`, s);
    }
  }
}

/** The merge session's output for `plan` on `base`, cut into runs of `cfg.cut` keys. */
function merge(base: GenerationMeta, plan: MergePlan, cfg: Config): RunMeta[] {
  const won = new Map<number, Version>();
  for (const source of plan.sources) {
    for (const run of source) {
      for (const [k, v] of contentOf(run)) if (!won.has(k)) won.set(k, v);
    }
  }
  const kept = [...won].filter(([k, v]) => v.seq > throughAt(base.marks, keyOf(k)) && !(plan.bottom && v.kind === "del")).sort((a, b) => a[0] - b[0]);
  const out: RunMeta[] = [];
  for (let i = 0; i < kept.length; i += cfg.cut) out.push(makeRun(plan.outputLevel, new Map(kept.slice(i, i + cfg.cut)), base.through, cfg));
  return out;
}

function install(meta: GenerationMeta, plan: CompactionPlan, outputs: readonly RunMeta[]): GenerationMeta {
  const inputs = plan.inputs.map((r) => r.path);
  const live = new Set(meta.runs.map((r) => r.path));
  if (!inputs.every((p) => live.has(p))) throw new Error("model: inputs left the recorded generation");
  const runs =
    variant === "no-sort" ? [...meta.runs.filter((r) => !inputs.includes(r.path)), ...outputs] : replaceRuns(meta.runs, inputs, outputs);
  return { generation: asGeneration(meta.generation + 1), runs, through: meta.through, marks: retireMarks(meta.marks, runs) };
}

function check(s: State, cfg: Config): void {
  const { runs, marks, through } = s.meta;
  for (const r of runs) deepest = Math.max(deepest, r.level);
  let level = 0;
  let prev: RunMeta | undefined;
  for (const r of runs) {
    if (!r.range) fail(`LV1 Shape: ${r.path} has no key range`, s);
    if (r.level < level) fail(`LV1 Shape: ${r.path} at L${r.level} listed after L${level}`, s);
    if (r.level > 0 && prev && prev.level === r.level && compareBytes(prev.range!.largest, r.range.smallest) >= 0) {
      fail(`LV1 Shape: ${prev.path} and ${r.path} of L${r.level} overlap or are out of key order`, s);
    }
    level = r.level;
    prev = r;
  }
  for (let k = 0; k < cfg.keys; k++) {
    let last = Infinity;
    for (const r of runs) {
      const v = contentOf(r).get(k);
      if (!v) continue;
      if (v.seq >= last) fail(`LV2 Age: key ${k} at seq ${v.seq} in ${r.path} after a run that holds seq ${last}`, s);
      last = v.seq;
    }
  }
  const want = logical(s.log.filter((r) => r.seq <= through), cfg.keys);
  for (let k = 0; k < cfg.keys; k++) {
    let got: number | undefined;
    for (const r of runs) {
      const v = contentOf(r).get(k);
      if (!v) continue;
      got = v.kind === "put" && v.seq > throughAt(marks, keyOf(k)) ? v.seq : undefined;
      break;
    }
    if (got !== want[k]) fail(`LV3 Exact: key ${k} reads ${got ?? "absent"}, the log folds to ${want[k] ?? "absent"}`, s);
  }
  for (const m of marks) if (m.at > through) fail("model: a mark past through", s);
}

let maxSteps = 0;
let plans = 0;
let drops = 0;
let states = 0;
/** Plans made while L0 held more runs than one step takes: only then does taking the oldest matter. */
let l0Over = 0;
let deepest = 0;

/** A broken product variant the checks must catch, or none. */
type Variant = "bottom-always" | "no-sort" | "claim-install" | "newest-l0" | "drop-held" | "skip-level";
let variant: Variant | undefined;

function planOf(meta: GenerationMeta, { maxSources, l0Runs }: Config): CompactionPlan | undefined {
  if (variant === "drop-held") {
    const held = meta.runs.filter((r) => retireMarks(meta.marks, [r]).length > 0);
    if (held.length > 0) return { kind: "drop", inputs: held };
  }
  if (variant !== "newest-l0") {
    const plan = planCompaction(meta, maxSources, l0Runs);
    if (plan?.kind !== "merge") return plan;
    if (variant === "bottom-always") return { ...plan, bottom: true };
    if (variant === "skip-level" && plan.sources.length > 2) {
      const sources = plan.sources.filter((s, i) => i === plan.sources.length - 1 || s[0]!.level === 0 || s[0]!.level === plan.outputLevel);
      return { ...plan, sources, inputs: sources.flat() };
    }
    return plan;
  }
  // The planner as if L0 were listed oldest first: an L0 step then takes the newest runs.
  const l0 = meta.runs.filter((r) => r.level === 0);
  const plan = planCompaction({ ...meta, runs: [...l0.reverse(), ...meta.runs.filter((r) => r.level > 0)] }, maxSources, l0Runs);
  if (plan?.kind !== "merge") return plan;
  const inputs = meta.runs.filter((r) => plan.inputs.includes(r));
  const l0Sources = inputs.filter((r) => r.level === 0).map((r) => [r]);
  return { ...plan, sources: [...l0Sources, ...plan.sources.filter((s) => s[0]!.level > 0)], inputs };
}

/** One step: plan on the recorded generation, then (race) let `between` land, then install. */
function step(s: State, cfg: Config, between?: (s: State) => State): State | undefined {
  const plan = planOf(s.meta, cfg);
  if (!plan) return undefined;
  plans++;
  if (plan.kind === "drop") drops++;
  if (s.meta.runs.filter((r) => r.level === 0).length > cfg.maxSources - 4) l0Over++;
  checkPlan(s, plan, cfg);
  const outputs = plan.kind === "drop" ? [] : merge(s.meta, plan, cfg);
  const landed = between ? between(s) : s;
  if (between) check(landed, cfg);
  const claimed = variant === "claim-install" ? outputs.map((r) => withContent({ ...r, marksThrough: landed.meta.through }, r)) : outputs;
  return { ...landed, meta: install(landed.meta, plan, claimed) };
}

function settle(s: State, cfg: Config): State {
  let cur = s;
  for (let n = 0; ; n++) {
    if (n > STEP_CAP) fail(`LV5 Ends: still planning after ${STEP_CAP} steps`, cur);
    const next = step(cur, cfg);
    if (!next) {
      maxSteps = Math.max(maxSteps, n);
      break;
    }
    check(next, cfg);
    cur = next;
  }
  if (cur.meta.runs.filter((r) => r.level === 0).length >= cfg.maxSources - 1) fail("LV5 Ends: no plan left, and L0 is at the stop", cur);
  if (cur.meta.runs.some((r) => r.level > 0 && r.level < 4)) fail("LV5 Ends: a run stayed in L1 to L3", cur);
  if (cfg.l0Runs && cur.meta.runs.filter((r) => r.level === 0).length >= cfg.l0Runs) fail("LV5 Ends: a quiet database settled with the L0 runs of a step", cur);
  if (cur.waiting.length > 0) {
    cur = flush(cur, cfg);
    if (cur.waiting.length > 0) fail("LV5 Ends: the L0 stop still holds a flush after compaction settled", cur);
    check(cur, cfg);
    return settle(cur, cfg);
  }
  return cur;
}

function append(s: State, ops: readonly Op[]): State {
  const seq = s.log.length + 1;
  const rec: WalRecord = { seq: asSeq(seq), ops: ops.map((op) => resolve(op, seq)) };
  return { ...s, log: [...s.log, rec], waiting: [...s.waiting, rec] };
}

function opsOf(keys: number): Op[] {
  const out: Op[] = [];
  for (let k = 0; k < keys; k++) out.push({ t: "put", k }, { t: "del", k });
  for (let a = 0; a < keys; a++) for (let b = a + 1; b <= keys; b++) out.push({ t: "dr", a, b: b === keys ? undefined : b });
  return out;
}

/** A run in each of L4 up to L1, the deepest the oldest, each of one record of puts. */
function tall(cfg: Config): State {
  let s = EMPTY;
  for (const [level, ks] of [[4, [0, 1, 2]], [3, [0, 2]], [2, [1]], [1, [0, 1]]] as const) {
    s = append(s, ks.map((k) => ({ t: "put", k })));
    const seq = s.log.length;
    const outputs: RunMeta[] = [];
    for (let i = 0; i < ks.length; i += cfg.cut) {
      outputs.push(makeRun(level, new Map(ks.slice(i, i + cfg.cut).map((k) => [k, { seq, kind: "put" }])), seq, cfg));
    }
    s = { ...s, waiting: [], meta: { ...s.meta, runs: replaceRuns(s.meta.runs, [], outputs), through: asSeq(seq) } };
  }
  check(s, cfg);
  return s;
}

function plain(cfg: Config, start: State, depth: number): void {
  const ops = opsOf(cfg.keys);
  const walk = (s: State, d: number) => {
    states++;
    if (d === 0) {
      settle(s, { ...cfg, l0Runs: QUIET_L0_RUNS });
      return;
    }
    for (const op of ops) {
      const flushed = flush(append(s, [op]), cfg);
      check(flushed, cfg);
      walk(settle(flushed, cfg), d - 1);
    }
  };
  walk(start, depth);
}

/**
 * Each record lands after the step the previous flush started was installed,
 * or between that step's plan and its install.
 */
function race(cfg: Config, depth: number): void {
  const ops = opsOf(cfg.keys);
  const walk = (s: State, d: number) => {
    states++;
    if (d === 0) {
      settle(s, cfg);
      return;
    }
    for (const op of ops) {
      for (const during of [false, true]) {
        let next: State;
        if (during) {
          const stepped = step(s, cfg, (at) => flush(append(at, [op]), cfg));
          next = stepped ?? flush(append(s, [op]), cfg);
          check(next, cfg);
          // The pass goes on, then the next flush's own pass starts one step.
          next = settle(next, cfg);
        } else {
          next = flush(append(settle(s, cfg), [op]), cfg);
          check(next, cfg);
        }
        walk(next, d - 1);
      }
    }
  };
  walk(EMPTY, depth);
}

function exhaustive(depth: number): void {
  states = plans = drops = maxSteps = deepest = 0;
  const say = (line: string) => variant === undefined && console.log(line);
  for (const maxSources of [5, 18]) {
    for (const cut of [1, 2]) {
      for (const entryBytes of [16 * MiB, 200 * MiB]) {
        for (const l0Runs of L0_RUNS) {
          const cfg = { keys: 3, maxSources, cut, entryBytes, l0Runs };
          const records = l0Runs ? depth - 1 : depth;
          plain(cfg, EMPTY, records);
          plain(cfg, tall(cfg), records - 1);
        }
      }
    }
  }
  say(`plain: ${states} states, ${plans} plans, ${drops} of them drops, at most ${maxSteps} steps to settle, runs down to L${deepest}`);
  states = plans = drops = maxSteps = 0;
  for (const maxSources of [5, 18]) {
    for (const entryBytes of [16 * MiB, 200 * MiB]) {
      for (const l0Runs of L0_RUNS) race({ keys: 2, maxSources, cut: 1, entryBytes, l0Runs }, l0Runs ? depth - 1 : depth);
    }
  }
  say(`race: ${states} states, ${plans} plans, ${drops} of them drops, at most ${maxSteps} steps to settle`);
}

function property(): void {
  const opArb = (keys: number): fc.Arbitrary<Op> =>
    fc.oneof(
      fc.record({ t: fc.constant("put" as const), k: fc.nat(keys - 1) }),
      fc.record({ t: fc.constant("del" as const), k: fc.nat(keys - 1) }),
      fc
        .tuple(fc.nat(keys - 1), fc.nat(keys))
        .filter(([a, b]) => b > a)
        .map(([a, b]): Op => ({ t: "dr", a, b: b === keys ? undefined : b })),
    );
  const seed = Number(process.env.FORMAL_LEVELS_SEED ?? 20261129);
  const runs = Number(process.env.FORMAL_LEVELS_RUNS ?? 1000);
  // `budgets` is the maxSources of the host at each record: a build with a smaller budget may take over between two.
  fc.assert(
    fc.property(
      fc.record({
        budgets: fc.array(fc.constantFrom(5, 18, 49), { minLength: 1, maxLength: 3 }),
        cut: fc.integer({ min: 1, max: 3 }),
        entryBytes: fc.constantFrom(1 * MiB, 16 * MiB, 200 * MiB),
        steps: fc.array(
          fc.record({ ops: fc.array(opArb(6), { minLength: 1, maxLength: 3 }), flush: fc.boolean(), during: fc.nat(3).map((n) => n === 0), budget: fc.nat(2), quiet: fc.nat(15).map((n) => n === 0) }),
          { minLength: 10, maxLength: 80, size: "max" },
        ),
      }),
      ({ budgets, cut, entryBytes, steps }) => {
        let s = EMPTY;
        let cfg: Config = { keys: 6, maxSources: budgets[0]!, cut, entryBytes };
        for (const { ops, flush: now, during, budget, quiet } of steps) {
          cfg = { ...cfg, maxSources: budgets[budget % budgets.length]!, l0Runs: quiet ? QUIET_L0_RUNS : undefined };
          if (during) {
            s = step(s, cfg, (at) => (now ? flush(append(at, ops), cfg) : append(at, ops))) ?? append(s, ops);
          } else {
            s = append(s, ops);
            if (now) s = flush(s, cfg);
          }
          check(s, cfg);
        }
        for (const l0Runs of L0_RUNS) s = settle(s, { ...cfg, l0Runs });
      },
    ),
    { seed, numRuns: runs },
  );
  if (variant === undefined) console.log(`property: ${runs} runs, seed ${seed}, ${l0Over} plans with L0 past one step's take`);
}

function main(): void {
  const depth = Number(process.env.FORMAL_LEVELS_DEPTH ?? 5);
  const started = Date.now();
  try {
    exhaustive(depth);
    property();
  } catch (err) {
    const found = err instanceof Violation ? err : err instanceof Error && err.cause instanceof Violation ? err.cause : undefined;
    console.error(found ? `VIOLATION ${found.message}` : err);
    process.exit(1);
  }
  for (const v of ["bottom-always", "no-sort", "claim-install", "newest-l0", "drop-held", "skip-level"] as const) {
    variant = v;
    try {
      exhaustive(depth);
      property();
    } catch (err) {
      const found = err instanceof Violation ? err : err instanceof Error && err.cause instanceof Violation ? err.cause : undefined;
      if (!found) throw err;
      if (process.env.FORMAL_LEVELS_SHOW) console.log(`variant ${v} caught: ${found.message.split("\n")[0]}`);
      continue;
    }
    console.error(`model too weak: broken variant ${v} passed`);
    process.exit(1);
  }
  variant = undefined;
  console.log(`levels-plan: LV1-LV5 hold, 6 broken variants caught (${((Date.now() - started) / 1000).toFixed(1)} s)`);
}

main();
