#!/bin/sh
# Model-checks formal/tla with tla-mc (cargo install tla-mc --locked).
# Specs in `pass` must hold. Those in `fail` must be violated (exit 12):
# the three broken ReclaimLoad variants, and WriterLeaderFrozen (the #513
# follower stall).
cd "$(dirname "$0")/../formal/tla" || exit 1
failed=""
check() { tla-mc -config "$2" "$1" >/dev/null 2>&1; echo $?; }
for pair in ReclaimLoad.tla:ReclaimLoad.cfg WriterLeader.tla:WriterLeader.cfg; do
  code=$(check "${pair%%:*}" "${pair#*:}")
  if [ "$code" = 0 ]; then echo "holds     ${pair#*:}"; else echo "FAILED    ${pair#*:} (exit $code)"; failed=1; fi
done
for pair in ReclaimLoad.tla:ReclaimLoad-noRebase.cfg ReclaimLoad.tla:ReclaimLoad-ignoreRun.cfg \
  ReclaimLoad.tla:ReclaimLoad-retryBare.cfg WriterLeader.tla:WriterLeaderFrozen.cfg; do
  code=$(check "${pair%%:*}" "${pair#*:}")
  if [ "$code" = 12 ]; then echo "violated  ${pair#*:}"; else echo "FAILED    ${pair#*:} should be violated (exit $code)"; failed=1; fi
done
[ -z "$failed" ]
