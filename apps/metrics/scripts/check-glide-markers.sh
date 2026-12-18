#!/bin/sh
# Check the GLIDE-2.7 markers. After @valkey/valkey-glide 2.7.0 GA, the switch
# to infoWithPartialResults changes only the files in EXPECTED, so
# `grep -rn GLIDE-2.7 apps` must list exactly these files.
#
# Run from any directory: sh apps/metrics/scripts/check-glide-markers.sh
set -eu

ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
cd "$ROOT"

EXPECTED="apps/metrics/src/effects/poll-info.js
apps/server/src/set-dashboard-data.ts"

status=0

# The adapter holds the full GLIDE-2.7 block with its numbered steps.
if ! grep -q "GLIDE-2.7: After @valkey/valkey-glide 2.7.0 GA" apps/metrics/src/effects/poll-info.js 2>/dev/null; then
  echo "apps/metrics/src/effects/poll-info.js has no GLIDE-2.7 block" >&2
  status=1
fi

found=$(grep -rl --include='*.js' --include='*.ts' --exclude-dir=node_modules --exclude-dir=dist "GLIDE-2.7" apps | sort)
for file in $EXPECTED; do
  if ! printf '%s\n' "$found" | grep -qx "$file"; then
    echo "missing GLIDE-2.7 marker: $file" >&2
    status=1
  fi
done
for file in $found; do
  if ! printf '%s\n' "$EXPECTED" | grep -qx "$file"; then
    echo "GLIDE-2.7 marker in a file that is not in the list: $file" >&2
    status=1
  fi
done

[ "$status" -eq 0 ] && echo "GLIDE-2.7 markers: ok"
exit "$status"
