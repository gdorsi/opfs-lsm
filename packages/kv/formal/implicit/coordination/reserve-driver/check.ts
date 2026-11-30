/**
 * The reserve driver: the real transition table `step`
 * (src/host/reserve.ts), driven the way `onReserve`, `moveReserve`, `act`,
 * `target`, `startWatch`, `addWatcher` and `removeWatcher` drive it
 * (src/host/engine-host.ts), by two hosts that share the saved state, over
 * every interleaving up to the bounds below. docs/reserve.md states the
 * table row by row and tests/reserve-step.test.ts checks each row; what the
 * hosts rely on across rows was checked nowhere.
 *
 * Run: pnpm --filter @opfs-lsm/kv exec tsx formal/implicit/coordination/reserve-driver/check.ts
 *
 * The world: the saved state and the saved asks, the reserve file's size,
 * each host's watch (its `reserveBytes`, and whether it holds the watch
 * lock), the WAL's head and `ingestedThrough`, the chain one host runs in
 * the exclusive section (its local state, the effect it awaits), and the
 * jobs waiting for that section. A host's event takes the early skip
 * against the saved state of the moment, or waits; a refused write and
 * `full-done` always wait. A pull goes to every watching host with a fresh
 * id at any time. Each offer posted gets one `full-done`, which goes to
 * every watching host; an offer posted while one is unanswered gets none
 * of its own, as the holder answers one at a time. A host can start or end a
 * watch, and the host running a chain can end at any await, before the
 * save. A fill fits or is refused; a refused fill leaves the file as it was.
 * Properties:
 * - ChainEnds: a chain steps at most 4 times;
 * - FileAgrees: with no chain running and none waiting, `held b` saved means
 *   the file holds b bytes, unless a host ended mid-chain since the session
 *   began;
 * - NoAskLoop: an offer that is not a re-post for `full-pull` comes only
 *   after the previous one was answered at some head s and a settle had the
 *   log ingested through s, or after a session began or a host ended
 *   mid-chain ("never in a loop");
 * - Recoverable: from every quiet state where a watching host asks for a
 *   reserve, the answers to the offers posted, flushes and settles where the
 *   fill fits, and no pull, reach `held b`
 *   with b at least the largest ask and a file of b bytes. After a host
 *   ended mid-chain, a refused write may be needed too, as the doc says.
 * Ties to the source: a guard that engine-host.ts still drives `step` as
 * modeled (the early skip, the section's read and loop, the save after the
 * file work, the refused guard, the target, the session start, watch and
 * unwatch), and a run of the real `inspectReserve`, `fillReserve` and
 * `removeReserve` on a byte-budget folder for the file effects modeled.
 * Bounds: WAL seqs up to FORMAL_RESERVE_SEQ (default 2), `reserveBytes` 0
 * or R, a file and a saved state left from an earlier session, at most
 * FORMAL_RESERVE_WAITING (default 2) jobs waiting. The default takes about
 * a minute.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fillReserve, inspectReserve, removeReserve, RESERVE_PATH, step, type Reserve, type ReserveEffect, type ReserveEvent } from "../../../../src/host/reserve.js";
import { asSeq, type Seq } from "../../../../src/seq.js";
import { MemoryFs } from "../../../../src/testing.js";
import { BudgetFs } from "../../../../tests/sim/byte-budget.js";

const MAX_SEQ = Number(process.env.FORMAL_RESERVE_SEQ ?? 2);
const R = 4;
const HOSTS = 2;
const MAX_WAITING = Number(process.env.FORMAL_RESERVE_WAITING ?? 2);
const MAX_CHAIN = 4;
// A `full-done` waits once per watching host, so fewer than HOSTS waiting jobs would leave answers out.
if (!(Number.isInteger(MAX_SEQ) && MAX_SEQ >= 1 && Number.isInteger(MAX_WAITING) && MAX_WAITING >= HOSTS)) {
  throw new Error(`FORMAL_RESERVE_SEQ must be at least 1 and FORMAL_RESERVE_WAITING at least ${HOSTS}`);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const hostSource = fs.readFileSync(path.join(here, "../../../../src/host/engine-host.ts"), "utf8");
const guards: readonly [string, RegExp][] = [
  ["early skip", /if \(event\.kind !== "refused" && event\.kind !== "done" && \(await unmoved\(event\)\)\) return false;\s*return exclusive\(\(\) => moveReserve\(event\)\);/],
  ["unmoved reads the saved state", /const state = await withWal\(readReserve, \(\) => undefined\);\s*if \(!state\) return true;\s*const moved = step\(state, event\);\s*return moved\.next === state && moved\.effect\.kind === "none";/],
  ["section reads the saved state and the target", /const saved = await readReserve\(wal\);\s*const need = await target\(wal\);/],
  ["refused guard", /if \(event\.kind === "refused" && !need\) return false;/],
  [
    "chain loop, offer, then save",
    /let state = saved;\s*let offer = false;\s*for \(let next: ReserveEvent \| undefined = event\.kind === "settle" \? \{ \.\.\.event, target: need \} : event; next; \) \{\s*const moved = step\(state, next\);\s*state = moved\.next;\s*offer \|\|= moved\.effect\.kind === "release" \|\| moved\.effect\.kind === "offer";\s*next = await act\(fs, moved\.effect\);\s*\}\s*if \(offer\) announce\(name, await offerOf\(fs, wal, need\)\);\s*if \(state !== saved\) await saveReserve\(wal, state\)/,
  ],
  ["target", /const own = watching\?\.reserveBytes \?\? 0;\s*const saved = await readAsks\(wal\);\s*const asks = own \? \[own\] : \[\];\s*for \(const bytes of saved\) if \(bytes !== own && \(await heldElsewhere\(reserveLock\(name, bytes\)\)\)\) asks\.push\(bytes\);[\s\S]*?return Math\.max\(0, \.\.\.asks\);/],
  ["session start", /exclusive\(async \(\) => \{\s*if \(watching !== watch\) return;\s*if \(await shareLock\(watchLock\(name\), watch\.ended\)\) await moveReserve\(\{ kind: "first-watch" \}\);\s*else await withWal\(target, \(\) => 0\);/],
  ["watch", /watch\.reserveBytes = Math\.max\(watch\.reserveBytes, policy\.reserveBytes\);\s*if \(policy\.reserveBytes > 0\) void shareLock\(reserveLock\(name, policy\.reserveBytes\), watch\.ended\);/],
  ["unwatch", /watch\.end\(\);\s*watching = undefined;/],
  ["pull", /msg\.kind === "full-pull"\) \{\s*void onReserve\(\{ kind: "pull", id: msg\.id \}\)/],
  ["done", /msg\.kind === "full-done"\) \{\s*void answered\(\)[\s\S]*?async function answered\(\): Promise<void> \{\s*const meta = await walMeta\(\);\s*if \(meta\) await onReserve\(\{ kind: "done", head: meta\.head, ingestedThrough: meta\.ingestedThrough \}\);/],
  ["settle target", /onReserve\(\{ kind: "settle", ingestedThrough, head, target: watch\.reserveBytes \}\)/],
  ["inspect", /case "inspect":\s*return \{ kind: "found", bytes: await inspectReserve\(fs\), head: effect\.head, target: effect\.target \};/],
  ["fill", /case "fill":\s*return \(await fillReserve\(fs, effect\.target\)\) === "ok"\s*\? \{ kind: "filled", bytes: effect\.target \}\s*: \{ kind: "fill-refused", head: effect\.head \};/],
  ["remove and release", /case "remove":\s*case "release":\s*await removeReserve\(fs\);\s*return undefined;/],
];
const problems: string[] = [];
for (const [what, re] of guards) if (!re.test(hostSource)) problems.push(`guard: engine-host.ts no longer drives the reserve as modeled (${what})`);

async function fileEffects(): Promise<number> {
  let runs = 0;
  for (const initial of [0, 1000, 4096, 9000]) {
    for (const target of [0, 1, 4096, 3 * 1024 * 1024 + 7]) {
      for (const room of [0, target - 1, target, target + 4096]) {
        if (room < 0) continue;
        const budget = new BudgetFs(new MemoryFs(), Number.POSITIVE_INFINITY);
        if (initial > 0) await fillReserve(budget, initial);
        budget.limit = budget.used + room;
        const before = await inspectReserve(budget);
        if (before !== initial) problems.push(`FileEffects: inspect read ${before} of a ${initial}-byte file`);
        const out = await fillReserve(budget, target);
        const after = await inspectReserve(budget);
        const fits = target <= room;
        if (out !== (fits ? "ok" : "quota")) problems.push(`FileEffects: a fill of ${target} with ${room} free gave ${out}`);
        if (after !== (fits ? target : initial)) problems.push(`FileEffects: a ${out} fill of ${target} over ${initial} left ${after} bytes`);
        if (budget.sizeOf(RESERVE_PATH) !== after) problems.push("FileEffects: the budget and the file disagree");
        await removeReserve(budget);
        if ((await inspectReserve(budget)) !== 0) problems.push("FileEffects: remove left a file");
        runs++;
      }
    }
  }
  return runs;
}

type Monitor = { readonly kind: "free" } | { readonly kind: "asked" } | { readonly kind: "answered"; readonly s: number };
/** One host. `holds`: it holds the watch lock, taken in its session-start section. */
type Host = { readonly watching: boolean; readonly bytes: number; readonly holds: boolean };
type Job = { readonly host: number; readonly event: ReserveEvent | "start" };
/** `effect` "announce": the loop ended with an offer to post. "save": the save is next. */
type Chain = {
  readonly host: number;
  readonly saved: Reserve;
  readonly state: Reserve;
  readonly effect: ReserveEffect | "announce" | "save";
  readonly steps: number;
  readonly offer: boolean;
};

