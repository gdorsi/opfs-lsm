import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { QueryClient, QueryObserver } from "@tanstack/query-core";
import * as v from "valibot";
import { z } from "zod";
import { createQueryPersister, queryStore, type Persister } from "../src/index.js";
import { preload, restore } from "../src/preload.js";
import {
  client,
  deferred,
  lastVisit,
  listKey,
  observe,
  onCleanup,
  overwriteStored,
  scope,
  setup,
  strings,
  visit,
  waitFor,
} from "./helpers.js";

const rejected = [
  ["fails the schema", '{"not":"a list"}'],
  ["is not JSON", "{oops"],
] as const;

describe("a stored result that cannot be decoded", () => {
  for (const [why, text] of rejected) {
    describe(`because it ${why}`, () => {
      test("is not shown by a query, which fetches as if nothing were stored, and is deleted", async () => {
        const { cache, keys, name } = setup();
        cache.scope(scope);
        await visit(cache, ["checkout"]);
        await overwriteStored(name, text);
        const fresh = deferred<string[]>();

        const { shown, latest } = observe(client(), { queryKey: listKey, queryFn: () => fresh.promise, persister: cache.persister(strings) });

        await waitFor(async () => assert.deepEqual(await keys(), []));
        assert.equal(latest().status, "pending");
        fresh.resolve(["api"]);
        await waitFor(() => assert.deepEqual(latest().data, ["api"]));
        assert.deepEqual(shown, [undefined, ["api"]]);
        await waitFor(async () => assert.deepEqual(await cache.get(listKey, strings), ["api"]));
      });

      test("is not given to a query from the preloaded results, and is deleted", async () => {
        const { cache, keys, name, store } = await lastVisit();
        cache.scope(scope);
        await overwriteStored(name, text);
        const fresh = deferred<string[]>();

        preload(store);
        const { latest } = observe(client(), { queryKey: listKey, queryFn: () => fresh.promise, persister: cache.persister(strings) });

        await waitFor(async () => assert.deepEqual(await keys(), []));
        assert.equal(latest().status, "pending");
        fresh.resolve(["api"]);
        await waitFor(() => assert.deepEqual(latest().data, ["api"]));
      });

      test("is not returned by get, and is deleted", async () => {
        const { cache, keys, name } = setup();
        cache.scope(scope);
        await visit(cache, ["checkout"]);
        await overwriteStored(name, text);

        assert.equal(await cache.get(listKey, strings), undefined);

        await waitFor(async () => assert.deepEqual(await keys(), []));
      });

      test("is not restored, and is deleted", async () => {
        const { cache, keys, name, store } = await lastVisit();
        cache.scope(scope);
        await overwriteStored(name, text);
        const queryClient = client();

        preload(store);
        await restore(queryClient, store, { schemaFor: () => strings });

        assert.equal(queryClient.getQueryData(listKey), undefined);
        await waitFor(async () => assert.deepEqual(await keys(), []));
        const fresh = deferred<string[]>();
        const { latest } = observe(queryClient, { queryKey: listKey, queryFn: () => fresh.promise, persister: cache.persister(strings) });
        fresh.resolve(["api"]);
        await waitFor(() => assert.deepEqual(latest().data, ["api"]));
      });
    });
  }

  test("is not deleted by the read of a request that answered first", async () => {
    const { cache, name } = setup();
    cache.scope(scope);
    await visit(cache, ["checkout"]);
    await overwriteStored(name, '{"not":"a list"}');

    const list = await client().fetchQuery<string[]>({ queryKey: listKey, queryFn: async () => ["api"], persister: cache.persister(strings) });

    assert.deepEqual(list, ["api"]);
    await waitFor(async () => assert.deepEqual(await cache.get(listKey, strings), ["api"]));
  });
});

describe("a schema", () => {
  test("may answer later", async () => {
    const later: StandardSchemaV1<unknown, string[]> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: async (value) => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return Array.isArray(value) && value.every((item) => typeof item === "string")
            ? { value }
            : { issues: [{ message: "not a list of strings" }] };
        },
      },
    };
    const { cache, keys, name } = setup();
    cache.scope(scope);
    await client().fetchQuery({ queryKey: listKey, queryFn: () => ["checkout"], persister: cache.persister(later) });
    await waitFor(async () => assert.deepEqual(await cache.get(listKey, later), ["checkout"]));
    const fresh = deferred<string[]>();

    const { latest } = observe(client(), { queryKey: listKey, queryFn: () => fresh.promise, persister: cache.persister(later) });
    await waitFor(() => assert.deepEqual(latest().data, ["checkout"]));
    fresh.resolve(["api"]);
    await waitFor(() => assert.deepEqual(latest().data, ["api"]));
    await waitFor(async () => assert.deepEqual(await cache.get(listKey, later), ["api"]));

    await overwriteStored(name, "[1]");
    assert.equal(await cache.get(listKey, later), undefined);
    await waitFor(async () => assert.deepEqual(await keys(), []));
  });

  test("that coerces gives a query the value it made, such as a Date", async () => {
    const dated = z.object({ at: z.coerce.date() });
    const { cache } = setup();
    cache.scope(scope);
    const at = new Date("2026-12-01T10:00:00Z");
    await client().fetchQuery({ queryKey: ["when"], queryFn: () => ({ at }), persister: cache.persister(dated) });
    await waitFor(async () => assert.deepEqual(await cache.get(["when"], dated), { at }));
    const fresh = deferred<{ at: Date }>();

    const observer = new QueryObserver(client(), { queryKey: ["when"], queryFn: () => fresh.promise, persister: cache.persister(dated) });
    onCleanup(observer.subscribe(() => {}));

    await waitFor(() => assert.deepEqual(observer.getCurrentResult().data, { at }));
    assert.ok(observer.getCurrentResult().data?.at instanceof Date);
    assert.ok((await cache.get(["when"], dated))?.at instanceof Date);
  });
});

