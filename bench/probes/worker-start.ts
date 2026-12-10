/**
 * How long a module worker takes to start in a fresh tab: from `new Worker` to its first answer.
 *
 *   node bench/probes/worker-start.ts [--rounds 12]
 *
 * Each round opens two fresh tabs in a rotating order. One starts a worker whose script the server serves and
 * which imports a second module, as kv's workers do. The other starts the same worker from a blob URL, which
 * fetches nothing. The probe prints the medians of when `new Worker` returned, when the worker's global existed,
 * when its modules had run, and when its first answer arrived, in ms from `new Worker`.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { launchChrome } from "../driver/chrome.ts";
import { serve } from "../driver/serve.ts";

const ANSWER = "onmessage = () => postMessage([performance.timeOrigin, performance.now()]);";
const PAGE = `<!doctype html><meta charset="utf-8"><script type="module">
window.run = async (mode) => {
  const from = performance.now();
  const url = mode === "blob" ? URL.createObjectURL(new Blob([${JSON.stringify(ANSWER)}], { type: "text/javascript" })) : "/worker.js";
  const worker = new Worker(url, { type: "module" });
  const constructed = performance.now() - from;
  const [origin, ran] = await new Promise((resolve) => {
    worker.onmessage = ({ data }) => resolve(data);
    worker.postMessage(0);
  });
  const answered = performance.now() - from;
  worker.terminate();
  const start = performance.timeOrigin + from;
  return { constructed, global: origin - start, ran: origin + ran - start, answered };
};
window.ready = true;
</script>`;

const { values } = parseArgs({ options: { rounds: { type: "string", default: "12" } } });
const rounds = Number(values.rounds);

const root = mkdtempSync(path.join(tmpdir(), "worker-start-"));
writeFileSync(path.join(root, "index.html"), PAGE);
writeFileSync(path.join(root, "dep.js"), "export const loaded = true;");
writeFileSync(path.join(root, "worker.js"), `import "./dep.js";\n${ANSWER}`);
const server = await serve({ "/": root, "/data/": root });
const chrome = await launchChrome({ headless: true, onProgress: () => {}, instrument: false });
const READY = `new Promise((resolve) => { const timer = setInterval(() => { if (window.ready) { clearInterval(timer); resolve(1); } }, 5); })`;

type Start = { constructed: number; global: number; ran: number; answered: number };
const median = (xs: readonly number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!.toFixed(1);

try {
  const modes = ["served", "blob"] as const;
  const starts: Record<(typeof modes)[number], Start[]> = { served: [], blob: [] };
  for (let round = 0; round < rounds; round++) {
    for (let k = 0; k < modes.length; k++) {
      const mode = modes[(k + round) % modes.length]!;
      await sleep(500);
      const tab = await chrome.openTab(`${server.origin}/index.html`);
      try {
        await tab.evaluate(READY, 30_000);
        starts[mode].push(await tab.evaluate<Start>(`window.run(${JSON.stringify(mode)})`, 30_000));
      } finally {
        await tab.close();
      }
    }
  }
  for (const mode of modes) {
    const s = starts[mode];
    console.log(
      `${mode}: new Worker returned ${median(s.map((x) => x.constructed))} ms, global ${median(s.map((x) => x.global))} ms, ` +
        `modules ran ${median(s.map((x) => x.ran))} ms, first answer ${median(s.map((x) => x.answered))} ms`,
    );
  }
  console.log(`${rounds} rounds, medians, ${chrome.version}`);
} finally {
  await chrome.close();
  await server.close();
  rmSync(root, { recursive: true, force: true });
}