type World = {
  readonly saved: Reserve;
  /** The saved asks hold R. */
  readonly asks: boolean;
  readonly file: number;
  readonly hosts: readonly Host[];
  readonly head: number;
  readonly ingested: number;
  readonly chain: Chain | undefined;
  readonly waiting: readonly Job[];
  readonly monitor: Monitor;
  /** An offer was posted and its `full-done` is still to come. */
  readonly answer: boolean;
  /** No session began since the start, or a host ended mid-chain since one did. */
  readonly torn: boolean;
};

const seq = (n: number): Seq => asSeq(n);
const quiet = (w: World) => w.chain === undefined && w.waiting.length === 0;
const isOffered = (r: Reserve) => r.kind === "released" && r.ask.kind === "offered";
const asked = (w: World) => Math.max(0, ...w.hosts.map((h) => (h.watching ? h.bytes : 0)));
const setHost = (w: World, i: number, host: Host): World => ({ ...w, hosts: w.hosts.map((h, j) => (j === i ? host : h)) });

/** `target(wal)` for host `i`: its own ask, and the saved R while another host holds R's lock. */
function target(w: World, i: number): { readonly need: number; readonly asks: boolean } {
  const host = w.hosts[i]!;
  const own = host.watching ? host.bytes : 0;
  const elsewhere = w.hosts.some((h, j) => j !== i && h.watching && h.bytes === R);
  const asks = own === R || (w.asks && elsewhere);
  return { need: asks ? R : 0, asks };
}

