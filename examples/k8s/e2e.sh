#!/bin/sh
# End-to-end test of the Kubernetes example (examples/k8s) on kind.
#
# It creates a kind cluster, builds docker/Dockerfile.app and loads it, applies
# the Valkey StatefulSet, forms a cluster of 3 primaries, creates the collector
# account and its Secret, and applies the collector ConfigMap and app.yaml.
# Then it checks:
#   - one app pod, and one collector process in it;
#   - GET / answers through kubectl port-forward;
#   - the collector writes rows to the PersistentVolumeClaim;
#   - the rows are still there after the pod is deleted and replaced;
#   - the pod environment has no ORCHESTRATOR_KEY;
#   - DEPLOYMENT_MODE=K8 gives the old-name warning, and the app still works;
#   - the collector answers GET /health with no credential with 401;
#   - the memory of the app pod, idle and during a MONITOR run, is under the
#     limit in app.yaml (kubectl top, with metrics-server).
#
# Usage: sh examples/k8s/e2e.sh
#   KIND_CLUSTER   kind cluster name (default valkey-admin-e2e)
#   KEEP_CLUSTER=1 keep the kind cluster after the run
#   SKIP_BUILD=1   use the image valkey-admin-app:test that is already loaded
#   KIND_EXPERIMENTAL_PROVIDER=podman  for kind on Podman
#
# Exits non-zero on the first failed check.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
cluster=${KIND_CLUSTER:-valkey-admin-e2e}
ns=valkey
image=valkey-admin-app:test
# metrics-server for kubectl top, pinned by version.
metrics_server=https://github.com/kubernetes-sigs/metrics-server/releases/download/v0.8.0/components.yaml
forward_port=${E2E_FORWARD_PORT:-18580}
failures=0
pf_pid=""

log() { printf '%s %s\n' "$(date +%H:%M:%S)" "$*"; }
pass() { log "PASS: $*"; }
fail() { log "FAIL: $*"; failures=$((failures + 1)); }
die() { log "FAIL: $*"; exit 1; }
k() { kubectl --context "kind-$cluster" -n "$ns" "$@"; }

cleanup() {
  [ -n "$pf_pid" ] && kill "$pf_pid" 2>/dev/null || true
  if [ "${KEEP_CLUSTER:-0}" != 1 ]; then
    log "deleting kind cluster $cluster"
    kind delete cluster --name "$cluster" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

# The running app pod that is not being deleted.
app_pod() {
  k get pod -l app=valkey-admin-app -o jsonpath='{range .items[?(@.status.phase=="Running")]}{.metadata.name} {.metadata.deletionTimestamp}{"\n"}{end}' \
    | awk 'NF == 1 { print $1; exit }'
}

# The memory of the app pod in MiB, from kubectl top. Waits for a sample.
pod_memory_mib() {
  for _ in $(seq 1 30); do
    m=$(kubectl --context "kind-$cluster" -n "$ns" top pod "$1" --no-headers 2>/dev/null | awk '{print $3}')
    case "$m" in *Mi) echo "${m%Mi}"; return 0 ;; *Gi) echo $(( ${m%Gi} * 1024 )); return 0 ;; esac
    sleep 10
  done
  return 1
}

# The memory limit of the app container in app.yaml, in MiB.
limit_mib() {
  l=$(k get deployment valkey-admin-app -o jsonpath='{.spec.template.spec.containers[0].resources.limits.memory}')
  case "$l" in *Mi) echo "${l%Mi}" ;; *Gi) echo $(( ${l%Gi} * 1024 )) ;; *) echo 0 ;; esac
}

forward() {
  [ -n "$pf_pid" ] && kill "$pf_pid" 2>/dev/null || true
  k port-forward svc/valkey-admin-app "$forward_port:8080" >/dev/null 2>&1 &
  pf_pid=$!
  for _ in $(seq 1 30); do
    curl -fsS -o /dev/null "http://localhost:$forward_port/" 2>/dev/null && return 0
    sleep 1
  done
  return 1
}

