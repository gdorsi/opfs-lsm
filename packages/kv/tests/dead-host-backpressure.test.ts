/**
 * design.md, "Backpressure": "A host that cannot help does not stop writes."
 * A SharedWorker whose script did not load (a 404 after a deploy, a CSP) is
 * such a host, and fires `error`. So is one the browser killed after it
 * loaded, which fires nothing. `openHarnessDb` with no backing runs the path
 * of `openDb` here, on an OPFS held in memory and a SharedWorker whose port
 * nothing reads. A known gap: past a worker that fires nothing, the write at
 * the limit waits for a flush that never ends.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openHarnessDb } from "../src/testing.js";
import { BrowserFile } from "./fake-opfs.js";

let n = 0;
let NAME = "";
const enc = new TextEncoder();
const MiB = 1024 * 1024;

/** An OPFS folder held in memory: what a tab's open needs of one. */
class FakeDir {
  readonly children = new Map<string, FakeDir | Uint8Array<ArrayBuffer>>();
  async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
    let child = this.children.get(name);
    if (!child && opts?.create) this.children.set(name, (child = new FakeDir()));
    if (!(child instanceof FakeDir)) throw new DOMException(name, "NotFoundError");
    return child;
  }
  async getFileHandle(name: string) {
    const bytes = this.children.get(name);
    if (!(bytes instanceof Uint8Array)) throw new DOMException(name, "NotFoundError");
    return { getFile: async () => new BrowserFile([bytes], name) };
  }
  async *entries(): AsyncIterableIterator<[string, unknown]> {
    yield* this.children.entries();
  }
}

const ports: MessagePort[] = [];
/** The stand-in fires `error`, as a SharedWorker whose script did not load. */
let failsToLoad = false;

function deleteWal(): Promise<void> {
  return new Promise((resolve) => {
    const req = indexedDB.deleteDatabase(`opfs-lsm-wal/${NAME}`);
    req.onsuccess = req.onerror = req.onblocked = () => resolve();
  });
}

beforeEach(async () => {
  NAME = `dead-host-backpressure-${++n}`;
  await deleteWal();
  const root = new FakeDir();
  vi.stubGlobal(
    "SharedWorker",
    class extends EventTarget {
      readonly port: MessagePort;
      constructor() {
        super();
        const { port1, port2 } = new MessageChannel();
        ports.push(port1, port2);
        this.port = port2;
        if (failsToLoad) setTimeout(() => this.dispatchEvent(new Event("error")));
      }
    },
  );
  vi.stubGlobal(
    "Worker",
    class {
      postMessage() {}
    },
  );
  Object.defineProperty(navigator, "storage", { value: { getDirectory: async () => root }, configurable: true });
});

afterEach(async () => {
  failsToLoad = false;
  for (const port of ports.splice(0)) port.close();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "storage");
  await deleteWal();
});

const within = <T>(ms: number, work: Promise<T>): Promise<T | "pending"> =>
  Promise.race([work, new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), ms))]);

/** Puts 2.5 times `memtableBytes`: how many resolved within 500 ms, or -1 when the open did not. */
async function writePastLimit(): Promise<number> {
  const db = await within(1000, openHarnessDb({ name: NAME, memtableBytes: MiB }));
  if (db === "pending") return -1;
  // 40 puts of 64 KiB are 2.5 times the limit.
  const value = new Uint8Array(64 * 1024);
  let landed = 0;
  const writes = (async () => {
    for (let i = 0; i < 40; i++) {
      await db.put(enc.encode(`k${i}`), value);
      landed += 1;
    }
  })();
  await within(500, writes);
  await db.close();
  return landed;
}

describe("a tab whose SharedWorker never answers", () => {
  it("keeps writing past memtableBytes when the worker fired error", async () => {
    failsToLoad = true;
    expect(await writePastLimit(), "puts that resolved within 500 ms").toBe(40);
  });

  it.fails("keeps writing past memtableBytes when the worker fired nothing", async () => {
    const landed = await writePastLimit();
    // Returning passes the test, which `it.fails` reports: only the stalled puts may fail it.
    if (landed < 0) return;
    expect(landed, "puts that resolved within 500 ms").toBe(40);
  });
});