/** One `step` in the chain, with the monitor. */
function stepIn(w: World, chain: Chain, event: ReserveEvent): World {
  const moved = step(chain.state, event);
  let monitor = w.monitor;
  if (event.kind === "settle" && monitor.kind === "answered" && event.ingestedThrough >= monitor.s) monitor = { kind: "free" };
  if (event.kind === "first-watch") monitor = { kind: "free" };
  if (isOffered(moved.next) && !isOffered(chain.state)) {
    if (monitor.kind !== "free") problems.push(`NoAskLoop: a new offer from ${JSON.stringify(chain.state)} on ${JSON.stringify(event)} while ${JSON.stringify(monitor)}`);
    monitor = { kind: "asked" };
  }
  if (isOffered(chain.state) && moved.next.kind === "released" && moved.next.ask.kind === "after") monitor = { kind: "answered", s: moved.next.ask.seq };
  const steps = chain.steps + 1;
  if (steps > MAX_CHAIN) problems.push(`ChainEnds: a chain took ${steps} steps, the last on ${JSON.stringify(event)}`);
  const offer = chain.offer || moved.effect.kind === "release" || moved.effect.kind === "offer";
  const effect = moved.effect.kind !== "none" ? moved.effect : offer ? "announce" : "save";
  return { ...w, monitor, chain: { ...chain, state: moved.next, effect, steps, offer } };
}

