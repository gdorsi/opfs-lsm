/** The Web Locks manager, or undefined where the platform has none. */
export function webLocks(): LockManager | undefined {
  return (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
}

/** Run `fn` holding Web Lock `name`, or unprotected where the platform has none. */
export function withLock<T>(name: string, fn: () => Promise<T>, mode: LockMode = "exclusive"): Promise<T> {
  const locks = webLocks();
  if (!locks) return fn();
  // The DOM lib types the callback's promise as the result, unwrapped at runtime.
  return locks.request(name, { mode }, fn) as unknown as Promise<T>;
}

/** The BroadcastChannel where tabs share appends and new generations. */
export function layersChannel(name: string): string {
  return `opfs-lsm-layers/${name}`;
}

/**
 * Held shared by `openDb` from before it touches either store until it
 * resolves, and exclusively by `destroyDb` for its whole run. No handle
 * holds it while open: `destroyDb` waits on the handles' IndexedDB
 * connections instead. Lock order everywhere: open, compaction, ingest.
 */
export function openLock(name: string): string {
  return `opfs-lsm-open/${name}`;
}

export function reclaimLock(name: string): string {
  return `opfs-lsm-reclaim/${name}`;
}

/**
 * Run `fn` holding the reclaim lock shared. While any tab holds it, the
 * host removes no run file and no manifest, so a generation recorded
 * during `fn` keeps its files until `fn` returns. Waits only for a
 * reclaim already running. Without Web Locks it runs `fn` unprotected.
 */
export function holdingFiles<T>(name: string, fn: () => Promise<T>): Promise<T> {
  return withLock(reclaimLock(name), fn, "shared");
}

/**
 * Run `fn` holding the reclaim lock exclusively, or skip it and return false when a tab
 * holds it. Never waits, so no tab can stall the host.
 */
export async function unlessHeld(name: string, fn: () => Promise<void>): Promise<boolean> {
  const manager = webLocks();
  if (!manager) {
    await fn();
    return true;
  }
  return manager.request(reclaimLock(name), { mode: "exclusive", ifAvailable: true }, async (lock) => {
    if (!lock) return false;
    await fn();
    return true;
  });
}

export function compactLock(name: string): string {
  return `opfs-lsm-compact/${name}`;
}

/**
 * A pin: held shared while a tab can read the state `state` of database
 * `name`, `<generation>.<ingestedThrough>`, so the host frees no large value
 * that state reaches (design.md, "Large values").
 */
function pinLock(name: string, state: string): string {
  return `opfs-lsm-pin/${name}/${state}`;
}

/**
 * Ask for the pin of `state`, and return what lets go of it, before or
 * after it is granted. The host counts a pin from the moment it is asked for
 * (`pinsOf`), so no caller waits for the grant. Without Web Locks it holds
 * nothing.
 */
export function holdPin(name: string, state: string): () => void {
  let unpin!: () => void;
  const released = new Promise<void>((resolve) => (unpin = resolve));
  // Refused only to a page that is not active, which reads nothing either.
  withLock(pinLock(name, state), () => released, "shared").catch(() => undefined);
  return unpin;
}

/**
 * What the tabs of `name` pin, held or asked for: a state each, and `open`
 * for a tab inside `openDb`, which holds the open lock from before its first
 * read until its first state is pinned. Undefined without Web Locks, where
 * nothing says what a tab reads.
 */
export async function pinsOf(name: string): Promise<string[] | undefined> {
  const locks = webLocks();
  if (!locks) return undefined;
  const { held = [], pending = [] } = await locks.query();
  const prefix = pinLock(name, "");
  return [...held, ...pending].flatMap(({ name: lock }) => (lock === openLock(name) ? ["open"] : lock?.startsWith(prefix) ? [lock.slice(prefix.length)] : []));
}

/** Held by the one handle that answers the host's offers when storage is full, while it has a handler. */
export function fullLock(name: string): string {
  return `opfs-lsm-full/${name}`;
}

export function ingestLock(name: string): string {
  return `opfs-lsm-ingest/${name}`;
}

/** Held shared while a reader has the run open; the host removes it only when it can take it exclusively. */
export function runLock(dbName: string, path: string): string {
  return `opfs-lsm:${dbName}:run:${path}`;
}