describe("restore", () => {
  test("skips a key without a schema, which the persister then reads", async () => {
    const { cache, store } = await lastVisit();
    cache.scope(scope);
    const queryClient = client();
    const asked: unknown[] = [];

    preload(store);
    await restore(queryClient, store, { schemaFor: (key) => (asked.push(key), undefined) });

    assert.deepEqual(asked, [listKey]);
    assert.equal(queryClient.getQueryData(listKey), undefined);
    const fresh = deferred<string[]>();
    const { latest } = observe(queryClient, { queryKey: listKey, queryFn: () => fresh.promise, persister: cache.persister(strings) });
    await waitFor(() => assert.deepEqual(latest().data, ["checkout", "web"]));
    fresh.resolve(["api"]);
    await waitFor(() => assert.deepEqual(latest().data, ["api"]));
  });

  test("hydrates what the schema made of the stored result", async () => {
    const { cache, store } = await lastVisit();
    cache.scope(scope);
    const queryClient = client();

    preload(store);
    await restore(queryClient, store, { schemaFor: () => z.array(z.string().transform((item) => item.toUpperCase())) });

    assert.deepEqual(queryClient.getQueryData(listKey), ["CHECKOUT", "WEB"]);
  });
});

/** Checked by tsc, never run. */
const typeOnly = (_check: () => unknown) => {};

describe("the types", () => {
  const cache = createQueryPersister(queryStore({ name: "types" }));
  const queryClient = new QueryClient();
  const dashboard = z.object({ title: z.string() });

  test("take the data type from the schema", () => {
    typeOnly(async () => {
      const fetched: { title: string } = await queryClient.fetchQuery({
        queryKey: ["dashboard"],
        queryFn: () => ({ title: "Checkout" }),
        persister: cache.persister(dashboard),
      });
      const stored: { title: string } | undefined = await cache.get(["dashboard"], dashboard);
      return [fetched, stored];
    });
  });

  test("are the output of the schema, for each way a schema changes its input", () => {
    type Equal<A, B> = (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false;
    const handWritten: StandardSchemaV1<string, URL> = {
      "~standard": { version: 1, vendor: "test", validate: (value) => ({ value: new URL(String(value)) }) },
    };
    typeOnly(async () => {
      const schemas = {
        coerce: z.object({ at: z.coerce.date() }),
        transform: z.string().transform((text) => text.length),
        optional: z.object({ note: z.string().optional() }).optional(),
        default: z.object({ page: z.number().default(1) }),
        union: z.union([z.string(), z.object({ id: z.number() })]),
        valibot: v.object({ at: v.pipe(v.string(), v.transform((text) => new Date(text))), note: v.optional(v.string()) }),
        handWritten,
      };
      const persisters = {
        coerce: cache.persister(schemas.coerce),
        transform: cache.persister(schemas.transform),
        optional: cache.persister(schemas.optional),
        default: cache.persister(schemas.default),
        union: cache.persister(schemas.union),
        valibot: cache.persister(schemas.valibot),
        handWritten: cache.persisterAs(["url"], schemas.handWritten),
      };
      const inferred: Equal<
        typeof persisters,
        {
          coerce: Persister<{ at: Date }>;
          transform: Persister<number>;
          optional: Persister<{ note?: string | undefined } | undefined>;
          default: Persister<{ page: number }>;
          union: Persister<string | { id: number }>;
          valibot: Persister<{ at: Date; note?: string | undefined }>;
          handWritten: Persister<URL>;
        }
      > = true;
      const read = await cache.get(["read"], schemas.coerce);
      const inferredRead: Equal<typeof read, { at: Date } | undefined> = true;
      // One of two schemas needs the type of their outputs spelled out.
      const either = cache.persister<{ at: Date } | number>(Math.random() < 0.5 ? schemas.coerce : schemas.transform);
      return [inferred, inferredRead, either];
    });
  });

  test("reject a persister without a schema", () => {
    typeOnly(() =>
      queryClient.fetchQuery({
        queryKey: ["dashboard"],
        queryFn: () => ({ title: "Checkout" }),
        // @ts-expect-error -- the persister takes the schema that reads the stored result
        persister: cache.persister,
      }),
    );
    typeOnly(() =>
      queryClient.fetchQuery({
        queryKey: ["dashboard"],
        queryFn: () => ({ title: "Checkout" }),
        // @ts-expect-error -- persisterAs takes a schema too
        persister: cache.persisterAs(["dashboard"]),
      }),
    );
  });

  test("reject a queryFn whose result the schema does not describe", () => {
    typeOnly(() =>
      queryClient.fetchQuery({
        queryKey: ["dashboard"],
        // @ts-expect-error -- title is a number
        queryFn: () => ({ title: 1 }),
        persister: cache.persister(dashboard),
      }),
    );
  });
});