wait_app() {
  k rollout status deployment/valkey-admin-app --timeout=300s >/dev/null || return 1
  for _ in $(seq 1 60); do
    ready_pod=$(app_pod 2>/dev/null || true)
    [ -n "$ready_pod" ] && k logs "$ready_pod" 2>/dev/null | grep -q "Collector prod registered" && return 0
    sleep 2
  done
  return 1
}

# ---------------------------------------------------------------- cluster
log "creating kind cluster $cluster"
kind delete cluster --name "$cluster" >/dev/null 2>&1 || true
kind create cluster --name "$cluster" --wait 120s >/dev/null
kubectl --context "kind-$cluster" create namespace "$ns" >/dev/null

if [ "${SKIP_BUILD:-0}" != 1 ]; then
  log "building $image from docker/Dockerfile.app"
  builder=docker
  [ "${KIND_EXPERIMENTAL_PROVIDER:-}" = podman ] && builder=podman
  $builder build -q -f "$root/docker/Dockerfile.app" -t "$image" "$root" >/dev/null
fi
log "loading $image into kind"
if [ "${KIND_EXPERIMENTAL_PROVIDER:-}" = podman ]; then
  # Podman names a local image localhost/<name>. Kubernetes reads an image
  # with no registry as docker.io/library/<name>, so save it under that name.
  archive=$(mktemp -t valkey-admin-app.XXXXXX).tar
  podman tag "localhost/$image" "docker.io/library/$image"
  podman save -o "$archive" "docker.io/library/$image" >/dev/null
  kind load image-archive "$archive" --name "$cluster" >/dev/null
  rm -f "$archive"
else
  kind load docker-image "$image" --name "$cluster" >/dev/null
fi

log "installing metrics-server"
kubectl --context "kind-$cluster" apply -f "$metrics_server" >/dev/null
# kind kubelets use self-signed serving certificates.
kubectl --context "kind-$cluster" -n kube-system patch deployment metrics-server --type=json \
  -p '[{"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--kubelet-insecure-tls"}]' >/dev/null

# ---------------------------------------------------------------- valkey
log "applying the Valkey StatefulSet"
password=$(openssl rand -hex 24)
k create secret generic valkey-admin-collectors --from-literal=prod="$password" >/dev/null
k apply -f "$here/valkey-statefulset.yaml" >/dev/null
k rollout status statefulset/valkey --timeout=300s >/dev/null
[ "$(k get statefulset valkey -o jsonpath='{.spec.template.spec.containers[*].name}')" = valkey ] \
  && pass "the Valkey pods have no sidecar" || fail "the Valkey pods have a sidecar"

log "forming the cluster"
hosts=""
for i in 0 1 2; do hosts="$hosts valkey-$i.valkey-headless.$ns.svc.cluster.local:6379"; done
# shellcheck disable=SC2086
k exec valkey-0 -c valkey -- valkey-cli --cluster create $hosts --cluster-yes >/dev/null
for _ in $(seq 1 60); do
  state=$(k exec valkey-0 -c valkey -- valkey-cli cluster info | tr -d '\r' | awk -F: '/^cluster_state:/{print $2}')
  [ "$state" = ok ] && break
  sleep 2
done
[ "$state" = ok ] || die "the cluster did not reach cluster_state:ok"

log "creating the collector account on every node"
for i in 0 1 2; do
  k exec "valkey-$i" -c valkey -- valkey-cli ACL SETUSER va_collector on ">$password" resetkeys '%R~*' resetchannels -@all \
    +ping +hello +info +client\|setname +client\|setinfo +cluster\|slots +cluster\|shards +cluster\|slot-stats \
    +commandlog\|get +memory\|stats +memory\|usage +scan +dbsize +type +ttl +object\|freq +select +monitor \
    +client\|list +acl\|dryrun +acl\|getuser >/dev/null
  k exec "valkey-$i" -c valkey -- valkey-cli ACL SETUSER e2e_user on '>e2e-user' '~*' '&*' +@all >/dev/null
