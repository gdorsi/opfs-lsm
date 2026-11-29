"""
The table step of src/store/crc32.ts is eight steps of the bit-at-a-time
CRC-32 register, for every 32-bit register and every byte:

  C-STEP  bits8(c ^ b) == T[(c ^ b) & 0xff] ^ (c >>> 8),  where T[i] = bits8(i)

So by induction on the length, the table CRC is the definition for every
input, once T is the definition at all 256 indexes, which crc32.ts checks on
the real function (every one-byte input reads one index).

  python3 -I crc32.z3.py
"""
import sys

from z3 import BitVec, BitVecVal, Extract, If, LShR, Not, Solver, ZeroExt, unsat

POLY = BitVecVal(0xEDB88320, 32)


def bits8(c):
    for _ in range(8):
        c = If(Extract(0, 0, c) == 1, LShR(c, 1) ^ POLY, LShR(c, 1))
    return c


c = BitVec("c", 32)
b = BitVec("b", 8)
x = c ^ ZeroExt(24, b)
claim = bits8(x) == bits8(x & 0xFF) ^ LShR(c, 8)
s = Solver()
s.add(Not(claim))
if s.check() != unsat:
    print("FAIL C-STEP", s.model())
    sys.exit(1)
print("PROVED C-STEP")

broken = bits8(x) == bits8(x & 0xFF) ^ (c >> 8)
s = Solver()
s.add(Not(broken))
if s.check() == unsat:
    print("FAIL model too weak: an arithmetic shift passed")
    sys.exit(1)
print("caught broken variant: an arithmetic shift for >>> 8")
