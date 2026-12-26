/**
 * Exhaustive check: every power-loss crash state recovers to a log prefix,
 * including a second power loss during or after the first recovery.
 *
 * Run: pnpm --filter @opfs-lsm/kv formal:power-loss
 *
 * Every workload of up to MAX_CMDS commands runs on the model in model.ts:
 * appends, ingests (of every waiting record, or of the oldest one: a chunk
 * of a flush), compactions (alone, or with a flush between the merge and
 * the install), an ingest or a compaction whose IndexedDB commit fails
 * while the host goes on, sweeps with no install before them, and removals
 * (`destroyDb`, then an open). Workloads that write the same durable ops
 * leave the same crash states, so each list of ops is checked once.
 * For every triple (WAL database prefix, destroyed-row prefix, OPFS prefix)
 * of its durable ops: open (`reconcile`), read, recover (sweep, ingest,
 * compact), keep writing, and crash again at every triple of the recovery's
 * ops. Properties:
 * - PowerPrefix: every read is the state after one log prefix (the writes
 *   since its last removal or full-range delete), and the database always
 *   opens. A read through
 *   a manifest whose runs hold other writes than it was written over is no
 *   prefix. At the crash during or after a recovery, the browser may also
 *   throw away both IndexedDB databases: each OPFS prefix alone is a crash
 *   state too;
 * - HeadPast: after an open and after each step of a recovery, the head is
 *   at or past the `through` of every manifest on disk, so no append takes
 *   a seq a manifest names (design.md, "The invariant", fact 2);
 * - ProcessAll: a cut that is a prefix of the global order (a process
 *   crash) reads every acked write;
 * - RecoveryStable: recovery's ingest and compaction change no read, leave
 *   a healthy database (`checkDatabase`), and later writes read back.
 * Every workload runs twice: once with reclaim, and once with a tab holding
 * the reclaim lock throughout, so the host removes no manifest or run.
 * - DestroyHolds: a crash that keeps any op after the commit point of a
 *   removal reads the state after it or later. The commit is
 *   strict, so no power loss keeps such an op without it (`possibleCut`).
 * - RemoveClean: from every crash state, `destroyDb` leaves no WAL database
 *   and no OPFS file, and an open after it reads empty.
 * - WalLost: after recovery and the writes that follow it are flushed,
 *   the browser throwing away the WAL database alone changes no read. A
 *   row a crash left in the row store never empties a database born after
 *   it. Large values are rows of that database, so with one stored the read
 *   is only held to be a log prefix.
 *
 * Large values: every workload runs again, one command shorter, with each
 * write a large put of one key (model.ts), and so do a few longer workloads
 * picked for them (`LARGE_WORKLOADS`). A read that reaches a large put whose
 * value is not stored is no prefix.
 * Broken variants (build on the newest manifest, no head raise, an adopt or
 * a removal's empty commit that moves the head and not the key generator,
 * no fallback, no newer-manifest adoption, a removal's empty commit at the
 * default durability, six wrong removals or births, and a
 * sweep that removes the runs of a manifest numbered past the recorded
 * one, with HeadPast and by its reads alone, a recovery that takes a
 * manifest without looking for the values it lists, alone and after a flush
 * that committed nothing strict before its run, and a sweep that frees a
 * value the recorded manifest lists) must
 * each fail, so the model is strong enough to see the bugs the crash suite
 * found.
 *
 * CorruptRefuse: after every workload, a run of the recorded manifest is
 * removed (corruption, which no power loss produces). Unless an intact
 * manifest holds every ingested seq, open must refuse, and open, sweep,
 * ingest and compaction must write nothing; with one, the read must still
 * hold every acked write. The rule from before the fix (`lossyRecovery`) must
 * fail this check.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cloneDisk, cloneOpfs, count, type Cut, Dangling, DESTROYED, type Disk, eachKept, emptyDisk, isLarge, Mixed, possibleCut, Refused, replay, Stuck, Sys, visible, type Op, type Variant } from "./model.js";

const MAX_CMDS = Number(process.env.FORMAL_POWER_CMDS ?? 6);
/** Power losses in a row: the first, then one during or after each recovery. */
const CRASHES = Number(process.env.FORMAL_POWER_CRASHES ?? 2);
type Cmd = "append" | "update" | "clear" | "ingest" | "ingestOne" | "ingestFail" | "compact" | "compactFlush" | "compactFail" | "sweep" | "remove";
/** The bound's commands. A full-range delete runs in `LARGE_WORKLOADS`, where it frees every value. */
const CMDS: Cmd[] = ["append", "ingest", "ingestOne", "ingestFail", "compact", "compactFlush", "compactFail", "sweep", "remove"];
/** Writes after the first recovery, before the second crash. */
const AFTER: Cmd[] = ["append", "ingest", "update", "compact"];

class Violation extends Error {}

/**
 * Longer than the bound, for large values. The first: a value two flushes
 * and a compaction left unreferenced is freed, with the record that replaced
 * it truncated, so a crash state that keeps the delete and only the first
 * manifest has that manifest refer to a value that is gone. The third: a
 * full-range delete leaves every value unreferenced once a compaction folds
 * it over them.
 */
const LARGE_WORKLOADS: Cmd[][] = [
  ["append", "ingest", "append", "ingest", "append", "ingest", "compact"],
  ["append", "append", "ingestOne", "ingest", "compact", "append", "ingest", "sweep"],
  ["append", "ingest", "append", "ingest", "clear", "ingest", "compact", "append"],
  ["append", "ingest", "append", "ingestFail", "ingest", "compactFail", "compact", "sweep"],
];

