# EN4. A block stores a u16 offset for every 4th record after the first
# (engine/sst.ts cut, src/store/sst.ts sampleAt), so a block that has an
# offset table must be shorter than 64 KiB. engine/sst.ts relies on
# "a block holds at most BLOCK_TARGET encoded bytes, or one entry", and on
# its cut rule's size being an upper bound on the encoded block. Claims:
#   1. engine offsetTableBytes(count) = 2 * ((count > 0 ? count - 1 : 0) / 4)
#      equals src/store/sst.ts offsetTableBytes(count) for every u32 count,
#      and is 0 for a block of one record;
#   2. cut pushes exactly offsetTableBytes(n) / 2 offsets for n records, and
#      offset j is pushed at record 4 (j + 1), where sampleAt(j + 1) looks;
#   3. a record's stored `shared` (lcp with the block's first key) is never
#      below the block's prefix p = the last record's lcp with the first key,
#      for keys in order, so `shared - p` in cut never wraps;
#   4. per record, the encoded bytes are at most the bytes push counted:
#      varintLen(keyLen - p) + keyLen - p <= varintLen(keyLen) + keyLen - p,
#      so the encoded block is at most the size push checked against
#      BLOCK_TARGET (32 KiB), well inside a u16 offset.
from z3 import BitVec, BitVecVal, Array, IntSort, BitVecSort, Int, Ints, ForAll, Implies, And, Or, Not, If, ULT, ULE, UGE, UDiv, URem, LShR, Select, Solver, unsat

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


c = BitVec("count", 32)
engine_table = 2 * UDiv(If(UGE(c, 1), c - 1, BitVecVal(0, 32)), 4)
ts_table = If(UGE(c, 2), 2 * UDiv(c - 1, 4), BitVecVal(0, 32))
prove("1. engine and reader size the offset table alike", engine_table == ts_table)
prove("1. one record, no table", engine_table == 0, ULE(c, 1))

# 2. Loop invariant over records i = 1 .. n - 1: pushed(i) = (i - 1) / 4 offsets
# before record i; record i pushes one when i % 4 == 0.
i = BitVec("i", 32)
pushed = lambda k: UDiv(k - 1, 4)
prove("2. step", pushed(i + 1) == pushed(i) + If(URem(i, 4) == 0, BitVecVal(1, 32), BitVecVal(0, 32)), UGE(i, 1), ULT(i, 0xFFFFFFFF))
prove("2. n records push the table's offsets", 2 * pushed(c) == engine_table, UGE(c, 1))
j = BitVec("j", 32)
prove("2. the offset pushed at record 4(j+1) is the (j+1)th, where sampleAt(j+1) reads", pushed(4 * (j + 1)) == j, ULT(j, 0x3FFFFFFF))

# 3. lcp(first, k) for first <= k <= last is at least lcp(first, last):
# keys as byte arrays, compared at their longest common prefix.
F, K, Z = (Array(n, IntSort(), BitVecSort(8)) for n in ("first", "k", "last"))
lf, lk, lz, a, b, d = Ints("lf lk lz a b d")
x = Int("x")
agree = lambda u, v, n: ForAll([x], Implies(And(0 <= x, x < n), Select(u, x) == Select(v, x)))
lcp = lambda u, lu, v, lv, n: And(0 <= n, n <= lu, n <= lv, agree(u, v, n), Or(n == lu, n == lv, Select(u, n) != Select(v, n)))
le = lambda u, lu, v, lv, n: Or(n == lu, And(n < lu, n < lv, ULT(Select(u, n), Select(v, n))))
prove(
    "3. a record's shared is at least the block prefix",
    a >= d,
    lf >= 0, lk >= 0, lz >= 0,
    lcp(F, lf, K, lk, a), lcp(K, lk, Z, lz, b), lcp(F, lf, Z, lz, d),
    le(F, lf, K, lk, a), le(K, lk, Z, lz, b),
)


def varint_len(v):
    n, cur = BitVecVal(1, 32), v
    for _ in range(5):
        n = If(UGE(cur, 0x80), n + 1, n)
        cur = If(UGE(cur, 0x80), LShR(cur, 7), cur)
    return n


kl, p = BitVec("keyLen", 32), BitVec("p", 32)
prove("4. a record's encoded key bytes are at most what push counted", ULE(varint_len(kl - p) + (kl - p), varint_len(kl) + (kl - p)), ULE(p, kl))
print(f"PROVED en4: {proved} lemmas, offset tables agree and a block with one is under BLOCK_TARGET")
