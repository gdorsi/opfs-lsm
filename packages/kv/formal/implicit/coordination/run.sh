#!/bin/sh
# Runs every check of this slice (not the cex-*.ts counterexamples, which
# exit non-zero while their bug exists). Exits non-zero if one fails.
cd "$(dirname "$0")/../../.." || exit 1
failed=""
for check in turns protocol coalesce-reads row-post changes-delivery head-past-applied pending-bytes lock-order; do
  echo "== $check"
  pnpm exec tsx "formal/implicit/coordination/$check/check.ts" || failed="$failed $check"
done
if [ -n "$failed" ]; then
  echo "failed:$failed"
  exit 1
fi
echo "all checks hold"
