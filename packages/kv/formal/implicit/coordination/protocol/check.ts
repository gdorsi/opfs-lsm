/**
 * The tab-to-host port protocol (src/host/protocol.ts), run for real: a
 * `createPortIngestClient` on one end of a MessageChannel and
 * `attachEngineHostPort` on the other, over a host whose every method is
 * scripted.
 *
 * Run: pnpm --filter @opfs-lsm/kv exec tsx formal/implicit/coordination/protocol/check.ts
 *
 * Properties:
 * - OneReply: the host posts exactly one answer per id, and none for a
 *   fire-and-forget call (`watch`, `unwatch`); ids are unique per client;
 * - Settle: an answered call settles once: with the host's value, or with
 *   an error of the class the host's error has (`codeOfError`), also when the
 *   method throws synchronously or returns a value the port cannot clone;
 * - Closed: `close()` rejects every call still waiting with `ClosedError`,
 *   a call after it rejects at once, and an answer after it settles nothing;
 * - Fifo: the host invokes one client's calls in the order the client posted
 *   them, whether the host was built before, between or after their
 *   deliveries. `watch` then `unwatch` from a handle that closes at once
 *   relies on it: in the other order the host's watcher count never reaches
 *   zero, and the host keeps the closed tab's limits until it dies.
 *
 * Bounds: three calls of {ingest, watch, unwatch} with or without a turn
 * after each and the host built at each point (Fifo); two answered calls,
 * each of six behaviors, with `close` at each point (OneReply, Settle,
 * Closed).
 */
import { MessageChannel as NodeMessageChannel } from "node:worker_threads";
import { ClosedError, CommitError, CorruptDatabaseError } from "../../../../src/errors.js";
import { attachEngineHostPort, type EngineHost } from "../../../../src/host/engine-host.js";
import { createPortIngestClient } from "../../../../src/host/port-client.js";
import type { IngestClient, WatchPolicy } from "../../../../src/host/protocol.js";

const turn = () => new Promise((r) => setImmediate(r));
const settleAll = async () => {
  for (let i = 0; i < 6; i++) await turn();
};

type Behavior = "ok" | "coded" | "plain" | "throw" | "uncloneable" | "gate";
const BEHAVIORS: readonly Behavior[] = ["ok", "coded", "plain", "throw", "uncloneable", "gate"];

type Wire = { readonly replies: Map<number, number>; readonly invoked: string[]; readonly asked: number[] };

/** A host whose `ingest(name)` does what `script(name)` says, and that logs every call. */
function scriptedHost(wire: Wire, script: (name: string) => Behavior, gates: Map<string, () => void>): EngineHost {
  const log = (method: string) => (name: string) => void wire.invoked.push(`${method} ${name}`);
  return {
    ingest(name: string) {
      wire.invoked.push(`ingest ${name}`);
      switch (script(name)) {
        case "ok":
          return Promise.resolve({ generation: 7 });
        case "coded":
          return Promise.reject(new CorruptDatabaseError(`corrupt ${name}`));
        case "plain":
          return Promise.reject(new TypeError(`plain ${name}`));
        case "throw":
          throw new CommitError(`sync ${name}`);
        case "uncloneable":
          return Promise.resolve({ generation: () => 7 });
        case "gate":
          return new Promise((resolve) => gates.set(name, () => resolve({ generation: 9 })));
      }
    },
    watch: log("watch"),
    unwatch: log("unwatch"),
    makeRoom: async () => undefined,
    repair: async () => undefined,
    stats: async () => undefined,
  } as unknown as EngineHost;
}

/** A broken host end the check must catch: it answers every call twice. */
let answerTwice = false;

