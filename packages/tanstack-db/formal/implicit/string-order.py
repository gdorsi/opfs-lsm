"""
S1 and S2, unbounded, over every pair of Unicode code points.

S1. docstore's `compareStrings` (where.ts) orders well-formed strings as
    UTF-8 bytes do, which is docstore's index order. It compares UTF-16 units
    and, when both units at the first difference are from U+D800 up, shifts
    surrogates above U+E000..U+FFFF. `compareValues` orders string values with
    it, which read.ts `compareRows` sorts by and breaks ties by id with, so a
    merge of several index ranges sorts as the index does.

S2. When every unit of one string is below U+D800 (plan.ts `comparesAsUtf16`),
    `compareStrings` against any string, well-formed or not, equals plain
    UTF-16 unit order, which is TanStack's lexical order (JS `<`). With S1, the
    index and TanStack order such a string alike against every stored string,
    which is what lets `isBound` keep it as a range bound and `inOrder` trust
    a window of such strings.

Both string orders are lexicographic over code points once two facts hold for
every pair of distinct code points p, q: their encodings differ at an index
both encodings have (neither is a prefix of the other), and the comparison at
that index has the sign of p - q. Equal code points encode alike, so the first
differing code point decides both orders, and when one code point sequence is
a prefix of the other, so is its encoding, and length decides both. z3 proves
the two per-code-point facts for the UTF-16 rule of `compareStrings` (S1a, S1b)
and for UTF-8 bytes (S1c, S1d), and S2 at the first differing unit. The
differential test string-order.ts runs the real `compareStrings` against UTF-8
byte order and UTF-16 order, and checks the source still holds the rule this
file models.

Run: python3 -I packages/tanstack-db/formal/implicit/string-order.py
"""
import sys
from z3 import BitVec, BitVecVal, If, And, Or, Not, ULT, ULE, UGE, UGT, LShR, Solver, unsat, Extract, ZeroExt

W = 32
def bv(n):
    return BitVecVal(n, W)

def valid(p):
    return And(ULE(p, bv(0x10FFFF)), Or(ULT(p, bv(0xD800)), UGT(p, bv(0xDFFF))))

def utf16(p):
    astral = UGE(p, bv(0x10000))
    v = p - bv(0x10000)
    u0 = If(astral, bv(0xD800) + LShR(v, 10), p)
    u1 = If(astral, bv(0xDC00) + (v & bv(0x3FF)), bv(0))
    n = If(astral, bv(2), bv(1))
    return u0, u1, n

def shifted(x):
    # where.ts: x += x >= 0xe000 ? -0x800 : 0x2000
    return If(UGE(x, bv(0xE000)), x - bv(0x800), x + bv(0x2000))

def unit_sign(x, y):
    """Sign of compareStrings at a differing unit: -1, 0 or 1."""
    both = And(UGE(x, bv(0xD800)), UGE(y, bv(0xD800)))
    a = If(both, shifted(x), x)
    b = If(both, shifted(y), y)
    return If(ULT(a, b), -1, If(a == b, 0, 1))

def sign_of(p, q):
    return If(ULT(p, q), -1, If(p == q, 0, 1))

def compare_strings(p, q):
    """compareStrings on the UTF-16 encodings of p and q alone, and whether it was decided by a unit."""
    x0, x1, nx = utf16(p)
    y0, y1, ny = utf16(q)
    both2 = And(nx == bv(2), ny == bv(2))
    by_unit = Or(x0 != y0, And(both2, x1 != y1))
    s = If(x0 != y0, unit_sign(x0, y0),
          If(And(both2, x1 != y1), unit_sign(x1, y1),
             If(ULT(nx, ny), -1, If(nx == ny, 0, 1))))
    return s, by_unit

