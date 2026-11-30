#!/bin/sh
# Every non-cex check of the kv store slice. Exits non-zero if one fails.
#   sh formal/implicit/store/run.sh      (from packages/kv, or anywhere)
set -u
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here/../../.." || exit 1
status=0
for f in levels-plan memtable-chunks scan-merge scan-judge view-scan seq-codec budget budget-monotone replace-runs-order page-key page-cache pump-read backpressure level-routing; do
  echo "== $f.ts"
  npx tsx "formal/implicit/store/$f.ts" || { echo "FAILED $f.ts"; status=1; }
done
for f in seq-codec budget page-key; do
  echo "== $f.z3.py"
  python3 -I "formal/implicit/store/$f.z3.py" || { echo "FAILED $f.z3.py"; status=1; }
done
exit $status
