#!/bin/sh
# Every check of this slice. Exits non-zero if one fails.
set -e
cd "$(dirname "$0")/../.."
npx tsx --conditions=opfs-lsm-source formal/implicit/codec-exhaustive.ts
npx tsx --conditions=opfs-lsm-source formal/implicit/two-tab-converge.ts
npx tsx --conditions=opfs-lsm-source formal/implicit/shared-db.ts
npx tsx --conditions=opfs-lsm-source formal/implicit/load-race.ts
