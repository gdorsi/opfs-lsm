// Does a background tab that Safari suspends keep its worker's Web Lock and sync access handle?
// node docs/research/background-tabs/run.mjs
// Opens tabs in Safari on this Mac and takes up to 25 minutes. Leave the Safari window it uses alone.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const id = Date.now();
const started = Date.now();
const events = [];
const say = (event, data = {}) => console.log(`${((Date.now() - started) / 1000).toFixed(0).padStart(5)} s  ${event}`, JSON.stringify(data));

const pageOf = (role) => `<!doctype html><title>probe ${role}</title><h1>opfs-lsm probe: ${role}</h1><script>
const post = (event, data = {}) => fetch("/log", { method: "POST", body: JSON.stringify({ event, ...data }) });
const role = "${role}", id = ${id};
if (role !== "cover") {
  if (role === "holder") {
    navigator.locks.request("page-" + id, () => new Promise(() => {}));
    document.addEventListener("visibilitychange", () => post("holder-visibility", { state: document.visibilityState }));
    for (const name of ["freeze", "resume", "pagehide", "pageshow"]) addEventListener(name, () => post("holder-" + name), true);
  }
  new Worker("/worker.js").postMessage({ role, id });
}
</script>`;

const server = createServer(async (req, res) => {
  if (req.url === "/log") {
    let body = "";
    for await (const chunk of req) body += chunk;
    const entry = JSON.parse(body);
    events.push({ ...entry, received: Date.now() });
    const { event, ...data } = entry;
    if (event !== "holder-beat") say(event, data);
    return res.end();
  }
  if (req.url === "/worker.js") {
    res.setHeader("content-type", "text/javascript");
    return res.end(await readFile(fileURLToPath(new URL("worker.js", import.meta.url))));
  }
  const role = req.url.slice(1).split("?")[0];
  if (!["holder", "cover", "asker"].includes(role)) return res.writeHead(404).end();
  res.setHeader("content-type", "text/html");
  res.end(pageOf(role));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://localhost:${server.address().port}/`;
const open = (role) => (say(`open ${role}`), run("open", ["-a", "Safari", base + role]));
const lastBeat = () => events.findLast((e) => e.event === "holder-beat")?.received ?? 0;

await open("holder");
await sleep(15_000);
if (!lastBeat()) throw new Error("the holder never started");
await open("cover");
const hidden = Date.now();
const limit = hidden + 20 * 60_000;
while (Date.now() < limit && Date.now() - lastBeat() < 45_000) await sleep(1000);
const suspended = Date.now() - lastBeat() >= 45_000;
say(suspended ? "holder went silent" : "holder never went silent", { secondsAfterHidden: Math.round((lastBeat() - hidden) / 1000) });
await sleep(30_000);
await open("asker");
await sleep(120_000);
say("done, close the probe tabs");
server.close();
process.exit(0);
