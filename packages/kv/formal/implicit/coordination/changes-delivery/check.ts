/**
 * How `changes()` delivers (src/changes.ts, `DbImpl.announce` and `close`
 * in src/db.ts) when listeners throw, close the handle, unsubscribe, or
 * subscribe while an event is delivered. Real handles on fake-indexeddb, a
 * shared MemoryFs and an in-process host.
 *
 * Run: pnpm --filter @opfs-lsm/kv exec tsx formal/implicit/coordination/changes-delivery/check.ts
 *
 * The handle under test gets a witness listener first, two scripted
 * listeners, and a passive one last. A workload of its own puts, a batch, an
 * update, another tab's puts (by BroadcastChannel, or with no channel by a
 * flush and a sync, which brings a `gap`) and syncs drives it, then it
 * closes. Each scripted listener does one thing at its k-th event (k in 1..3):
 * throw, close the handle, unsubscribe itself or the other, subscribe a new
 * listener, put, or sync.
 * Properties, for every script pair, with and without BroadcastChannel:
 * - FeedOrder: each listener's `append` seqs and `gap` throughs strictly
 *   increase, and `closed` comes at most once, last;
 * - FeedSame: a listener that never unsubscribes hears the witness's events
 *   from the one it subscribed during (or the next) on; one that unsubscribes
 *   hears a prefix of them;
 * - FeedCovers: the witness's appends and gaps cover every seq up to the
 *   handle's `appliedThrough` (a view's `seq`) before it closes;
 * - ClosedOnce: the witness and the last listener hear `closed` once;
 * - AnnouncedFirst: a put of the handle resolves after the witness heard its
 *   seq, unless the handle closed first;
 * - Readable: a `get`, issued in the witness as an `append` with a put is
 *   delivered, reads that put's value, unless the handle closed first.
 */
import { bytes, deleteWal, text, turns } from "../support/env.js";
import { ClosedError, type ChangeEvent, type Db } from "../../../../src/index.js";
import { __resetMemoryFsForTests, ingest, openHarnessDb } from "../../../../src/testing.js";

type Action = "none" | "throw" | "close" | "unsub-self" | "unsub-other" | "subscribe" | "put" | "sync";
const ACTIONS: readonly Action[] = ["throw", "close", "unsub-self", "unsub-other", "subscribe", "put", "sync"];
type Script = { readonly at: number; readonly action: Action };

type Feed = { readonly name: string; readonly events: ChangeEvent[]; readonly from: number; unsubscribed: boolean; unsub?: () => void };

let runId = 0;
const quiet = console.error;

type Announcer = { announcing: boolean; unannounced: ChangeEvent[]; listeners: Set<(e: ChangeEvent) => void> };

/** Broken copies of `announce` the check must catch, set on the handle in place of the real one. */
const BROKEN: Record<string, (this: Announcer) => void> = {
  "a listener's throw ends the delivery": function () {
    if (this.announcing) return;
    this.announcing = true;
    try {
      for (let events = this.unannounced; events.length > 0; events = this.unannounced) {
        this.unannounced = [];
        for (const event of events) {
          for (const listener of this.listeners) listener(event);
          if (event.kind === "closed") this.listeners.clear();
        }
      }
    } finally {
      this.announcing = false;
    }
  },
  "a close inside a listener delivers closed at once": function () {
    for (let events = this.unannounced; events.length > 0; events = this.unannounced) {
      this.unannounced = [];
      for (const event of events) {
        for (const listener of this.listeners) {
          try {
            listener(event);
          } catch {}
        }
        if (event.kind === "closed") this.listeners.clear();
      }
    }
  },
};

