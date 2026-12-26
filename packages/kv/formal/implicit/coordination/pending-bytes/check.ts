/**
 * The host's ingest trigger, the pending bytes of a `Watch` (design.md, "Trigger";
 * src/host/engine-host.ts, `fold`, `maybeIngest`, `addWatcher`, `settleQuiet`).
 *
 * Run: pnpm --filter @opfs-lsm/kv exec tsx formal/implicit/coordination/pending-bytes/check.ts
 *
 * A row adds what the host counts for its WAL record when it folds or
 * measures it (`flushBytes(decodeOps(record, seq))`): the host computes
 * both, so the sum it subtracts from never drifts.
 *
 * A model of the trigger, exhaustive over every interleaving:
 * tabs commit records and their `rows` messages arrive later, in any order
 * across rows; the host folds (one chunk at a time, up to `flushRunBytes`,
 * starting from the head it read), a fold may fail, a tab may ask for a
 * flush, another host may fold, a tab may open (the watch measures the WAL),
 * and the idle and due timers may fire. One record may be a range delete
 * that hides stored runs: the host keeps it once its row arrives, or once
 * an open measures it, until a fold of the trigger starts or fails. An
 * idle firing that starts no fold reads the recorded `through`. Later, if
 * no failure has raised the trigger, it adds the hidden runs' bytes to the
 * count if the host still keeps the range delete and its record is past
 * that `through`. A fold reads the head and `heard` in one step: a row heard before `heard` is read is of a seq at or below
 * the head, since its commit is ordered after the head read's transaction
 * and the fold resumes in microtasks (engine-host.ts, "A tab posts a row
 * once it commits").
 * Properties:
 * - NoBusyLoop: the host starts at most two folds in a row with no row
 *   arriving, no commit, and no other actor's fold or open between them;
 * - NoWastedFold: a fold of the trigger finds nothing to fold only after
 *   the count ran ahead of the WAL: a row that arrived after its record was
 *   folded or after an open measured it, or another host's fold, or it
 *   waited on a fold a tab asked for, which folded its records first, or
 *   the runs a range delete hides counted after a fold took the delete;
 * - RetryWaits: after a failed fold raised the trigger, a fold of the
 *   trigger starts only once the count reaches it, or an open lowers it;
 * - TriggerHolds: with one host and every row delivered, a quiet host (no
 *   fold running, no row in flight) has fewer than `maxWalBytes` of
 *   uningested records, unless a failed fold raised the trigger, and then
 *   fewer than the raised trigger. With another host folding, the count
 *   only ever runs ahead of the WAL.
 * Bounds: FORMAL_PENDING_COMMITS (default 3) commits of 1, 3 or 9 bytes
 * against a limit and a run of 4 (so the idle share is half a byte), one
 * failed fold, two timer firings (idle or due), one range delete that
 * hides a limit's worth of runs (with one host: another host's fold only
 * makes its count stale, as a tab's does), one flush a tab asks for
 * (started only while no fold runs), one open, and one fold by another host.
 * Omits L0 stops, a lost row (documented: it delays a flush), and the
 * reserve's flushes.
 * Source sync: the model's steps are the expressions of engine-host.ts it
 * names; a guard fails when one changes. Broken variants (no `heard`
 * subtraction, a `heard` subtraction after a fold that folded, the
 * subtraction of a fold's bytes skipped, hidden runs counted under a
 * raised trigger, a quiet pass that reads the range delete before
 * `through`, one that counts a range delete at or below `through`) must
 * each fail.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const host = fs.readFileSync(path.resolve(here, "../../../../src/host/engine-host.ts"), "utf8");
const guards: readonly [string, RegExp][] = [
  ["a fold reads the head, then `heard`", /const \{ head \} = await walMetaOrDestroyed\(\);[\s\S]{0,200}const heard = watch\?\.pending \?\? 0;/],
  ["a chunk subtracts its folded bytes and resets the trigger", /watching\.pending = Math\.max\(0, watching\.pending - chunk\.foldedBytes\);\s*watching\.trigger = maxWalBytes;/],
  ["a fold ends at an empty chunk or the head it read", /if \(chunk\.kind === "empty" \|\| chunk\.ingestedThrough >= head\)/],
  ["a fold that folded nothing subtracts what it heard", /const watch = watching;[\s\S]*?if \(foldedBytes === 0 && watch\) watch\.pending = Math\.max\(0, watch\.pending - heard\);/],
  ["a row adds the bytes the host counts for its record, keeps its range deletes, and may start an ingest", /const records = msg\.rows\.map\(\(row\) => \(\{ seq: row\.seq, ops: decodeOps\(row\.record, row\.seq\) \}\)\);\s*for \(const \{ ops \} of records\) watch\.pending \+= flushBytes\(ops\);\s*watch\.marks\.push\(\.\.\.marksOf\(records\)\);\s*maybeIngest\(watch\);/],
  ["the idle trigger", /idle && watch\.trigger === maxWalBytes \? maxWalBytes \/ IDLE_FLUSH_SHARE : watch\.trigger;/],
  ["one ingest at a time, past the trigger with the hidden runs", /if \(watching !== watch \|\| watch\.ingesting\) return;[\s\S]{0,160}if \(watch\.pending \+ hidden < trigger\) return;\s*watch\.ingesting = true;\s*watch\.marks = \[\];/],
  ["the idle firing runs the quiet pass when it starts no ingest", /maybeIngest\(watch, true\);[^\n]*\n[^\n]*\n\s*if \(watching === watch && !watch\.ingesting\) settleQuiet\(watch\)/],
  ["the quiet pass counts the runs the heard range deletes hide, against the manifest it read", /const meta = await walMeta\(\);\s*if \(!meta \|\| watching !== watch\) return;\s*if \(watch\.marks\.length > 0\) \{\s*maybeIngest\(watch, true, await hiddenBytes\(watch, meta\)\);/],
  ["after its reads, it counts nothing under a raised trigger, keeps the heard range deletes, and counts those past the manifest", /if \(!base \|\| watch\.trigger !== maxWalBytes\) return 0;\s*const waiting = watch\.marks\.filter\(\(m\) => m\.at > base\.through\);/],
  ["a failed ingest drops the range deletes it heard", /watch\.trigger = watch\.pending \+ maxWalBytes;\s*watch\.marks = \[\];/],
  ["a failed ingest raises the trigger", /watch\.trigger = watch\.pending \+ maxWalBytes;/],
  ["an ingest checks again when it ends, failed or not", /watch\.marks = \[\];\s*\}\s*watch\.ingesting = false;\s*maybeIngest\(watch\);/],
  ["an open measures the WAL and keeps its range deletes", /if \(watching !== watch\) return;\s*watch\.pending = Math\.max\(watch\.pending, bytes\);\s*watch\.marks\.push\(\.\.\.marksOf\(records\)\);\s*maybeIngest\(watch\);/],
  ["the watch measure caps at the limit", /measureUningested\(wal, maxWalBytes\)/],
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

type Variant = "real" | "no heard" | "heard always" | "no chunk subtraction" | "hidden while raised" | "marks read early" | "no through filter";
type Fold = { readonly head: number; readonly heard: number; folded: number; readonly by: "trigger" | "rpc" };
type State = {
  wal: number[];
  ingested: number;
  inFlight: number[];
  pending: number;
  trigger: number;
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
  /** The seq of the range delete, 0 before its commit. */
  mark: number;
  /** Its row arrived, and no fold of the trigger started since. */
  heard: boolean;
  /** An idle firing's quiet pass: the recorded `through` it read, before it counts the hidden runs. */
  check: { readonly through: number; readonly took: boolean } | undefined;
  /** Hidden runs that counted for a range delete a fold took after the quiet pass read `through`. */
  stale: number;
  /** Folds of the trigger that started under a raised trigger the count had not reached. */
  early: number;
  left: { commits: number; failures: number; idles: number; rpcs: number; others: number; opens: number; marks: number };
};

