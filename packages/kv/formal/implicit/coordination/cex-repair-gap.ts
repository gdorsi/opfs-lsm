/**
 * Counterexample to the `changes()` contract (src/changes.ts, `ChangeEvent`):
 * "for every seq a handle applies, its listeners get exactly one `append`
 * with that seq, or one `gap` whose `through` covers it, in increasing seq
 * order".
 *
 * After a repair, `advance` (src/db.ts) pushes a `gap` even when the
 * memtable did not jump (`this.mem.advanceTo(through) || this.repaired`),
 * with `through` at the handle's `appliedThrough`. A handle that announced
 * an `append` for its last seq then hears a `gap` with that same seq: the
 * seq gets two events and the order is not increasing.
 *
 * Run: pnpm --filter @opfs-lsm/kv exec tsx formal/implicit/coordination/cex-repair-gap.ts
 * Exits 1 while the bug exists, 0 once a repair's event is ordered.
 *
 * Sequence: tab A puts (append 1). Tab B puts seq 2 and flushes
 * (generation 1 holds seqs 1 and 2). A has heard neither: here it opened with
 * no BroadcastChannel, so B's row and the flush's `ingest` message never
 * reach it; with the channel the same holds in the window before A handles
 * them. Generation 1's manifest and run go missing (DevTools, a partial clear
 * of site data). A syncs: it is behind, the load fails, the retries hold the
 * reclaim lock and ask for a repair, the host records generation 0 (the WAL
 * still holds seqs 1 and 2), and A, already on generation 0, advances with no
 * jump. A hears `append 1, gap 1, append 2`.
 * A lost run with its manifest kept is corruption by design (recover.ts):
 * the sync throws `CorruptDatabaseError` and nothing is announced.
 */
import { bytes, deleteWal, turns } from "./support/env.js";
import { fakeOpfs, type FakeDir } from "../../../tests/fake-opfs.js";
import type { ChangeEvent, Db } from "../../../src/index.js";
import { createLocalIngestClient, EngineHost } from "../../../src/host/engine-host.js";
import { findBrowserFs } from "../../../src/opfs/browser-fs.js";
import { openDbWith } from "../../../src/harness.js";
import { ingest } from "../../../src/testing.js";

const root: FakeDir = fakeOpfs();
Object.defineProperty(navigator, "storage", { value: { getDirectory: async () => root }, configurable: true });
(globalThis as { Worker?: unknown }).Worker = class {};

const host = new EngineHost((name) => findBrowserFs(name));
const name = "cex-repair-gap";
const open = (writerId: string): Promise<Db> => openDbWith({ name, writerId, ingest: createLocalIngestClient(host), rowPostMs: 0 });

await deleteWal(name);
const g = globalThis as { BroadcastChannel?: unknown };
const channel = g.BroadcastChannel;
g.BroadcastChannel = undefined;
const a = await open("a");
g.BroadcastChannel = channel;
const b = await open("b");

const feed: ChangeEvent[] = [];
a.changes((e) => feed.push(e));
const show = () => feed.map((e) => (e.kind === "append" ? `append ${e.seq}` : e.kind === "gap" ? `gap ${e.through}` : e.kind)).join(", ");

await a.put(bytes("a"), bytes("1"));
await b.sync();
await b.put(bytes("c"), bytes("2"));
await ingest(b);
const lsm = await (root as unknown as FileSystemDirectoryHandle).getDirectoryHandle("opfs-lsm");
const folder = (await lsm.getDirectoryHandle(name)) as unknown as FakeDir;
const l0 = (await folder.getDirectoryHandle("l0")) as unknown as FakeDir;
const lost: string[] = [];
for await (const [file] of l0.entries()) lost.push(file);
for (const file of lost) await l0.removeEntry(file);
const m = (await folder.getDirectoryHandle("m")) as unknown as FakeDir;
for await (const [file] of m.entries()) lost.push(`m/${file}`);
for (const file of lost) if (file.startsWith("m/")) await m.removeEntry(file.slice(2));

const quiet = console.error;
console.error = () => undefined;
let synced = "ok";
await a.sync().catch((err: unknown) => (synced = String(err)));
await turns(10);
const applied = await a.view((snap) => snap.seq).catch(() => undefined);
console.error = quiet;
await a.close().catch(() => undefined);
await b.close().catch(() => undefined);

const before = show();
if (!lost.some((f) => f.startsWith("m/")) || !lost.some((f) => !f.startsWith("m/"))) {
  console.error(`setup failed: the flush left no run or no manifest to lose (${lost.join(", ")}); feed [${before}]`);
  process.exit(2);
}
let prev = 0;
for (const e of feed) {
  if (e.kind === "closed") continue;
  const at = e.kind === "append" ? e.seq : e.through;
  if (at <= prev) {
    console.error(`COUNTEREXAMPLE changes() order: A heard [${before}]`);
    console.error(`  ${e.kind} ${at} came after an event at seq ${prev}; the contract says one event per seq, in increasing order`);
    console.error(`  lost run files ${lost.join(", ")}; A's sync: ${synced}; A applied through ${applied}`);
    process.exit(1);
  }
  prev = at;
}
console.log(`ordered: A heard [${before}] (sync: ${synced}, applied through ${applied}, lost ${lost.join(", ")})`);
process.exit(0);
