/**
 * IMP-WRITE-SHOWN. A write resolves once every change feed of its
 * collection on its store has shown it, as an append or behind a gap the
 * feed sent after the write landed (README, Changes: "the listener saw it
 * before put resolved"). It waits only for the feed reads that show the
 * records up to its own: a read a feed starts for a later record, or a read
 * of another collection's feed, never holds it.
 *
 * Here, tab A follows `notes` and tab B writes documents over 1 MiB to it,
 * one a round. A record of B makes A's feed read the document, and A's views
 * are held and let go one a round, so the feed always has a read in flight.
 * A puts a small document at round 3: the put must resolve by round 5, after
 * the feed showed it. Then a feed of `other` holds its catalog read, and a
 * put to `notes` must still resolve. Last, the read that the feed of `other`
 * starts as it replays a put to `other` throws: the put resolves, and the
 * throw surfaces as an unhandled rejection, as a throw of a feed did before
 * writes waited for feeds.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/write-bounded.ts
 */
import "fake-indexeddb/auto";
import type { Db } from "@opfs-lsm/kv";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { collection, defineSchema, openDocStore } from "../../src/index.js";

type Note = { id: string; body: string };
const schema = defineSchema({ version: 1, collections: { notes: collection<Note>(), other: collection<Note>() } });
const ROUNDS = 12;
const PUT_AT = 3;
const BOUND = 2;

const name = `implicit-write-bounded-${process.pid}`;
const open = () => openHarnessDb({ name, forceMemory: true, maxWalBytes: 1 << 30 });
const kvA = await open();
const kvB = await open();

/** A's views wait here while `holding`, and are let go one a round. */
const held: (() => void)[] = [];
let holding = false;
let throwNext = false;
const unhandled: unknown[] = [];
process.on("unhandledRejection", (err) => void unhandled.push(err));
const tapped = new Proxy(kvA, {
  get(target, prop) {
    if (prop === "view") {
      return (body: (snap: unknown) => unknown) => {
        if (throwNext) {
          throwNext = false;
          throw new Error("a view that throws");
        }
        return target.view(async (snap) => {
          if (holding) await new Promise<void>((resolve) => held.push(resolve));
          return body(snap);
        });
      };
    }
    const value = Reflect.get(target, prop, target);
    return typeof value === "function" ? value.bind(target) : value;
  },
}) as Db;

/** The ids whose record A's kv has announced: registered before the store's, so it hears a record first. */
const landed = new Set<string>();
const dec = new TextDecoder();
kvA.changes((event) => {
  if (event.kind !== "append") return;
  for (const op of event.ops) if (op.type !== "deleteRange") landed.add(dec.decode(op.key.subarray(-5)));
});

const storeA = await openDocStore({ db: tapped, ...schema });
const notesA = storeA.collection("notes");
const notesB = (await openDocStore({ db: kvB, ...schema })).collection("notes");
const shown = new Set<string>();
notesA.changes((event) => {
  if (event.kind === "append") for (const change of event.changes) shown.add(change.id);
  // A gap tells the listener to read again, which shows every record that landed before it.
  if (event.kind === "gap") for (const id of landed) shown.add(id);
});

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};
const big = (round: number): Note => ({ id: `b${String(round).padStart(4, "0")}`, body: "x".repeat(1024 * 1024 + 1) });

const problems: string[] = [];
await settle();
holding = true;
let round = 0;
let resolvedAt: number | undefined;
let shownOnResolve = false;
for (; round < ROUNDS; round++) {
  await notesB.put(big(round));
  await kvA.sync();
  await settle();
  if (round === PUT_AT) {
    void notesA.put({ id: "mine1", body: "small" }).then(() => {
      resolvedAt = round;
      shownOnResolve = shown.has("mine1");
    });
    await settle();
  }
  if (round > 0) held.shift()?.();
  await settle();
}
const views = held.length;
holding = false;
while (held.length) held.shift()!();
await settle();
if (resolvedAt === undefined || resolvedAt > PUT_AT + BOUND) {
  problems.push(
    `a put at round ${PUT_AT} of a stream of documents over 1 MiB from another tab ${resolvedAt === undefined ? `had not resolved after round ${ROUNDS - 1}` : `resolved at round ${resolvedAt}`}, with a feed read still in flight (${views} held)`,
  );
} else if (!shownOnResolve) {
  problems.push(`the put resolved at round ${resolvedAt} before A's feed showed it`);
}

holding = true;
const stopOther = storeA.collection("other").changes(() => undefined);
await settle();
let otherResolved = false;
void notesA.put({ id: "mine2", body: "small" }).then(() => {
  otherResolved = true;
});
await settle();
await settle();
if (!otherResolved) problems.push(`a put to notes waited for a catalog read of a feed of other (${held.length} held)`);
else if (!shown.has("mine2")) problems.push("a put to notes resolved before A's feed of notes showed it");

let thrownResolved = false;
void storeA
  .collection("other")
  .put(big(0))
  .then(() => {
    thrownResolved = true;
  });
await settle();
throwNext = true;
holding = false;
while (held.length) held.shift()!();
await settle();
if (!thrownResolved) problems.push("a put to other waited for a feed whose replay threw");
if (!unhandled.some((err) => (err as Error).message === "a view that throws")) problems.push("a throw in a feed's replay vanished");
stopOther();
await settle();
await Promise.all([kvA.close(), kvB.close()]);

if (problems.length > 0) {
  console.error(`IMP-WRITE-SHOWN violated:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(`IMP-WRITE-SHOWN holds: a put during a stream of ${ROUNDS} documents over 1 MiB resolved at round ${resolvedAt} (${resolvedAt! - PUT_AT} after it), shown first; a held read of another collection's feed held no put; a throw in a replay held no put and surfaced`);