type Action =
  | { kind: "commit"; bytes: number }
  | { kind: "mark" }
  | { kind: "hidden" }
  | { kind: "arrive"; seq: number }
  | { kind: "chunk" }
  | { kind: "fail" }
  | { kind: "idle" }
  | { kind: "rpc" }
  | { kind: "other" }
  | { kind: "open" };

const uningested = (s: State) => s.wal.slice(s.ingested).reduce((n, b) => n + b, 0);

function maybeIngest(s: State, idle = false, hidden = 0): void {
  const trigger = idle && s.trigger === M ? M / 8 : s.trigger;
  if (s.ingesting || s.pending + hidden < trigger) return;
  if (s.trigger !== M && s.pending < s.trigger) s.early++;
  s.ingesting = true;
  s.heard = false;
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
  s.trigger = M;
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
  if (s.left.commits > 0 && s.left.marks > 0) out.push({ kind: "mark" });
  if (s.check !== undefined) out.push({ kind: "hidden" });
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
    case "mark":
      s.left.commits--;
      s.left.marks--;
      s.wal.push(1);
      s.mark = s.wal.length;
      s.inFlight.push(s.mark);
      other();
      return;
    case "hidden": {
      const { through, took } = s.check!;
      s.check = undefined;
      const fresh = s.mark > through;
      const counts = s.trigger === M || v === "hidden while raised";
      const past = counts && (took || s.heard) && (fresh || v === "no through filter");
      if (past && fresh && s.mark <= s.ingested) s.stale++;
      maybeIngest(s, true, past ? M : 0);
      return;
    }
    case "arrive":
      s.inFlight = s.inFlight.filter((q) => q !== a.seq);
      if (a.seq <= s.ingested || s.measured.includes(a.seq)) s.ahead++;
      if (a.seq === s.mark) s.heard = true;
      s.pending += s.wal[a.seq - 1]!;
      other();
      maybeIngest(s);
      return;
    case "chunk":
      return chunk(s, v);
    case "fail":
      s.left.failures--;
      s.failed = true;
      if (s.fold!.by === "trigger") {
        s.trigger = s.pending + M;
        s.heard = false;
      }
      endFold(s);
      return;
    case "idle":
      s.left.idles--;
      maybeIngest(s, true);
      if (!s.ingesting && s.heard && s.check === undefined) s.check = { through: s.ingested, took: v === "marks read early" };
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
      if (s.mark > s.ingested) s.heard = true;
      s.trigger = M;
      other();
      maybeIngest(s);
      return;
  }
}

