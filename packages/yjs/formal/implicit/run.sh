#!/bin/sh
# This slice has no non-counterexample check: tests/model.test.ts already
# drives two tabs through edits, merges, failed writes and reopens.
# cex-session-collision.ts is the counterexample: it exits 1 while two
# persistences can draw one session.
echo "yjs: no non-counterexample checks"
