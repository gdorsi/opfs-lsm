import fc from "fast-check";

/** The seed of every property check here, so a run is repeatable. Override with `FORMATS_SEED`. */
export const SEED = Number(process.env.FORMATS_SEED ?? 20261129);

export const hex = (b: Uint8Array | readonly number[]): string =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(" ");

function show(value: unknown): string {
  return JSON.stringify(value, (_, v: unknown) => {
    if (v instanceof Uint8Array) return `<${hex(v)}>`;
    if (typeof v === "number" && !Number.isFinite(v)) return String(v);
    if (Object.is(v, -0)) return "-0";
    if (typeof v === "bigint") return `${v}n`;
    return v;
  });
}

/** Prints the violating input and exits non-zero. */
export function fail(what: string, input: unknown): never {
  console.error(`FAIL ${what}`);
  console.error(`  input: ${show(input)}`);
  process.exit(1);
}

export function pass(what: string): void {
  console.log(`ok ${what}`);
}

/** `fc.assert` with this directory's seed, reporting the counterexample through `fail`. */
export function holds<T>(what: string, arb: fc.Arbitrary<T>, numRuns: number, predicate: (t: T) => string | undefined): void {
  const out = fc.check(
    fc.property(arb, (t) => {
      const why = predicate(t);
      if (why !== undefined) throw new Error(why);
    }),
    { numRuns, seed: SEED },
  );
  if (out.failed) fail(`${what}: ${out.errorInstance instanceof Error ? out.errorInstance.message : String(out.errorInstance)}`, out.counterexample);
  pass(`${what} (property, ${numRuns} runs, seed ${SEED})`);
}

/** -1, 0 or 1. */
export const sign = (n: number): number => (n > 0 ? 1 : n < 0 ? -1 : 0);
