#!/usr/bin/env node
/**
 * Restoring 20 stored query results on a page load, from IndexedDB, from OPFS files and from the kv persister
 * ([../query-cache-engine.md](../query-cache-engine.md)).
 *
 *   node docs/research/query-cache-engine/run.ts [--browser chrome|safari] [--rounds 20] [--wait 2000]
 *        [--only load,render,secondary] [--secondary-rounds 10] [--headed] [--out DIR]
 *
 * Needs the packages built (`pnpm --filter './packages/*' build`). It bundles the pages, serves them, seeds the 20 results
 * (1 KB to 200 KB of JSON) in every engine's layout, then runs each round over all configurations, the order rotating per
 * round: a cold tab (the tab before it closed, the SharedWorkers gone, `--wait` ms later) and a reload of that tab. Every
 * read is checked against the seeded bytes. It prints the tables and writes the raw rounds and the report to `results/<time>/`,
 * which is gitignored.
 *
 *   CHROME_PATH=$PWD/docs/research/android-device-run/android-chrome.mjs ANDROID_SERIAL=... node docs/research/query-cache-engine/run.ts
 *   node docs/research/query-cache-engine/run.ts --browser safari      (needs Safari > Develop > Allow Remote Automation)
 */
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { serve } from "../../../bench/driver/serve.ts";
import { inTab, launch, RESULT, type Browser, type BrowserTab } from "./browser.ts";
import { secondary } from "./run-secondary.ts";
import { buildPages } from "./build.ts";
import { fmt, median, paired, spread, table } from "./stats.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { values } = parseArgs({
  options: {
    browser: { type: "string", default: "chrome" },
    rounds: { type: "string", default: "20" },
    wait: { type: "string", default: "2000" },
    only: { type: "string", default: "load,render,secondary" },
    "secondary-rounds": { type: "string", default: "10" },
    headed: { type: "boolean", default: false },
    out: { type: "string" },
    report: { type: "string" },
  },
});
const rounds = Number(values.rounds);
const reprint = values.report;
const wait = Number(values.wait);
const only = new Set(values.only!.split(","));
const secondaryRounds = Number(values["secondary-rounds"]);
const resultsDir = values.out ?? path.join(HERE, "results", new Date().toISOString().replace(/[:.]/g, "-"));
if (!values.report) mkdirSync(resultsDir, { recursive: true });