/** The section runs host `job.host`'s job: `moveReserve`, or the session start. */
function enter(w: World, job: Job): World {
  const { need, asks } = target(w, job.host);
  const at = { ...w, asks };
  const chain: Chain = { host: job.host, saved: w.saved, state: w.saved, effect: "save", steps: 0, offer: false };
  if (job.event === "start") {
    const host = w.hosts[job.host]!;
    if (!host.watching) return w;
    const first = !w.hosts.some((h, j) => j !== job.host && h.holds);
    const held = setHost(at, job.host, { ...host, holds: true });
    return first ? stepIn({ ...held, torn: false }, chain, { kind: "first-watch" }) : held;
  }
  const event = job.event;
  if (event.kind === "refused" && need === 0) return at;
  return stepIn(at, chain, event.kind === "settle" ? { ...event, target: need } : event);
}

/** A host's event reaching `onReserve`: the early skip against the saved state, or a wait for the section. */
function arrive(w: World, host: number, event: ReserveEvent): World | undefined {
  if (event.kind !== "refused" && event.kind !== "done") {
    const moved = step(w.saved, event);
    if (moved.next === w.saved && moved.effect.kind === "none") return w;
  }
  if (w.waiting.length >= MAX_WAITING) return undefined;
  return { ...w, waiting: [...w.waiting, { host, event }] };
}

function freshPull(w: World): string {
  const ids = new Set<string>();
  const note = (r: Reserve) => r.kind === "released" && r.ask.kind === "offered" && r.ask.pull !== undefined && ids.add(r.ask.pull);
  note(w.saved);
  if (w.chain) note(w.chain.state);
  for (const job of w.waiting) if (job.event !== "start" && job.event.kind === "pull") ids.add(job.event.id);
  let n = 0;
  while (ids.has(`p${n}`)) n++;
  return `p${n}`;
}

/** No host watches, so no tab is open to answer an offer. */
const tabsLeft = (w: World): World => (w.hosts.some((h) => h.watching) ? w : { ...w, answer: false });

type Edge = { readonly to: World; readonly label: string; readonly helps: boolean };

