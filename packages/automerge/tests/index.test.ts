import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { ClosedError, ConstraintError } from "@opfs-lsm/kv";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { kvStorage } from "../src/index.ts";
import { decodeKey, encodeKey } from "../src/key.ts";

const SEED = 0x5eed;
const ITERATIONS = 5_000;

function dbName(): string {
  return `am${randomUUID().replaceAll("-", "").slice(0, 20)}`;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function segmentsStartWith(key: readonly string[], prefix: readonly string[]): boolean {
  if (prefix.length > key.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (key[i] !== prefix[i]) return false;
  }
  return true;
}

function bytesStartWith(key: Uint8Array, prefix: Uint8Array): boolean {
  if (prefix.byteLength > key.byteLength) return false;
  for (let i = 0; i < prefix.byteLength; i++) {
    if (key[i] !== prefix[i]) return false;
  }
  return true;
}

function segment(rand: () => number, i: number): string {
  if (i % 1000 === 0) return "x".repeat(65_535);
  const kind = rand();
  if (kind < 0.12) return "";
  if (kind < 0.24) return `nul-\u0000-${i}`;
  if (kind < 0.36) return `astral-\u{1F680}-${i}`;
  const n = 1 + Math.floor(rand() * 8);
  let text = "";
  for (let j = 0; j < n; j++) {
    text += String.fromCharCode(32 + Math.floor(rand() * 90));
  }
  return text;
}

function assertPrefixIff(key: readonly string[], prefix: readonly string[]): void {
  const encodedKey = encodeKey(key);
  const encodedPrefix = encodeKey(prefix);
  assert.equal(
    bytesStartWith(encodedKey, encodedPrefix),
    segmentsStartWith(key, prefix),
  );
}

test("codec prefix iff and round-trip", () => {
  const rand = mulberry32(SEED);
  for (let i = 0; i < ITERATIONS; i++) {
    const count = 1 + Math.floor(rand() * 4);
    const key = Array.from({ length: count }, () => segment(rand, i));
    assert.deepEqual(decodeKey(encodeKey(key)), key);
    const cut = Math.floor(rand() * (key.length + 1));
    assertPrefixIff(key, key.slice(0, cut));
    if (key.length > 0) {
      const last = key[key.length - 1] ?? "";
      const sibling =
        last.length >= 65_535 ? `${last.slice(0, -1)}Y` : `${last}X`;
      assertPrefixIff(key, key.slice(0, -1).concat(sibling));
    }
    if (i % 500 === 0) {
      assert.throws(() => encodeKey(["ok", "\uD800"]), Error);
      assert.throws(() => encodeKey(["\uDC00"]), Error);
      assert.throws(() => encodeKey(["\uD800a"]), Error);
    }
  }
  assertPrefixIff(["doc", "snapshot", "h"], ["doc", "snapshot"]);
  assertPrefixIff(["doc", "snapshotX"], ["doc", "snapshot"]);
  assertPrefixIff(["docX", "snapshot"], ["doc"]);
  assert.equal(
    bytesStartWith(encodeKey(["doc", "snapshot"]), encodeKey(["doc", "snapshotX"])),
    false,
  );
  assert.equal(bytesStartWith(encodeKey(["docX"]), encodeKey(["doc"])), false);
  assert.throws(() => encodeKey(["y".repeat(65_536)]), ConstraintError);
  assert.deepEqual(decodeKey(encodeKey([])), []);
  assert.deepEqual(decodeKey(encodeKey(["﻿a", "﻿"])), ["﻿a", "﻿"]);
  assert.throws(() => decodeKey(Uint8Array.of(0)), Error);
  assert.throws(() => decodeKey(Uint8Array.of(0, 4, 1)), Error);
  assert.throws(() => decodeKey(Uint8Array.of(0, 1, 0xff)), Error);
});

test("save, load, loadRange, and caller-buffer alias", async () => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  const storage = kvStorage(db);
  const doc = "doc";
  try {
    assert.equal(await storage.load(["missing"]), undefined);

    const first = Uint8Array.of(1, 2, 3);
    await storage.save(["k"], first);
    const loaded = await storage.load(["k"]);
    assert.ok(loaded);
    assert.notEqual(loaded, first);
    assert.deepEqual(loaded, Uint8Array.of(1, 2, 3));

    const next = Uint8Array.of(9);
    await storage.save(["k"], next);
    assert.deepEqual(await storage.load(["k"]), Uint8Array.of(9));

    const caller = Uint8Array.of(4, 5, 6);
    await storage.save(["alias"], caller);
    caller[0] = 0;
    assert.deepEqual(await storage.load(["alias"]), Uint8Array.of(4, 5, 6));

    const saved = [
      [doc, "snapshot"],
      [doc, "snapshot", "h"],
      [doc, "snapshotX"],
      [doc, "incremental", "h"],
      [doc + "X", "snapshot"],
      ["other", "x"],
    ];
    for (const [index, key] of saved.entries()) {
      await storage.save(key, Uint8Array.of(index));
    }
    const ranged = await storage.loadRange([doc, "snapshot"]);
    assert.deepEqual(
      ranged.map((chunk) => chunk.key).sort(compareKeys),
      [
        [doc, "snapshot"],
        [doc, "snapshot", "h"],
      ].sort(compareKeys),
    );
    const everything = await storage.loadRange([]);
    assert.deepEqual(
      everything.map((chunk) => chunk.key).sort(compareKeys),
      [["k"], ["alias"], ...saved].sort(compareKeys),
    );
  } finally {
    await storage.close();
  }
});

