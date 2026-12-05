#!/usr/bin/env node
/**
 * A tier of small results in localStorage or one IndexedDB record, in front of the shipped per-result IndexedDB layout:
 * page loads, writes, the first localStorage access, two-tab checks and the quota. See `docs/research/query-cache-local-tier.md`.
 *
 *   node docs/research/query-cache-engine/tier.ts [--only read,write,race,quota] [--workloads W1,W2] [--rounds 20] [--wait 2000] [--headed]
 *
 * Needs the packages built (`pnpm --filter './packages/*' build`). Each configuration has an origin of its own (a server
 * port), so no variant pays for another's localStorage. Writes the report and raw rounds to `results/<time>-tier/`.
 */
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { serve } from "../../../bench/driver/serve.ts";
import { inTab, launch, sample, type Browser, type BrowserTab, type Round, type Run } from "./browser.ts";
import { buildPages } from "./build.ts";
import { CONFIGS, WORKLOADS, WRITE_VARIANTS, writeConfig, type Config, type Workload } from "./page/tier-config.ts";
import { fmt, median, paired, spread, table } from "./stats.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { values } = parseArgs({
  options: {
    browser: { type: "string", default: "chrome" },
    rounds: { type: "string", default: "20" },
    wait: { type: "string", default: "2000" },
    only: { type: "string", default: "read,write,race,quota" },
    workloads: { type: "string", default: "" },
    headed: { type: "boolean", default: false },
  },
});
const rounds = Number(values.rounds);
const wait = Number(values.wait);
const only = new Set(values.only!.split(","));
const workloads = new Set(values.workloads ? values.workloads.split(",") : Object.keys(WORKLOADS));
const configs = CONFIGS.filter((c) => workloads.has(c.workload));
const resultsDir = path.join(HERE, "results", `${new Date().toISOString().replace(/[:.]/g, "-")}-tier`);
mkdirSync(resultsDir, { recursive: true });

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

type Servers = Map<string, { origin: string; close(): Promise<void> }>;
type When = "cold" | "warm";
const metric = (rows: Round[], when: When, f: (r: Run) => number) =>
  rows.map((r) => {
    const value = r[when] ? f(r[when]!) : Number.NaN;
    return Number.isFinite(value) ? value : undefined;
  });
const finite = (xs: (number | undefined)[]) => xs.filter((x): x is number => x !== undefined && Number.isFinite(x) && x >= 0);
const faster = (d: number[]) => `${d.filter((x) => x < 0).length}/${d.length}`;
const runs = (rows: Round[], when: When) => rows.map((r) => r[when]).filter((r): r is Run => !!r);

/** `inHand`: every result parsed, read by the entry module's own call. `client`: hydrated, which waits for the app chunk. */
const METRICS = {
  inHand: (x: Run) => x.t.inHand!,
  inHandFromEntry: (x: Run) => x.t.inHand! - x.t.entry!,
  client: (x: Run) => x.t.restored!,
  frame: (x: Run) => x.t.dataFrame!,
};

