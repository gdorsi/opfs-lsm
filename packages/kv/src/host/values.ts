import { deleteValues, storedValues, type IdBWal, type ValueKey } from "../idb/wal.js";
import { pinsOf } from "../locks.js";
import type { ReadFs } from "../opfs/async-fs.js";
import { GENERATION_NONE } from "../seq.js";
import { loadRecorded, manifestNumbers, type RunMeta } from "../store/generation.js";

/**
 * How long a large value must have been unreferenced before it is freed.
 * OPFS is never fsynced, so nothing puts the manifest that stopped referring
 * to a value on disk before the delete of the value, which IndexedDB may
 * keep through a power loss. The wait only makes that order likely
 * (design.md, "Large values").
 */
export const VALUE_GRACE_MS = 60_000;

/** When this host first saw each unreferenced value so, by `valueId`. In memory only: a new host starts every wait again. */
export type Doomed = Map<string, number>;

function valueId([seq, at]: ValueKey): string {
  return `${seq}.${at}`;
}

/** The key of every large value the runs refer to (`RunEnd.refs`). */
export function refsOf(runs: readonly Pick<RunMeta, "refs">[]): ValueKey[] {
  const out: ValueKey[] = [];
  for (const { refs } of runs) {
    const view = new DataView(refs.buffer, refs.byteOffset, refs.byteLength);
    for (let o = 0; o < refs.byteLength; o += 12) out.push([Number(view.getBigUint64(o, true)), view.getUint32(o + 8, true)]);
  }
  return out;
}

/**
 * One pass of freeing large values. The caller holds the exclusive section
 * and the reclaim lock, so the recorded state does not move under it.
 *
 * A stored value is live while the recorded state reaches it: its record is
 * past `ingestedThrough`, so a memtable can hold it, or a run of the
 * recorded manifest lists it. Every other value is unreferenced, and `doomed`
 * keeps when it was first seen so. One unreferenced for `grace` ms is deleted,
 * but only in a pass that finds:
 * - every pin on the recorded state. A tab on any other state, or one that has
 *   not read its first tail, may reach a value this state does not. Without
 *   Web Locks nothing is ever deleted;
 * - `m/` holding the recorded manifest and no other, so no manifest the
 *   files can still give back to recovery refers to the value;
 * - the recorded state unchanged in the transaction that deletes.
 *
 * Returns the ms after which a pass can free something, or undefined when
 * nothing waits. `now` is a clock in ms that only moves forward.
 */
export async function collectValues(wal: IdBWal, fs: ReadFs, doomed: Doomed, now: number, grace: number): Promise<number | undefined> {
  const { generation, ingestedThrough, keys } = await storedValues(wal);
  if (keys.length === 0) {
    doomed.clear();
    return undefined;
  }
  const listed = new Set(refsOf((await loadRecorded(fs, generation)).runs).map(valueId));
  const unreferenced = new Map<string, ValueKey>();
  for (const key of keys) if (key[0] <= ingestedThrough && !listed.has(valueId(key))) unreferenced.set(valueId(key), key);
  // A value that is gone, or that a repair made live again, waits no more.
  for (const id of doomed.keys()) if (!unreferenced.has(id)) doomed.delete(id);
  const due: ValueKey[] = [];
  let first = Infinity;
  for (const [id, key] of unreferenced) {
    const since = doomed.get(id) ?? now;
    doomed.set(id, since);
    if (now - since >= grace) due.push(key);
    else first = Math.min(first, since);
  }
  if (due.length > 0) {
    const pins = await pinsOf(wal.dbName);
    const numbers = await manifestNumbers(fs);
    const alone = generation === GENERATION_NONE ? numbers.length === 0 : numbers.length === 1 && numbers[0] === generation;
    if (!pins?.every((pin) => pin === `${generation}.${ingestedThrough}`) || !alone || !(await deleteValues(wal, generation, ingestedThrough, due))) {
      // A tab that lags, a view or a manifest in the way: look again after another wait.
      return grace;
    }
    for (const key of due) doomed.delete(valueId(key));
  }
  return first === Infinity ? undefined : first + grace - now;
}
