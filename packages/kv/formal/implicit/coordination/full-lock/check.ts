/**
 * The tab side of the storage-full offer, `storageFullResponder`
 * (src/storage-full.ts; docs/reserve.md, "Answer"), run for real on
 * Node's Web Locks with two handles sharing a fake layers channel, over
 * every sequence of actions up to the bound.
 *
 * Run: pnpm --filter @opfs-lsm/kv exec tsx formal/implicit/coordination/full-lock/check.ts
 *
 * Actions: a handle adds a handler that resolves, one that waits on a gate,
 * one that unsubscribes itself first, or one that unsubscribes itself and
 * subscribes again, as an effect without stable deps; a handle calls its oldest
 * unsubscribe; a handle closes; the host posts an offer, which every open
 * handle answers; the gate opens. Each action is followed by turns enough
 * for the locks to settle. `navigator.locks.request` is wrapped to see which
 * handle a full-lock grant went to, and when it let go.
 * Properties, after each action:
 * - LockIffHandlers: some handle holds the full lock exactly when an open
 *   handle has a handler, and the holder is one of those;
 * - PullOnGrant: the holder posted `full-pull` after its grant, with an id
 *   no earlier pull carried, so every host offers once for it;
 * - OneAnswerer: an offer runs the handlers of at most one handle, and only
 *   while that handle holds the lock;
 * - DoneAfterAnswer: a handle that started an answer posts `full-done` once
 *   its handlers settle, or when it closes first, also after letting go of
 *   the lock mid-answer;
 * - CurrentHandlers: an answer calls no handler after its unsubscribe, none
 *   subscribed after the answer began, and none after its handle closed;
 * - Handlerless: an offer made while no handle has a handler gets a
 *   `full-done` from every open handle;
 * - SilentAfterClose: a handle posts nothing after its `close`.
 * Bound: every sequence of FORMAL_FULL_DEPTH (default 4) actions.
 */
import { storageFullResponder, type StorageFullResponder } from "../../../../src/storage-full.js";
import type { BusMessage } from "../../../../src/host/protocol.js";
import type { DbName } from "../../../../src/check.js";

const DEPTH = Number(process.env.FORMAL_FULL_DEPTH ?? 4);
const HANDLES = 2;

type Kind = "ok" | "gate" | "self-off" | "resub";
type Action =
  | { readonly kind: "on"; readonly h: number; readonly handler: Kind }
  | { readonly kind: "off"; readonly h: number }
  | { readonly kind: "close"; readonly h: number }
  | { readonly kind: "offer" }
  | { readonly kind: "open-gate" };

const show = (a: Action) => ("h" in a ? `${a.kind}${"handler" in a ? `:${a.handler}` : ""}@${a.h}` : a.kind);

const locks = navigator.locks;
const request = locks.request.bind(locks) as (...args: unknown[]) => Promise<unknown>;
/** The handle whose `on` is running, so a wrapped request knows whose grant it is. */
let asking: number | undefined;
let current: Run | undefined;

type Grant = { readonly h: number; released: boolean; pulled: boolean };

(locks as { request: unknown }).request = (...args: unknown[]) => {
  const run = current;
  const [name, options] = args as [string, LockOptions | undefined];
  const callback = args.at(-1) as (lock: Lock | null) => unknown;
  if (!run || name !== run.lockName || options?.ifAvailable || asking === undefined) return request(...args);
  const h = asking;
  const wrapped = (lock: Lock | null) => {
    const grant: Grant = { h, released: false, pulled: false };
    run.grants.push(grant);
    run.holder = grant;
    const out = callback(lock);
    void Promise.resolve(out).then(() => {
      grant.released = true;
      if (run.holder === grant) run.holder = undefined;
    });
    return out;
  };
  return request(...args.slice(0, -1), wrapped);
};

type Handle = {
  readonly responder: StorageFullResponder;
  open: boolean;
  readonly offs: (() => void)[];
  handlers: number;
};

