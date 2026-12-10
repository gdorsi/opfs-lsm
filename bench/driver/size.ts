/**
 * Bundle size from the bundler's own output. For each size row:
 *
 * - at import: the entry chunk and its static imports (bundler metadata),
 *   the bytes downloaded before the import resolves;
 * - after open: plus every emitted file those reference by name (dynamic
 *   imports, the SharedWorker chunk, its imports, `.wasm` assets),
 *   followed transitively. Hashed file names make a name reference exact.
 *
 * Each file is compressed on its own, as a server sends it.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import type { BuildOutput } from "./build.ts";
import { SIZE_ROWS } from "../size/rows.ts";
import { BENCH_DIR } from "./paths.ts";

export type Bytes3 = { raw: number; gzip: number; brotli: number };
export type SizeResult = {
  id: string;
  note: string;
  budget?: number;
  importBudget?: number;
  atImport: Bytes3;
  afterOpen: Bytes3;
  files: { name: string; deferred: boolean; raw: number; brotli: number }[];
};

export function measureSizes(build: BuildOutput): SizeResult[] {
  return SIZE_ROWS.map((row) => {
    const assetsDir = path.join(build.sizeDir, row.id, "assets");
    const names = readdirSync(assetsDir);
    const cache = new Map<string, Bytes3 & { text?: string }>();
    const sizeOf = (name: string) => {
      let s = cache.get(name);
      if (!s) {
        const bytes = readFileSync(path.join(assetsDir, name));
        s = {
          raw: bytes.byteLength,
          gzip: gzipSync(bytes, { level: 9 }).byteLength,
          brotli: brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).byteLength,
          ...(name.endsWith(".js") ? { text: bytes.toString("utf8") } : {}),
        };
        cache.set(name, s);
      }
      return s;
    };

    const entry = build.rowEntries.get(row.id);
    if (!entry) throw new Error(`size row ${row.id}: no entry chunk emitted`);
    const atImport = new Set<string>();
    const visitStatic = (file: string) => {
      if (atImport.has(file)) return;
      atImport.add(file);
      for (const dep of build.staticImports.get(file) ?? []) visitStatic(dep);
    };
    visitStatic(entry);

    const all = new Set<string>();
    const visitRefs = (file: string) => {
      const base = path.basename(file);
      if (all.has(base)) return;
      all.add(base);
      const text = sizeOf(base).text;
      if (text === undefined) return;
      for (const other of names) if (other !== base && text.includes(other)) visitRefs(other);
    };
    for (const f of atImport) visitRefs(f);

    const atImportBases = new Set([...atImport].map((f) => path.basename(f)));
    const sum = (files: Iterable<string>): Bytes3 => {
      const t = { raw: 0, gzip: 0, brotli: 0 };
      for (const f of files) {
        const s = sizeOf(f);
        t.raw += s.raw;
        t.gzip += s.gzip;
        t.brotli += s.brotli;
      }
      return t;
    };
    if (row.kv) {
      const wasm = [...all].filter((f) => f.endsWith(".wasm"));
      const worker = [...all].filter((f) => f.startsWith("shared-worker"));
      if (wasm.length !== 1 || worker.length !== 1) {
        throw new Error(`size row ${row.id}: expected one .wasm and one shared-worker chunk, got ${[...all].join(", ")}`);
      }
    }
    return {
      id: row.id,
      note: row.note,
      ...(row.budget !== undefined ? { budget: row.budget } : {}),
      ...(row.importBudget !== undefined ? { importBudget: row.importBudget } : {}),
      atImport: sum(atImportBases),
      afterOpen: sum(all),
      files: [...all].sort().map((name) => ({
        name,
        deferred: !atImportBases.has(name),
        raw: sizeOf(name).raw,
        brotli: sizeOf(name).brotli,
      })),
    };
  });
}

/** One line per budget a row is over, in bytes. */
export function overBudget(rows: readonly SizeResult[]): string[] {
  return rows.flatMap((r) => [
    ...(r.budget !== undefined && r.afterOpen.brotli > r.budget ? [`${r.id} after open ${r.afterOpen.brotli} > ${r.budget} brotli`] : []),
    ...(r.importBudget !== undefined && r.atImport.gzip > r.importBudget ? [`${r.id} at import ${r.atImport.gzip} > ${r.importBudget} gzip`] : []),
  ]);
}

