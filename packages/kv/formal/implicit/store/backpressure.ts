/**
 * BP1-BP4: the real `Backpressure` gate under every interleaving fast-check's
 * scheduler draws of writes, their landings, other tabs' rows and flushes
 * that help, fail, or move the generation without freeing room.
 *
 *   BP1 One flush: no flush starts while one is in flight.
 *   BP2 Order: writes start in the order they were called, the held ones
 *       included, as design.md's "append in call order" needs.
 *   BP3 Ask: `askAt` never drops below the soft cap's distance from the hard
 *       cap: after a flush that did not help it sits an eighth of the limit
 *       or more past the table's size then, and after one that helped it is
 *       the soft cap.
 *   BP4 Progress: once every scheduled task has run, every write has started,
 *       given that each flush settles (the host answers), and no more
 *       flushes ran than scripted outcomes plus landings plus one.
 *
 * Bound: a fast-check property (evidence) of 400 runs, seed below: 1 to 12
 * writes of 0 to 600 KiB, up to 6 rows from other tabs, limits of 1 MiB (the
 * floor) and 2 MiB, and up to 8 flush outcomes (helps, fails, rejects, or
 * moves the generation and leaves the table full), then flushes that do not
 * help.
 *
 *   npx tsx formal/implicit/store/backpressure.ts
 */
import fc from "fast-check";
import { Backpressure, memtableCaps } from "../../../src/backpressure.js";

const KiB = 1024;
type Outcome = "helps" | "fails" | "rejects" | "stays-full";

class Violation extends Error {}

/** Runs where a flush ran, and where a write waited at the gate. */
let flushed = 0;
let held = 0;

const seed = Number(process.env.FORMAL_BP_SEED ?? 20261129);
const runs = Number(process.env.FORMAL_BP_RUNS ?? 400);

try {
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      fc.constantFrom(1024 * KiB, 2048 * KiB),
      fc.array(fc.integer({ min: 0, max: 600 * KiB }), { minLength: 1, maxLength: 12 }),
      fc.array(fc.integer({ min: 0, max: 600 * KiB }), { maxLength: 6 }),
      fc.array(fc.constantFrom<Outcome>("helps", "fails", "rejects", "stays-full"), { maxLength: 8 }),
      async (s, limit, writes, others, outcomes) => {
        const caps = memtableCaps(limit);
        let bytes = 0;
        let inFlight = 0;
        let flushes = 0;
        let waited = 0;
        const started: number[] = [];
        const broken: string[] = [];
        const bp: Backpressure = new Backpressure(
          caps,
          () => bytes,
          () => {
            if (inFlight > 0) broken.push(`BP1: flush ${flushes + 1} started while one is in flight`);
            // Each flush past the scripted outcomes fails, and a failed flush is asked again only after a landing.
            if (flushes > outcomes.length + writes.length + 1) {
              broken.push(`BP4: flush ${flushes + 1} for ${writes.length} writes and ${outcomes.length} outcomes: the gate keeps asking`);
              return new Promise<boolean>(() => {});
            }
            inFlight++;
            const outcome = outcomes[flushes++] ?? "fails";
            return s.schedule(Promise.resolve(outcome), `flush ${flushes}: ${outcome}`).then((o) => {
              inFlight--;
              if (o === "rejects") throw new Error("host failed");
              if (o === "helps") bytes = Math.floor(bytes / 4);
              return o === "helps" || o === "stays-full";
            });
          },
        );
        const askAt = () => (bp as unknown as { askAt: number }).askAt;
        const calls: Promise<unknown>[] = [];
        // Each write is called from a task of its own, so calls interleave with landings and flushes.
        writes.forEach((size, i) => {
          calls.push(
            s.schedule(Promise.resolve(), `call write ${i}`).then(() => {
              const done = bp.admit(() => {
                started.push(i);
                // The append lands later, then the table counts it.
                return s.schedule(Promise.resolve(), `land write ${i}`).then(() => {
                  bytes += size;
                  bp.landed();
                  const a = askAt();
                  if (a !== caps.soft && a < caps.hard - caps.soft) broken.push(`BP3: askAt ${a} after a landing`);
                });
              });
              if (!started.includes(i)) waited++;
              return done;
            }),
          );
        });
        others.forEach((size, i) => {
          calls.push(
            s.schedule(Promise.resolve(), `other tab row ${i}`).then(() => {
              bytes += size;
            }),
          );
        });
        // A task can schedule the next only after a few promise turns, so run until a full turn of the event loop schedules nothing.
        for (;;) {
          await s.waitAll();
          await new Promise((resolve) => setImmediate(resolve));
          if (s.count() === 0 || broken.length > 0) break;
        }
        // The call order is the order the scheduler ran the "call write" tasks.
        const called = s
          .report()
          .filter((r) => r.status === "resolved" && r.label.startsWith("call write"))
          .map((r) => Number(r.label.slice("call write ".length)));
        if (broken.length > 0) throw new Violation(broken[0]);
        if (flushes > 0) flushed++;
        if (waited > 0) held++;
        if (started.length !== writes.length) throw new Violation(`BP4: ${started.length} of ${writes.length} writes started, and nothing is left to run`);
        if (broken.length === 0) await Promise.all(calls);
        if (started.join() !== called.join()) throw new Violation(`BP2: writes called ${called.join(" ")} started ${started.join(" ")}`);
      },
    ),
    { seed, numRuns: runs },
  );
} catch (err) {
  const found = err instanceof Violation ? err : err instanceof Error && err.cause instanceof Violation ? err.cause : undefined;
  console.error(found ? `VIOLATION ${found.message}\n${String((err as Error).message).split("\n").slice(0, 6).join("\n")}` : err);
  process.exit(1);
}
if (flushed === 0 || held === 0) {
  console.error(`model too weak: ${flushed} runs flushed, ${held} held a write`);
  process.exit(1);
}
console.log(`backpressure: BP1-BP4 hold, ${runs} runs, seed ${seed} (${flushed} with a flush, ${held} with a write held at the gate)`);
