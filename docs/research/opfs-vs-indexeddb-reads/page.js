// The reads and writes timed by run.mjs, in a random order. 512 values of each size, every read checked for its length.
const BATCHES = 30,
  PER = 200,
  S = 32768,
  N = 512,
  SIZE = S * N;
const p = (r) =>
  new Promise((a, b) => {
    r.onsuccess = () => a(r.result);
    r.onerror = () => b(r.error);
  });
const check = (b, n) => {
  const l = b.byteLength;
  if (l !== n) throw new Error("len " + l + " want " + n);
};
async function seq(f, per = PER, batches = BATCHES) {
  for (let i = 0; i < per; i++) await f((Math.random() * N) | 0);
  const m = [];
  for (let b = 0; b < batches; b++) {
    const t = performance.now();
    for (let i = 0; i < per; i++) await f((Math.random() * N) | 0);
    m.push(((performance.now() - t) / per) * 1000);
  }
  m.sort((a, b) => a - b);
  return +m[m.length >> 1].toFixed(1);
}
async function par(f) {
  const m = [];
  for (let b = 0; b < BATCHES + 3; b++) {
    const ks = Array.from({ length: PER }, () => (Math.random() * N) | 0);
    const t = performance.now();
    await f(ks);
    if (b > 2) m.push(((performance.now() - t) / PER) * 1000);
  }
  m.sort((a, b) => a - b);
  return +m[m.length >> 1].toFixed(1);
}
window.run = async () => {
  const root = await navigator.storage.getDirectory();
  const data = new Uint8Array(SIZE);
  for (let i = 0; i < SIZE; i += 65536) crypto.getRandomValues(data.subarray(i, i + 65536));
  const fh = await root.getFileHandle("p.bin", { create: true });
  const w = await fh.createWritable();
  await w.write(data);
  await w.close();
  const file = await fh.getFile();
  const o = indexedDB.open("p", 1);
  o.onupgradeneeded = () => {
    o.result.createObjectStore("big");
    o.result.createObjectStore("small");
    o.result.createObjectStore("w");
  };
  const db = await p(o);
  const tx = db.transaction(["big", "small"], "readwrite");
  for (let i = 0; i < N; i++) {
    tx.objectStore("big").put(data.slice(i * S, i * S + S), i);
    tx.objectStore("small").put(data.slice(i * S, i * S + 100), i);
  }
  await new Promise((a, b) => {
    tx.oncomplete = a;
    tx.onabort = () => b(tx.error);
  });
  const get = (s, k) => p(db.transaction(s).objectStore(s).get(k));
  const rows = {};
  const tests = [
    ["read 32KiB one at a time: OPFS async", () => seq(async (k) => check(await file.slice(k * S, k * S + S).arrayBuffer(), S))],
    ["read 32KiB one at a time: IDB, tx per get", () => seq(async (k) => check(await get("big", k), S))],
    ["read 100B one at a time: OPFS async", () => seq(async (k) => check(await file.slice(k * S, k * S + 100).arrayBuffer(), 100))],
    ["read 100B one at a time: IDB, tx per get", () => seq(async (k) => check(await get("small", k), 100))],
    [
      "read 32KiB 200 at once: OPFS async",
      () => par((ks) => Promise.all(ks.map(async (k) => check(await file.slice(k * S, k * S + S).arrayBuffer(), S)))),
    ],
    [
      "read 32KiB 200 at once: IDB, one tx",
      () =>
        par((ks) => {
          const s = db.transaction("big").objectStore("big");
          return Promise.all(ks.map(async (k) => check(await p(s.get(k)), S)));
        }),
    ],
    [
      "read 100B 200 at once: OPFS async",
      () => par((ks) => Promise.all(ks.map(async (k) => check(await file.slice(k * S, k * S + 100).arrayBuffer(), 100)))),
    ],
    [
      "read 100B 200 at once: IDB, one tx",
      () =>
        par((ks) => {
          const s = db.transaction("small").objectStore("small");
          return Promise.all(ks.map(async (k) => check(await p(s.get(k)), 100)));
        }),
    ],
    [
      "write 100B: OPFS createWritable, small file",
      () =>
        seq(
          async (k) => {
            const h = await root.getFileHandle("w" + k, { create: true });
            const w = await h.createWritable();
            await w.write(data.subarray(0, 100));
            await w.close();
          },
          40,
          10,
        ),
    ],
    [
      "write 100B: IDB put, await complete (default durability)",
      () =>
        seq(
          (k) =>
            new Promise((a, b) => {
              const t = db.transaction("w", "readwrite");
              t.objectStore("w").put(data.slice(0, 100), k);
              t.oncomplete = a;
              t.onabort = () => b(t.error);
            }),
          40,
          10,
        ),
    ],
  ];
  tests.sort(() => Math.random() - 0.5);
  const got = {};
  for (const [n, f] of tests) got[n] = await f();
  for (const n of Object.keys(got).sort()) rows[n] = got[n];
  return { ua: navigator.userAgent, batches: BATCHES, per: PER, rows };
};