type Run = {
  readonly lockName: string;
  readonly handles: Handle[];
  readonly posts: { readonly h: number; readonly message: BusMessage; readonly at: number }[];
  readonly grants: Grant[];
  holder: Grant | undefined;
  /** Per offer: the handles whose handlers ran. */
  readonly answered: Map<number, Set<number>>;
  /** Per offer: the clock when it reached the handles. */
  readonly offerAt: Map<number, number>;
  /** Per offer and handle: the grant the handle held when the offer reached it. */
  readonly answerGrant: Map<string, Grant | undefined>;
  /** Checks that wait for an answer to settle. */
  readonly checks: Promise<void>[];
  gate: { readonly promise: Promise<void>; readonly open: () => void };
  offers: number;
  clock: number;
  readonly problems: string[];
};

const turn = () => new Promise<void>((r) => setImmediate(r));
const drain = async () => {
  for (let i = 0; i < 8; i++) await turn();
};

function newGate(): Run["gate"] {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}

let runs = 0;
const pullIds = new Set<string>();

function start(): Run {
  const name = `formal-full-${++runs}` as DbName;
  const run: Run = {
    lockName: `opfs-lsm-full/${name}`,
    handles: [],
    posts: [],
    grants: [],
    holder: undefined,
    answered: new Map(),
    offerAt: new Map(),
    checks: [],
    answerGrant: new Map(),
    gate: newGate(),
    offers: 0,
    clock: 0,
    problems: [],
  };
  for (let h = 0; h < HANDLES; h++) {
    const bus = {
      postMessage: (message: BusMessage) => {
        const handle = run.handles[h]!;
        if (!handle.open) run.problems.push(`SilentAfterClose: handle ${h} posted ${message.kind} after its close`);
        if (message.kind === "full-pull") {
          if (typeof message.id !== "string" || pullIds.has(message.id)) run.problems.push(`PullOnGrant: handle ${h} posted a pull with the id ${message.id} again`);
          pullIds.add(message.id);
          if (run.holder?.h === h) run.holder.pulled = true;
        }
        run.posts.push({ h, message, at: ++run.clock });
      },
    } as unknown as BroadcastChannel;
    run.handles.push({ responder: storageFullResponder(name, bus), open: true, offs: [], handlers: 0 });
  }
  return run;
}

function apply(run: Run, a: Action): void {
  if (a.kind === "offer") {
    const offer = ++run.offers;
    const at = ++run.clock;
    run.offerAt.set(offer, at);
    const handlerless = run.handles.every((x) => !x.open || x.handlers === 0) && run.holder === undefined;
    const open = run.handles.filter((x) => x.open).length;
    run.handles.forEach((handle, h) => {
      if (!handle.open) return;
      const grant = run.holder?.h === h ? run.holder : undefined;
      run.answerGrant.set(`${offer}/${h}`, grant);
      run.checks.push(
        handle.responder.answer({ bytes: offer, need: 1 }).then(() => {
          const ran = run.answered.get(offer)?.has(h);
          if (!ran || !grant) return;
          if (!run.posts.some((p) => p.at > at && p.h === h && p.message.kind === "full-done")) {
            run.problems.push(`DoneAfterAnswer: handle ${h} answered offer ${offer} and posted no full-done`);
          }
        }),
      );
    });
    if (handlerless) {
      run.checks.push(drain().then(async () => {
        await drain();
        const dones = run.posts.filter((p) => p.at > at && p.message.kind === "full-done").length;
        if (dones < open) run.problems.push(`Handlerless: offer ${offer} with no handler got ${dones} full-done from ${open} open handles`);
      }));
    }
    return;
  }
  if (a.kind === "open-gate") {
    run.gate.open();
    run.gate = newGate();
    return;
  }
  const handle = run.handles[a.h]!;
  if (a.kind === "close") {
    handle.responder.close();
    handle.open = false;
    return;
  }
  if (a.kind === "off") {
    handle.offs[0]?.();
    return;
  }
  const h = a.h;
  const gate = run.gate.promise;
  const since = ++run.clock;
  let off: (() => void) | undefined;
  let live = true;
  const unsubscribe = () => {
    if (!live) return;
    live = false;
    off!();
    handle.handlers -= 1;
    const i = handle.offs.indexOf(unsubscribe);
    if (i >= 0) handle.offs.splice(i, 1);
  };
  asking = h;
  try {
    off = handle.responder.on(async (full) => {
      if (since > run.offerAt.get(full.bytes)!) {
        run.problems.push(`CurrentHandlers: ${show(a)}, subscribed during the answer to offer ${full.bytes}, ran in that answer`);
        return;
      }
      const started = run.answerGrant.get(`${full.bytes}/${h}`);
      if (!live || (run.holder?.h !== h && started?.released)) {
        run.problems.push(`CurrentHandlers: ${show(a)} ran for offer ${full.bytes} ${live ? "after its handle let go of the lock" : "after its unsubscribe"}`);
        return;
      }
      const set = run.answered.get(full.bytes) ?? new Set<number>();
      set.add(h);
      run.answered.set(full.bytes, set);
      if (set.size > 1) run.problems.push(`OneAnswerer: offer ${full.bytes} ran the handlers of handles ${[...set].join(", ")}`);
      const grant = run.holder;
      if (grant?.h !== h) run.problems.push(`OneAnswerer: handle ${h} answered offer ${full.bytes} while ${grant ? `handle ${grant.h}` : "no handle"} held the lock`);
      if (a.handler === "self-off" || a.handler === "resub") unsubscribe();
      if (a.handler === "resub") apply(run, a);
      if (a.handler === "gate") await gate;
    });
  } finally {
    asking = undefined;
  }
  handle.handlers += 1;
  handle.offs.push(unsubscribe);
}

