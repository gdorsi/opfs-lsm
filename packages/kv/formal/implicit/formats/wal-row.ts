/**
 * The WAL row codec of src/idb/wal.ts. A tab lands its own row from the ops
 * it holds (`db.ts` `commit` and `landed`: `resolveOps(rowValid(validAt, seq)
 * ? ops : [], seq)`), and every other reader decodes the bytes (`decodeOps`:
 * the tail read, the flush read, a BroadcastChannel row). They must agree, or
 * the writer's memtable is not the log prefix the other tabs read.
 *
 * W-AGREE   decodeOps(encodeOps(ops, validAt), seq) is the writer's
 *           resolveOps(rowValid(validAt, seq) ? ops : [], seq), op by op
 * W-HEAD    a row starts with byte 04 exactly when it has a header, a row
 *           without one starts with an op type (00, 01 or 03) or is empty, and
 *           the header is a prefix: the rest is the headerless row
 * W-RESOLVE a range delete's `through` resolves to min(asked, seq - 1): never
 *           its own batch, never below 0
 *
 * Exhaustive over every list of up to 3 ops from 20 ops (keys and values that
 * hold the header byte 04 and 00, every range shape, `through` 0, 1, 5 and
 * 2^53 - 1), 7 headers and 5 seqs; then 20k random rows.
 *
 *   npx tsx formal/implicit/formats/wal-row.ts
 */
import fc from "fast-check";
import type { CheckedKey, CheckedOp, CheckedValue, ResolvedOp } from "../../../src/check.js";
import { decodeOps, encodeOps, resolveOps, rowValid } from "../../../src/idb/wal.js";
import type { Seq } from "../../../src/seq.js";
import { fail, hex, holds, pass } from "./lib.ts";

const MAX = Number.MAX_SAFE_INTEGER;
const k = (...b: number[]) => Uint8Array.from(b) as CheckedKey;
const v = (...b: number[]) => Uint8Array.from(b) as CheckedValue;

const OPS: CheckedOp[] = [];
for (const key of [k(), k(0x04), k(0x00, 0x01)]) for (const value of [v(), v(0x04, 0x00)]) OPS.push({ type: "put", key, value });
for (const key of [k(), k(0x04)]) OPS.push({ type: "del", key });
for (const [start, end] of [[k(), undefined], [k(0x01), k(0x02)], [k(), k(0x00)]] as const) {
  for (const through of [0, 1, 5, MAX]) OPS.push({ type: "deleteRange", start, ...(end ? { endExclusive: end } : {}), through: through as Seq });
}
const HEADERS = [undefined, 0, 1, 2, 3, 2 ** 32, MAX];
const SEQS = [1, 2, 3, 2 ** 32, MAX];

function show(op: CheckedOp | ResolvedOp): string {
  if (op.type === "put") return `put ${hex(op.key)} = ${hex(op.value)}`;
  if (op.type === "del") return `del ${hex(op.key)}`;
  if (op.type === "putLarge") return `putLarge ${hex(op.key)} at ${op.at}`;
  return `range [${hex(op.start)}, ${op.endExclusive ? hex(op.endExclusive) : "end"}) through ${op.through}`;
}

function agree(ops: readonly CheckedOp[], validAt: number | undefined, seq: number): string | undefined {
  const row = encodeOps(ops, validAt as Seq | undefined);
  const bytes = new Uint8Array(row);
  if ((bytes[0] === 0x04) !== (validAt !== undefined)) return `W-HEAD: first byte ${bytes[0]} with header ${validAt}`;
  if (validAt === undefined && bytes.length > 0 && ![0x00, 0x01, 0x03].includes(bytes[0]!)) return `W-HEAD: a headerless row starts with ${bytes[0]}`;
  if (validAt !== undefined && hex(bytes.subarray(9)) !== hex(new Uint8Array(encodeOps(ops)))) return "W-HEAD: the header is not a prefix";
  const writer = resolveOps(rowValid(validAt as Seq | undefined, seq as Seq) ? ops : [], seq as Seq).map(show);
  const reader = decodeOps(row, seq as Seq).map(show);
  if (writer.join("\n") !== reader.join("\n")) return `W-AGREE: writer [${writer.join("; ")}] reader [${reader.join("; ")}]`;
  const resolved = resolveOps(ops, seq as Seq);
  for (let i = 0; i < ops.length; i++) {
    const asked = ops[i]!;
    const op = resolved[i]!;
    if (asked.type !== "deleteRange" || op.type !== "deleteRange") continue;
    if (op.through !== Math.min(asked.through, seq - 1)) return `W-RESOLVE: through ${asked.through} at seq ${seq} resolved to ${op.through}`;
  }
  return undefined;
}

let lists: CheckedOp[][] = [[]];
const all: CheckedOp[][] = [[]];
for (let len = 1; len <= 3; len++) {
  lists = lists.flatMap((l) => OPS.map((op) => [...l, op]));
  all.push(...lists);
}
let cases = 0;
for (const ops of all) {
  for (const validAt of HEADERS) {
    for (const seq of SEQS) {
      const why = agree(ops, validAt, seq);
      if (why) fail(why, { ops: ops.map(show), validAt, seq });
      cases++;
    }
  }
}
pass(`W-AGREE, W-HEAD (exhaustive, ${cases} rows: ${all.length} op lists x ${HEADERS.length} headers x ${SEQS.length} seqs)`);

const bytes = fc.uint8Array({ maxLength: 40 });
const opArb: fc.Arbitrary<CheckedOp> = fc.oneof(
  fc.record({ key: bytes, value: bytes }).map(({ key, value }): CheckedOp => ({ type: "put", key: key as CheckedKey, value: value as CheckedValue })),
  bytes.map((key): CheckedOp => ({ type: "del", key: key as CheckedKey })),
  fc.record({ a: bytes, b: fc.option(bytes, { nil: undefined }), through: fc.oneof(fc.nat(), fc.constant(MAX), fc.integer({ min: 0, max: MAX })) }).chain(({ a, b, through }) => {
    const [start, end] = b === undefined ? [a, undefined] : hex(a) < hex(b) ? [a, b] : [b, a];
    if (end && hex(start) === hex(end)) return fc.constant({ type: "del", key: start as CheckedKey } as CheckedOp);
    return fc.constant({ type: "deleteRange", start: start as CheckedKey, ...(end ? { endExclusive: end as CheckedKey } : {}), through: through as Seq } as CheckedOp);
  }),
);
const seqArb = fc.oneof(fc.integer({ min: 1, max: 10 }), fc.integer({ min: 1, max: MAX }));
holds(
  "W-AGREE, W-HEAD, W-RESOLVE on random rows",
  fc.tuple(fc.array(opArb, { maxLength: 12 }), fc.option(seqArb, { nil: undefined }), seqArb, fc.boolean()),
  20_000,
  ([ops, validAt, seq, same]) => agree(ops, same && validAt !== undefined ? seq : validAt, seq),
);

holds("W-RESOLVE is min(asked, seq - 1)", fc.tuple(fc.integer({ min: 0, max: MAX }), seqArb), 20_000, ([through, seq]) => {
  const [op] = resolveOps([{ type: "deleteRange", start: k(), through: through as Seq }], seq as Seq);
  const want = Math.min(through, seq - 1);
  return op!.type === "deleteRange" && op!.through === want ? undefined : `through ${through} at seq ${seq} resolved to ${op!.type === "deleteRange" ? op!.through : "?"}, want ${want}`;
});
