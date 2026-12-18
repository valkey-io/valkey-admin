#!/bin/sh
# Start local Valkey servers for the collector end-to-end tests.
#
#   start.sh               a 3-primary, 3-replica cluster and a standalone node
#   start.sh --latency MS  a separate 3-primary cluster behind latency proxies
#
# The ports go to tools/collector-e2e/.env (or .env.latency). stop.sh stops
# everything that this script started.
set -eu

DIR=$(cd "$(dirname "$0")" && pwd)
STATE_DIR=${COLLECTOR_E2E_DIR:-${TMPDIR:-/tmp}/valkey-admin-collector-e2e}
COLLECTOR_PASSWORD=${COLLECTOR_E2E_COLLECTOR_PASSWORD:-collector-e2e}
USER_PASSWORD=${COLLECTOR_E2E_USER_PASSWORD:-user-e2e}

LATENCY_MS=""
if [ "${1:-}" = "--latency" ]; then
  LATENCY_MS=${2:?"--latency needs a value in milliseconds"}
fi

command -v valkey-server >/dev/null || { echo "valkey-server is not on PATH" >&2; exit 1; }
command -v valkey-cli >/dev/null || { echo "valkey-cli is not on PATH" >&2; exit 1; }
command -v node >/dev/null || { echo "node is not on PATH" >&2; exit 1; }

# Print N free TCP ports on 127.0.0.1, each with a free cluster bus port
# (port + 10000).
free_ports() {
  node -e '
    const net = require("node:net")
    const want = Number(process.argv[1])
    const isFree = (port) => new Promise((resolve) => {
      const server = net.createServer()
      server.once("error", () => resolve(false))
      server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)))
    })
    ;(async () => {
      const ports = []
      for (let port = 21000 + Math.floor(Math.random() * 20000); ports.length < want && port < 55000; port++) {
        if (await isFree(port) && await isFree(port + 10000)) ports.push(port)
      }
      if (ports.length < want) process.exit(1)
      console.log(ports.join(" "))
    })()
  ' "$1"
}

wait_ping() {
  i=0
  until valkey-cli -p "$1" PING >/dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -lt 100 ] || { echo "Valkey on port $1 did not start" >&2; exit 1; }
    sleep 0.1
  done
}

# The users from the access check tests, and the collector account from the
# design. Each runs on one node, because ACL users are local to a node.
create_users() {
  port=$1
  cli() { valkey-cli -p "$port" "$@" >/dev/null; }
  cli ACL SETUSER va_collector on ">$COLLECTOR_PASSWORD" resetkeys '%R~*' resetchannels -@all \
    +ping +hello +info +client\|setname +client\|setinfo \
    +cluster\|slots +cluster\|shards +cluster\|slot-stats \
    +commandlog\|get +memory\|stats +memory\|usage +scan +dbsize +type +ttl +object\|freq +select \
    +monitor \
    +client\|list +acl\|dryrun +acl\|getuser
  cli ACL SETUSER va_nodry on ">$COLLECTOR_PASSWORD" resetkeys '%R~*' resetchannels -@all \
    +ping +hello +info +client\|setname +client\|setinfo +cluster\|slots +cluster\|shards
  cli ACL SETUSER alice on ">$USER_PASSWORD" '~*' '&*' +@all
  cli ACL SETUSER bob on ">$USER_PASSWORD" '~app:*' '&*' +@all
  cli ACL SETUSER carol on ">$USER_PASSWORD" '%W~*' '&*' +@all
  cli ACL SETUSER dave on ">$USER_PASSWORD" '~app:*' '&*' +@all '(~other:* resetchannels +@all)'
  cli ACL SETUSER erin on ">$USER_PASSWORD" '~*' '&*' +@all -commandlog -monitor
  cli ACL SETUSER rdb on ">$USER_PASSWORD" '%R~*' '&*' +@all
  cli ACL SETUSER frank on ">$USER_PASSWORD" '~*' '&*' +@all resetdbs db=0,1
}