function readReport(rows: Record<string, Round[]>, list: Config[]) {
  for (const workload of Object.keys(WORKLOADS) as Workload[]) {
    const here = list.filter((c) => c.workload === workload);
    if (here.length === 0) continue;
    say(`\n## ${workload}: ${WORKLOADS[workload].what}\n`);
    say("Median ms (quartiles of the rounds). `in hand`: the 20 results parsed. `client`: hydrated, after the app chunk loaded. `frame`: the first frame showing them.\n");
    say(
      table(
        ["variant", "cold in hand", "cold in hand, from entry", "cold client", "cold frame", "reload in hand", "reload client", "reload frame", "in first frame", "wrong", "timed out", "failed"],
        here.map((c) => {
          const r = rows[c.id]!;
          const both = [...runs(r, "cold"), ...runs(r, "warm")];
          return [
            c.variant,
            spread(finite(metric(r, "cold", METRICS.inHand))),
            spread(finite(metric(r, "cold", METRICS.inHandFromEntry))),
            spread(finite(metric(r, "cold", METRICS.client))),
            spread(finite(metric(r, "cold", METRICS.frame))),
            spread(finite(metric(r, "warm", METRICS.inHand))),
            spread(finite(metric(r, "warm", METRICS.client))),
            spread(finite(metric(r, "warm", METRICS.frame))),
            `${fmt(median(both.map((x) => x.atFirstFrame as number)), 0)} of 20`,
            String(both.reduce((n, x) => n + x.bad.length, 0)),
            String(both.reduce((n, x) => n + (x.d.timedOut ?? 0), 0)),
            String(r.filter((x) => x.error).length),
          ];
        }),
      ),
    );

    const base = here.find((c) => c.variant === "idb");
    if (!base) continue;
    say("\nPer-round difference, variant minus `idb`, ms: median (quartiles), rounds the variant was faster.\n");
    const lines = here
      .filter((c) => c !== base)
      .map((c) => {
        const cell = (when: When, f: (x: Run) => number) => {
          const d = paired(metric(rows[c.id]!, when, f), metric(rows[base.id]!, when, f));
          return `${spread(d)}, ${faster(d)}`;
        };
        return [
          c.variant,
          cell("cold", METRICS.inHand),
          cell("cold", METRICS.inHandFromEntry),
          cell("cold", METRICS.client),
          cell("cold", METRICS.frame),
          cell("warm", METRICS.inHand),
          cell("warm", METRICS.client),
          cell("warm", METRICS.frame),
        ];
      });
    say(table(["variant − idb", "cold in hand", "cold in hand, from entry", "cold client", "cold frame", "reload in hand", "reload client", "reload frame"], lines));
  }

  say("\n## The synchronous block and the first localStorage access\n");
  say("`block` is the time around `getItem` and `JSON.parse` (all 20 `getItem` for `ls-keys`). `first access` is a `getItem` of a missing key, the first of the page.\n");
  const pick = (c: Config, when: When, key: string) => finite(runs(rows[c.id]!, when).map((x) => x.d[key] as number));
  const some = (xs: number[]) => (xs.length ? spread(xs, 2) : "none");
  say(
    table(
      ["configuration", "bundle chars", "block, cold", "block, reload", "getItem, cold", "parse, cold", "first access, cold", "first access, reload"],
      list.map((c) => [
        c.id,
        fmt(median(pick(c, "cold", "bundleChars")), 0),
        some(pick(c, "cold", "syncBlock")),
        some(pick(c, "warm", "syncBlock")),
        some(pick(c, "cold", "lsGet")),
        some(pick(c, "cold", "lsParse")),
        some(pick(c, "cold", "firstAccess")),
        some(pick(c, "warm", "firstAccess")),
      ]),
    ),
  );

  say("\n## What limits each cold number\n");
  say("Medians, ms from the navigation start. `started` is the end of the entry module's synchronous part, `lsDone` the tier read, `open` the IndexedDB open resolved, `inHand` the results parsed, `restored` hydrated.\n");
  const steps = ["entry", "started", "lsDone", "open", "bundleGot", "idbRead", "inHand", "app", "restored", "dataFrame"] as const;
  say(
    table(
      ["configuration", ...steps],
      list.map((c) => [
        c.id,
        ...steps.map((s) => {
          const xs = finite(runs(rows[c.id]!, "cold").map((x) => x.t[s] as number));
          return xs.length ? fmt(median(xs)) : "";
        }),
      ]),
    ),
  );
}

/** A page that threw answers `{ error }`. */
const checked = <T extends object>(result: T): T => {
  if ("error" in result) throw new Error(String(result.error));
  return result;
};
const origin = (servers: Servers, id: string) => servers.get(id)!.origin;

