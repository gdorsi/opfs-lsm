/**
 * IMP-UNIQUE: `uniqueConflict` reports a clash iff the write would leave a
 * unique key with two holders, and the pair it names is a claimant of that
 * key and another holder of it. A holder after the write is the stored owner,
 * unless a row of the write releases the key, and every row that claims it.
 *
 * The preconditions are the ones planRows gives it: `owners[i]` is the stored
 * value of `claims[i].key`; a row releases only keys it owns (a ready index:
 * "a row's unique entries are its own"; a building one: planRows releases a
 * key only after reading that the row owns it); a row neither claims a key it
 * releases nor claims one key twice (diffEntries over distinct keys).
 *
 * Exhaustive: three rows, three keys, every owner map, every release and
 * claim set per row allowed by the preconditions, claims in row order.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/unique-conflict.ts
 */
import { uniqueConflict, type Claim } from "../../src/derive.js";

const ROWS = ["A", "B", "C"].map((r) => new TextEncoder().encode(r));
const KEYS = [1, 2, 3].map((k) => Uint8Array.of(0x64, 0, 1, 5, 4, k));
const name = (b: Uint8Array | undefined) => (b ? new TextDecoder().decode(b) : "-");
const subsets = <T>(xs: readonly T[]): T[][] => xs.reduce<T[][]>((acc, x) => acc.flatMap((s) => [s, [...s, x]]), [[]]);

let cases = 0;
let clashes = 0;
for (let o = 0; o < 4 ** KEYS.length; o++) {
  const owner = KEYS.map((_, k) => Math.floor(o / 4 ** k) % 4).map((r) => (r === 0 ? undefined : ROWS[r - 1]));
  /** Per row, every (released, claimed) pair the preconditions allow. */
  const choices = ROWS.map((row) => {
    const owned = KEYS.map((_, k) => k).filter((k) => owner[k] === row);
    return subsets(owned).flatMap((rel) => subsets(KEYS.map((_, k) => k).filter((k) => !rel.includes(k))).map((claim) => ({ rel, claim })));
  });
  const walk = (r: number, picked: { rel: number[]; claim: number[] }[]): void => {
    if (r < ROWS.length) {
      for (const c of choices[r]!) walk(r + 1, [...picked, c]);
      return;
    }
    cases++;
    const claims: Claim[] = picked.flatMap((p, r) => p.claim.map((k) => ({ key: KEYS[k]!, id: ROWS[r]! })));
    const released = new Set(picked.flatMap((p) => p.rel));
    const got = uniqueConflict(
      claims,
      claims.map((c) => owner[KEYS.indexOf(c.key)]),
      (key) => released.has(KEYS.indexOf(key)),
    );
    const holders = KEYS.map((_, k) => [
      ...(owner[k] && !released.has(k) ? [name(owner[k])] : []),
      ...picked.flatMap((p, r) => (p.claim.includes(k) ? [name(ROWS[r])] : [])),
    ]);
    const clash = holders.some((h) => new Set(h).size > 1);
    if (clash) clashes++;
    const ctx = () => JSON.stringify({ owner: owner.map(name), rows: picked, got: got && got.map(name) });
    if (Boolean(got) !== clash) {
      console.error(`VIOLATION clash ${Boolean(got)}, model ${clash}: ${ctx()}`);
      process.exit(1);
    }
    if (got) {
      const [claimant, holder] = got.map(name);
      const ok = holders.some((h, k) => picked.some((p, r) => name(ROWS[r]) === claimant && p.claim.includes(k)) && h.includes(holder!) && claimant !== holder);
      if (!ok) {
        console.error(`VIOLATION the reported pair is not a clash: ${ctx()}`);
        process.exit(1);
      }
    }
  };
  walk(0, []);
}
console.log(`IMP-UNIQUE VERIFIED: ${cases} writes over 3 rows and 3 keys, ${clashes} clashes`);
