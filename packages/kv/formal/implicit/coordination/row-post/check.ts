/**
 * `rowPost` (src/row-post.ts), the batching of a tab's landed rows onto the
 * layers channel, run for real on a fake clock, timer queue, page and
 * BroadcastChannel, over every sequence of steps up to the bound.
 *
 * Run: pnpm --filter @opfs-lsm/kv exec tsx formal/implicit/coordination/row-post/check.ts
 *
 * Steps: a row lands (`add`), 1 ms or `rowPostMs` passes (due timers fire
 * in order), the page hides or shows, the tab closes the poster.
 * Properties:
 * - ExactlyOnce: the rows of every message posted, on the bus or on a late
 *   channel, are the rows added, once each, in the order added;
 * - Bytes: a message's `bytes` is the sum of its rows' bytes, and no
 *   message is empty;
 * - Latency: with timers on time, a row is posted within `rowPostMs` of its
 *   landing, at once on a hidden page, and at once after `close`;
 * - Closed: `close` posts what waits and leaves no timer; a row added after
 *   it goes on a channel of its own, which is closed, never on the bus.
 * The host counts `pendingBytes` from these messages and other tabs apply
 * their rows, so a lost, repeated or reordered row would delay a flush or
 * cost a catch-up (design.md, "Seeing other tabs' writes").
 *
 * Bound: every sequence of FORMAL_ROWPOST_DEPTH (default 8) steps.
 */
import type { WriterId } from "../../../../src/check.js";
import type { BusMessage, BusRow } from "../../../../src/host/protocol.js";
import { rowPost } from "../../../../src/row-post.js";
import type { Seq } from "../../../../src/seq.js";

const DEPTH = Number(process.env.FORMAL_ROWPOST_DEPTH ?? 8);
const ROW_POST_MS = 4;

type Step = "add" | "tick" | "wait" | "hide" | "show" | "close";
const STEPS: readonly Step[] = ["add", "tick", "wait", "hide", "show", "close"];

let now = 0;
let timers: { at: number; fn: () => void; id: number }[] = [];
let nextTimer = 1;
let visibility: "visible" | "hidden" = "visible";
let onVisibility: (() => void)[] = [];
type Posted = { readonly message: BusMessage; readonly at: number; readonly channel: "bus" | "late" };
let posted: Posted[] = [];
let lateOpen = 0;

class FakeChannel {
  closed = false;
  constructor(readonly name: string, private readonly kind: "bus" | "late" = "late") {
    if (kind === "late") lateOpen++;
  }
  postMessage(message: BusMessage) {
    if (this.closed) throw new Error(`post on a closed ${this.kind} channel`);
    posted.push({ message, at: now, channel: this.kind });
  }
  close() {
    if (!this.closed && this.kind === "late") lateOpen--;
    this.closed = true;
  }
}

const g = globalThis as Record<string, unknown>;
g.document = {
  get visibilityState() {
    return visibility;
  },
  addEventListener: (type: string, fn: () => void) => type === "visibilitychange" && onVisibility.push(fn),
  removeEventListener: (type: string, fn: () => void) => type === "visibilitychange" && (onVisibility = onVisibility.filter((f) => f !== fn)),
};
Object.defineProperty(globalThis, "performance", { value: { now: () => now }, configurable: true, writable: true });
g.setTimeout = (fn: () => void, ms: number) => {
  const id = nextTimer++;
  timers.push({ at: now + ms, fn, id });
  return id;
};
g.clearTimeout = (id: number | undefined) => {
  timers = timers.filter((t) => t.id !== id);
};
g.BroadcastChannel = FakeChannel;

function advance(ms: number): void {
  const until = now + ms;
  for (;;) {
    timers.sort((a, b) => a.at - b.at || a.id - b.id);
    const due = timers[0];
    if (!due || due.at > until) break;
    timers.shift();
    now = due.at;
    due.fn();
  }
  now = until;
}

function replay(path: readonly Step[]): string | undefined {
  now = 1000;
  timers = [];
  visibility = "visible";
  onVisibility = [];
  posted = [];
  lateOpen = 0;
  const bus = new FakeChannel("opfs-lsm-layers/x", "bus");
  const poster = rowPost(bus as unknown as BroadcastChannel, "w" as WriterId, ROW_POST_MS);
  const added: { row: BusRow; bytes: number; at: number; hidden: boolean; closed: boolean }[] = [];
  let closed = false;
  for (const step of path) {
    if (step === "add") {
      const seq = (added.length + 1) as Seq;
      const row: BusRow = { seq, record: new ArrayBuffer(0) };
      const bytes = 32 * seq;
      added.push({ row, bytes, at: now, hidden: visibility === "hidden", closed });
      poster.add(row, bytes);
    } else if (step === "tick") advance(1);
    else if (step === "wait") advance(ROW_POST_MS);
    else if (step === "hide" || step === "show") {
      visibility = step === "hide" ? "hidden" : "visible";
      for (const fn of [...onVisibility]) fn();
    } else if (!closed) {
      closed = true;
      poster.close();
      bus.close();
      if (timers.length > 0) return "Closed: a timer is left after close";
    }
    const bad = lateOpen > 0 ? "Closed: a late channel was left open" : undefined;
    if (bad) return bad;
  }
  advance(10 * ROW_POST_MS);
  const rows = posted.flatMap((p) => (p.message.kind === "rows" ? p.message.rows : []));
  if (rows.length !== added.length || rows.some((r, i) => r !== added[i]!.row)) {
    return `ExactlyOnce: added seqs [${added.map((a) => a.row.seq).join(", ")}], posted [${rows.map((r) => r.seq).join(", ")}]`;
  }
  for (const p of posted) {
    if (p.message.kind !== "rows") return `Bytes: a ${p.message.kind} message`;
    if (p.message.rows.length === 0) return "Bytes: an empty message";
    const sum = p.message.rows.reduce((n, r) => n + added[r.seq - 1]!.bytes, 0);
    if (p.message.bytes !== sum) return `Bytes: a message of seqs [${p.message.rows.map((r) => r.seq).join(", ")}] says ${p.message.bytes} bytes, its rows hold ${sum}`;
    for (const r of p.message.rows) {
      const a = added[r.seq - 1]!;
      if (a.closed && p.channel !== "late") return `Closed: seq ${r.seq}, added after close, went on the bus`;
      if (!a.closed && p.channel !== "bus") return `Closed: seq ${r.seq}, added before close, went on a late channel`;
      const limit = a.hidden || a.closed ? 0 : ROW_POST_MS;
      if (p.at - a.at > limit) return `Latency: seq ${r.seq} landed at ${a.at - 1000} ms and was posted at ${p.at - 1000} ms${a.hidden ? " on a hidden page" : ""}`;
    }
  }
  return undefined;
}

let paths = 0;
const walk = (path: Step[]): string | undefined => {
  paths++;
  const found = replay(path);
  if (found) return `${found}\n  steps: ${path.join(", ")}`;
  if (path.length >= DEPTH) return undefined;
  for (const s of STEPS) {
    const r = walk([...path, s]);
    if (r) return r;
  }
  return undefined;
};
const found = walk([]);
if (found) {
  console.error(found);
  process.exit(1);
}
console.log(`ExactlyOnce, Bytes, Latency, Closed hold over ${paths} step sequences (depth ${DEPTH})`);
