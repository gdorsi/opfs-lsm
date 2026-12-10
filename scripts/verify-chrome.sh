#!/usr/bin/env bash
# Drive real-Chrome proofs for @opfs-lsm/kv and @opfs-lsm/docstore.
# Usage: pnpm verify:chrome <doctor|launch|drive|cleanup> [args]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ARTIFACTS="${VERIFY_OPFS_ARTIFACTS:-$ROOT/.scratch/verify-chrome}"
CHROME_MAC="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

die() { echo "verify-chrome: $*" >&2; exit 1; }

chrome_bin() {
  if [[ -n "${CHROME_PATH:-}" ]]; then
    echo "$CHROME_PATH"
    return
  fi
  if [[ -x "$CHROME_MAC" ]]; then
    echo "$CHROME_MAC"
    return
  fi
  if command -v google-chrome >/dev/null 2>&1; then
    command -v google-chrome
    return
  fi
  return 1
}

cmd_doctor() {
  local ok=1
  echo "root=$ROOT"

  if ! command -v node >/dev/null 2>&1; then
    echo "node: MISSING"
    ok=0
  else
    local major
    major="$(node -p 'process.versions.node.split(".")[0]')"
    if (( major < 22 )); then
      echo "node: $(node -v) (need >=22)"
      ok=0
    else
      echo "node: $(node -v)"
    fi
  fi

  if ! command -v pnpm >/dev/null 2>&1; then
    echo "pnpm: MISSING"
    ok=0
  else
    echo "pnpm: $(pnpm -v)"
  fi

  local chrome
  if chrome="$(chrome_bin)"; then
    echo "chrome: $chrome"
  else
    echo "chrome: MISSING (set CHROME_PATH)"
    ok=0
  fi

  if [[ ! -f "$ROOT/packages/kv/wasm/engine.wasm" ]]; then
    echo "wasm: MISSING under packages/kv/wasm (run pnpm --filter @opfs-lsm/kv build:wasm)"
    ok=0
  else
    echo "wasm: present"
  fi

  if [[ ! -f "$ROOT/packages/kv/dist/index.js" || ! -f "$ROOT/packages/kv/dist/host/shared-worker.js" || ! -f "$ROOT/packages/kv/dist/host/metered-worker.js" ]]; then
    echo "kv dist: MISSING (run: pnpm verify:chrome launch)"
    ok=0
  else
    echo "kv dist: present"
  fi

  if [[ ! -f "$ROOT/packages/docstore/dist/index.js" ]]; then
    echo "docstore dist: MISSING (run: pnpm verify:chrome launch)"
    ok=0
  else
    echo "docstore dist: present"
  fi

  if [[ ! -d "$ROOT/node_modules" ]]; then
    echo "node_modules: MISSING (run: pnpm install)"
    ok=0
  else
    echo "node_modules: present"
  fi

  if (( ok == 0 )); then
    die "doctor failed"
  fi
  echo "doctor: ok"
}

cmd_launch() {
  cd "$ROOT"
  if [[ ! -d node_modules ]]; then
    pnpm install
  fi
  pnpm --filter @opfs-lsm/kv build
  pnpm --filter @opfs-lsm/docstore build
  pnpm --filter @opfs-lsm/yjs build
  pnpm --filter @opfs-lsm/automerge build
  cmd_doctor
}

stamp_dir() {
  local feature="$1"
  local run_id="${VERIFY_OPFS_RUN_ID:-$(date +%Y%m%dT%H%M%S)-$$}"
  local dir="$ARTIFACTS/$feature/$run_id"
  mkdir -p "$dir"
  echo "$dir"
}

run_capture() {
  local feature="$1"
  shift
  local dir
  dir="$(stamp_dir "$feature")"
  echo "evidence=$dir"
  echo "cwd=$ROOT" >"$dir/meta.txt"
  echo "cmd=$*" >>"$dir/meta.txt"
  echo "started=$(date -u +%Y-%m-%dT%H:%M:%SZ)" >>"$dir/meta.txt"
  set +e
  (
    cd "$ROOT"
    "$@"
  ) > >(tee "$dir/stdout.txt") 2> >(tee "$dir/stderr.txt" >&2)
  local code=$?
  set -e
  echo "exit=$code" >>"$dir/meta.txt"
  echo "finished=$(date -u +%Y-%m-%dT%H:%M:%SZ)" >>"$dir/meta.txt"
  echo "$code" >"$dir/exit_code.txt"
  if (( code != 0 )); then
    die "drive failed (exit $code); evidence kept at $dir"
  fi
  echo "drive: ok evidence=$dir"
}

