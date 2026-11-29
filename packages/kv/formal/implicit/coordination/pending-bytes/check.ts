/**
 * The host's ingest trigger, `pendingBytes` (design.md, "Trigger";
 * src/host/engine-host.ts, `fold`, `maybeIngest`, `addWatcher`).
 *
 * Run: pnpm --filter @opfs-lsm/kv exec tsx formal/implicit/coordination/pending-bytes/check.ts
 *
 * Part 1, SameCount (property, real code): what a tab posts for a landed row
 * (`flushBytes` of the ops it landed, none for an update row that lost its
 * seq) is what the host counts for the same WAL record when it folds or
 * measures it (`flushBytes(decodeOps(record, seq))`). The host subtracts
 * the second from a sum of the first, so a mismatch drifts the trigger on
 * every row.
 *
 * Part 2, a model of the trigger, exhaustive over every interleaving:
 * tabs commit records and their `rows` messages arrive later, in any order
 * across rows; the host folds (one chunk at a time, up to `flushRunBytes`,
 * starting from the head it read), a fold may fail, a tab may ask for a
 * flush, another host may fold, a tab may open (the watch measures the WAL),
 * and the idle and due timers may fire. A fold reads the head and `heard`
 * in one step: a row heard before `heard` is read is of a seq at or below
 * the head, since its commit is ordered after the head read's transaction
 * and the fold resumes in microtasks (engine-host.ts, "A tab posts a row
 * once it commits").
 * Properties:
 * - NoBusyLoop: the host starts at most two folds in a row with no row
 *   arriving, no commit, and no other actor's fold or open between them;
 * - NoWastedFold: a fold of the trigger finds nothing to fold only after
 *   the count ran ahead of the WAL: a row that arrived after its record was
 *   folded or after an open measured it, or another host's fold, or it
 *   waited on a fold a tab asked for, which folded its records first;
 * - TriggerHolds: with one host and every row delivered, a quiet host (no
 *   fold running, no row in flight) has fewer than `maxWalBytes` of
 *   uningested records, unless a failed fold raised the trigger, and then
 *   fewer than the raised trigger. With another host folding, the count
 *   only ever runs ahead of the WAL.
 * Bounds: FORMAL_PENDING_COMMITS (default 3) commits of 1, 3 or 9 bytes
 * against a limit and a run of 4 (so the idle share is half a byte), one
 * failed fold, two timer firings (idle or due), one flush a tab asks for
 * (started only while no fold runs), one open, and one fold by another host.
 * Omits L0 stops, a lost row (documented: it delays a flush), and the
 * reserve's flushes.
 * Source sync: the model's steps are the expressions of engine-host.ts it
 * names; a guard fails when one changes. Broken variants (no `heard`
 * subtraction, a `heard` subtraction after a fold that folded, the
 * subtraction of a fold's bytes skipped) must each fail.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { CheckedBatch, flushBytes, type BatchOp } from "../../../../src/check.js";
import { decodeOps, encodeOps, rowValid } from "../../../../src/idb/wal.js";
import { asSeq } from "../../../../src/seq.js";

const RUNS = Number(process.env.FORMAL_PENDING_RUNS ?? 20_000);
const SEED = Number(process.env.FORMAL_PENDING_SEED ?? 7);

const key = fc.uint8Array({ minLength: 0, maxLength: 40 });
const op: fc.Arbitrary<BatchOp> = fc.oneof(
  fc.record({ type: fc.constant("put" as const), key, value: fc.uint8Array({ minLength: 0, maxLength: 200 }) }),
  fc.record({ type: fc.constant("del" as const), key }),
  fc.record({
    type: fc.constant("deleteRange" as const),
    start: fc.option(key, { nil: undefined }),
    endExclusive: fc.option(key, { nil: undefined }),
    through: fc.option(fc.integer({ min: 0, max: 2 ** 40 }), { nil: undefined }),
  }),
);
let counted = 0;
fc.assert(
  fc.property(fc.array(op, { minLength: 1, maxLength: 6 }), fc.integer({ min: 1, max: 2 ** 40 }), fc.constantFrom("none", "same", "other"), (raw, s, header) => {
    const batch = new CheckedBatch();
    try {
      for (const o of raw) batch.add(o);
    } catch {
      return;
    }
    const seq = asSeq(s);
    const validAt = header === "none" ? undefined : asSeq(header === "same" ? s : s + 1);
    const record = encodeOps(batch.ops, validAt);
    const posted = flushBytes(rowValid(validAt, seq) ? batch.ops : []);
    const folded = flushBytes(decodeOps(record, seq));
    counted++;
    if (posted !== folded) throw new Error(`SameCount: the tab posts ${posted} bytes for seq ${seq}, the host folds ${folded}`);
  }),
  { numRuns: RUNS, seed: SEED },
);
console.log(`SameCount holds for ${counted} valid batches of ${RUNS} runs (seed ${SEED})`);

const here = path.dirname(fileURLToPath(import.meta.url));
const host = fs.readFileSync(path.resolve(here, "../../../../src/host/engine-host.ts"), "utf8");
const guards: readonly [string, RegExp][] = [
  ["a fold reads the head, then `heard`", /const \{ head \} = await walMetaOrDestroyed\(\);[\s\S]{0,200}const heard = watched\?\.pendingBytes \?\? 0;/],
  ["a chunk subtracts its folded bytes and resets the trigger", /watch\.pendingBytes = Math\.max\(0, watch\.pendingBytes - chunk\.foldedBytes\);\s*watch\.triggerAt = watch\.maxWalBytes;/],
  ["a fold ends at an empty chunk or the head it read", /if \(chunk\.kind === "empty" \|\| chunk\.ingestedThrough >= head\)/],
  ["a fold that folded nothing subtracts what it heard", /if \(foldedBytes === 0 && watched\) watched\.pendingBytes = Math\.max\(0, watched\.pendingBytes - heard\);/],
  ["a row adds its bytes and may start an ingest", /watch\.pendingBytes \+= msg\.bytes;\s*maybeIngest\(watch\);/],
  ["the idle trigger", /idle && watch\.triggerAt === watch\.maxWalBytes \? watch\.maxWalBytes \/ IDLE_FLUSH_SHARE : watch\.triggerAt/],
  ["one ingest at a time, past the trigger", /if \(watch\.state !== "idle" \|\| watch\.pendingBytes < trigger \|\| watching !== watch\) return;/],
  ["a failed ingest raises the trigger", /watch\.triggerAt = watch\.pendingBytes \+ watch\.maxWalBytes;/],
  ["an ingest checks again when it ends", /watch\.state = "idle";\s*\}\s*maybeIngest\(watch\);/],
  ["an open measures the WAL", /watch\.pendingBytes = Math\.max\(watch\.pendingBytes, waiting\);\s*maybeIngest\(watch\);/],
  ["the watch measure caps at the limit", /uningestedBytes\(wal, watch\.maxWalBytes\)/],
];
let drift = 0;
for (const [what, re] of guards) {
  if (!re.test(host)) {
    drift++;
    console.error(`source sync: engine-host.ts no longer has ${what}`);
  }
}
if (drift) process.exit(1);

/** Bytes per op unit: the limit is 4 units, a run 4, the idle share 1/8 of the limit (half a unit). */
const M = 4;
const RUN = 4;
const SIZES = [1, 3, 9];

