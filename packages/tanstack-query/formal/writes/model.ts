/**
 * Abstract model of how tabs write the results of `@opfs-lsm/tanstack-query` to one IndexedDB database
 * (src/index.ts: `fetchAndKeep`, `load`, `schedule`, `discard`, `end`, `listen`; src/writes.ts: `apply`, `wipe`).
 *
 * Every tab runs the same code, and every await is a step of its own:
 * - a request: `start`, the server answers (`serve`: the answer is the server's version at that moment), and the
 *   response arrives (`deliver`: `takeKnown`; `isLatest` drops an answer older than the last that arrived; `change`
 *   drops it when `end()` ran since its scope began, else hands it to `schedule`).
 * - the first request of a slot also runs `load`: one readonly transaction (`read`), then `decode`. A hit the schema
 *   rejects is "bad": `takeKnown`, and a `discard` that checks the generation, takes `conn.epoch` and then (`discTx`)
 *   deletes in one transaction if the stored text is still the rejected one. A good hit becomes `known` while the
 *   request has not answered. Once it has, the query returns the answer and the hit is dropped, or the two came
 *   together and the hit becomes `known` after the answer (`late`).
 * - `schedule` keeps one waiting job per slot, the latest, and starts it (`fire`) once the one that runs has ended
 *   and the tab is idle. `fire` takes `conn.epoch`; `commit` is the transaction of `apply`.
 *   The product fires every waiting slot at once and commits them in one transaction: one of the orders modelled.
 * - `end()` bumps the generation and drops the waiting jobs, so a job that waits is always of the current generation.
 * - `clear` (`clearStart`: `end()`, `wipe`: the transaction, `post`: the BroadcastChannel message) and, in every other
 *   tab, `recv` (`end()`) and `reread` (`conn.epoch = readEpoch(...)`). A message may come at any time after its post.
 * A readwrite transaction is one step: IndexedDB runs them one at a time, and each checks and changes in one go.
 * One step where only microtasks pass: `deliver` with `change`, `decode` with `discard` up to its epoch, `fire` with
 * its epoch, and a message with `end()`. A BroadcastChannel message is a task, so it never comes between them.
 * Omitted: a failed request (it deletes the result); `sweep`; a full store; a scope with
 * another id (its jobs write other keys); `set` and `get`.
 *
 * The server's answer for a slot is its version `n`, and the text of that answer is the version too, so two answers
 * have the same text only when they are the same version. A stored result is the pair (`r`, `t`): `r` the text, `t`
 * the version of the answer that set `storedAt`. A text the schema rejects is -1 and sits in both.
 */

export type Variant = {
  /** The package before the fix: an unchanged result writes `storedAt` and never reads the stored text. */
  readonly blindTimestamp?: boolean;
  /** A discard deletes whatever the slot holds, not only the rejected text. */
  readonly discardAny?: boolean;
  /** `apply` does not compare the epoch. */
  readonly noEpoch?: boolean;
  /** A write whose generation is stale is still scheduled (`change` and `discard` skip the generation check). */
  readonly noGeneration?: boolean;
  /** `end()` leaves the waiting jobs of the scope. */
  readonly keepWaiting?: boolean;
};

export type Bounds = {
  readonly tabs: number;
  readonly slots: number;
  /** Requests of each tab, over all its slots. */
  readonly requests: readonly number[];
  /** Times the server's answer changes. */
  readonly bumps: number;
  /** `clear` calls over all tabs. */
  readonly wipes: number;
};

const BAD = -1;

type Job = { ver: number; before: number | null; era: number };
type Req = {
  slot: number;
  /** Start order in the tab, for `isLatest`. */
  n: number;
  /** The generation of the scope that started it. */
  sg: number;
  /** The wipes the tab's scope had seen when the request started. */
  era: number;
  /** `load` runs for the first request of a slot only. */
  load: "todo" | "read" | "done" | "skip";
  hit: number | null;
  ans: number | null;
  delivered: boolean;
};
type Disc = { slot: number; only: number; epoch: number };
type Slot = {
  known: number | null;
  last: number;
  started: boolean;
  queued: Job | null;
  running: { job: Job; epoch: number } | null;
};
export type Tab = {
  active: boolean;
  /** The generation of the active scope. */
  sg: number;
  gen: number;
  /** The wipes the active scope has seen: 0, then the count when the tab scopes again. */
  era: number;
  /** `conn.epoch`. */
  epoch: number;
  reread: boolean;
  inbox: number;
  clearing: "wipe" | "post" | null;
  requestsLeft: number;
  nextN: number;
  reqs: Req[];
  discs: Disc[];
  slots: Slot[];
};
export type State = {
  server: number;
  bumpsLeft: number;
  epoch: number;
  wipes: number;
  r: (number | null)[];
  t: (number | null)[];
  tabs: Tab[];
  fault?: string;
};

