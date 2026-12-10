// A tab that keeps writing results while another tab signs out. `?nobc` hides BroadcastChannel from this tab,
// so it never hears of the sign-out and only the epoch can stop its writes.
import { createQueryPersister, queryStore } from "@opfs-lsm/tanstack-query";
import { z } from "zod";

const params = new URLSearchParams(location.search);
if (params.has("nobc")) Reflect.deleteProperty(window, "BroadcastChannel");
const name = params.get("db") ?? "signout";
const scope = { version: "build-1", owner: ["user-1"] };
const cache = createQueryPersister({ store: queryStore({ name }) });
cache.scope(scope);

const result = z.object({ i: z.number(), payload: z.string() });
const payload = "x".repeat(20_000);
let writing = false;
let attempts = 0;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Four loops over 20 results: always a write queued or running.
async function loop(first: number) {
  for (let i = first; writing; i += 4) {
    attempts++;
    await cache.set(["result", i % 20], { i, payload });
    await sleep(0);
  }
}

/** The results in the database, read behind the persister's back. */
async function stored(): Promise<number> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const opening = indexedDB.open(name);
    opening.onsuccess = () => resolve(opening.result);
    opening.onerror = () => reject(opening.error);
  });
  const tx = db.transaction(["r", "t"]);
  const count = (store: string) =>
    new Promise<number>((resolve) => {
      const counting = tx.objectStore(store).count();
      counting.onsuccess = () => resolve(counting.result);
    });
  const counts = await Promise.all([count("r"), count("t")]);
  db.close();
  return counts[0]! + counts[1]!;
}

Object.assign(window, {
  // A read opens the database, so a raw open below never creates it without its stores.
  ready: cache.get(["result", 0], result).then(() => true),
  stored,
  attempts: () => attempts,
  start() {
    writing = true;
    for (let first = 0; first < 4; first++) void loop(first);
  },
  clear: () => cache.clear(),
  signIn: () => cache.scope(scope),
  set: (key: number) => cache.set(["result", key], { key }),
});
