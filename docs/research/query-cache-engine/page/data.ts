/** The 20 results every engine stores: JSON text from 1 KB to 200 KB, log-spaced, built from a fixed seed. */
export const COUNT = 20;
export const SIZES: number[] = Array.from({ length: COUNT }, (_, i) => Math.round(1024 * 200 ** (i / (COUNT - 1))));
export const VERSION = "build-1";
export const OWNER = ["user-1", "org-a"];

export const keyOf = (i: number) => ["result", i];

/** A Standard Schema that accepts any value, so the benches time the store and not a validator. */
export const anything = { "~standard": { version: 1, vendor: "bench", validate: (value: unknown) => ({ value }) } } as const;
/** What TanStack hashes `keyOf(i)` to, and so the slot of each engine. */
export const slotOf = (i: number) => JSON.stringify(keyOf(i));

function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet", "kilo", "lima", "mike", "oscar", "papa", "quebec"];

/** Result `i` as JSON text of exactly `SIZES[i]` bytes (ASCII). */
export const makeText = (i: number): string => textOf(i, SIZES[i]!);

/** The text of result `i` at an arbitrary size: the generator of `makeText`, for the local-tier harness. */
export function textOf(i: number, size: number): string {
  const rand = prng(0x51ed + i);
  const head = `{"i":${i},"rows":[`;
  const tail = `],"pad":"`;
  const end = `"}`;
  const rows: string[] = [];
  let length = head.length + tail.length + end.length;
  for (let id = 0; ; id++) {
    const row = JSON.stringify({
      id,
      name: `${WORDS[Math.floor(rand() * WORDS.length)]} ${WORDS[Math.floor(rand() * WORDS.length)]}`,
      score: Math.round(rand() * 1e6) / 100,
      done: rand() > 0.5,
      tags: [WORDS[Math.floor(rand() * WORDS.length)], WORDS[Math.floor(rand() * WORDS.length)]],
    });
    if (length + row.length + 1 > size) break;
    rows.push(row);
    length += row.length + 1;
  }
  const body = head + rows.join(",") + tail;
  const text = body + "x".repeat(size - body.length - end.length) + end;
  if (text.length !== size) throw new Error(`result ${i}: ${text.length} bytes, wanted ${size}`);
  return text;
}

/** Slots whose read returned something other than the seeded bytes. */
export function wrongSlots(parsed: readonly unknown[]): number[] {
  const bad: number[] = [];
  for (let i = 0; i < COUNT; i++) {
    const got = parsed[i];
    if (got === undefined || JSON.stringify(got) !== makeText(i)) bad.push(i);
  }
  return bad;
}