/** Every workload of up to `max` commands. With large values, one command shorter, then `LARGE_WORKLOADS`. */
function* workloads(max: number, v: Variant = {}): Generator<Cmd[]> {
  const depth = v.large ? max - 1 : max;
  const rec = function* (prefix: Cmd[]): Generator<Cmd[]> {
    if (prefix.length > 0) yield prefix;
    if (prefix.length === depth) return;
    for (const c of CMDS) yield* rec([...prefix, c]);
  };
  yield* rec([]);
  if (v.large) yield* LARGE_WORKLOADS;
}

function run(sys: Sys, cmd: Cmd): void {
  // After a removal, the next command opens the database again.
  if (cmd !== "remove" && sys.idb === undefined) sys.reconcile();
  if (cmd === "append") sys.append();
  else if (cmd === "update") sys.appendAfter();
  else if (cmd === "clear") sys.clear();
  else if (cmd === "ingest") sys.ingest();
  else if (cmd === "ingestOne") sys.ingest(true);
  else if (cmd === "ingestFail") sys.ingest(false, true);
  else if (cmd === "compactFlush") sys.compact(true);
  else if (cmd === "compactFail") sys.compact(false, true);
  else if (cmd === "sweep") sys.sweep();
  else if (cmd === "remove") sys.remove();
  else sys.compact();
}

/** The writes `log[0..k)` leaves: those since its last removal or full-range delete, less the large puts a newer one shadows. */
function stateAt(log: readonly number[], k: number): Set<number> {
  const prefix = log.slice(0, k);
  return visible(prefix.slice(prefix.lastIndexOf(DESTROYED) + 1));
}

function same(a: Set<number>, b: Set<number>): boolean {
  return a.size === b.size && [...a].every((id) => b.has(id));
}

/** The longest log prefix whose state is `got`, or a violation. */
function prefixOf(got: Set<number>, log: readonly number[], what: string): number {
  for (let k = log.length; k >= 0; k--) if (same(stateAt(log, k), got)) return k;
  throw new Violation(`${what}: read {${[...got].sort((a, b) => a - b).join(",")}}, not the state after a prefix of log [${log.join(",")}]`);
}

function read(sys: Sys, what: string): Set<number> {
  try {
    return sys.read();
  } catch (err) {
    if (err instanceof Stuck) throw new Violation(`${what}: does not open (${err.message})`);
    if (err instanceof Refused) throw new Violation(`${what}: refused a state a power loss leaves (${err.message})`);
    if (err instanceof Mixed) throw new Violation(`${what}: read no log prefix: ${err.message}`);
    if (err instanceof Dangling) throw new Violation(`${what}: read no log prefix: ${err.message}`);
    throw err;
  }
}

/** A recovery step on a power-loss state: a refusal is a violation. */
function step(sys: Sys, name: "sweep" | "ingest" | "compact", what: string): void {
  try {
    sys[name]();
  } catch (err) {
    if (err instanceof Refused) throw new Violation(`${what}: ${name} refused a state a power loss leaves (${err.message})`);
    throw err;
  }
}

/** Every cut of `ops` a power loss can leave. */
function* cuts(ops: readonly Op[]): Generator<Cut> {
  const n = count(ops);
  for (let idb = 0; idb <= n.idb; idb++) {
    for (let reg = 0; reg <= n.reg; reg++) {
      for (let opfs = 0; opfs <= n.opfs; opfs++) {
        const cut = { idb, reg, opfs };
        if (possibleCut(ops, cut)) yield cut;
      }
    }
  }
}

function describe(cut: Cut, ops: readonly Op[]): string {
  const n = count(ops);
  return `idb ${cut.idb}/${n.idb}, row ${cut.reg}/${n.reg}, opfs ${cut.opfs}/${n.opfs}`;
}

/** True when the cut keeps exactly the first k ops in global order for some k. */
function isProcessCut(ops: readonly Op[], cut: Cut): boolean {
  let gap = false;
  let ok = true;
  eachKept(ops, cut, (_, kept) => {
    if (kept && gap) ok = false;
    if (!kept) gap = true;
  });
  return ok;
}

/** Log entries in the ops a process cut keeps: acked write ids, and `DESTROYED` at each commit point. */
function committed(ops: readonly Op[], cut: Cut): number[] {
  const out: number[] = [];
  eachKept(ops, cut, (op, kept) => {
    if (!kept) return;
    if (op.store === "idb" && op.label.startsWith("append")) for (const [, id] of op.put ?? []) out.push(id);
    if (op.destroys) out.push(DESTROYED);
  });
  return out;
}

/**
 * DestroyHolds: the log entries a crash that keeps `cut` must read past. A
 * removal whose commit point came before a kept op of any store
 * stays done, so the read is the state after it or later.
 */
function destroyedBefore(ops: readonly Op[], cut: Cut): number {
  let entries = 0;
  let destroyed = 0;
  let through = 0;
  eachKept(ops, cut, (op, kept) => {
    if (op.store === "idb" && op.label.startsWith("append")) entries += op.put?.length ?? 0;
    if (op.destroys) destroyed = ++entries;
    if (kept) through = destroyed;
  });
  return through;
}

/**
 * WalLost: once `sys` flushed every write, an open with no WAL database reads
 * what `sys` reads. A large value is a row of that database: with one among
 * the writes of `log`, the open is held to read a prefix of it.
 */
function walLost(sys: Sys, v: Variant, where: string, log: readonly number[]): void {
  const flushed = new Sys(cloneDisk({ idb: sys.idb, reg: sys.reg, opfs: sys.opfs }), v, 950);
  run(flushed, "ingest");
  const want = read(flushed, `${where}: flushed`);
  const lost = new Sys(cloneDisk({ idb: undefined, reg: flushed.reg, opfs: flushed.opfs }), v, 960);
  const got = read(lost, `${where}: open after the WAL database is lost`);
  if (log.some(isLarge)) {
    prefixOf(got, log, `${where}: open after the WAL database is lost`);
    return;
  }
  if (!same(got, want)) {
    throw new Violation(`${where}: with the WAL database lost, open read {${[...got].join(",")}}, not {${[...want].join(",")}}`);
  }
}

