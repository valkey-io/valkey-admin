---
title: Kubernetes Deployment
description: Deploy Valkey Admin in Kubernetes as one pod, with a collector file from a ConfigMap and passwords from a Secret
---

Valkey Admin runs in Kubernetes as one pod. The pod runs the server, the UI and one metrics collector for each entry of the [collector file](/configuration/collectors/). The image is the same one that Docker uses, built from `docker/Dockerfile.app`.

## Architecture

- **One Deployment, one replica.** The server starts each collector as a child process in the same pod. The collectors listen on loopback, and nothing outside the pod reaches them.
- **The collector file** comes from a ConfigMap, mounted at `/etc/valkey-admin/collectors.yml`.
- **The collector passwords** come from a Secret, mounted as files at `/run/secrets/valkey-admin`. Each entry of the collector file names its file with `passwordFile`.
- **The metrics history** is on a PersistentVolumeClaim at `/data` (`DATA_DIR`), so it stays after a restart of the pod.
- **Access** is through `kubectl port-forward`, or a Service or an Ingress.

Run one replica only. Each replica starts its own collectors, so two replicas collect the same cluster twice, and the volume is `ReadWriteOnce`. `app.yaml` uses `strategy: Recreate`, so a new pod starts only after the old pod releases the volume.

## Manifest files

| File | Purpose |
|------|---------|
| `examples/k8s/app.yaml` | The Valkey Admin Deployment, its Service, and the PersistentVolumeClaim |
| `examples/k8s/collectors-configmap.yaml` | The collector file, with one entry for the sample cluster |
| `examples/k8s/valkey-statefulset.yaml` | A sample Valkey cluster of 3 primaries, for local testing only. Not production-ready: the default user has no password, and protected-mode is off. |
| `examples/k8s/e2e.sh` | An end-to-end test on kind |

## Deployment steps

The steps use the namespace `valkey` and the sample cluster. For your own cluster, change the `seed` of the entry in `collectors-configmap.yaml`, and add one entry for each cluster or standalone node.

### 1. Build the image

```bash
docker build -f docker/Dockerfile.app -t valkey-admin-app:test .
```

Load it into your cluster, for example `kind load docker-image valkey-admin-app:test`. For a cluster that pulls from a registry, push the image, and change `image` and `imagePullPolicy` in `app.yaml`.

### 2. Start Valkey

To use the sample cluster:

```bash
kubectl create namespace valkey
kubectl apply -f examples/k8s/valkey-statefulset.yaml
kubectl rollout status statefulset/valkey -n valkey
kubectl exec -n valkey valkey-0 -- valkey-cli --cluster create \
  valkey-0.valkey-headless.valkey.svc.cluster.local:6379 \
  valkey-1.valkey-headless.valkey.svc.cluster.local:6379 \
  valkey-2.valkey-headless.valkey.svc.cluster.local:6379 --cluster-yes
```

**Announce host names.** Each node of the sample announces its pod host name (`--cluster-announce-hostname` and `--cluster-preferred-endpoint-type hostname`). A pod IP changes when the pod restarts, and the host name does not. The collector and the user connections then find the nodes again after a restart. Use the same two settings for your own cluster.

### 3. Create the collector account and its Secret