function violation(s: State, oneHost: boolean): string | undefined {
  if (s.selfFolds > 2) return `NoBusyLoop: ${s.selfFolds} folds started with nothing new between them`;
  if (s.early > 0) return `RetryWaits: a fold of the trigger started under the raised trigger ${s.trigger} with ${s.pending} bytes pending`;
  if (s.empty > s.ahead + s.behind + s.stale) return `NoWastedFold: ${s.empty} folds of the trigger found nothing, with the count put ahead of the WAL ${s.ahead} times, ${s.behind} waiting on a tab's fold and ${s.stale} hidden counts of a delete already folded`;
  const quiet = !s.fold && s.inFlight.length === 0;
  if (quiet && oneHost) {
    const limit = s.failed ? Math.max(M, s.trigger) : M;
    if (uningested(s) >= limit) return `TriggerHolds: a quiet host with ${uningested(s)} bytes uningested and ${s.pending} pending (trigger ${s.trigger})`;
  }
  if (quiet && !oneHost && s.pending < uningested(s)) return `TriggerHolds: ${s.pending} bytes pending, under the ${uningested(s)} bytes uningested`;
  return undefined;
}

const encode = (s: State) => JSON.stringify({ ...s, inFlight: [...s.inFlight].sort((a, b) => a - b) });
const decode = (k: string): State => JSON.parse(k) as State;
const COMMITS = Number(process.env.FORMAL_PENDING_COMMITS ?? 3);
const show = (a: Action) => (a.kind === "commit" ? `commit ${a.bytes}` : a.kind === "arrive" ? `row ${a.seq} arrives` : a.kind === "mark" ? "commit a range delete" : a.kind);

function explore(v: Variant, oneHost: boolean): { found?: string; states: number } {
  const start: State = {
    wal: [],
    ingested: 0,
    inFlight: [],
    pending: 0,
    trigger: M,
    ingesting: false,
    fold: undefined,
    selfFolds: 0,
    failed: false,
    ahead: 0,
    queued: false,
    behind: 0,
    measured: [],
    empty: 0,
    mark: 0,
    heard: false,
    check: undefined,
    stale: 0,
    early: 0,
    left: { commits: COMMITS, failures: 1, idles: 2, rpcs: 1, others: oneHost ? 0 : 1, opens: 1, marks: oneHost ? 1 : 0 },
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
  console.log(`NoBusyLoop, NoWastedFold, TriggerHolds, RetryWaits hold with ${oneHost ? "one host" : "another host folding"}: ${r.states} states`);
}
let weak = 0;
const variants = ["no heard", "heard always", "no chunk subtraction", "hidden while raised", "marks read early", "no through filter"] as const;
for (const v of variants) {
  // The range delete runs with one host only.
  const r = v.startsWith("mark") ? explore(v, true) : [explore(v, true), explore(v, false)].find((x) => x.found);
  if (!r) {
    weak++;
    console.error(`model too weak: broken variant "${v}" passed`);
  } else if (process.env.FORMAL_PENDING_SHOW) console.log(`broken "${v}": ${r.found}`);
}
if (weak) process.exit(1);
console.log(`caught ${variants.length} broken variants`);
