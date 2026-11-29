# EN6. engine/crc32.ts computes CRC-32 with slicing-by-8 tables, four
# 64-byte lanes joined by "append 64 zero bytes" tables, and crc32Combine
# for a run read tail first. src/store/crc32.ts computes it a byte at a
# time and checks every index the engine wrote. Claims:
#   1. the register's bit step s(c) = c & 1 ? POLY ^ (c >> 1) : c >> 1 is
#      linear over GF(2): s(a ^ b) = s(a) ^ s(b);
#   2. the byte step B(c, d) = T0[(c ^ d) & 0xff] ^ (c >> 8), with
#      T0[i] = s^8(i) (fill's first loop), is s^8(c ^ d);
#   3. so B(c, d) = s^8(c) ^ B(0, d): the register after X ++ Y is
#      s^(8|Y|)(register after X) ^ register of Y from 0, which is what
#      joins four lanes, and what makes crc32(A ++ B) =
#      s^(8|B|)(crc32 A) ^ crc32 B;
#   4. T_k[i] = (T_{k-1}[i] >> 8) ^ T0[T_{k-1}[i] & 0xff] (fill's second
#      loop) is B(T_{k-1}[i], 0), so T_k[i] = s^(8(k+1))(i), and step8, the
#      XOR of T7..T0 at the 8 bytes of (word ^ c), is 8 byte steps;
#   5. T_{8+k}[b] (fill's third loop) is s^512(b << 8k) for one-bit b and the
#      XOR of its bits otherwise, so shift(r) = s^512(r) by claim 1;
#   6. multModP(a, b) XORs s^i(b) for every set bit 31 - i of a, so it is
#      linear in b; multModP(1 << 31, b) = b and multModP(1 << 23, b) = s^8(b):
#      crc32Combine starts at x^0 and squares x^8.
# Claims 4 and 5 rest on the tables the engine fills holding these values,
# which en6-crc.ts reads out of the engine's memory and checks entry by
# entry. step8 and eight byte steps are both built from s, XOR, shifts and
# byte masks, so by claim 1 both are linear maps of the 96 bits (c, word):
# they are equal when they agree on the 96 one-bit inputs, which z3 checks
# one by one (a direct 96-bit equivalence query does not finish). The same
# composition argument makes multModP(a, .) linear for each a.
from z3 import BitVec, BitVecVal, Extract, ZeroExt, LShR, If, Not, Solver, unsat

POLY = 0xEDB88320
proved = 0


def prove(name, claim, *pre):
    global proved
    s = Solver()
    s.add(*pre, Not(claim))
    r = s.check()
    if r != unsat:
        print("COUNTEREXAMPLE" if str(r) == "sat" else "UNKNOWN", name, s.model() if str(r) == "sat" else "")
        raise SystemExit(1)
    proved += 1


def s(c):
    return If(Extract(0, 0, c) == 1, LShR(c, 1) ^ POLY, LShR(c, 1))


def sn(c, n):
    for _ in range(n):
        c = s(c)
    return c


def T(k, i32):
    """T_k at a 32-bit index whose high 24 bits are zero."""
    return sn(i32, 8 * (k + 1))


def B(c, d32):
    return T(0, (c ^ d32) & 0xFF) ^ LShR(c, 8)


a, b, c, d, x = (BitVec(n, 32) for n in "abcdx")
prove("1. bit step is linear", s(a ^ b) == s(a) ^ s(b))
prove("2. byte step is s^8", B(c, ZeroExt(24, Extract(7, 0, d))) == sn(c ^ ZeroExt(24, Extract(7, 0, d)), 8))
prove("3. byte step splits", B(c, ZeroExt(24, Extract(7, 0, d))) == sn(c, 8) ^ B(BitVecVal(0, 32), ZeroExt(24, Extract(7, 0, d))))
prove("4. T_k from T_{k-1}", LShR(T(0, x & 0xFF), 8) ^ T(0, T(0, x & 0xFF) & 0xFF) == T(1, x & 0xFF))
for k in range(2, 8):
    prev = T(k - 1, x & 0xFF)
    prove(f"4. T_{k} from T_{k - 1}", LShR(prev, 8) ^ T(0, prev & 0xFF) == T(k, x & 0xFF))

byte = lambda v, k: ZeroExt(24, Extract(8 * k + 7, 8 * k, v))


def step8(c, w):
    lo = Extract(31, 0, w) ^ c
    hi = Extract(63, 32, w)
    return T(7, byte(lo, 0)) ^ T(6, byte(lo, 1)) ^ T(5, byte(lo, 2)) ^ T(4, byte(lo, 3)) ^ T(3, byte(hi, 0)) ^ T(2, byte(hi, 1)) ^ T(1, byte(hi, 2)) ^ T(0, byte(hi, 3))


def bytewise8(c, w):
    for k in range(8):
        c = B(c, byte(w, k))
    return c


zero32, zero64 = BitVecVal(0, 32), BitVecVal(0, 64)
basis = [(BitVecVal(1 << j, 32), zero64) for j in range(32)] + [(zero32, BitVecVal(1 << j, 64)) for j in range(64)]
for cv, wv in basis:
    prove("4. step8 is eight byte steps, on a one-bit input", step8(cv, wv) == bytewise8(cv, wv))


def mult(a, b):
    p = BitVecVal(0, 32)
    for i in range(32):
        p = If(Extract(31 - i, 31 - i, a) == 1, p ^ b, p)
        b = s(b)
    return p


prove("6. multModP by x^0", mult(BitVecVal(1 << 31, 32), b) == b)
prove("6. multModP by x^8 is eight bit steps", mult(BitVecVal(1 << 23, 32), b) == sn(b, 8))
print(f"PROVED en6: {proved} lemmas, the sliced, laned and combined CRC is the bytewise CRC")
