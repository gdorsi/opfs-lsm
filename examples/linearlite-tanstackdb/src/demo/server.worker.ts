import { memoryServer, memoryTransport } from "../server/memory.ts";
import type { Transport } from "../model/transport.ts";
import type { FromServer, ToServer } from "./transport.ts";

const post = (message: FromServer) => (self as unknown as Worker).postMessage(message);
let transport: Transport | undefined;

/** The example's in-memory server, in a dedicated WebWorker: the home page has no server to sync from. */
self.onmessage = async ({ data }: MessageEvent<ToServer>) => {
  if (data.type === "open") {
    transport = memoryTransport(memoryServer({ issues: data.issues, epoch: `demo-${data.issues}` }), data.user);
    transport.watch((head) => post({ type: "head", head }));
    return;
  }
  const { id, method, args } = data;
  try {
    post({ type: "reply", id, value: await (transport![method] as (...a: unknown[]) => Promise<unknown>)(...args) });
  } catch (e) {
    post({ type: "reply", id, error: { status: (e as { status?: number }).status, message: e instanceof Error ? e.message : String(e) } });
  }
};
