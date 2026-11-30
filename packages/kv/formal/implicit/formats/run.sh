#!/bin/sh
# Every check of the kv encodings and on-disk formats, cex-* files excluded.
# Exits non-zero if any fails. Needs python3 with z3, and the kv package's tsx.
here=$(cd "$(dirname "$0")" && pwd)
kv=$(cd "$here/../../.." && pwd)
failed=0

for py in tuple-number.z3.py crc32.z3.py marks.z3.py; do
  echo "=== $py"
  python3 -I "$here/$py" || { echo "FAILED $py"; failed=$((failed + 1)); }
done

cd "$kv" || exit 1
for ts in tuple-number tuple-string tuple-compose bytes-lemmas crc32 sst-run sst-lengths marks wal-row manifest manifest-u64 manifest-names tuple-limit tuple-bounds-ff; do
  echo "=== $ts.ts"
  npx tsx "formal/implicit/formats/$ts.ts" || { echo "FAILED $ts.ts"; failed=$((failed + 1)); }
done

if [ "$failed" -ne 0 ]; then
  echo "$failed format checks failed"
  exit 1
fi
echo "all format checks passed"