/** Both ends; `served` is resolved by the caller, or is the host itself. */
function connect(wire: Wire, served: EngineHost | Promise<EngineHost>): IngestClient {
  const { port1, port2 } = new MessageChannel();
  const post = port1.postMessage.bind(port1);
  port1.postMessage = (msg: { id?: number }) => {
    post(msg);
    if (answerTwice && msg && typeof msg.id === "number") {
      post(msg);
      wire.replies.set(msg.id, (wire.replies.get(msg.id) ?? 0) + 1);
    }
    if (msg && typeof msg.id === "number") wire.replies.set(msg.id, (wire.replies.get(msg.id) ?? 0) + 1);
  };
  attachEngineHostPort(port1 as unknown as MessagePort, served);
  const ask = port2.postMessage.bind(port2);
  port2.postMessage = (msg: { id?: number }) => {
    if (typeof msg.id === "number") wire.asked.push(msg.id);
    ask(msg);
  };
  const client = createPortIngestClient(port2 as unknown as MessagePort);
  const close = client.close.bind(client);
  client.close = () => {
    close();
    port1.close();
    port2.close();
  };
  return client;
}

type Method = "ingest" | "watch" | "unwatch";
const POLICY: WatchPolicy = { maxWalBytes: 0, compactionMemoryBytes: 0, reserveBytes: 0 };

async function fifo(calls: readonly Method[], turns: readonly boolean[], servedAt: number): Promise<string | undefined> {
  const wire: Wire = { replies: new Map(), invoked: [], asked: [] };
  let build!: (h: EngineHost) => void;
  const host = scriptedHost(wire, () => "ok", new Map());
  const client = connect(wire, servedAt === 0 ? host : new Promise<EngineHost>((r) => (build = r)));
  const posted: string[] = [];
  for (const [i, method] of calls.entries()) {
    if (servedAt === i && i > 0) build(host);
    const name = `c${i}`;
    posted.push(`${method} ${name}`);
    if (method === "ingest") void client.ingest(name);
    else if (method === "watch") client.watch(name, POLICY);
    else client.unwatch(name);
    if (turns[i]) await turn();
  }
  if (servedAt === calls.length) build(host);
  await settleAll();
  client.close();
  invoked += wire.invoked.length;
  if (wire.invoked.join() !== posted.join()) return `Fifo: posted [${posted.join(", ")}], the host ran [${wire.invoked.join(", ")}]`;
  return undefined;
}

type Outcome = { kind: "ok"; value: unknown } | { kind: "err"; error: unknown } | undefined;

async function answered(behaviors: readonly Behavior[], closeAt: number | undefined, release: boolean): Promise<string | undefined> {
  const wire: Wire = { replies: new Map(), invoked: [], asked: [] };
  const gates = new Map<string, () => void>();
  const client = connect(wire, Promise.resolve(scriptedHost(wire, (name) => behaviors[Number(name.slice(1))]!, gates)));
  const outcomes: Outcome[] = [];
  const settled: number[] = [];
  const closedBefore: boolean[] = [];
  let closed = false;
  const doClose = () => {
    closed = true;
    client.close();
  };
  for (const [i] of behaviors.entries()) {
    totalCalls++;
    if (closeAt === i) doClose();
    closedBefore.push(closed);
    settled.push(0);
    outcomes.push(undefined);
    client.ingest(`c${i}`).then(
      (value) => {
        settled[i]!++;
        outcomes[i] = { kind: "ok", value };
      },
      (error: unknown) => {
        settled[i]!++;
        outcomes[i] = { kind: "err", error };
      },
    );
    await turn();
  }
  await settleAll();
  if (release) for (const open of gates.values()) open();
  await settleAll();
  if (closeAt === behaviors.length) doClose();
  await settleAll();
  if (release) for (const open of gates.values()) open();
  await settleAll();

  client.close();
  for (const [id, n] of wire.replies) if (n !== 1) return `OneReply: id ${id} got ${n} answers`;
  if (new Set(wire.asked).size !== wire.asked.length) return `OneReply: the client reused an id in [${wire.asked.join(", ")}]`;
  for (const [i, behavior] of behaviors.entries()) {
    const out = outcomes[i];
    const label = `call ${i} (${behavior}, close at ${closeAt ?? "never"}, gates released: ${release})`;
    if (settled[i]! > 1) return `Settle: ${label} settled ${settled[i]} times`;
    if (closedBefore[i]) {
      if (out?.kind !== "err" || !(out.error instanceof ClosedError)) return `Closed: ${label}, issued after close, did not reject with ClosedError`;
      continue;
    }
    if (!out) {
      if (behavior === "gate" && !release && closeAt === undefined) continue;
      return `Settle: ${label} never settled`;
    }
    if (out.kind === "err" && out.error instanceof ClosedError && closeAt !== undefined) continue;
    const want = expected(behavior);
    if (want === "pending") return `Settle: ${label} settled though the host never answered`;
    if (!want(out)) return `Settle: ${label} settled as ${out.kind === "ok" ? JSON.stringify(out.value) : String(out.error)}`;
  }
  return undefined;
}

