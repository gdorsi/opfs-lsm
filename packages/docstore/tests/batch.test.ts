import { ClosedError, type Db } from "@opfs-lsm/kv";
import { afterEach, describe, expect, it } from "vitest";
import { collection, defineSchema, openDocStore, type CollectionChange } from "../src/index.js";
import { codeOf, freshName, openKv } from "./harness.js";

type Issue = { id: string; key: string; title: string };
type Comment = { id: string; issueId: string; body: string };

const schema = defineSchema({
  version: 1,
  collections: {
    issues: collection<Issue>().unique("byKey", "key"),
    comments: collection<Comment>().index("byIssue", "issueId"),
    users: collection<{ id: string; name: string }>(),
  },
});

const open: Db[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((kv) => kv.close()));
});

async function tracker() {
  const kv = await openKv(freshName());
  open.push(kv);
  const store = await openDocStore({ db: kv, ...schema });
  return { kv, store, issues: store.collection("issues"), comments: store.collection("comments"), users: store.collection("users") };
}

describe("batch", () => {
  it("writes every collection in one kv record", async () => {
    const { kv, store, issues, comments, users } = await tracker();
    await issues.put({ id: "i1", key: "A-1", title: "old" });
    await comments.put({ id: "c0", issueId: "i1", body: "gone" });
    const seqs: number[] = [];
    kv.changes((e) => e.kind === "append" && seqs.push(e.seq));
    await store.batch((b) => {
      b.collection("issues").modifyMany(["i1"], ([i]) => [{ ...i!, title: "new" }]);
      b.collection("comments").putMany([{ id: "c1", issueId: "i1", body: "hi" }]);
      b.collection("users").deleteMany(["nobody"]);
    });
    expect(seqs).toHaveLength(1);
    expect(await issues.get("i1")).toEqual({ id: "i1", key: "A-1", title: "new" });
    expect((await comments.query({ index: "byIssue", eq: ["i1"] })).docs.map((c) => c.id)).toEqual(["c0", "c1"]);
    expect(await users.getMany(["nobody"])).toEqual([undefined]);
  });

  it("writes nothing when one write fails", async () => {
    const { store, issues, comments } = await tracker();
    await issues.put({ id: "i1", key: "A-1", title: "t" });
    const code = await codeOf(
      store.batch((b) => {
        b.collection("comments").putMany([{ id: "c1", issueId: "i2", body: "hi" }]);
        b.collection("issues").putMany([{ id: "i2", key: "A-1", title: "clash" }]);
      }),
    );
    expect(code).toBe("unique");
    expect(await comments.get("c1")).toBeUndefined();
    expect(await issues.get("i2")).toBeUndefined();
  });

  it("gives each collection's feed only its own documents, at the batch's seq", async () => {
    const { store, issues, comments } = await tracker();
    const seen: Record<string, CollectionChange<{ id: string }>[]> = { issues: [], comments: [] };
    issues.changes((e) => seen.issues!.push(e));
    comments.changes((e) => seen.comments!.push(e));
    await store.batch((b) => {
      b.collection("issues").putMany([{ id: "i1", key: "A-1", title: "t" }]);
      b.collection("comments").putMany([
        { id: "c1", issueId: "i1", body: "a" },
        { id: "c2", issueId: "i1", body: "b" },
      ]);
    });
    const ids = (events: CollectionChange<{ id: string }>[]) => events.flatMap((e) => (e.kind === "append" ? e.changes.map((c) => c.id) : [e.kind]));
    expect(ids(seen.issues!)).toEqual(["i1"]);
    expect(ids(seen.comments!)).toEqual(["c1", "c2"]);
    const seqOf = (e: CollectionChange<{ id: string }> | undefined) => (e?.kind === "append" ? e.seq : undefined);
    expect(seqOf(seen.issues![0])).toBe(seqOf(seen.comments![0]));
  });

  it("refuses a second write to one collection, and a write after the body returned", async () => {
    const { store, users } = await tracker();
    const twice = store.batch((b) => {
      b.collection("users").putMany([{ id: "u1", name: "a" }]);
      b.collection("users").deleteMany(["u2"]);
    });
    expect(await codeOf(twice)).toBe("document");
    let late: ReturnType<Parameters<Parameters<typeof store.batch>[0]>[0]["collection"]> | undefined;
    await store.batch((b) => {
      late = b.collection("users");
    });
    expect(() => late!.putMany([{ id: "u1", name: "a" }])).toThrow(/only while its body runs/);
    expect(await users.get("u1")).toBeUndefined();
  });

  it("refuses a write through a handle saved from a body that threw", async () => {
    const { store, users } = await tracker();
    let late: ReturnType<Parameters<Parameters<typeof store.batch>[0]>[0]["collection"]> | undefined;
    const thrown = store.batch((b) => {
      late = b.collection("users");
      throw new Error("body failed");
    });
    await expect(thrown).rejects.toThrow("body failed");
    expect(() => late!.putMany([{ id: "u1", name: "a" }])).toThrow(/only while its body runs/);
    expect(await users.get("u1")).toBeUndefined();
  });

  it("rejects an async body and writes nothing, with no unhandled rejection", async () => {
    const { store, users } = await tracker();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const code = await codeOf(
        store.batch(async (b) => {
          b.collection("users").putMany([{ id: "u1", name: "before" }]);
          await 0;
          b.collection("users").putMany([{ id: "u2", name: "after" }]);
        }),
      );
      expect(code).toBe("document");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toEqual([]);
      expect(await users.getMany(["u1", "u2"])).toEqual([undefined, undefined]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("rejects an empty batch with ClosedError once kv closed, as every write does", async () => {
    const { kv, store, users } = await tracker();
    await kv.close();
    expect(await codeOf(users.put({ id: "u1", name: "a" }))).toBe("closed");
    await expect(store.batch(() => {})).rejects.toThrow(ClosedError);
  });
});
