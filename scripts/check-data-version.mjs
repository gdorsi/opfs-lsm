// A demo database written with one storage format does not open with the next: the home page then shows an error
// instead of the app. Each demo names its database after its DATA_VERSION, and examples/data-version.json records
// the formats that DATA_VERSION was written with. This check fails when a format changes and a demo's DATA_VERSION
// does not, and when a demo's schema changes and its DATA_VERSION does not.
import { createHash } from "node:crypto";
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
/** Each demo's docstore schema, as `demo: file`. A change to it changes what that demo's database holds. */
const SCHEMAS = {
  "examples/linearlite-docstore/src/main.tsx": "examples/linearlite-docstore/src/model.ts",
  "examples/linearlite-tanstackdb/src/app/open.ts": "examples/linearlite-tanstackdb/src/backends/kv.ts",
};
const PIN = "examples/data-version.json";

function constant(path, name) {
  const match = read(path).match(new RegExp(`^const ${name}(?::\\s*\\w+)? = (\\d+);`, "m"));
  if (!match) throw new Error(`${path}: no "const ${name} = <number>;" to read.`);
  return Number(match[1]);
}

const formats = Object.fromEntries(Object.entries(FORMATS).map(([key, [path, name]]) => [key, constant(path, name)]));
const versions = Object.fromEntries(DEMOS.map((path) => [path, constant(path, "DATA_VERSION")]));

/** A hash of the `defineSchema({ ... })` call of `path`, through its closing line, without comments and spacing. */
function schemaHash(path) {
  const match = read(path).match(/^export const schema = defineSchema\(\{\n[\s\S]*?\n\}\);$/m);
  if (!match) throw new Error(`${path}: no "export const schema = defineSchema({" ... "});" to read.`);
  const code = match[0].replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "").replace(/\s+/g, " ");
  return createHash("sha256").update(code).digest("hex").slice(0, 12);
}
const schemas = Object.fromEntries(DEMOS.map((demo) => [demo, schemaHash(SCHEMAS[demo])]));

if (process.argv.includes("--write")) {
  writeFileSync(join(root, PIN), `${JSON.stringify({ formats, schemas, dataVersions: versions }, null, 2)}\n`);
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
const reshaped = DEMOS.filter((demo) => schemas[demo] !== pin.schemas?.[demo]);
for (const demo of reshaped) {
  if (versions[demo] <= pin.dataVersions[demo]) {
    errors.push(`${demo}: the schema in ${SCHEMAS[demo]} changed, so a returning visitor's database no longer reads the same. Raise DATA_VERSION.`);
  } else errors.push(`${PIN}: record the new schema of ${SCHEMAS[demo]}.`);
}
for (const path of DEMOS) {
  if (changed.length === 0 && !reshaped.includes(path) && versions[path] !== pin.dataVersions[path]) {
    errors.push(`${PIN}: ${path} has DATA_VERSION ${versions[path]}, the pin has ${pin.dataVersions[path]}.`);
  }
}

if (errors.length > 0) {
  console.error(errors.join("\n"));
  console.error("Then run `node scripts/check-data-version.mjs --write` to record the formats and data versions.");
  process.exit(1);
}
