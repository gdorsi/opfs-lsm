/** The name `openDb` gives its read worker. */
const READ_WORKER = "opfs-lsm-reads";

/** Every read worker started since the last `endReadWorkers`, in order. */
export const readWorkers: InProcessReadWorker[] = [];

let loads = 0;
/** One module load at a time: each takes the globals set for it. */
let loading: Promise<void> = Promise.resolve();

type WorkerScope = {
  postMessage?: (message: unknown, transfer?: Transferable[]) => void;
  close?: () => void;
  onmessage?: ((ev: MessageEvent) => void) | null;
};

/**
 * The page's read worker, src/opfs/read-worker.ts run in this process. Each
 * one loads its own copy of the module and talks to it over a
 * MessageChannel, so messages cross as structured clones, in order, a task
 * later. The module sees the globals of this process: `navigator` and
 * `FileSystemSyncAccessHandle` as the test set them before the start.
 */
export class InProcessReadWorker {
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  // fallow-ignore-next-line unused-class-member -- the read fs sets it on the Worker it starts
  onmessageerror: ((ev: MessageEvent) => void) | null = null;
  /** False once it exited or was terminated. */
  running = true;
  /** Every message the page posted to it. */
  readonly received: unknown[] = [];
  private readonly page: MessagePort;
  private readonly inside: MessagePort;

  constructor(readonly options?: WorkerOptions) {
    const { port1, port2 } = new MessageChannel();
    this.page = port1;
    this.inside = port2;
    port1.onmessage = (ev) => this.onmessage?.(ev);
    readWorkers.push(this);
    const instance = ++loads;
    loading = loading.then(async () => {
      const scope = globalThis as WorkerScope;
      scope.postMessage = (message, transfer) => port2.postMessage(message, transfer ?? []);
      // Messages the worker posted before it exits still arrive, as in a browser.
      scope.close = () => {
        this.running = false;
        port2.close();
      };
      scope.onmessage = null;
      await import(/* @vite-ignore */ `../src/opfs/read-worker.ts?instance=${instance}`);
      const handler = scope.onmessage!;
      port2.onmessage = (ev) => handler(ev);
    });
  }

  // fallow-ignore-next-line unused-class-member -- the read fs calls it on the Worker it starts
  postMessage(message: unknown, transfer?: Transferable[]): void {
    if (!this.running) return;
    this.received.push(message);
    this.page.postMessage(message, transfer ?? []);
  }

  // fallow-ignore-next-line unused-class-member -- the read fs calls it on the Worker it starts
  terminate(): void {
    this.stop();
  }

  /** What the browser does when the worker's script throws: an `error` event at the Worker. */
  fail(): void {
    this.onerror?.(new Event("error"));
  }

  private stop(): void {
    this.running = false;
    this.page.close();
    this.inside.close();
  }
}

/** Fails the read workers a test left running, so the next test's page starts its own, and forgets them. */
export function endReadWorkers(): void {
  for (const worker of readWorkers.splice(0)) {
    if (worker.running) worker.fail();
    worker.terminate();
  }
}

/**
 * A `Worker` global that starts the read worker in process and hands any
 * other worker to `other`, which stands in for the host's.
 */
export function workerGlobal(other: (url: URL | string, options?: WorkerOptions) => object = () => ({})): typeof Worker {
  return function Worker(url: URL | string, options?: WorkerOptions) {
    return options?.name === READ_WORKER ? new InProcessReadWorker(options) : other(url, options);
  } as unknown as typeof Worker;
}
