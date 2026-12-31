# Kubernetes example

These manifests run Valkey Admin in Kubernetes as one pod, with a sample Valkey cluster.

- **`app.yaml`**: the Valkey Admin Deployment (one replica), its Service and a PersistentVolumeClaim for the metrics history. The server starts one metrics collector for each entry of the collector file, inside the same pod.
- **`collectors-configmap.yaml`**: the collector file, with one entry for the sample cluster.
- **`valkey-statefulset.yaml`**: a sample Valkey cluster of 3 primaries, for local testing only. The default user has no password and protected-mode is off.
- **`e2e.sh`**: an end-to-end test on kind. It builds the image, applies these manifests and checks the result.

The full guide is [Kubernetes Deployment](https://valkey-admin.valkey.io/deployment/kubernetes/).

## Quick start on kind

These steps use [kind](https://kind.sigs.k8s.io/). Add `KIND_EXPERIMENTAL_PROVIDER=podman` for Podman.

1. Create the cluster and the namespace:

   ```bash
   kind create cluster --name valkey-admin
   kubectl create namespace valkey
   ```

2. Build the image from the repository root, and load it:

   ```bash
   docker build -f docker/Dockerfile.app -t valkey-admin-app:test .
   kind load docker-image valkey-admin-app:test --name valkey-admin
   ```

3. Start the sample Valkey cluster, and form it:

   ```bash
   kubectl apply -f examples/k8s/valkey-statefulset.yaml
   kubectl rollout status statefulset/valkey -n valkey
   kubectl exec -n valkey valkey-0 -- valkey-cli --cluster create \
     valkey-0.valkey-headless.valkey.svc.cluster.local:6379 \
     valkey-1.valkey-headless.valkey.svc.cluster.local:6379 \
     valkey-2.valkey-headless.valkey.svc.cluster.local:6379 --cluster-yes
   ```

4. Create the collector account on every node, and its Secret. Do not commit the password:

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
   kubectl create secret generic valkey-admin-collectors -n valkey --from-literal=prod="$PASSWORD"
   ```

   The sample nodes keep this account in memory only. Run the loop again after a Valkey pod restarts.

5. Apply the collector file and the app:

   ```bash
   kubectl apply -f examples/k8s/collectors-configmap.yaml
   kubectl apply -f examples/k8s/app.yaml
   kubectl rollout status deployment/valkey-admin-app -n valkey
   kubectl logs -n valkey deploy/valkey-admin-app | grep "Collector prod"
   ```

   The log shows `Collector prod registered`.

6. Open the UI:

   ```bash
   kubectl port-forward -n valkey svc/valkey-admin-app 8080:8080
   ```

   Open `http://localhost:8080`, and connect to `valkey-0.valkey-headless.valkey.svc.cluster.local:6379`.

## End-to-end test

```bash
sh examples/k8s/e2e.sh
```

The script creates its own kind cluster (`valkey-admin-e2e`), runs every check, prints the memory of the app pod, and deletes the cluster. It needs `kind`, `kubectl`, `openssl`, and `docker` or `podman`.

| Variable | Effect |
|---|---|
| `KIND_EXPERIMENTAL_PROVIDER=podman` | Use Podman |
| `SKIP_BUILD=1` | Use the `valkey-admin-app:test` image that is already built |
| `KEEP_CLUSTER=1` | Keep the kind cluster after the run |
| `KIND_CLUSTER=<name>` | Use another kind cluster name |
