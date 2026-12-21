// The holder takes a Web Lock and a sync access handle, and never lets go. The asker, in another tab, wants both.
const post = (event, data = {}) => fetch("/log", { method: "POST", body: JSON.stringify({ event, ...data }) }).catch(() => {});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const file = async () => (await navigator.storage.getDirectory()).getFileHandle("probe.bin", { create: true });

async function hold(id) {
  const access = await (await file()).createSyncAccessHandle();
  await navigator.locks.request(`worker-${id}`, async () => {
    await post("holder-ready");
    let last = Date.now();
    for (;;) {
      await sleep(2000);
      const now = Date.now();
      if (now - last > 10_000) await post("holder-resumed", { gapSeconds: Math.round((now - last) / 1000) });
      last = now;
      access.getSize();
      await post("holder-beat");
    }
  });
}

async function ask(id) {
  for (const name of [`worker-${id}`, `page-${id}`]) {
    const start = Date.now();
    navigator.locks.request(name, () => post("asker-granted", { name, waitedMs: Date.now() - start }));
  }
  for (;;) {
    const { held } = await navigator.locks.query();
    const handle = await file()
      .then((f) => f.createSyncAccessHandle())
      .then((h) => (h.close(), "opened"), (e) => e.name);
    await post("asker-sees", { held: held.map((l) => l.name), handle });
    await sleep(5000);
  }
}

onmessage = ({ data }) => (data.role === "holder" ? hold(data.id) : ask(data.id)).catch((e) => post("error", { message: String(e) }));
