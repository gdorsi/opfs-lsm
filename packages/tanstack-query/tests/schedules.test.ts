/**
 * Random calls on one persisted query, at random points of the read, the landing and the refetch of its stored result.
 * In every schedule:
 * - `fetchCurrent` never returns the stored result;
 * - an answer lands once, and never over the answer to a later request;
 * - every call settles;
 * - a call sends one request at most;
 * - an answer replaces the stored result, unless its request failed or was cancelled. A result whose request failed is
 *   not marked as new.
 *
 * An app's own persister can wait past the cancel of its fetch, and then call this one for a fetch that is gone. That
 * sends one more request, and its answer can land with the answer to the next fetch, in any order.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { defaultScheduler, notifyManager, QueryCache, QueryClient, QueryObserver } from "@tanstack/query-core";
import { age, listKey, onCleanup, scope, setup, strings, visit, waitFor } from "./helpers.js";

const RUNS = 400;
const DAY_MS = 86_400_000;
const HANG_MS = 5_000;
const CALLS = ["fetch", "fetchCurrent", "fetchCurrent", "set", "cancel", "reset", "remove", "renew", "invalidate", "observe"] as const;
type Call = (typeof CALLS)[number];

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** mulberry32, as integers below `n`. */
function random(seed: number) {
  return (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

async function schedule(seed: number) {
  const int = random(seed);
  const pick = <T>(of: readonly T[]) => of[int(of.length)]!;
  const steps: string[] = [`seed ${seed}`];
  const check = (holds: boolean, rule: string) => assert.ok(holds, `${rule}\n${steps.join("\n")}`);
  /** Rules broken inside a callback, where TanStack would catch a throw. */
  const broken: string[] = [];

  const { cache, name } = setup();
  cache.scope(scope);
  await visit(cache, ["stored"]);
  await age(name, DAY_MS);

  const answerMs = pick([0, 0, 1, 4]);
  let failures = pick([0, 0, 0, 1, 2]);
  let requests = 0;
  const queryFn = async (): Promise<string[]> => {
    const request = ++requests;
    const fails = failures-- > 0;
    steps.push(`request ${request}`);
    if (answerMs) await wait(answerMs);
    if (fails) {
      steps.push("failed");
      throw new Error("offline");
    }
    return [`answer ${request}`];
  };

  // An app's own persister around this one can wait first, and hold the stored result back.
  const waitsMs = pick([undefined, undefined, 0, 1]);
  const holdMs = pick([0, 0, 0, 1, 3]);
  const inner = cache.persister(strings);
  const persister: typeof inner = async (...args) => {
    if (waitsMs !== undefined) await (waitsMs && wait(waitsMs));
    const data = await inner(...args);
    if (holdMs && data[0] === "stored") await wait(holdMs);
    return data;
  };

  let landed = 0;
  let callAsItLands = int(6) === 0;
  const queryClient: QueryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
    queryCache: new QueryCache({
      onSuccess(data) {
        const [value = ""] = data as string[];
        steps.push(`landed ${value}`);
        if (value.startsWith("answer")) {
          const request = Number(value.slice(7));
          if (request <= landed && !calledLate) broken.push("an answer landed again, or over the answer to a later request");
          landed = request;
        }
        if (callAsItLands) {
          callAsItLands = false;
          run(pick(["set", "invalidate", "fetch", "fetchCurrent"]));
        }
      },
    }),
  });
  const copies = int(4) === 0 && { structuralSharing: (_: unknown, next: unknown) => structuredClone(next) };
  const options = { queryKey: listKey, queryFn, staleTime: pick([0, 60_000, Infinity]), ...copies };

  let open = 0;
  const settles = (call: Promise<unknown>) => {
    open++;
    void call.finally(() => open--);
  };
  let maySend = 0;
  let calledLate = false;
  const run = (call: Call) => {
    steps.push(call);
    if (call !== "set" && call !== "cancel" && call !== "remove") maySend++;
    if (waitsMs !== undefined && ["cancel", "reset", "remove", "renew"].includes(call)) {
      calledLate = true;
      maySend++;
    }
    const filters = { queryKey: listKey };
    if (call === "reset" || call === "remove" || call === "renew") {
      // The next stored result can be the answer to an earlier request.
      landed = 0;
      if (call === "reset") settles(queryClient.resetQueries(filters));
      else queryClient.removeQueries(filters);
    }
    if (call === "fetch" || call === "renew") settles(queryClient.fetchQuery<string[]>({ ...options, persister }).catch(() => {}));
    if (call === "fetchCurrent") {
      const current = cache.fetchCurrent<string[], Error, string[], string[]>(queryClient, options);
      // A cancelled first fetch resolves with undefined in the oldest query-core this supports.
      settles(current.then((data: string[] | undefined) => data?.[0] === "stored" && broken.push("fetchCurrent returned the stored result"), () => {}));
    }
    if (call === "set") queryClient.setQueryData(listKey, ["written"]);
    if (call === "cancel") settles(queryClient.cancelQueries(filters));
    if (call === "invalidate") settles(queryClient.invalidateQueries(filters));
    if (call === "observe") onCleanup(new QueryObserver<string[]>(queryClient, { ...options, persister }).subscribe(() => {}));
  };

  run(pick(["fetch", "fetch", "observe", "fetchCurrent"]));
  for (let more = 1 + int(4); more > 0; more--) {
    for (let turns = pick([0, 0, 1, 2, 3, 4, 6]); turns > 0; turns--) await new Promise((resolve) => setImmediate(resolve));
    if (int(4) === 0) await wait(1);
    for (let ticks = int(24); ticks > 0; ticks--) await undefined;
    run(pick(CALLS));
  }
  await wait(20);

  await waitFor(() => check(open === 0, "a call never settled"), HANG_MS);
  await waitFor(() => {
    const state = queryClient.getQueryState<string[]>(listKey);
    // A cancel puts back the state from before the refetch, with its update time.
    if (state?.data?.[0] !== "stored" || steps.includes("cancel")) return;
    check(steps.includes("failed"), "no answer replaced the stored result");
    check(Date.now() - state.dataUpdatedAt > DAY_MS / 2, "a stored result is marked as new");
  }, HANG_MS);
  check(requests <= maySend, `${requests} requests, where the calls need ${maySend} at most`);
  check(broken.length === 0, broken.join(", "));
  queryClient.clear();
}

describe("random schedules around a stored result", () => {
  for (const [name, scheduler] of [
    ["default", defaultScheduler],
    ["synchronous", (callback: () => void) => callback()],
    ["microtask", queueMicrotask],
  ] as const) {
    test(`keep the rules with the ${name} notifyManager scheduler`, async () => {
      notifyManager.setScheduler(scheduler);
      onCleanup(() => notifyManager.setScheduler(defaultScheduler));
      for (let seed = 0; seed < RUNS; seed += 50) await Promise.all(Array.from({ length: 50 }, (_, i) => schedule(seed + i)));
    });
  }
});
