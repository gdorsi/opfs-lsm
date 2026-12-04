/**
 * Run every kv formal check. Exit non-zero on first failure.
 *
 *   pnpm --filter @opfs-lsm/kv formal:kv
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const kvRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const checks = [
  "formal/ingest-visibility/check.ts",
  "formal/wal-over-sst/check.ts",
  "formal/view-pin/check.ts",
  "formal/compact-preserve/check.ts",
  "formal/update-exact/check.ts",
  "formal/reclaim-hold/check.ts",
  "formal/value-hold/check.ts",
  "formal/gen-switch/check.ts",
  "formal/power-loss/check.ts",
  "formal/crash-table/check.ts",
] as const;

let failed = 0;
for (const rel of checks) {
  console.log(`\n=== ${rel} ===`);
  const r = spawnSync("pnpm", ["exec", "tsx", rel], {
    stdio: "inherit",
    cwd: kvRoot,
    shell: process.platform === "win32",
  });
  if (r.status !== 0) {
    failed++;
    console.error(`FAILED ${rel} (exit ${r.status ?? "?"})`);
  }
}

if (failed) {
  console.error(`\n${failed}/${checks.length} formal checks failed`);
  console.error(
    [
      "Each check's header says what it proves and its bounds. A failure prints the shortest path, one product step per line, then the property it breaks.",
      "- source sync: the model encodes a decision the code no longer makes. A change on purpose updates the model under formal/ to match.",
      "- model too weak: a broken variant passed, so the model lost a behavior the product depends on.",
      "- A path the product cannot take is a modeling error: fix the files under formal/, never weaken the property.",
    ].join("\n"),
  );
  process.exit(1);
}
console.log(`\nAll ${checks.length} formal checks passed`);