/** RemoveClean: `destroyDb` on the crash state `st` leaves no trace, and an open after it reads empty. */
function removeClean(st: Disk, v: Variant, where: string): void {
  const sys = new Sys(cloneDisk(st), v, 900);
  sys.remove();
  if (!sys.gone()) throw new Violation(`${where}: destroyDb left ${sys.idb ? "the WAL database" : "OPFS files"}`);
  const got = read(sys, `${where}: open after destroyDb`);
  if (got.size > 0) throw new Violation(`${where}: open after destroyDb read {${[...got].join(",")}}`);
}

let states = 0;
/** Workloads checked: those whose durable ops no earlier one wrote. */
let traces = 0;

/**
 * Recover the crash state `st` of a run whose log was `log`, check it, and
 * when `depth` allows, crash again at every pair of the recovery's ops.
 */
function recover(st: Disk, log: readonly number[], mustHold: number | undefined, depth: number, v: Variant, where: string, destroyedThrough = 0): void {
  states++;
  removeClean(st, v, where);
  const sys = new Sys(cloneDisk(st), v, 1000 * depth + 1);
  const opened = read(sys, `${where}: open`);
  const k = prefixOf(opened, log, `${where}: open`);
  if (k < destroyedThrough) {
    throw new Violation(`${where}: a removal undone after its removes began: read the state after ${k} of ${destroyedThrough} log entries`);
  }
  if (mustHold !== undefined && !same(opened, stateAt(log, mustHold))) {
    throw new Violation(`${where}: a process crash lost acked writes: read the state after ${k} of ${mustHold}`);
  }
  const behind = sys.pastHead();
  if (behind) throw new Violation(`${where}: open: ${behind}`);
  const kept = log.slice(0, k);
  for (const name of ["sweep", "ingest", "compact"] as const) {
    step(sys, name, where);
    const sick = sys.problem();
    if (sick) throw new Violation(`${where}: unhealthy after recovery's ${name}: ${sick}`);
  }
  if (prefixOf(read(sys, `${where}: recovered`), kept, `${where}: recovery changed the read`) !== k) {
    throw new Violation(`${where}: recovery changed the read`);
  }
  for (const cmd of AFTER) run(sys, cmd);
  const full = [...kept, ...sys.acked];
  if (prefixOf(read(sys, `${where}: after writes`), full, `${where}: after writes`) !== full.length) {
    throw new Violation(`${where}: writes after recovery did not read back`);
  }
  walLost(sys, v, where, full);
  if (depth >= CRASHES) return;
  for (const cut of cuts(sys.ops)) {
    const proc = isProcessCut(sys.ops, cut) ? kept.length + committed(sys.ops, cut).length : undefined;
    recover(replay(st, sys.ops, cut), full, proc, depth + 1, v, `${where} → recovery crash (${describe(cut, sys.ops)})`, destroyedThrough);
  }
  // With both databases gone the row is gone too, so no removal is held: a log prefix is all that is left to promise.
  const n = count(sys.ops).opfs;
  for (let opfs = 0; opfs <= n; opfs++) {
    const files = replay(st, sys.ops, { idb: 0, reg: 0, opfs }).opfs;
    recover({ idb: undefined, reg: undefined, opfs: files }, full, undefined, depth + 1, v, `${where} → recovery crash (IndexedDB thrown away, opfs ${opfs}/${n})`);
  }
}

function checkWorkload(cmds: readonly Cmd[], v: Variant, depth: number, seen: Set<string>): void {
  const sys = new Sys(emptyDisk(), v, 1);
  sys.reconcile();
  for (const c of cmds) run(sys, c);
  // The same durable ops leave the same crash states, whichever commands wrote them.
  const trace = JSON.stringify(sys.ops);
  if (seen.has(trace)) return;
  seen.add(trace);
  traces++;
  const empty = emptyDisk();
  for (const cut of cuts(sys.ops)) {
    const proc = isProcessCut(sys.ops, cut) ? committed(sys.ops, cut).length : undefined;
    const kept = (store: Op["store"]) => sys.ops.filter((x) => x.store === store).slice(0, cut[store]).map((x) => x.label).join(", ");
    const where = `[${cmds.join(" ")}] crash: the WAL database keeps [${kept("idb")}], the row store keeps [${kept("reg")}], OPFS keeps [${kept("opfs")}]`;
    recover(replay(empty, sys.ops, cut), sys.acked, proc, depth, v, where, destroyedBefore(sys.ops, cut));
  }
}

function explore(v: Variant, maxCmds: number, depth: number): string | undefined {
  const seen = new Set<string>();
  for (const cmds of workloads(maxCmds, v)) {
    try {
      checkWorkload(cmds, v, depth, seen);
    } catch (err) {
      if (err instanceof Violation) return err.message;
      // A refusal anywhere in a power-loss run: recovery called it corruption.
      if (err instanceof Refused) return `[${cmds.join(" ")}]: refused a state a power loss leaves (${err.message})`;
      throw err;
    }
  }
  return undefined;
}

let refusals = 0;
let standIns = 0;

/**
 * CorruptRefuse on one workload: remove each run of the recorded manifest
 * in turn. Returns a violation, or undefined.
 */
