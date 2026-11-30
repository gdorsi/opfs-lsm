import { describe, expect, it } from "vitest";
import { coalesced } from "../src/turns.js";

type Outcome = "done" | "more" | Error;

/** A coalesced pass the test ends by hand: `passes[i].end` ends the i-th pass started. */
function manual() {
  const passes: { readonly end: (outcome: Outcome) => void }[] = [];
  const call = coalesced(
    () =>
      new Promise<"done" | "more">((resolve, reject) => {
        passes.push({ end: (outcome) => (outcome instanceof Error ? reject(outcome) : resolve(outcome)) });
      }),
  );
  return { call, passes };
}

/** How a call has settled so far. */
function watch(promise: Promise<void>): { state: "pending" | "resolved" | "rejected" } {
  const seen = { state: "pending" as "pending" | "resolved" | "rejected" };
  promise.then(
    () => (seen.state = "resolved"),
    () => (seen.state = "rejected"),
  );
  return seen;
}

const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("coalesced", () => {
  it("settles a call with the first pass that starts after it, not with one a later call asked for", async () => {
    const { call, passes } = manual();
    const a = watch(call());
    const b = watch(call());
    passes[0]!.end("done");
    await turn();
    expect([a.state, b.state, passes.length]).toEqual(["resolved", "pending", 2]);

    const c = watch(call());
    passes[1]!.end("done");
    await turn();
    expect([b.state, c.state, passes.length]).toEqual(["resolved", "pending", 3]);
    passes[2]!.end("done");
    await turn();
    expect(c.state).toBe("resolved");
  });

  it("runs one more pass for every call made during a pass", async () => {
    const { call, passes } = manual();
    void call();
    const during = [call(), call(), call()].map(watch);
    passes[0]!.end("done");
    await turn();
    passes[1]!.end("done");
    await turn();
    expect(during.map((seen) => seen.state)).toEqual(["resolved", "resolved", "resolved"]);
    expect(passes.length).toBe(2);
  });

  it("follows a pass that ends more to the first that ends done, and runs the next with no call waiting", async () => {
    const { call, passes } = manual();
    const a = watch(call());
    passes[0]!.end("more");
    await turn();
    expect([a.state, passes.length]).toEqual(["pending", 2]);

    const b = watch(call());
    passes[1]!.end("more");
    await turn();
    expect([a.state, b.state, passes.length]).toEqual(["pending", "pending", 3]);
    passes[2]!.end("done");
    await turn();
    expect([a.state, b.state, passes.length]).toEqual(["resolved", "resolved", 3]);
  });

  it("rejects only the calls of a pass that throws, and still runs the one queued after it", async () => {
    const { call, passes } = manual();
    const a = watch(call());
    const b = watch(call());
    passes[0]!.end(new Error("pass failed"));
    await turn();
    expect([a.state, b.state, passes.length]).toEqual(["rejected", "pending", 2]);
    passes[1]!.end("done");
    await turn();
    expect(b.state).toBe("resolved");
  });
  it("runs one pass at a time when a pass calls its runner before its first await", async () => {
    let inFlight = 0;
    let most = 0;
    let first = true;
    const call: () => Promise<void> = coalesced(async () => {
      inFlight++;
      most = Math.max(most, inFlight);
      if (first) {
        first = false;
        void call();
      }
      await turn();
      inFlight--;
      return "done";
    });
    await call();
    await turn();
    await turn();
    expect(most).toBe(1);
  });
});
