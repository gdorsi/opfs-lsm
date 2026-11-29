"""
SQ1: `seqIn` (src/store/cursor.ts), the reader of every run record's u64 seq,
in IEEE double arithmetic, over all 2^64 byte patterns.

  seqIn(b) = ((b0 | b1<<8 | b2<<16) + b3 * 2^24)
           + ((b4 | b5<<8 | b6<<16) + b7 * 2^24) * 2^32

The `|` and `<<` run on int32: b2<<16 is at most 0xff0000, so no sign bit is
set and each `|` of disjoint bits is a sum. Every other step is a double op,
rounded to nearest even.

SQ1-EXACT  for every 8 bytes b whose little-endian u64 value v is below 2^53,
           seqIn(b) == v exactly.
SQ1-ROUND  for every 8 bytes b, seqIn(b) is v rounded to the nearest double
           (one rounding: every partial result before the last add is exact).

seq-codec.ts runs the real seqIn against the same formula (BigInt value,
then Number(), which rounds to nearest even) and the real encodeRunIn split.

  python3 -I seq-codec.z3.py
"""
import sys

from z3 import (
    BitVec, BitVecSort, BitVecVal, Concat, Extract, Float64, Implies, Not, RNE, RTZ, Solver, ULT, ZeroExt,
    fpAdd, fpEQ, fpIsNegative, fpMul, fpToUBV, fpUnsignedToFP, sat, unsat,
)

F = Float64()


def u2f(bv):
    """An unsigned bit-vector as the nearest double."""
    return fpUnsignedToFP(RNE(), bv, F)


def seq_in(b):
    byte = [Extract(8 * i + 7, 8 * i, b) for i in range(8)]

    def half(lo):
        # (b0 | b1 << 8 | b2 << 16) on int32: the three bytes side by side, an exact small integer.
        low24 = Concat(BitVecVal(0, 8), byte[lo + 2], byte[lo + 1], byte[lo])
        return fpAdd(RNE(), u2f(low24), fpMul(RNE(), u2f(ZeroExt(24, byte[lo + 3])), u2f(BitVecVal(1 << 24, 32))))

    return fpAdd(RNE(), half(0), fpMul(RNE(), half(4), u2f(BitVecVal(1 << 32, 64))))


def prove(name, claim):
    s = Solver()
    s.add(Not(claim))
    r = s.check()
    if r != unsat:
        print(f"FAIL {name}: {r}\n{s.model() if r == sat else ''}")
        sys.exit(1)
    print(f"PROVED {name}")


b = BitVec("b", 64)
seq = seq_in(b)
prove("SQ1-ROUND: seqIn(b) is the u64 value rounded to the nearest double", fpEQ(seq, u2f(b)))
prove("SQ1-EXACT: below 2^53, seqIn(b) converts back to the same u64", Implies(ULT(b, BitVecVal(1 << 53, 64)), fpToUBV(RTZ(), seq, BitVecSort(64)) == b))
prove("SQ1-SIGN: seqIn(b) is never negative", Not(fpIsNegative(seq)))


def must_fail(name, claim):
    s = Solver()
    s.add(Not(claim))
    if s.check() != sat:
        print(f"FAIL model too weak: {name} was not refuted")
        sys.exit(1)


def seq_in_wrong(b):
    """seqIn with the high half scaled by 2^31: the proof must refute it."""
    byte = [Extract(8 * i + 7, 8 * i, b) for i in range(8)]

    def half(lo):
        low24 = Concat(BitVecVal(0, 8), byte[lo + 2], byte[lo + 1], byte[lo])
        return fpAdd(RNE(), u2f(low24), fpMul(RNE(), u2f(ZeroExt(24, byte[lo + 3])), u2f(BitVecVal(1 << 24, 32))))

    return fpAdd(RNE(), half(0), fpMul(RNE(), half(4), u2f(BitVecVal(1 << 31, 64))))


must_fail("a high half scaled by 2^31", fpEQ(seq_in_wrong(b), u2f(b)))
print("seq-codec.z3: SQ1 proved, 1 broken variant refuted")