cmd_drive() {
  local feature="${1:-}"
  [[ -n "$feature" ]] || die "usage: pnpm verify:chrome drive <two-tab|two-tab-nobc|two-tab-local|two-tab-dedicated|two-tab-staged|quota|destroy|freeze|noworker|bench <selector…> [flags]|bench-smoke>"
  shift
  cmd_doctor >/dev/null

  case "$feature" in
    two-tab)
      run_capture two-tab pnpm --filter @opfs-lsm/kv two-tab
      ;;
    two-tab-nobc)
      run_capture two-tab-nobc env TWO_TAB_NOBC=1 pnpm --filter @opfs-lsm/kv exec tsx scripts/two-tab.ts
      ;;
    two-tab-local)
      run_capture two-tab-local env TWO_TAB_LOCAL=1 pnpm --filter @opfs-lsm/kv exec tsx scripts/two-tab.ts
      ;;
    two-tab-dedicated)
      run_capture two-tab-dedicated env TWO_TAB_HOSTS=dedicated pnpm --filter @opfs-lsm/kv exec tsx scripts/two-tab.ts
      ;;
    two-tab-staged)
      run_capture two-tab-staged env TWO_TAB_STAGED=1 pnpm --filter @opfs-lsm/kv exec tsx scripts/two-tab.ts
      ;;
    quota)
      run_capture quota env TWO_TAB_QUOTA=1 pnpm --filter @opfs-lsm/kv exec tsx scripts/two-tab.ts
      ;;
    destroy)
      run_capture destroy env TWO_TAB_DESTROY=1 pnpm --filter @opfs-lsm/kv exec tsx scripts/two-tab.ts
      ;;
    freeze)
      run_capture freeze env TWO_TAB_HOSTS=dedicated TWO_TAB_FREEZE=1 pnpm --filter @opfs-lsm/kv exec tsx scripts/two-tab.ts
      ;;
    noworker)
      run_capture noworker env TWO_TAB_NOWORKER=1 pnpm --filter @opfs-lsm/kv exec tsx scripts/two-tab.ts
      ;;
    bench)
      (( $# > 0 )) || die "usage: pnpm verify:chrome drive bench <selector…> [--size tiny|small|large] [--reps N] [--contenders a,b] [--seed N]"
      run_capture bench pnpm bench "$@"
      ;;
    bench-smoke)
      run_capture bench-smoke pnpm bench:smoke
      ;;
    *)
      die "unknown feature: $feature"
      ;;
  esac
}

cmd_cleanup() {
  # Every harness uses a fresh temp Chrome profile, kills its own Chrome, and
  # closes its server, so there is no scratch to remove. Never touch artifacts/.
  # Do not kill by process name.
  echo "cleanup: nothing to remove (each run uses a temp profile)"
  echo "cleanup: artifacts preserved under $ARTIFACTS"
}

usage() {
  cat <<'EOF'
pnpm verify:chrome — real-Chrome proofs for @opfs-lsm

  pnpm verify:chrome doctor
  pnpm verify:chrome launch
  pnpm verify:chrome drive <two-tab|two-tab-nobc|two-tab-local|two-tab-dedicated|two-tab-staged|quota|destroy|freeze|noworker>
  pnpm verify:chrome drive bench <selector…> [--size tiny|small|large] [--reps N] [--contenders a,b] [--seed N]
  pnpm verify:chrome drive bench-smoke
  pnpm verify:chrome cleanup

  bench runs `pnpm bench <args>`; a selector is kv/, tracker/, tanstack-live/,
  automerge/, yjs/ (a family) or kv/fillrandom (one workload). bench-smoke runs
  `pnpm bench:smoke`.

Env:
  CHROME_PATH            Chrome binary override
  VERIFY_OPFS_ARTIFACTS  evidence root (default: .scratch/verify-chrome/)
  VERIFY_OPFS_RUN_ID     fixed run folder name under a feature
EOF
}

main() {
  local cmd="${1:-}"
  shift || true
  case "$cmd" in
    doctor) cmd_doctor "$@" ;;
    launch) cmd_launch "$@" ;;
    drive) cmd_drive "$@" ;;
    cleanup) cmd_cleanup "$@" ;;
    -h|--help|help|"") usage; [[ -n "$cmd" ]] || exit 2 ;;
    *) die "unknown command: $cmd" ;;
  esac
}

main "$@"
