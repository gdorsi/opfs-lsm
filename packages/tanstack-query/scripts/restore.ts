/**
 * A page that restores before it mounts, in real Chrome.
 *
 *   pnpm --filter @opfs-lsm/tanstack-query browser:restore
 *
 * A first visit stores three queries and the page list, and its tab closes. Then a new tab loads the same URL. With
 * `preload` and `restore` before the app mounts, the first render of every observer shows the stored result and no
 * result is ever `pending`; each query still refetches once. Without them (the control), the first render is `pending`.
 */
import { check, inBrowser } from "./browser.ts";

type Shown = { id: number; status: string; fetchStatus: string; title: string | undefined };
type Visit = { firstRender: Shown[]; shown: Shown[]; calls: number[] };

const ROUNDS = 3;

await inBrowser(["restore"], async (browser) => {
  for (let round = 0; round < ROUNDS; round++) {
    const seed = await browser.open("restore.html#seed");
    await seed.evaluate("window.done", 20_000);
    await seed.close();
    // The control first: the stored results are the seeded ones again for the restoring page.
    for (const mode of ["plain", "seed", "restore"] as const) {
      const tab = await browser.open(`restore.html#${mode}`);
      const visit = await tab.evaluate<Visit>("window.done", 20_000);
      await tab.close();
      const label = `round ${round + 1}, ${mode}`;
      const firstTitles = visit.firstRender.map((result) => result.title);
      if (mode === "seed") continue;
      if (mode === "restore") {
        check(firstTitles.join() === "seeded 1,seeded 2,seeded 3", `${label}: the first render shows the stored results (${firstTitles})`);
        check(visit.shown.every((result) => result.status === "success"), `${label}: no render was pending`);
        check(visit.firstRender.every((result) => result.fetchStatus === "fetching"), `${label}: every query refetches from the first render`);
        check(visit.calls.length === 3, `${label}: each query fetched once (${visit.calls.length} calls)`);
      } else {
        check(visit.firstRender.every((result) => result.status === "pending"), `${label}: the first render is pending without restore`);
      }
      check(visit.shown.at(-1)?.title?.startsWith("current") === true, `${label}: the page ends on the current results`);
    }
  }
});
