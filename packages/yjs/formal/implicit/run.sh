#!/bin/sh
# Every non-counterexample check of this slice. Exits non-zero if one fails.
# tests/model.test.ts already drives two tabs through edits, merges, failed
# writes and reopens. cex-session-collision.ts and cex-seq-wrap.ts are the
# counterexamples: each exits 1 while two writes can draw one key.
set -e
cd "$(dirname "$0")/../.."
npx tsx --conditions=opfs-lsm-source formal/implicit/doc-prefix.ts
npx tsx --conditions=opfs-lsm-source formal/implicit/pending-merge.ts