type Variant = "real" | "no heard" | "heard always" | "no chunk subtraction";
type Fold = { readonly head: number; readonly heard: number; folded: number; readonly by: "trigger" | "rpc" };
type State = {
  wal: number[];
  ingested: number;
  inFlight: number[];
  pending: number;
  triggerAt: number;
  ingesting: boolean;
  fold: Fold | undefined;
  /** Folds this host started since the last arrival, commit, or other actor's step. */
  selfFolds: number;
  failed: boolean;
  /** Rows that arrived after their record was folded, and other hosts' folds: what can put the count ahead of the WAL. */
  ahead: number;
  /** Seqs an open measured while their rows were in flight: the row then counts them again. */
  measured: number[];
  /** A fold of the trigger waits for a fold a tab asked for. */
  queued: boolean;
  /** Folds of the trigger that ran after a fold a tab asked for. */
  behind: number;
  /** Folds of the trigger that found nothing to fold. */
  empty: number;
  left: { commits: number; failures: number; idles: number; rpcs: number; others: number; opens: number };
};

type Action =
  | { kind: "commit"; bytes: number }
  | { kind: "arrive"; seq: number }
  | { kind: "chunk" }
  | { kind: "fail" }
  | { kind: "idle" }
  | { kind: "rpc" }
  | { kind: "other" }
  | { kind: "open" };