/** What a call whose host method behaves so settles as, when no close cuts it off. */
function expected(behavior: Behavior): ((out: NonNullable<Outcome>) => boolean) | "pending" {
  const generation = (out: NonNullable<Outcome>, g: number) => out.kind === "ok" && (out.value as { generation?: unknown }).generation === g;
  const rejects = (cls: new (...a: never[]) => Error, exact = false) => (out: NonNullable<Outcome>) =>
    out.kind === "err" && out.error instanceof cls && (!exact || (out.error as Error).constructor === cls);
  switch (behavior) {
    case "ok":
      return (out) => generation(out, 7);
    case "gate":
      return (out) => generation(out, 9);
    case "coded":
      return rejects(CorruptDatabaseError);
    case "throw":
      return rejects(CommitError);
    case "plain":
    case "uncloneable":
      return rejects(Error, true);
  }
}

let runs = 0;
let totalCalls = 0;
let invoked = 0;
const methods: readonly Method[] = ["ingest", "watch", "unwatch"];
for (const a of methods)
  for (const b of methods)
    for (const c of methods)
      for (let mask = 0; mask < 8; mask++)
        for (let servedAt = 0; servedAt <= 3; servedAt++) {
          const turns = [0, 1, 2].map((bit) => (mask & (1 << bit)) !== 0);
          const found = await fifo([a, b, c], turns, servedAt);
          runs++;
          if (found) {
            console.error(`${found}\n  turns after each call: ${turns.join(", ")}, host built at ${servedAt}`);
            process.exit(1);
          }
        }
console.log(`Fifo holds over ${runs} runs (${invoked} host calls)`);

runs = 0;
for (const a of BEHAVIORS)
  for (const b of BEHAVIORS)
    for (const closeAt of [undefined, 0, 1, 2])
      for (const release of [true, false]) {
        const found = await answered([a, b], closeAt, release);
        runs++;
        if (found) {
          console.error(`${found}\n  behaviors ${a}, ${b}; close at ${closeAt ?? "never"}; gates released: ${release}`);
          process.exit(1);
        }
      }
console.log(`OneReply, Settle, Closed hold over ${runs} runs (${totalCalls} calls)`);
answerTwice = true;
if (!(await answered(["ok", "ok"], undefined, true))?.startsWith("OneReply")) {
  console.error("model too weak: a host end that answers twice passed");
  process.exit(1);
}
answerTwice = false;

const wire: Wire = { replies: new Map(), invoked: [], asked: [] };
const { port1, port2 } = new NodeMessageChannel();
attachEngineHostPort(port1 as unknown as MessagePort, scriptedHost(wire, () => "ok", new Map()));
const replies: unknown[] = [];
port2.on("message", (m) => replies.push(m));
port2.postMessage(null);
port2.postMessage({ method: "ingest", args: ["fire"] });
port2.postMessage({ id: 1, method: "compactNow", args: ["x"] });
port2.postMessage({ id: 2, method: "ingest", args: ["y"] });
await settleAll();
port1.close();
const shapes = replies.map((r) => ("message" in (r as object) ? `error ${(r as { id: number }).id}` : `value ${(r as { id: number }).id}`));
if (shapes.join() !== "error 1,value 2") {
  console.error(`OneReply: a non-call, an id-less ingest, an unknown method and an ingest got [${shapes.join(", ")}]`);
  process.exit(1);
}
console.log("OneReply: a message that is not a call and an id-less call get no answer, an unknown method gets one error");
process.exit(0);
