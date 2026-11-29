/**
 * The real marks code is the formula marks.z3.py proves things about:
 * coversRun is "some mark has P", retireMarks keeps exactly the marks some
 * run can still hold a covered version for, and throughAt is the max through
 * of the marks that hold the key. Keys are byte strings under compareBytes,
 * the order z3 abstracts to integers.
 *
 *   npx tsx formal/implicit/formats/marks.ts
 */
import fc from "fast-check";
import { compareBytes } from "../../../src/bytes.js";
import { coversRun, retireMarks, throughAt, type Mark } from "../../../src/store/marks.js";
import type { KeyRange } from "../../../src/store/sst.js";
import type { Seq } from "../../../src/seq.js";
import { holds } from "./lib.ts";

const key = fc.uint8Array({ maxLength: 3, max: 3 });
const markArb: fc.Arbitrary<Mark> = fc
  .record({ a: key, b: fc.option(key, { nil: undefined }), through: fc.integer({ min: 1, max: 12 }), gap: fc.integer({ min: 1, max: 12 }) })
  .map(({ a, b, through, gap }) => {
    const [start, end] = b && compareBytes(b, a) < 0 ? [b, a] : [a, b];
    return { start, ...(end ? { endExclusive: end } : {}), through: through as Seq, at: (through + gap) as Seq };
  })
  .filter((m) => !m.endExclusive || compareBytes(m.start, m.endExclusive) < 0);
type RunInfo = { range?: KeyRange; marksThrough: Seq };
const runArb: fc.Arbitrary<RunInfo> = fc
  .record({ a: key, b: key, marksThrough: fc.integer({ min: 0, max: 26 }), empty: fc.boolean() })
  .map(({ a, b, marksThrough, empty }) => {
    const [smallest, largest] = compareBytes(a, b) <= 0 ? [a, b] : [b, a];
    return empty ? { marksThrough: marksThrough as Seq } : { range: { smallest, largest }, marksThrough: marksThrough as Seq };
  });
const boundsArb = fc.record({ start: fc.option(key, { nil: undefined }), endExclusive: fc.option(key, { nil: undefined }) });

const le = (a: Uint8Array, b: Uint8Array) => compareBytes(a, b) <= 0;
const lt = (a: Uint8Array, b: Uint8Array) => compareBytes(a, b) < 0;

function P(m: Mark, run: Required<RunInfo>, start: Uint8Array | undefined, end: Uint8Array | undefined): boolean {
  return (
    m.through >= run.marksThrough &&
    (le(m.start, run.range.smallest) || (start !== undefined && le(m.start, start))) &&
    (!m.endExclusive || lt(run.range.largest, m.endExclusive) || (end !== undefined && le(end, m.endExclusive)))
  );
}

const holdsKey = (m: Mark, k: Uint8Array) => le(m.start, k) && (!m.endExclusive || lt(k, m.endExclusive));

holds("coversRun is: some mark has P", fc.tuple(fc.array(markArb, { maxLength: 6 }), runArb, boundsArb), 20_000, ([marks, run, b]) => {
  if (!run.range) return undefined;
  const r = run as Required<RunInfo>;
  const got = coversRun(marks, r, b);
  const want = marks.some((m) => P(m, r, b.start, b.endExclusive));
  return got === want ? undefined : `coversRun ${got}, model ${want}`;
});

holds("retireMarks keeps exactly the model's marks", fc.tuple(fc.array(markArb, { maxLength: 6 }), fc.array(runArb, { maxLength: 4 })), 20_000, ([marks, runs]) => {
  const kept = retireMarks(marks, runs);
  const want = marks.filter((m) =>
    runs.some((r) => r.marksThrough < m.at && r.range !== undefined && le(m.start, r.range.largest) && (!m.endExclusive || lt(r.range.smallest, m.endExclusive))),
  );
  if (kept.length !== want.length || kept.some((m, i) => m !== want[i])) return `kept ${kept.length}, model ${want.length}`;
  if (want.length === marks.length && kept !== marks) return "kept every mark but returned a new array";
  return undefined;
});

holds("throughAt is the max through of the marks holding the key", fc.tuple(fc.array(markArb, { maxLength: 6 }), key), 20_000, ([marks, k]) => {
  const want = Math.max(0, ...marks.filter((m) => holdsKey(m, k)).map((m) => m.through));
  return throughAt(marks, k) === want ? undefined : `throughAt ${throughAt(marks, k)}, model ${want}`;
});
