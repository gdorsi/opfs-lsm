/**
 * What TanStack DB warns about while `fn` runs: a missing index it falls back to scanning without, or a call its docs
 * call a no-op. A contender that triggers one uses TanStack against its docs.
 */
export async function tanstackWarnings(fn: () => Promise<void>): Promise<string[]> {
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    const text = args.map(String).join(" ");
    if (/TanStack DB|syncMode "on-demand" is a no-op/.test(text)) warnings.push(text.slice(0, 160));
    else warn(...args);
  };
  try {
    await fn();
  } finally {
    console.warn = warn;
  }
  return [...new Set(warnings)];
}
