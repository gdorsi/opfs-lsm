#!/bin/sh
# Every check of this slice. Exits non-zero if one fails. tests/model.test.ts
# also drives two tabs through edits, merges, failed writes and reopens.
set -e
cd "$(dirname "$0")/../.."
for f in session-unique seq-wrap doc-prefix pending-merge; do
  ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/$f.ts
done
