import { afterEach, describe, expect, it } from "vitest";
import {
  openHarnessDb,
  ingest,
  MeteredHost,
  MemoryFs,
  createLocalIngestClient,
} from "../../src/testing.js";
import { publishGeneration } from "../../src/host/publish.js";
import { loadGeneration } from "../../src/store/generation.js";
import { checkDatabase, deleteWal, walMeta, walStore } from "./check-database.js";
import { asGeneration } from "../../src/seq.js";

const utf = (s: string) => new TextEncoder().encode(s);
const NAME = "check-db";

afterEach(() => deleteWal(NAME));

/** Four flushes so one compaction ran, then a tail left in the WAL. */
async function seeded() {
  const fs = new MemoryFs();
  const host = new MeteredHost(() => fs, { maxWalBytes: 1 << 30 });
  const db = await openHarnessDb({
    name: NAME,
    fs,
    ingest: createLocalIngestClient(host),
  });
  for (let i = 0; i < 5; i++) {
    await db.put(utf(`k${i}`), utf(`v${i}`));
    await db.put(utf(`k${i + 1}`), utf(`w${i}`));
    if (i === 2) await db.delete(utf("k0"));
    await ingest(db);
  }
  await db.put(utf("tail"), utf("t"));
  await db.close();
  return { fs, host };
}

async function recordedGeneration(): Promise<number> {
  return (await walMeta(NAME)).generation!;
}

describe("checkDatabase", () => {
  it("passes a healthy database and folds its state", async () => {
    const { fs } = await seeded();
    const report = await checkDatabase(fs, NAME);
    expect(report.problems).toEqual([]);
    expect(report.head).toBe(12);
    expect(report.ingestedThrough).toBe(11);
    expect(report.runs.some((p) => p.startsWith("l4/"))).toBe(true);
    expect(report.state.map((e) => new TextDecoder().decode(e.key))).toEqual([
      "k1", "k2", "k3", "k4", "k5", "tail",
    ]);
    expect(report.orphans).toEqual([]);
  });

  it("reports a run whose bytes changed", async () => {
    const { fs } = await seeded();
    const meta = await loadGeneration(fs, asGeneration(await recordedGeneration()));
    const path = meta!.runs[0]!.path;
    const bytes = (await fs.read(path, 0, Infinity))!;
    bytes[0] = bytes[0]! ^ 0xff;
    const w = await fs.create(path);
    await w.write(bytes);
    await w.finish();
    const report = await checkDatabase(fs, NAME);
    expect(report.problems.join("\n")).toMatch(new RegExp(`${path}.*crc`));
  });

  it("reports a listed run that is gone", async () => {
    const { fs } = await seeded();
    const meta = await loadGeneration(fs, asGeneration(await recordedGeneration()));
    await fs.remove(meta!.runs[0]!.path);
    expect((await checkDatabase(fs, NAME)).problems.join("\n")).toMatch(/missing/);
  });

  it("reports L0 runs listed oldest first", async () => {
    const { fs } = await seeded();
    const generation = await recordedGeneration();
    const meta = (await loadGeneration(fs, asGeneration(generation)))!;
    // One L0 run after compaction; flush another so there are two.
    const db = await openHarnessDb({ name: NAME, fs, ingest: createLocalIngestClient(new MeteredHost(() => fs)) });
    await db.put(utf("k5"), utf("newest"));
    await ingest(db);
    await db.close();
    const g2 = await recordedGeneration();
    const m2 = (await loadGeneration(fs, asGeneration(g2)))!;
    const l0 = m2.runs.filter((r) => r.path.startsWith("l0/"));
    expect(l0).toHaveLength(2);
    await publishGeneration(fs, { ...m2, runs: [l0[1]!, l0[0]!, ...m2.runs.slice(2)] });
    const problems = (await checkDatabase(fs, NAME)).problems.join("\n");
    expect(problems).toMatch(/L0 .* not newest first/);
    expect(problems).toMatch(/k5.*: seq 13 in l0\/12-13.sst under a newer seq 11/);
    expect(meta.generation).toBeLessThan(g2);
  });

  it("reports overlapping runs in one level", async () => {
    const { fs } = await seeded();
    const generation = await recordedGeneration();
    const meta = (await loadGeneration(fs, asGeneration(generation)))!;
    const l4 = meta.runs.find((r) => r.path.startsWith("l4/"))!;
    await publishGeneration(fs, { ...meta, runs: [...meta.runs, l4] });
    expect((await checkDatabase(fs, NAME)).problems.join("\n")).toMatch(/L4 runs overlap/);
  });

  it("reports a gap in the WAL", async () => {
    const { fs } = await seeded();
    const db = await openHarnessDb({ name: NAME, fs, ingest: createLocalIngestClient(new MeteredHost(() => fs)) });
    await db.put(utf("x"), utf("1"));
    await db.put(utf("y"), utf("2"));
    await db.close();
    await walStore(NAME, "readwrite", (wal) => wal.delete(13));
    expect((await checkDatabase(fs, NAME)).problems.join("\n")).toMatch(/wal keys/);
  });

  it("reports a run seq past ingestedThrough", async () => {
    const { fs } = await seeded();
    await walStore(NAME, "readwrite", (_wal, meta) => meta.put(3, "ingestedThrough"));
    expect((await checkDatabase(fs, NAME)).problems.join("\n")).toMatch(/past ingestedThrough 3/);
  });

  it("counts files no manifest lists as orphans, not problems", async () => {
    const { fs } = await seeded();
    const w = await fs.create("l0/99-99.sst");
    await w.write(utf("junk"));
    await w.finish();
    const report = await checkDatabase(fs, NAME);
    expect(report.problems).toEqual([]);
    expect(report.orphans).toEqual(["l0/99-99.sst"]);
  });
});
