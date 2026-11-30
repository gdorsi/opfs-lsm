#!/bin/sh
# Every non-counterexample check of this slice. Exits non-zero if one fails.
# value-order.py takes about 2.5 minutes: z3 bit-blasts 64-bit float subtraction.
set -e
cd "$(dirname "$0")/../.."
python3 -I formal/implicit/string-order.py
npx tsx --conditions=opfs-lsm-source formal/implicit/string-order.ts
npx tsx --conditions=opfs-lsm-source formal/implicit/value-order.ts
npx tsx --conditions=opfs-lsm-source formal/implicit/planner-differential.ts
npx tsx --conditions=opfs-lsm-source formal/implicit/id-bound.ts
npx tsx --conditions=opfs-lsm-source formal/implicit/key-budget.ts
npx tsx --conditions=opfs-lsm-source formal/implicit/sync-bookkeeping.ts
npx tsx --conditions=opfs-lsm-source formal/implicit/gap-takeover.ts
npx tsx --conditions=opfs-lsm-source formal/implicit/write-shown-on-resolve.ts
python3 -I formal/implicit/value-order.py
