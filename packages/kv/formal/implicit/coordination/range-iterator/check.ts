/**
 * `rangeScan` (src/view.ts), the hand-written async iterator behind every
 * `range()` of a handle and of a view. Its comment promises "what a generator
 * promises a caller": calls answered in call order, a `return()` or a failed
 * read ends the scan and frees its layers once, nothing taken before the
 * first `next()`. It has no `throw()`. A handle's
 * layer refs (src/db.ts, `Layers.refs`) count on that release: one release
 * too few keeps run files the host can never remove, one too many closes a
 * run another read still uses.
 *
 * Run: pnpm --filter @opfs-lsm/kv exec tsx formal/implicit/coordination/range-iterator/check.ts
 *
 * Differential: every scripted source run through `rangeScan` and through
 * an async generator written to the same rules must give each call the same
 * outcome (entry key, done, or error name and message), settle the calls in
 * the same order, and start and release the layers as many times. The host
 * fails like a handle's `range`: once closed, `check` throws `ClosedError`
 * and `failed` rejects with it. Open, `failed` rejects with the scan's error.
 * Properties of `rangeScan` alone, in every run:
 * - SameAsGenerator: the logs agree;
 * - ReleaseOnce: a scan releases at most once, and only after a start;
 * - FreedFirst: a failed scan lets go before `failed` runs, which can wait for the host;
 * - Lazy: nothing starts before the first `next()`;
 * - EndReleases: once a call settled with done or an error, a started scan
 *   has released.
 * Bound: sources of up to 3 entries before the end, each a hit, a miss that
 * loads, a miss whose load fails, or a step that throws; a start that throws
 * or not; every sequence of FORMAL_RANGE_DEPTH (default 4) actions among
 * `next()`, `return()`, the oldest pending load settling, and the
 * handle closing, each followed by the turns the promises need.
 */
import { ClosedError } from "../../../../src/errors.js";
import { Miss, untilHit, entryOf, type LayerEntry } from "../../../../src/store/cursor.js";
import type { ScanStep } from "../../../../src/store/read.js";
import { rangeScan } from "../../../../src/view.js";
import type { Seq } from "../../../../src/seq.js";

const DEPTH = Number(process.env.FORMAL_RANGE_DEPTH ?? 4);
const MAX_ITEMS = 3;

type Item = "hit" | "miss" | "miss-fail" | "throw";
type Script = { readonly items: readonly Item[]; readonly startThrows: boolean };
type Action = "next" | "return" | "load" | "close";
const ACTIONS: readonly Action[] = ["next", "return", "load", "close"];

type Host = { start(): { step: ScanStep; release: () => void }; check(): void; failed(err: unknown): Promise<never> };

/** One run's source, host and log. Loads settle only on a "load" action, oldest first. */
function world(script: Script) {
  const log: string[] = [];
  const loads: (() => void)[] = [];
  let closed = false;
  let starts = 0;
  let releases = 0;
  let heldAtFail = false;
  let i = 0;
  /** The Miss of item i while its load waits, and whether it loaded. */
  let pending: { miss: Miss; loaded: boolean } | undefined;
  const row = (n: number): LayerEntry => ({ key: Uint8Array.of(n), seq: 1 as Seq, kind: "put", value: Uint8Array.of(100 + n) });
  const step: ScanStep = () => {
    const item = script.items[i];
    if (item === undefined) return undefined;
    if (item === "throw") throw new Error(`step ${i} threw`);
    if (item === "hit" || pending?.loaded) {
      pending = undefined;
      return row(i++);
    }
    if (!pending) {
      const fail = item === "miss-fail";
      const at = i;
      const state: { miss: Miss; loaded: boolean } = { miss: undefined as unknown as Miss, loaded: false };
      state.miss = new Miss(
        new Promise((resolve, reject) =>
          loads.push(() => {
            if (fail) reject(new Error(`load ${at} failed`));
            else {
              state.loaded = true;
              resolve([]);
            }
          }),
        ),
      );
      pending = state;
    }
    return pending.miss;
  };
  const host: Host = {
    start() {
      // Like `range` of the handle: whatever throws comes before the layers are taken.
      if (script.startThrows) throw new Error("start threw");
      if (closed) throw new ClosedError("database is closed");
      starts++;
      log.push("start");
      return {
        step,
        release: () => {
          releases++;
          log.push("release");
        },
      };
    },
    check() {
      if (closed) throw new ClosedError("database is closed");
    },
    async failed(err) {
      heldAtFail ||= releases < starts;
      if (closed) throw new ClosedError("database is closed");
      throw err;
    },
  };
  return {
    log,
    host,
    load: () => loads.shift()?.(),
    close: () => {
      closed = true;
    },
    counts: () => ({ starts, releases, heldAtFail }),
  };
}

