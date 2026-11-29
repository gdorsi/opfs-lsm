# EN5. The engine sets Bloom bits (engine/bloom.ts appendBloom) and the
# reader probes them (src/store/bloom.ts bloomMightContain). A get skips a
# run when a probed bit is clear, so a probe the writer did not set is a
# lost key. Claims, for every u32 key hash h1 and every key count:
#   1. the reader's i-th probe, h1 + h2 added i times with >>> 0, is the
#      engine's (h1 + i * h2) as u32, for i < 7 and both mix(h1) | 1 as h2;
#   2. both take the bit count m as 8 * the filter's byte length, and
#      every probe's byte, at >> 3, is inside the filter;
#   3. the filter's byte length (bitCount + 7) >> 3 with
#      bitCount = max(max(keys, 1) * 10, 64) gives m >= 64 > 0 and
#      m >= 10 * keys without u32 overflow while keys < 2^28 (4 bytes of
#      hashes per key: a session cannot hold more).
# The two mix functions are the same operations on u32 (>> on u32 is
# logical in AssemblyScript, >>> in JS); en5-bloom.ts checks them on the
# engine's own code.
from z3 import BitVec, BitVecVal, If, ULT, ULE, UGE, LShR, And, Not, Solver, unsat

proved = 0


def prove(name, claim, *pre):
    global proved
    s = Solver()
    s.add(*pre, Not(claim))
    if s.check() != unsat:
        print("COUNTEREXAMPLE", name, s.model())
        raise SystemExit(1)
    proved += 1


h1, h2, m, length, keys = (BitVec(n, 32) for n in ("h1", "h2", "m", "len", "keys"))
h = h1
for i in range(7):
    prove(f"1. probe {i} is h1 + {i} * h2", h == h1 + i * h2)
    h = h + h2
# x % m < m for m > 0 is i32.rem_u's and JS %'s definition, so it is not re-proved here.
at = BitVec("at", 32)
prove("2. a bit below m = 8 * len has its byte below len", ULT(LShR(at, 3), length), ULT(at, m), m == length << 3, ULT(length, 1 << 29))

bit_count = If(UGE(If(UGE(keys, 1), keys, BitVecVal(1, 32)) * 10, 64), If(UGE(keys, 1), keys, BitVecVal(1, 32)) * 10, BitVecVal(64, 32))
filter_len = LShR(bit_count + 7, 3)
mm = filter_len << 3
prove("3. at least 64 bits", UGE(mm, 64), ULT(keys, 1 << 28))
prove("3. at least 10 bits per key", UGE(mm, keys * 10), ULT(keys, 1 << 28))
prove("3. the byte length is at least 8 and below 2^29", And(UGE(filter_len, 8), ULT(filter_len, 1 << 29)), ULT(keys, 1 << 28))
print(f"PROVED en5: {proved} lemmas, the reader probes exactly the bits the engine set, all inside the filter")
