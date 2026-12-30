---
title: Troubleshooting
description: Common issues and solutions for Valkey Admin
---

## The desktop app quits at startup

The desktop app quits when its server cannot start, and when its server stops while the app runs. Then the window cannot connect to another process on the server's port. The app shows no message, so read the server log to find the reason. Start the app from a terminal, and read the last lines:

```sh
# macOS
"/Applications/Valkey Admin.app/Contents/MacOS/Valkey Admin"

# Linux (AppImage)
./Valkey-Admin.AppImage
```

**`Could not listen on 127.0.0.1:8080: EADDRINUSE`.** Another process holds the port. The desktop app always runs its server on `127.0.0.1:8080`, and it cannot use another port. A program that uses port 8080 can cause this, for example a Valkey Admin Docker container started with `-p 8080:8080`.

**Fix:** Find the process that holds the port, and stop it or move it to another port. Then start the app again.

1. Check if the port is held. These commands do not need `sudo`:
   - macOS: `netstat -anv -p tcp | grep '\.8080 .*LISTEN'`
   - Linux: `ss -ltn 'sport = :8080'`
2. Find the process: `sudo lsof -nP -iTCP:8080 -sTCP:LISTEN`. Without `sudo`, `lsof` does not show the processes of other users, so an empty result does not prove that the port is free.

**`The collector file … is not valid`.** The server checks the collector file before it listens. Correct the file, and start the app again. The message names the entry and the field. See [Collectors](/configuration/collectors/).

---

## Valkey Admin is crashing or unresponsive with a large cluster

Valkey Admin runs one collector process for each entry of the collector file, in the same container as the server. A collector of a large cluster, or a long MONITOR run on a busy cluster, needs more memory. If the container does not have enough memory, the app is killed (OOM) and becomes unresponsive.

**Fix:** Refer to the [Resource Sizing](/deployment/resource-sizing/) page, measure the collector of your largest cluster, and give the container that memory.

---

## The dashboard or Activity shows "Metrics collection is not configured for this cluster or node"

The server has no collector file, or no entry in it covers this cluster or node.

**Fix:** Add an entry to the [collector file](/configuration/collectors/) and restart the server. Earlier versions started collectors from `VALKEY_HOST` and the other `VALKEY_*` variables; the server no longer reads them and logs a warning when they are set.

---

## The page shows "This connection is not part of a cluster or node with metrics collection"

A collector exists, but it did not bind this connection when it connected. Common causes:

- The collector covers another cluster, or another standalone node. A standalone connection binds by the node's `run_id`, so a replica of the seed does not bind.
- The collector was still starting or restarting when you connected, or the node restarted between the collector's topology reads. In the first minute after a collector starts, the server waits up to 10 s for it. After that, and for a collector that restarts, the server does not wait.
- The collector was in `error` when you connected, for example because of a wrong password for the collector account.
- Your connection runs as another Valkey user than the one you typed. With no password, a connection runs as `default`.

**Fix:** Check the server log for the collector state (`Collector <name> is ready`), then connect again. Each connect of a connection that has no collector tries the binding again.

---

## The page shows "Metrics collection is starting"

The collector that bound the connection is starting again or is in `error`, for example after a restart of the collector. The page tries again. A collector that was in `error` when you connected gives "not part of a cluster or node with metrics collection" in place of this message. A collector in `error` failed AUTH on the seed, or its password source cannot be read: the server log has one line with the reason, and the server tries again every 60 s.