function checkSettled(run: Run, trail: string): void {
  const withHandlers = run.handles.map((x, h) => (x.open && x.handlers > 0 ? h : -1)).filter((h) => h >= 0);
  const holder = run.holder;
  if (withHandlers.length > 0 && !holder) run.problems.push(`LockIffHandlers: handles ${withHandlers.join(", ")} have handlers and none holds the lock`);
  if (holder && !withHandlers.includes(holder.h)) run.problems.push(`LockIffHandlers: handle ${holder.h} holds the lock with no handler`);
  if (holder && !holder.pulled) run.problems.push(`PullOnGrant: handle ${holder.h} holds the lock and posted no full-pull`);
  if (run.problems.length > 0) run.problems.push(`after ${trail}`);
}

async function replay(path: readonly Action[]): Promise<string[]> {
  const run = start();
  current = run;
  await drain();
  for (let i = 0; i < path.length; i++) {
    apply(run, path[i]!);
    await drain();
    checkSettled(run, path.slice(0, i + 1).map(show).join(", "));
    if (run.problems.length > 0) break;
  }
  run.gate.open();
  for (const handle of run.handles) handle.responder.close();
  for (const handle of run.handles) handle.open = false;
  await drain();
  await drain();
  await Promise.all(run.checks);
  const left = (await locks.query()).held?.filter((l) => l.name === run.lockName) ?? [];
  if (left.length > 0 && run.problems.length === 0) run.problems.push(`LockIffHandlers: the lock stays held after every handle closed, after ${path.map(show).join(", ")}`);
  current = undefined;
  return run.problems;
}

function actions(): Action[] {
  const out: Action[] = [{ kind: "offer" }, { kind: "open-gate" }];
  for (let h = 0; h < HANDLES; h++) {
    for (const handler of ["ok", "gate", "self-off", "resub"] as const) out.push({ kind: "on", h, handler });
    out.push({ kind: "off", h }, { kind: "close", h });
  }
  return out;
}

console.warn = () => undefined;
const ALL = actions();
let sequences = 0;
const stack: Action[][] = [[]];
while (stack.length > 0) {
  const path = stack.pop()!;
  if (path.length === DEPTH) {
    sequences++;
    const problems = await replay(path);
    if (problems.length > 0) {
      for (const p of problems) console.error(p);
      console.error(`sequence: ${path.map(show).join(", ")}`);
      process.exit(1);
    }
    continue;
  }
  const closed = new Set(path.filter((a) => a.kind === "close").map((a) => (a as { h: number }).h));
  for (const a of ALL) {
    if ("h" in a && closed.has(a.h)) continue;
    stack.push([...path, a]);
  }
}
console.log(`LockIffHandlers, PullOnGrant, OneAnswerer, DoneAfterAnswer, CurrentHandlers, Handlerless, SilentAfterClose: hold over ${sequences} sequences of ${DEPTH} actions, ${HANDLES} handles`);
process.exit(0);