start_node() {
  port=$1
  shift
  mkdir -p "$STATE_DIR/$port"
  valkey-server --port "$port" --bind 127.0.0.1 --daemonize yes \
    --dir "$STATE_DIR/$port" --logfile "$STATE_DIR/$port/valkey.log" \
    --pidfile "$STATE_DIR/$port/valkey.pid" \
    --save "" --appendonly no "$@"
  wait_ping "$port"
}

mkdir -p "$STATE_DIR"

if [ -z "$LATENCY_MS" ]; then
  ENV_FILE="$DIR/.env"
  set -- $(free_ports 7)
  CLUSTER_PORTS="$1 $2 $3 $4 $5 $6"
  STANDALONE_PORT=$7
  for port in $CLUSTER_PORTS; do
    start_node "$port" --cluster-enabled yes --cluster-config-file nodes.conf \
      --cluster-node-timeout 3000 --cluster-databases 4
  done
  start_node "$STANDALONE_PORT"
  hosts=""
  for port in $CLUSTER_PORTS; do hosts="$hosts 127.0.0.1:$port"; done
  # shellcheck disable=SC2086
  valkey-cli --cluster create $hosts --cluster-replicas 1 --cluster-yes >/dev/null
  for port in $CLUSTER_PORTS $STANDALONE_PORT; do create_users "$port"; done
  {
    echo "COLLECTOR_E2E_CLUSTER_PORTS=\"$CLUSTER_PORTS\""
    echo "COLLECTOR_E2E_STANDALONE_PORT=$STANDALONE_PORT"
  } > "$ENV_FILE"
else
  ENV_FILE="$DIR/.env.latency"
  set -- $(free_ports 6)
  NODE_PORTS="$1 $2 $3"
  PROXY_PORTS="$4 $5 $6"
  # Each node announces its proxy port, so every client connection to a node
  # goes through a proxy. The bus port stays direct.
  # wait_ping uses `i` and start_node sets `port`, so the loop keeps its own names.
  node_index=1
  for node_port in $NODE_PORTS; do
    proxy=$(echo "$PROXY_PORTS" | cut -d' ' -f$node_index)
    start_node "$node_port" --cluster-enabled yes --cluster-config-file nodes.conf \
      --cluster-node-timeout 3000 --cluster-databases 4 \
      --cluster-announce-port "$proxy" --cluster-announce-bus-port "$((node_port + 10000))"
    nohup node "$DIR/latency-proxy.mjs" --listen "$proxy" --target "$node_port" --delay "$LATENCY_MS" \
      --stats "$STATE_DIR/proxy-$proxy.json" > "$STATE_DIR/proxy-$proxy.log" 2>&1 &
    echo $! > "$STATE_DIR/proxy-$proxy.pid"
    node_index=$((node_index + 1))
  done
  hosts=""
  for port in $NODE_PORTS; do hosts="$hosts 127.0.0.1:$port"; done
  # shellcheck disable=SC2086
  valkey-cli --cluster create $hosts --cluster-replicas 0 --cluster-yes >/dev/null
  for port in $NODE_PORTS; do create_users "$port"; done
  {
    echo "COLLECTOR_E2E_LATENCY_NODE_PORTS=\"$NODE_PORTS\""
    echo "COLLECTOR_E2E_LATENCY_PROXY_PORTS=\"$PROXY_PORTS\""
    echo "COLLECTOR_E2E_LATENCY_MS=$LATENCY_MS"
    echo "COLLECTOR_E2E_STATE_DIR=\"$STATE_DIR\""
  } > "$ENV_FILE"
fi

{
  echo "COLLECTOR_E2E_COLLECTOR_PASSWORD=$COLLECTOR_PASSWORD"
  echo "COLLECTOR_E2E_USER_PASSWORD=$USER_PASSWORD"
} >> "$ENV_FILE"

# Wait for cluster_state:ok on every cluster node.
for port in ${CLUSTER_PORTS:-$NODE_PORTS}; do
  i=0
  until valkey-cli -p "$port" CLUSTER INFO 2>/dev/null | grep -q "cluster_state:ok"; do
    i=$((i + 1))
    [ "$i" -lt 100 ] || { echo "The cluster on port $port is not ok" >&2; exit 1; }
    sleep 0.2
  done
done

echo "Started. Ports are in $ENV_FILE"
cat "$ENV_FILE" | grep -v PASSWORD