done

# ---------------------------------------------------------------- app
log "applying the collector ConfigMap and app.yaml"
k apply -f "$here/collectors-configmap.yaml" >/dev/null
k apply -f "$here/app.yaml" >/dev/null
wait_app || die "the app did not register its collector"
pod=$(app_pod)

[ "$(k get pod -l app=valkey-admin-app -o name | wc -l | tr -d ' ')" = 1 ] && pass "one app pod" || fail "more than one app pod"
collectors=$(k exec "$pod" -- sh -c 'for p in /proc/[0-9]*; do tr "\0" " " < $p/cmdline 2>/dev/null; echo; done' | grep -c 'metrics/dist/index.cjs' || true)
[ "$collectors" = 1 ] && pass "one collector process in the app pod" || fail "$collectors collector processes in the app pod"

forward || die "GET / through port-forward did not answer"
pass "GET / answers through kubectl port-forward"

k exec "$pod" -- sh -c 'tr "\0" "\n" < /proc/1/environ' | grep -q '^ORCHESTRATOR_KEY=' \
  && fail "the pod environment has ORCHESTRATOR_KEY" || pass "no ORCHESTRATOR_KEY in the pod environment"

# The collector port, from its register line, and an unsigned /health inside the pod.
uri=$(k logs "$pod" | sed -n 's/.*Collector prod registered at \(http[^ ]*\).*/\1/p' | tail -1)
[ -n "$uri" ] || die "no register line with the collector URI"
health=$(k exec "$pod" -- node -e "fetch('$uri/health').then((r) => console.log(r.status)).catch(() => console.log('error'))")
[ "$health" = 401 ] && pass "GET /health with no credential gives 401" || fail "GET /health with no credential gives $health"

# Rows on the PersistentVolumeClaim.
rows() { k exec "$(app_pod)" -- sh -c 'ls /data/collectors/prod/*/memory_*.ndjson 2>/dev/null | wc -l' | tr -d ' '; }
for _ in $(seq 1 60); do [ "$(rows)" -ge 3 ] && break; sleep 2; done
[ "$(rows)" -ge 3 ] && pass "the collector writes rows for 3 primaries on the PVC" || fail "no rows on the PVC"
marker=$(k exec "$pod" -- sh -c 'f=$(ls /data/collectors/prod/*/memory_*.ndjson | head -1); head -1 "$f"')

# Memory, idle.
idle=$(pod_memory_mib "$pod") || die "kubectl top gave no sample"
limit=$(limit_mib)
log "app pod memory, idle: ${idle} MiB (limit ${limit} MiB)"
[ "$limit" -gt 0 ] && [ "$idle" -lt "$limit" ] && pass "idle memory is under the limit" || fail "idle memory ${idle} MiB, limit ${limit} MiB"

# The MONITOR clients on the primaries: one for each primary while the collector runs MONITOR.
monitor_clients() {
  n=0
  for i in 0 1 2; do
    c=$(k exec "valkey-$i" -c valkey -- valkey-cli client list type monitor | grep -c . || true)
    n=$((n + c))
  done
  echo "$n"
}

# Memory during a MONITOR run: start MONITOR through the WebSocket, write load, read top, stop.
log "starting a MONITOR run, with load on the cluster"
k exec "$pod" -- node -e "
const ws = new WebSocket('ws://127.0.0.1:8080', { headers: { origin: 'http://127.0.0.1:8080' } })
const id = 'valkey-0-valkey-headless-$ns-svc-cluster-local-6379-db0'
const send = (type, payload) => ws.send(JSON.stringify({ type, payload }))
ws.onopen = () => send('valkeyConnection/connectPending', { connectionId: id, connectionDetails: {
  host: 'valkey-0.valkey-headless.$ns.svc.cluster.local', port: '6379', username: 'e2e_user', password: 'e2e-user',
  tls: false, verifyTlsCertificate: false, endpointType: 'node', db: 0 } })
