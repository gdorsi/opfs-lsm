import { openDocStore, type DocStore } from "@opfs-lsm/docstore";
import type { Db } from "@opfs-lsm/kv";
import { schema, type Detail, type Issue } from "./model.ts";
import type { SeedMessage, SeedRequest } from "./seed-worker.ts";
import { generateDetail } from "./seed.ts";

type Docs = DocStore<typeof schema>;
const issuesOf = (docs: Docs) => docs.collection("issues");
const detailsOf = (docs: Docs) => docs.collection("details");
type Issues = ReturnType<typeof issuesOf>;

export type Store = { readonly db: Db; readonly issues: Issues; readonly details: ReturnType<typeof detailsOf> };

/** The app's collections, in the database `name`, or in a kv database `db` the caller opened. */
export async function openStore(from: { readonly name: string } | { readonly db: Db }): Promise<Store> {
  const docs = await openDocStore({ ...from, ...schema });
  return { db: docs.db, issues: issuesOf(docs), details: detailsOf(docs) };
}

/**
 * Deletes every issue and description. One kv range delete over the whole database is one write, however many
 * issues there are, and compaction drops the run files it covers without reading them. The live lists of every tab
 * follow it and empty.
 */
export const deleteAll = ({ db }: Store) => db.batch((tx) => tx.deleteRange({}));

/** One write: the issue with `patch` over it and a new `modified`. An issue deleted meanwhile stays deleted. */
export const editIssue = ({ issues }: Store, id: string, patch: Partial<Pick<Issue, "title" | "status" | "priority">>) =>
  issues.modify(id, (issue) => ({ ...issue, ...patch, modified: Date.now() }));

/** The issue's description and comments: read, or made from the issue and stored when it is opened for the first time. */
export async function detailOf({ issues, details }: Store, id: string): Promise<Detail | undefined> {
  const stored = await details.get(id);
  if (stored) return stored;
  const issue = await issues.get(id);
  if (!issue) return undefined;
  const made = generateDetail(issue);
  await details.put(made);
  return made;
}

/** Issues per `putMany`, which is one kv transaction. kv takes 8 MiB per transaction and counts 256 bytes per key. */
const BATCH = 2000;
/** The first transaction is small, so the list has rows after a few milliseconds of writing. */
const FIRST = 200;

/** Generates `count` issues in a dedicated WebWorker and yields each batch as it arrives. Returns the time generating took. */
export async function* generateIssues(count: number, from: number): AsyncGenerator<Issue[], number> {
  const worker = new Worker(new URL("./seed-worker.ts", import.meta.url), { type: "module" });
  const arrived: SeedMessage[] = [];
  let failure: Error | undefined;
  let wake = () => {};
  worker.onerror = (e) => {
    failure = new Error(e.message);
    wake();
  };
  worker.onmessage = (e: MessageEvent<SeedMessage>) => {
    arrived.push(e.data);
    wake();
  };
  worker.postMessage({ count, seed: from, first: FIRST, batch: BATCH } satisfies SeedRequest);
  try {
    for (;;) {
      if (failure) throw failure;
      const message = arrived.shift();
      if (!message) await new Promise<void>((resolve) => (wake = resolve));
      else if ("done" in message) return message.generateMs;
      else yield message.issues;
    }
  } finally {
    worker.terminate();
  }
}

/**
 * Writes each batch of `batches` as it arrives, such as `generateIssues`', and calls `written` after each with the
 * number stored so far. Each issue is its document plus an entry in every index. `writeMs` is the time the writes
 * took, from each call to its acknowledgement. Once `stop` is aborted it writes no further batch and rejects with its
 * reason, so a write it waits for is the last.
 */
export async function writeIssues(
  { issues }: Store,
  batches: AsyncGenerator<Issue[], number>,
  written: (issues: number) => void,
  stop?: AbortSignal,
): Promise<{ generateMs: number; writeMs: number }> {
  let writeMs = 0;
  let stored = 0;
  try {
    for (;;) {
      const next = await batches.next();
      stop?.throwIfAborted();
      if (next.done) return { generateMs: next.value, writeMs };
      const t0 = performance.now();
      await issues.putMany(next.value);
      writeMs += performance.now() - t0;
      stored += next.value.length;
      written(stored);
    }
  } finally {
    // Ends the generator, which stops its worker, when a write fails before the last batch.
    await batches.return(0);
  }
}

export type Draft = Pick<Issue, "title" | "status" | "priority"> & { readonly description: string };

/** A new issue under `id`, with its description: two writes, the description first. */
export async function createIssue({ issues, details }: Store, id: string, { description, ...fields }: Draft): Promise<void> {
  const now = Date.now();
  await details.put({ id, description, comments: [] });
  await issues.put({ id, ...fields, username: "you", created: now, modified: now });
}
