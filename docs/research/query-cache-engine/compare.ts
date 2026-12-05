#!/usr/bin/env node
/**
 * The shipped `@opfs-lsm/tanstack-query` (IndexedDB) against #577's kv persister, each as an app uses it: 20 queries
 * mount on a page load, and the table says when their stored results reach the first frame.
 *
 *   node docs/research/query-cache-engine/compare.ts [--browser chrome|safari] [--rounds 20] [--wait 2000] [--headed]
 *
 * Needs the packages built (`pnpm --filter './packages/*' build`). Writes the report and raw rounds to `results/<time>-compare/`.
 */
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { serve } from "../../../bench/driver/serve.ts";
import { inTab, launch, sample, type Browser, type Round, type Run } from "./browser.ts";
import { buildPages } from "./build.ts";
import { fmt, median, paired, spread, table } from "./stats.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { values } = parseArgs({
  options: {
    browser: { type: "string", default: "chrome" },
    rounds: { type: "string", default: "20" },
    wait: { type: "string", default: "2000" },
    headed: { type: "boolean", default: false },
  },
});
const rounds = Number(values.rounds);
const wait = Number(values.wait);
const resultsDir = path.join(HERE, "results", `${new Date().toISOString().replace(/[:.]/g, "-")}-compare`);
mkdirSync(resultsDir, { recursive: true });

const CONFIGS = ["kv", "idb", "idb-restore"] as const;
const LABEL: Record<string, string> = { kv: "kv persister (#577)", idb: "IndexedDB persister", "idb-restore": "IndexedDB, preload + restore" };

const out: string[] = [];
const say = (line = "") => (out.push(line), console.log(line));
const progress = (line: string) => process.stderr.write(`${line}\n`);
const sh = (command: string) => {
  try {
    return execSync(command, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "unknown";
  }
};

type When = "cold" | "warm";
const metric = (rows: Round[], when: When, f: (r: Run) => number) => rows.map((r) => (r[when] ? f(r[when]!) : undefined));
const finite = (xs: (number | undefined)[]) => xs.filter((x): x is number => x !== undefined && Number.isFinite(x) && x >= 0);
const faster = (d: number[]) => `${d.filter((x) => x < 0).length}/${d.length}`;

function report(rows: Record<string, Round[]>) {
  for (const when of ["cold", "warm"] as const) {
    say(`\n### ${when === "cold" ? "Cold tab" : "Reload"}: ms from navigation start, median (quartiles)\n`);
    say(
      table(
        ["", "all 20 in the client", "frame showing all 20", "first frame", "results in the first frame", "wrong", "not from store", "failed"],
        CONFIGS.map((c) => {
          const r = rows[c]!;
          const runs = r.map((x) => x[when]).filter((x): x is Run => !!x);
          return [
            LABEL[c]!,
            spread(finite(metric(r, when, (x) => x.t.allData!))),
            spread(finite(metric(r, when, (x) => x.t.dataFrame!))),
            spread(finite(metric(r, when, (x) => x.t.firstFrame!))),
            fmt(median(runs.map((x) => x.atFirstFrame as number)), 0),
            String(runs.reduce((n, x) => n + x.bad.length, 0)),
            String(runs.filter((x) => !x.fromStore).length),
            String(r.filter((x) => x.error).length),
          ];
        }),
      ),
    );
  }
  say("\n### Per-round difference, a minus b, ms: median (quartiles), rounds a was faster\n");
  const pairs: [string, string][] = [
    ["idb", "kv"],
    ["idb-restore", "kv"],
    ["idb-restore", "idb"],
  ];
  const rowsOut: string[][] = [];
  for (const [a, b] of pairs) {
    for (const [name, f] of [
      ["all 20 in the client", (x: Run) => x.t.allData!],
      ["frame showing all 20", (x: Run) => x.t.dataFrame!],
    ] as const) {
      const cells = (["cold", "warm"] as const).map((when) => {
        const d = paired(metric(rows[a]!, when, f), metric(rows[b]!, when, f));
        return `${spread(d)}, ${faster(d)}`;
      });
      rowsOut.push([`${LABEL[a]} − ${LABEL[b]}`, name, ...cells]);
    }
  }
  say(table(["a − b", "metric", "cold", "reload"], rowsOut));
}

const uptimeBefore = sh("uptime");
const commit = `${sh("git rev-parse --short HEAD")}${sh("git status --porcelain") === "" ? "" : " plus the working tree"}`;
const built = mkdtempSync(path.join(os.tmpdir(), "query-cache-compare-"));
process.env.BENCH_CACHE = "1"; // scripts from the HTTP cache after the first fetch, as a returning visitor's page loads them
let server: Awaited<ReturnType<typeof serve>> | undefined;
let browser: Browser | undefined;
const raw: Record<string, unknown> = {};
try {
  await buildPages(built);
  server = await serve({ "/": built, "/data/": built });
  browser = await launch(values.browser!, { headless: !values.headed });
  say(`Browser ${browser.name} ${browser.version}, ${sh("sysctl -n machdep.cpu.brand_string")}, ${commit}, ${rounds} rounds`);
  say(`Load before: ${uptimeBefore}`);

  progress("seeding");
  raw.seedKv = await inTab(browser, `${server.origin}/seed.html`, (tab) => tab.evaluate<object>("seedKv('kv')", 120_000));
  raw.seedIdb = await inTab(browser, `${server.origin}/compare.html#seed`, async (tab) => tab.evaluate<object>("window.result", 60_000));
  say(`Seeded: kv ${JSON.stringify(raw.seedKv)}; IndexedDB ${JSON.stringify(raw.seedIdb)}`);
  await browser.settle(wait);

  const rows: Record<string, Round[]> = Object.fromEntries(CONFIGS.map((c) => [c, []]));
  const started = Date.now();
  for (let round = 0; round < rounds; round++) {
    for (let k = 0; k < CONFIGS.length; k++) {
      const c = CONFIGS[(k + round) % CONFIGS.length]!;
      const result = await sample(browser, `${server.origin}/compare.html#${c}`, wait);
      rows[c]![round] = result;
      if (result.error) progress(`  ${c} round ${round}: ${result.error}`);
    }
    progress(`round ${round + 1}/${rounds}, ${Math.round((Date.now() - started) / 1000)} s`);
  }
  raw.rows = rows;
  report(rows);
} catch (error) {
  console.error(`\n${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  const uptimeAfter = sh("uptime");
  say(`\nLoad after: ${uptimeAfter}`);
  await browser?.close();
  await server?.close();
  rmSync(built, { recursive: true, force: true });
  writeFileSync(path.join(resultsDir, "report.md"), `${out.join("\n")}\n`);
  writeFileSync(path.join(resultsDir, "raw.json"), JSON.stringify({ args: values, commit, uptimeBefore, uptimeAfter, ...raw }));
  progress(`report and raw rounds in ${resultsDir}`);
}