def utf8(p):
    """UTF-8 bytes of p as four 32-bit slots and the length."""
    n = If(ULT(p, bv(0x80)), bv(1), If(ULT(p, bv(0x800)), bv(2), If(ULT(p, bv(0x10000)), bv(3), bv(4))))
    b1 = [p, bv(0), bv(0), bv(0)]
    b2 = [bv(0xC0) | LShR(p, 6), bv(0x80) | (p & bv(0x3F)), bv(0), bv(0)]
    b3 = [bv(0xE0) | LShR(p, 12), bv(0x80) | (LShR(p, 6) & bv(0x3F)), bv(0x80) | (p & bv(0x3F)), bv(0)]
    b4 = [bv(0xF0) | LShR(p, 18), bv(0x80) | (LShR(p, 12) & bv(0x3F)), bv(0x80) | (LShR(p, 6) & bv(0x3F)), bv(0x80) | (p & bv(0x3F))]
    bytes_ = [If(n == bv(1), b1[i], If(n == bv(2), b2[i], If(n == bv(3), b3[i], b4[i]))) for i in range(4)]
    return bytes_, n

def utf8_compare(p, q):
    """Byte order of the UTF-8 encodings of p and q, and whether a byte both have decided it."""
    bp, n = utf8(p)
    bq, m = utf8(q)
    s = If(ULT(n, m), -1, If(n == m, 0, 1))
    decided = BitVecVal(0, 1) == BitVecVal(1, 1)
    for i in reversed(range(4)):
        present = And(ULT(bv(i), n), ULT(bv(i), m))
        differ = And(present, bp[i] != bq[i])
        earlier_equal = And([bp[j] == bq[j] for j in range(i)]) if i > 0 else True
        hit = And(differ, earlier_equal)
        s = If(hit, If(ULT(bp[i], bq[i]), -1, 1), s)
        decided = Or(decided, hit)
    return s, decided

def prove(name, claim, *assumptions):
    s = Solver()
    s.add(*assumptions)
    s.add(Not(claim))
    r = s.check()
    if r == unsat:
        print(f"PROVED {name}")
        return True
    print(f"FAILED {name}: {r}")
    if r.r == 1:
        print(s.model())
    return False

p, q = BitVec("p", W), BitVec("q", W)
ok = True
s16, by_unit = compare_strings(p, q)
ok &= prove("S1a: two code points' UTF-16 encodings differ at a unit both have", by_unit, valid(p), valid(q), p != q)
ok &= prove("S1b: compareStrings at that unit has the sign of p - q", s16 == sign_of(p, q), valid(p), valid(q), p != q)
s8, decided = utf8_compare(p, q)
ok &= prove("S1c: two code points' UTF-8 encodings differ at a byte both have", decided, valid(p), valid(q), p != q)
ok &= prove("S1d: UTF-8 byte order at that byte has the sign of p - q", s8 == sign_of(p, q), valid(p), valid(q), p != q)

# S2: at the first differing unit, the safe string's unit x is below U+D800 and the other unit y is any 16-bit unit.
x, y = BitVec("x", W), BitVec("y", W)
ok &= prove(
    "S2: a unit below U+D800 compares by compareStrings as by UTF-16 order, against any unit",
    unit_sign(x, y) == sign_of(x, y),
    ULT(x, bv(0xD800)), ULE(y, bv(0xFFFF)), x != y,
)
ok &= prove(
    "S2 (other side): any unit against a unit below U+D800",
    unit_sign(y, x) == sign_of(y, x),
    ULT(x, bv(0xD800)), ULE(y, bv(0xFFFF)), x != y,
)

# Sanity: the rule is needed. Plain unit order disagrees with code point order for some pair.
s = Solver()
s.add(valid(p), valid(q), p != q)
x0, _, _ = utf16(p)
y0, _, _ = utf16(q)
s.add(x0 != y0, sign_of(x0, y0) != sign_of(p, q))
if s.check().r != 1:
    print("FAILED sanity: plain UTF-16 order should disagree with code point order somewhere")
    ok = False
else:
    m = s.model()
    print(f"sanity: plain UTF-16 order disagrees with code point order, e.g. U+{m[p].as_long():04X} vs U+{m[q].as_long():04X}")

sys.exit(0 if ok else 1)
