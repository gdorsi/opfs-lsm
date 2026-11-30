import { ClosedError, errorOfCode } from "../errors.js";
import { HOST_CALLS, type ClientToHost, type HostCall, type HostToClient, type IngestClient } from "./protocol.js";

/** What the client talks over: a SharedWorker's port, or a dedicated Worker, which it terminates at `close`. */
type Port = Pick<MessagePort, "addEventListener" | "removeEventListener" | "postMessage"> & {
  start?(): void;
  terminate?(): void;
};

/**
 * Where the page has no SharedWorker, or OPFS has no `createWritable()`, each
 * handle starts its host in a dedicated Worker, where the spec gives the sync
 * access handle that stages the host's files.
 */
export const dedicatedHost = (): boolean =>
  typeof SharedWorker === "undefined" || !("createWritable" in FileSystemFileHandle.prototype);

/**
 * Tab-side client over a port: each call of `HOST_CALLS` posts its method name and arguments.
 *
 * Given a function, the client starts a dedicated Worker with it. A page in
 * the back/forward cache keeps that worker and the locks it holds, so the
 * client terminates it on `pagehide` and starts another on `pageshow`, which
 * gets the watches in force and the calls not answered yet. A `destroy` not
 * answered yet rejects instead: it may have run, and running it again would
 * drop what other tabs wrote since.
 */
export function createPortIngestClient(open: Port | (() => Port)): IngestClient {
  let nextId = 1;
  let closed = false;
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
  const start = () => {
    port = typeof open === "function" ? open() : open;
    port.addEventListener("message", listener);
    port.start?.();
    for (const msg of watches.values()) port.postMessage(msg);
    // Only a restart finds calls pending.
    for (const [id, p] of pending) {
      if (p.msg.method !== "destroy") port.postMessage(p.msg);
      else {
        pending.delete(id);
        p.reject(new Error("the page entered the back/forward cache before dangerousDestroy answered; it may have run"));
      }
    }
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
      closed = true;
      for (const type of pageEvents) removeEventListener(type, lifecycle);
      port.removeEventListener("message", listener);
      port.terminate?.();
      for (const [, p] of pending) p.reject(new ClosedError("database is closed"));
      pending.clear();
    },
  };
  for (const method of Object.keys(HOST_CALLS) as HostCall[]) {
    client[method] = HOST_CALLS[method]
      ? (...args: unknown[]) =>
          new Promise((resolve, reject) => {
            // No listener is left to settle it.
            if (closed) return reject(new ClosedError("database is closed"));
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
