# EN3. engine/sst.ts Writer.push gives each block after the first the
# separator sep = first[0 .. min(lcp(last, first) + 1, |first|)], where
# `last` is the previous block's last key and `first` this block's first
# key, and the first block its whole first key. src/store/sst-reader.ts
# findBlock picks the last block whose separator is <= the key, and
# BlockIndex says block i holds keys in [sep(i), sep(i + 1)). That needs,
# for every pair last < first:
#   last < sep <= first, sep a prefix of first, and no shorter prefix of
#   first is above last (sep is the shortest).
#
# Part 1, unbounded: keys are arrays of bytes with any length. Two keys
# compare at their longest common prefix k (the definition of
# lexicographic order): x < y iff k = |x| < |y|, or k < both and
# x[k] < y[k]. z3 proves the common prefix of (last, sep), (sep, first) and
# (shorter prefix, last), and the verdict at it, from lcp(last, first).
# Part 2, bounded: every pair of keys of length <= 6 over all 256 byte
# values, with the order as the recursive bytewise compare and the lcp as
# the engine's loop computes it, so part 1's encoding is not assumed.
from z3 import BoolVal, Array, IntSort, BitVecSort, Int, Ints, BitVec, BitVecVal, ForAll, Implies, And, Or, Not, If, ULT, Select, Solver, unsat

proved = 0


def prove(name, claim, *pre):
    global proved
    s = Solver()
    s.add(*pre, Not(claim))
    r = s.check()
    if r != unsat:
        print("COUNTEREXAMPLE" if str(r) == "sat" else "UNKNOWN", name, s.model() if str(r) == "sat" else s.reason_unknown())
        raise SystemExit(1)
    proved += 1


# Part 1.
A, B = Array("last", IntSort(), BitVecSort(8)), Array("first", IntSort(), BitVecSort(8))
la, lf, L = Ints("la lf L")
i = Int("i")
agree = lambda x, y, k: ForAll([i], Implies(And(0 <= i, i < k), Select(x, i) == Select(y, i)))


def decided(x, lx, y, ly, k):
    """k is the longest common prefix of (x, lx) and (y, ly)."""
    return And(0 <= k, k <= lx, k <= ly, agree(x, y, k), Or(k == lx, k == ly, Select(x, k) != Select(y, k)))


def less(x, lx, y, ly, k):
    """x < y, decided at their longest common prefix k."""
    return Or(And(k == lx, k < ly), And(k < lx, k < ly, ULT(Select(x, k), Select(y, k))))


pre = (la >= 0, lf >= 0, decided(A, la, B, lf, L), less(A, la, B, lf, L))
n = If(L + 1 < lf, L + 1, lf)
# sep is first's array cut to n; a prefix of first shares first's bytes.
prove("lcp(last, sep) = lcp(last, first)", decided(A, la, B, n, L), *pre)
prove("last < sep", less(A, la, B, n, L), *pre)
prove("sep is a prefix of first, so sep <= first", And(n >= 0, n <= lf), *pre)
prove("lcp(shorter, last) = |shorter|", Or(n == 0, decided(B, n - 1, A, la, n - 1)), *pre)
prove("the prefix one byte shorter is <= last", Or(n == 0, Not(less(A, la, B, n - 1, n - 1))), *pre)

# Part 2.
N = 6
x = [BitVec(f"x{k}", 8) for k in range(N)]
y = [BitVec(f"y{k}", 8) for k in range(N)]
lx, ly = BitVec("lx", 8), BitVec("ly", 8)


def lt(a, al, b, bl, k=0):
    if k == N:
        return BoolVal(False)
    end_a, end_b = al == k, bl == k
    return If(end_a, Not(end_b), If(end_b, BoolVal(False), If(a[k] == b[k], lt(a, al, b, bl, k + 1), ULT(a[k], b[k]))))


def common(a, al, b, bl):
    out = BitVecVal(N, 8)
    for k in reversed(range(N)):
        out = If(Or(al == k, bl == k, a[k] != b[k]), BitVecVal(k, 8), out)
    return out


def prefix(a, n):
    return [If(ULT(BitVecVal(k, 8), n), a[k], BitVecVal(0, 8)) for k in range(N)]


bounds = (ULT(lx, N + 1), ULT(ly, N + 1))
lc = common(x, lx, y, ly)
sn = If(ULT(lc + 1, ly), lc + 1, ly)
sep = prefix(y, sn)
pre2 = (*bounds, lt(x, lx, y, ly))
prove("bounded: last < sep", lt(x, lx, sep, sn), *pre2)
prove("bounded: sep <= first", Not(lt(y, ly, sep, sn)), *pre2)
prove("bounded: shortest", Or(sn == 0, Not(lt(x, lx, prefix(y, sn - 1), sn - 1))), *pre2)
print(f"PROVED en3: {proved} lemmas, every separator sits above the block before and at or below its block's first key")
