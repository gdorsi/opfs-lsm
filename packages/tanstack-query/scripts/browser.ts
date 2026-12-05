/**
 * What the browser proofs share: the pages bundled as an app ships them (the built package, split into chunks),
 * served from a local origin, and real Chrome with a fresh profile.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { launchChrome, type Tab } from "../../../bench/driver/chrome.ts";
import { serve } from "../../../bench/driver/serve.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(HERE, "../dist");

export type Browser = { open(page: string): Promise<Tab> };

/** Runs `proof` with each of `pages` (names under `scripts/pages/`) served at `/<name>.html`. */
export async function inBrowser(pages: string[], proof: (browser: Browser) => Promise<void>): Promise<void> {
  const out = mkdtempSync(path.join(tmpdir(), "tq-browser-"));
  await build({
    entryPoints: pages.map((page) => path.join(HERE, "pages", `${page}.ts`)),
    outdir: out,
    bundle: true,
    splitting: true,
    format: "esm",
    target: "es2022",
    minify: true,
    alias: {
      "@opfs-lsm/tanstack-query/preload": path.join(DIST, "preload.js"),
      "@opfs-lsm/tanstack-query": path.join(DIST, "index.js"),
    },
    logLevel: "warning",
  });
  for (const page of pages) {
    writeFileSync(path.join(out, `${page}.html`), `<!doctype html><meta charset="utf-8"><script type="module" src="/${page}.js"></script>\n`);
  }
  const server = await serve({ "/": out, "/data/": out });
  const chrome = await launchChrome({ headless: true, instrument: false, onProgress: () => {} });
  console.log(`Chrome ${chrome.version}`);
  try {
    await proof({
      async open(page) {
        const tab = await chrome.openTab(`${server.origin}/${page}`);
        await tab.evaluate("window.ready", 30_000);
        return tab;
      },
    });
  } finally {
    await chrome.close();
    await server.close();
    rmSync(out, { recursive: true, force: true });
  }
}

export function check(condition: boolean, what: string) {
  console.log(`${condition ? "ok  " : "FAIL"} ${what}`);
  if (!condition) process.exitCode = 1;
}
