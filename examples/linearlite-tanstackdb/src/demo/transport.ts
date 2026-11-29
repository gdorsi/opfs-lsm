import { TransportError, type Transport } from "../model/transport.ts";

type Method = "pull" | "push" | "detail" | "row";
export type ToServer = { readonly type: "open"; readonly issues: number; readonly user: string } | { readonly type: "call"; readonly id: number; readonly method: Method; readonly args: unknown[] };
export type FromServer =
  | { readonly type: "head"; readonly head: number }
  | { readonly type: "reply"; readonly id: number; readonly value?: unknown; readonly error?: { readonly status?: number; readonly message: string } };

/** A server seeded with `issues` issues, in a dedicated WebWorker of this page. */
export function workerTransport(issues: number, user: string): Transport {
  const worker = new Worker(new URL("./server.worker.ts", import.meta.url), { type: "module" });
  const calls = new Map<number, { resolve(value: unknown): void; reject(err: Error): void }>();
  const heads = new Set<(head: number) => void>();
  let next = 0;
  worker.onmessage = ({ data }: MessageEvent<FromServer>) => {
    if (data.type === "head") return heads.forEach((hint) => hint(data.head));
    const call = calls.get(data.id)!;
    calls.delete(data.id);
    if (!data.error) call.resolve(data.value);
    else call.reject(data.error.status === undefined ? new Error(data.error.message) : new TransportError(data.error.status, data.error.message));
  };
  const send = (message: ToServer) => worker.postMessage(message);
  send({ type: "open", issues, user });
  const call = <T>(method: Method, ...args: unknown[]) =>
    new Promise<T>((resolve, reject) => {
      const id = next++;
      calls.set(id, { resolve: resolve as (value: unknown) => void, reject });
      send({ type: "call", id, method, args });
    });
  return {
    user,
    pull: (stream, after, limit) => call("pull", stream, after, limit),
    push: (ops) => call("push", ops),
    detail: (ids) => call("detail", ids),
    row: (stream, id) => call("row", stream, id),
    watch(hint) {
      heads.add(hint);
      return () => void heads.delete(hint);
    },
    online: () => () => {},
  };
}
