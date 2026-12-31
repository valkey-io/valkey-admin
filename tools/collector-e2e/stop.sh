#!/bin/sh
# Stop the Valkey servers and proxies that start.sh started, and delete their data.
set -u

DIR=$(cd "$(dirname "$0")" && pwd)
STATE_DIR=${COLLECTOR_E2E_DIR:-${TMPDIR:-/tmp}/valkey-admin-collector-e2e}

[ -d "$STATE_DIR" ] || { echo "Nothing to stop"; exit 0; }

for pidfile in "$STATE_DIR"/*/valkey.pid "$STATE_DIR"/proxy-*.pid; do
  [ -f "$pidfile" ] || continue
  kill "$(cat "$pidfile")" 2>/dev/null || true
done
sleep 0.5

# Delete only the directory that start.sh created.
case "$STATE_DIR" in
  */valkey-admin-collector-e2e) rm -rf "$STATE_DIR" ;;
  *) echo "Kept $STATE_DIR because its name is not valkey-admin-collector-e2e" ;;
esac
rm -f "$DIR/.env" "$DIR/.env.latency"
echo "Stopped"
