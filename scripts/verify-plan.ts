/**
 * Lists the checks a diff needs, from the table below.
 *
 *   node scripts/verify-plan.ts [--base <ref>] [--files a,b:symbol] [--json]
 *   node scripts/verify-plan.ts --check   # every glob, symbol, script, test file and drive still exists
 *
 * The diff is everything since the merge-base with origin/main: commits,
 * staged, unstaged and untracked files. `--files` replaces it; `path:symbol`
 * stands for a change to that symbol, a bare path for a change to every line.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

type Row = {
  /** The change, in a reviewer's words. */
  why: string;
  /** Globs over repo paths. */
  files: string[];
  /** When set, the row fires only when one matches a changed line or its enclosing declarations. */
  symbols?: RegExp[];
  /** Exact commands, run from the repo root. */
  run: string[];
  /** Commands that run only under a condition the diff cannot show. */
  when?: Record<string, string[]>;
  /** A check with no command. */
  manual?: string;
};

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The names each implicit check imports from a package's source: a change to one can break the invariant the check states. */
function implicitRows(row: Omit<Row, "files" | "symbols">): Row[] {
  const names = new Map<string, Set<string> | undefined>();
  for (const file of listFiles().filter((path) => /^packages\/[^/]+\/formal\/implicit\/.*\.ts$/.test(path))) {
    for (const [, clause, spec] of readFileSync(join(root, file), "utf8").matchAll(/^import\s+(?:type\s+)?([^"]*?)\s*from\s*"(\.[^"]+)"/gm)) {
      const path = normalize(join(dirname(file), spec)).replace(/\.js$/, ".ts");
      if (!/^packages\/[^/]+\/(src|engine)\//.test(path) || !existsSync(join(root, path))) continue;
      const braces = /^\{([^}]*)\}$/.exec(clause)?.[1];
      // A default or namespace import names the whole file.
      const known = names.has(path) ? names.get(path) : new Set<string>();
      if (!braces || !known) {
        names.set(path, undefined);
        continue;
      }
      for (const name of braces.split(",")) {
        const id = name.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0];
        if (id) known.add(id);
      }
      names.set(path, known);
    }
  }
  return [...names].sort(([a], [b]) => a.localeCompare(b)).map(([path, ids]) => ({ ...row, files: [path], ...(ids && { symbols: w(...ids) }) }));
}

function git(args: string[]): string {
  return execFileSync("git", ["-c", "core.quotePath=false", ...args], { cwd: root, encoding: "utf8", maxBuffer: 256 << 20 });
}

let files: string[] | undefined;
function listFiles(): string[] {
  files ??= git(["ls-files", "--cached", "--others", "--exclude-standard"])
    .split("\n")
    .filter((path) => path && existsSync(join(root, path)));
  return files;
}

const w = (...names: string[]): RegExp[] => names.map((name) => new RegExp(`\\b${name}\\b`));
const src = (path: string): string => `packages/kv/src/${path}`;

const kv = (script: string): string => `pnpm --filter @opfs-lsm/kv ${script}`;
const vitest = (dir: string, test: string, env = ""): string => `cd ${dir} && ${env ? `${env} ` : ""}pnpm exec vitest run ${test}`;
/** A package whose tests run on node:test through tsx, as its `test` script does. */
const nodeTest = (dir: string, test: string, env = ""): string =>
  `cd ${dir} && ${env ? `${env} ` : ""}pnpm exec tsx --conditions=opfs-lsm-source --test ${test}`;
const kvTest = (test: string, env = ""): string => vitest("packages/kv", test, env);
const drive = (feature: string): string => `pnpm verify:chrome drive ${feature}`;
const jazzer = (target: string): string => kv(`fuzz:jazzer ${target} 600`);

const FORMAL_ALL = kv("formal:kv");
const MULTI_HANDLE = kvTest("tests/sim/multi-handle.test.ts", "KV_MODEL_RUNS=2000");
const CRASH_LONG = kvTest("tests/sim/crash-enum.test.ts", "KV_CRASH_RUNS=300 KV_CRASH_PAIRS=200");
const CHURN = kvTest("tests/sim/crash-enum.test.ts -t churn");
const KILL_10 = kv("kill-chrome --minutes 10");
const DECODER_FUZZ = ["sst-read", "sst-decode", "manifest", "wal-row", "engine-scan"].map(jazzer);
const ENGINE_FUZZ = ["engine-encode", "engine-merge"].map(jazzer);
const PERF = "you claim a speedup";

const INGEST = { why: "WAL append or ack, ingestChunk, readUningested, advanceIngested", run: [FORMAL_ALL] };
const WRITE_ORDER = {
  why: "The write order of ingest, compaction install or reclaim, reconcile, adopt, manifest numbering, or the open path",
  run: [
    kv("formal:power-loss"),
    kv("formal:crash-table"),
    CRASH_LONG,
    kvTest("tests/sim/io-error-crash.test.ts", "KV_CRASH_PAIRS=20"),
    kv("power-loss-chrome"),
    KILL_10,
  ],
};
const UPDATE = {
  why: "update, the header of a WAL row, or how a tab lands its own append",
  run: [kv("formal:update-exact"), kvTest("tests/update.test.ts"), MULTI_HANDLE],
};
const GENERATION_LOAD = {
  why: "Generation loading in db.ts or the reclaim lock",
  run: [kv("formal:reclaim-hold"), kv("formal:power-loss"), CHURN, MULTI_HANDLE],
};
const SWEEP = {
  why: "When the host sweeps, or what the read worker posts on opfs-lsm-released/<name>",
  run: [kv("formal:reclaim-hold"), kv("formal:power-loss"), kvTest("tests/reclaim-quiet.test.ts"), CHURN, drive("two-tab")],
};
const POINT_GET = {
  why: "Point get versus SST, including tombstones",
  run: [kv("formal:wal-over-sst"), kv("formal:ingest-visibility")],
  when: { "the OPFS read after ingest changed": [drive("bench kv/")] },
};
const VIEW = { why: "view(), the memtable pin, or how the memtable applies a record or a range delete", run: [kv("formal:view-pin")] };
const LARGE = {
  why: "Large values: how a tab pins a state, what the host frees, the strict commit of a flush, or the intact rule of recovery",
  run: [
    kv("formal:value-hold"),
    kv("formal:power-loss"),
    kv("formal:crash-table"),
    kvTest("tests/large-"),
    vitest("packages/docstore", "tests/large-docs.test.ts"),
  ],
};
const MERGE = {
  why: "SST merge, compaction, or the on-disk format those paths read",
  run: [kv("formal:compact-preserve"), kv("test"), drive("bench kv/")],
};
const DESTROY = {
  why: "destroyDb, the opfs-lsm-destroyed row, the open lock, recovery rule 0, or the host's opens that never create",
  run: [
    kv("formal:power-loss"),
    CRASH_LONG,
    kvTest("tests/sim/close-random.test.ts", "KV_CLOSE_SEEDS=1000"),
    drive("destroy"),
    kv("power-loss-chrome --destroy"),
    KILL_10,
  ],
};
const FOLLOW = {
  why: "How a tab follows another: a BroadcastChannel row, catchUp, follow, advance, or changes()",
  run: [
    kv("formal:gen-switch"),
    kvTest("tests/sim/tab-follow.test.ts", "KV_FOLLOW_DEPTH=4"),
    kvTest("tests/sim/in-flight-feed.test.ts", "KV_INFLIGHT_SEEDS=400"),
    MULTI_HANDLE,
  ],
};
const GEN_SWITCH = { why: "How a tab installs a generation and announces changes", run: [kv("formal:gen-switch")] };
const RECLAIM_HOLD = { why: "What a tab holds open against the host's removals", run: [kv("formal:reclaim-hold")] };
const POWER_LOSS = { why: "Recovery, the head move, manifest numbering, repair or destroy", run: [kv("formal:power-loss"), kv("formal:crash-table")] };
const STAGED = {
  why: "The staged writer of BrowserFs, the probe that picks it, or the dedicated Worker host",
  run: [kvTest("tests/staged-writer.test.ts"), kvTest("tests/worker-entry.test.ts"), drive("two-tab-staged"), kv("kill-chrome --staged --minutes 5")],
};
const TWO_HOSTS = {
  why: "What one host holds while another host writes the same database, or how compaction passes take turns",
  run: [
    kvTest("tests/two-hosts.test.ts"),
    kvTest("tests/coalesced.test.ts"),
    kvTest("tests/sim/two-hosts.test.ts", "KV_TWOHOSTS_SEEDS=400"),
    drive("two-tab-dedicated"),
    drive("freeze"),
    kv("kill-chrome --hosts dedicated --minutes 5"),
  ],
};
const RESERVE = {
  why: "The reserve size, onStorageFull, the reserve file, the storage-full offer or its Web Lock",
  run: [
    kvTest("tests/reserve.test.ts"),
    kvTest("tests/reserve-step.test.ts"),
    kvTest("tests/wal-full.test.ts"),
    kvTest("tests/sim/wal-full-random.test.ts", "KV_WALFULL_SEEDS=400"),
    drive("quota"),
  ],
  when: { "the WAL append changed": [FORMAL_ALL] },
};
const IMPLICIT = {
  why: "Code a check under packages/*/formal/implicit/ names",
  run: ["pnpm formal:implicit"],
  when: { "you fixed a bug a counterexample found": ["pnpm formal:implicit --cex"] },
};
const DECODER = { why: "A decoder or the on-disk format", run: ["pnpm test", ...DECODER_FUZZ] };
const example = (name: string, manual: string): Row => ({
  why: `examples/${name}`,
  files: [`examples/${name}/**`],
  run: ["test", "check", "build"].map((script) => `pnpm --filter @opfs-lsm/example-${name} ${script}`),
  manual,
});

const ROWS: Row[] = [
  { ...INGEST, files: [src("host/ingest.ts")] },
  { ...INGEST, files: [src("idb/wal.ts")], symbols: [/\bappend/, ...w("readUningested", "advanceIngested")] },
  { ...INGEST, files: [src("host/engine-host.ts")], symbols: w("ingestChunk") },

  { ...WRITE_ORDER, files: [src("host/ingest.ts"), src("host/publish.ts"), src("host/reclaim.ts"), src("recover.ts")] },
  { ...WRITE_ORDER, files: [src("host/compact.ts"), src("host/engine-host.ts")], symbols: w("installStep", "publishGeneration", "reclaim") },
  { ...WRITE_ORDER, files: [src("idb/wal.ts")], symbols: w("adopt") },
  { ...WRITE_ORDER, files: [src("store/generation.ts")], symbols: w("manifestNumbers") },
  { ...WRITE_ORDER, files: [src("db.ts")], symbols: w("openDb", "openOn", "catchUpToWal") },

  { ...UPDATE, files: [src("db.ts")], symbols: w("update", "updateOnce", "commit", "landed") },
  { ...UPDATE, files: [src("idb/wal.ts")], symbols: w("rowValid", "encodeOps", "decodeOps") },
  { why: "The head move of adopt", files: [src("idb/wal.ts")], symbols: w("adopt"), run: [kv("formal:update-exact")] },

  { ...GENERATION_LOAD, files: [src("db.ts")], symbols: w("sync", "write", "load") },
  { ...GENERATION_LOAD, files: [src("locks.ts"), src("host/engine-host.ts")], symbols: w("holdingFiles", "unlessHeld") },

  { ...SWEEP, files: [src("host/reclaim.ts")] },
  { ...SWEEP, files: [src("host/engine-host.ts")], symbols: w("reclaim", "sweepIdle", "sweep") },
  { ...SWEEP, files: [src("locks.ts"), src("opfs/read-worker.ts")], symbols: w("releasedChannel") },

  { ...POINT_GET, files: [src("store/read.ts"), src("db.ts"), src("view.ts")], symbols: w("pointGet", "keysReader", "latestSstEntry") },
  { ...POINT_GET, files: [src("db.ts")], symbols: w("get") },

  { ...VIEW, files: [src("view.ts")] },
  { ...VIEW, files: [src("db.ts")], symbols: w("view") },
  { ...VIEW, files: [src("store/memtable.ts")], symbols: w("pin", "range", "apply", "removeCovered", "advanceTo") },

  { ...LARGE, files: [src("host/values.ts"), src("store/fold.ts")] },
  { ...LARGE, files: [src("locks.ts")], symbols: w("holdPin", "pinState", "pinsOf", "openLock") },
  { ...LARGE, files: [src("db.ts")], symbols: w("repin", "holdPin", "pinState", "load", "release", "openOn") },
  { ...LARGE, files: [src("idb/wal.ts")], symbols: w("storedValues", "deleteValues", "hasValues", "syncAppends") },
  { ...LARGE, files: [src("host/engine-host.ts")], symbols: w("collectValues", "freeValues") },
  { ...LARGE, files: [src("recover.ts")], symbols: w("intact") },
  { ...LARGE, files: [src("store/sst.ts"), src("store/engine.ts")], symbols: w("TAG_LARGE", "REF_BYTES"), run: [...LARGE.run, kv("formal:compact-preserve")] },

  {
    ...MERGE,
    files: [
      "packages/kv/engine/merge.ts",
      "packages/kv/engine/sst.ts",
      "packages/kv/tests/oracle/merge-ts.ts",
      src("host/compact.ts"),
      src("store/sst.ts"),
    ],
  },
  { ...MERGE, files: [src("store/read.ts")], symbols: w("latestSstEntry") },
  { ...MERGE, files: [src("store/levels.ts")], symbols: w("planCompaction", "bottom") },

  { ...DESTROY, files: [src("destroy.ts"), src("idb/destroyed.ts")] },
  { ...DESTROY, files: [src("locks.ts"), src("db.ts")], symbols: w("openLock") },
  { ...DESTROY, files: [src("recover.ts")], symbols: [/^\s*\* 0\./m, ...w("destroyedTop", "recordEmpty")] },
  { ...DESTROY, files: [src("host/engine-host.ts"), src("opfs/browser-fs.ts")], symbols: w("openExistingWal", "findBrowserFs") },

  { ...FOLLOW, files: [src("changes.ts"), src("row-post.ts")] },
  { ...FOLLOW, files: [src("db.ts")], symbols: w("catchUp", "follow", "advance", "applyRecord", "announce", "onMessage", "deleteRange") },

  { ...GEN_SWITCH, files: [src("db.ts")], symbols: w("catchUp", "follow", "load", "has", "old", "advance", "applyRecord", "onMessage", "landed", "write") },
  { ...GEN_SWITCH, files: [src("store/memtable.ts")], symbols: w("apply", "advanceTo") },
  { ...GEN_SWITCH, files: [src("turns.ts")], symbols: w("coalesced") },
  { ...GEN_SWITCH, files: [src("idb/wal.ts")], symbols: w("advanceIngested") },

  { ...RECLAIM_HOLD, files: [src("db.ts")], symbols: w("retrying", "load", "release", "view") },
  { ...RECLAIM_HOLD, files: [src("opfs/browser-fs.ts")], symbols: w("open", "removeUnlessOpen") },
  { ...RECLAIM_HOLD, files: [src("host/reclaim.ts")], symbols: w("reclaimRuns") },

  { ...POWER_LOSS, files: [src("recover.ts"), src("host/ingest.ts"), src("destroy.ts"), src("idb/destroyed.ts")] },
  { ...POWER_LOSS, files: [src("idb/wal.ts")], symbols: w("adopt", "advanceIngested", "emptyWal") },
  { ...POWER_LOSS, files: [src("host/compact.ts")], symbols: w("installStep") },
  { ...POWER_LOSS, files: [src("host/engine-host.ts")], symbols: w("reclaim", "sweepIdle", "fold", "sweep", "openExistingWal") },
  { ...POWER_LOSS, files: [src("host/reclaim.ts")], symbols: w("reclaimManifests") },
  { ...POWER_LOSS, files: [src("locks.ts")], symbols: w("unlessHeld") },
  { ...POWER_LOSS, files: [src("db.ts")], symbols: w("openDb", "catchUpToWal") },
  { ...POWER_LOSS, files: [src("opfs/browser-fs.ts")], symbols: w("removeFolder", "findBrowserFs") },

  { why: "openDb, the SharedWorker, or cross-tab visibility", files: [src("host/shared-worker.ts")], run: [drive("two-tab")] },
  { why: "openDb, the SharedWorker, or cross-tab visibility", files: [src("db.ts")], symbols: w("openDb"), run: [drive("two-tab")] },

  {
    why: "The read worker: how a tab opens, reads and closes a run file, the run lock, or quiesce",
    files: [src("opfs/worker-reads.ts"), src("opfs/read-worker.ts"), src("opfs/spans.ts"), src("opfs/read-protocol.ts")],
    run: [kvTest("tests/worker-reads.test.ts"), drive("two-tab"), drive("destroy"), drive("freeze"), KILL_10],
    when: { [PERF]: [drive("bench kv/ tracker/")] },
  },

  { why: "BrowserFs, the SharedWorker port, or any Web Lock", files: [src("opfs/browser-fs.ts"), src("host/port-client.ts"), src("host/shared-worker.ts"), src("locks.ts")], run: [KILL_10] },
  { why: "How a tab's client of the host worker fails when that worker does not load", files: [src("host/port-client.ts"), src("db.ts"), src("harness.ts")], symbols: w("createPortIngestClient"), run: [drive("noworker")] },
  { why: "BrowserFs, the SharedWorker port, or any Web Lock", files: [src("**")], symbols: [/navigator\.locks/, ...w("withLock")], run: [KILL_10] },

  { ...STAGED, files: [src("opfs/browser-fs.ts")], symbols: w("stage", "fileWrites") },
  { ...STAGED, files: [src("host/engine-host.ts"), src("host/metered-worker.ts"), src("host/shared-worker.ts")], symbols: w("fileWrites", "serveWorker") },
  { ...STAGED, files: [src("db.ts"), src("host/port-client.ts")], symbols: w("dedicatedHost", "createPortIngestClient") },

  { ...TWO_HOSTS, files: [src("host/engine-host.ts"), src("host/reclaim.ts"), src("host/reserve.ts")], symbols: w("trusted", "swept", "pending", "l0Stop", "l0StopRuns", "saveReserve", "readReserve") },
  { ...TWO_HOSTS, files: [src("locks.ts")], symbols: w("watchLock") },
  { ...TWO_HOSTS, files: [src("turns.ts")], symbols: w("coalesced") },

  { why: "packages/automerge/src", files: ["packages/automerge/src/**"], run: [drive("bench automerge/")] },
  { why: "packages/yjs/src", files: ["packages/yjs/src/**"], run: [drive("bench yjs/")] },
  { why: "packages/docstore/src", files: ["packages/docstore/src/**"], run: [drive("bench tracker/")] },
  {
    why: "A kv change claimed to speed up Automerge, Yjs or documents",
    files: ["packages/kv/src/**", "packages/kv/engine/**"],
    run: [],
    when: {
      "you claim it speeds up Automerge": [drive("bench automerge/")],
      "you claim it speeds up Yjs": [drive("bench yjs/")],
      "you claim it speeds up documents": [drive("bench tracker/")],
    },
  },

  { why: "BroadcastChannel wiring", files: ["packages/kv/src/**"], symbols: w("BroadcastChannel", "layersChannel"), run: [drive("two-tab"), drive("two-tab-nobc")] },
  { why: "In-page EngineHost", files: [src("host/engine-host.ts")], run: [drive("two-tab-local")] },
  { ...RESERVE, files: [src("host/reserve.ts"), src("storage-full.ts")] },
  { ...RESERVE, files: [src("db.ts"), src("host/engine-host.ts"), src("host/protocol.ts")], symbols: w("onStorageFull", "reserveBytes", "onReserve") },

  {
    why: "packages/tanstack-db/src",
    files: ["packages/tanstack-db/src/**"],
    run: ["pnpm --filter @opfs-lsm/tanstack-db test"],
    when: { [PERF]: [drive("bench tanstack/ tanstack-ondemand/ tanstack-live/")] },
  },
  { why: "The tanstack-db planner", files: ["packages/tanstack-db/src/plan.ts"], run: [nodeTest("packages/tanstack-db", "tests/differential.test.ts", "TSDB_DIFF_RUNS=2000")] },
  { why: "The tanstack-db on-demand run", files: ["packages/tanstack-db/src/index.ts"], symbols: [/on-demand/], run: [nodeTest("packages/tanstack-db", "tests/differential.test.ts", "TSDB_DIFF_RUNS=2000")] },

  example("linearlite-tanstackdb", "For a change to its reads, counts or sync, drive the app in a browser against a server seeded with 100k issues, in two tabs and offline."),
  example(
    "notes-manager-automerge",
    "For a change to the editor, the tree, the bodies or the UI, run the browser proof (examples/notes-manager-automerge/DESIGN.md, \"Browser proof\") with agent-browser.",
  ),
  example(
    "whiteboard-yjs",
    "For a change to src/app, drive the app (dev, port 4183): draw every shape kind, undo and redo, reload and compare whiteboard.digest(), Escape and blur mid-drag leave no undo step, two tabs converge, ?fault=1 shows the error and recovers. For the render path, drag a shape on the 5,000 and 20,000 sample boards and read the frame intervals.",
  ),

  { ...DECODER, files: [src("store/sst.ts"), src("store/sst-reader.ts"), src("store/generation.ts"), src("recover.ts"), "packages/kv/engine/**"] },
  { ...DECODER, files: [src("idb/wal.ts")], symbols: w("decodeOps", "encodeOps", "rowValid") },
  {
    why: "The wasm engine",
    files: ["packages/kv/engine/**"],
    run: [
      `KV_ENGINE=checked ${kv("test")}`,
      kv("engine:gate"),
      kvTest("fuzz/engine-checked.test.ts", "KV_ENGINE_CASES=3000"),
      ...ENGINE_FUZZ,
    ],
  },
  { why: "The engine's checks", files: ["packages/kv/checked/**"], run: [kv("mutant-canary")] },
  {
    why: "The ingest trigger: the pending bytes, the idle flush, the limit",
    files: [src("host/engine-host.ts"), src("host/budget.ts"), src("backpressure.ts")],
    symbols: w("pending", "trigger", "IDLE_FLUSH_MS", "idleFlushMs", "maxWalBytes"),
    run: [kvTest("tests/ingest-policy.test.ts"), kvTest("tests/backpressure.test.ts"), kvTest("tests/port-ingest.test.ts")],
  },
  { ...IMPLICIT, files: ["packages/*/formal/implicit/**"] },
  ...implicitRows(IMPLICIT),
  // The checks load the worker entry with a dynamic import, which `implicitRows` does not see.
  { ...IMPLICIT, files: [src("opfs/read-worker.ts"), src("opfs/spans.ts")] },
  { why: "Any TypeScript behavior", files: ["**/*.{ts,tsx}"], run: ["pnpm test"] },
  { why: "Any TypeScript or JavaScript source, including a removed export", files: ["**/*.{ts,tsx,js,mjs,cjs,jsx}"], run: ["pnpm static"] },
  { why: "Docs (pnpm static runs check:docs)", files: ["**/*.md", "site/**"], run: ["pnpm static"] },
];

const PERF_NOTE = [
  "Performance claim: state the mechanism, and also run a workload that should not win. Run before and after with --reps 5",
  "on the default seed and two the change was not developed on (--seed N); per seed, `node bench/cli.ts compare` must show no overlap.",
];

function globRegex(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (glob.startsWith("**/", i)) {
      out += "(?:.*/)?";
      i += 2;
    } else if (glob.startsWith("**", i)) {
      out += ".*";
      i += 1;
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else if (c === "{") out += "(?:";
    else if (c === "}") out += ")";
    else if (c === ",") out += "|";
    else out += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

const globs = new Map<string, RegExp>();
function matches(glob: string, path: string): boolean {
  let re = globs.get(glob);
  if (!re) globs.set(glob, (re = globRegex(glob)));
  return re.test(path);
}

function readText(path: string): string {
  const full = join(root, path);
  return existsSync(full) ? readFileSync(full, "utf8") : "";
}

const indent = (line: string): number => line.length - line.trimStart().length;

/** The lines that open each scope around a line: the method, the class, the function. */
function enclosing(lines: string[], from: number, start: number): string[] {
  const out: string[] = [];
  let limit = start;
  for (let i = from; i >= 0 && limit > 0; i--) {
    const line = lines[i];
    if (!line.trim() || indent(line) >= limit) continue;
    out.push(line);
    // A signature split over lines closes with `)` or `}` at the indent of its name.
    limit = /^\s*[)}\]]/.test(line) ? indent(line) + 1 : indent(line);
  }
  return out;
}

/** Changed path → the text a symbol may match: changed lines, hunk headers and the scopes around each hunk. */
function changes(base: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let path = "";
  let lines: string[] = [];
  let inHeader = false;
  let hunkStart = 0;
  let hunkPending = false;
  for (const line of git(["diff", "-U0", "--no-renames", "--no-color", "--no-ext-diff", base]).split("\n")) {
    const file = /^diff --git a\/.* b\/(.*)$/.exec(line)?.[1];
    if (file !== undefined) {
      path = file;
      out.set(path, []);
      lines = readText(path).split("\n");
      inHeader = true;
    } else if (line.startsWith("@@")) {
      const [, start, count, header] = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(line) ?? [];
      // A hunk of removals only sits after line `start`; otherwise it starts at it. Both 1-based.
      hunkStart = Number(start) - (count === "0" ? 1 : 2);
      hunkPending = true;
      inHeader = false;
      out.get(path)?.push(header ?? "");
    } else if (!inHeader && (line.startsWith("+") || line.startsWith("-"))) {
      const text = line.slice(1);
      out.get(path)?.push(text);
      if (hunkPending && text.trim()) {
        out.get(path)?.push(...enclosing(lines, Math.min(hunkStart, lines.length - 1), indent(text)));
        hunkPending = false;
      }
    }
  }
  for (const untracked of git(["ls-files", "--others", "--exclude-standard"]).split("\n").filter(Boolean)) {
    out.set(untracked, readText(untracked).split("\n"));
  }
  return out;
}

function fromList(list: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const entry of list.split(",").filter(Boolean)) {
    const [path, ...symbols] = entry.split(":");
    out.set(path, [...(out.get(path) ?? []), ...(symbols.length ? symbols : readText(path).split("\n"))]);
  }
  return out;
}

function fires(row: Row, changed: Map<string, string[]>): boolean {
  for (const [path, text] of changed) {
    if (!row.files.some((glob) => matches(glob, path))) continue;
    if (!row.symbols || row.symbols.some((re) => text.some((line) => re.test(line)))) return true;
  }
  return false;
}

type Reason = { why: string; if?: string };
type Planned = { cmd: string; reasons: Reason[] };
/** A command to run, or to run only `if` a condition holds. */
type Step = { cmd: string; if?: string; reasons: string[] };
type Manual = { why: string; steps: string };

function rank(cmd: string): number {
  if (/^pnpm (test|static)$/.test(cmd)) return cmd === "pnpm test" ? 40 : 41;
  if (/formal:/.test(cmd)) return 0;
  if (/verify:chrome drive bench/.test(cmd)) return 31;
  if (/verify:chrome drive/.test(cmd)) return 30;
  if (/power-loss-chrome/.test(cmd)) return 32;
  if (/kill-chrome/.test(cmd)) return 33;
  if (/fuzz:jazzer/.test(cmd)) return 11;
  return 10;
}

function plan(changed: Map<string, string[]>): { steps: Step[]; manual: Manual[] } {
  const byCmd = new Map<string, Planned>();
  const manual: Manual[] = [];
  const add = (cmd: string, reason: Reason): void => {
    const entry = byCmd.get(cmd) ?? { cmd, reasons: [] };
    if (!entry.reasons.some((r) => r.why === reason.why && r.if === reason.if)) entry.reasons.push(reason);
    byCmd.set(cmd, entry);
  };
  const fired = ROWS.filter((row) => fires(row, changed));
  for (const row of fired) {
    for (const cmd of row.run) add(cmd, { why: row.why });
    for (const [cond, cmds] of Object.entries(row.when ?? {})) for (const cmd of cmds) add(cmd, { why: row.why, if: cond });
    if (row.manual && !manual.some((m) => m.why === row.why)) manual.push({ why: row.why, steps: row.manual });
  }
  // Several rows that name kv formal checks: run them all at once.
  const formal = [...byCmd.values()].filter((p) => p.cmd !== FORMAL_ALL && p.cmd.startsWith(kv("formal:")) && p.reasons.some((r) => !r.if));
  const formalRows = new Set(formal.flatMap((p) => p.reasons.filter((r) => !r.if).map((r) => r.why)));
  const all = byCmd.get(FORMAL_ALL)?.reasons.some((r) => !r.if) ?? false;
  if (all || (formal.length > 1 && formalRows.size > 1)) {
    for (const p of formal) {
      for (const r of p.reasons) add(FORMAL_ALL, r);
      byCmd.delete(p.cmd);
    }
  }
  const order = [...byCmd.keys()];
  const steps = [...byCmd.values()]
    .sort((a, b) => rank(a.cmd) - rank(b.cmd) || order.indexOf(a.cmd) - order.indexOf(b.cmd))
    .map(({ cmd, reasons }): Step => {
      // A command some row runs outright drops the reasons that only ask for it under a condition.
      const always = reasons.filter((r) => !r.if);
      const why = (list: Reason[]): string[] => [...new Set(list.map((r) => r.why))];
      return always.length ? { cmd, reasons: why(always) } : { cmd, if: reasons[0].if, reasons: why(reasons.filter((r) => r.if === reasons[0].if)) };
    });
  return { steps, manual };
}

// --check ------------------------------------------------------------------

function packageScripts(): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const path of listFiles().filter((p) => /^(package\.json|(packages|examples)\/[^/]+\/package\.json|bench\/package\.json|site\/package\.json)$/.test(p))) {
    const manifest = JSON.parse(readText(path)) as { name?: string; scripts?: Record<string, string> };
    out.set(path === "package.json" ? "" : (manifest.name ?? path), new Set(Object.keys(manifest.scripts ?? {})));
  }
  return out;
}

