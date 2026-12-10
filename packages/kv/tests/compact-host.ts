import type { EngineHost } from "../src/host/engine-host.js";

/**
 * Reconcile as a tab's repair does, then compact until the levels are in
 * shape. Folds no WAL. Removes no run file here: that needs the compaction
 * lock, and the compaction pass does it under it.
 */
export async function compactHost(host: EngineHost, name: string): Promise<void> {
  await host.repair(name);
  await host["db"](name).compact();
}
