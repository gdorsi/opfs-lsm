/**
 * IMP-TOUCHES, differential half (the proof is touches.py). The real
 * `touches` equals the formula touches.py proves, and, checked on the real
 * function directly: it says yes whenever some key starting with the prefix
 * lies in the range (every key of up to 4 bytes searched), and says yes
 * without one only for an empty range whose start starts with the prefix.
 *
 * Exhaustive: start, end (or none) and prefix over every string of 0 to 3
 * bytes from {00, 64, FF}.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/touches.ts
 */
import { compareBytes, hasPrefix, touches } from "../../src/keys.js";

const ALPHABET = [0x00, 0x64, 0xff];
const strings = (max: number): Uint8Array[] => {
  let level: number[][] = [[]];
  const out: number[][] = [[]];
  for (let n = 1; n <= max; n++) {
    level = level.flatMap((s) => ALPHABET.map((b) => [...s, b]));
    out.push(...level);
  }
  return out.map((s) => Uint8Array.from(s));
};
const KEYS = strings(3);
const PROBES = strings(4);
const lt = (a: Uint8Array, b: Uint8Array) => compareBytes(a, b) < 0;
const le = (a: Uint8Array, b: Uint8Array) => compareBytes(a, b) <= 0;

let cases = 0;
for (const start of KEYS) for (const end of [undefined, ...KEYS]) for (const prefix of KEYS) {
  cases++;
  const op = { type: "deleteRange" as const, start, ...(end ? { endExclusive: end } : {}) } as Parameters<typeof touches>[0];
  const got = touches(op, prefix);
  const formula = (end === undefined || lt(prefix, end)) && (le(start, prefix) || hasPrefix(start, prefix));
  const inside = (k: Uint8Array) => hasPrefix(k, prefix) && le(start, k) && (end === undefined || lt(k, end));
  const reached = PROBES.some(inside);
  const emptyFromInside = hasPrefix(start, prefix) && end !== undefined && le(end, start);
  const ctx = () => JSON.stringify({ start: [...start], end: end && [...end], prefix: [...prefix], got });
  if (got !== formula) {
    console.error(`VIOLATION touches is not its formula: ${ctx()}`);
    process.exit(1);
  }
  if (reached && !got) {
    console.error(`VIOLATION touches misses a key in the range: ${ctx()}`);
    process.exit(1);
  }
  if (got && !reached && !emptyFromInside) {
    console.error(`VIOLATION touches says yes for a range that holds no key of the prefix: ${ctx()}`);
    process.exit(1);
  }
}
console.log(`IMP-TOUCHES differential: ${cases} (start, end, prefix) over {00, 64, FF} up to 3 bytes, every probe key up to 4 bytes`);
