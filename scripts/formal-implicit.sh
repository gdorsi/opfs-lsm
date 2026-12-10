#!/bin/sh
# Runs every implicit-invariant check (packages/*/formal/implicit). Exits
# non-zero if one fails. With --cex it runs the counterexamples instead and
# lists which still reproduce: a cex exits 1 and prints COUNTEREXAMPLE while
# its bug exists, and exits 0 once it is fixed. Anything else is an error.
# --cex fails on an error and on a fixed cex: move a fixed one into its
# slice's run.sh.
cd "$(dirname "$0")/.." || exit 1
root=$(pwd)
tsx="$root/packages/kv/node_modules/.bin/tsx"
if ! python3 -I -c 'import z3' 2>/dev/null; then
  echo "formal:implicit needs python3 with the z3 module. It runs python3 -I, which ignores the user site:"
  echo "  python3 -m venv .scratch/z3 && .scratch/z3/bin/pip install z3-solver && PATH=\"\$PWD/.scratch/z3/bin:\$PATH\" pnpm formal:implicit"
  exit 1
fi
failed=""

if [ "${1:-}" = "--cex" ]; then
  for f in $(find packages -path '*/node_modules' -prune -o -path '*/formal/implicit/*' -name 'cex-*.ts' -print | sort); do
    pkg=$(echo "$f" | cut -d/ -f1-2)
    out=$(cd "$pkg" && "$tsx" --conditions=opfs-lsm-source "${f#"$pkg"/}" 2>&1)
    case "$?:$out" in
      0:*) echo "fixed       $f"; failed="$failed $f" ;;
      1:*COUNTEREXAMPLE*) echo "reproduces  $f" ;;
      *) echo "error       $f"; failed="$failed $f" ;;
    esac
  done
  [ -z "$failed" ] || exit 1
  exit 0
fi

for f in packages/kv/formal/implicit/*/run.sh packages/*/formal/implicit/run.sh; do
  echo "== $f"
  sh "$f" || failed="$failed $f"
done
if [ -n "$failed" ]; then
  echo "failed:$failed"
  exit 1
fi
echo "all implicit-invariant checks passed"