async function run(scripts: readonly [Script, Script], bus: boolean, broken?: (this: Announcer) => void): Promise<string | undefined> {
  const name = `changes-delivery-${++runId}`;
  const problems: string[] = [];
  const pending: Promise<unknown>[] = [];
  let closed = false;
  const other = await openHarnessDb({ name, forceMemory: true, rowPostMs: 0 });
  const g = globalThis as { BroadcastChannel?: unknown };
  const real = g.BroadcastChannel;
  if (!bus) g.BroadcastChannel = undefined;
  let db: Db;
  try {
    db = await openHarnessDb({ name, forceMemory: true, rowPostMs: 0 });
  } finally {
    g.BroadcastChannel = real;
  }
  const close = db.close.bind(db);
  if (broken) {
    const state: Announcer = { announcing: false, unannounced: [], listeners: new Set() };
    let announcedClose = false;
    const deliver = (event: ChangeEvent) => {
      if (event.kind === "closed") {
        if (announcedClose) return;
        announcedClose = true;
      }
      state.unannounced.push(event);
      broken.call(state);
    };
    db.changes(deliver);
    db.changes = (listener) => {
      if (!closed) state.listeners.add(listener);
      return () => state.listeners.delete(listener);
    };
    db.close = () => {
      closed = true;
      deliver({ kind: "closed", reason: "close" });
      return close();
    };
  } else {
    db.close = () => {
      closed = true;
      return close();
    };
  }

  const witness: Feed = { name: "witness", events: [], from: 0, unsubscribed: false };
  const feeds: Feed[] = [witness];
  /** The highest seq the witness heard an append or a gap for. */
  const covered = () => witness.events.reduce((n, e) => (e.kind === "append" ? Math.max(n, e.seq) : e.kind === "gap" ? Math.max(n, e.through) : n), 0);

  const track = (what: string, call: Promise<unknown>) =>
    pending.push(
      call.catch((err: unknown) => {
        if (!(err instanceof ClosedError && closed)) problems.push(`${what} rejected with ${String(err)}`);
      }),
    );
  let puts = 0;
  const put = (key: string) => {
    const call = db.put(bytes(key), bytes(`v-${key}`)).then((seq) => {
      if (!closed && covered() < seq) problems.push(`AnnouncedFirst: put ${key} resolved with seq ${seq}, the witness had heard through ${covered()}`);
      return seq;
    });
    track(`put ${key}`, call);
    return call;
  };

  witness.unsub = db.changes((e) => {
    witness.events.push(e);
    if (e.kind !== "append") return;
    for (const op of e.ops) {
      if (op.type !== "put") continue;
      const key = text(op.key);
      const want = text(op.value);
      track(
        `get ${key}`,
        db.get(bytes(key)).then((got) => {
          if (!closed && (got === undefined || text(got) !== want)) problems.push(`Readable: get ${key} in the event read ${got && text(got)}, the event put ${want}`);
        }),
      );
    }
  });
  const subscribe = (label: string, script?: Script, peer?: () => Feed | undefined): Feed => {
    const feed: Feed = { name: label, events: [], from: witness.events.length, unsubscribed: false };
    feeds.push(feed);
    feed.unsub = db.changes((e) => {
      feed.events.push(e);
      if (!script || feed.events.length !== script.at) return;
      switch (script.action) {
        case "throw":
          throw new Error(`${label} throws`);
        case "close":
          void db.close();
          return;
        case "unsub-self":
          feed.unsubscribed = true;
          feed.unsub!();
          return;
        case "unsub-other": {
          const p = peer!();
          if (p) {
            p.unsubscribed = true;
            p.unsub!();
          }
          return;
        }
        case "subscribe":
          if (!closed) subscribe(`${label}+`);
          return;
        case "put":
          if (!closed) void put(`${label}-put-${++puts}`);
          return;
        case "sync":
          if (!closed) track(`${label} sync`, db.sync());
          return;
      }
    });
    return feed;
  };
  let l1: Feed | undefined;
  let l2: Feed | undefined;
  l1 = subscribe("L1", scripts[0], () => l2);
  l2 = subscribe("L2", scripts[1], () => l1);
  const last = subscribe("last");

  const step = async (what: string, fn: () => Promise<unknown>) => {
    if (closed) return;
    await fn().catch((err: unknown) => {
      if (!(err instanceof ClosedError && closed)) problems.push(`${what} rejected with ${String(err)}`);
    });
  };
  await step("put a", () => put("a"));
  await step("other puts", async () => {
    await other.put(bytes("b"), bytes("v-b"));
    await other.put(bytes("c"), bytes("v-c"));
  });
  await step("catch up", async () => {
    if (!bus) await ingest(other);
    await db.sync();
  });
  await step("batch", () =>
    db.batch((tx) => {
      tx.put(bytes("d"), bytes("v-d"));
      tx.put(bytes("e"), bytes("v-e"));
    }),
  );
  await step("update", () => db.update([bytes("a")], (_v, tx) => tx.put(bytes("u"), bytes("v-u"))));
  await step("other put and sync", async () => {
    await other.put(bytes("f"), bytes("v-f"));
    await db.sync();
  });
  await turns(8);
  let applied: number | undefined;
  if (!closed) applied = await db.view((snap) => snap.seq).catch(() => undefined);
  await db.close();
  await Promise.all(pending);
  await turns(4);
  await other.close();
  await deleteWal(name);
  __resetMemoryFsForTests(name);

  for (const feed of feeds) {
    let prev = 0;
    const closes = feed.events.filter((e) => e.kind === "closed").length;
    if (closes > 1) problems.push(`FeedOrder: ${feed.name} heard closed ${closes} times`);
    for (const [i, e] of feed.events.entries()) {
      if (e.kind === "closed") {
        if (i !== feed.events.length - 1) problems.push(`FeedOrder: ${feed.name} heard ${e.kind} before other events`);
        continue;
      }
      const at = e.kind === "append" ? e.seq : e.through;
      if (at <= prev) problems.push(`FeedOrder: ${feed.name} heard ${e.kind} ${at} after ${prev}`);
      prev = at;
    }
    if (feed === witness) continue;
    const show = (es: readonly ChangeEvent[]) => es.map((e) => (e.kind === "append" ? e.seq : e.kind === "gap" ? `gap ${e.through}` : e.kind)).join(", ");
    const same = (start: number) => {
      const want = witness.events.slice(start);
      const got = feed.events;
      if (!feed.unsubscribed && got.length !== want.length) return false;
      return got.length <= want.length && got.every((e, i) => show([e]) === show([want[i]!]));
    };
    const starts = feed.from === 0 ? [0] : [feed.from - 1, feed.from];
    if (!starts.some(same)) problems.push(`FeedSame: ${feed.name} heard [${show(feed.events)}], the witness [${show(witness.events)}] from ${feed.from}`);
  }
  for (const feed of [witness, last]) {
    if (feed.events.at(-1)?.kind !== "closed") problems.push(`ClosedOnce: ${feed.name} did not hear closed last: [${feed.events.map((e) => e.kind).join(", ")}]`);
  }
  if (applied !== undefined) {
    let through = 0;
    for (const e of witness.events) {
      if (e.kind === "append") {
        if (e.seq !== through + 1) problems.push(`FeedCovers: the witness heard append ${e.seq} after covering through ${through}`);
        through = e.seq;
      } else if (e.kind === "gap") through = e.through;
    }
    if (through !== applied) problems.push(`FeedCovers: the witness covers through ${through}, the handle applied through ${applied}`);
  }
  if (process.env.FORMAL_CHANGES_SHOW) quiet(`${bus ? "bus" : "no bus"} ${scripts.map((x) => `${x.action}@${x.at}`).join(" ")}: witness [${witness.events.map((e) => (e.kind === "append" ? e.seq : e.kind === "gap" ? `gap ${e.through}` : e.kind)).join(", ")}], applied ${applied}`);
  return problems[0];
}