function checkCorruptRun(cmds: readonly Cmd[], v: Variant): string | undefined {
  const live = new Sys(emptyDisk(), v, 1);
  live.reconcile();
  for (const c of cmds) run(live, c);
  if (!live.idb) return undefined;
  const gen = live.idb.generation ?? 0;
  const runs = gen === 0 ? [] : live.opfs.manifests.get(gen)!.runs;
  for (const path of runs) {
    const where = `[${cmds.join(" ")}] then run ${path} of manifest ${gen} removed`;
    const opfs = cloneOpfs(live.opfs);
    opfs.runs.delete(path);
    const { ingested } = live.idb;
    const standIn = [...opfs.manifests.values()].some((m) => m.through >= ingested && m.runs.every((p) => opfs.runs.has(p)));
    if (standIn) {
      const sys = new Sys({ ...cloneDisk(live), opfs }, v, 500);
      let got: Set<number>;
      try {
        got = sys.read();
      } catch (err) {
        if (err instanceof Refused || err instanceof Stuck) return `${where}: refused, though a manifest holds every ingested seq`;
        throw err;
      }
      if (!same(got, stateAt(live.acked, live.acked.length))) return `${where}: the stand-in lost acked writes`;
      standIns++;
      continue;
    }
    for (const name of ["read", "sweep", "ingest", "compact"] as const) {
      const sys = new Sys({ ...cloneDisk(live), opfs: cloneOpfs(opfs) }, v, 500);
      let refused = false;
      try {
        sys[name]();
      } catch (err) {
        if (!(err instanceof Refused)) throw err;
        refused = true;
      }
      if (sys.ops.length > 0) return `${where}: ${name} wrote ${sys.ops.map((o) => o.label).join(", ")}`;
      // A sweep skipped while a tab holds the reclaim lock writes nothing either.
      if (!refused && name === "read") return `${where}: open did not refuse`;
      if (refused) refusals++;
    }
  }
  return undefined;
}

function exploreCorrupt(v: Variant, maxCmds: number): string | undefined {
  for (const cmds of workloads(maxCmds)) {
    const found = checkCorruptRun(cmds, v) ?? checkCorruptRun(cmds, { ...v, held: true });
    if (found) return found;
  }
  return undefined;
}