const uningested = (s: State) => s.wal.slice(s.ingested).reduce((n, b) => n + b, 0);

function maybeIngest(s: State, idle = false): void {
  const trigger = idle && s.triggerAt === M ? M / 8 : s.triggerAt;
  if (s.ingesting || s.pending < trigger) return;
  s.ingesting = true;
  // One fold at a time (`foldTurn`): this one reads its head once the running one ends.
  if (s.fold) s.queued = true;
  else startFold(s, "trigger");
}

function startFold(s: State, by: Fold["by"]): void {
  if (by === "trigger") s.selfFolds++;
  s.fold = { head: s.wal.length, heard: s.pending, folded: 0, by };
}

function endFold(s: State): void {
  const by = s.fold!.by;
  s.fold = undefined;
  if (s.queued) {
    s.queued = false;
    s.behind++;
    return startFold(s, "trigger");
  }
  if (by === "trigger") s.ingesting = false;
  maybeIngest(s);
}

function chunk(s: State, v: Variant): void {
  const f = s.fold!;
  let folded = 0;
  if (s.ingested < f.head) {
    let last = s.ingested;
    while (last < s.wal.length && (last === s.ingested || folded + s.wal[last]! <= RUN)) folded += s.wal[last++]!;
    s.ingested = last;
  }
  if (v !== "no chunk subtraction") s.pending = Math.max(0, s.pending - folded);
  s.triggerAt = M;
  f.folded += folded;
  if (f.folded === 0 && f.by === "trigger" && (folded === 0 || s.ingested >= f.head)) s.empty++;
  if (folded === 0 || s.ingested >= f.head) {
    if ((f.folded === 0 && v !== "no heard") || v === "heard always") s.pending = Math.max(0, s.pending - f.heard);
    endFold(s);
  }
}

function enabled(s: State, lossless: boolean, oneHost: boolean): Action[] {
  const out: Action[] = [];
  if (s.left.commits > 0) for (const bytes of SIZES) out.push({ kind: "commit", bytes });
  for (const seq of s.inFlight) out.push({ kind: "arrive", seq });
  if (s.fold) {
    out.push({ kind: "chunk" });
    if (s.left.failures > 0) out.push({ kind: "fail" });
  } else if (s.left.rpcs > 0) out.push({ kind: "rpc" });
  if (s.left.idles > 0) out.push({ kind: "idle" });
  if (!oneHost && s.left.others > 0 && !s.fold) out.push({ kind: "other" });
  if (s.left.opens > 0) out.push({ kind: "open" });
  void lossless;
  return out;
}

function apply(s: State, a: Action, v: Variant): void {
  const other = () => (s.selfFolds = 0);
  switch (a.kind) {
    case "commit":
      s.left.commits--;
      s.wal.push(a.bytes);
      s.inFlight.push(s.wal.length);
      other();
      return;
    case "arrive":
      s.inFlight = s.inFlight.filter((q) => q !== a.seq);
      if (a.seq <= s.ingested || s.measured.includes(a.seq)) s.ahead++;
      s.pending += s.wal[a.seq - 1]!;
      other();
      maybeIngest(s);
      return;
    case "chunk":
      return chunk(s, v);
    case "fail":
      s.left.failures--;
      s.failed = true;
      if (s.fold!.by === "trigger") s.triggerAt = s.pending + M;
      endFold(s);
      return;
    case "idle":
      s.left.idles--;
      maybeIngest(s, true);
      return;
    case "rpc":
      s.left.rpcs--;
      other();
      startFold(s, "rpc");
      return;
    case "other":
      s.left.others--;
      s.ahead++;
      s.ingested = s.wal.length;
      other();
      return;
    case "open":
      s.left.opens--;
      s.measured = s.inFlight.filter((q) => q > s.ingested);
      s.pending = Math.max(s.pending, uningested(s) >= M ? Math.max(M, uningested(s)) : uningested(s));
      s.triggerAt = M;
      other();
      maybeIngest(s);
      return;
  }
}