const scripts: Script[] = [{ at: 0, action: "none" }];
for (const action of ACTIONS) for (const at of [1, 2, 3]) scripts.push({ at, action });
console.error = () => undefined;
let runs = 0;
for (const bus of [true, false])
  for (const a of scripts)
    for (const b of scripts) {
      const found = await run([a, b], bus);
      runs++;
      if (found) {
        console.error = quiet;
        console.error(`${found}\n  L1 ${a.action} at event ${a.at}, L2 ${b.action} at event ${b.at}, ${bus ? "with" : "without"} BroadcastChannel`);
        process.exit(1);
      }
    }
console.log(`FeedOrder, FeedSame, FeedCovers, ClosedOnce, AnnouncedFirst, Readable hold over ${runs} runs`);
let weak = 0;
for (const [label, broken] of Object.entries(BROKEN)) {
  let caught: string | undefined;
  for (const a of scripts) {
    for (const b of scripts) {
      caught = await run([a, b], true, broken);
      if (caught) {
        caught = `${caught} (L1 ${a.action}@${a.at}, L2 ${b.action}@${b.at})`;
        break;
      }
    }
    if (caught) break;
  }
  if (!caught) {
    weak++;
    quiet(`model too weak: broken announce "${label}" passed`);
  } else if (process.env.FORMAL_CHANGES_SHOW) quiet(`broken "${label}": ${caught}`);
}
console.error = quiet;
if (weak) process.exit(1);
console.log(`caught ${Object.keys(BROKEN).length} broken variants`);
process.exit(0);
