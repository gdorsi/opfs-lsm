"""
V1, unbounded, over every pair of finite doubles.

docstore's `compareValues` (where.ts) orders two numbers by the sign of
`Number(x) - Number(y)`.
Index order, and TanStack's `<`, order them by value. The two agree only if
the IEEE subtraction of two finite doubles is never NaN, is zero exactly when
they are equal, and has the sign of their order otherwise: no rounding to
zero (gradual underflow) and no overflow that flips a sign. z3's float theory
proves it for round-to-nearest-even, the mode JavaScript uses. Antisymmetry,
x - y = -(y - x), is proved too, as `atOrBefore` is read in both directions.

Booleans go through `Number`, 0 and 1, and the other ranks are small integers,
so V1 covers every subtraction `compareValues` makes. value-order.ts runs the
real comparison against the kv tuple encoding, the index order itself.

Run: python3 -I packages/tanstack-db/formal/implicit/value-order.py
"""
import sys
from z3 import FP, Float64, RNE, fpSub, fpNeg, fpIsNaN, fpIsInf, fpIsZero, fpIsPositive, fpIsNegative, fpEQ, fpLT, fpGT, Not, And, Or, Solver, unsat

x, y = FP("x", Float64()), FP("y", Float64())
d = fpSub(RNE(), x, y)
finite = And(Not(fpIsNaN(x)), Not(fpIsInf(x)), Not(fpIsNaN(y)), Not(fpIsInf(y)))

def prove(name, claim):
    s = Solver()
    s.add(finite, Not(claim))
    r = s.check()
    if r == unsat:
        print(f"PROVED {name}")
        return True
    print(f"FAILED {name}: {r}")
    if r.r == 1:
        print(s.model())
    return False

ok = True
ok &= prove("V1a: x - y is never NaN", Not(fpIsNaN(d)))
ok &= prove("V1b: x - y is zero exactly when x equals y", fpIsZero(d) == fpEQ(x, y))
ok &= prove("V1c: x - y > 0 exactly when x > y", And(Not(fpIsZero(d)), fpIsPositive(d)) == fpGT(x, y))
ok &= prove("V1d: x - y < 0 exactly when x < y", And(Not(fpIsZero(d)), fpIsNegative(d)) == fpLT(x, y))
ok &= prove("V1e: y - x is the negation of x - y", fpEQ(fpSub(RNE(), y, x), fpNeg(d)))
sys.exit(0 if ok else 1)