Create the [collector account](/configuration/collectors/#collector-account) on every node. For the sample cluster:

```bash
PASSWORD="$(openssl rand -hex 24)"
for i in 0 1 2; do
  kubectl exec -n valkey "valkey-$i" -- valkey-cli ACL SETUSER va_collector on ">$PASSWORD" \
    resetkeys '%R~*' resetchannels -@all \
    +ping +hello +info +client\|setname +client\|setinfo \
    +cluster\|slots +cluster\|shards +cluster\|slot-stats \
    +commandlog\|get +memory\|stats +memory\|usage +scan +dbsize +type +ttl +object\|freq +select \
    +monitor +client\|list +acl\|dryrun +acl\|getuser
done
```

The sample nodes keep this account in memory only. Create it again after a Valkey pod restarts, or keep it in an ACL file.

Then create the Secret. Each key of the Secret becomes a file, and the collector file names that file:

```bash
kubectl create secret generic valkey-admin-collectors -n valkey --from-literal=prod="$PASSWORD"
```

Do not put a password in a manifest or in the ConfigMap.

### 4. Apply the collector file and the app

```bash
kubectl apply -f examples/k8s/collectors-configmap.yaml
kubectl apply -f examples/k8s/app.yaml
kubectl rollout status deployment/valkey-admin-app -n valkey
```

### 5. Check the collector

```bash
kubectl logs -n valkey deploy/valkey-admin-app | grep "Collector prod"
```

The log shows `Collector prod is ready` and `Collector prod registered`. After about 10 s, the collector writes its first rows:

```bash
kubectl exec -n valkey deploy/valkey-admin-app -- ls /data/collectors/prod
```

The folder has one subfolder for each primary.

### 6. Open the UI

```bash
kubectl port-forward -n valkey svc/valkey-admin-app 8080:8080
```

Open `http://localhost:8080`, and connect to a node, for example `valkey-0.valkey-headless.valkey.svc.cluster.local:6379`.

If you expose the app through a Service or an Ingress under a DNS name, set `VALKEY_ADMIN_ALLOWED_WS_ORIGINS` on the app container to that origin, for example `https://valkey-admin.example.com`. Without it, the server refuses the WebSocket for a DNS-name `Host`, which is the form of a DNS rebinding attack. `port-forward` uses `localhost`, so it needs no setting. See [`VALKEY_ADMIN_ALLOWED_WS_ORIGINS`](/configuration/server/#valkey_admin_allowed_ws_origins).

## Memory

`examples/k8s/e2e.sh` reads the memory of the app pod with `kubectl top`, on the sample cluster of 3 primaries. These are the ranges over 7 runs:

| State | Memory of the app pod |
|---|---|
| Idle, one collector | 120 MiB to 185 MiB |
| During a MONITOR run, with about 66,000 commands per second on the cluster | 340 MiB to 600 MiB |

A MONITOR run keeps up to `maxCommandsPerRun` lines (1,000,000 by default) for each run, so the memory during a run grows with the traffic. `app.yaml` requests 512 MiB and limits the pod to 1 GiB. For more collectors or more primaries, add the memory of each collector. See [Resource Sizing](/deployment/resource-sizing/).

## Change the deployment

When you change the code, build the image again and restart the pod:

```bash
docker build -f docker/Dockerfile.app -t valkey-admin-app:test .
kind load docker-image valkey-admin-app:test
kubectl rollout restart deployment/valkey-admin-app -n valkey
```

When you change the collector file or the Secret, restart the pod too. The server reads the collector file at start-up. It reads each password file again each time a collector starts.

## End-to-end test

```bash
sh examples/k8s/e2e.sh
```

The script needs `kind`, `kubectl`, `openssl`, and `docker` or `podman`. Set `KIND_EXPERIMENTAL_PROVIDER=podman` for Podman. It creates a kind cluster, builds and loads the image, applies the manifests, and checks:

- one app pod, with one collector process in it;
- `GET /` through `kubectl port-forward`;
- rows on the PersistentVolumeClaim, which stay after the pod is replaced;
- no `ORCHESTRATOR_KEY` in the pod environment;
- `GET /health` on the collector with no credential gives `401`;
- `DEPLOYMENT_MODE=K8` gives the old-name warning, and the app still works;
- the memory of the pod, idle and during a MONITOR run, is under the limit in `app.yaml`.

## Troubleshooting

### `ErrImageNeverPull`

The cluster does not have the image. Load it again, for example with `kind load docker-image valkey-admin-app:test`. With Podman, a local image is named `localhost/valkey-admin-app:test`, and Kubernetes looks for `docker.io/library/valkey-admin-app:test`. Tag it with the second name before you save and load it.

### The collector is in `error`

```bash
kubectl logs -n valkey deploy/valkey-admin-app | grep "Collector"
```

- `failed AUTH on the seed`: the account or the password is wrong on the seed node. Check the account on every node, and the key of the Secret.
- `Cannot read the password file`: the Secret is missing, or its key does not match the file name in `passwordFile`.

The server tries again every 60 s and reads the password file again. See [The page shows "Metrics collection is starting"](/reference/troubleshooting/).

### Charts are empty in the UI

Check that the collector writes rows:

```bash
kubectl exec -n valkey deploy/valkey-admin-app -- ls -R /data/collectors
```

Then check the access state on the page. See [Access check](/configuration/collectors/#access-check).

### Old manifests

Earlier versions ran a `metrics` sidecar in each Valkey pod, from `docker/Dockerfile.metrics`, with a shared `ORCHESTRATOR_KEY`. This version removes the sidecar, `Dockerfile.metrics`, `Dockerfile.server`, `metrics-configmap.yaml` and `valkey-statefulset-sidecar-patch.yaml`. To upgrade:

1. Remove the `metrics` container and its volumes from your Valkey StatefulSet.
2. Delete the `valkey-admin-orchestrator-key` Secret. The server makes a new key for each collector.
3. Apply the new `app.yaml`, with a collector file and the Secret with the collector passwords.

`DEPLOYMENT_MODE=K8` still works as an old name for `Web`, with a warning.

## OpenTelemetry export

To push metrics to an OpenTelemetry Collector, set these variables on the app container. `app.yaml` has them as comments:

```yaml
            - name: METRICS_OTEL_ENABLED
              value: "true"
            - name: OTEL_EXPORTER_OTLP_ENDPOINT
              value: http://otel-collector.observability.svc.cluster.local:4318
```

The server passes its environment to every collector. If you set `POD_NAME` and `POD_NAMESPACE` on the app container, every collector reports the pod of the server, not a Valkey pod. See [OpenTelemetry Export](/features/otel-export/).
