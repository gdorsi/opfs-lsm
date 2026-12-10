/**
 * Whether IndexedDB and OPFS calls slow each other in a fresh tab, as a kv open overlaps them.
 *
 *   node bench/probes/open-contention.ts [--rounds 20] [--wait 1000]
 *
 * Each round opens three fresh tabs in a rotating order. One walks the OPFS folders of a database the way an open
 * does (root, `opfs-lsm`, the database, `m`, a listing, a file read). One opens an IndexedDB database and reads four
 * keys, then two, in two transactions. One starts both at once. The probe prints the median time of each part alone
 * and together.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { launchChrome } from "../driver/chrome.ts";
import { serve } from "../driver/serve.ts";

const PAGE = `<!doctype html><meta charset="utf-8"><script type="module">
const since = (from) => performance.now() - from;
const request = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
async function walk(from) {
  const root = await navigator.storage.getDirectory();
  const top = await root.getDirectoryHandle("opfs-lsm", { create: true });
  const db = await top.getDirectoryHandle("probe", { create: true });
  const m = await db.getDirectoryHandle("m", { create: true });
  const names = [];
  for await (const [name] of m.entries()) names.push(name);
  const file = await (await m.getFileHandle(names[0] ?? "0.mft", { create: true })).getFile();
  await file.arrayBuffer();
  return since(from);
}
async function idb(from) {
  const open = indexedDB.open("probe-contention", 1);
  open.onupgradeneeded = () => open.result.createObjectStore("meta");
  const db = await request(open);
  const first = db.transaction("meta", "readonly").objectStore("meta");
  await Promise.all(["a", "b", "c", "d"].map((key) => request(first.get(key))));
  const second = db.transaction("meta", "readonly").objectStore("meta");
  await Promise.all(["a", "b"].map((key) => request(second.get(key))));
  db.close();
  return since(from);
}
window.prepare = async () => {
  const m = await (await (await (await navigator.storage.getDirectory()).getDirectoryHandle("opfs-lsm", { create: true })).getDirectoryHandle("probe", { create: true })).getDirectoryHandle("m", { create: true });
  const writable = await (await m.getFileHandle("0000000000000010.mft", { create: true })).createWritable();
  await writable.write(new Uint8Array(4096));
  await writable.close();
  const open = indexedDB.open("probe-contention", 1);
  open.onupgradeneeded = () => open.result.createObjectStore("meta");
  const db = await request(open);
  const tx = db.transaction("meta", "readwrite");
  for (const key of ["a", "b", "c", "d"]) tx.objectStore("meta").put(new Uint8Array(64), key);
  await new Promise((resolve) => (tx.oncomplete = resolve));
  db.close();
};
window.run = async (mode) => {
  const from = performance.now();
  if (mode === "opfs") return { opfs: await walk(from) };
  if (mode === "idb") return { idb: await idb(from) };
  const [opfs, store] = await Promise.all([walk(from), idb(from)]);
  return { opfs, idb: store };
};
window.ready = true;
</script>`;

const { values } = parseArgs({ options: { rounds: { type: "string", default: "20" }, wait: { type: "string", default: "1000" } } });
const rounds = Number(values.rounds);
const wait = Number(values.wait);

const root = mkdtempSync(path.join(tmpdir(), "open-contention-"));
writeFileSync(path.join(root, "index.html"), PAGE);
const server = await serve({ "/": root, "/data/": root });
const chrome = await launchChrome({ headless: true, onProgress: () => {}, instrument: false });
const READY = `new Promise((resolve) => { const timer = setInterval(() => { if (window.ready) { clearInterval(timer); resolve(1); } }, 5); })`;

async function inTab<T>(call: string): Promise<T> {
  const tab = await chrome.openTab(`${server.origin}/index.html`);
  try {
    await tab.evaluate(READY, 30_000);
    return await tab.evaluate<T>(call, 60_000);
  } finally {
    await tab.close();
  }
}

const median = (xs: readonly number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const ms = (x: number) => x.toFixed(2);

try {
  await inTab("window.prepare()");
  const modes = ["opfs", "idb", "both"] as const;
  const times = { opfs: [] as number[], idb: [] as number[], bothOpfs: [] as number[], bothIdb: [] as number[] };
  for (let round = 0; round < rounds; round++) {
    for (let k = 0; k < modes.length; k++) {
      const mode = modes[(k + round) % modes.length]!;
      await sleep(wait);
      const r = await inTab<{ opfs?: number; idb?: number }>(`window.run(${JSON.stringify(mode)})`);
      if (mode === "opfs") times.opfs.push(r.opfs!);
      else if (mode === "idb") times.idb.push(r.idb!);
      else {
        times.bothOpfs.push(r.opfs!);
        times.bothIdb.push(r.idb!);
      }
    }
  }
  console.log(`OPFS walk: alone ${ms(median(times.opfs))} ms, beside IndexedDB ${ms(median(times.bothOpfs))} ms`);
  console.log(`IndexedDB open and reads: alone ${ms(median(times.idb))} ms, beside OPFS ${ms(median(times.bothIdb))} ms`);
  console.log(`${rounds} rounds, medians, ${chrome.version}`);
} finally {
  await chrome.close();
  await server.close();
  rmSync(root, { recursive: true, force: true });
}