async function readRun(browser: Browser, servers: Servers, raw: Record<string, unknown>) {
  progress("seeding");
  const seeded: Record<string, { results: number; inTier: number; tierChars: number; idbRows: number }> = {};
  for (const c of configs) {
    const done = await inTab(browser, `${origin(servers, c.id)}/tier.html#seed/${c.id}`, (tab) => tab.evaluate<{ seeded: (typeof seeded)[string] }>("window.result", 60_000));
    seeded[c.id] = checked(done).seeded;
  }
  raw.seeded = seeded;
  say("\n### Seeded\n");
  say(table(["configuration", "results", "in the tier", "tier chars", "IndexedDB rows"], configs.map((c) => [c.id, String(seeded[c.id]!.results), String(seeded[c.id]!.inTier), String(seeded[c.id]!.tierChars), String(seeded[c.id]!.idbRows)])));
  await browser.settle(wait);

  progress("preflight");
  for (const c of configs) {
    const r = await sample(browser, `${origin(servers, c.id)}/tier.html#${c.id}`, wait);
    const bad = [...(r.cold?.bad ?? []), ...(r.warm?.bad ?? [])];
    if (r.cold?.error || r.warm?.error) throw new Error(`preflight ${c.id}: ${r.cold?.error ?? r.warm?.error}`);
    if (r.error || bad.length) throw new Error(`preflight ${c.id}: ${r.error ?? `wrong results ${bad}`}`);
  }

  const rows: Record<string, Round[]> = Object.fromEntries(configs.map((c) => [c.id, []]));
  const started = Date.now();
  for (let round = 0; round < rounds; round++) {
    for (let k = 0; k < configs.length; k++) {
      const c = configs[(k + round) % configs.length]!;
      const result = await sample(browser, `${origin(servers, c.id)}/tier.html#${c.id}`, wait);
      rows[c.id]![round] = result;
      if (result.error) progress(`  ${c.id} round ${round}: ${result.error}`);
    }
    progress(`round ${round + 1}/${rounds}, ${Math.round((Date.now() - started) / 1000)} s`);
  }
  raw.rows = rows;
  readReport(rows, configs);
}

type WriteOut = { samples: Record<string, number[]>; splits: Record<string, Record<string, number[]>>; movedPerInsert: number };

async function writeRun(browser: Browser, servers: Servers, raw: Record<string, unknown>) {
  progress("writes: seeding");
  const list = WRITE_VARIANTS.map(writeConfig);
  for (const c of list) checked(await inTab(browser, `${origin(servers, c.id)}/tier.html#seed/${c.id}`, (tab) => tab.evaluate<object>("window.result", 60_000)));
  await browser.settle(wait);
  const reps = 5;
  const pooled: Record<string, WriteOut[]> = Object.fromEntries(list.map((c) => [c.variant, []]));
  for (let rep = 0; rep < reps; rep++) {
    for (let k = 0; k < list.length; k++) {
      const c = list[(k + rep) % list.length]!;
      progress(`writes: ${c.variant}, tab ${rep + 1}/${reps}`);
      const tab = await browser.openTab(`${origin(servers, c.id)}/tier.html#write/${c.id}`);
      try {
        pooled[c.variant]!.push(checked(await tab.evaluate<WriteOut>("window.result", 300_000)));
      } finally {
        await tab.close().catch(() => undefined);
      }
    }
  }
  raw.writes = pooled;
  const all = (variant: string, op: string) => pooled[variant]!.flatMap((w) => w.samples[op] ?? []);
  const step = (variant: string, op: string, name: string) => pooled[variant]!.flatMap((w) => w.splits[op]?.[name] ?? []);
  const labels: Record<string, string> = {
    idb: "idb: the shipped `apply`",
    "ls-bundle": "ls-bundle: read-modify-write of the entry under a lock",
    "ls-keys": "ls-keys: `setItem` under a lock",
    "idb-bundle": "idb-bundle: read-modify-write of the record (text)",
    "idb-bundle-obj": "idb-bundle-obj: read-modify-write of the record (object)",
  };
  const cells = (variant: string, ops: string[]) => ops.map((op) => (all(variant, op).length ? spread(all(variant, op), 2) : "n/a"));
  say("\n## One write per result, on the full 1 MiB state\n");
  say("Median ms (quartiles), 5 tabs of 40 writes (10 for the twenty). `update` rewrites a stored result of 1 to 16 KB, `insert` stores a new 8 KB result, which at the cap moves the oldest results into IndexedDB.\n");
  say(
    table(
      ["variant", "update", "insert", "insert that moves results to IndexedDB", "20 one after another", "20 in one write"],
      [
        ...WRITE_VARIANTS.map((v) => [labels[v]!, ...cells(v, ["update", "insert", "insert-moved", "twenty-in-a-row", "twenty-in-one"])]),
        ["ls-keys with the cap index (a second entry of sizes)", ...cells("ls-keys", ["update+index", "insert+index", "insert+index-moved"]), "", ""],
      ],
    ),
  );
  say(`\nResults moved to IndexedDB per insert, mean over tabs: ${WRITE_VARIANTS.map((v) => `${v} ${fmt(median(pooled[v]!.map((w) => w.movedPerInsert)), 2)}`).join(", ")}.`);

  say("\n### Where a write goes, median ms of each step\n");
  const splitRows: string[][] = [];
  for (const [variant, ops] of [
    ["ls-bundle", ["update", "insert"]],
    ["idb-bundle", ["update", "insert"]],
    ["idb-bundle-obj", ["update", "insert"]],
    ["ls-keys", ["update", "update+index", "insert+index", "insert+index-moved"]],
  ] as const) {
    for (const op of ops) {
      const names = Object.keys(pooled[variant]![0]!.splits[op] ?? {});
      splitRows.push([`${variant} ${op}`, names.map((n) => `${n} ${fmt(median(step(variant, op, n)), 2)}`).join(", ")]);
    }
  }
  say(table(["write", "steps"], splitRows));
}

