/**
 * Builds, in memory, wasm modules that expose engine internals the ABI does
 * not export, so the checks in this directory call the engine's own code.
 * Each module is compiled from `packages/kv/engine/` with the shipped flags
 * (engine/build.sh): the harness entry adds exports, and a binaryen pass
 * exports a few module-local functions and globals by their internal name.
 *
 * The shipped binary itself is `packages/kv/wasm/engine.wasm`; `shipped()`
 * opens it for checks that go through the ABI only.
 */
import asc from "assemblyscript/asc";
import { Transform } from "assemblyscript/transform";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compareBytes } from "../../../src/bytes.js";
import { flatEngine, type EngineExports, type FlatEngine } from "../../../src/store/engine.js";
import { blockBytes, blockEntries, decodeIndex, type EncodedRun } from "../../../src/store/sst.js";

export const KV = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const SHIPPED_FLAGS = ["--runtime", "engine/runtime", "--use", "abort=", "--noAssert", "--optimizeLevel", "3", "--shrinkLevel", "2"];

const ENGINE_HARNESS = `export * from "./engine/index";
import { Bytes, compareBytes, commonPrefix } from "./engine/buf";
import { crcUpdate, crc32Combine } from "./engine/crc32";
import { keyHash, appendBloom } from "./engine/bloom";
import { BlockWalk } from "./engine/sst";

const hwalk = new BlockWalk();
export function h_new_bytes(): usize { return changetype<usize>(new Bytes()); }
export function h_bytes_ptr(b: usize): usize { return changetype<Bytes>(b).ptr; }
export function h_bytes_len(b: usize): usize { return changetype<Bytes>(b).len; }
export function h_bytes_clear(b: usize): void { changetype<Bytes>(b).clear(); }
export function h_bytes_push_u32(b: usize, v: u32): void { changetype<Bytes>(b).pushU32(v); }
export function h_compare(a: usize, an: usize, b: usize, bn: usize): i32 { return compareBytes(a, an, b, bn); }
export function h_common(a: usize, an: usize, b: usize, bn: usize): usize { return commonPrefix(a, an, b, bn); }
export function h_crc_update(c: u32, p: usize, n: usize): u32 { return crcUpdate(c, p, n); }
export function h_crc_combine(a: u32, b: u32, n: usize): u32 { return crc32Combine(a, b, n); }
export function h_key_hash(p: usize, n: usize): u32 { return keyHash(p, n); }
export function h_append_bloom(out: usize, hashes: usize): usize { return appendBloom(changetype<Bytes>(out), changetype<Bytes>(hashes)); }
export function h_varint(block: usize, at: usize, end: usize): i64 { hwalk.at = at; return hwalk.varint(block, end); }
export function h_varint_at(): usize { return hwalk.at; }
`;

const ALLOC_HARNESS = `import { free, tryAlloc, tryRealloc } from "./engine/alloc";
export function alloc(size: usize): usize { return tryAlloc(size); }
export function realloc(ptr: usize, size: usize): usize { return tryRealloc(ptr, size); }
export function release(ptr: usize): void { free(ptr); }
export function heapStart(): usize { return ((__heap_base + 4 + 7) & ~7) - 4; }
`;

type Exposed = { readonly functions: Record<string, string>; readonly globals: Record<string, string> };

/** Exports module-local functions and globals under the given names. */
function exposing(what: Exposed): typeof Transform {
  return class extends Transform {
    afterCompile(m: any) {
      const b = (this as any).binaryen;
      for (const [internal, name] of Object.entries(what.functions)) {
        if (!m.getFunction(internal)) throw new Error(`harness: ${internal} was not compiled`);
        m.addFunctionExport(internal, name);
      }
      for (const [internal, name] of Object.entries(what.globals)) {
        if (!m.getGlobal(internal)) throw new Error(`harness: no global ${internal}`);
        m.addFunction(`~harness/${name}`, b.none, b.i32, [], m.global.get(internal, b.i32));
        m.addFunctionExport(`~harness/${name}`, name);
      }
    }
  } as unknown as typeof Transform;
}

async function compile(entry: string, source: string, flags: string[], expose: Exposed): Promise<WebAssembly.Module> {
  let binary: Uint8Array | undefined;
  const { error, stderr } = await asc.main([entry, "--baseDir", KV, ...SHIPPED_FLAGS, ...flags, "--outFile", "out.wasm"], {
    transforms: [exposing(expose)],
    readFile: (name: string, baseDir: string) => {
      if (name === entry) return source;
      try {
        return readFileSync(join(baseDir, name), "utf8");
      } catch {
        return null;
      }
    },
    writeFile: (name: string, contents: Uint8Array) => {
      if (name === "out.wasm") binary = contents;
    },
  } as any);
  if (error || !binary) throw new Error(`${entry} did not build: ${error?.message ?? "no output"}\n${stderr.toString()}`);
  return new WebAssembly.Module(binary as BufferSource);
}

export type EngineHarness = EngineExports & {
  h_new_bytes(): number;
  h_bytes_ptr(b: number): number;
  h_bytes_len(b: number): number;
  h_bytes_clear(b: number): void;
  h_bytes_push_u32(b: number, v: number): void;
  h_compare(a: number, an: number, b: number, bn: number): number;
  h_common(a: number, an: number, b: number, bn: number): number;
  h_crc_update(c: number, p: number, n: number): number;
  h_crc_combine(a: number, b: number, n: number): number;
  h_key_hash(p: number, n: number): number;
  h_append_bloom(out: number, hashes: number): number;
  h_varint(block: number, at: number, end: number): bigint;
  h_varint_at(): number;
  h_write_varint(bytes: number, v: number): void;
  h_mix(h: number): number;
  h_mult_mod_p(a: number, b: number): number;
  h_tables(): number;
};

