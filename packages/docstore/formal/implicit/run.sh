#!/bin/sh
# Every check of formal/implicit. Exits non-zero if one fails. About 2 minutes.
#   sh packages/docstore/formal/implicit/run.sh
# tsx is not a docstore dependency: this uses kv's. z3 comes from python3's z3-solver.
cd "$(dirname "$0")/../.." || exit 1
TSX="../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source"
failed=""
run() {
  echo "== $*"
  "$@" || failed="$failed
  $*"
}
run python3 -I formal/implicit/utf8.py
run python3 -I formal/implicit/touches.py 12
run python3 -I formal/implicit/past.py 8
for f in utf8 touches cursor json-batch unique-conflict key-order missing-path-order missing-multi model-states bounds-limit stored-entries batch-budget delete-after-upgrade write-bounded; do
  run $TSX formal/implicit/$f.ts
done
run $TSX formal/implicit/catalog-transitions.ts 3
run $TSX formal/implicit/model-sequences.ts 3
run $TSX formal/implicit/model-random.ts 300 20261129
run $TSX formal/implicit/model-tabs.ts 500 20261129
run $TSX formal/implicit/none-shared.ts 300 20261129
if [ -n "$failed" ]; then
  echo "FAILED:$failed"
  exit 1
fi
echo "all checks passed"