function check(): string[] {
  const problems: string[] = [];
  const tracked = listFiles();
  const scripts = packageScripts();
  const driveCases = readText("scripts/verify-chrome.sh").match(/case "\$feature" in([\s\S]*?)esac/)?.[1] ?? "";
  const features = new Set([...driveCases.matchAll(/^\s+([a-z-]+)\)/gm)].map((m) => m[1]));
  const jazzerTargets = new Set([...readText("packages/kv/fuzz/jazzer/run.ts").matchAll(/^\s+"?([a-z-]+)"?: \{ fn:/gm)].map((m) => m[1]));
  const named = new Set<string>();

  const checkCommand = (cmd: string, why: string): void => {
    const at = `"${why}": ${cmd}`;
    let rest = cmd;
    let dir = "";
    const cd = /^cd (\S+) && (.*)$/.exec(rest);
    if (cd) {
      [, dir, rest] = cd;
      if (!existsSync(join(root, dir))) problems.push(`${at}: no directory ${dir}`);
    }
    rest = rest.replace(/^([A-Z_]+=\S+ )+/, "");
    const filter = /^pnpm --filter (\S+) (\S+)(.*)$/.exec(rest);
    const vitestRun = /^pnpm exec (?:vitest run|tsx --conditions=opfs-lsm-source --test) (\S+)/.exec(rest);
    const rootScript = /^pnpm ([\w:-]+)(.*)$/.exec(rest);
    if (filter) {
      const [, pkg, script, args] = filter;
      named.add(`${pkg} ${script}`);
      if (!scripts.get(pkg)?.has(script)) problems.push(`${at}: ${pkg} has no script ${script}`);
      const target = /^fuzz:jazzer$/.test(script) ? args.trim().split(" ")[0] : undefined;
      if (target !== undefined && !jazzerTargets.has(target)) problems.push(`${at}: no Jazzer.js target ${target}`);
    } else if (vitestRun) {
      const prefix = join(dir, vitestRun[1]);
      if (!tracked.some((path) => path.startsWith(prefix))) problems.push(`${at}: no test file ${prefix}`);
      const runner = rest.includes("vitest") ? "vitest" : "tsx";
      const manifest = join(root, dir, "package.json");
      if (existsSync(manifest) && !readFileSync(manifest, "utf8").includes(`"${runner}`)) problems.push(`${at}: ${dir} does not run its tests on ${runner}`);
    } else if (rootScript && rootScript[1] !== "exec") {
      const [, script, args] = rootScript;
      if (!scripts.get("")?.has(script)) problems.push(`${at}: the root package.json has no script ${script}`);
      const feature = script === "verify:chrome" ? /^ drive (\S+)/.exec(args)?.[1] : undefined;
      if (feature !== undefined && !features.has(feature)) problems.push(`${at}: scripts/verify-chrome.sh drives no feature ${feature}`);
    } else {
      problems.push(`${at}: not a command this check can read`);
    }
  };

  for (const row of ROWS) {
    const rowFiles = tracked.filter((path) => row.files.some((glob) => matches(glob, path)));
    for (const glob of row.files) {
      if (!tracked.some((path) => matches(glob, path))) problems.push(`"${row.why}": the glob ${glob} matches no file`);
    }
    for (const re of row.symbols ?? []) {
      if (!rowFiles.some((path) => re.test(readText(path)))) problems.push(`"${row.why}": ${re} matches nothing in ${row.files.join(", ")}`);
    }
    for (const cmd of [...row.run, ...Object.values(row.when ?? {}).flat()]) checkCommand(cmd, row.why);
  }

  const kvScripts = scripts.get("@opfs-lsm/kv") ?? new Set<string>();
  const kvManifest = JSON.parse(readText("packages/kv/package.json")) as { scripts: Record<string, string> };
  for (const dir of tracked.flatMap((path) => /^packages\/kv\/formal\/([^/]+)\/check\.ts$/.exec(path)?.[1] ?? [])) {
    const script = Object.entries(kvManifest.scripts).find(([, body]) => body.includes(`formal/${dir}/check.ts`))?.[0];
    if (!script) problems.push(`packages/kv/formal/${dir}: no formal:* script runs its check.ts`);
  }
  for (const script of kvScripts) {
    if (script.startsWith("formal:") && !named.has(`@opfs-lsm/kv ${script}`)) problems.push(`@opfs-lsm/kv ${script}: no row runs it`);
  }
  return [...new Set(problems)];
}

