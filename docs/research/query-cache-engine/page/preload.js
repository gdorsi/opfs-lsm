// A classic script. The entry module imports it, and the `inline` variant puts the same text in the HTML before the module.
// It holds the read path of each engine, as a page's preload would: one IndexedDB transaction, or one file read each.
(() => {
  if (window.qcStore) return;
  const now = () => performance.now();
  const hex = (buffer) => Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const sha = async (text) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  const fileOf = async (slot) => `r-${await sha(slot)}`;

  const idb = {
    open: () =>
      new Promise((resolve, reject) => {
        const request = indexedDB.open("qc", 1);
        request.onupgradeneeded = () => {
          for (const name of ["r", "t", "meta"]) request.result.createObjectStore(name);
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      }),
    // One readonly transaction over r and t, every get in flight.
    read(db, dir, slots) {
      const tx = db.transaction(["r", "t"], "readonly");
      const get = (store, key) =>
        new Promise((resolve, reject) => {
          const request = tx.objectStore(store).get(key);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
      return Promise.all(
        slots.map(async (slot) => {
          const [text, storedAt] = await Promise.all([get("r", [dir, slot]), get("t", [dir, slot])]);
          return text === undefined ? undefined : { text, storedAt };
        }),
      );
    },
  };

  const opfs = {
    async open(dir) {
      const root = await navigator.storage.getDirectory();
      const qc = await root.getDirectoryHandle("qc");
      return qc.getDirectoryHandle(dir);
    },
    async readOne(folder, file) {
      try {
        const handle = await folder.getFileHandle(file);
        const blob = await handle.getFile();
        return { text: await blob.text(), storedAt: blob.lastModified };
      } catch (error) {
        // Another tab swapping the file reads as a miss.
        if (error.name === "NotFoundError" || error.name === "NotReadableError") return undefined;
        throw error;
      }
    },
    read: (folder, files) => Promise.all(files.map((file) => opfs.readOne(folder, file))),
  };

  const open = (engine, dir) => (engine === "idb" ? idb.open() : opfs.open(dir));
  async function readAll(engine, store, dir, items) {
    if (engine === "idb") return idb.read(store, dir, items.map((item) => item.slot));
    // A page list names the files; without one the slots are hashed.
    return opfs.read(store, await Promise.all(items.map((item) => item.file ?? fileOf(item.slot))));
  }
  // `qc.dir` and the page's list come from localStorage: no browser round trip.
  function listed() {
    const dir = localStorage.getItem("qc.dir");
    const pages = JSON.parse(localStorage.getItem("qc.pages") ?? "{}");
    return { dir, items: pages[location.pathname] ?? [] };
  }
  // The page list and the reads, started at once.
  async function run(engine) {
    const t = { start: now() };
    const { dir, items } = listed();
    t.listed = now();
    const store = await open(engine, dir);
    t.open = now();
    const hits = await readAll(engine, store, dir, items);
    t.read = now();
    return { hits, t };
  }
  // The store opened, with no page list.
  function openOnly(engine) {
    const t = { start: now() };
    const dir = localStorage.getItem("qc.dir");
    return open(engine, dir).then((store) => {
      t.open = now();
      return { store, dir, t };
    });
  }

  window.qcStore = { idb, opfs, open, readAll, listed, run, openOnly, fileOf, sha };
})();