export type Action = {
  readonly tab: number | "server";
  readonly type:
    | "bump"
    | "start"
    | "load"
    | "decode"
    | "serve"
    | "deliver"
    | "fire"
    | "commit"
    | "discTx"
    | "rescope"
    | "clearStart"
    | "wipe"
    | "post"
    | "recv"
    | "reread";
  readonly slot?: number;
  readonly req?: number;
  /** A `decode` whose hit won the race against an answer that is delivered by now. */
  readonly late?: boolean;
};

/** Branches of the product the exploration took, so a pass shows it reached them. */
export const reached = new Set<string>();

/** Every combination of what each slot starts with: nothing, an answer the schema accepts, or one it rejects. */
export function initials(b: Bounds): State[] {
  const seeds: [number | null, number | null][] = [[null, null], [1, 1], [BAD, BAD]];
  const out: State[] = [];
  const make = (r: (number | null)[], t: (number | null)[]): State => ({
    server: 1,
    bumpsLeft: b.bumps,
    epoch: 0,
    wipes: 0,
    r,
    t,
    tabs: Array.from({ length: b.tabs }, (_, i) => ({
      active: true,
      sg: 0,
      gen: 0,
      era: 0,
      epoch: 0,
      reread: false,
      inbox: 0,
      clearing: null,
      requestsLeft: b.requests[i] ?? 1,
      nextN: 0,
      reqs: [],
      discs: [],
      slots: Array.from({ length: b.slots }, () => ({ known: null, last: 0, started: false, queued: null, running: null })),
    })),
  });
  const pick = (r: (number | null)[], t: (number | null)[]) => {
    if (r.length === b.slots) out.push(make(r, t));
    else for (const [sr, st] of seeds) pick([...r, sr], [...t, st]);
  };
  pick([], []);
  return out;
}

export const copy = (s: State): State => JSON.parse(JSON.stringify(s));

const tabName = (i: number | "server") => (i === "server" ? "server" : String.fromCharCode(65 + i));
const text = (v: number | null) => (v === null ? "none" : v === BAD ? "bad" : `v${v}`);

export function describe(s: State): string {
  const slots = s.r.map((r, i) => `slot ${i} r=${text(r)} t=${text(s.t[i]!)}`).join(", ");
  return `server v${s.server}, ${slots}`;
}

function fault(s: State, message: string) {
  s.fault ??= message;
}

/** `end()`: no request of the scope stores its result from now on, and what waits is dropped. */
function end(t: Tab, v: Variant) {
  t.active = false;
  t.gen++;
  if (v.keepWaiting) return;
  for (const slot of t.slots) {
    if (slot.queued) reached.add("a waiting write is dropped when its scope ends");
    slot.queued = null;
  }
}

/** A request or a discard of a stale scope stops at the generation check. */
const stale = (t: Tab, sg: number, v: Variant) => !v.noGeneration && sg !== t.gen;

export function enabled(s: State, b: Bounds): Action[] {
  const out: Action[] = [];
  if (s.bumpsLeft > 0) out.push({ tab: "server", type: "bump" });
  s.tabs.forEach((t, i) => {
    if (t.active && t.requestsLeft > 0) for (let slot = 0; slot < b.slots; slot++) out.push({ tab: i, type: "start", slot });
    t.reqs.forEach((q, req) => {
      if (q.load === "todo") out.push({ tab: i, type: "load", req });
      if (q.load === "read") out.push({ tab: i, type: "decode", req });
      if (q.load === "read" && q.delivered && q.hit !== null && q.hit !== BAD) out.push({ tab: i, type: "decode", req, late: true });
      if (q.ans === null) out.push({ tab: i, type: "serve", req });
      if (q.ans !== null && !q.delivered) out.push({ tab: i, type: "deliver", req });
    });
    t.slots.forEach((sl, slot) => {
      if (sl.queued && !sl.running) out.push({ tab: i, type: "fire", slot });
      if (sl.running) out.push({ tab: i, type: "commit", slot });
    });
    t.discs.forEach((_, req) => out.push({ tab: i, type: "discTx", req }));
    if (!t.active && t.clearing === null) out.push({ tab: i, type: "rescope" });
    if (s.wipes + s.tabs.filter((x) => x.clearing === "wipe").length < b.wipes && t.clearing === null) out.push({ tab: i, type: "clearStart" });
    if (t.clearing === "wipe") out.push({ tab: i, type: "wipe" });
    if (t.clearing === "post") out.push({ tab: i, type: "post" });
    if (t.inbox > 0) out.push({ tab: i, type: "recv" });
    if (t.reread) out.push({ tab: i, type: "reread" });
  });
  return out;
}

