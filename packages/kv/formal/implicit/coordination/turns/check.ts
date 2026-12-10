/**
 * `serial` and `coalesced` (src/turns.ts), run for real under every
 * interleaving of calls and pass outcomes up to the bounds below.
 *
 * Run: pnpm --filter @opfs-lsm/kv exec tsx formal/implicit/coordination/turns/check.ts
 *
 * serial, the host's publish and fold turns and the update chain of a handle:
 * - SerialOrder: a call's `fn` starts only once every earlier call's `fn` has
 *   settled, in call order, and once;
 * - SerialResult: a call settles with its own `fn`'s outcome, after it;
 * - SerialLive: once every `fn` settles, every call has run and settled.
 * Calls are a gated `fn`, one that resolves at once, or one that throws
 * synchronously.
 *
 * coalesced, the tab's `catchUpToWal` and the host's compaction:
 * - OnePass: at most one pass is in flight;
 * - Fresh: a call that resolves had a pass start at or after the call and
 *   end resolved before it settled (what `sync` means by "every write acked
 *   before the call"); a call that rejects has the error of a pass that was
 *   in flight at the call or started after it;
 * - Demand: every pass after the first of a run had a call during the pass
 *   before it;
 * - CoalescedLive: once every pass resolves, every call has settled.
 */
import { coalesced, serial } from "../../../../src/turns.js";

const SERIAL_CALLS = Number(process.env.FORMAL_TURNS_CALLS ?? 3);
const COALESCED_DEPTH = Number(process.env.FORMAL_TURNS_DEPTH ?? 9);

type Gate = { readonly resolve: (v: unknown) => void; readonly reject: (e: unknown) => void; settled: boolean };

const drain = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
};

type SerialKind = "gate" | "now" | "throw";
type SerialAction = { readonly kind: "call"; readonly fn: SerialKind } | { readonly kind: "ok" | "err"; readonly call: number };

/** Replays `path` on a fresh `serial`. The first broken property, or the enabled actions. */
async function replaySerial(make: typeof serial, path: readonly SerialAction[], finish: boolean): Promise<string | SerialAction[]> {
  const run = make();
  type Call = { readonly kind: SerialKind; started: boolean; fnDone: boolean; gate?: Gate; outcome?: string; readonly token: object };
  const calls: Call[] = [];
  const problems: string[] = [];
  const act = (a: SerialAction) => {
    if (a.kind === "call") {
      const i = calls.length;
      const call: Call = { kind: a.fn, started: false, fnDone: false, token: { i } };
      calls.push(call);
      const fn = (): Promise<unknown> => {
        if (call.started) problems.push(`SerialOrder: fn ${i} ran twice`);
        call.started = true;
        const before = calls.slice(0, i).findIndex((c) => !c.fnDone);
        if (before >= 0) problems.push(`SerialOrder: fn ${i} started before fn ${before} settled`);
        if (call.kind === "throw") {
          call.fnDone = true;
          throw call.token;
        }
        if (call.kind === "now") {
          call.fnDone = true;
          return Promise.resolve(call.token);
        }
        return new Promise((resolve, reject) => {
          call.gate = {
            resolve: (v) => ((call.fnDone = true), resolve(v)),
            reject: (e) => ((call.fnDone = true), reject(e)),
            settled: false,
          };
        });
      };
      run(fn).then(
        (v) => {
          if (!call.fnDone) problems.push(`SerialResult: call ${i} resolved before its fn settled`);
          if (v !== call.token) problems.push(`SerialResult: call ${i} resolved with another call's value`);
          call.outcome = "ok";
        },
        (e) => {
          if (!call.fnDone) problems.push(`SerialResult: call ${i} rejected before its fn settled`);
          if (e !== call.token) problems.push(`SerialResult: call ${i} rejected with another call's error`);
          call.outcome = "err";
        },
      );
    } else {
      const gate = calls[a.call]!.gate!;
      gate.settled = true;
      if (a.kind === "ok") gate.resolve(calls[a.call]!.token);
      else gate.reject(calls[a.call]!.token);
    }
  };
  for (const a of path) {
    act(a);
    await drain();
    if (problems.length) return problems[0]!;
  }
  if (finish) {
    for (let guard = 0; guard < 10; guard++) {
      const open = calls.findIndex((c) => c.gate && !c.gate.settled);
      if (open < 0) break;
      act({ kind: "ok", call: open });
      await drain();
    }
    if (problems.length) return problems[0]!;
    const stuck = calls.findIndex((c) => c.outcome === undefined);
    if (stuck >= 0) return `SerialLive: call ${stuck} never settled after every fn settled`;
    return [];
  }
  const next: SerialAction[] = [];
  if (calls.length < SERIAL_CALLS) for (const fn of ["gate", "now", "throw"] as const) next.push({ kind: "call", fn });
  calls.forEach((c, i) => {
    if (c.gate && !c.gate.settled) next.push({ kind: "ok", call: i }, { kind: "err", call: i });
  });
  return next;
}