**Fix:** Check the collector account and the password source in the collector file. See [How collectors run](/configuration/collectors/#how-collectors-run).

---

## The page shows "Your Valkey user … does not have the privileges for this data"

The access check ran `ACL DRYRUN` for your Valkey user, and one node denied a command of the page. The message names the node and the command. Big keys, hot keys from hot slots and hot keys from MONITOR also need read access to all keys (`~*` or `%R~*`). For them, the message says "The user needs read access to all keys (~* or %R~*) for this data". They are denied for a user with ACL selectors.

**Fix:** Give your Valkey user the missing permission on every node, or use another user. The page checks again every 30 s (`VALKEY_ADMIN_ACCESS_RECHECK_MS`).

---

## The page shows "Valkey Admin could not check your privileges on …"

A node did not answer the access check within 2 s, or the collector does not collect the node of the page yet (for example a new primary). The page checks again at the next interval. After a scale-out, a new primary can take up to 60 s; see [Limitations](/reference/limitations/).

---

## I enabled cluster slot stats and an LFU eviction policy but Valkey Admin still prompts me to start monitoring

Valkey Admin checks your cluster's eviction policy and slot stats configuration at connection time, not continuously. If you enabled `allkeys-lfu` or `cluster-slot-stats-enabled` after connecting, Valkey Admin won't detect the change. This also applies in the reverse direction.

**Fix:** Delete your cluster connection(s) in Valkey Admin and reconnect. The new connection will pick up the updated configuration.

---

## I am unable to enable cluster slot stats on Valkey

This option requires Valkey 8.0 or later, which introduced `cluster-slot-stats-enabled`. On older versions, Valkey Admin will offer monitor-based detection instead.

---

## Monitor or Command Logs show an error banner

If the Monitor or Command Log features display an error in the Activity view after the access check passed, the collector was unable to execute the required command on a node. Common causes:

- The Valkey instance does not support the command (e.g., `MONITOR` is disabled or `COMMANDLOG` requires Valkey 8.1+)
- The collector account does not have permission to run the command (see [Collector account](/configuration/collectors/#collector-account))
- The node became unreachable

The error message in the banner indicates the specific failure. If the command is unsupported by the server, the error will persist until the server version or ACL is updated.

---

## Key sampling numbers differ between views

The key browser and the distribution chart use separate sampling passes, so their counts won't always match exactly. This is expected behavior with sampled data — each view samples independently and may pick up a slightly different cross-section of the keyspace.

---

## Saving a list shows "The list changed after it was loaded"

Another client changed the list after the Key Browser showed the elements that you edited. An element that you edited or deleted now holds a different value, an element that you deleted now holds binary data, or the list got shorter than one of the indexes. The indexes no longer name the rows that you picked, so the server saved nothing. If an element that you edited now holds binary data, the error is "Elements at index … hold binary data and cannot be edited as text" instead.

**Fix:** Reload the key and make the edit again. If other clients write to the list continuously, for example a queue, stop those clients first, then reload the key and edit it. Commands in **Send Command** do not have this check: `LSET` writes by index, so it can overwrite another row if the list changes, and `LREM` removes by value, so with duplicate values it can remove another row than the one you picked. See [Saving List Edits](/features/key-browser/#saving-list-edits).

---

## Connection rejected: `Invalid Database_Index: must be a non-negative integer`

The server rejected the connection because the `db` field on the connection payload wasn't a non-negative integer. This typically means a hand-edited or programmatically built payload sent something like `db: -1`, `db: 1.5`, `db: NaN`, `db: "0"`, or `db: null`. Valid values are `0`, `1`, `2`, … up to `databases - 1`.

**Fix:** Set `db` to a non-negative integer and reconnect. The metrics process applies the same rule to its `VALKEY_DB` environment variable, where invalid values cause the process to exit with code `1`. See [Database Index](/configuration/shared/#database-index) and [`VALKEY_DB`](/configuration/metrics/#valkey_db) for the contract.

---

## Connection rejected: `Database_Index N is out of range: this server has databases = M (valid range 0..M-1)`

The supplied `db` is at or beyond the target server's configured database count. Valkey's `databases` config defaults to `16` (giving `0..15`), but operators can lower or raise it. The server reads this value via `CONFIG GET databases` on the probe client before binding the requested database, so the bound depends on what the server is actually configured for, not a fixed constant.

**Fix:** Pick a `db` within `[0, databases - 1]`. To check or change the server's bound, run `CONFIG GET databases` against the target node, and `CONFIG SET databases <N>` (or update `valkey.conf` / `redis.conf` and restart) if you need more logical databases. Note that ElastiCache and other managed services may not allow changing `databases`, in which case you must stay within the operator-set limit.

---

## Connection rejected: `Database_Index N is out of range: this cluster has cluster-databases = M (valid range 0..M-1)`

The cluster variant of the error above. Valkey 9.0+ clusters configure their logical database count via `cluster-databases` (falling back to `databases` when unset), and the requested `db` is at or beyond that count.

**Fix:** Pick a `db` within `[0, cluster-databases - 1]`, or raise `--cluster-databases <n>` on every cluster node.

---

## Connection rejected: `Database_Index N is not enabled on this server (it rejected SELECT N)`

The server refused the `SELECT` issued during the connection handshake for the requested database, and the proactive range check couldn't run beforehand — typically because `CONFIG GET` is denied to the connecting user (e.g. by ACL), so the app couldn't learn the server's configured count.

**Fix:** Run `CONFIG GET databases` (or `cluster-databases` for Valkey 9+ clusters) against the server with a sufficiently privileged user to see its configured count, then choose a database index below it.

---

## Connection rejected: `Cluster server version V does not support a non-zero Database_Index`

The connection target is a cluster running a Valkey/Redis server below `9.0.0`, and the request asked for a non-zero `db`. Multi-database cluster mode is a Valkey 9.0.0+ feature; older cluster servers only support `db: 0`.

**Fix:** Either upgrade the cluster to Valkey 9.0.0 or later, or set `db: 0` for that connection. Standalone connections to the same server version are unaffected — only cluster mode is gated, because cluster servers below 9.0.0 don't expose multiple logical databases at all. See [Database Index](/configuration/shared/#database-index) for the full version contract.

---

## The UI loads but never connects, and the server log says `WebSocket upgrade refused: Host "…" is not a local name`

You reach the UI under a DNS name (a Kubernetes Service or Ingress, a reverse proxy, a LAN hostname) and the server has no `VALKEY_ADMIN_ALLOWED_WS_ORIGINS`. In Web mode with no allowlist, the server accepts a WebSocket only when the `Host` header is `localhost`, a `*.localhost` name or an IP address. Any other name is refused with `403`, because that is the shape of a DNS rebinding attack: a page on the attacker's domain points that domain at `127.0.0.1` and opens a WebSocket to the local server. `kubectl port-forward` and `docker run -p 127.0.0.1:8080:8080` use `localhost`, so they are not affected.

**Fix:** Set `VALKEY_ADMIN_ALLOWED_WS_ORIGINS` to the origin users load the UI from. The log line prints the exact value, for example:

```
WebSocket upgrade refused: Host "valkey-admin.example.com" is not a local name. Set VALKEY_ADMIN_ALLOWED_WS_ORIGINS=https://valkey-admin.example.com to allow it, or VALKEY_ADMIN_ALLOW_ANY_HOST=true to turn this check off.
```

For Kubernetes, add the variable to the app container in your manifest (`examples/k8s/app.yaml` has a commented example). For Docker, pass `-e VALKEY_ADMIN_ALLOWED_WS_ORIGINS=…`. If you cannot list the origins, for example behind an authenticating proxy that serves the UI under many names, `VALKEY_ADMIN_ALLOW_ANY_HOST=true` turns the check off; the server then warns at startup. See [`VALKEY_ADMIN_ALLOWED_WS_ORIGINS`](/configuration/server/#valkey_admin_allowed_ws_origins).

---

## Connection rejected: `GCP IAM authentication requires VALKEY_CA_CERT_PATH`

A `gcp-iam` connection was requested and the server has no `VALKEY_CA_CERT_PATH`. The server mints an access token from its own Google Cloud identity and sends it as the AUTH password to the host you entered. That token is a bearer credential with the `cloud-platform` scope. The CA file is what limits where it can go: Valkey Admin uses that file as the only trust root, so the token can reach only a server with a certificate from your Memorystore CA. Without the file, any host with a publicly trusted certificate would receive it.

If the preconfigured connection (`VALKEY_AUTH_TYPE=gcp-iam`) has the same problem, the server logs `Cannot start the preconfigured connection: GCP IAM authentication requires VALKEY_CA_CERT_PATH …` and exits.

**Fix:** Download the instance's server CA (Memorystore's per-instance and shared CA modes require this for any client) and point `VALKEY_CA_CERT_PATH` at the file. In Kubernetes, mount it from a Secret. For a customer-managed CA that your system already trusts, point the variable at the same CA file. The desktop app reads the variable from the environment that launches it. See [`VALKEY_CA_CERT_PATH`](/configuration/server/#valkey_ca_cert_path) and [GCP IAM Authentication](/features/connections/#gcp-iam-authentication).

The related messages `GCP IAM authentication requires TLS` and `… requires TLS certificate verification` mean the connection has TLS off or verification off; turn both on. `AWS IAM authentication requires TLS with certificate verification` is the same rule for ElastiCache IAM.

---

## Connection rejected: `Connection id does not match the host and port`

A raw WebSocket client sent a `connectionId` that was not built from the normalized host and port of the request. The UI builds ids with `normalizeEndpoint` (host trimmed and lowercased, one trailing dot removed, port as a plain number) and never hits this. Connections saved by an earlier version are renamed on load.

**Fix:** Build the id with `buildConnectionId(normalizeEndpoint(host, port), db)` from `valkey-common`. In the UI, edit the connection and connect again.

---

## A TLS connection passes the credential check and then fails

Before every connect, the server proves the credentials with a short-lived probe connection. The probe does TLS in Node, and the working connection does TLS in Glide's Rust core. Both check the certificate chain and the host name against the same roots: the `VALKEY_CA_CERT_PATH` file when it is set, or else the OS trust store. In rare cases the two TLS stacks still disagree about one certificate. The probe then passes, and the working connection fails with a TLS or timeout error.

**Fix:** Make sure the server certificate names the host you entered and is valid for server authentication. Make sure the CA certificate is marked as a CA and can sign certificates. Set `VALKEY_CA_CERT_PATH` to that CA. The probe uses Node's TLS because a rejected Glide client keeps retrying AUTH ([valkey-glide#3352](https://github.com/valkey-io/valkey-glide/issues/3352)).

---

## The log says `[otel] PeriodicExportingMetricReader: metrics export timed out` or `metrics export failed`

A metrics collector could not deliver its OpenTelemetry export. Collection, the dashboard and the NDJSON files are not affected. Each collector logs the first error, then at most one line a minute with the count of errors in between.

- `timed out` means that no export finished in time. The endpoint did not answer, it closed the connection, or it throttled the export (HTTP `429`, `502`, `503` or `504`). The SDK retries a throttled or dropped export until the timeout, so these causes usually show as `timed out`. When the retries end before the timeout, the line says `failed` instead.
- `failed (error OTLPExporterError: Unauthorized)` or another status means that the endpoint refused the export.

**Fix:** Check that the OTel Collector runs and that `OTEL_EXPORTER_OTLP_ENDPOINT` is the base URL of its OTLP/HTTP receiver (port `4318`), with no `/v1/metrics` at the end. If the Collector runs, look in its log for a throttled or dropped request, for example from a full queue or a `memory_limiter` processor. For a refused export, check `OTEL_EXPORTER_OTLP_HEADERS`. For an `https` endpoint with a private CA, set `OTEL_EXPORTER_OTLP_CERTIFICATE`. See [OpenTelemetry Export](/features/otel-export/).

---

For a list of capabilities and operational caveats that aren't bugs (no built-in auth, no RBAC, mTLS, ElastiCache Serverless, etc.), see [Known Limitations](/reference/limitations/).