let engineModule: Promise<WebAssembly.Module> | undefined;

/** A fresh instance of the engine with its internals exported. */
export async function engineHarness(): Promise<EngineHarness> {
  engineModule ??= compile("harness.ts", ENGINE_HARNESS, [], {
    functions: { "engine/sst/writeVarint": "h_write_varint", "engine/bloom/mix": "h_mix", "engine/crc32/multModP": "h_mult_mod_p" },
    globals: { "engine/crc32/TABLES": "h_tables" },
  });
  return new WebAssembly.Instance(await engineModule, {}).exports as unknown as EngineHarness;
}

export type AllocHarness = {
  memory: WebAssembly.Memory;
  alloc(size: number): number;
  realloc(ptr: number, size: number): number;
  release(ptr: number): void;
  heapStart(): number;
  /** The allocator's free list head and heap end, module-local globals. */
  list(): number;
  end(): number;
};

const allocModules = new Map<number, Promise<WebAssembly.Module>>();

/** The allocator alone, with memory capped at `maxPages`, compiled once per cap. */
export function allocModule(maxPages: number): Promise<WebAssembly.Module> {
  let module = allocModules.get(maxPages);
  if (!module) {
    module = compile("alloc-harness.ts", ALLOC_HARNESS, ["--initialMemory", "1", "--maximumMemory", String(maxPages)], {
      functions: {},
      globals: { "engine/alloc/list": "list", "engine/alloc/end": "end" },
    });
    allocModules.set(maxPages, module);
  }
  return module;
}

export async function allocHarness(maxPages: number): Promise<AllocHarness> {
  return new WebAssembly.Instance(await allocModule(maxPages), {}).exports as unknown as AllocHarness;
}

const shippedModule = () => new WebAssembly.Module(readFileSync(join(KV, "wasm/engine.wasm")));
let shippedCache: WebAssembly.Module | undefined;

/** A fresh instance of the shipped `wasm/engine.wasm`, behind the host bridge. */
export function shipped(): FlatEngine {
  shippedCache ??= shippedModule();
  return flatEngine(new WebAssembly.Instance(shippedCache, {}));
}

/** Exit non-zero with `message` and the failing input. */
export function fail(message: string, input?: unknown): never {
  console.error(`FAIL ${message}`);
  if (input !== undefined) console.error(typeof input === "string" ? input : JSON.stringify(input, replacer));
  process.exit(1);
}

function replacer(_: string, v: unknown): unknown {
  if (v instanceof Uint8Array) return `0x${Buffer.from(v).toString("hex")}`;
  if (typeof v === "bigint") return v.toString();
  return v;
}

/** Run a z3 proof script next to this file; exit non-zero when it does not print `PROVED`. */
export function proveWithZ3(script: string): void {
  const path = join(dirname(fileURLToPath(import.meta.url)), script);
  const r = spawnSync("python3", ["-I", path], { encoding: "utf8" });
  process.stdout.write(r.stdout);
  if (r.status !== 0 || !/PROVED/.test(r.stdout)) fail(`z3 ${script} exited ${r.status}`, r.stderr);
}

function shortestAbove(a: Uint8Array, b: Uint8Array): Uint8Array {
  for (let n = 0; n <= b.length; n++) if (compareBytes(b.subarray(0, n), a) > 0) return b.subarray(0, n);
  throw new Error("b is not above a");
}

/** Each block's keys and separator, read back with the TypeScript decoders. */
function blocksOf(run: EncodedRun): { sep: Uint8Array; keys: Uint8Array[] }[] {
  const index = decodeIndex(run.end.index, run.end.bytes);
  const view = new DataView(run.body.buffer, run.body.byteOffset, run.body.byteLength);
  return [...index.sepEnd].map((end, i) => {
    const from = i === 0 ? 0 : index.sepEnd[i - 1]!;
    const take = blockEntries(blockBytes(run.body, view, index.blockStart[i]!, index.blockStart[i + 1]! - index.blockStart[i]!));
    const keys: Uint8Array[] = [];
    for (let e = take(); e; e = take()) keys.push(e.key.slice());
    return { sep: index.sepBytes.slice(from, end), keys };
  });
}

/** Fails unless every block's separator is the shortest prefix of its first key above the block before (block 0: its first key). Returns the block count. */
export function checkSeparators(run: EncodedRun, what: unknown): number {
  const blocks = blocksOf(run);
  blocks.forEach(({ sep, keys }, i) => {
    if (!keys.length) fail("a block of a non-empty run holds no key", what);
    const first = keys[0]!;
    if (i === 0) {
      if (compareBytes(sep, first) !== 0) fail("block 0's separator is not its first key", { what, sep, first });
      return;
    }
    const last = blocks[i - 1]!.keys.at(-1)!;
    const want = shortestAbove(last, first);
    if (compareBytes(sep, want) !== 0) fail("separator is not the shortest prefix of the block's first key above the last key before it", { what, block: i, last, first, sep, want });
  });
  return blocks.length;
}
