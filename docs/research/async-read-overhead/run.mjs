// Times one read of a 32 KiB slice of a 16 MiB file each way, in headless Chrome.
// node docs/research/async-read-overhead/run.mjs [launches] [chromePath]
import { spawn } from "node:child_process";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const launches = Number(process.argv[2] ?? 3);
const chromePath = process.argv[3] ?? process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const page = fileURLToPath(new URL("page.js", import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = createServer(async (req, res) => {
  if (req.url.startsWith("/page.js")) {
    res.setHeader("content-type", "text/javascript");
    res.end(await readFile(page));
  } else {
    res.setHeader("content-type", "text/html");
    res.end("<!doctype html><script src=/page.js></script>");
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://localhost:${server.address().port}/`;

async function launch(debugPort) {
  const profile = await mkdtemp(join(tmpdir(), "async-read-"));
  const chrome = spawn(chromePath, ["--headless=new", `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-gpu", "about:blank"]);
  try {
    let target;
    for (let i = 0; i < 80 && !target; i++) {
      await sleep(250);
      const list = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then((r) => r.json()).catch(() => null);
      target = list?.find((t) => t.type === "page");
    }
    if (!target) throw new Error("Chrome gave no page target");
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((r) => (ws.onopen = r));
    let id = 0;
    const pending = new Map();
    ws.onmessage = ({ data }) => {
      const msg = JSON.parse(data);
      pending.get(msg.id)?.(msg);
      pending.delete(msg.id);
    };
    const send = (method, params = {}) =>
      new Promise((resolve) => {
        pending.set(++id, resolve);
        ws.send(JSON.stringify({ id, method, params }));
      });
    const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result?.result?.value;
    await send("Page.enable");
    await send("Page.navigate", { url: base });
    for (let i = 0; i < 80 && (await evaluate("typeof window.run")) !== "function"; i++) await sleep(250);
    const out = await evaluate("window.run().then(JSON.stringify, (e) => 'ERR ' + e.stack)");
    ws.close();
    if (!out || out.startsWith("ERR")) throw new Error(out ?? "the page returned nothing");
    return JSON.parse(out);
  } finally {
    chrome.kill();
    await sleep(500);
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}

const runs = [];
for (let i = 0; i < launches; i++) runs.push(await launch(9360 + i));
server.close();

console.log(runs[0].ua);
console.log(`${launches} launches, median of ${runs[0].batches} batches of ${runs[0].per} reads per row and launch, µs per read`);
for (const key of Object.keys(runs[0].rows)) {
  const medians = runs.map((r) => r.rows[key]).sort((a, b) => a - b);
  console.log(`${key.padEnd(58)} ${medians[0]}–${medians[medians.length - 1]}`);
}
