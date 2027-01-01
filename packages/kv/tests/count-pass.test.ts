import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { asSeq } from "../src/seq.js";
import { untilHit } from "../src/store/cursor.js";
import { encodeRun } from "../src/store/engine.js";
import { decodeGeneration } from "../src/store/generation.js";
import { NO_MARKS } from "../src/store/marks.js";
import { Memtable } from "../src/store/memtable.js";
import { PageCache } from "../src/store/page-cache.js";
import { countOf, RunLevel } from "../src/store/read.js";
import { decodeIndex, type SstEntry } from "../src/store/sst.js";
import type { RunFile } from "../src/store/sst-reader.js";
import { ingest, MemoryFs, openHarnessDb, readStats, settle } from "../src/testing.js";
import { scanStep } from "../src/view.js";
import { bytesFile, noLarge, readerOf } from "./runs.js";
import type { Db } from "../src/index.js";

/*
 * `count` and `offset` pass entries they do not read. These check them
 * against a model, over the layouts where a wrong pass would show: long
 * stretches in one run, and newer writes over them in other runs and in the
 * memtable.
 */

const KEYS = 3_000;
/** Keys from `KEYS` to here are only in the later writes, so one run can hold a stretch of them alone. */
const ALL_KEYS = 4_500;
const key = (i: number) => {
  const k = new Uint8Array(12).fill(0x6b);
  new DataView(k.buffer).setUint32(8, i);
  return k;
};
const numberOf = (k: Uint8Array) => new DataView(k.buffer, k.byteOffset).getUint32(8);
/** Long enough that `KEYS` of them take several blocks. */
const value = (tag: number) => new Uint8Array(60).fill(tag);

let opened = 0;
let db: Db | undefined;
afterEach(() => db?.close());

type Write = { readonly at: readonly number[]; readonly kind: "put" | "del" };

async function write(to: Db, model: Set<number>, { at, kind }: Write): Promise<void> {
  await to.batch((tx) => {
    for (const i of at) {
      if (kind === "put") tx.put(key(i), value(2));
      else tx.delete(key(i));
    }
  });
  for (const i of at) if (kind === "put") model.add(i);
    else model.delete(i);
}

/** Every even key, merged to one level. */
async function filled(): Promise<[Db, Set<number>]> {
  await db?.close();
  db = await openHarnessDb({ name: `count-pass-${++opened}`, forceMemory: true, maxWalBytes: 1 << 30 });
  const model = new Set<number>();
  await write(db, model, { at: Array.from({ length: KEYS / 2 }, (_, i) => 2 * i), kind: "put" });
  await settle(db);
  return [db, model];
}

type Asked = { from: number; to: number; offset?: number; limit?: number | undefined; reverse: boolean };

/** The count of a range, and the first 20 keys of it. */
async function answer(on: Db, { from, to, offset = 0, limit = Infinity, reverse }: Asked): Promise<[number, number[]]> {
  const range = { start: key(from), endExclusive: key(to), offset, reverse };
  const keys: number[] = [];
  for await (const e of on.range({ ...range, limit: Math.min(limit, 20) })) keys.push(numberOf(e.key));
  return [await on.count({ ...range, limit }), keys];
}

function want(model: ReadonlySet<number>, { from, to, offset = 0, limit = Infinity, reverse }: Asked): [number, number[]] {
  const inside = [...model].filter((i) => i >= from && i < to).sort((a, b) => (reverse ? b - a : a - b));
  const page = inside.slice(offset, offset + limit);
  return [page.length, page.slice(0, 20)];
}

const askedArb: fc.Arbitrary<Asked> = fc.record({
  from: fc.nat(ALL_KEYS),
  to: fc.nat(ALL_KEYS + 10),
  offset: fc.oneof(fc.nat(40), fc.nat(KEYS)),
  limit: fc.option(fc.oneof(fc.nat(60), fc.nat(KEYS)), { nil: undefined }),
  reverse: fc.boolean(),
});

/** Keys scattered over the store, or a stretch of neighbours. */
const atArb = fc.oneof(
  fc.uniqueArray(fc.nat(ALL_KEYS - 1), { minLength: 1, maxLength: 60 }),
  fc.record({ from: fc.nat(ALL_KEYS - 1), length: fc.integer({ min: 1, max: 900 }), step: fc.integer({ min: 1, max: 5 }) }).map(({ from, length, step }) => Array.from({ length }, (_, i) => (from + i * step) % ALL_KEYS)),
);
const writesArb = fc.array(fc.record({ at: atArb, kind: fc.constantFrom("put" as const, "del" as const), flush: fc.boolean() }), { maxLength: 5 });

