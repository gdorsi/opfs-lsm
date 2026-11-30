// The reads timed by run.mjs. Every row reads 32 KiB at a random offset of a 16 MiB file.
const SLICE = 32 * 1024;
const SIZE = 16 * 1024 * 1024;
const BATCHES = 30;
const PER = 200;
const offsets = Array.from({ length: 4096 }, () => Math.floor(Math.random() * (SIZE - SLICE)));

// performance.now() is coarse on a page that is not cross-origin isolated, so a batch is timed, not a read.
function median(means) {
  means.sort((a, b) => a - b);
  return +means[means.length >> 1].toFixed(2);
}

async function bench(read) {
  for (let i = 0; i < 400; i++) await read(offsets[i & 4095]);
  const means = [];
  for (let b = 0; b < BATCHES; b++) {
    const start = performance.now();
    for (let i = 0; i < PER; i++) await read(offsets[(b * PER + i) & 4095]);
    means.push(((performance.now() - start) / PER) * 1000);
  }
  return median(means);
}

function benchSync(call) {
  for (let i = 0; i < 400; i++) call(offsets[i & 4095]);
  const means = [];
  for (let b = 0; b < BATCHES; b++) {
    const start = performance.now();
    for (let i = 0; i < PER; i++) call(offsets[(b * PER + i) & 4095]);
    means.push(((performance.now() - start) / PER) * 1000);
  }
  return median(means);
}

const workerSource = `
let handle;
const scratch = new Uint8Array(${SLICE});
onmessage = async ({ data }) => {
  if (data.op === "open") {
    const root = await navigator.storage.getDirectory();
    handle = await (await root.getFileHandle("probe.bin")).createSyncAccessHandle();
    postMessage(true);
  } else if (data.op === "read") {
    const out = new Uint8Array(${SLICE});
    handle.read(out, { at: data.at });
    postMessage(out.buffer, [out.buffer]);
  } else if (data.op === "bench") {
    const means = [];
    for (let i = 0; i < 400; i++) handle.read(scratch, { at: data.offsets[i & 4095] });
    for (let b = 0; b < ${BATCHES}; b++) {
      const start = performance.now();
      for (let i = 0; i < 2000; i++) handle.read(scratch, { at: data.offsets[(b * 2000 + i) & 4095] });
      means.push(((performance.now() - start) / 2000) * 1000);
    }
    means.sort((a, b) => a - b);
    postMessage(+means[means.length >> 1].toFixed(2));
  } else {
    handle.close();
    postMessage(true);
  }
};`;

window.run = async () => {
  const root = await navigator.storage.getDirectory();
  const fileHandle = await root.getFileHandle("probe.bin", { create: true });
  const data = new Uint8Array(SIZE);
  for (let i = 0; i < SIZE; i += 65536) crypto.getRandomValues(data.subarray(i, i + 65536));
  const writable = await fileHandle.createWritable();
  await writable.write(data);
  await writable.close();
  const file = await fileHandle.getFile();
  const memory = new Blob([data]);
  const fileSlice = file.slice(4096, 4096 + SLICE);
  const memorySlice = memory.slice(4096, 4096 + SLICE);
  const channel = new MessageChannel();
  let resolveTask;
  channel.port1.onmessage = () => resolveTask();

  const rows = {};
  rows["OPFS file: slice().arrayBuffer()"] = await bench((at) => file.slice(at, at + SLICE).arrayBuffer());
  rows["in-memory Blob: slice().arrayBuffer()"] = await bench((at) => memory.slice(at, at + SLICE).arrayBuffer());
  rows["OPFS file: arrayBuffer() on one slice made once"] = await bench(() => fileSlice.arrayBuffer());
  rows["in-memory Blob: arrayBuffer() on one slice made once"] = await bench(() => memorySlice.arrayBuffer());
  rows["OPFS file: slice() alone, no read"] = benchSync((at) => file.slice(at, at + SLICE));
  rows["OPFS file: slice().arrayBuffer() of 64 bytes"] = await bench((at) => file.slice(at, at + 64).arrayBuffer());
  rows["in-memory Blob: slice().arrayBuffer() of 64 bytes"] = await bench((at) => memory.slice(at, at + 64).arrayBuffer());
  rows["OPFS file: getFile() before every read"] = await bench(async (at) => (await fileHandle.getFile()).slice(at, at + SLICE).arrayBuffer());
  rows["one queued task and a promise, same thread"] = await bench(
    () =>
      new Promise((resolve) => {
        resolveTask = resolve;
        channel.port2.postMessage(0);
      }),
  );

  const worker = new Worker(URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" })));
  const call = (message) =>
    new Promise((resolve) => {
      worker.onmessage = (event) => resolve(event.data);
      worker.postMessage(message);
    });
  await call({ op: "open" });
  rows["sync handle: read() inside the worker"] = await call({ op: "bench", offsets });
  rows["sync handle: asked by postMessage, buffer transferred back"] = await bench((at) => call({ op: "read", at }));
  await call({ op: "close" });
  worker.terminate();
  await root.removeEntry("probe.bin");
  return { ua: navigator.userAgent, batches: BATCHES, per: PER, rows };
};