/** The same rules as an async generator, the behavior `rangeScan` promises to keep. */
function generatorScan(host: Host): AsyncIterator<{ key: Uint8Array; value: Uint8Array }, undefined> {
  return (async function* () {
    let scan: ReturnType<Host["start"]>;
    try {
      scan = host.start();
    } catch (err) {
      return await host.failed(err);
    }
    try {
      for (;;) {
        try {
          let e = scan.step();
          if (e instanceof Miss) e = await untilHit(scan.step, e);
          if (!e) return undefined;
          host.check();
          yield entryOf(e);
        } catch (err) {
          return await host.failed(err);
        }
      }
    } finally {
      scan.release();
    }
  })();
}

const drain = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
};

type Outcome = { readonly log: string[]; readonly problems: string[] };

async function run(script: Script, actions: readonly Action[], real: boolean): Promise<Outcome> {
  const w = world(script);
  const it = real
    ? rangeScan(
        () => {
          const s = w.host.start();
          return [s.step, s.release];
        },
        w.host.check,
        w.host.failed,
      )
    : generatorScan(w.host);
  const problems: string[] = [];
  let calls = 0;
  let firstNext = false;
  const ended: number[] = [];
  const call = (what: "next" | "return") => {
    const id = ++calls;
    if (what === "next") firstNext = true;
    const p = what === "next" ? it.next() : it.return!();
    p.then(
      (r) => {
        w.log.push(`#${id} ${what}: ${r.done ? "done" : `key ${r.value.key[0]}`}`);
        if (r.done) ended.push(id);
      },
      (err: Error) => {
        w.log.push(`#${id} ${what}: ${err.name} ${err.message}`);
        ended.push(id);
      },
    );
  };
  for (const a of actions) {
    if (a === "load") w.load();
    else if (a === "close") w.close();
    else call(a);
    await drain();
    if (real) {
      const { starts, releases, heldAtFail } = w.counts();
      if (releases > starts || releases > 1) problems.push(`ReleaseOnce: ${releases} releases after ${starts} starts`);
      if (heldAtFail) problems.push("FreedFirst: a failed scan still held its layers when `failed` ran");
      if (starts > 0 && !firstNext) problems.push("Lazy: the scan started before the first next()");
      if (ended.length > 0 && starts > 0 && releases === 0) problems.push(`EndReleases: call #${ended[0]} ended the scan and it holds its layers`);
    }
  }
  // Settle every load still waiting, so the logs compare whole.
  for (let i = 0; i < 4; i++) {
    w.load();
    await drain();
  }
  return { log: w.log, problems };
}

function scripts(): Script[] {
  const items: Item[][] = [[]];
  for (let n = 1; n <= MAX_ITEMS; n++) {
    for (const prefix of items.filter((s) => s.length === n - 1)) {
      for (const it of ["hit", "miss", "miss-fail", "throw"] as const) items.push([...prefix, it]);
    }
  }
  return items.flatMap((s) => [
    { items: s, startThrows: false },
    { items: s, startThrows: true },
  ]).filter((s) => !s.startThrows || s.items.length === 0);
}

function sequences(depth: number): Action[][] {
  let out: Action[][] = [[]];
  for (let d = 0; d < depth; d++) out = out.flatMap((s) => ACTIONS.map((a) => [...s, a]));
  return out;
}

/**
 * What a caller observes: the calls' outcomes in settle order, then how many
 * starts and releases. A generator runs a queued `return()` in the
 * same job as the yield before it, so its release can land a microtask before
 * that yield's settle; the order of those two is no promise of either.
 */
function observed(log: readonly string[]): string[] {
  const settles = log.filter((e) => e.startsWith("#"));
  return [...settles, `starts ${log.filter((e) => e === "start").length}`, `releases ${log.filter((e) => e === "release").length}`];
}

const all = scripts();
const seqs = sequences(DEPTH);
let runs = 0;
for (const script of all) {
  for (const actions of seqs) {
    const real = await run(script, actions, true);
    const ref = await run(script, actions, false);
    runs++;
    const same = JSON.stringify(observed(real.log)) === JSON.stringify(observed(ref.log));
    if (!same || real.problems.length > 0) {
      console.error(`source [${script.items.join(", ")}]${script.startThrows ? ", start throws" : ""}; actions ${actions.join(", ")}`);
      for (const p of real.problems) console.error(p);
      if (!same) console.error(`SameAsGenerator: rangeScan ${JSON.stringify(real.log)}\n  generator ${JSON.stringify(ref.log)}`);
      process.exit(1);
    }
  }
}
console.log(`SameAsGenerator, ReleaseOnce, FreedFirst, Lazy, EndReleases: hold over ${runs} runs (${all.length} sources of up to ${MAX_ITEMS} entries, every sequence of ${DEPTH} actions)`);