export function formatSizes(rows: readonly SizeResult[]): string {
  const kb = (n: number) => (n / 1000).toFixed(1);
  const lines = [
    "Bundle size, kB (1000 bytes). Each file compressed on its own. After open = + SharedWorker, wasm, lazy chunks.",
    "",
    "| row | at import gzip | its budget | at import brotli | after open raw | after open gzip | after open brotli | its budget |",
    "|---|---:|---:|---:|---:|---:|---:|---:|",
  ];
  for (const r of rows) {
    const budget = (max: number | undefined, bytes: number) => (max === undefined ? "" : kb(max) + (bytes > max ? " OVER" : ""));
    lines.push(
      `| ${r.id} | ${kb(r.atImport.gzip)} | ${budget(r.importBudget, r.atImport.gzip)} | ${kb(r.atImport.brotli)} | ${kb(r.afterOpen.raw)} | ${kb(r.afterOpen.gzip)} | ${kb(r.afterOpen.brotli)} | ${budget(r.budget, r.afterOpen.brotli)} |`,
    );
  }
  lines.push("");
  for (const r of rows) {
    lines.push(`${r.id}: ${r.note}`);
    for (const f of r.files) lines.push(`  ${f.deferred ? "later " : "import"} ${f.name}  ${kb(f.raw)} raw, ${kb(f.brotli)} br`);
  }
  return lines.join("\n");
}

export type SizeBase = { label: string; rows: SizeResult[] };

/** The rows of commit `ref`, measured by its own build and rows in a temporary worktree. */
export function measureAt(ref: string): SizeBase {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: BENCH_DIR, encoding: "utf8" }).trim();
  const sha = git("rev-parse", "--verify", `${ref}^{commit}`);
  const dir = mkdtempSync(path.join(tmpdir(), "opfs-lsm-size-"));
  git("worktree", "add", "--quiet", "--detach", dir, sha);
  try {
    execFileSync("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], { cwd: dir, stdio: ["ignore", "ignore", "inherit"] });
    const script = `import { buildBench } from "./bench/driver/build.ts";
import { measureSizes } from "./bench/driver/size.ts";
console.log(JSON.stringify(measureSizes(await buildBench({ quiet: true }))));`;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
    return { label: `${ref} (${sha.slice(0, 10)})`, rows: JSON.parse(out.trim().split("\n").at(-1)!) };
  } finally {
    git("worktree", "remove", "--force", dir);
  }
}

/** Exact bytes of each row; with `base`, the change against the same row there. */
export function formatBytes(rows: readonly SizeResult[], base?: SizeBase): string {
  const was = new Map(base?.rows.map((r) => [r.id, r]));
  const n = (v: number) => v.toLocaleString("en-US");
  const lines = [
    `Bundle size, bytes. Each file compressed on its own. After open = + SharedWorker, wasm, lazy chunks.${base ? ` (±N) = change against ${base.label}.` : ""}`,
    "",
    "| row | at import raw | at import gzip | at import brotli | after open raw | after open gzip | after open brotli |",
    "|---|---:|---:|---:|---:|---:|---:|",
  ];
  const cell = (now: number, then: number | undefined) => {
    const d = then === undefined ? 0 : now - then;
    return d === 0 ? n(now) : `${n(now)} (${d > 0 ? "+" : ""}${n(d)})`;
  };
  for (const r of rows) {
    const b = was.get(r.id);
    const cells = (["atImport", "afterOpen"] as const).flatMap((at) => (["raw", "gzip", "brotli"] as const).map((k) => cell(r[at][k], b?.[at][k])));
    lines.push(`| ${base && !b ? `${r.id} (new)` : r.id} | ${cells.join(" | ")} |`);
  }
  return lines.join("\n");
}