test("random saves, removes and range removes read back as a Map of keys holds them", async () => {
  const rand = mulberry32(SEED);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
  // Segments that a joined or unframed encoding would confuse.
  const segments = ["", "a", "ab", "a\u0000b", "b", "\u{1F680}"];
  const randomKey = (min: number, max: number) =>
    Array.from({ length: min + Math.floor(rand() * (max - min + 1)) }, () => pick(segments));
  const byKey = (a: { key: string[] }, b: { key: string[] }) => compareKeys(a.key, b.key);
  for (let run = 0; run < 20; run++) {
    const storage = kvStorage(await openHarnessDb({ name: dbName(), forceMemory: true }));
    const model = new Map<string, { key: string[]; data: Uint8Array }>();
    const matching = (prefix: string[]) =>
      [...model.values()].filter((chunk) => segmentsStartWith(chunk.key, prefix)).sort(byKey);
    const write = (op: number): Promise<void> => {
      if (op < 0.4) {
        const key = randomKey(1, 3);
        const data = Uint8Array.from({ length: pick([0, 1, 65, 300, 1025]) }, () => Math.floor(rand() * 256));
        model.set(JSON.stringify(key), { key, data });
        return storage.save(key, data);
      }
      if (op < 0.55) {
        const key = randomKey(1, 3);
        model.delete(JSON.stringify(key));
        return storage.remove(key);
      }
      const prefix = randomKey(0, 2);
      for (const chunk of matching(prefix)) model.delete(JSON.stringify(chunk.key));
      return storage.removeRange(prefix);
    };
    try {
      for (let step = 0; step < 200; step++) {
        const at = `run ${run} step ${step}`;
        const op = rand();
        if (op < 0.65) {
          await write(op);
        } else if (op < 0.7) {
          // Repo.delete starts its range removes without waiting, so writes in flight together must land in call order.
          await Promise.all(Array.from({ length: 2 + Math.floor(rand() * 3) }, () => write(rand() * 0.65)));
        } else if (op < 0.8) {
          const key = randomKey(1, 3);
          assert.deepEqual(await storage.load(key), model.get(JSON.stringify(key))?.data, at);
        } else {
          const prefix = randomKey(0, 3);
          assert.deepEqual((await storage.loadRange(prefix)).sort(byKey), matching(prefix), at);
        }
      }
    } finally {
      await storage.close();
    }
  }
});

