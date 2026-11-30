// A demo database written with one storage format does not open with the next: the home page then shows an error
// instead of the app. Each demo names its database after its DATA_VERSION, and examples/data-version.json records
// the formats that DATA_VERSION was written with. This check fails when a format changes and a demo's DATA_VERSION
// does not.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(root, path), "utf8");

/** Every constant that versions data on disk, as `name: [file, constant]`. */
const FORMATS = {
  "docstore catalog": ["packages/docstore/src/catalog.ts", "FORMAT"],
  "kv sst": ["packages/kv/src/store/sst.ts", "VERSION"],
  "kv generation": ["packages/kv/src/store/generation.ts", "GEN_VERSION"],
};
const DEMOS = ["examples/linearlite-docstore/src/main.tsx", "examples/linearlite-tanstackdb/src/app/open.ts"];
const PIN = "examples/data-version.json";

function constant(path, name) {
  const match = read(path).match(new RegExp(`^const ${name}(?::\\s*\\w+)? = (\\d+);`, "m"));
  if (!match) throw new Error(`${path}: no "const ${name} = <number>;" to read.`);
  return Number(match[1]);
}

const formats = Object.fromEntries(Object.entries(FORMATS).map(([key, [path, name]]) => [key, constant(path, name)]));
const versions = Object.fromEntries(DEMOS.map((path) => [path, constant(path, "DATA_VERSION")]));

if (process.argv.includes("--write")) {
  writeFileSync(join(root, PIN), `${JSON.stringify({ formats, dataVersions: versions }, null, 2)}\n`);
  process.exit(0);
}

const pin = JSON.parse(read(PIN));
const changed = Object.keys(formats).filter((key) => formats[key] !== pin.formats[key]);
const errors = [];

if (changed.length > 0) {
  const what = changed.map((key) => `${key} ${pin.formats[key]} -> ${formats[key]}`).join(", ");
  const stale = DEMOS.filter((path) => versions[path] <= pin.dataVersions[path]);
  for (const path of stale) {
    errors.push(`${path}: the storage format changed (${what}), so a returning visitor's database no longer opens. Raise DATA_VERSION.`);
  }
  if (stale.length === 0) errors.push(`${PIN}: record the new formats (${what}).`);
}
for (const path of DEMOS) {
  if (changed.length === 0 && versions[path] !== pin.dataVersions[path]) {
    errors.push(`${PIN}: ${path} has DATA_VERSION ${versions[path]}, the pin has ${pin.dataVersions[path]}.`);
  }
}

if (errors.length > 0) {
  console.error(errors.join("\n"));
  console.error("Then run `node scripts/check-data-version.mjs --write` to record the formats and data versions.");
  process.exit(1);
}
