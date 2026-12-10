import { afterEach, describe, expect, it, vi } from "vitest";
import { ClosedError, StorageUnavailableError } from "../src/index.js";
import { createPortIngestClient } from "../src/testing.js";
import { dedicatedHost } from "../src/host/port-client.js";

/** A dedicated Worker stand-in: it records what the client posts, answers on demand and fails as a worker whose script did not load. */
function fakeWorker() {
  const target = new EventTarget();
  const posted: { id?: number; method: string; args: unknown[] }[] = [];
  return {
    posted,
    terminated: false,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    postMessage(msg: { id?: number; method: string; args: unknown[] }) {
      posted.push(msg);
    },
    terminate() {
      this.terminated = true;
    },
    answer(id: number, value: unknown) {
      target.dispatchEvent(new MessageEvent("message", { data: { id, value } }));
    },
    fail() {
      target.dispatchEvent(new Event("error"));
    },
  };
}

const page = new EventTarget();
const transition = (type: "pagehide" | "pageshow", persisted: boolean) =>
  page.dispatchEvent(Object.assign(new Event(type), { persisted }));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a dedicated Worker host and the back/forward cache", () => {
  function stubPage(): void {
    vi.stubGlobal("window", {});
    vi.stubGlobal("addEventListener", page.addEventListener.bind(page));
    vi.stubGlobal("removeEventListener", page.removeEventListener.bind(page));
  }

  it("terminates the worker when the page enters the cache, and starts another with the watches and unanswered calls on return", async () => {
    stubPage();
    const workers: ReturnType<typeof fakeWorker>[] = [];
    const client = createPortIngestClient(() => {
      const w = fakeWorker();
      workers.push(w);
      return w;
    });
    client.watch("a", { maxWalBytes: 1 } as never);
    client.watch("b", { maxWalBytes: 2 } as never);
    client.unwatch("b");
    const flushed = client.ingest("a");
    transition("pagehide", false);
    expect(workers[0]!.terminated).toBe(false);
    transition("pagehide", true);
    expect(workers[0]!.terminated).toBe(true);
    transition("pageshow", true);
    expect(workers).toHaveLength(2);
    const ingest = workers[0]!.posted.find((m) => m.method === "ingest")!;
    expect(workers[1]!.posted).toEqual([
      { method: "watch", args: ["a", { maxWalBytes: 1 }] },
      ingest,
    ]);
    workers[1]!.answer(ingest.id!, { generation: 3 });
    await expect(flushed).resolves.toEqual({ generation: 3 });
    client.close();
    expect(workers[1]!.terminated).toBe(true);
    transition("pagehide", true);
    transition("pageshow", true);
    expect(workers).toHaveLength(2);
  });

  it("starts no second worker for a client made after the pagehide it would have handled", () => {
    stubPage();
    const workers: ReturnType<typeof fakeWorker>[] = [];
    const client = createPortIngestClient(() => {
      const w = fakeWorker();
      workers.push(w);
      return w;
    });
    transition("pageshow", true);
    expect(workers).toHaveLength(1);
    client.close();
  });

  it("leaves a SharedWorker port alone", () => {
    stubPage();
    const port = fakeWorker();
    createPortIngestClient(port);
    transition("pagehide", true);
    transition("pageshow", true);
    expect(port.terminated).toBe(false);
  });
});

describe("a host worker that fails", () => {
  it("rejects the SharedWorker's unanswered and later calls with StorageUnavailableError, and ClosedError after close", async () => {
    const worker = fakeWorker();
    const client = createPortIngestClient({ port: fakeWorker(), addEventListener: worker.addEventListener });
    const flushed = client.ingest("a");
    worker.fail();
    await expect(flushed).rejects.toBeInstanceOf(StorageUnavailableError);
    await expect(client.repair("a")).rejects.toBeInstanceOf(StorageUnavailableError);
    client.close();
    worker.fail();
    await expect(client.makeRoom("a")).rejects.toBeInstanceOf(ClosedError);
  });

  it("rejects a dedicated Worker's unanswered calls with StorageUnavailableError", async () => {
    const worker = fakeWorker();
    const client = createPortIngestClient(() => worker);
    const repaired = client.repair("a");
    worker.fail();
    await expect(repaired).rejects.toBeInstanceOf(StorageUnavailableError);
    client.close();
  });
});

describe("where a handle's host runs", () => {
  it("runs in a dedicated Worker where the page has no SharedWorker or OPFS no createWritable()", () => {
    class Writable {
      createWritable() {}
    }
    vi.stubGlobal("SharedWorker", class {});
    vi.stubGlobal("FileSystemFileHandle", Writable);
    expect(dedicatedHost()).toBe(false);
    vi.stubGlobal("FileSystemFileHandle", class {});
    expect(dedicatedHost()).toBe(true);
    vi.stubGlobal("SharedWorker", undefined);
    vi.stubGlobal("FileSystemFileHandle", Writable);
    expect(dedicatedHost()).toBe(true);
  });
});