test("removeRange clears 2501 keys and a second call is a no-op", async () => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  const storage = kvStorage(db);
  try {
    for (let i = 0; i < 2501; i++) {
      await storage.save(["batch", String(i)], Uint8Array.of(1));
    }
    await storage.save(["keep"], Uint8Array.of(7));
    await storage.removeRange(["batch"]);
    assert.deepEqual(await storage.loadRange(["batch"]), []);
    assert.deepEqual(await storage.load(["keep"]), Uint8Array.of(7));
    await storage.removeRange(["batch"]);
    assert.deepEqual(await storage.loadRange(["batch"]), []);
    assert.deepEqual(await storage.load(["keep"]), Uint8Array.of(7));
  } finally {
    await storage.close();
  }
});

test("key over 8 KiB rejects ConstraintError and a sibling write lands", async () => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  const storage = kvStorage(db);
  try {
    await assert.rejects(
      () => storage.save(["x".repeat(8191)], Uint8Array.of(1)),
      (err: unknown) => err instanceof ConstraintError,
    );
    await storage.save(["sibling"], Uint8Array.of(2));
    assert.deepEqual(await storage.load(["sibling"]), Uint8Array.of(2));
  } finally {
    await storage.close();
  }
});

test("close twice resolves and later calls reject ClosedError", async () => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  const storage = kvStorage(db);
  await storage.close();
  await storage.close();
  await assert.rejects(
    () => storage.load(["a"]),
    (err: unknown) => err instanceof ClosedError,
  );
  await assert.rejects(
    () => storage.save(["a"], Uint8Array.of(1)),
    (err: unknown) => err instanceof ClosedError,
  );
});

test("second handle misses a save until it syncs", async () => {
  const name = dbName();
  const a = await openHarnessDb({ name, forceMemory: true });
  const b = await openHarnessDb({ name, forceMemory: true });
  const storageA = kvStorage(a);
  const storageB = kvStorage(b);
  try {
    await storageA.save(["doc", "snapshot", "h"], Uint8Array.of(3));
    assert.deepEqual(await storageB.loadRange(["doc"]), []);
    await b.sync();
    const seen = await storageB.loadRange(["doc"]);
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0]?.key, ["doc", "snapshot", "h"]);
    assert.deepEqual(seen[0]?.data, Uint8Array.of(3));
  } finally {
    await storageA.close();
    await storageB.close();
  }
});

test("a load's incremental read sees the state its snapshot read saw, while another tab compacts", async () => {
  const name = dbName();
  const a = await openHarnessDb({ name, forceMemory: true, writerId: "tab-a" });
  const b = await openHarnessDb({ name, forceMemory: true, writerId: "tab-b" });
  const storageA = kvStorage(a);
  await storageA.save(["doc", "snapshot", "s1"], Uint8Array.of(1));
  await storageA.save(["doc", "incremental", "i1"], Uint8Array.of(2));
  await b.sync();

  let scanning!: () => void;
  const scanned = new Promise<void>((resolve) => (scanning = resolve));
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const incremental = encodeKey(["doc", "incremental"]);
  // Tab B's scan of the incrementals waits for tab A's compaction, as a slow read would.
  const slow = <T extends object>(source: T): T =>
    new Proxy(source, {
      get(target, key) {
        const value = Reflect.get(target, key, target) as (...args: never[]) => unknown;
        if (key === "view") return (body: (snap: object) => unknown) => value.call(target, ((snap: object) => body(slow(snap))) as never);
        if (key !== "range") return typeof value === "function" ? value.bind(target) : value;
        return (range: { start?: Uint8Array }) =>
          range.start && bytesStartWith(range.start, incremental)
            ? (async function* () {
                scanning();
                await released;
                yield* value.call(target, range as never) as AsyncIterable<unknown>;
              })()
            : value.call(target, range as never);
      },
    });
  const storageB = kvStorage(slow(b));
  try {
    const snapshots = storageB.loadRange(["doc", "snapshot"]);
    await Promise.race([scanned, snapshots]);
    await storageA.save(["doc", "snapshot", "s2"], Uint8Array.of(3));
    await storageA.remove(["doc", "snapshot", "s1"]);
    await storageA.remove(["doc", "incremental", "i1"]);
    await b.sync();
    release();
    assert.deepEqual((await snapshots).map((c) => c.key), [["doc", "snapshot", "s1"]]);
    assert.deepEqual((await storageB.loadRange(["doc", "incremental"])).map((c) => c.key), [["doc", "incremental", "i1"]]);
    assert.deepEqual((await storageB.loadRange(["doc"])).map((c) => c.key), [["doc", "snapshot", "s2"]], "a later read sees the compaction");
  } finally {
    await storageA.close();
    await storageB.close();
  }
});

