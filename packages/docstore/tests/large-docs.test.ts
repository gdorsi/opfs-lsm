import type { Db } from "@opfs-lsm/kv";
import { ingest } from "@opfs-lsm/kv/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collection, defineSchema, openDocStore, type CollectionChange } from "../src/index.js";
import { freshName, openKv, openKvWithoutBus } from "./harness.js";

type Note = { id: string; title: string; body: string };
const schema = defineSchema({ version: 1, collections: { notes: collection<Note>().index("byTitle", "title") } });

/** A body that makes the stored document longer than the megabyte a kv record holds. */
const longBody = (seed: string) => seed.repeat(Math.ceil((1024 * 1024 + 1) / seed.length));
const large = (id: string, title: string): Note => ({ id, title, body: longBody(`${id}:${title};`) });
const small = (id: string, title: string): Note => ({ id, title, body: "short" });

const open: Db[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((kv) => kv.close()));
  vi.restoreAllMocks();
});

async function handle(name = freshName()) {
  const kv = await openKv(name);
  open.push(kv);
  const store = await openDocStore({ db: kv, ...schema });
  return { kv, notes: store.collection("notes") };
}

const settled = (check: () => void | Promise<void>) => vi.waitFor(check, { timeout: 2_000, interval: 5 });

describe("a document over 1 MiB", () => {
  it("is put, read, queried by its index and read again after a flush", async () => {
    const { kv, notes } = await handle();
    const doc = large("1", "first");
    await notes.put(doc);
    await notes.put(small("2", "second"));
    expect(await notes.get("1")).toEqual(doc);
    expect((await notes.query({ index: "byTitle", eq: ["first"] })).docs).toEqual([doc]);
    await ingest(kv);
    expect(await notes.get("1")).toEqual(doc);
    expect((await notes.getMany(["2", "1"])).map((d) => d?.id)).toEqual(["2", "1"]);
    const edited = { ...doc, title: "renamed" };
    await notes.put(edited);
    expect(await notes.get("1")).toEqual(edited);
    expect((await notes.query({ index: "byTitle", eq: ["first"] })).docs).toEqual([]);
    expect((await notes.query({ index: "byTitle", eq: ["renamed"] })).docs).toEqual([edited]);
  });
});

describe("the change feed over a document over 1 MiB", () => {
  it("reports its write as an append with the document, in order with the writes around it", async () => {
    const { notes } = await handle();
    const events: CollectionChange<Note>[] = [];
    notes.changes((e) => events.push(e));
    const doc = large("big", "first");
    await notes.put(small("a", "x"));
    await notes.put(doc);
    await notes.put(small("b", "y"));
    await notes.delete("big");
    await settled(() => expect(events).toHaveLength(4));
    expect(events.map((e) => (e.kind === "append" ? e.changes.map((ch) => `${ch.deleted ? "-" : "+"}${ch.id}`).join(" ") : e.kind))).toEqual(["+a", "+big", "+b", "-big"]);
    const put = events[1] as Extract<CollectionChange<Note>, { kind: "append" }>;
    expect(put.changes[0]!.doc).toEqual(doc);
    const seqs = events.map((e) => (e.kind === "append" ? e.seq : -1));
    expect([...seqs].sort((x, y) => x - y)).toEqual(seqs);
  });

  it("reports a write of its own handle before the write resolves", async () => {
    const { notes } = await handle();
    const events: CollectionChange<Note>[] = [];
    notes.changes((e) => events.push(e));
    const seen: number[] = [];
    await notes.put(small("a", "x"));
    seen.push(events.length);
    await notes.put(large("big", "first"));
    seen.push(events.length);
    await notes.delete("big");
    seen.push(events.length);
    expect(seen).toEqual([1, 2, 3]);
  });

  it("moves a watched count when a write replaces a document with a larger one under another title", async () => {
    const { notes } = await handle();
    await notes.put(small("1", "old title"));
    const left: number[] = [];
    const joined: number[] = [];
    notes.where({ title: "old title" }).watchCount((n) => left.push(n));
    notes.where({ title: "new title" }).watchCount((n) => joined.push(n));
    await settled(() => expect([left, joined]).toEqual([[1], [0]]));
    await notes.put(large("1", "new title"));
    await settled(() => expect([left, joined]).toEqual([[1, 0], [0, 1]]));
    await notes.put(large("1", "old title"));
    await settled(() => expect([left, joined]).toEqual([[1, 0, 1], [0, 1, 0]]));
  });

  it("sends a gap when a later record landed before it could read the document, then goes on", async () => {
    const name = freshName();
    const writer = await handle(name);
    const kv = await openKvWithoutBus(name);
    open.push(kv);
    const notes = (await openDocStore({ db: kv, ...schema })).collection("notes");
    const events: CollectionChange<Note>[] = [];
    notes.changes((e) => events.push(e));
    await writer.notes.put(large("big", "first"));
    await writer.notes.put(small("after", "x"));
    // Both records land in one catch-up, so the snapshot the feed takes for the first is past it.
    await kv.sync();
    await settled(() => expect(events.map((e) => e.kind)).toEqual(["gap"]));
    expect((await notes.query({})).docs.map((doc) => doc.id).sort()).toEqual(["after", "big"]);
    await writer.notes.put(large("big", "second"));
    await kv.sync();
    await settled(() => expect(events.map((e) => e.kind)).toEqual(["gap", "append"]));
    expect((events[1] as Extract<CollectionChange<Note>, { kind: "append" }>).changes[0]!.doc?.title).toBe("second");
  });

  it("lets a second handle rebuild the collection from its events, reading again at a gap", async () => {
    const name = freshName();
    const writer = await handle(name);
    const reader = await handle(name);
    const copy = new Map<string, Note>();
    let gaps = 0;
    const reload = async () => {
      copy.clear();
      for (const doc of (await reader.notes.query({})).docs) copy.set(doc.id, doc);
    };
    reader.notes.changes((event) => {
      if (event.kind === "gap") {
        gaps += 1;
        void reload();
      } else if (event.kind === "append") {
        for (const change of event.changes) {
          if (change.deleted) copy.delete(change.id);
          else copy.set(change.id, change.doc!);
        }
      }
    });
    // Several records reach the reader in one message, so the snapshot it reads a large document from can be past that record.
    await Promise.all([
      writer.notes.put(small("a", "x")),
      writer.notes.put(large("big", "first")),
      writer.notes.put(small("b", "y")),
      writer.notes.put(large("big", "second")),
      writer.notes.put(small("c", "z")),
    ]);
    await reader.kv.sync();
    await settled(async () => {
      const stored = new Map((await reader.notes.query({})).docs.map((doc) => [doc.id, doc]));
      expect([...copy.keys()].sort()).toEqual([...stored.keys()].sort());
      expect(copy.get("big")?.title).toBe("second");
      expect(copy.get("big")?.body.length).toBe(stored.get("big")!.body.length);
    });
    expect(gaps).toBeLessThanOrEqual(2);
  });
});
