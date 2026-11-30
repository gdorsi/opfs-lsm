/**
 * A queue of one: each call runs once every call before it has settled,
 * whether it resolved or rejected.
 */
export function serial(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return (fn) => {
    const run = tail.then(fn);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

/**
 * One `pass` at a time. A call settles with the first pass that starts after
 * it, so the calls made during a pass share the one pass queued after it,
 * and no call waits for a pass a later call asked for. A pass that ends
 * "more" runs the next one, called or not, and its calls settle with that
 * one. A pass that throws rejects only its own calls.
 */
export function coalesced(pass: () => Promise<"done" | "more">): () => Promise<void> {
  /** The latest pass started, settled or not. */
  let running: Promise<unknown> | undefined;
  /** The pass after `running`, which every call made meanwhile shares. */
  let queued: Promise<void> | undefined;
  const start = (): Promise<void> => {
    queued = undefined;
    // `running` names the pass before it runs, so a pass that calls its runner at once queues behind itself.
    let adopt!: (pass: Promise<"done" | "more">) => void;
    const ran = new Promise<"done" | "more">((resolve) => (adopt = resolve));
    running = ran;
    adopt(pass());
    return ran.then((outcome) => (outcome === "more" ? call() : undefined));
  };
  const call = (): Promise<void> => (running ? (queued ??= running.then(start, start)) : start());
  return call;
}
