"""
IMP-PAST: the bound a cursor resumes from (`past` in src/keys.ts). For a key x
of any length and every key k a store can hold (at most M bytes, kv's limit):

  k < past(x)  <=>  k <= x

and past(x) is itself at most M bytes, which kv requires of a bound. Below M,
past(x) = x ++ 00. At M or above it cuts x to M bytes, drops trailing FF and
adds one to the last byte, which needs a byte that is not FF in the first M
(every docstore key starts with 64). With it a page resumes right after its
cursor in every run of a list in `eq`, even where the cursor's tail under a
longer listed value passes M (scanPlan), and `gt`/`lte` on a value whose key
is exactly M bytes end where its entries end (indexBounds).

M is a parameter of the algorithm. z3 proves the claim for every M from 1 to
MAX_M and every byte value, with x up to M + 2 bytes; cursor.ts runs the real
function at M = 8192 against this algorithm.

Run: python3 -I formal/implicit/past.py [MAX_M]
"""
import sys
from z3 import BitVec, BitVecVal, Int, And, Or, Not, If, BoolVal, ULT, Solver, unsat, Implies

MAX_M = int(sys.argv[1]) if len(sys.argv) > 1 else 8


def run(M):
    C = M + 2

    class Key:
        def __init__(self, name):
            self.b = [BitVec(f"{name}{i}", 8) for i in range(C)]
            self.n = Int(f"{name}_len")

    def lt(a, b):
        out = BoolVal(False)
        for i in reversed(range(C)):
            out = If(a.n == i, b.n > i, If(b.n == i, False, If(ULT(a.b[i], b.b[i]), True, If(a.b[i] == b.b[i], out, False))))
        return out

    def eq(a, b):
        return And(a.n == b.n, *[Or(i >= a.n, a.b[i] == b.b[i]) for i in range(C)])

    x, k, p = Key("x"), Key("k"), Key("p")
    e = Int("e")
    FF = BitVecVal(0xFF, 8)
    # past(x) as the algorithm defines it, written as constraints on p.
    short = x.n < M
    past_short = And(p.n == x.n + 1, *[Implies(i < x.n, p.b[i] == x.b[i]) for i in range(C)], *[Implies(i == x.n, p.b[i] == 0) for i in range(C)])
    cut = And(
        e >= 1, e <= M,
        *[Implies(i == e - 1, x.b[i] != FF) for i in range(M)],
        *[Implies(And(i >= e, i < M), x.b[i] == FF) for i in range(M)],
        p.n == e,
        *[Implies(i < e - 1, p.b[i] == x.b[i]) for i in range(C)],
        *[Implies(i == e - 1, p.b[i] == x.b[i] + 1) for i in range(C)],
    )
    not_all_ff = Or(*[x.b[i] != FF for i in range(M)])
    dom = And(x.n >= 0, x.n <= C, k.n >= 0, k.n <= M, Or(short, not_all_ff))
    past = If(short, past_short, cut)
    for name, negated in {
        f"k < past(x) <=> k <= x (M={M})": And(dom, past, (lt(k, p)) != Or(lt(k, x), eq(k, x))),
        f"past(x) fits in M bytes (M={M})": And(dom, past, p.n > M),
    }.items():
        s = Solver()
        s.add(negated)
        r = s.check()
        if r != unsat:
            print(f"COUNTEREXAMPLE {name}: {s.model()}")
            return False
    # Not vacuous: both branches of the definition have models.
    for branch in (short, Not(short)):
        s = Solver()
        s.add(dom, past, branch)
        if s.check() == unsat:
            print(f"VACUOUS branch {branch} (M={M})")
            return False
    return True


ok = all(run(M) for M in range(1, MAX_M + 1))
print(f"PROVED for every M up to {MAX_M}, every byte value" if ok else "FAILED")
raise SystemExit(0 if ok else 1)
