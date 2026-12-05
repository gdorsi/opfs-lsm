/**
 * Bundles the pages with Vite, as an app ships them: one entry chunk, the kv package a chunk of its own that loads on first use,
 * its SharedWorker and wasm beside it. Vite comes from `bench/`, which owns it; the pages' packages resolve the way
 * `packages/tanstack-query` resolves them. The kv persister the pages measure is `page/kv-persister.ts`, a copy of #577's.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");
const PAGE = path.join(HERE, "page");
const TQ = path.join(ROOT, "packages/tanstack-query/dist/index.js");
const KV = path.join(ROOT, "packages/kv/package.json");

/** A package of `bench/`, imported by its `exports["."]`: the harness folder has no `node_modules` of its own. */
async function load<T>(name: string): Promise<T> {
  const dir = path.join(ROOT, "bench/node_modules", name);
  const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as { exports?: { "."?: unknown } | string; module?: string; main?: string };
  const root = typeof manifest.exports === "object" ? manifest.exports["."] : manifest.exports;
  const pick = (entry: unknown): string | undefined => {
    if (typeof entry === "string") return entry;
    if (!entry || typeof entry !== "object") return undefined;
    const conditions = entry as Record<string, unknown>;
    return pick(conditions.import) ?? pick(conditions.default) ?? pick(conditions.node);
  };
  const file = pick(root) ?? manifest.module ?? manifest.main;
  if (!file) throw new Error(`no entry point for ${name}`);
  return import(pathToFileURL(path.join(dir, file)).href) as Promise<T>;
}

/** About 250 kB of code the "app" loads before it asks for its results: a dynamic import, as a router or a lazy screen. */
function appModule(): string {
  let a = 0x9e3779b9;
  const word = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0).toString(36);
  };
  const functions = Array.from({ length: 2400 }, (_, i) => {
    const text = Array.from({ length: 12 }, word).join("");
    return `function f${i}(a){return a.length>${i}?"${text}"+a:a+${i}}`;
  });
  return `${functions.join("\n")}\nexport const ready = () => [${functions.map((_, i) => `f${i}`).join(",")}].map((f, i) => f("x".repeat(i % 7))).length;`;
}

export async function buildPages(outDir: string): Promise<void> {
  const vite = await load<typeof import("vite")>("vite");
  const wasm = (await load<{ default: () => import("vite").Plugin }>("vite-plugin-wasm")).default;
  const forwarded = new Set(["@tanstack/query-core", "@opfs-lsm/kv", "@opfs-lsm/kv/testing"]);
  const pages: import("vite").Plugin = {
    name: "query-cache-engine",
    enforce: "pre",
    resolveId(id, importer) {
      if (id === "virtual:app") return "\0virtual:app";
      // The pages sit outside every package: resolve kv from its package, and query-core the way the query-cache package does.
      if (forwarded.has(id) && importer?.startsWith(PAGE)) return this.resolve(id, id.startsWith("@opfs-lsm/") ? KV : TQ, { skipSelf: true });
      return undefined;
    },
    load: (id) => (id === "\0virtual:app" ? appModule() : undefined),
  };
  await vite.build({
    configFile: false,
    root: PAGE,
    logLevel: "warn",
    plugins: [pages, wasm()],
    worker: { format: "es", plugins: () => [wasm()] },
    build: {
      outDir,
      emptyOutDir: true,
      target: "es2022",
      minify: true,
      sourcemap: false,
      modulePreload: false,
      reportCompressedSize: false,
      chunkSizeWarningLimit: 4096,
      rollupOptions: {
        input: { entry: path.join(PAGE, "entry.ts"), seed: path.join(PAGE, "seed.ts"), secondary: path.join(PAGE, "secondary.ts"), compare: path.join(PAGE, "compare.ts"), tier: path.join(PAGE, "tier.ts") },
        preserveEntrySignatures: "strict",
        output: { entryFileNames: "[name].js", chunkFileNames: "assets/[name]-[hash].js", assetFileNames: "assets/[name]-[hash][extname]" },
      },
    },
  });
  mkdirSync(outDir, { recursive: true });
  const preload = readFileSync(path.join(PAGE, "preload.js"), "utf8");
  const head = `<!doctype html><meta charset="utf-8"><script>window.result = new Promise((resolve) => { window.__resolve = resolve; });</script>\n`;
  const page = (script: string, inline = "") => `${head}${inline}<script type="module" src="/${script}.js"></script>\n`;
  // The inline variant: the reads start from the HTML, before the module is fetched.
  const start = `<script>${preload}\nwindow.__inline = window.qcStore.run(new URLSearchParams(location.search).get("engine"));</script>\n`;
  writeFileSync(path.join(outDir, "app.html"), page("entry"));
  writeFileSync(path.join(outDir, "inline.html"), page("entry", start));
  writeFileSync(path.join(outDir, "seed.html"), page("seed"));
  writeFileSync(path.join(outDir, "secondary.html"), page("secondary"));
  writeFileSync(path.join(outDir, "compare.html"), page("compare"));
  writeFileSync(path.join(outDir, "tier.html"), page("tier"));
}