describe("count and offset over many entries", () => {
  it("agree with a model, whatever later runs and the memtable hold", async () => {
    await fc.assert(
      fc.asyncProperty(writesArb, fc.array(askedArb, { minLength: 12, maxLength: 12 }), async (writes, asked) => {
        const [on, model] = await filled();
        for (const w of writes) {
          await write(on, model, w);
          if (w.flush) await ingest(on);
        }
        for (const a of asked) expect(await answer(on, a)).toEqual(want(model, a));
      }),
      { numRuns: 60 },
    );
  }, 30_000);

  it("see one newer delete wherever it is, the first and the last key of a block included", async () => {
    const [on, model] = await filled();
    for (let i = 0; i < KEYS; i += 2) {
      await write(on, model, { at: [i], kind: "del" });
      expect([i, await on.count(), await on.count({ reverse: true })]).toEqual([i, KEYS / 2 - 1, KEYS / 2 - 1]);
      await write(on, model, { at: [i], kind: "put" });
    }
  });

  it("pass deletes that only one run holds without counting them", async () => {
    const [on, model] = await filled();
    const alone = Array.from({ length: 900 }, (_, i) => KEYS + i);
    await write(on, model, { at: alone, kind: "put" });
    await write(on, model, { at: alone.filter((i) => i % 3 === 0), kind: "del" });
    await ingest(on);
    for (const reverse of [false, true]) {
      for (const a of [{ from: 0, to: ALL_KEYS, reverse }, { from: 0, to: ALL_KEYS, offset: 400, limit: 1_300, reverse }]) expect(await answer(on, a)).toEqual(want(model, a));
    }
  });

  it("count what a range delete leaves", async () => {
    const [on, model] = await filled();
    await on.batch((tx) => tx.deleteRange({ start: key(500), endExclusive: key(1_501) }));
    for (let i = 500; i < 1_501; i++) model.delete(i);
    await write(on, model, { at: [700, 701, 1_000], kind: "put" });
    for (const flushed of [false, true]) {
      if (flushed) await ingest(on);
      for (const reverse of [false, true]) {
        for (const a of [{ from: 0, to: KEYS, reverse }, { from: 100, to: KEYS, offset: 230, limit: 40, reverse }]) expect(await answer(on, a)).toEqual(want(model, a));
      }
    }
  });

  it("read no block that lies whole inside the range", async () => {
    const name = `count-pass-${++opened}`;
    const writer = await openHarnessDb({ name, forceMemory: true });
    const N = 60_000;
    for (let from = 0; from < N; from += 5_000) await writer.batch((tx) => Array.from({ length: 5_000 }, (_, i) => tx.put(key(from + i), value(1))));
    await settle(writer);
    await writer.close();
    // Several MB in blocks of 32 KiB.
    const readBy = async (use: (cold: Db) => Promise<void>) => {
      const cold = await openHarnessDb({ name, forceMemory: true });
      const bytes = async () => Object.entries((await readStats(cold)).tab.fs!.read).reduce((n, [dir, r]) => (dir.startsWith("l") ? n + r.bytes : n), 0);
      const before = await bytes();
      await use(cold);
      const read = (await bytes()) - before;
      await cold.close();
      return read;
    };
    const all = await readBy(async (cold) => {
      let n = 0;
      for await (const _ of cold.range()) n++;
      expect(n).toBe(N);
    });
    expect(all).toBeGreaterThan(4_000_000);
    for (const reverse of [false, true]) {
      expect(await readBy(async (cold) => expect(await cold.count({ reverse })).toBe(N))).toBeLessThan(all / 10);
      const deep = await readBy(async (cold) => {
        const got: number[] = [];
        for await (const e of cold.range({ offset: N - 10, reverse })) got.push(numberOf(e.key));
        expect(got).toEqual(Array.from({ length: 10 }, (_, i) => (reverse ? 9 - i : N - 10 + i)));
      });
      expect(deep).toBeLessThan(all / 10);
    }
  });

  it.each([
    ["one newer key among the first of a block", 500, 1, 0, () => 1],
    ["one newer key in the middle of a block", 500, 1, 0, (n: number) => n >> 1],
    ["one newer key among the last of a block", 500, 1, 0, (n: number) => n - 3],
    ["newer keys that are neighbours", 500, 3, 0, (n: number) => n >> 1],
    ["a newer key where a block holds few entries", 8_000, 1, 0, (n: number) => n >> 1],
    ["sparse newer keys after one in each of 10 blocks", 500, 1, 10, (n: number) => n >> 1],
  ])("read only the blocks around %s", async (_, bytes, neighbours, dense, at) => {
    const fs = new MemoryFs();
    const name = `count-pass-${++opened}`;
    const writer = await openHarnessDb({ name, fs });
    const N = 9_000_000 / bytes;
    for (let from = 0; from < N; from += 250) {
      await writer.batch((tx) => Array.from({ length: Math.min(250, N - from) }, (_, i) => tx.put(key(4 * (from + i)), new Uint8Array(bytes))));
    }
    await settle(writer);
    const manifest = (await fs.read(fs.publishedPaths().findLast((p) => p.endsWith(".mft"))!, 0, Infinity))!;
    const puts = decodeGeneration(manifest).runs.flatMap((run) => [...decodeIndex(run.index, run.bytes).puts]);
    let first = 0;
    let places = 0;
    await writer.batch((tx) => {
      for (const [b, n] of puts.entries()) {
        if (b % 12 === 6 || b < dense || b >= puts.length - dense) {
          for (let i = 1; i <= neighbours; i++) tx.put(key(4 * (first + at(n)) + i), value(3));
          places++;
        }
        first += n;
      }
    });
    await writer.close();
    expect(puts.length).toBeGreaterThan(250);

    for (const reverse of [false, true]) {
      const cold = await openHarnessDb({ name, fs });
      const reads = async () => Object.entries((await readStats(cold)).tab.fs!.read).reduce((n, [dir, r]) => (dir.startsWith("l") ? n + r.bytes : n), 0);
      const before = await reads();
      expect(await cold.count({ reverse })).toBe(N + neighbours * places);
      // The block of the key, and the ones on either side. Where a block holds 4 entries, one more.
      expect(((await reads()) - before) / (32 << 10)).toBeLessThan((bytes > 1_000 ? 4 : 3) * (places + 1));
      await cold.close();
    }
  });

  it("read many blocks at once where a newer key falls in every second one", async () => {
    const N = 12_800;
    const row = (i: number, size: number): SstEntry => ({ kind: "put", key: key(i), value: new Uint8Array(size), seq: asSeq(1) });
    const old = await encodeRun(Array.from({ length: N }, (_, i) => row(2 * i, 1_000)));
    const newer = await encodeRun(Array.from({ length: 190 }, (_, i) => row(2 * (66 * i + 33) + 1, 1)));
    for (const reverse of [false, true]) {
      let pending = 0;
      // Reads that began while no other was on its way.
      let rounds = 0;
      const file: RunFile = {
        size: old.body.byteLength,
        async read(offset, length) {
          if (pending++ === 0) rounds++;
          await new Promise((r) => setTimeout(r, 0));
          pending--;
          return old.body.slice(offset, offset + length);
        },
      };
      const levels = [readerOf(bytesFile(newer.body), newer.end), readerOf(file, old.end)].map((run) => new RunLevel([run]));
      expect(await countOf(scanStep(new Memtable(noLarge), levels, NO_MARKS, { reverse }, true))).toBe(N + 190);
      expect(rounds).toBeLessThan(40);
    }
  });


  it("let go of the blocks an offset went over", async () => {
    const MiB = 1 << 20;
    const N = 12_800;
    const row = (i: number, size: number): SstEntry => ({ kind: "put", key: key(i), value: new Uint8Array(size), seq: asSeq(1) });
    // One run of about 400 blocks, and one with a newer key every 4 blocks.
    const old = await encodeRun(Array.from({ length: N }, (_, i) => row(i, 1_000)));
    const newer = await encodeRun(Array.from({ length: N / 128 - 1 }, (_, i) => row(128 * (i + 1), 1)));
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    for (const reverse of [false, true]) {
      const buffers: WeakRef<Uint8Array>[] = [];
      const file: RunFile = {
        size: old.body.byteLength,
        async read(offset, length) {
          const bytes = old.body.slice(offset, offset + length);
          buffers.push(new WeakRef(bytes));
          return bytes;
        },
      };
      const levels = [readerOf(bytesFile(newer.body), newer.end), readerOf(file, old.end, new PageCache(MiB))].map((run) => new RunLevel([run]));
      const step = scanStep(new Memtable(noLarge), levels, NO_MARKS, { offset: N - 10, reverse });
      const e = (await untilHit(step))!;
      expect(numberOf(e.key)).toBe(reverse ? 9 : N - 10);
      await new Promise((r) => setTimeout(r, 0));
      gc();
      expect(buffers.length).toBeGreaterThan(150);
      // The cache holds 32 blocks. The scan is still open and holds the few around its place.
      expect(buffers.filter((b) => b.deref()).length).toBeLessThan(40);
      expect(await untilHit(step)).toBeDefined();
    }
  });
});
