# EN1. engine/buf.ts compareBytes and commonPrefix take 8 bytes at a time:
# a little-endian u64 load of each side, then
#   compareBytes: x != y  ->  bswap(x) < bswap(y) ? -1 : 1
#   commonPrefix: x ^ y != 0  ->  i + ctz(x ^ y) >> 3
# Claim, for every pair of 8-byte words: when the words differ first at byte
# j (memory order), compareBytes's verdict is the verdict of byte j alone,
# and commonPrefix's answer is j. With the bytewise tail loops and the
# length tie-break, which are the textbook definition, the loop invariant
# "a[0..i] == b[0..i]" makes both functions the lexicographic order and the
# longest common prefix for every length: the 8-byte step is the only part
# that is not the definition.
from z3 import BitVec, Concat, Extract, If, ULT, And, Not, Solver, unsat, BitVecVal

x, y = BitVec("x", 64), BitVec("y", 64)
byte = lambda v, k: Extract(8 * k + 7, 8 * k, v)


def bswap(v):
    return Concat(*[byte(v, k) for k in range(8)])  # byte 0 becomes the most significant


def ctz(v):
    out = BitVecVal(64, 64)
    for k in reversed(range(64)):
        out = If(Extract(k, k, v) == 1, BitVecVal(k, 64), out)
    return out


proved = 0
for j in range(8):
    first_diff = And(*[byte(x, k) == byte(y, k) for k in range(j)], byte(x, j) != byte(y, j))
    for claim in (
        ULT(bswap(x), bswap(y)) == ULT(byte(x, j), byte(y, j)),
        (ctz(x ^ y) >> 3) == j,
    ):
        s = Solver()
        s.add(first_diff, Not(claim))
        if s.check() != unsat:
            print("COUNTEREXAMPLE", j, s.model())
            raise SystemExit(1)
        proved += 1
# And two equal words are equal: the loop goes on only then.
s = Solver()
s.add(x != y, And(*[byte(x, k) == byte(y, k) for k in range(8)]))
assert s.check() == unsat
print(f"PROVED en1: {proved} lemmas, the 8-byte step of compareBytes and commonPrefix is the first differing byte")