// CLI ----------------------------------------------------------------------

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
}

function mergeBase(): string {
  try {
    return git(["merge-base", "HEAD", "origin/main"]).trim();
  } catch {
    return "HEAD";
  }
}

function main(): void {
  if (process.argv.includes("--check")) {
    const problems = check();
    for (const problem of problems) console.error(`verify-plan: ${problem}`);
    if (problems.length) process.exit(1);
    console.log(`verify-plan: ${ROWS.length} rows ok`);
    return;
  }
  const list = arg("--files");
  const base = arg("--base") ?? mergeBase();
  const changed = list === undefined ? changes(base) : fromList(list);
  const { steps, manual } = plan(changed);
  const notes = steps.some((step) => step.cmd.includes("verify:chrome drive bench")) ? PERF_NOTE : [];

  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ base: list === undefined ? base : null, files: [...changed.keys()], steps, manual, notes }, null, 2));
    return;
  }
  const source = list === undefined ? `since ${base.slice(0, 12)}` : "from --files";
  console.log(`${changed.size} changed file${changed.size === 1 ? "" : "s"} ${source}.`);
  if (!steps.length && !manual.length) {
    console.log("No check matches.");
    return;
  }
  const conditions = [undefined, ...new Set(steps.flatMap((step) => step.if ?? []))];
  for (const cond of conditions) {
    const group = steps.filter((step) => step.if === cond);
    if (!group.length) continue;
    if (cond) console.log(`\nIf ${cond}:`);
    for (const [i, { cmd, reasons }] of group.entries()) {
      console.log(cond && i === 0 ? cmd : `\n${cmd}`);
      for (const why of reasons) console.log(`  - ${why}`);
    }
  }
  if (manual.length) {
    console.log("\nBy hand:");
    for (const m of manual) console.log(`  - ${m.why}: ${m.steps}`);
  }
  if (notes.length) console.log(`\n${notes.join("\n")}`);
}

main();
