"""
IMP-TOUCHES: `touches(op, prefix)` (src/keys.ts) never misses a range
delete that reaches a key starting with `prefix`. The store unbinds its
catalog on a range delete that touches CATALOG_KEY, and changes() sends a
gap for one that touches the collection's rows or the catalog: a false
"no" would let a handle keep reading a catalog or a document a range delete
removed. A false "yes" costs one catalog read or one gap.

With touches = (no end or end > prefix) and (start <= prefix or start
starts with prefix), the formula of the code (touches.ts checks the real
function against it), and "inside(x)" = x starts with prefix and lies in
[start, end):

  SOUND    inside(k) ==> touches
  EXACT    touches ==> inside(prefix) or inside(start), or start starts with
           prefix and end <= start (an empty range: the one false "yes")
  WITNESS  inside(k) ==> inside(prefix) or inside(start)

z3's string theory gives up on these (unknown after 60 s), so keys are byte
arrays of symbolic length 0..N with every byte value, and lexicographic
order is unrolled: a proof for every key of up to N = 12 bytes, not for
every length.

Run: python3 -I formal/implicit/touches.py [N]
"""
import sys
from z3 import BitVec, Int, Bool, And, Or, Not, If, BoolVal, ULT, Solver, unsat

N = int(sys.argv[1]) if len(sys.argv) > 1 else 12


class Key:
    def __init__(self, name):
        self.b = [BitVec(f"{name}{i}", 8) for i in range(N)]
        self.n = Int(f"{name}_len")
        self.dom = And(self.n >= 0, self.n <= N)


def lt(a, b):
    """a < b, bytewise, shorter first on a common prefix."""
    out = BoolVal(False)
    for i in reversed(range(N + 1)):
        if i == N:
            step = And(a.n == N, b.n > N)  # never: no key passes N
        else:
            step = If(a.n == i, b.n > i, If(b.n == i, False, If(ULT(a.b[i], b.b[i]), True, If(a.b[i] == b.b[i], out, False))))
        out = step
    return out


def eq(a, b):
    return And(a.n == b.n, *[Or(i >= a.n, a.b[i] == b.b[i]) for i in range(N)])


def le(a, b):
    return Or(lt(a, b), eq(a, b))


def prefix_of(p, s):
    return And(p.n <= s.n, *[Or(i >= p.n, p.b[i] == s.b[i]) for i in range(N)])


start, end, prefix, k = Key("s"), Key("e"), Key("p"), Key("k")
has_end = Bool("has_end")
dom = And(start.dom, end.dom, prefix.dom, k.dom)

touches = And(Or(Not(has_end), lt(prefix, end)), Or(le(start, prefix), prefix_of(prefix, start)))


def inside(x):
    return And(prefix_of(prefix, x), le(start, x), Or(Not(has_end), lt(x, end)))


claims = {
    "SOUND": And(inside(k), Not(touches)),
    "EXACT": And(touches, Not(inside(prefix)), Not(inside(start)), Not(And(prefix_of(prefix, start), has_end, le(end, start)))),
    "WITNESS": And(inside(k), Not(inside(prefix)), Not(inside(start))),
}
ok = True
for name, negated in claims.items():
    s = Solver()
    s.add(dom, negated)
    r = s.check()
    print(f"PROVED {name} for keys of up to {N} bytes" if r == unsat else f"COUNTEREXAMPLE {name}: {s.model()}")
    ok &= r == unsat
raise SystemExit(0 if ok else 1)