ws.onmessage = (m) => {
  const a = JSON.parse(m.data)
  if (a.type === 'valkeyConnection/clusterConnectFulfilled') send('monitor/monitorRequested', { connectionId: id, monitorAction: 'start' })
  if (a.type === 'monitor/monitorFulfilled') { console.log('monitor', JSON.stringify(a.payload).slice(0, 120)); setTimeout(() => process.exit(0), 500) }
  if (a.type === 'monitor/monitorError' || a.type === 'error/actionRejected') { console.log('monitor error', JSON.stringify(a.payload)); process.exit(1) }
}
setTimeout(() => { console.log('no monitor reply'); process.exit(1) }, 60000)
" || fail "MONITOR did not start"
mon=$(monitor_clients)
[ "$mon" -ge 3 ] && pass "MONITOR runs on the 3 primaries" || fail "$mon MONITOR clients on the primaries"
# Load for about 60 s, so that kubectl top gets samples during the run.
k exec valkey-0 -c valkey -- sh -c "valkey-benchmark -h valkey-0.valkey-headless.$ns.svc.cluster.local --cluster -n 2000000 -c 20 -t set,get -q > /tmp/bench.log 2>&1" &
bench=$!
busy=0
for _ in 1 2 3 4; do
  sleep 15
  m=$(pod_memory_mib "$pod") || m=0
  [ "$m" -gt "$busy" ] && busy=$m
done
kill "$bench" 2>/dev/null || true
wait "$bench" 2>/dev/null || true
ops=$(k exec valkey-0 -c valkey -- sh -c 'for h in 0 1 2; do valkey-cli -h valkey-$h.valkey-headless.'"$ns"'.svc.cluster.local info stats | tr -d "\r" | sed -n "s/^total_commands_processed://p"; done' | awk '{ s += $1 } END { print s }')
log "commands processed on the primaries: $ops"
[ "${ops:-0}" -gt 100000 ] && pass "the load reached the primaries" || fail "the load did not reach the primaries (${ops:-0} commands)"
log "app pod memory, during MONITOR (highest of 4 samples): ${busy} MiB (limit ${limit} MiB)"
[ "$busy" -gt 0 ] && [ "$busy" -lt "$limit" ] && pass "memory during MONITOR is under the limit" || fail "memory during MONITOR ${busy} MiB, limit ${limit} MiB"

# The rows stay after the pod is replaced.
log "deleting the app pod"
old_pod=$pod
k delete pod "$old_pod" --wait=false >/dev/null
k wait --for=delete "pod/$old_pod" --timeout=120s >/dev/null || die "the old pod did not go"
wait_app || die "the new app pod did not register its collector"
new=$(app_pod)
[ -n "$new" ] && [ "$new" != "$old_pod" ] && pass "the pod was replaced" || fail "the pod was not replaced"
k exec "$new" -- sh -c 'cat /data/collectors/prod/*/memory_*.ndjson' | grep -qF -- "$marker" \
  && pass "the old rows are still on the PVC after the pod is replaced" || fail "the old rows are gone"

# DEPLOYMENT_MODE=K8 is an old name for Web.
log "setting DEPLOYMENT_MODE=K8"
k set env deployment/valkey-admin-app DEPLOYMENT_MODE=K8 >/dev/null
wait_app || die "the app with DEPLOYMENT_MODE=K8 did not register its collector"
k8pod=$(app_pod)
k logs "$k8pod" | grep -q "DEPLOYMENT_MODE=K8 is an old name for Web" \
  && pass "DEPLOYMENT_MODE=K8 gives the warning" || fail "no warning for DEPLOYMENT_MODE=K8"
forward && pass "the app works with DEPLOYMENT_MODE=K8" || fail "GET / fails with DEPLOYMENT_MODE=K8"

log "memory: idle ${idle} MiB, during MONITOR ${busy} MiB, limit ${limit} MiB (3 primaries)"
if [ "$failures" -gt 0 ]; then
  log "$failures check(s) failed"
  exit 1
fi
log "all checks passed"