test("a save that resolves while the snapshot read runs reaches the incremental read after it", async () => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  let scanning!: () => void;
  const scanned = new Promise<void>((resolve) => (scanning = resolve));
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const incremental = encodeKey(["doc", "incremental"]);
  // The view is pinned when the snapshot read starts; its scan of the incrementals waits, as a slow read would.
  const slowView = new Proxy(db, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as (...args: never[]) => unknown;
      if (key !== "view") return typeof value === "function" ? value.bind(target) : value;
      return (body: (snap: object) => unknown) =>
        target.view((snap) =>
          body(
            new Proxy(snap, {
              get(s, k) {
                const v = Reflect.get(s, k, s) as (...args: never[]) => unknown;
                if (k !== "range") return typeof v === "function" ? v.bind(s) : v;
                return (range: { start?: Uint8Array }) =>
                  range.start && bytesStartWith(range.start, incremental)
                    ? (async function* () {
                        scanning();
                        await released;
                        yield* v.call(s, range as never) as AsyncIterable<unknown>;
                      })()
                    : v.call(s, range as never);
              },
            }),
          ),
        );
    },
  });
  const storage = kvStorage(slowView);
  try {
    await storage.save(["doc", "incremental", "i1"], Uint8Array.of(1));
    const snapshots = storage.loadRange(["doc", "snapshot"]);
    await scanned;
    await storage.save(["doc", "incremental", "i2"], Uint8Array.of(2));
    release();
    await snapshots;
    const keys = (await storage.loadRange(["doc", "incremental"])).map((c) => c.key);
    assert.deepEqual(keys, [
      ["doc", "incremental", "i1"],
      ["doc", "incremental", "i2"],
    ]);
  } finally {
    release();
    await storage.close();
  }
});

test("a second snapshot read does not hand on the first one's incrementals from before a save", async () => {
  const db = await openHarnessDb({ name: dbName(), forceMemory: true });
  const gates: (() => void)[] = [];
  // Each view lands only when the test lets it go, after its snapshot was taken.
  const gated = new Proxy(db, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as (...args: never[]) => unknown;
      if (key !== "view") return typeof value === "function" ? value.bind(target) : value;
      return (body: (snap: object) => unknown) =>
        value.call(target, (async (snap: object) => {
          const out = await body(snap);
          await new Promise<void>((resolve) => gates.push(resolve));
          return out;
        }) as never);
    },
  });
  const storage = kvStorage(gated);
  const turn = () => new Promise((resolve) => setTimeout(resolve, 5));
  try {
    const first = storage.loadRange(["doc", "snapshot"]);
    await turn();
    await storage.save(["doc", "incremental", "i1"], Uint8Array.of(1));
    const second = storage.loadRange(["doc", "snapshot"]);
    await turn();
    gates.shift()!();
    await first;
    assert.deepEqual((await storage.loadRange(["doc", "incremental"])).map((c) => c.key), [["doc", "incremental", "i1"]]);
    gates.shift()!();
    await second;
  } finally {
    await storage.close();
  }
});

test("an incremental read in a later task than the snapshot read sees the writes between them", async () => {
  const storage = kvStorage(await openHarnessDb({ name: dbName(), forceMemory: true }));
  try {
    await storage.save(["doc", "incremental", "i1"], Uint8Array.of(1));
    assert.deepEqual(await storage.loadRange(["doc", "snapshot"]), []);
    await storage.save(["doc", "incremental", "i2"], Uint8Array.of(2));
    const keys = (await storage.loadRange(["doc", "incremental"])).map((c) => c.key);
    assert.deepEqual(keys, [
      ["doc", "incremental", "i1"],
      ["doc", "incremental", "i2"],
    ]);
  } finally {
    await storage.close();
  }
});

function compareKeys(a: readonly string[], b: readonly string[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  }
  return a.length - b.length;
}
