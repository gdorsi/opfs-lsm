/** Quartiles, per-round paired differences and the tables the harness prints. */
const quantile = (xs: readonly number[], q: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * q))]!;
export const median = (xs: readonly number[]) => quantile(xs, 0.5);
export const fmt = (x: number, digits = 1) => (Number.isFinite(x) ? x.toFixed(digits) : "n/a");

/** `12.3 (10.1 to 14.0)`: the median and the quartiles. */
export function spread(xs: readonly number[], digits = 1): string {
  if (xs.length === 0) return "n/a";
  return `${fmt(median(xs), digits)} (${fmt(quantile(xs, 0.25), digits)} to ${fmt(quantile(xs, 0.75), digits)})`;
}

/** Per-round `a - b` over the rounds both have, the order of the rounds kept. */
export function paired(a: readonly (number | undefined)[], b: readonly (number | undefined)[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== undefined && b[i] !== undefined) out.push(a[i]! - b[i]!);
  return out;
}

/** The share of rounds in which `a - b` is below zero. */
export function table(header: string[], rows: string[][]): string {
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  return [line(header), line(header.map((_, i) => (i === 0 ? "---" : "---:"))), ...rows.map(line)].join("\n");
}
