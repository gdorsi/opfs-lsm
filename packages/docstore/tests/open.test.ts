import { ClosedError, type Db, type OpenOptions } from "@opfs-lsm/kv";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { describe, expect, it, vi } from "vitest";
import { collection, defineSchema, openDocStore } from "../src/index.js";
import { codeOf, freshName, openKv } from "./harness.js";

/** Every kv handle `openDocStore` opened by name. Node has no OPFS, so kv opens on the harness's memory storage. */
const opened: Db[] = [];
vi.mock("@opfs-lsm/kv", async (actual) => ({
  ...(await actual<typeof import("@opfs-lsm/kv")>()),
  openDb: async (options: OpenOptions) => {
    const db = await openHarnessDb({ ...options, forceMemory: true });
    opened.push(db);
    return db;
  },
}));

type Todo = { id: string; title: string };
const v1 = defineSchema({ version: 1, collections: { todos: collection<Todo>().index("byTitle", "title") } });
/** Another definition at version 1, which a database that stored `v1` refuses. */
const redefined = defineSchema({ version: 1, collections: { todos: collection<Todo>() } });

describe("openDocStore", () => {
  it("opens kv by name, and close closes it", async () => {
    const name = freshName();
    const store = await openDocStore({ name, ...v1 });
    await store.collection("todos").put({ id: "1", title: "a" });
    await store.close();
    await expect(store.db.get(new Uint8Array([1]))).rejects.toThrow(ClosedError);

    const again = await openDocStore({ name, ...v1 });
    expect(await again.collection("todos").get("1")).toEqual({ id: "1", title: "a" });
    await again.close();
  });

  it("leaves a db the app passed open after close", async () => {
    const kv = await openKv(freshName());
    const store = await openDocStore({ db: kv, ...v1 });
    expect(store.db).toBe(kv);
    await store.close();
    await store.collection("todos").put({ id: "1", title: "a" });
    expect(await (await openDocStore({ db: kv, ...v1 })).collection("todos").get("1")).toEqual({ id: "1", title: "a" });
    await kv.close();
  });

  it("refuses a name and a db together, and neither", async () => {
    const kv = await openKv(freshName());
    const before = opened.length;
    // @ts-expect-error A store opens kv by name or takes a db, not both.
    expect(await codeOf(openDocStore({ name: freshName(), db: kv, ...v1 }))).toBe("schema");
    // @ts-expect-error It needs one of them.
    expect(await codeOf(openDocStore({ ...v1 }))).toBe("schema");
    expect(opened.length).toBe(before);
    await kv.close();
  });

  it("closes the kv it opened when the open fails", async () => {
    const name = freshName();
    await (await openDocStore({ name, ...v1 })).close();
    expect(await codeOf(openDocStore({ name, ...redefined }))).toBe("schema");
    await expect(opened.at(-1)!.get(new Uint8Array([1]))).rejects.toThrow(ClosedError);
  });
});