function successors(w: World): Edge[] {
  const out: Edge[] = [];
  const add = (to: World | undefined, label: string, helps: boolean) => {
    if (to) out.push({ to, label, helps });
  };
  if (w.chain) {
    const chain = w.chain;
    const effect = chain.effect;
    const saving = (to: World) => ({ ...to, chain: { ...chain, effect: chain.offer ? ("announce" as const) : ("save" as const) } });
    if (effect === "announce") {
      add({ ...w, answer: true, chain: { ...chain, effect: "save" } }, "announce", true);
    } else if (effect === "save") {
      add({ ...w, saved: chain.state, chain: undefined }, "save", true);
    } else {
      switch (effect.kind) {
        case "inspect":
          add(stepIn(w, chain, { kind: "found", bytes: w.file, head: effect.head, target: effect.target }), "act inspect", true);
          break;
        case "fill":
          add(stepIn({ ...w, file: effect.target }, chain, { kind: "filled", bytes: effect.target }), "act fill ok", true);
          add(stepIn(w, chain, { kind: "fill-refused", head: effect.head }), "act fill refused", false);
          break;
        case "remove":
        case "release":
          add(saving({ ...w, file: 0 }), `act ${effect.kind}`, true);
          break;
        case "offer":
        case "flush":
        case "none":
          add(saving(w), `act ${effect.kind}`, true);
          break;
      }
    }
    // The host running the chain ends before the save: its file work stays, its state is lost.
    const torn = w.torn || chain.state !== chain.saved;
    const gone = setHost({ ...w, chain: undefined, torn, monitor: { kind: "free" } }, chain.host, { watching: false, bytes: 0, holds: false });
    add(tabsLeft({ ...gone, waiting: gone.waiting.filter((job) => job.host !== chain.host) }), "end mid-chain", false);
  } else if (w.waiting.length > 0) {
    const [job, ...rest] = w.waiting;
    add(enter({ ...w, waiting: rest }, job!), `enter ${job!.event === "start" ? "start" : job!.event.kind}`, true);
  }
  if (w.head < MAX_SEQ) add({ ...w, head: w.head + 1 }, "append", true);
  if (quiet(w) && w.ingested < w.head) add({ ...w, ingested: w.head }, "flush", true);
  const watching = w.hosts.flatMap((h, i) => (h.watching ? [i] : []));
  const meta = { head: seq(w.head), ingestedThrough: seq(w.ingested) };
  for (const i of watching) {
    add(arrive(w, i, { kind: "settle", ...meta, target: w.hosts[i]!.bytes }), `settle@${i}`, true);
    add(arrive(w, i, { kind: "refused", head: seq(w.head) }), `refused@${i}`, false);
  }
  if (watching.length > 0) {
    const id = freshPull(w);
    let pulled: World | undefined = w;
    for (const i of watching) pulled = pulled && arrive(pulled, i, { kind: "pull", id });
    add(pulled, "pull", false);
    if (w.answer) {
      let done: World | undefined = { ...w, answer: false };
      for (const i of watching) done = done && arrive(done, i, { kind: "done", ...meta });
      add(done, "done", true);
    }
  }
  for (let i = 0; i < HOSTS; i++) {
    const host = w.hosts[i]!;
    for (const bytes of [0, R]) {
      if (host.watching) {
        if (bytes > host.bytes) add(setHost(w, i, { ...host, bytes }), `watch ${bytes}@${i}`, false);
      } else if (w.waiting.length < MAX_WAITING) {
        add({ ...setHost(w, i, { watching: true, bytes, holds: false }), waiting: [...w.waiting, { host: i, event: "start" }] }, `watch ${bytes}@${i}`, false);
      }
    }
    if (host.watching) {
      const left = setHost(w, i, { watching: false, bytes: 0, holds: false });
      add(tabsLeft({ ...left, waiting: left.waiting.filter((job) => job.host !== i || job.event !== "start") }), `unwatch@${i}`, false);
    }
  }
  return out;
}

const encReserve = (r: Reserve): string =>
  r.kind === "unknown" ? "u" : r.kind === "held" ? `h${r.bytes}` : r.ask.kind === "offered" ? `o${r.ask.head}${r.ask.pull ?? ""}` : `a${r.ask.seq}`;
function encEvent(e: ReserveEvent): string {
  switch (e.kind) {
    case "settle":
      return `s${e.head}${e.ingestedThrough}${e.target}`;
    case "refused":
      return `r${e.head}`;
    case "pull":
      return e.id;
    case "done":
      return `d${e.head}${e.ingestedThrough}`;
    default:
      return JSON.stringify(e);
  }
}
const encEffect = (e: Chain["effect"]): string => (e === "save" ? "v" : e === "announce" ? "A" : e.kind === "inspect" || e.kind === "fill" ? `${e.kind[0]}${e.head}${e.target}` : e.kind);
/** A short key: the explored space runs to millions of states. */
function key(w: World): string {
  const c = w.chain;
  return [
    encReserve(w.saved),
    w.asks ? 1 : 0,
    w.file,
    w.hosts.map((h) => `${h.watching ? 1 : 0}${h.bytes}${h.holds ? 1 : 0}`).join(""),
    `${w.head}${w.ingested}`,
    c ? `${c.host}${encReserve(c.saved)},${encReserve(c.state)},${encEffect(c.effect)}${c.steps}${c.offer ? 1 : 0}` : "",
    w.waiting.map((j) => `${j.host}${j.event === "start" ? "S" : encEvent(j.event)}`).join(";"),
    w.monitor.kind === "answered" ? `n${w.monitor.s}` : w.monitor.kind,
    w.answer ? 1 : 0,
    w.torn ? 1 : 0,
  ].join("|");
}

