import { destroyDb, type Db } from "@opfs-lsm/kv";
import { ensureEngine } from "@opfs-lsm/kv/testing";
import type { Linearlite } from "../model/index.ts";
import type { Transport } from "../model/transport.ts";
import { connect, failed } from "./protocol.ts";
import { workerTransport } from "./transport.ts";

/** What the app takes from the demo: the transport that replaces its HTTP one, and a call once its database is open. */
export type Demo = {
  readonly transport: Transport;
  opened(model: Linearlite, db: Db): void;
};

/**
 * The databases the home page's earlier demos stored their issues in, on the site's origin. `destroyDb` on a name with
 * nothing stored creates nothing, so it runs on every load.
 */
const RETIRED = [
  "opfs-lsm-home",
  "linearlite-docstore",
  ...Array.from({ length: 12 }, (_, i) => `linearlite-docstore-v${i + 1}`),
];

/**
 * The app as the home page frames it: its server is the in-memory one, in a dedicated WebWorker, seeded with `?count=`
 * issues. The page's `?theme=dark` keeps the dark look on a light system. Resolves once kv's wasm module is loaded, so
 * the app's own timings leave that load out.
 */
export async function startDemo(params: URLSearchParams, user: string): Promise<Demo> {
  if (params.get("theme") === "dark") document.documentElement.dataset.theme = "dark";
  const count = Number(params.get("count")) || 100_000;
  // The server starts first: it generates its rows while kv loads and the database opens.
  const transport = workerTransport(count, user);
  await ensureEngine();
  const at = performance.now();
  return {
    transport,
    opened(model, db) {
      void connect(model, db, at, count).catch(failed);
      void dropRetired();
    },
  };
}

async function dropRetired(): Promise<void> {
  for (const name of RETIRED) await destroyDb(name).catch(() => undefined);
}