/** Applies an action to `s` and says what it did, for the trace. */
export function step(s: State, a: Action, b: Bounds, v: Variant): string {
  if (a.type === "bump") {
    s.server++;
    s.bumpsLeft--;
    return `the server's answer changes to v${s.server}`;
  }
  const ti = a.tab as number;
  const who = `tab ${tabName(ti)}`;
  const t = s.tabs[ti]!;
  const q = a.req === undefined ? undefined : t.reqs[a.req];
  const sl = a.slot === undefined ? undefined : t.slots[a.slot];
  switch (a.type) {
    case "start": {
      const slot = a.slot!;
      const first = !t.slots[slot]!.started;
      t.slots[slot]!.started = true;
      t.requestsLeft--;
      t.reqs.push({ slot, n: ++t.nextN, sg: t.sg, era: t.era, load: first ? "todo" : "skip", hit: null, ans: null, delivered: false });
      return `${who} starts request #${t.nextN} for slot ${slot}${first ? " and loads the stored result" : ""}`;
    }
    case "load": {
      const q0 = q!;
      q0.hit = s.r[q0.slot]! !== null && s.t[q0.slot]! !== null ? s.r[q0.slot]! : null;
      q0.load = "read";
      return `${who} reads slot ${q0.slot} for request #${q0.n}: ${text(q0.hit)}`;
    }
    case "decode": {
      const q0 = q!;
      const slot = t.slots[q0.slot]!;
      q0.load = "done";
      if (q0.hit === BAD) {
        slot.known = null;
        reached.add("a stored result fails the schema");
        done(t, a.req!);
        if (stale(t, q0.sg, v)) {
          reached.add("a write is dropped by the generation");
          return `${who} decodes slot ${q0.slot}: the schema rejects it, but its scope has ended and nothing is discarded`;
        }
        t.discs.push({ slot: q0.slot, only: BAD, epoch: t.epoch });
        return `${who} decodes slot ${q0.slot}: the schema rejects it, known is cleared and a discard of it takes epoch ${t.epoch}`;
      }
      if (q0.hit !== null && (!q0.delivered || a.late)) {
        slot.known = q0.hit;
        if (a.late) reached.add("a stored result is known after its request answered");
        done(t, a.req!);
        return `${who} decodes slot ${q0.slot}: ${text(q0.hit)} is known, its refetch has ${a.late ? "just" : "not"} answered`;
      }
      done(t, a.req!);
      return `${who} decodes slot ${q0.slot}: ${q0.hit === null ? "nothing stored" : `${text(q0.hit)}, but request #${q0.n} answered first`}`;
    }
    case "serve": {
      q!.ans = s.server;
      return `the server answers ${who}'s request #${q!.n} for slot ${q!.slot} with v${s.server}`;
    }
    case "deliver": {
      const q0 = q!;
      const slot = t.slots[q0.slot]!;
      q0.delivered = true;
      const before = slot.known;
      slot.known = null;
      done(t, a.req!);
      if (q0.n < slot.last) {
        reached.add("an answer is older than the last one that arrived");
        return `${who} receives v${q0.ans} for request #${q0.n}; request #${slot.last} answered before it, so it is dropped`;
      }
      slot.last = q0.n;
      if (stale(t, q0.sg, v)) {
        reached.add("a write is dropped by the generation");
        return `${who} receives v${q0.ans} for request #${q0.n}: its scope has ended, the write is dropped`;
      }
      if (slot.queued) reached.add("a waiting write is replaced by a later one");
      slot.queued = { ver: q0.ans!, before, era: q0.era };
      return `${who} receives v${q0.ans} for request #${q0.n} of slot ${q0.slot}, known ${text(before)}, and schedules the write (${before === q0.ans ? "unchanged" : "changed"})`;
    }
    case "fire": {
      const slot = sl!;
      const job = slot.queued!;
      slot.queued = null;
      slot.running = { job, epoch: t.epoch };
      return `${who} starts the write of v${job.ver} to slot ${a.slot}, holding epoch ${t.epoch}`;
    }
    case "commit": {
      const slot = sl!;
      const { job, epoch } = slot.running!;
      slot.running = null;
      return land(s, ti, a.slot!, job, epoch, v);
    }
    case "discTx": {
      const d = t.discs[a.req!]!;
      t.discs.splice(a.req!, 1);
      if (!v.noEpoch && s.epoch !== d.epoch) {
        reached.add("a write is dropped by the epoch");
        return `${who}'s discard of slot ${d.slot} finds epoch ${s.epoch}, not ${d.epoch}, and does nothing`;
      }
      const stored = s.r[d.slot]!;
      if (stored === d.only || v.discardAny) {
        if (stored !== d.only) fault(s, `Discard: ${who}'s discard of ${text(d.only)} deleted ${text(stored)} from slot ${d.slot}`);
        s.r[d.slot] = null;
        s.t[d.slot] = null;
        return `${who}'s discard deletes ${text(stored)} from slot ${d.slot}`;
      }
      reached.add("a discard finds another value and keeps it");
      return `${who}'s discard of ${text(d.only)} finds ${text(stored)} in slot ${d.slot} and keeps it`;
    }
    case "rescope": {
      t.active = true;
      t.sg = t.gen;
      t.era = s.wipes;
      return `${who} sets a scope again (it has seen ${s.wipes} wipes)`;
    }
    case "clearStart": {
      end(t, v);
      t.clearing = "wipe";
      return `${who} calls clear(): its scope ends`;
    }
    case "wipe": {
      s.wipes++;
      s.epoch = s.wipes;
      s.r.fill(null);
      s.t.fill(null);
      t.epoch = s.epoch;
      t.clearing = "post";
      return `${who}'s wipe transaction sets epoch ${s.epoch} and clears the store`;
    }
    case "post": {
      for (const [i, other] of s.tabs.entries()) if (i !== ti) other.inbox++;
      t.clearing = null;
      return `${who} posts the clear message`;
    }
    case "recv": {
      t.inbox--;
      end(t, v);
      t.reread = true;
      return `${who} receives the clear message: its scope ends`;
    }
    case "reread": {
      t.reread = false;
      t.epoch = s.epoch;
      return `${who} rereads the epoch: ${s.epoch}`;
    }
    default:
      return a.type satisfies "bump";
  }
}

