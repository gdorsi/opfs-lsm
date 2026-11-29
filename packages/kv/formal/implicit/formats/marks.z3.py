"""
Range delete marks (src/store/marks.ts). Keys are integers: each claim is
universal over finitely many keys, and any finite set of byte strings under
compareBytes is order-isomorphic to a set of integers, so a counterexample
over byte strings is one over integers.

  P(m, run, bounds) = m.through >= run.marksThrough
                      and (m.start <= run.smallest or (has start and m.start <= start))
                      and (no end or run.largest < m.end or (has endExclusive and endExclusive <= m.end))
  coversRun = some mark has P   (marks.ts checks the real code is exactly this)

M-COVER   P(m) => every key k of the run inside the bounds is in m, and every
          seq q <= run.marksThrough is <= m.through: a scan may skip the run
M-RETIRE  for 3 marks and 2 runs: for every version (k, q) a listed run can
          hold (no mark with at <= its marksThrough covers it), q <= throughAt
          is the same over the kept marks as over all of them
M-PAST    a row past every mark's `at` is covered by no mark, kept or not

M-RETIRE is per mark: a retired mark covers no version any listed run can
hold, so the count of marks and runs only adds cases of the same argument.

  python3 -I marks.z3.py
"""
import sys

from z3 import And, Bool, If, Implies, Int, IntVal, Not, Or, Solver, unsat


def prove(name, claim, extra=()):
    s = Solver()
    s.add(*extra)
    s.add(Not(claim))
    r = s.check()
    if r != unsat:
        print(f"FAIL {name}: {r}")
        if r.r == 1:
            print(s.model())
        sys.exit(1)
    print(f"PROVED {name}")


def refutes(name, claim, extra=()):
    s = Solver()
    s.add(*extra)
    s.add(Not(claim))
    if s.check().r != 1:
        print(f"FAIL model too weak: {name} passed")
        sys.exit(1)
    print(f"caught broken variant: {name}")


class Mark:
    def __init__(self, n):
        self.start = Int(f"{n}.start")
        self.has_end = Bool(f"{n}.hasEnd")
        self.end = Int(f"{n}.end")
        self.through = Int(f"{n}.through")
        self.at = Int(f"{n}.at")

    def wf(self):
        return And(self.through >= 1, self.at > self.through, Implies(self.has_end, self.end > self.start))

    def holds(self, k):
        return And(k >= self.start, Or(Not(self.has_end), k < self.end))


class Run:
    def __init__(self, n):
        self.has_range = Bool(f"{n}.hasRange")
        self.smallest = Int(f"{n}.smallest")
        self.largest = Int(f"{n}.largest")
        self.marks_through = Int(f"{n}.marksThrough")

    def wf(self):
        return And(self.marks_through >= 0, Implies(self.has_range, self.smallest <= self.largest))


def P(m, run, has_start, start, has_bound_end, bound_end, loose_upper=False):
    upper = run.largest <= m.end if loose_upper else run.largest < m.end
    return And(
        m.through >= run.marks_through,
        Or(m.start <= run.smallest, And(has_start, m.start <= start)),
        Or(Not(m.has_end), upper, And(has_bound_end, bound_end <= m.end)),
    )


m = Mark("m")
run = Run("r")
has_start, has_bound_end = Bool("hasStart"), Bool("hasEnd")
start, bound_end = Int("start"), Int("endExclusive")
k, q = Int("k"), Int("q")
inside = And(
    run.smallest <= k, k <= run.largest,
    Implies(has_start, start <= k), Implies(has_bound_end, k < bound_end),
    q >= 1, q <= run.marks_through,
)
cover = Implies(And(P(m, run, has_start, start, has_bound_end, bound_end), inside), And(m.holds(k), q <= m.through))
prove("M-COVER", cover, [m.wf(), run.wf()])
refutes(
    "a mark that ends at the run's largest key covers it",
    Implies(And(P(m, run, has_start, start, has_bound_end, bound_end, loose_upper=True), inside), And(m.holds(k), q <= m.through)),
    [m.wf(), run.wf()],
)


def through_at(marks, key):
    best = IntVal(0)
    for mk in marks:
        best = If(And(mk.holds(key), mk.through > best), mk.through, best)
    return best


marks = [Mark(f"m{i}") for i in range(3)]
runs = [Run(f"r{i}") for i in range(2)]


def kept(mk, off_by_one=False):
    reaches = (lambda r: r.largest > mk.start) if off_by_one else (lambda r: r.largest >= mk.start)
    return Or(*[
        And(r.marks_through < mk.at, r.has_range, reaches(r), Or(Not(mk.has_end), r.smallest < mk.end))
        for r in runs
    ])


def through_at_kept(key, off_by_one=False):
    best = IntVal(0)
    for mk in marks:
        best = If(And(kept(mk, off_by_one), mk.holds(key), mk.through > best), mk.through, best)
    return best


def holdable(r, key, seq):
    return And(
        r.has_range, r.smallest <= key, key <= r.largest, seq >= 1,
        Not(Or(*[And(mk.at <= r.marks_through, mk.holds(key), seq <= mk.through) for mk in marks])),
    )


wf = [x.wf() for x in marks] + [r.wf() for r in runs]
retire = And(*[Implies(holdable(r, k, q), (q <= through_at_kept(k)) == (q <= through_at(marks, k))) for r in runs])
prove("M-RETIRE", retire, wf)
past = Implies(And(*[q > mk.at for mk in marks]), And(Not(q <= through_at(marks, k)), Not(q <= through_at_kept(k))))
prove("M-PAST", past, wf)


refutes(
    "retirement that drops a mark whose start is a run's largest key",
    And(*[Implies(holdable(r, k, q), (q <= through_at_kept(k, off_by_one=True)) == (q <= through_at(marks, k))) for r in runs]),
    wf,
)
