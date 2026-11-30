"""
BU1-BU5: the figures `hostBudget` (src/host/budget.ts) derives from
compactionMemoryBytes r, over every real budget r >= 8 MiB (the minimum it
clamps to), as z3 linear arithmetic with the floors as integer variables.

  b      = 128 floor(r / 128)
  F      = min(4 MiB, b/16) * 7/8                        flushRunBytes
  merge  = b - 1 MiB - 10 F
  S      = min(49, floor(merge / (2*64 KiB + 16 KiB)))   maxSources
  C      = min(256 KiB, max(64 KiB, 32 KiB * floor(((merge/S) - 16 KiB)/2 / 32 KiB)))   chunkBytes
  T      = min(128 KiB, C)                               tailBytes
  stop   = S - 1                                         l0StopRuns

BU1 Sources   18 <= S <= 49, so a step may take up to 48 L0 runs.
BU2 Window    C is a multiple of 32 KiB in [64 KiB, 256 KiB], and T <= C.
BU3 Stop      stop >= 4: the L0 stop is never below the 4 runs at which L0
              compacts, so a flush the stop holds always has a step coming.
BU4 Budget    1 MiB + 10 F + S (2 C + 16 KiB) <= r: the module, a flush and
              a merge's windows fit the budget the app gave (the formula of
              the function's own comment, never exceeded).
BU5 Monotone  a larger budget never lowers a figure. F and merge grow with
              b, so S does; C is 64 KiB at every S below 49, and grows with
              merge at 49. Without the rounding F stepped up by one per byte,
              taking 10 bytes from merge. budget-monotone.ts scans the real
              function.

The division by S is linear once S is fixed, so BU2, BU4 and C's part of BU5
are proved per S in 18..49. Real arithmetic: JS doubles round only `* 7` for
a budget with more than 50 significant bits, which budget.ts samples.

  python3 -I budget.z3.py
"""
import sys

from z3 import And, If, Implies, Int, Not, Or, Real, Solver, ToReal, sat, unsat

KiB = 1024
MiB = 1024 * KiB
SRC = 2 * 64 * KiB + 16 * KiB


def figures(tag):
    r = Real(f"r{tag}")
    k = Int(f"k{tag}")
    Sraw = Int(f"Sraw{tag}")
    b = 128 * ToReal(k)
    F = If(b / 16 < 4 * MiB, b / 16, 4 * MiB) * 7 / 8
    merge = b - MiB - 10 * F
    S = If(Sraw < 49, Sraw, 49)
    defs = And(
        r >= 8 * MiB,
        b <= r, r < b + 128,
        ToReal(Sraw) * SRC <= merge, merge < (ToReal(Sraw) + 1) * SRC,
    )
    return r, b, F, merge, S, defs


def window(tag, merge, s):
    """C for a fixed S = s: q = floor(((merge/s) - 16 KiB)/2 / 32 KiB), times 2s to clear the division."""
    q = Int(f"q{tag}")
    defs = And(2 * s * 32 * KiB * ToReal(q) <= merge - 16 * KiB * s, merge - 16 * KiB * s < 2 * s * 32 * KiB * (ToReal(q) + 1))
    C = If(32 * KiB * q > 256 * KiB, 256 * KiB, If(32 * KiB * q < 64 * KiB, 64 * KiB, 32 * KiB * q))
    return C, defs


def prove(name, claim, *assumptions):
    s = Solver()
    s.add(*assumptions)
    s.add(Not(claim))
    r = s.check()
    if r != unsat:
        print(f"FAIL {name}: {r}\n{s.model() if r == sat else ''}")
        sys.exit(1)


r, b, F, merge, S, defs = figures("")
prove("BU1", And(S >= 18, S <= 49), defs)
prove("BU3", S - 1 >= 4, defs)
print("PROVED BU1 Sources: 18 <= maxSources <= 49")
print("PROVED BU3 Stop: l0StopRuns >= 4")
for s in range(18, 50):
    C, wdefs = window("", merge, s)
    T = If(C < 128 * KiB, C, 128 * KiB)
    pin = And(defs, S == s, wdefs)
    prove(f"BU2 at S={s}", And(C >= 64 * KiB, C <= 256 * KiB, C % (32 * KiB) == 0, T <= C), pin)
    prove(f"BU4 at S={s}", MiB + 10 * F + s * (2 * C + 16 * KiB) <= r, pin)
    if s < 49:
        prove(f"BU5 chunkBytes at S={s}", C == 64 * KiB, pin)
print("PROVED BU2 Window: chunkBytes in {64..256} KiB by 32 KiB, tailBytes <= chunkBytes (every S)")
print("PROVED BU4 Budget: 1 MiB + 10 flushRunBytes + maxSources (2 chunkBytes + 16 KiB) <= budget (every S)")

r2, b2, F2, merge2, S2, defs2 = figures("2")
prove("BU5 rounding", b <= b2, defs, defs2, r <= r2)
prove("BU5 flushRunBytes", F <= F2, defs, defs2, b <= b2)
prove("BU5 maxSources", S <= S2, defs, defs2, b <= b2)
C49, w49 = window("", merge, 49)
C49b, w49b = window("2", merge2, 49)
prove("BU5 chunkBytes at S=49", C49 <= C49b, defs, defs2, b <= b2, w49, w49b)
print("PROVED BU5 Monotone: flushRunBytes, maxSources and l0StopRuns grow with the budget, and chunkBytes (64 KiB below 49 sources)")
