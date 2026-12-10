import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

const NAME = "public-api";
const enc = new TextEncoder();
const dec = new TextDecoder();

type Api = {
  openDb: typeof import("@opfs-lsm/kv").openDb;
  preloadEngine: typeof import("@opfs-lsm/kv").preloadEngine;
  ClosedError: typeof import("@opfs-lsm/kv").ClosedError;
};

type TestingApi = {
  openHarnessDb: typeof import("@opfs-lsm/kv/testing").openHarnessDb;
  __resetMemoryFsForTests: typeof import("@opfs-lsm/kv/testing").__resetMemoryFsForTests;
  MemoryFs: typeof import("@opfs-lsm/kv/testing").MemoryFs;
  ingest: typeof import("@opfs-lsm/kv/testing").ingest;
};

let api: Api;
let testing: TestingApi;
let closeDb: (() => Promise<void>) | undefined;

function exportFile(spec: string): string {
  const href = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "console.log(import.meta.resolve(process.argv[1], process.argv[2]))",
      spec,
      import.meta.url,
    ],
    { encoding: "utf8" },
  ).trim();
  return fileURLToPath(href);
}

function wipe(): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(`opfs-lsm-wal/${NAME}`);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();
  });
}

beforeAll(async () => {
  const entry = exportFile("@opfs-lsm/kv");
  expect(entry.endsWith("/dist/index.js")).toBe(true);
  expect(existsSync(entry)).toBe(true);
  api = (await import(entry)) as Api;
  const testingEntry = exportFile("@opfs-lsm/kv/testing");
  expect(testingEntry.endsWith("/dist/testing.js")).toBe(true);
  testing = (await import(testingEntry)) as TestingApi;
});

afterEach(async () => {
  await closeDb?.();
  closeDb = undefined;
  testing?.__resetMemoryFsForTests(NAME);
  await wipe();
});

describe("public API", () => {
  it("resolves the SharedWorker and testing exports from the package exports map", () => {
    const worker = exportFile("@opfs-lsm/kv/shared-worker");
    expect(existsSync(worker)).toBe(true);
    expect(worker.endsWith("/dist/host/shared-worker.js")).toBe(true);
    expect(typeof api.openDb).toBe("function");
  });

  it("exports only the tuple codec an app uses from @opfs-lsm/kv/tuple", async () => {
    const tuple = await import(exportFile("@opfs-lsm/kv/tuple"));
    expect(Object.keys(tuple).sort()).toEqual(["decodeTuple", "encodeTuple", "tupleBounds"]);
  });

  it("exports the helpers kv's own packages use from @opfs-lsm/kv/internal", async () => {
    const internal = await import(exportFile("@opfs-lsm/kv/internal"));
    expect(Object.keys(internal).sort()).toEqual(["LIMITS", "ROW_OVERHEAD", "asciiAt", "skipTuple", "stringPrefixBounds"]);
  });

  it("leaves writerId off the Db type", () => {
    const types = exportFile("@opfs-lsm/kv").replace(/\.js$/, ".d.ts");
    const program = ts.createProgram([types], { noEmit: true });
    const checker = program.getTypeChecker();
    const entry = checker.getSymbolAtLocation(program.getSourceFile(types)!)!;
    const db = checker.getExportsOfModule(entry).find((s) => s.name === "Db")!;
    const props = checker.getDeclaredTypeOfSymbol(checker.getAliasedSymbol(db)).getProperties().map((p) => p.name);
    expect(props).toContain("name");
    expect(props).not.toContain("writerId");
  });

  it("takes the sizes in openHarnessDb only", () => {
    const dist = path.dirname(exportFile("@opfs-lsm/kv"));
    const file = path.join(dist, "sizes-check.ts");
    const source = `import { openDb } from "./index.js";
import { openHarnessDb } from "./testing.js";
void openDb({ name: "a", cacheBytes: 1 });
// @ts-expect-error memtableBytes is a test option
void openDb({ name: "a", memtableBytes: 1 });
// @ts-expect-error compactionMemoryBytes is a test option
void openDb({ name: "a", compactionMemoryBytes: 1 });
// @ts-expect-error reserveBytes is a test option
void openDb({ name: "a", reserveBytes: 0 });
void openHarnessDb({ name: "a", memtableBytes: 1, compactionMemoryBytes: 1, reserveBytes: 0 });
`;
    const options: ts.CompilerOptions = {
      noEmit: true,
      strict: true,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      target: ts.ScriptTarget.ES2022,
      lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
      skipLibCheck: true,
    };
    const host = ts.createCompilerHost(options);
    const { getSourceFile, fileExists, readFile } = host;
    host.getSourceFile = (name, ...rest) => (name === file ? ts.createSourceFile(name, source, ts.ScriptTarget.ES2022) : getSourceFile(name, ...rest));
    host.fileExists = (name) => name === file || fileExists(name);
    host.readFile = (name) => (name === file ? source : readFile(name));
    const errors = ts.getPreEmitDiagnostics(ts.createProgram([file], options, host)).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    expect(errors).toEqual([]);
  });

  it("preloads the wasm engine from the package entry", async () => {
    await expect(api.preloadEngine()).resolves.toBeUndefined();
  });

  it("runs put, get, batch, update, view, changes, ingest, and close", async () => {
    const fs = new testing.MemoryFs();
    const db = await testing.openHarnessDb({
      name: NAME,
      fs,
      maxWalBytes: 1 << 30,
    });
    closeDb = () => db.close();

    const kinds: string[] = [];
    const stop = db.changes((event) => {
      kinds.push(event.kind);
    });

    await db.put(enc.encode("a"), enc.encode("1"));
    expect(dec.decode((await db.get(enc.encode("a")))!)).toBe("1");

    await db.batch((tx) => {
      tx.put(enc.encode("b"), enc.encode("2"));
    });
    expect(dec.decode((await db.get(enc.encode("b")))!)).toBe("2");

    await db.update([enc.encode("a")], ([cur], tx) => {
      tx.put(enc.encode("a"), enc.encode(`${dec.decode(cur!)}!`));
    });
    expect(dec.decode((await db.get(enc.encode("a")))!)).toBe("1!");

    const viewed = await db.view(async (snap) =>
      dec.decode((await snap.get(enc.encode("b")))!),
    );
    expect(viewed).toBe("2");

    const ingested = await testing.ingest(db);
    expect(ingested.generation).toBeGreaterThan(0);
    expect(kinds).toContain("append");
    stop();

    await db.close();
    closeDb = undefined;
    await expect(db.get(enc.encode("a"))).rejects.toBeInstanceOf(api.ClosedError);
  });
});
