/**
 * Every warning printed while `fn` runs, such as TanStack DB's on a missing index or a where clause it falls back to
 * scanning for. A contender that triggers one uses TanStack against its docs. The one left out: `preload()` on an
 * on-demand collection loads no rows, but it still waits for the collection to be ready, which the contenders want.
 */
export async function tanstackWarnings(fn: () => Promise<void>): Promise<string[]> {
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    const text = args.map(String).join(" ");
    if (!text.includes('syncMode "on-demand" is a no-op')) warnings.push(text.slice(0, 160));
  };
  try {
    await fn();
  } finally {
    console.warn = warn;
  }
  return [...new Set(warnings)];
}
