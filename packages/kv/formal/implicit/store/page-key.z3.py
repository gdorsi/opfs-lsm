"""
PK1: cache keys name one page. `pageKey(runId, page) = runId * 2^24 + page`
and `metaKey(runId) = runId * 2^24 + (2^24 - 1)` (src/store/page-cache.ts),
computed in doubles; `dropRun` treats `[runId * 2^24, runId * 2^24 + 2^24)`
as the run's keys.

PK1-EXACT    for runId < 2^29 and page < 2^24, the double result is the exact
             integer runId * 2^24 + page, so two (runId, page) pairs give two
             keys and each run's keys sit in its own interval.
PK1-BOUND    at runId = 2^29 the sum passes 2^53 and rounds: pageKey(2^29, 0)
             and pageKey(2^29, 1) are the same double (sat), so past 2^29
             run ids a block can be served the cached bytes of its neighbour.
             cex-page-key.ts shows it on the real PageCache.

runId comes from a counter of the JS context that every SstReader takes one
from and that nothing resets, so the bound is on readers opened in one
context. page < 2^24 - 1 holds while a run has fewer blocks than that.

page-key.ts runs the real pageKey and metaKey against this formula.

  python3 -I page-key.z3.py
"""
import sys

from z3 import (
    And, BitVec, BitVecSort, BitVecVal, Concat, Extract, Float64, Implies, Not, RNE, RTZ, Solver, ULT, ZeroExt,
    fpAdd, fpEQ, fpMul, fpToUBV, fpUnsignedToFP, sat, unsat,
)

F = Float64()
SLOTS = 1 << 24


def u2f(bv):
    return fpUnsignedToFP(RNE(), bv, F)


def page_key(run, page):
    return fpAdd(RNE(), fpMul(RNE(), u2f(run), u2f(BitVecVal(SLOTS, 64))), u2f(page))


run = BitVec("run", 64)
page = BitVec("page", 64)
exact = Concat(Extract(39, 0, run), Extract(23, 0, page))
s = Solver()
s.add(ULT(run, BitVecVal(1 << 29, 64)), ULT(page, BitVecVal(SLOTS, 64)))
s.add(Not(fpToUBV(RTZ(), page_key(run, page), BitVecSort(64)) == exact))
if s.check() != unsat:
    print(f"FAIL PK1-EXACT: {s.model()}")
    sys.exit(1)
print("PROVED PK1-EXACT: below 2^29 run ids, pageKey is the exact integer runId * 2^24 + page")

t = Solver()
t.add(run == BitVecVal(1 << 29, 64))
t.add(fpEQ(page_key(run, BitVecVal(0, 64)), page_key(run, BitVecVal(1, 64))))
if t.check() != sat:
    print("FAIL PK1-BOUND: expected pages 0 and 1 of run 2^29 to collide")
    sys.exit(1)
print("REFUTED past the bound: pageKey(2^29, 0) == pageKey(2^29, 1) (see cex-page-key.ts)")