const out: string[] = [];
const say = (line = "") => {
  out.push(line);
  console.log(line);
};
const progress = (line: string) => process.stderr.write(`${line}\n`);
const sh = (command: string) => {
  try {
    return execSync(command, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "unknown";
  }
};

// ---- configurations ------------------------------------------------------------------------------------------

type Config = { id: string; engine: string; variant: string };
const config = (engine: string, variant: string): Config => ({ id: `${engine}:${variant}`, engine, variant });
const LOAD: Config[] = [
  ...["idb", "opfs"].flatMap((e) => ["none", "early", "list", "inline"].map((v) => config(e, v))),
  config("kv", "none"),
  config("kv", "list"),
  config("kv-settled", "none"),
  config("kv-settled", "list"),
];
const RENDER: Config[] = ["idb", "opfs", "kv"].flatMap((e) => ["none", "list"].map((v) => config(e, v)));
const urlOf = (c: Config, mode: string, origin: string) =>
  `${origin}/${c.variant === "inline" ? "inline" : "app"}.html?engine=${c.engine}&mode=${mode}&variant=${c.variant}`;

type Run = Record<string, any> & { t: Record<string, number>; bad: number[]; loadMark: string | null };
type Round = { cold?: Run; warm?: Run; error?: string };

/** A fresh tab, then a reload of it. */
async function sample(browser: Browser, url: string): Promise<Round> {
  await browser.settle(wait);
  let tab: BrowserTab | undefined;
  try {
    tab = await browser.openTab(url);
    const cold = await tab.evaluate<Run>(RESULT, 60_000);
    const mark = String(Math.random());
    await tab.evaluate(`(sessionStorage.setItem('qc.mark', '${mark}'), setTimeout(() => location.reload(), 0), 1)`, 10_000);
    for (let tries = 0; ; tries++) {
      // The old document answers until the reload replaces it, and an evaluate that meets the navigation fails: ask again.
      const warm = await tab.evaluate<Run>(RESULT, 60_000).catch(() => undefined);
      if (warm?.loadMark === mark) return { cold, warm };
      if (tries > 400) throw new Error("the reload never came back");
      await sleep(25);
    }
  } catch (error) {
    return { error: String((error as Error).message).slice(0, 300) };
  } finally {
    await tab?.close().catch(() => undefined);
  }
}

async function rotate(browser: Browser, configs: Config[], mode: string, origin: string, label: string) {
  const rows: Record<string, Round[]> = Object.fromEntries(configs.map((c) => [c.id, []]));
  const started = Date.now();
  let failures = 0;
  for (let round = 0; round < rounds; round++) {
    for (let k = 0; k < configs.length; k++) {
      const c = configs[(k + round) % configs.length]!;
      const result = await sample(browser, urlOf(c, mode, origin));
      rows[c.id]![round] = result;
      if (result.error) {
        progress(`  ${c.id} round ${round}: ${result.error}`);
        if (++failures > 6) throw new Error(`${label}: too many failed samples`);
      }
    }
    progress(`${label} round ${round + 1}/${rounds}, ${Math.round((Date.now() - started) / 1000)} s`);
  }
  return rows;
}

const pick = (rows: Round[], when: "cold" | "warm", f: (r: Run) => number | undefined) =>
  rows.map((r) => (r[when] ? f(r[when]!) : undefined));
const defined = (xs: (number | undefined)[]) => xs.filter((x): x is number => x !== undefined && Number.isFinite(x) && x >= 0);
const badCount = (rows: Round[]) => rows.reduce((n, r) => n + (r.cold?.bad.length ?? 0) + (r.warm?.bad.length ?? 0), 0);
const failed = (rows: Round[]) => rows.filter((r) => r.error).length;

// ---- tables ---------------------------------------------------------------------------------------------------

function loadTables(rows: Record<string, Round[]>) {
  const metric = (r: Run) => r.t.parsed;
  say("\n### Page load: navigation start until all 20 results are parsed and in hand, ms, median (quartiles)\n");
  say(
    table(
      ["engine:preload", "cold", "warm", "rounds", "wrong reads", "failed"],
      LOAD.map((c) => {
        const rs = rows[c.id]!;
        return [c.id, spread(defined(pick(rs, "cold", metric))), spread(defined(pick(rs, "warm", metric))), String(defined(pick(rs, "cold", metric)).length), String(badCount(rs)), String(failed(rs))];
      }),
    ),
  );
  const fromEntry = (r: Run) => r.t.parsed - r.t.entry;
  say("\n### The same, counted from the entry module's start, ms, median (quartiles)\n");
  say(
    table(
      ["engine:preload", "cold", "warm"],
      LOAD.map((c) => [c.id, spread(defined(pick(rows[c.id]!, "cold", fromEntry))), spread(defined(pick(rows[c.id]!, "warm", fromEntry)))]),
    ),
  );
  const pairs: [string, string][] = [];
  for (const v of ["none", "early", "list", "inline"]) pairs.push([`idb:${v}`, `opfs:${v}`]);
  for (const v of ["none", "early", "list", "inline"]) pairs.push([`idb:${v}`, "kv:none"], [`opfs:${v}`, "kv:none"]);
  pairs.push(["idb:list", "kv:list"], ["opfs:list", "kv:list"], ["kv:list", "kv:none"], ["kv-settled:none", "kv:none"], ["kv-settled:list", "kv-settled:none"]);
  for (const e of ["idb", "opfs"]) pairs.push([`${e}:early`, `${e}:none`], [`${e}:list`, `${e}:none`], [`${e}:inline`, `${e}:list`]);
  say("\n### Per-round difference, a minus b, ms, median (quartiles), and the rounds in which a was faster\n");
  const body = (when: "cold" | "warm") =>
    pairs.map(([a, b]) => {
      const d = paired(pick(rows[a]!, when, metric), pick(rows[b]!, when, metric));
      return [`${a} - ${b}`, spread(d), `${d.filter((x) => x < 0).length} of ${d.length}`];
    });
  say("Cold\n");
  say(table(["a - b", "difference", "a faster"], body("cold")));
  say("\nCold, from the entry module's start\n");
  say(
    table(
      ["a - b", "difference", "a faster"],
      pairs.map(([a, b]) => {
        const d = paired(pick(rows[a]!, "cold", fromEntry), pick(rows[b]!, "cold", fromEntry));
        return [`${a} - ${b}`, spread(d), `${d.filter((x) => x < 0).length} of ${d.length}`];
      }),
    ),
  );
  say("\nWarm (a reload)\n");
  say(table(["a - b", "difference", "a faster"], body("warm")));
}

function splitTables(rows: Record<string, Round[]>) {
  const col = (id: string, key: string, when: "cold" | "warm" = "cold") => {
    const xs = defined(pick(rows[id]!, when, (r) => r.t[key]));
    return xs.length ? fmt(median(xs)) : "";
  };
  const res = (id: string, pattern: RegExp, field: 1 | 2) => {
    const xs = defined(rows[id]!.map((r) => r.cold?.resources.find((x: [string, number, number]) => pattern.test(x[0]))?.[field]));
    return xs.length ? fmt(median(xs)) : "";
  };
  say("\n### Where a cold load spends its time, ms from navigation start, medians\n");
  say(
    table(
      ["engine:preload", "entry module starts", "page list read", "store open", "reads done", "app code loaded", "parsed"],
      LOAD.filter((c) => !c.engine.startsWith("kv")).map((c) => [c.id, col(c.id, "entry"), col(c.id, "listed"), col(c.id, "open"), col(c.id, "read"), col(c.id, "app"), col(c.id, "parsed")]),
    ),
  );
  say("\nkv, cold:\n");
  say(
    table(
      ["engine:preload", "entry module starts", "kv import starts", "kv chunk loaded", "db opened", "app code loaded", "parsed", "wasm fetched"],
      LOAD.filter((c) => c.engine.startsWith("kv")).map((c) => [
        c.id,
        col(c.id, "entry"),
        col(c.id, "kvImport"),
        col(c.id, "kvImported"),
        col(c.id, "kvOpened"),
        col(c.id, "app"),
        col(c.id, "parsed"),
        res(c.id, /\.wasm$/, 2),
      ]),
    ),
  );
}

function renderTables(rows: Record<string, Round[]>) {
  const col = (id: string, when: "cold" | "warm", f: (r: Run) => number | undefined, digits = 1) => spread(defined(pick(rows[id]!, when, f)), digits);
  for (const when of ["cold", "warm"] as const) {
    say(`\n### First render, ${when === "cold" ? "cold tab" : "reload"}: ms from navigation start, median (quartiles)\n`);
    say(
      table(
        ["engine:preload", "app mounts", "first frame", "all 20 results in the client", "frame showing all 20", "results at mount (of 20)", "results at first frame", "restore timed out", "wrong"],
        RENDER.map((c) => {
          const rs = rows[c.id]!;
          const runs = rs.flatMap((r) => (r[when] ? [r[when]!] : []));
          return [
            c.id === "idb:none" ? "idb:persister" : c.id.replace(":none", ":persister").replace(":list", ":restore"),
            col(c.id, when, (r) => r.t.mount),
            col(c.id, when, (r) => r.t.firstFrame),
            col(c.id, when, (r) => r.t.allData),
            col(c.id, when, (r) => r.t.dataFrame),
            fmt(median(runs.map((r) => r.atMount)), 0),
            fmt(median(runs.map((r) => r.atFirstFrame)), 0),
            `${runs.filter((r) => r.t.timedOut === 1).length} of ${runs.length}`,
            String(runs.reduce((n, r) => n + r.bad.length, 0)),
          ];
        }),
      ),
    );
  }
  say("\n### First render, per-round difference in the frame that shows all 20 results, a minus b, ms (quartiles)\n");
  const pairs: [string, string][] = [];
  for (const e of ["idb", "opfs", "kv"]) pairs.push([`${e}:list`, `${e}:none`]);
  pairs.push(["idb:list", "opfs:list"], ["idb:list", "kv:none"], ["opfs:list", "kv:none"], ["idb:none", "opfs:none"], ["idb:none", "kv:none"], ["opfs:none", "kv:none"]);
  say(
    table(
      ["a - b", "cold", "warm"],
      pairs.map(([a, b]) => [
        `${a.replace(":none", ":persister").replace(":list", ":restore")} - ${b.replace(":none", ":persister").replace(":list", ":restore")}`,
        spread(paired(pick(rows[a]!, "cold", (r) => r.t.dataFrame), pick(rows[b]!, "cold", (r) => r.t.dataFrame))),
        spread(paired(pick(rows[a]!, "warm", (r) => r.t.dataFrame), pick(rows[b]!, "warm", (r) => r.t.dataFrame))),
      ]),
    ),
  );
}

// ---- run ----

// --report DIR: the load and render tables again from the raw rounds of an earlier run.
if (reprint) {
  const earlier = JSON.parse(readFileSync(path.join(reprint, "raw.json"), "utf8")) as { load?: Record<string, Round[]>; render?: Record<string, Round[]> };
  if (earlier.load) {
    loadTables(earlier.load);
    splitTables(earlier.load);
  }
  if (earlier.render) renderTables(earlier.render);
  process.exit(0);
}

const uptimeBefore = sh("uptime");
const machine = process.platform === "darwin" ? `${sh("sysctl -n machdep.cpu.brand_string")}, ${Math.round(os.totalmem() / 2 ** 30)} GB` : `${os.cpus()[0]?.model}, ${Math.round(os.totalmem() / 2 ** 30)} GB`;
const commit = `${sh("git rev-parse --short HEAD")}${sh("git status --porcelain") === "" ? "" : " plus the working tree"}`;
progress(`uptime before: ${uptimeBefore}`);

const built = mkdtempSync(path.join(os.tmpdir(), "query-cache-engine-"));
process.env.BENCH_CACHE = "1"; // scripts from the HTTP cache after the first fetch, as a returning visitor's page loads them
let server: Awaited<ReturnType<typeof serve>> | undefined;
let browser: Browser | undefined;
const raw: Record<string, unknown> = {};
try {
  await buildPages(built);
  server = await serve({ "/": built, "/data/": built });
  browser = await launch(values.browser!, { headless: !values.headed });
  say(`Browser ${browser.name} ${browser.version}, ${machine}, ${commit}, node ${process.version}`);
  say(`Load before: ${uptimeBefore}`);

  progress("seeding");
  await inTab(browser, `${server.origin}/seed.html`, async (tab) => {
    const files = await tab.evaluate<object>("seedFiles()", 120_000);
    const kv = await tab.evaluate<object>("seedKv('kv')", 120_000);
    const settled = await tab.evaluate<object>("seedKv('kv-settled')", 120_000);
    raw.seed = { files, kv, settled };
    say(`Seeded: kv as written ${JSON.stringify(kv)}; kv settled ${JSON.stringify(settled)}`);
  });
  // The seeded state must be on disk, not only in a worker that is still running.
  await browser.settle(wait);

  if (only.has("load")) {
    const rows = await rotate(browser, LOAD, "load", server.origin, "load");
    raw.load = rows;
    loadTables(rows);
    splitTables(rows);
  }
  if (only.has("render")) {
    const rows = await rotate(browser, RENDER, "render", server.origin, "render");
    raw.render = rows;
    renderTables(rows);
  }
  if (only.has("secondary")) await secondary(browser, server.origin, secondaryRounds, { say, progress }, raw);
} catch (error) {
  // A browser that cannot start (Safari with remote automation off, no phone attached) is an answer, not a crash.
  console.error(`\n${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  const uptimeAfter = sh("uptime");
  say(`\nLoad after: ${uptimeAfter}`);
  await browser?.close();
  await server?.close();
  rmSync(built, { recursive: true, force: true });
  writeFileSync(path.join(resultsDir, "report.md"), `${out.join("\n")}\n`);
  writeFileSync(path.join(resultsDir, "raw.json"), JSON.stringify({ args: values, machine, commit, uptimeBefore, uptimeAfter, ...raw }));
  progress(`raw rounds and the report are in ${resultsDir}`);
}