/** A request whose load, answer and write are all over leaves the tab's list. */
function done(t: Tab, i: number) {
  const q = t.reqs[i]!;
  if ((q.load === "done" || q.load === "skip") && q.delivered) t.reqs.splice(i, 1);
}

/** `apply`'s transaction, from `await conn.epoch` on. */
function land(s: State, ti: number, slot: number, job: Job, epoch: number, v: Variant): string {
  const who = `tab ${tabName(ti)}`;
  if (!v.noEpoch && s.epoch !== epoch) {
    reached.add("a write is dropped by the epoch");
    return `${who}'s write of v${job.ver} to slot ${slot} finds epoch ${s.epoch}, not ${epoch}, and does nothing`;
  }
  if (job.era !== s.wipes) {
    fault(s, `NoStaleWrite: ${who}'s write of v${job.ver} to slot ${slot}, from a request of before wipe ${job.era + 1}, landed after it`);
  }
  const unchanged = job.ver === job.before;
  if (unchanged && v.blindTimestamp) {
    s.t[slot] = job.ver;
    return `${who}'s write of v${job.ver} to slot ${slot} is unchanged: it puts t=v${job.ver} and leaves r=${text(s.r[slot]!)}`;
  }
  if (unchanged && s.r[slot] === job.ver) {
    s.t[slot] = job.ver;
    return `${who}'s write of v${job.ver} to slot ${slot} is unchanged and r still holds it: it puts t=v${job.ver}`;
  }
  if (unchanged) reached.add("an unchanged write finds the stored text replaced or deleted");
  s.r[slot] = job.ver;
  s.t[slot] = job.ver;
  return `${who}'s write puts r=v${job.ver} and t=v${job.ver} in slot ${slot}${unchanged ? " (it was unchanged, but r no longer holds it)" : ""}`;
}

/** What must hold in every state. */
export function violation(s: State): string | undefined {
  if (s.fault) return s.fault;
  for (let slot = 0; slot < s.r.length; slot++) {
    const r = s.r[slot]!;
    const t = s.t[slot]!;
    if (r !== null && t !== null && r !== t) {
      return `Pair: slot ${slot} holds the text of answer ${text(r)} under the storedAt of answer ${text(t)}`;
    }
    if ((r === null) !== (t === null)) {
      return `Pair: slot ${slot} holds ${r === null ? "a storedAt and no text" : "a text and no storedAt"} (r=${text(r)}, t=${text(t)})`;
    }
  }
  return undefined;
}

/** A newer answer replaced by an older one: not an invariant of the package, a property it does not have. */
export function regressed(prev: State, next: State): string | undefined {
  for (let slot = 0; slot < prev.r.length; slot++) {
    const was = prev.r[slot]!;
    const now = next.r[slot]!;
    if (was !== null && now !== null && was > 0 && now > 0 && now < was) {
      return `Monotone: slot ${slot} went from the answer ${text(was)} to the older answer ${text(now)}`;
    }
  }
  return undefined;
}