type RaceState = { raced: number; total: number };

async function raceRun(browser: Browser, servers: Servers, raw: Record<string, unknown>) {
  progress("two-tab checks");
  const url = `${origin(servers, "race")}/tier.html#race`;
  const a = await browser.openTab(url);
  const b = await browser.openTab(url);
  try {
    await Promise.all([a, b].map((tab) => tab.evaluate("window.result", 60_000)));
    const reps = 10;
    const lost: Record<string, number[]> = { none: [], lock: [], hold: [] };
    const left: Record<string, number[]> = { none: [], lock: [], epoch: [] };
    const state = (tab: BrowserTab) => tab.evaluate<RaceState>("Promise.resolve(window.race.state())", 10_000);
    for (let rep = 0; rep < reps; rep++) {
      for (const mode of ["none", "lock", "hold"] as const) {
        await a.evaluate("Promise.resolve(window.race.seed())", 10_000);
        await sleep(300);
        await Promise.all([a.evaluate(`window.race.writer('a', 100, '${mode}', 1)`, 60_000), b.evaluate(`window.race.writer('b', 100, '${mode}', 1)`, 60_000)]);
        await sleep(400);
        const [sa, sb] = [await state(a), await state(b)];
        lost[mode]!.push(200 - Math.min(sa.raced, sb.raced));
        if (sa.raced !== sb.raced) progress(`  tabs disagree 400 ms later: ${sa.raced} and ${sb.raced}`);
      }
      for (const mode of ["none", "lock", "epoch"] as const) {
        await a.evaluate("Promise.resolve(window.race.seed())", 10_000);
        await sleep(300);
        const writer = b.evaluate(`window.race.writer('b', 150, '${mode}', 1)`, 60_000);
        await sleep(60);
        await a.evaluate(`window.race.clear('${mode}')`, 10_000);
        await writer;
        await sleep(400);
        const [sa, sb] = [await state(a), await state(b)];
        left[mode]!.push(Math.max(sa.total, sb.total));
      }
    }
    await b.evaluate("Promise.resolve(window.race.listen())", 10_000);
    await a.evaluate("window.race.ping(100)", 60_000);
    await sleep(200);
    const pings = await b.evaluate<number[]>("Promise.resolve(window.race.pings())", 10_000);
    raw.race = { lost, left, pings };
    say("\n## Two tabs, 10 repetitions each\n");
    say("Lost updates: two tabs each add 100 new results of 2 KB, 1 ms apart, to a bundle of 200 (400 KB). 200 should be added.\n");
    say(table(["writer", "results lost, median (quartiles)", "repetitions that lost any"], (["none", "lock", "hold"] as const).map((m) => [m === "none" ? "no lock" : m === "lock" ? "Web Lock around each read-modify-write" : "the same lock, held 2 ms past each write", spread(lost[m]!, 0), `${lost[m]!.filter((x) => x > 0).length}/${reps}`])));
    say(`\nWhat the lock cannot order: tab A \`setItem\` to tab B's \`storage\` event (where B's \`getItem\` sees it), 100 writes 20 ms apart: ${spread(pings, 2)} ms, max ${fmt(Math.max(...pings), 2)}, ${pings.length} events.`);
    say("\nSign-out: tab A deletes the bundle while tab B writes (150 writes, 1 ms apart). Entries left 400 ms after the delete, in either tab. The guarantee wants 0.\n");
    const names = { none: "no lock", lock: "Web Lock around each write and the delete", epoch: "Web Lock, and a new epoch key that every write checks" };
    say(table(["protocol", "entries left, median (quartiles)", "repetitions with any"], (["none", "lock", "epoch"] as const).map((m) => [names[m], spread(left[m]!, 0), `${left[m]!.filter((x) => x > 0).length}/${reps}`])));
  } finally {
    await Promise.all([a, b].map((tab) => tab.close().catch(() => undefined)));
  }
}