function explore(): { states: number; edges: number } {
  const ids = new Map<string, number>();
  const queue: World[] = [];
  /** Per state: quiet with a watching host that asks for a reserve, and whether it is good. */
  const mustRecover: number[] = [];
  const good: boolean[] = [];
  /** The edges Recoverable may take, as to -> from pairs. */
  const helpTo: number[] = [];
  const helpFrom: number[] = [];
  const visit = (w: World): number => {
    const k = key(w);
    let id = ids.get(k);
    if (id === undefined) {
      // A Map holds at most 2^24 entries.
      if (ids.size === 2 ** 24 - 1) throw new Error("the bound reaches more states than one Map holds: narrow FORMAL_RESERVE_SEQ or FORMAL_RESERVE_WAITING");
      id = ids.size;
      ids.set(k, id);
      queue.push(w);
      const must = quiet(w) && asked(w) > 0;
      good.push(must && w.saved.kind === "held" && w.saved.bytes >= asked(w) && w.file === w.saved.bytes);
      if (must) mustRecover.push(id);
    }
    return id;
  };
  const idle: Host = { watching: false, bytes: 0, holds: false };
  const earlier: Reserve[] = [{ kind: "unknown" }, { kind: "held", bytes: 0 }, { kind: "held", bytes: R }, { kind: "released", ask: { kind: "offered", head: seq(0) } }, { kind: "released", ask: { kind: "after", seq: seq(0) } }];
  for (const saved of earlier) {
    for (const file of [0, R / 2, R, 2 * R]) {
      for (const asks of [false, true]) {
        visit({ saved, asks, file, hosts: Array.from({ length: HOSTS }, () => idle), head: 0, ingested: 0, chain: undefined, waiting: [], monitor: { kind: "free" }, answer: false, torn: true });
      }
    }
  }
  let edgeCount = 0;
  for (let at = 0; at < queue.length && problems.length === 0; at++) {
    const w = queue[at]!;
    queue[at] = undefined as never;
    if (quiet(w) && !w.torn && w.saved.kind === "held" && w.file !== w.saved.bytes) {
      problems.push(`FileAgrees: ${JSON.stringify(w.saved)} saved over a file of ${w.file} bytes in ${key(w)}`);
    }
    for (const e of successors(w)) {
      edgeCount++;
      const to = visit(e.to);
      if (e.helps || (w.torn && e.label.startsWith("refused"))) {
        helpTo.push(to);
        helpFrom.push(at);
      }
    }
  }
  // Recoverable: backward closure of the good states over the edges that answers, flushes and fitting fills take.
  const start = new Int32Array(ids.size + 1);
  for (const to of helpTo) start[to + 1]!++;
  for (let i = 0; i < ids.size; i++) start[i + 1]! += start[i]!;
  const from = new Int32Array(helpTo.length);
  const fill = start.slice(0, ids.size);
  for (let i = 0; i < helpTo.length; i++) from[fill[helpTo[i]!]!++] = helpFrom[i]!;
  const work: number[] = [];
  for (let i = 0; i < good.length; i++) if (good[i]) work.push(i);
  while (work.length > 0) {
    const to = work.pop()!;
    for (let i = start[to]!; i < start[to + 1]!; i++) {
      const f = from[i]!;
      if (!good[f]) {
        good[f] = true;
        work.push(f);
      }
    }
  }
  const stuck = mustRecover.find((id) => !good[id]);
  if (stuck !== undefined) {
    for (const [k, id] of ids) if (id === stuck) problems.push(`Recoverable: no answer, flush or fitting fill gets the reserve back from ${k}`);
  }
  return { states: ids.size, edges: edgeCount };
}

const fileRuns = await fileEffects();
const { states, edges } = explore();
if (problems.length > 0) {
  for (const p of problems.slice(0, 10)) console.error(p);
  process.exit(1);
}
console.log(`FileEffects: inspect, fill and remove on a byte-budget folder behave as modeled, ${fileRuns} runs`);
console.log(`ChainEnds, FileAgrees, NoAskLoop, Recoverable: hold over ${states} states and ${edges} transitions (${HOSTS} hosts, seqs to ${MAX_SEQ}, ${MAX_WAITING} waiting jobs)`);
console.log(`guards: ${guards.length} driver shapes match engine-host.ts`);
