#!/bin/sh
# Every non-counterexample check of this slice. Exits non-zero if one fails.
# cex-load-race.ts is the counterexample: it exits 1 while the race exists.
set -e
cd "$(dirname "$0")/../.."
npx tsx --conditions=opfs-lsm-source formal/implicit/codec-exhaustive.ts
npx tsx --conditions=opfs-lsm-source formal/implicit/two-tab-converge.ts
npx tsx --conditions=opfs-lsm-source formal/implicit/shared-db.ts
