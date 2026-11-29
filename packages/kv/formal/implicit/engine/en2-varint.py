# EN2. The engine writes every length in a block and in a run's index with
# engine/sst.ts writeVarint, and sizes blocks with varintLen. Four decoders
# read those bytes: the engine's BlockWalk.varint (merge, scan), and in
# src/store/sst.ts RecordWalker.len, RecordWalker.next's one- and two-byte
# fast paths, and decodeIndex's varint. Claim, for every u32 v:
#   - writeVarint emits varintLen(v) bytes, 1..5, continuation bit on every
#     byte but the last;
#   - every decoder returns v from them and stops right after the last byte;
#   - varintLen is monotone, which en3's block bound relies on.
from z3 import BitVec, BitVecVal, Extract, ZeroExt, If, ULT, ULE, UGE, LShR, And, Or, Not, Solver, unsat

v = BitVec("v", 32)


def write(v):
    """writeVarint: while v >= 0x80 { push(v | 0x80); v >>= 7 } push(v). Returns (bytes, count) with 5 slots."""
    out, n, live = [], BitVecVal(0, 32), BitVecVal(1, 1)
    cur = v
    for k in range(5):
        more = UGE(cur, 0x80)
        b = If(more, (Extract(7, 0, cur) | 0x80), Extract(7, 0, cur))
        out.append(If(live == 1, b, BitVecVal(0, 8)))
        n = If(live == 1, n + 1, n)
        live = If(And(live == 1, more), BitVecVal(1, 1), BitVecVal(0, 1))
        cur = LShR(cur, 7)
    return out, n, live


def varint_len(v):
    n, cur = BitVecVal(1, 32), v
    for _ in range(5):
        n = If(UGE(cur, 0x80), n + 1, n)
        cur = If(UGE(cur, 0x80), LShR(cur, 7), cur)
    return n


def decode_wasm(bs):
    """BlockWalk.varint: u32 accumulator, stop at a byte < 0x80, at most 5 bytes."""
    val, used, done = BitVecVal(0, 32), BitVecVal(0, 32), BitVecVal(0, 1)
    for k, b in enumerate(bs):
        take = done == 0
        val = If(take, val | (ZeroExt(24, b & 0x7F) << (7 * k)), val)
        used = If(take, used + 1, used)
        done = If(And(take, ULT(b, 0x80)), BitVecVal(1, 1), done)
    return val, used, done


def decode_ts(bs):
    """RecordWalker.len / decodeIndex: v += (b & 0x7f) * 2**shift, exact below 2**35, so 64 bits."""
    val, used, done = BitVecVal(0, 64), BitVecVal(0, 32), BitVecVal(0, 1)
    for k, b in enumerate(bs):
        take = done == 0
        val = If(take, val + (ZeroExt(56, b & 0x7F) << (7 * k)), val)
        used = If(take, used + 1, used)
        done = If(And(take, ULT(b, 0x80)), BitVecVal(1, 1), done)
    return val, used, done


def fast_ts(bs):
    """RecordWalker.next: n < 0x80 is one byte; else b1 < 0x80 gives (n & 0x7f) | b1 << 7."""
    b0, b1 = ZeroExt(24, bs[0]), ZeroExt(24, bs[1])
    return If(ULT(b0, 0x80), b0, (b0 & 0x7F) | (b1 << 7)), ULT(bs[0], 0x80) | ULT(bs[1], 0x80)


bs, n, overflow = write(v)
proved = 0


def prove(name, claim, *pre):
    global proved
    s = Solver()
    s.add(*pre, Not(claim))
    if s.check() != unsat:
        print("COUNTEREXAMPLE", name, s.model())
        raise SystemExit(1)
    proved += 1


prove("fits in 5 bytes", overflow == 0)
prove("count is varintLen", n == varint_len(v))
prove("count in 1..5", And(UGE(n, 1), ULE(n, 5)))
for k in range(5):
    prove(f"byte {k} continuation bit", If(ULT(BitVecVal(k, 32), n - 1), UGE(bs[k], 0x80), BitVecVal(1, 1) == 1))
    prove(f"byte {k} last", If(BitVecVal(k, 32) == n - 1, ULT(bs[k], 0x80), BitVecVal(1, 1) == 1))
wv, wused, wdone = decode_wasm(bs)
prove("wasm decode", And(wdone == 1, wv == v, wused == n))
tv, tused, tdone = decode_ts(bs)
prove("ts decode", And(tdone == 1, tv == ZeroExt(32, v), tused == n))
fv, fapplies = fast_ts(bs)
prove("ts fast path", fv == v, fapplies, ULE(n, 2))
w = BitVec("w", 32)
prove("varintLen monotone", ULE(varint_len(v), varint_len(w)), ULE(v, w))
print(f"PROVED en2: {proved} lemmas, writeVarint round-trips through all four decoders for every u32")
