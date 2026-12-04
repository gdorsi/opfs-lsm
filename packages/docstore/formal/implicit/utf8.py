"""
IMP-UTF8: the UTF-8 facts docstore sizes its buffers and offsets by.

TextEncoder turns a JS string into UTF-8 one step at a time: a high surrogate
followed by a low one is one code point of 4 bytes, any other surrogate is
U+FFFD (3 bytes), and any other unit u is 1, 2 or 3 bytes. For every step
(every unit u, every next unit v, and the step at the end of the string):

  L1  bytes <= 3 * units. So a string of n units is at most 3n bytes:
      idBytes/withUtf8 encode into a 3072-byte scratch for up to 1024 units,
      utf8Pooled and kv's writeEscaped reserve 3n, and parseId skips the
      encode when 3n <= 1024. Without it encodeInto would truncate silently.
  L2  bytes >= units, with equality iff the step is one ASCII unit. So
      encodeChunk's test `all.length === joined.length` holds iff the
      joined text is ASCII, the case where UTF-16 offsets are byte offsets.
  L3  utf8End's step, read from the lead byte b alone
      (b < 0x80 ? 1 : b < 0xe0 ? 2 : b < 0xf0 ? 3 : 4 bytes,
       b < 0xf0 ? 1 : 2 units), consumes exactly the step's bytes and units.
      Both walks cut the string at the same steps, so by induction on the
      steps utf8End(all, at, text.length) is at + the byte length of text,
      for every text, lone surrogates included.
  L4  no byte of a step is FF, and the lead byte is not a continuation byte
      (80..BF). kv's tupleBounds ends a prefix's range at `prefix ++ FF`, and
      a row key or an index entry continues its prefix with raw id UTF-8, so
      no id is ever cut off by that bound.

Run: python3 -I formal/implicit/utf8.py   (exit 0: all four proved)
The differential test is formal/implicit/utf8.ts.
"""
from z3 import BitVec, BitVecVal, Bool, If, And, Or, Not, ULT, ULE, UGE, LShR, ZeroExt, Extract, Solver, unsat, Implies

u = BitVec("u", 32)
v = BitVec("v", 32)
has_next = Bool("has_next")
dom = And(ULT(u, 0x10000), ULT(v, 0x10000))

high = And(UGE(u, 0xD800), ULE(u, 0xDBFF))
low_next = And(has_next, UGE(v, 0xDC00), ULE(v, 0xDFFF))
pair = And(high, low_next)
surrogate = And(UGE(u, 0xD800), ULE(u, 0xDFFF))
cp = If(pair, 0x10000 + ((u - 0xD800) << 10) + (v - 0xDC00), If(surrogate, BitVecVal(0xFFFD, 32), u))

units = If(pair, BitVecVal(2, 32), BitVecVal(1, 32))
nbytes = If(ULT(cp, 0x80), BitVecVal(1, 32), If(ULT(cp, 0x800), BitVecVal(2, 32), If(ULT(cp, 0x10000), BitVecVal(3, 32), BitVecVal(4, 32))))

def byte(x):
    return x & 0xFF

# The bytes of the step, as the UTF-8 definition writes them.
b0 = If(nbytes == 1, cp, If(nbytes == 2, 0xC0 | LShR(cp, 6), If(nbytes == 3, 0xE0 | LShR(cp, 12), 0xF0 | LShR(cp, 18))))
cont = lambda shift: 0x80 | (LShR(cp, shift) & 0x3F)
b1 = If(nbytes == 2, cont(0), If(nbytes == 3, cont(6), cont(12)))
b2 = If(nbytes == 3, cont(0), cont(6))
b3 = cont(0)

lead = byte(b0)
end_bytes = If(ULT(lead, 0x80), BitVecVal(1, 32), If(ULT(lead, 0xE0), BitVecVal(2, 32), If(ULT(lead, 0xF0), BitVecVal(3, 32), BitVecVal(4, 32))))
end_units = If(ULT(lead, 0xF0), BitVecVal(1, 32), BitVecVal(2, 32))

ascii_step = And(Not(pair), ULT(u, 0x80))
used = [(b0, 1), (b1, 2), (b2, 3), (b3, 4)]

lemmas = {
    "L1 bytes <= 3 * units": ULE(nbytes, 3 * units),
    "L2 bytes >= units, equal iff one ASCII unit": And(UGE(nbytes, units), (nbytes == units) == ascii_step),
    "L3 utf8End's lead-byte step equals the encoder's step": And(end_bytes == nbytes, end_units == units),
    "L4 no byte is FF and the lead is no continuation byte": And(
        *[Implies(UGE(nbytes, k), ULT(byte(b), 0xFF)) for b, k in used],
        Not(And(UGE(lead, 0x80), ULE(lead, 0xBF))),
    ),
}

ok = True
for name, claim in lemmas.items():
    s = Solver()
    s.add(dom, Not(claim))
    r = s.check()
    if r == unsat:
        print(f"PROVED {name}")
    else:
        ok = False
        print(f"COUNTEREXAMPLE {name}: {s.model() if r != unsat else ''}")
raise SystemExit(0 if ok else 1)