type CoalescedAction = "call" | "ok" | "err";

async function replayCoalesced(make: typeof coalesced, path: readonly CoalescedAction[], finish: boolean): Promise<string | CoalescedAction[]> {
  let clock = 0;
  type Pass = { readonly start: number; end?: number; ok?: boolean; gate?: Gate; readonly error: object; callsDuring: number };
  const passes: Pass[] = [];
  const inFlight = () => passes.filter((p) => p.end === undefined);
  const problems: string[] = [];
  type Call = { readonly at: number; outcome?: string };
  const calls: Call[] = [];
  const run = make(() => {
    if (inFlight().length > 0) problems.push(`OnePass: a pass started with ${inFlight().length} in flight`);
    const pass: Pass = { start: ++clock, error: { pass: passes.length }, callsDuring: 0 };
    passes.push(pass);
    return new Promise<"done">((resolve, reject) => {
      pass.gate = { resolve: () => resolve("done"), reject: () => reject(pass.error), settled: false };
    });
  });
  const act = (a: CoalescedAction) => {
    if (a === "call") {
      const call: Call = { at: ++clock };
      const index = calls.length;
      calls.push(call);
      for (const p of inFlight()) p.callsDuring++;
      run().then(
        () => {
          const fresh = passes.some((p) => p.start >= call.at && p.ok === true && p.end !== undefined);
          if (!fresh) problems.push(`Fresh: call ${index} resolved with no pass that started at or after it`);
          call.outcome = "ok";
        },
        (e: unknown) => {
          const pass = passes.find((p) => p.error === e);
          if (!pass) problems.push(`Fresh: call ${index} rejected with an error no pass threw`);
          else if (pass.end! < call.at) problems.push(`Fresh: call ${index} rejected with the error of a pass that ended before it`);
          call.outcome = "err";
        },
      );
      return;
    }
    const [pass] = inFlight();
    pass!.end = ++clock;
    pass!.ok = a === "ok";
    pass!.gate!.settled = true;
    if (a === "ok") pass!.gate!.resolve(undefined);
    else pass!.gate!.reject(undefined);
  };
  for (const a of path) {
    act(a);
    await drain();
    if (problems.length) return problems[0]!;
  }
  if (finish) {
    for (let guard = 0; guard < 2 * COALESCED_DEPTH && inFlight().length > 0; guard++) {
      act("ok");
      await drain();
    }
    if (problems.length) return problems[0]!;
    if (inFlight().length > 0) return "CoalescedLive: passes kept starting with no new call";
    const stuck = calls.findIndex((c) => c.outcome === undefined);
    if (stuck >= 0) return `CoalescedLive: call ${stuck} never settled after every pass resolved`;
    for (let i = 1; i < passes.length; i++) {
      const prev = passes[i - 1]!;
      const sameRun = prev.end !== undefined && prev.ok === true && passes[i]!.start === prev.end + 1;
      if (sameRun && prev.callsDuring === 0) return `Demand: pass ${i} ran with no call during pass ${i - 1}`;
    }
    return [];
  }
  return inFlight().length > 0 ? ["call", "ok", "err"] : ["call"];
}