function violation(s: State, oneHost: boolean): string | undefined {
  if (s.selfFolds > 2) return `NoBusyLoop: ${s.selfFolds} folds started with nothing new between them`;
  if (s.empty > s.ahead + s.behind) return `NoWastedFold: ${s.empty} folds of the trigger found nothing, with the count put ahead of the WAL ${s.ahead} times and ${s.behind} waiting on a tab's fold`;
  const quiet = !s.fold && s.inFlight.length === 0;
  if (quiet && oneHost) {
    const limit = s.failed ? Math.max(M, s.triggerAt) : M;
    if (uningested(s) >= limit) return `TriggerHolds: a quiet host with ${uningested(s)} bytes uningested and pendingBytes ${s.pending} (trigger ${s.triggerAt})`;
  }
  if (quiet && !oneHost && s.pending < uningested(s)) return `TriggerHolds: pendingBytes ${s.pending} under the ${uningested(s)} bytes uningested`;
  return undefined;
}

const encode = (s: State) => JSON.stringify({ ...s, inFlight: [...s.inFlight].sort((a, b) => a - b) });
const decode = (k: string): State => JSON.parse(k) as State;
const COMMITS = Number(process.env.FORMAL_PENDING_COMMITS ?? 3);
const show = (a: Action) => (a.kind === "commit" ? `commit ${a.bytes}` : a.kind === "arrive" ? `row ${a.seq} arrives` : a.kind);

function explore(v: Variant, oneHost: boolean): { found?: string; states: number } {
  const start: State = {
    wal: [],
    ingested: 0,
    inFlight: [],
    pending: 0,
    triggerAt: M,
    ingesting: false,
    fold: undefined,
    selfFolds: 0,
    failed: false,
    ahead: 0,
    queued: false,
    behind: 0,
    measured: [],
    empty: 0,
    left: { commits: COMMITS, failures: 1, idles: 2, rpcs: 1, others: oneHost ? 0 : 1, opens: 1 },
  };
  const nodes: { key: string; prev: number; action?: Action }[] = [{ key: encode(start), prev: -1 }];
  const seen = new Set([nodes[0]!.key]);
  for (let i = 0; i < nodes.length; i++) {
    const state = decode(nodes[i]!.key);
    const bad = violation(state, oneHost);
    if (bad) {
      const trail: string[] = [];
      for (let j = i; j > 0; j = nodes[j]!.prev) trail.push(show(nodes[j]!.action!));
      return { found: `${bad}\n  path: ${trail.reverse().join(", ")}`, states: seen.size };
    }
    for (const a of enabled(state, true, oneHost)) {
      const next = decode(nodes[i]!.key);
      apply(next, a, v);
      const k = encode(next);
      if (seen.has(k)) continue;
      seen.add(k);
      nodes.push({ key: k, prev: i, action: a });
    }
  }
  return { states: seen.size };
}

for (const oneHost of [true, false]) {
  const r = explore("real", oneHost);
  if (r.found) {
    console.error(`${oneHost ? "one host" : "two hosts"}: ${r.found}`);
    process.exit(1);
  }
  console.log(`NoBusyLoop, NoWastedFold, TriggerHolds hold with ${oneHost ? "one host" : "another host folding"}: ${r.states} states`);
}
let weak = 0;
for (const v of ["no heard", "heard always", "no chunk subtraction"] as const) {
  const r = [explore(v, true), explore(v, false)].find((x) => x.found);
  if (!r) {
    weak++;
    console.error(`model too weak: broken variant "${v}" passed`);
  } else if (process.env.FORMAL_PENDING_SHOW) console.log(`broken "${v}": ${r.found}`);
}
if (weak) process.exit(1);
console.log("caught 3 broken variants");
