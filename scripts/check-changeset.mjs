// A branch that changes a published package's source carries a changeset that names the package, or an empty one
// (`pnpm changeset --empty`) when users see no difference. It compares the working tree with its merge base on origin/main.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const PUBLISHED = { kv: "@opfs-lsm/kv", docstore: "@opfs-lsm/docstore", "tanstack-db": "@opfs-lsm/tanstack-db", yjs: "@opfs-lsm/yjs", automerge: "@opfs-lsm/automerge" };

let base;
try {
  base = git("merge-base", "HEAD", "origin/main");
} catch {
  console.log("check:changeset: no origin/main, skipped");
  process.exit(0);
}
const changed = new Set(
  [git("diff", "--name-only", base), git("ls-files", "--others", "--exclude-standard")].join("\n").split("\n").filter(Boolean),
);
const touched = new Set();
for (const file of changed) {
  const m = file.match(/^packages\/([^/]+)\/(?:src|engine)\//);
  if (m && PUBLISHED[m[1]]) touched.add(PUBLISHED[m[1]]);
}
if (touched.size === 0) {
  console.log("check:changeset: no published package source changed");
  process.exit(0);
}

const named = new Set();
let empty = false;
for (const file of changed) {
  if (!/^\.changeset\/[^/]+\.md$/.test(file) || file === ".changeset/README.md" || !existsSync(join(root, file))) continue;
  const front = readFileSync(join(root, file), "utf8").match(/^---\n([\s\S]*?)---/);
  if (!front) continue;
  if (front[1].trim() === "") empty = true;
  for (const [, name] of front[1].matchAll(/^["']?(@opfs-lsm\/[\w-]+)["']?\s*:/gm)) named.add(name);
}
const missing = [...touched].filter((name) => !named.has(name));
if (missing.length === 0 || empty) {
  console.log(`check:changeset: ${[...touched].join(", ")} changed, ${empty ? "an empty changeset says users see no difference" : "each has a changeset"}`);
  process.exit(0);
}
console.error(
  `check:changeset: the source of ${missing.join(", ")} changed since origin/main and no changeset names it.\n` +
    `If users of the package see the change, run \`pnpm changeset\` (patch: a fix; minor: a feature, or a breaking change below 1.0) and write the summary for them.\n` +
    `If they see no difference (a refactor, a test, a comment), run \`pnpm changeset --empty\`.`,
);
process.exit(1);
