/**
 * Two Vite production builds with the same options: the bench page the
 * runner serves (minified production code, no dev-server optimizer reloading
 * mid-run), and one entry per bundle-size row, whose emitted files size.ts
 * measures. Each row builds apart from the page and the other rows: a chunk
 * they shared also held code the row does not import, which no app downloads.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { build, type Plugin } from "vite";
import wasm from "vite-plugin-wasm";
import { SIZE_ROWS } from "../size/rows.ts";
import { BENCH_DIR } from "./paths.ts";

export { BENCH_DIR };
const OUT_DIR = path.join(BENCH_DIR, ".out");

/** Static imports of each emitted chunk, from the bundler's own metadata. */
export type BuildOutput = {
  readonly outDir: string;
  /** Where the size rows' files are, in one directory per row id. */
  readonly sizeDir: string;
  /** Size row id → its entry chunk's file name. */
  readonly rowEntries: ReadonlyMap<string, string>;
  /** Chunk file name → statically imported chunk file names. */
  readonly staticImports: ReadonlyMap<string, readonly string[]>;
};

const ROW_PREFIX = "\0size-row:";

export async function buildBench(opts: { quiet?: boolean; minify?: boolean } = {}): Promise<BuildOutput> {
  // The page imports each package's `dist`, which git does not track: built here, a run measures the checkout its commit stamp names.
  try {
    execFileSync("pnpm", ["--filter", "./packages/*", "build"], { cwd: path.dirname(BENCH_DIR), stdio: "pipe" });
  } catch (err) {
    const { stdout, stderr } = err as { stdout?: Buffer; stderr?: Buffer };
    process.stderr.write(`${stdout ?? ""}${stderr ?? ""}`);
    throw err;
  }
  rmSync(OUT_DIR, { recursive: true, force: true });
  const staticImports = new Map<string, string[]>();
  const rowEntries = new Map<string, string>();

  const rows: Plugin = {
    name: "bench-size-rows",
    resolveId(id) {
      return id.startsWith("size-row:") ? `\0${id}` : undefined;
    },
    load(id) {
      if (!id.startsWith(ROW_PREFIX)) return undefined;
      const row = SIZE_ROWS.find((r) => r.id === id.slice(ROW_PREFIX.length));
      return row?.source;
    },
    generateBundle(_options, bundle) {
      for (const out of Object.values(bundle)) {
        if (out.type !== "chunk") continue;
        staticImports.set(out.fileName, [...out.imports]);
        if (out.isEntry && out.facadeModuleId?.startsWith(ROW_PREFIX)) {
          rowEntries.set(out.facadeModuleId.slice(ROW_PREFIX.length), out.fileName);
        }
      }
    },
  };

  const bundle = (outDir: string, input: Record<string, string>) => build({
    configFile: false,
    root: path.join(BENCH_DIR, "page"),
    logLevel: opts.quiet ? "warn" : "info",
    plugins: [wasm(), rows],
    worker: { format: "es", plugins: () => [wasm()] },
    build: {
      outDir,
      emptyOutDir: true,
      target: "es2022",
      minify: opts.minify ?? true,
      sourcemap: false,
      modulePreload: false,
      reportCompressedSize: false,
      chunkSizeWarningLimit: 4096,
      rollupOptions: { input, preserveEntrySignatures: "strict" },
    },
  });
  await bundle(OUT_DIR, { index: path.join(BENCH_DIR, "page/index.html") });
  const sizeDir = path.join(OUT_DIR, "size");
  // Rows built together share chunks, and a row would count code only another row imports.
  const rowDirs = SIZE_ROWS.map((r) => path.join(sizeDir, r.id));
  for (const [i, r] of SIZE_ROWS.entries()) await bundle(rowDirs[i]!, { [`size-${r.id}`]: `size-row:${r.id}` });

  // Today's bug class: a worker or module inlined as a data: URL cannot resolve its imports.
  for (const dir of [OUT_DIR, ...rowDirs]) {
    for (const file of readdirSync(path.join(dir, "assets"))) {
      if (!file.endsWith(".js")) continue;
      if (readFileSync(path.join(dir, "assets", file), "utf8").includes("data:text/javascript")) {
        throw new Error(`${file} inlines a module as a data: URL; its relative imports cannot resolve`);
      }
    }
  }
  return { outDir: OUT_DIR, sizeDir, rowEntries, staticImports };
}
