/** Run `fn` holding Web Lock `name`. */
export function withLock<T>(name: string, fn: () => Promise<T>, mode: LockMode): Promise<T> {
  // The DOM lib types the callback's promise as the result, unwrapped at runtime.
  return navigator.locks.request(name, { mode }, fn) as unknown as Promise<T>;
}

const tag = (kind: string, name: string, extra?: string | number): string =>
  extra === undefined ? `opfs-lsm-${kind}/${name}` : `opfs-lsm-${kind}/${name}/${extra}`;

/** The BroadcastChannel where tabs share appends and new generations. */
export const layersChannel = (name: string): string => tag("layers", name);

/**
 * Held shared by `openDb` from before it touches either store until it
 * resolves, and exclusively by `destroyDb` for its whole run. No handle
 * holds it while open: `destroyDb` waits on the handles' IndexedDB
 * connections instead. Lock order everywhere: open, compaction, ingest.
 */
export const openLock = (name: string): string => tag("open", name);

export const reclaimLock = (name: string): string => tag("reclaim", name);

/**
 * Run `fn` holding the reclaim lock shared. While any tab holds it, the
 * host removes no run file and no manifest, so a generation recorded
 * during `fn` keeps its files until `fn` returns. Waits only for a
 * reclaim already running.
 */
export function holdingFiles<T>(name: string, fn: () => Promise<T>): Promise<T> {
  return withLock(reclaimLock(name), fn, "shared");
}

/**
 * Run `fn` holding the reclaim lock exclusively, or skip it and return false when a tab
 * holds it. Never waits, so no tab can stall the host.
 */
export async function unlessHeld(name: string, fn: () => Promise<void>): Promise<boolean> {
  return navigator.locks.request(reclaimLock(name), { mode: "exclusive", ifAvailable: true }, async (lock) => {
    if (!lock) return false;
    await fn();
    return true;
  });
}

export const compactLock = (name: string): string => tag("compact", name);

/**
 * A pin: held shared while a tab can read the state `state` of database
 * `name`, `<generation>.<ingestedThrough>`, so the host frees no large value
 * that state reaches (design.md, "Large values").
 */
const pinLock = (name: string, state: string): string => tag("pin", name, state);

/**
 * Ask for the pin of `state`, and return what lets go of it, before or
 * after it is granted. The host counts a pin from the moment it is asked for
 * (`pinsOf`), so no caller waits for the grant.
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
 * read until its first state is pinned.
 */
export async function pinsOf(name: string): Promise<string[]> {
  const { held = [], pending = [] } = await navigator.locks.query();
  const prefix = pinLock(name, "");
  return [...held, ...pending].flatMap(({ name: lock }) => (lock === openLock(name) ? ["open"] : lock?.startsWith(prefix) ? [lock.slice(prefix.length)] : []));
}

/** Held by the one handle that answers the host's offers when storage is full, while it has a handler. */
export const fullLock = (name: string): string => tag("full", name);

export const ingestLock = (name: string): string => tag("ingest", name);

/**
 * Held shared by every host while a tab of it watches `name`. The host that
 * finds it free starts the reserve's session (docs/reserve.md).
 */
export const watchLock = (name: string): string => tag("watch", name);

/**
 * Held shared by each host whose tabs ask for a reserve of `bytes`, while
 * they do. The browser lets go of a host's locks when it ends, so a size
 * whose lock no context holds is no live host's.
 */
export const reserveLock = (name: string, bytes: number): string => tag("reserve", name, bytes);

/**
 * True when a context holds Web Lock `name` or asks for it. Unlike
 * `locks.query()`, it asks nothing of the locks a page holds, so Chrome
 * evicts no page from the back/forward cache for it.
 */
export function heldElsewhere(name: string): Promise<boolean> {
  return navigator.locks.request(name, { ifAvailable: true }, (lock) => lock === null);
}

/**
 * Hold Web Lock `name` shared until `until` settles. True when no context
 * held it or asked for it: of contexts that ask at once, one finds it free.
 */
export function shareLock(name: string, until: Promise<void>): Promise<boolean> {
  const { locks } = navigator;
  return locks
    .request(name, { ifAvailable: true }, (lock) => {
      // Asked while the probe holds it, so a context that probes next finds it taken.
      locks.request(name, { mode: "shared" }, () => until).catch(() => undefined);
      return lock !== null;
    })
    .catch(() => false);
}

/** Held shared while a reader has the run open; the host removes it only when it can take it exclusively. */
export function runLock(dbName: string, path: string): string {
  return `opfs-lsm:${dbName}:run:${path}`;
}

/** The BroadcastChannel where a read worker tells the hosts it let go of a run file of database `name`. */
export const releasedChannel = (name: string): string => tag("released", name);
