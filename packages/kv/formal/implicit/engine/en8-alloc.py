# EN8. engine/alloc.ts does its size and address arithmetic in u32 with no
# overflow checks past `size > MAX_PAYLOAD`. Claims, for every u32 input:
#   1. blockSize(payload) = max((payload + 4 + 7) & ~7, 16) for
#      payload <= MAX_PAYLOAD does not wrap, holds the header and the
#      payload, is a multiple of 8 and at least 16;
#   2. grow's page count (bytes + 0xffff) >>> 16 does not wrap and covers
#      `bytes`, for any bytes an allocation can lack (<= blockSize(MAX));
#   3. top = (memory.size() << 16) - 4 is the true end of memory minus 4
#      for every page count up to 65 536, even at 65 536 where the shift
#      wraps to 0 (top = 2^32 - 4): every block end compared with it is
#      below 2^32;
#   4. the heap start ((heap_base + 11) & ~7) - 4 and top are 4 past a
#      multiple of 8 and top - start is a multiple of 8, so payloads are
#      8-byte aligned;
#   5. a split (have >= need, have - need >= 16) leaves both parts
#      multiples of 8 and the remainder at least MIN_BLOCK.
from z3 import BitVec, BitVecVal, ZeroExt, Extract, If, ULT, ULE, UGE, LShR, URem, And, Not, Solver, unsat

proved = 0
MAX_PAYLOAD = 0x7FFF0000


def prove(name, claim, *pre):
    global proved
    s = Solver()
    s.add(*pre, Not(claim))
    if s.check() != unsat:
        print("COUNTEREXAMPLE", name, s.model())
        raise SystemExit(1)
    proved += 1


p = BitVec("payload", 32)
raw = (p + 4 + 7) & ~BitVecVal(7, 32)
bs = If(UGE(raw, 16), raw, BitVecVal(16, 32))
wide = ZeroExt(32, p)
prove("1. no wrap", ZeroExt(32, raw) == (wide + 11) & ~BitVecVal(7, 64), ULE(p, MAX_PAYLOAD))
prove("1. holds header and payload", UGE(ZeroExt(32, bs), wide + 4), ULE(p, MAX_PAYLOAD))
prove("1. multiple of 8, at least 16", And(URem(bs, 8) == 0, UGE(bs, 16)), ULE(p, MAX_PAYLOAD))

b = BitVec("bytes", 32)
pages = LShR(b + 0xFFFF, 16)
prove("2. page count covers bytes", And(UGE(ZeroExt(32, pages) << 16, ZeroExt(32, b)), ULE(pages, 0x8000)), ULE(b, MAX_PAYLOAD + 8))

n = BitVec("pages", 32)
top = (n << 16) - 4
prove("3. top is the end of memory minus 4, mod nothing", ZeroExt(32, top) == (ZeroExt(32, n) << 16) - 4, UGE(n, 1), ULE(n, 65536))

hb = BitVec("heap_base", 32)
start = ((hb + 4 + 7) & ~BitVecVal(7, 32)) - 4
prove("4. heap start is 4 past a multiple of 8, at or after heap_base", And(URem(start, 8) == 4, UGE(start, hb)), ULT(hb, 0xFFFF0000), UGE(hb, 4))
prove("4. top is 4 past a multiple of 8", URem(top, 8) == 4, UGE(n, 1), ULE(n, 65536))

have, need = BitVec("have", 32), BitVec("need", 32)
prove("5. split parts", And(URem(have - need, 8) == 0, UGE(have - need, 16)), URem(have, 8) == 0, URem(need, 8) == 0, UGE(have, need), UGE(have - need, 16))
print(f"PROVED en8: {proved} lemmas, the allocator's u32 arithmetic neither wraps nor misaligns")
