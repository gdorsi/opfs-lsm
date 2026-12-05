/**
 * Gzipped sizes of the built package, minified with esbuild and TanStack Query left out, as an app's bundler would
 * split it: the shared store chunk, the `./preload` entry and the main entry.
 *
 *   pnpm --filter @opfs-lsm/tanstack-query size
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { build, transform } from "esbuild";

const DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), "../dist");
const gzip = (text: string | Uint8Array) => gzipSync(text, { level: 9 }).length;
const row = (name: string, bytes: number) => console.log(`${name.padEnd(34)}${String(bytes).padStart(7)} B`);

const split = await build({
  entryPoints: [path.join(DIST, "index.js"), path.join(DIST, "preload.js")],
  bundle: true,
  splitting: true,
  format: "esm",
  outdir: "out",
  minify: true,
  write: false,
  external: ["@tanstack/query-core"],
});
console.log("As chunks (gzip, minified):");
for (const file of split.outputFiles) row(path.basename(file.path), gzip(file.contents));

let whole = 0;
for (const file of readdirSync(DIST).filter((name) => name.endsWith(".js"))) {
  whole += gzip((await transform(readFileSync(path.join(DIST, file), "utf8"), { minify: true, format: "esm", target: "es2022" })).code);
}
console.log("");
row("every dist/*.js, one by one", whole);
