#!/bin/sh
# Runs every check of the kv engine slice (not the cex-* counterexamples)
# and exits non-zero if one fails. Needs python3 with z3 on the PATH.
#
#   sh packages/kv/formal/implicit/engine/run.sh
cd "$(dirname "$0")/../../.." || exit 1
failed=0
for check in formal/implicit/engine/en*.ts; do
  echo "=== $check"
  npx tsx "$check" || { echo "FAILED $check"; failed=$((failed + 1)); }
done
if [ "$failed" -ne 0 ]; then
  echo "$failed engine checks failed"
  exit 1
fi
echo "all engine checks passed"
