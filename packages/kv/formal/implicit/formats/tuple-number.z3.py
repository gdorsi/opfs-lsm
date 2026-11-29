"""
The number field of `encodeTuple` / `decodeTuple` (src/tuple.ts), over every
64-bit pattern, as z3 bit-vectors and IEEE floats.

  enc(x)  = 04 ++ 8 bytes big-endian of: n = (x is +-0 ? +0 : x);
            sign(n) ? ~n : n ^ 0x8000000000000000
  dec(b)  = first byte < 0x80 ? ~b : b ^ 0x8000000000000000,
            accepted only when finite and not -0

T-NUM-ORDER  for finite x, y: x < y  <=>  enc(x) <u enc(y), and x == y <=> enc(x) == enc(y)
T-NUM-INV    for finite x: dec accepts enc(x) and gives x, with -0 as +0
T-NUM-CANON  for every 8 bytes b: dec accepts b  =>  enc(dec(b)) == b

Eight bytes compared bytewise are their big-endian u64 compared unsigned, so
<u is the key order. Writes vectors/tuple-number.json: inputs and the
model's outputs, for tuple-number.ts to run against the real code.

  python3 -I tuple-number.z3.py
"""
import json
import os
import random
import struct
import sys

from z3 import (
    BitVec, BitVecVal, Extract, Float64, If, Implies, Not, Or, And, Solver, ULT, fpBVToFP,
    fpEQ, fpIsInf, fpIsNaN, fpIsZero, fpLT, simplify, unsat, is_true,
)

F = Float64()
SIGN = BitVecVal(1 << 63, 64)
NEG_ZERO = BitVecVal(1 << 63, 64)


def as_float(bits):
    return fpBVToFP(bits, F)


def finite(bits):
    v = as_float(bits)
    return And(Not(fpIsNaN(v)), Not(fpIsInf(v)))


def normalize(bits):
    return If(fpIsZero(as_float(bits)), BitVecVal(0, 64), bits)


def enc(bits):
    n = normalize(bits)
    return If(Extract(63, 63, n) == 1, ~n, n ^ SIGN)


def dec(b):
    return If(Extract(63, 63, b) == 0, ~b, b ^ SIGN)


def accepts(b):
    d = dec(b)
    return And(finite(d), d != NEG_ZERO)


def prove(name, claim):
    s = Solver()
    s.add(Not(claim))
    r = s.check()
    if r != unsat:
        print(f"FAIL {name}: {r}")
        if r.r == 1:
            print(s.model())
        sys.exit(1)
    print(f"PROVED {name}")


x = BitVec("x", 64)
y = BitVec("y", 64)
b = BitVec("b", 64)

prove(
    "T-NUM-ORDER (<)",
    Implies(And(finite(x), finite(y)), fpLT(as_float(x), as_float(y)) == ULT(enc(x), enc(y))),
)
prove(
    "T-NUM-ORDER (==)",
    Implies(And(finite(x), finite(y)), fpEQ(as_float(x), as_float(y)) == (enc(x) == enc(y))),
)
prove("T-NUM-INV", Implies(finite(x), And(accepts(enc(x)), dec(enc(x)) == normalize(x))))
prove("T-NUM-CANON", Implies(accepts(b), enc(dec(b)) == b))
# What the decoder refuses is exactly what the encoder never writes.
prove(
    "T-NUM-CANON (refusals)",
    Not(accepts(b)) == Or(Not(finite(dec(b))), dec(b) == NEG_ZERO),
)


def refutes(name, claim):
    s = Solver()
    s.add(Not(claim))
    if s.check().r != 1:
        print(f"FAIL model too weak: {name} passed")
        sys.exit(1)
    print(f"caught broken variant: {name}")


def enc_no_normalize(bits):
    return If(Extract(63, 63, bits) == 1, ~bits, bits ^ SIGN)


def enc_sign_flip_only(bits):
    return normalize(bits) ^ SIGN


both = And(finite(x), finite(y))
refutes("-0 kept as its own pattern", Implies(both, fpEQ(as_float(x), as_float(y)) == (enc_no_normalize(x) == enc_no_normalize(y))))
refutes("negatives only flip the sign bit", Implies(both, fpLT(as_float(x), as_float(y)) == ULT(enc_sign_flip_only(x), enc_sign_flip_only(y))))
refutes("decoder takes -0", Implies(finite(dec(b)), enc(dec(b)) == b))


def bits_of(f):
    return struct.unpack(">Q", struct.pack(">d", f))[0]


def value(expr):
    return simplify(expr).as_long()


edge = [
    0.0, -0.0, 5e-324, -5e-324, 2.2250738585072009e-308, -2.2250738585072009e-308,
    2.2250738585072014e-308, -2.2250738585072014e-308, 1.0, -1.0, 0.5, -0.5,
    2.0**53, 2.0**53 + 2, -(2.0**53), 2.0**63, 2.0**64, 1.7976931348623157e308,
    -1.7976931348623157e308, 0.1, -0.1, 3.0, 1e21, -1e21,
]
rng = random.Random(20261129)
inputs = [bits_of(f) for f in edge]
while len(inputs) < 4000:
    v = rng.getrandbits(64)
    if (v >> 52) & 0x7FF != 0x7FF:
        inputs.append(v)
# Patterns near the sign boundary and the zero/subnormal boundary.
for base in (0, 1 << 63):
    for d in range(0, 64):
        inputs.append(base | d)
        inputs.append(base | ((1 << 52) - 1 - d))

encode = []
for v in inputs:
    bv = BitVecVal(v, 64)
    assert is_true(simplify(finite(bv)))
    encode.append({"bits": f"{v:016x}", "enc": f"{value(enc(bv)):016x}"})

decode = []
raw = [rng.getrandbits(64) for _ in range(3000)]
raw += [0, (1 << 64) - 1, 1 << 63, (1 << 63) - 1, 0x7FF0000000000000, 0x800FFFFFFFFFFFFF, 0x000FFFFFFFFFFFFF, 0xFFF0000000000000]
for v in raw:
    bv = BitVecVal(v, 64)
    ok = is_true(simplify(accepts(bv)))
    decode.append({"bytes": f"{v:016x}", "accepts": ok, "dec": f"{value(dec(bv)):016x}"})

here = os.path.dirname(os.path.abspath(__file__))
os.makedirs(os.path.join(here, "vectors"), exist_ok=True)
with open(os.path.join(here, "vectors", "tuple-number.json"), "w") as f:
    json.dump({"encode": encode, "decode": decode}, f)
print(f"wrote {len(encode)} encode and {len(decode)} decode vectors")