/** The product still makes the decisions the model encodes. */
function sourceSync(): string[] {
  const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src");
  const read = (f: string) => fs.readFileSync(path.join(src, f), "utf8");
  const out: string[] = [];
  const need = (file: string, re: RegExp, what: string) => {
    if (!re.test(read(file))) out.push(`${file}: ${what}`);
  };
  need("host/ingest.ts", /reconcile\(wal, fs, trusted\)[\s\S]*loadRecorded\(fs, base\.generation\)[\s\S]*nextGeneration\(base\.top\)[\s\S]*publishL0[\s\S]*publishGeneration[\s\S]*through: last[\s\S]*advanceIngested/, "ingest builds on the recorded generation and numbers past the top manifest");
  need("host/compact.ts", /reconcile\(wal, fs, trusted\)[\s\S]*loadRecorded\(fs, base\.generation\)[\s\S]*nextGeneration\(base\.top\)[\s\S]*through: meta\.through[\s\S]*raiseGeneration/, "install builds on the recorded generation");
  need("idb/wal.ts", /async function advanceIngested[\s\S]*delete\(IDBKeyRange\.upperBound\(existing\)\)/, "advanceIngested keeps the records it folds until the next ingest");
  need("idb/wal.ts", /Math\.max\(head, through, floor\)/, "adopt raises head past every seq a manifest names");
  need("idb/wal.ts", /async function headOf\(tx: IDBTransaction, after: Seq\): Promise<Seq> \{\s*const wal = storeOf\(tx\);\s*if \(\(await reqToPromise\(wal\.getKey\(nextSeq\(after\)\)\)\) === undefined\) return after;\s*(?:\/\/[^\n]*\n\s*)*const last = await reqToPromise\(wal\.openKeyCursor\(IDBKeyRange\.bound\(after, Infinity, true\), "prev"\)\);\s*return asSeq\(last!\.key as number\);/, "the head is the floor when no record is at floor + 1, else the last WAL key");
  need("idb/wal.ts", /headOf\(tx, ingestedThrough\)[\s\S]*async function readUningested[\s\S]*?headOf\(tx, through\)/, "recovery and ingest look for the head past ingestedThrough");
  need("idb/wal.ts", /export async function measureUningested[\s\S]*?\{\s*const \{ records, bytes, head \} = await readUningested\(wal, cap\);/, "the ingest trigger reads the uningested tail through readUningested");
  need("host/ingest.ts", /const \{ records, bytes, through: ingested \} = await readUningested\(wal, limits\.maxBytes, head\);/, "ingest reads the uningested tail through readUningested");
  need("idb/wal.ts", /nextIngested = nextHead;\s*records\.delete\(IDBKeyRange\.upperBound\(head\)\);/, "an adopt that drops the records sets ingestedThrough to the new head, which is what holds it");
  need("idb/wal.ts", /if \(nextHead > head\) passKeyGenerator\(records, nextHead\);/, "adopt moves the key generator with the head, so no append takes a seq at or below it");
  need("idb/wal.ts", /const nextHead = follows \? head : asSeq\(Math\.max\(past, nextSeq\(head\)\)\);/, "an adopt that drops the records moves the head by at least one, so no seq names the state before the drop and the state after");
  need("idb/wal.ts", /const records = storeOf\(tx\);\s*for \(const appends of packs\(entries\)\) \{[\s\S]*?const add = records\.add\(record\);/, "an append takes the seq the key generator hands out");
  need("idb/wal.ts", /const seq = nextSeq\(tail\.head\);\s*const record = encodeOps\(decision\.ops\);\s*const records = storeOf\(tx\);\s*records\.add\(record, seq\);/, "update appends at the explicit key head + 1");
  need("idb/wal.ts", /if \(head > expect\.head\) passKeyGenerator\(records, head\);\s*meta\.put\(head, META_INGESTED\);/, "the empty commit moves the key generator with the head, and ingestedThrough holds the head");
  need("idb/wal.ts", /meta\.put\(Math\.max\(knownTop, top, generation\), META_TOP\)/, "adopt keeps the highest manifest number seen");
  need("recover.ts", /Math\.max\(numbers\[0\] \?\? GENERATION_NONE, meta\.top, recordedGeneration\(meta\)\)/, "new manifests number past every number in use");
  need("recover.ts", /m\.through > meta\.head && \(await intact\(m\)\)/, "reconcile adopts an intact manifest past the head first");
  need("recover.ts", /if \(m === "corrupt"\) throw new CorruptDatabaseError\(`manifest \$\{recorded\} does not decode`\);\s*if \(m !== "missing"\) \{\s*if \(await isIntact\(fs, m\)\) return undefined;[\s\S]*?other\.through >= meta\.ingestedThrough && \(await intact\(other\)\)\) return other;\s*\}\s*throw new CorruptDatabaseError/, "a recorded manifest that is there but broken is replaced only by one that holds every ingested seq, else recovery throws");
  need("host/engine-host.ts", /reconcile\(wal, fs, trusted\)[\s\S]*liveRuns\(fs, generation, destroyedTop\)/, "reclaim sweeps against the reconciled generation's runs");
  need("db.ts", /const recovering = reconcileOpen\(wal, tabFs, \(\) => ingest\.repair\(name\)\);[\s\S]*await boot\(recovering, head\);/, "openDb reconciles during its first catch-up, and the host writes what it finds to repair");
  need("recover.ts", /export async function reconcileOpen[\s\S]*?if \(meta\.generation !== undefined\) \{\s*(?:\/\/[^\n]*\n\s*)*if \(!\(\(numbers\[0\] \?\? GENERATION_NONE\) > meta\.generation\)\) return true;\s*\} else if \(numbers\.length === 0 && meta\.head === SEQ_ZERO && !\(await hasDestroyed\(wal\.dbName\)\)\) \{\s*if \(await recordNew\(wal\)\) return false;\s*\}\s*await repair\(\);\s*return false;/, "an open keeps the recorded manifest only when no manifest is numbered past it, records generation 0 itself only with no record, no manifest and no row, and has the host reconcile otherwise");
  need("recover.ts", /async function choose\([\s\S]*?const longer = await longerPrefix\(fs, meta, numbers, intact\);\s*if \(longer\) return longer;/, "the open's check and reconcile share rule 1");
  need("idb/wal.ts", /export async function recordNew[\s\S]*?wal\.db\.transaction\(STORES, "readwrite"\);[\s\S]*?const fresh = \(await metaGenerationOpt\(meta, META_GENERATION\)\) === undefined && \(await headOf\(tx, SEQ_ZERO\)\) === SEQ_ZERO;\s*if \(fresh\) \{\s*meta\.put\(SEQ_ZERO, META_INGESTED\);\s*meta\.put\(GENERATION_NONE, META_GENERATION\);\s*meta\.put\(GENERATION_NONE, META_TOP\);/, "a new database's generation 0 is what adopt writes for the empty manifest, and only while meta reads what the open read: no generation and no record, so every key 0");
  need("host/engine-host.ts", /async function repair\(\): Promise<void> \{\s*await exclusive\(\(\) =>\s*withStores\(async \(wal, fs\) => \{\s*trusted = \(await reconcile\(wal, fs, undefined\)\)\.generation;/, "the host repairs for a tab in its exclusive section, with no generation trusted");
  need("db.ts", /const \[kept, tail\] = await Promise\.all\(\[recovering, reading\.catch\(\(\) => undefined\)\]\);\s*if \(tail && kept && \(await follow\(tail\)\) === "done"\) return;[\s\S]*?await sync\(\);/, "openDb applies the tail it read meanwhile only when reconcile wrote nothing, and reads again otherwise");
  need("recover.ts", /if \(!pick\) return \{ generation: meta\.generation!, top \};[\s\S]*?return adopted \? \{ generation: pick\.generation, top \} : undefined;/, "reconcile keeps the recorded generation when no rule picks another, and tries again when adopt loses a race");
  need("db.ts", /head\.manifest = loadGeneration\(fs, newest\)/, "the manifest an open reads ahead of IndexedDB is the manifest file");
  need("db.ts", /const early = started\?\.generation === generation \? started : undefined;/, "a load takes the manifest and runs read ahead only for its own generation");
  need("db.ts", /const manifest = early\?\.manifest \?\? loadGeneration\(fs, generation\);\s*const files = runsOfCopy\(copy, generation\) \?\?[\s\S]*?const meta = failed \? undefined : await manifest;\s*if \(failed \|\| gone \|\| !meta \|\|[^\n]*\n\s*dropRuns\(held\);\s*unpin\(\);\s*if \(failed\) throw failed\.reason;\s*return !gone && !!meta;/, "a load from the manifest copy fails without the manifest file");
  need("db.ts", /catchUpToWal = coalesced\(async \(\) => \{\s*await retrying<"done">\(\(\) =>\s*closed \? Promise\.resolve\("done"\) : wal\.tail\([\s\S]*async function retrying[\s\S]*?holdingFiles\(name, async \(\) => \{\s*for \([^)]*\) \{\s*const step = await attempt\(\);/, "sync retries under the reclaim lock and repairs when the recorded generation does not load");
  need("db.ts", /if \(step === "gone"\) \{\s*if \(\+\+gone >= GENERATION_RETRIES\)[^\n]*\n(\s*\/\/[^\n]*\n)*\s*await ingestClient\.repair\(name\);/, "a load that finds files gone under the lock has the host reconcile");
  need("host/engine-host.ts", /ingestChunk\([^;]*trusted[^;]*;\s*[^\n]*\n\s*await unlessHeld\(name, \(\) => reclaimManifests\(fs, folded\.generation\)\)/, "a flush removes old manifests after recording, unless a tab holds the reclaim lock");
  need("host/engine-host.ts", /async function sweepAt\(fs: AsyncFs, wal: IdbWal, toSweep: \(\) => Promise<Generation \| undefined>\): Promise<void> \{\s*const removal = async \(\): Promise<void> => \{\s*const generation = await toSweep\(\);\s*if \(generation === undefined\) return;\s*trusted = generation;\s*await sweep\(fs, generation, \(await wal\.meta\(\)\)\.destroyedTop\);[\s\S]*?\};\s*if \(!\(await unlessHeld\(name, removal\)\)/, "a sweep runs against the generation its caller finds, only when there is one, and unless a tab holds the reclaim lock");
  need("host/engine-host.ts", /async function reclaim\(fs: AsyncFs, wal: IdbWal\): Promise<void> \{\s*await sweepAt\(fs, wal, async \(\) => \(await reconcile\(wal, fs, trusted\)\)\.generation\);/, "reclaim sweeps after reconciling");
  need("host/engine-host.ts", /async function sweepIdle\(fs: AsyncFs, wal: IdbWal\): Promise<void> \{\s*await sweepAt\(fs, wal, \(\) => standing\(wal, fs, trusted\)\);/, "the sweep of a pass that installed nothing runs only for a recorded generation that reconcile would keep");
  need("recover.ts", /export async function standing\([^)]*\): Promise<Generation \| undefined> \{\s*const \[meta, numbers\] = await Promise\.all\(\[wal\.meta\(\), manifestNumbers\(fs\)\]\);\s*if \(meta\.generation === undefined \|\| \(await choose\(wal, fs, meta, numbers, trusted\)\)\) return undefined;\s*return meta\.generation;/, "standing answers with the recorded generation only when reconcile would write nothing");
  need("host/engine-host.ts", /trusted = await installStep\(fs, wal, next, trusted\);\s*await reclaim\(fs, wal\);\s*return true;[\s\S]*?if \(!landed\) return "done";\s*steps \+= 1;[\s\S]*?if \(steps === 0\) \{\s*await exclusive\(\(\) => withWal\(\(wal\) => sweepIdle\(fs, wal\)/, "an install whose commit fails removes no file, and a pass that installed nothing sweeps");
  need("host/engine-host.ts", /async function sweep\(fs: AsyncFs, generation: Generation, destroyedTop: Generation\): Promise<void> \{\s*const live = await liveRuns\(fs, generation, destroyedTop\);\s*await reclaimManifests\(fs, generation\);\s*if \(!\(await reclaimRuns\(fs, await listRuns\(fs\), live\)\)\) \{\s*swept = \{ generation, destroyedTop \};\s*\}\s*\}/, "a sweep reads the live runs, then removes the older manifests, then the runs that are not live");
  need("host/reclaim.ts", /const runs = \(await loadRecorded\(fs, recorded\)\)\.runs;[\s\S]*?for \(const n of await manifestNumbers\(fs\)\) \{\s*if \(n <= recorded \|\| n <= destroyedTop\) break;\s*const m = await readManifest\(fs, n\);\s*if \(typeof m === "object"\) newer\.push\(\.\.\.m\.runs\);\s*\}\s*return \[\.\.\.runs, \.\.\.newer\]\.map\(/, "the live runs are those of the recorded manifest and of every manifest numbered past it and past destroyedTop");
  need("host/engine-host.ts", /const folded = await ingestChunk\([^;]*;\s*(\/\/[^\n]*\n\s*)*await unlessHeld\(name, \(\) => reclaimManifests\(fs, folded\.generation\)\);[\s\S]*?recycleEngine\(budget\.wasmRecycleBytes\);\s*pastStop = false;\s*trusted = chunk\.generation;/, "a flush whose commit fails removes no manifest and leaves the generation the host trusts");
  need("host/compact.ts", /await raiseGeneration\(wal, generation, manifest\);\s*return generation;/, "install removes no file");
  need("recover.ts", /export async function recordEmpty[\s\S]*?const floor = atLeast\(known, \{ head: nextSeq\(await highestThrough\(fs, numbers, meta\.head\)\), top \}\);\s*return \(await emptyWal\(wal, \{ expect: meta, \.\.\.floor \}\)\) \? floor : undefined;/, "the empty commit records generation 0 past every seq the WAL or a manifest names, and past a row already there");
  need("idb/wal.ts", /export function emptyWal\([\s\S]*?const \{ expect, head, top \} = emptied;[\s\S]*?meta\.put\(head, META_INGESTED\);[\s\S]*?meta\.put\(top, META_DESTROYED_TOP\);\s*\}, \{ durability: "strict" \}\);/, "the empty commit is strict and records destroyedTop");
  need("idb/wal.ts", /async function ifMetaIs\([\s\S]*?wal\.db\.transaction\(STORES, "readwrite", options\);\s*const done = txDone\(tx\);\s*const same = sameMeta\(await readMeta\(tx\), expect\);\s*if \(same\) await write\(tx\);/, "adopt and the empty commit write in the transaction that read meta, and only while it reads what their caller read");
  need("recover.ts", /for \(const n of numbers\) \{\s*if \(n <= meta\.destroyedTop\) break;\s*const m = await readManifest\(fs, n\);\s*if \(m === "corrupt"\)[^\n]*\n\s*if \(m !== "missing" && \(await intact\(m\)\)\) return m;/, "rule 3 adopts no manifest from before a destroy, and skips one whose runs are gone");
  need("destroy.ts", /withLock\(\s*openLock\(name\),[\s\S]*?withLock\(\s*compactLock\(name\),[\s\S]*?withLock\(\s*ingestLock\(name\),[\s\S]*?const files = await findFiles\(\);\s*const wal = await openAlone\(name\);[\s\S]*?if \(!wal && !files\) return;\s*const known = await readDestroyed\(name\);\s*const floor = wal \? await recordEmpty\(wal, files, known\) : await floorOfFiles\(files!, known\);\s*if \(floor\) await recordDestroyed\(name, floor\);\s*await files\?\.removeFolder\(\);\s*if \(wal\) await deleteWal\(wal\);/, "destroyDb fences, commits empty, writes the row, removes the files, then deletes the WAL database");
  need("idb/destroyed.ts", /export async function recordDestroyed[\s\S]*?durability: "strict"[\s\S]*?Math\.max\(old\?\.head \?\? 0, floor\.head\), top: Math\.max\(old\?\.top \?\? 0, floor\.top\)/, "the row is written strict and never moves down");
  need("idb/wal.ts", /export function openDatabase[\s\S]*?indexedDB\.open\(name, how\.version\);[\s\S]*?req\.onupgradeneeded = \(ev\) => \{\s*if \(ev\.oldVersion !== 0\) return;/, "an open at a version upgrades an existing database with no change");
  need("destroy.ts", /async function openAlone[\s\S]*?openDatabase\(idbName\(name\), \{ version: version \+ 1 \}\)/, "destroyDb opens the WAL database one version up, which closes every other connection");
  need("recover.ts", /if \(meta\.generation === undefined\) \{\s*const known = await readDestroyed\(wal\.dbName\);\s*if \(known\) \{\s*(\/\/[^\n]*\n\s*)*const outgrown = \(numbers\[0\] \?\? GENERATION_NONE\) > known\.top;\s*const born = outgrown \? known : atLeast\(known, \{ head: nextSeq\(await highestThrough\(fs, numbers, meta\.head\)\), top \}\);\s*if \(!\(await emptyWal\(wal, \{ expect: meta, \.\.\.born \}\)\)\) return undefined;[^\n]*\n(\s*\/\/[^\n]*\n)*\s*await forgetDestroyed\(wal\.dbName, known\);\s*(\/\/[^\n]*\n\s*)*if \(outgrown\) return undefined;/, "rule 0: a WAL database with no generation and a row is born past the row, strict, before the row is forgotten; a manifest past the row's top births at the row and runs rules 1 to 3");
  need("recover.ts", /export async function floorOfFiles[\s\S]*?if \(numbers\.length === 0\) return undefined;\s*return atLeast\(known, \{ head: nextSeq\(await highestThrough\(fs, numbers, SEQ_ZERO\)\), top: numbers\[0\]! \}\);/, "with no WAL database, the row comes from the manifests on disk");
  // Large values (design.md, "Large values").
  need("idb/wal.ts", /records\.add\(record, seq\);\s*decision\.large\.forEach\(\(value, at\) => records\.add\(value, \[seq, at\]\)\);/, "an update's commit stores its large values with its record");
  need("idb/wal.ts", /if \(large\.length\) add\.onsuccess = \(\) => large\.forEach\(\(value, at\) => records\.add\(value, \[add\.result, at\]\)\);/, "an append's commit stores its large values with its record");
  need("store/fold.ts", /: \{ kind: "put", key: op\.key, value: u32\(op\.at\), seq: rec\.seq, large: true \},/, "a flush folds a large put into an entry that refers to its value");
  need("host/ingest.ts", /if \(folded\.entries\.some\(\(e\) => e\.kind === "put" && e\.large\)\) await syncAppends\(wal, last\);[\s\S]*?publishL0\(/, "a flush whose run refers to a large value first has the appends put on disk");
  need("idb/wal.ts", /export async function syncAppends[\s\S]*?wal\.db\.transaction\(META_STORE, "readwrite", \{ durability: "strict" \}\);\s*storeOf\(tx, META_STORE\)\.put\(through, META_VALUES_SYNCED\);/, "that commit is strict, and writes");
  need("recover.ts", /const intact = async \(m: GenerationMeta\) => \(await isIntact\(fs, m\)\) && \(await hasValues\(wal, refsOf\(m\.runs\)\)\);/, "a manifest other than the recorded one is intact only with the values its runs refer to stored");
  need("recover.ts", /if \(m !== "missing"\) \{\s*if \(await isIntact\(fs, m\)\) return undefined;/, "the recorded manifest is intact by its runs alone");
  need("idb/wal.ts", /const found = await Promise\.all\(keys\.map\(\(key\) => reqToPromise\(store\.getKey\(key\)\)\)\);\s*return found\.every\(\(key\) => key !== undefined\);/, "a value is stored when its key is in the WAL database");
  need("host/values.ts", /const alone = generation === GENERATION_NONE \? numbers\.length === 0 : numbers\.length === 1 && numbers\[0\] === generation;/, "values are freed only with the recorded manifest alone in m/");
  need("host/values.ts", /const listed = new Set\(refsOf\(\(await loadRecorded\(fs, generation\)\)\.runs\)\.map\(valueId\)\);/, "the values the recorded manifest lists are never freed");
  need("idb/wal.ts", /records\.delete\(IDBKeyRange\.upperBound\(Math\.min\(ingested, through\)\)\);[\s\S]*?records\.delete\(IDBKeyRange\.upperBound\(head\)\);/, "an adopt deletes records by seq, and leaves the large values to the sweeps");
  need("opfs/browser-fs.ts", /export async function findRemovableBrowserFs\([\s\S]*?const \[parent, root\] = found;\s*return \{\s*\.\.\.readFolder\(root\),\s*async removeFolder\(\) \{\s*await ignoreNotFound\(root\.removeEntry\("m", \{ recursive: true \}\)\);\s*await ignoreNotFound\(parent\.removeEntry\(dbName, \{ recursive: true \}\)\);\s*\},/, "the folder removal takes m/ first, then the folder");
  need("host/shared-worker.ts", /new EngineHost\(findBrowserFs\b/, "the SharedWorker host finds the folder and never creates it");
  need("host/engine-host.ts", /const wal = await openExistingWal\(name\);/, "the host opens the WAL database only if it exists");
  for (const [file, re, what] of [
    ["host/engine-host.ts", /TabWal\.open|openBrowserFs|\{ create:/, "the host creates no store"],
    ["host/shared-worker.ts", /openBrowserFs/, "the SharedWorker creates no folder"],
  ] as const) {
    if (re.test(read(file))) out.push(`${file}: ${what}`);
  }
  return out;
}

function main(): void {
  console.log(`bound: workloads of up to ${MAX_CMDS} appends/ingests/compactions/failed commits/sweeps/removals, every (WAL database, row, OPFS) prefix triple,`);
  console.log(`       then recovery + [${AFTER.join(", ")}] and every triple of the next crash, ${CRASHES} crashes deep`);
  console.log(`       and again with every write a large put, up to ${MAX_CMDS - 1} commands and ${LARGE_WORKLOADS.length} longer workloads`);
  console.log("property: PowerPrefix, HeadPast, ProcessAll, RecoveryStable, DestroyHolds, RemoveClean, WalLost");

  const drift = sourceSync();
  if (drift.length > 0) {
    console.error("\nFAIL source sync: the model no longer matches the product");
    for (const d of drift) console.error(`  ${d}`);
    process.exit(1);
  }

  const broken: [string, Variant][] = [
    ["ingest builds on the newest manifest file", { buildOnNewest: true }],
    ["adopting a manifest leaves head where it was", { noHeadRaise: true }],
    ["adopt moves the head and leaves the key generator behind", { adoptKeepsGenerator: true }],
    ["the empty commit of destroyDb moves the head and leaves the key generator behind", { destroyKeepsGenerator: true }],
    ["no fallback when the recorded manifest is gone", { noFallback: true }],
    ["a newer manifest past the head is never adopted", { noNewerAdopt: true }],
    ["a manifest number is reused after recovery records an older one", { reuseNumbers: true }],
    ["the empty commit of destroyDb is at the default durability", { destroyRelaxed: true }],
    ["recovery falls back to a manifest from before a removal", { fallBehindDestroy: true }],
    ["destroyDb writes no row", { removeNoRow: true }],
    ["destroyDb writes the row at the default durability", { rowRelaxed: true }],
    ["recovery ignores the row", { birthIgnoresRow: true }],
    ["rule 0 takes its floor from the files on disk", { birthFloorFromDisk: true }],
    ["rule 0 commits at the default durability, then forgets the row", { birthRelaxed: true }],
    ["rule 0 births past a row that a later database outgrew", { birthOverOutgrown: true }],
    ["destroyDb deletes the WAL database before it writes the row", { dropFirst: true }],
    ["a sweep removes the runs of a manifest numbered past the recorded one", { sweepDropsNewerRuns: true }],
    ["a sweep removes the runs of a manifest numbered past the recorded one, by its reads alone", { sweepDropsNewerRuns: true, headUnchecked: true }],
    ["recovery takes a manifest as intact without looking for the large values it lists", { noValueCheck: true, large: true }],
    ["a flush commits nothing strict before a run that refers to a large value, and recovery does not look for the value", { noSyncBeforeRun: true, noValueCheck: true, large: true }],
    ["a sweep frees a large value the recorded manifest lists", { freeListed: true, large: true }],
  ];
  for (const [name, v] of broken) {
    const found = explore(v, MAX_CMDS, 1) ?? explore({ ...v, held: true }, MAX_CMDS, 1);
    if (!found) {
      console.error(`\nFAIL model too weak: the broken variant "${name}" passes`);
      process.exit(1);
    }
    console.log(`  broken variant caught: ${name}`);
  }

  const lossy = exploreCorrupt({ lossyRecovery: true }, MAX_CMDS);
  if (!lossy) {
    console.error(`\nFAIL model too weak: the broken variant "a missing run of the recorded manifest falls back like a missing manifest" passes`);
    process.exit(1);
  }
  console.log("  broken variant caught: a missing run of the recorded manifest falls back like a missing manifest");

  states = 0;
  traces = 0;
  const started = performance.now();
  const violation =
    explore({}, MAX_CMDS, 1) ?? explore({ held: true }, MAX_CMDS, 1) ?? explore({ large: true }, MAX_CMDS, 1) ?? explore({ large: true, held: true }, MAX_CMDS, 1);
  if (violation) {
    console.error(`\nFAIL PowerPrefix after ${states} crash states`);
    console.error(violation);
    process.exit(1);
  }
  console.log(`\nPASS PowerPrefix — ${states} crash states of ${traces} distinct lists of durable ops (${CRASHES} power losses deep) in ${Math.round(performance.now() - started)} ms`);
  console.log(`PASS RemoveClean — destroyDb from each of the ${states} crash states left no WAL database and no file`);
  console.log(`PASS WalLost — losing only the WAL database after each of the ${states} recoveries changed no read, or with a large value stored, left a log prefix`);

  const corrupt = exploreCorrupt({}, MAX_CMDS);
  if (corrupt) {
    console.error("\nFAIL CorruptRefuse");
    console.error(corrupt);
    process.exit(1);
  }
  console.log(`PASS CorruptRefuse — ${refusals} refusals that wrote nothing, ${standIns} lossless stand-ins`);
}

main();