async function exhaust<A>(replay: (path: readonly A[], finish: boolean) => Promise<string | A[]>, depth: number, show: (a: A) => string) {
  let paths = 0;
  const walk = async (path: A[]): Promise<string | undefined> => {
    const end = await replay(path, true);
    paths++;
    if (typeof end === "string") return `${end}\n  path: ${path.map(show).join(", ") || "(none)"}`;
    if (path.length >= depth) return undefined;
    const next = await replay(path, false);
    if (typeof next === "string") return `${next}\n  path: ${path.map(show).join(", ")}`;
    for (const a of next) {
      const found = await walk([...path, a]);
      if (found) return found;
    }
    return undefined;
  };
  return { found: await walk([]), paths: () => paths };
}

/** Broken copies the check must catch, so a pass shows it can fail. */
const brokenSerial: Record<string, typeof serial> = {
  "no queue": () => (fn) => fn(),
  "a rejection ends the chain": () => {
    let tail: Promise<unknown> = Promise.resolve();
    return (fn) => {
      const run = tail.then(fn);
      tail = run;
      return run;
    };
  },
};
const brokenCoalesced: Record<string, typeof coalesced> = {
  "a call during a pass asks for no more": (pass) => {
    let running: Promise<void> | undefined;
    return () =>
      (running ??= (async () => {
        try {
          await pass();
        } finally {
          running = undefined;
        }
      })());
  },
  "no pass at a time": (pass) => () => pass().then(() => undefined),
};

const serialShow = (a: SerialAction) => (a.kind === "call" ? `call(${a.fn})` : `${a.kind}(${a.call})`);
const s = await exhaust((p: readonly SerialAction[], f: boolean) => replaySerial(serial, p, f), 2 * SERIAL_CALLS, serialShow);
if (s.found) {
  console.error(`serial: ${s.found}`);
  process.exit(1);
}
console.log(`serial: SerialOrder, SerialResult, SerialLive hold over ${s.paths()} paths (up to ${SERIAL_CALLS} calls)`);

const c = await exhaust((p: readonly CoalescedAction[], f: boolean) => replayCoalesced(coalesced, p, f), COALESCED_DEPTH, (a) => a);
if (c.found) {
  console.error(`coalesced: ${c.found}`);
  process.exit(1);
}
console.log(`coalesced: OnePass, Fresh, Demand, CoalescedLive hold over ${c.paths()} paths (depth ${COALESCED_DEPTH})`);

let weak = 0;
for (const [name, make] of Object.entries(brokenSerial)) {
  const r = await exhaust((p: readonly SerialAction[], f: boolean) => replaySerial(make, p, f), 2 * SERIAL_CALLS, serialShow);
  if (!r.found) {
    weak++;
    console.error(`model too weak: broken serial "${name}" passed`);
  } else if (process.env.FORMAL_TURNS_SHOW) console.log(`broken serial "${name}": ${r.found}`);
}
for (const [name, make] of Object.entries(brokenCoalesced)) {
  const r = await exhaust((p: readonly CoalescedAction[], f: boolean) => replayCoalesced(make, p, f), COALESCED_DEPTH, (a) => a);
  if (!r.found) {
    weak++;
    console.error(`model too weak: broken coalesced "${name}" passed`);
  } else if (process.env.FORMAL_TURNS_SHOW) console.log(`broken coalesced "${name}": ${r.found}`);
}
if (weak) process.exit(1);
console.log(`caught ${Object.keys(brokenSerial).length + Object.keys(brokenCoalesced).length} broken variants`);
