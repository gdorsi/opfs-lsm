"""
BU1-BU5: the figures `hostBudget` (src/host/budget.ts) derives from
compactionMemoryBytes, over every real budget b >= 8 MiB (the minimum it
clamps to), as z3 linear arithmetic with the floors as integer variables.

  F      = floor(min(4 MiB, b/16) * 7/8)                 flushRunBytes
  merge  = b - 1 MiB - 10 F
  S      = min(49, floor(merge / (2*64 KiB + 16 KiB)))   maxSources
  C      = min(256 KiB, max(64 KiB, 32 KiB * floor(((merge/S) - 16 KiB)/2 / 32 KiB)))   chunkBytes
  T      = min(128 KiB, C)                               tailBytes
  stop   = S - 1                                         l0StopRuns

BU1 Sources   18 <= S <= 49, so a step may take up to 48 L0 runs.
BU2 Window    C is a multiple of 32 KiB in [64 KiB, 256 KiB], and T <= C.
BU3 Stop      stop >= 4: the L0 stop is never below the 4 runs at which L0
              compacts, so a flush the stop holds always has a step coming.
BU4 Budget    1 MiB + 10 F + S (2 C + 16 KiB) <= b: the module, a flush and
              a merge's windows fit the budget the app gave (the formula of
              the function's own comment, never exceeded).
BU5 Monotone  a larger budget never lowers a figure. Refuted for S: z3 finds
              two budgets a few bytes apart where the larger one has one
              source fewer (F steps up by one, taking 10 bytes from merge).
              chunkBytes drops the same way at 49 sources. From 64 MiB up,
              where F is fixed, every figure is monotone (proved).
              cex-budget-monotone.ts runs the real hostBudget on such pairs.

The division by S is linear once S is fixed, so BU2 and BU4 are proved per
S in 18..49. Real arithmetic: JS doubles round only `* 7` for a budget with
more than 50 significant bits, which budget.ts samples.

  python3 -I budget.z3.py
"""
import sys

from z3 import And, If, Implies, Int, Not, Or, Real, Solver, ToReal, sat, unsat

KiB = 1024
MiB = 1024 * KiB
SRC = 2 * 64 * KiB + 16 * KiB


def figures(tag):
    b = Real(f"b{tag}")
    F = Int(f"F{tag}")
    Sraw = Int(f"Sraw{tag}")
    m = If(b / 16 < 4 * MiB, b / 16, 4 * MiB)
    merge = b - MiB - 10 * ToReal(F)
    S = If(Sraw < 49, Sraw, 49)
    defs = And(
        b >= 8 * MiB,
        ToReal(F) <= m * 7 / 8, m * 7 / 8 < ToReal(F) + 1,
        ToReal(Sraw) * SRC <= merge, merge < (ToReal(Sraw) + 1) * SRC,
    )
    return b, F, merge, S, defs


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


b, F, merge, S, defs = figures("")
prove("BU1", And(S >= 18, S <= 49), defs)
prove("BU3", S - 1 >= 4, defs)
print("PROVED BU1 Sources: 18 <= maxSources <= 49")
print("PROVED BU3 Stop: l0StopRuns >= 4")
for s in range(18, 50):
    C, wdefs = window("", merge, s)
    T = If(C < 128 * KiB, C, 128 * KiB)
    pin = And(defs, S == s, wdefs)
    prove(f"BU2 at S={s}", And(C >= 64 * KiB, C <= 256 * KiB, C % (32 * KiB) == 0, T <= C), pin)
    prove(f"BU4 at S={s}", MiB + 10 * F + s * (2 * C + 16 * KiB) <= b, pin)
print("PROVED BU2 Window: chunkBytes in {64..256} KiB by 32 KiB, tailBytes <= chunkBytes (every S)")
print("PROVED BU4 Budget: 1 MiB + 10 flushRunBytes + maxSources (2 chunkBytes + 16 KiB) <= budget (every S)")

b2, F2, merge2, S2, defs2 = figures("2")
prove("BU5 flushRunBytes", F <= F2, defs, defs2, b <= b2)
print("PROVED BU5 Monotone for flushRunBytes")
prove("BU5 maxSources past 64 MiB", S <= S2, defs, defs2, b <= b2, b >= 64 * MiB)
C49, w49 = window("", merge, 49)
C49b, w49b = window("2", merge2, 49)
prove("BU5 chunkBytes past 64 MiB", C49 <= C49b, defs, defs2, b <= b2, b >= 64 * MiB, w49, w49b)
print("PROVED BU5 Monotone for maxSources and chunkBytes from 64 MiB up (flushRunBytes is fixed there)")
s = Solver()
s.add(defs, defs2, b < b2, b2 - b < 64, S > S2)
if s.check() != sat:
    print("FAIL model: BU5 for maxSources was expected to be refuted")
    sys.exit(1)
m = s.model()
print(f"REFUTED BU5 Monotone for maxSources below 64 MiB: budget {m[b]} gives {m.eval(S)} sources, {m[b2]} gives {m.eval(S2)} (see cex-budget-monotone.ts)")
