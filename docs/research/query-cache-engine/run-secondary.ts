/** The secondary measurements of `run.ts`: writes, clean-up, parallel reads and a sign-out, each in tabs of its own. */
import { setTimeout as sleep } from "node:timers/promises";
import { inTab, RESULT, type Browser, type BrowserTab } from "./browser.ts";
import { fmt, median, spread, table } from "./stats.ts";

export async function secondary(
  browser: Browser,
  origin: string,
  secondaryRounds: number,
  io: { say(line?: string): void; progress(line: string): void },
  raw: Record<string, unknown>,
) {
  const { say, progress } = io;
  const page = `${origin}/secondary.html`;
  const call = <T>(tab: BrowserTab, expression: string, ms = 600_000) => tab.evaluate<T>(expression, ms);

  progress("secondary: writes");
  const writes = await inTab(browser, page, (tab) => call<{ sizes: number[] } & Record<string, number[][]>>(tab, `writes(${secondaryRounds})`));
  raw.writes = writes;
  const sizes = writes.sizes;
  const group = (rows: number[][], keep: (size: number) => boolean) => rows.flatMap((row) => row.filter((_, i) => keep(sizes[i]!)));
  say("\n### One write per result, ms, median (quartiles)\n");
  say(
    table(
      ["engine", "under 10 KB", "10 KB to 100 KB", "over 100 KB", "all 20, one after another"],
      ["idb", "opfs", "kv"].map((e) => {
        const rows = writes[e]!;
        return [
          e === "idb" ? "IndexedDB put, readwrite transaction with the epoch check" : e === "opfs" ? "OPFS createWritable, write, close" : "kv persister set",
          spread(group(rows, (s) => s < 10_240), 2),
          spread(group(rows, (s) => s >= 10_240 && s < 102_400), 2),
          spread(group(rows, (s) => s >= 102_400), 2),
          spread(rows.map((row) => row.reduce((a, b) => a + b, 0))),
        ];
      }),
    ),
  );

  progress("secondary: clean-up");
  const cleanup: Record<string, { scan: number; remove: number; total: number; deleted: number; left: number }[]> = {};
  const rows: string[][] = [];
  await inTab(browser, page, async (tab) => {
    for (const n of [1000, 10_000]) {
      const reps = n === 1000 ? Math.max(2, Math.ceil(secondaryRounds / 2)) : 3;
      for (let rep = 0; rep < reps; rep++) {
        for (const engine of rep % 2 ? (["opfs", "idb"] as const) : (["idb", "opfs"] as const)) {
          (cleanup[`${engine}:${n}`] ??= []).push(await call(tab, `cleanup('${engine}', ${n})`));
        }
      }
      for (const engine of ["idb", "opfs"]) {
        const rs = cleanup[`${engine}:${n}`]!;
        rows.push([
          `${n.toLocaleString("en")} results, ${engine === "idb" ? "IndexedDB" : "OPFS"}`,
          spread(rs.map((r) => r.total), 0),
          spread(rs.map((r) => r.scan), 0),
          spread(rs.map((r) => r.remove), 0),
          `${rs[0]!.deleted} deleted, ${rs[0]!.left} left`,
          String(rs.length),
        ]);
      }
    }
  });
  raw.cleanup = cleanup;
  say("\n### Clean-up: read every storedAt, then delete the oldest 40%, ms, median (range of runs)\n");
  say(table(["store", "total", "read storedAt", "delete", "result", "runs"], rows));

  progress("secondary: parallel reads");
  const parallel = await inTab(browser, page, (tab) => call<{ sequential: number[]; together: number[]; wrong: number }>(tab, `parallel(${Math.max(20, secondaryRounds)})`));
  raw.parallel = parallel;
  say("\n### 20 OPFS reads on an open folder handle, ms until every text is in hand\n");
  say(
    table(
      ["order", "median (quartiles)", "first run"],
      [
        ["20 together (Promise.all)", spread(parallel.together.slice(1), 2), fmt(parallel.together[0]!, 2)],
        ["one after another", spread(parallel.sequential.slice(1), 2), fmt(parallel.sequential[0]!, 2)],
      ],
    ),
  );
  say(`\nWrong reads: ${parallel.wrong}.`);

  progress("secondary: sign-out");
  type Writer = { wrote: number[]; refused: number; skipped?: number; errors: Record<string, number>; aborts?: number };
  type Out = { started: number; done: number; retries: number; errors: Record<string, number> };
  const sign: Record<string, { ms: number; retries: number; wroteAfter: number; wrote: number; refused: number; aborts: number; left: number; leftLater: number; errors: Record<string, number> }[]> = { idb: [], opfs: [] };
  for (let round = 0; round < secondaryRounds; round++) {
    for (const engine of round % 2 ? (["opfs", "idb"] as const) : (["idb", "opfs"] as const)) {
      const writer = await browser.openTab(page);
      const signer = await browser.openTab(page);
      try {
        await writer.evaluate(RESULT, 60_000);
        await signer.evaluate(RESULT, 60_000);
        await call(signer, `signSetup('${engine}')`);
        await call(writer, `startWriter('${engine}')`);
        const done = await call<Out>(signer, `signOut('${engine}')`);
        const left = await call<number>(signer, `survivors('${engine}')`);
        await sleep(400);
        const log = await call<Writer>(writer, "stopWriter()");
        const leftLater = await call<number>(signer, `survivors('${engine}')`);
        sign[engine]!.push({
          ms: done.done - done.started,
          retries: done.retries,
          wroteAfter: log.wrote.filter((at) => at > done.done).length,
          wrote: log.wrote.length,
          refused: log.refused,
          aborts: log.aborts ?? 0,
          left,
          leftLater,
          errors: { ...log.errors, ...done.errors },
        });
      } finally {
        await writer.close().catch(() => undefined);
        await signer.close().catch(() => undefined);
      }
    }
  }
  raw.signout = sign;
  say("\n### Sign-out while another tab writes 20 KB results in four loops\n");
  say(
    table(
      ["engine", "sign-out ms", "delete retries", "writes before it", "writes that landed after it", "results left, at once", "results left, 400 ms later", "rounds"],
      ["idb", "opfs"].map((e) => {
        const rs = sign[e]!;
        return [
          e === "idb" ? "IndexedDB: new epoch and clear() in one transaction" : "OPFS: new epoch in localStorage, delete the folder, retry",
          spread(rs.map((r) => r.ms)),
          `${fmt(median(rs.map((r) => r.retries)), 0)} (max ${Math.max(...rs.map((r) => r.retries))})`,
          fmt(median(rs.map((r) => r.wrote)), 0),
          `${rs.reduce((n, r) => n + r.wroteAfter, 0)} in ${rs.length} rounds`,
          `${rs.reduce((n, r) => n + r.left, 0)} in ${rs.length} rounds`,
          `${rs.reduce((n, r) => n + r.leftLater, 0)} in ${rs.length} rounds`,
          String(rs.length),
        ];
      }),
    ),
  );
  const refused = (e: string) => sign[e]!.reduce((n, r) => n + r.refused, 0);
  say(`\nIndexedDB writes that found a newer epoch and wrote nothing: ${refused("idb")}. OPFS errors by name: ${JSON.stringify(sign.opfs!.reduce<Record<string, number>>((all, r) => (Object.entries(r.errors).forEach(([k, v]) => (all[k] = (all[k] ?? 0) + v)), all), {}))}.`);
}