async function quotaRun(browser: Browser, servers: Servers, raw: Record<string, unknown>) {
  progress("quota");
  const { quota } = await inTab(browser, `${origin(servers, "quota")}/tier.html#quota`, (tab) => tab.evaluate<{ quota: { chars: number; keys: number } }>("window.result", 120_000));
  raw.quota = quota;
  say(`\n## localStorage limit in Chrome\n\nFilled with 64 KB values until \`setItem\` threw, then bisected: ${quota.chars.toLocaleString("en")} characters of keys and values (${(quota.chars / 1048576).toFixed(2)} Mi characters, ${((quota.chars * 2) / 1048576).toFixed(2)} MiB as UTF-16).`);
}

const uptimeBefore = sh("uptime");
const commit = `${sh("git rev-parse --short HEAD")}${sh("git status --porcelain") === "" ? "" : " plus the working tree"}`;
const built = mkdtempSync(path.join(os.tmpdir(), "query-cache-tier-"));
process.env.BENCH_CACHE = "1"; // scripts from the HTTP cache after the first fetch, as a returning visitor's page loads them
const servers: Servers = new Map();
let browser: Browser | undefined;
const raw: Record<string, unknown> = {};
try {
  await buildPages(built);
  const ids = [
    ...(only.has("read") ? configs.map((c) => c.id) : []),
    ...(only.has("write") ? WRITE_VARIANTS.map((v) => writeConfig(v).id) : []),
    "race",
    "quota",
  ];
  for (const id of ids) servers.set(id, await serve({ "/": built, "/data/": built }));
  browser = await launch(values.browser!, { headless: !values.headed });
  say(`Browser ${browser.name} ${browser.version}, ${sh("sysctl -n machdep.cpu.brand_string")}, ${commit}, ${rounds} rounds, ${new Date().toISOString()}`);
  say(`Load before: ${uptimeBefore}`);
  if (only.has("read")) await readRun(browser, servers, raw);
  if (only.has("write")) await writeRun(browser, servers, raw);
  if (only.has("race")) await raceRun(browser, servers, raw);
  if (only.has("quota")) await quotaRun(browser, servers, raw);
} catch (error) {
  console.error(`\n${(error as Error).stack}`);
  process.exitCode = 1;
} finally {
  const uptimeAfter = sh("uptime");
  say(`\nLoad after: ${uptimeAfter}`);
  await browser?.close();
  await Promise.all([...servers.values()].map((s) => s.close()));
  rmSync(built, { recursive: true, force: true });
  writeFileSync(path.join(resultsDir, "report.md"), `${out.join("\n")}\n`);
  writeFileSync(path.join(resultsDir, "raw.json"), JSON.stringify({ args: values, commit, uptimeBefore, uptimeAfter, ...raw }));
  progress(`report and raw rounds in ${resultsDir}`);
}
