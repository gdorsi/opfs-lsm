#!/bin/sh
# Every non-counterexample check of this slice. Exits non-zero if one fails.
set -e
cd "$(dirname "$0")/../.."
npx tsx --conditions=opfs-lsm-source formal/implicit/key-round-trip.ts
