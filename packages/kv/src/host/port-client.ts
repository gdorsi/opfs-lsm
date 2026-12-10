import { ClosedError, errorOfCode, StorageUnavailableError } from "../errors.js";
import { HOST_CALLS, type ClientToHost, type HostCall, type HostToClient, type IngestClient } from "./protocol.js";

/** What the client talks over: a port, or a dedicated Worker, which it terminates at `close`. */
type Port = Pick<MessagePort, "addEventListener" | "removeEventListener" | "postMessage"> & {
  start?(): void;
  terminate?(): void;
};
/** A port, or a SharedWorker, whose port the client talks over. */
type Host = Port | (Pick<SharedWorker, "addEventListener"> & { port: Port });

/**
 * Where the page has no SharedWorker, or OPFS has no `createWritable()`, each
 * handle starts its host in a dedicated Worker, where the spec gives the sync
 * access handle that stages the host's files.
 */
export const dedicatedHost = (): boolean =>
  typeof SharedWorker === "undefined" || !("createWritable" in FileSystemFileHandle.prototype);

/**
 * Tab-side client over a port: each call of `HOST_CALLS` posts its method name and arguments.
 * Once the worker fires `error`, as when its script does not load, every
 * unanswered and later call rejects with `StorageUnavailableError`.
 *
 * Given a function, the client starts a dedicated Worker with it. A page in
 * the back/forward cache keeps that worker and the locks it holds, so the
 * client terminates it on `pagehide` and starts another on `pageshow`, which
 * gets the watches in force and the calls not answered yet.
 */
export function createPortIngestClient(open: Host | (() => Host)): IngestClient {
  let nextId = 1;
  /** What every call rejects with once the client is closed or its worker failed. */
  let ended: Error | undefined;
  let port!: Port;
  let stopped = false;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; msg: ClientToHost }>();
  const watches = new Map<string, ClientToHost>();

  const listener = ((ev: MessageEvent<HostToClient>) => {
    const msg = ev.data;
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if ("message" in msg) p.reject(errorOfCode(msg.code, msg.message));
    else p.resolve(msg.value);
  }) as unknown as EventListener;
  const end = (err: Error) => {
    ended = err;
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };
  const fail = () => {
    if (!ended) end(new StorageUnavailableError("the host worker failed"));
  };
  const start = () => {
    const host = typeof open === "function" ? open() : open;
    port = "port" in host ? host.port : host;
    host.addEventListener("error", fail);
    port.addEventListener("message", listener);
    port.start?.();
    for (const msg of watches.values()) port.postMessage(msg);
    // Only a restart finds calls pending.
    for (const p of pending.values()) port.postMessage(p.msg);
  };
  const lifecycle = ((ev: PageTransitionEvent) => {
    if (!ev.persisted) return;
    if (ev.type === "pagehide") {
      port.removeEventListener("message", listener);
      port.terminate?.();
      stopped = true;
    } else if (stopped) {
      start();
      stopped = false;
    }
  }) as EventListener;
  const pageEvents = typeof open === "function" && typeof window !== "undefined" ? ["pagehide", "pageshow"] : [];
  for (const type of pageEvents) addEventListener(type, lifecycle);
  start();

  const client: Record<string, unknown> = {
    close() {
      for (const type of pageEvents) removeEventListener(type, lifecycle);
      port.removeEventListener("message", listener);
      port.terminate?.();
      end(new ClosedError("database is closed"));
    },
  };
  for (const method of Object.keys(HOST_CALLS) as HostCall[]) {
    client[method] = HOST_CALLS[method]
      ? (...args: unknown[]) =>
          new Promise((resolve, reject) => {
            // No answer will come.
            if (ended) return reject(ended);
            const id = nextId++;
            const msg = { id, method, args } as ClientToHost;
            pending.set(id, { resolve, reject, msg });
            port.postMessage(msg);
          })
      : (...args: unknown[]) => {
          const msg = { method, args } as ClientToHost;
          if (method === "watch") watches.set(args[0] as string, msg);
          if (method === "unwatch") watches.delete(args[0] as string);
          port.postMessage(msg);
        };
  }
  return client as IngestClient;
}
