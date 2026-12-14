---
title: Metrics
description: Configuration for the apps/metrics process
---

The `apps/metrics` process is a small Node.js sampler. Each instance is responsible for exactly one Valkey node (or one cluster, when run standalone): it opens a connection, runs the collectors defined in its config, writes NDJSON output to disk, exposes an HTTP API the server consumes, and registers itself with the Valkey Admin server's `/orchestrator/register` endpoint at startup. Registration is authenticated, see [`ORCHESTRATOR_KEY`](#orchestrator_key).

The metrics process is unusual in that it has **two** sources of configuration that layer on top of each other:

1. **`config.yml`** — the canonical source for collector definitions, retention rules, server defaults, and logging defaults.
2. **Environment variables** — used to inject per-instance details (which Valkey to talk to, where to register) and to override a handful of YAML fields at load time.

The sections below walk through both sources in the order they get applied.

## The `config.yml` File

When the metrics process starts it loads `apps/metrics/config.yml` (or the file at `CONFIG_PATH` if set), parses it with YAML, and merges it on top of these defaults:

```yaml
backend:
  ping_interval: 10000
server:
  port: 0
  data_dir: /app/data
collector:
  batch_ms: 60000
  batch_max: 500
epics: []
```

Each entry in `epics` is also merged with per-epic defaults of `data_retention_mb: 10` and `data_retention_days: 30`.

After the YAML is parsed, a small set of environment variables is allowed to override specific fields — see "YAML Overrides" below. Everything else in the YAML stays as written.

## Per-Epic Settings

Each entry in the `epics` array describes one collection stream. The fields below apply to every epic; the `monitor` epic adds a few extras for sampling behavior.

### Common fields

| Field | Description | Default |
|-------|-------------|---------|
| `name` | The epic's only identifier. It selects the collector implementation, prefixes the NDJSON files written under `DATA_DIR`, and labels the epic in logs and the orchestrator registry. One of `memory`, `cpu`, `slowlog_len`, `commandlog_slow`, `commandlog_large_request`, `commandlog_large_reply`, `monitor`. | required |
| `poll_ms` | How often (ms) the collector runs. An integer from `1000` to `3600000`. | varies per epic |
| `data_retention_mb` | Max disk space (MB) this epic's NDJSON files may use. Oldest files are evicted when the budget is exceeded. | `10` |
| `data_retention_days` | Files older than this are deleted during the daily cleanup sweep. Age is measured from the file's creation time, or from its last write where the filesystem does not record creation time, as in Docker. | `30` |

Names must match `^[a-z0-9_]+$`; the metrics process refuses to start on anything else, because the name becomes part of a file path. An epic whose name is not one of the values above collects nothing and is dropped at load with an error logged.

An epic whose `poll_ms` is not an integer from `1000` to `3600000` is also dropped at load with an error logged. These are the same bounds that `POST /update-config` uses. A smaller value, such as `0`, would make the collector poll in a tight loop.

The `Default` column shows the **fallback defaults applied by the YAML merge**. `apps/metrics/config.yml` overrides these with lower values per epic (3–15 MB, 5 days). See the file itself for the full per-epic configuration.

### Keeping more history

The dashboard's CPU and memory charts can show up to 30 days, but only as far back as the `memory` and `cpu` epics keep data. With the shipped values, the disk budget fills before the 5-day limit, so each node keeps about a day of history.

To keep more, raise **both** `data_retention_days` and `data_retention_mb` on the `memory` and `cpu` epics, since files are removed by whichever limit is reached first. The disk budget is enforced in files of up to 10 MB, and each day starts a new file, so at the default `poll_ms` of `5000` allow about 20 MB per day for `memory` and 10 MB per day for `cpu`, plus 20 MB of headroom:

| Days kept | `memory` `data_retention_mb` | `cpu` `data_retention_mb` |
|-----------|------------------------------|---------------------------|
| 7 | `160` | `90` |
| 30 | `620` | `320` |

Restart the metrics process for the new values to take effect.

### Monitor-only fields

These apply only to the epic named `monitor` and control the `MONITOR`-based hot keys sampling cycle:

| Field | Description | Default |
|-------|-------------|---------------------------|
| `monitoringDuration` | How long each sampling run captures commands (ms). | `10000` |
| `monitoringInterval` | Pause between sampling runs (ms). | `10000` |
| `maxCommandsPerRun` | Hard cap on commands captured per cycle. Cycle ends early when reached. | `1000000` |
| `cutoffFrequency` | Minimum access count for a key to appear in results. | `100` |

## Collector for a Cluster or a Standalone Node

:::note[Collection only]
The server starts collectors in this mode from the [collector file](/configuration/collectors/). In this version, no page shows their data yet.
:::

When `VALKEY_ADMIN_COLLECTOR_NAME` is set, one collector process covers a whole cluster or one standalone node. It reads the `VALKEY_ADMIN_COLLECTOR_*` variables below in place of the `VALKEY_*` variables. The server sets them from one entry of the collector file. The collector:

- Opens one client with the collector account. For a cluster seed, the client is a cluster client.
- Reads `CLUSTER SHARDS` once for each shortest `poll_ms`, and collects the primaries that serve slots and are `online`. A failover, scale-out or scale-in needs no restart. A node that is out of the targets for 60 s is removed, and its files stay until retention deletes them. For a standalone seed, it reads `INFO server` and collects the seed only.
- Sends one `INFO` for each epic to each collected node. With the default settings, each primary gets 2 `INFO` calls for each 5 s, and one node gets 1 `CLUSTER SHARDS`.
- Writes the data of each node to `DATA_DIR/<nodeId>/`. `<nodeId>` is the node address, `<host>-<port>` with each other character changed to `-`.
- Serves the data of each node under `/nodes/<nodeId>/`, and the topology at `/topology`.
- Runs one shared MONITOR run on all collected nodes. `POST /monitor/start` and `POST /monitor/stop` take the Valkey user name of the user who starts or stops it, and `GET /monitor` shows who started and stopped the last run, and when. Each run opens a new MONITOR connection to each node with the collector account, and repeats every `monitoringInterval` until a user stops it.
- Runs the access check for one user connection: `POST /bind` finds the client name of the user's client on the collected nodes, and `POST /access` checks the commands of a page with `ACL DRYRUN`, and the key rules with `ACL GETUSER`. The client name is sent only in the request body. The reply has no client name and no password hash.
- Registers with the subject `collector:<name>`.

| Variable | Value |
|----------|-------|
| `VALKEY_ADMIN_COLLECTOR_NAME` | The collector name from the collector file |
| `VALKEY_ADMIN_COLLECTOR_SEED_HOST`, `VALKEY_ADMIN_COLLECTOR_SEED_PORT` | The seed node |
| `VALKEY_ADMIN_COLLECTOR_AUTH_TYPE` | `password`, `iam` or `gcp-iam` |
| `VALKEY_ADMIN_COLLECTOR_USERNAME`, `VALKEY_ADMIN_COLLECTOR_PASSWORD` | The collector account |
| `VALKEY_ADMIN_COLLECTOR_AWS_REGION`, `VALKEY_ADMIN_COLLECTOR_REPLICATION_GROUP_ID` | For `iam` |
| `VALKEY_ADMIN_COLLECTOR_TLS`, `VALKEY_ADMIN_COLLECTOR_VERIFY_CERT` | `true` or `false`. The CA comes from `VALKEY_CA_CERT_PATH`. |

The client uses a request timeout of 2 s and the client name `valkey_admin_collector_<name>`.

Before it opens the client, the collector sends `AUTH` to the seed. When Valkey rejects the account, the collector exits with code 78, and the server tries again in 60 s. `VALKEY_ADMIN_COLLECTOR_SETTINGS` holds the `settings` block of the collector file as JSON. The collector removes `VALKEY_ADMIN_COLLECTOR_PASSWORD` and `ORCHESTRATOR_KEY` from its environment after it reads them.

## Connecting to Valkey

Connection details come **only** from environment variables. The YAML never carries them, because in the default deployment the server injects them when it spawns a metrics child.

### `VALKEY_HOST`

Host of the Valkey node this metrics process will sample. Required.

### `VALKEY_PORT`

Port of the Valkey node. Required.

### `VALKEY_USERNAME`

Username for password or IAM authentication.

### `VALKEY_PASSWORD`

Password for password authentication. Ignored when `VALKEY_AUTH_TYPE=iam`.

### `VALKEY_TLS`

Enable TLS. Compared as the literal string `"true"`.

- **Default:** `false`

### `VALKEY_VERIFY_CERT`

Verify the TLS server certificate. When TLS is enabled and this is `"false"`, certificate verification is skipped — useful for development against self-signed certs, but not for production.

### `VALKEY_CA_CERT_PATH`

Filesystem path to a PEM CA certificate used to verify the Valkey server's TLS certificate — for both the Glide client and the iovalkey MONITOR stream. Only consulted when `VALKEY_TLS=true` and verification is enabled. Glide performs TLS in its Rust core, so a private CA must be supplied this way rather than via Node's trust store or `NODE_EXTRA_CA_CERTS`.

### `VALKEY_AUTH_TYPE`

Selects the credentials provider.

- **`"iam"`** — use AWS ElastiCache IAM authentication. Glide signs the token for the collector's client, and `signElastiCacheIamToken` in `valkey-common` signs it for the MONITOR stream. Requires `VALKEY_USERNAME`, `VALKEY_AWS_REGION`, and `VALKEY_REPLICATION_GROUP_ID`. Requires `VALKEY_TLS=true` with verification on; startup fails otherwise.
- **`"gcp-iam"`** — use GCP Memorystore for Valkey IAM authentication. Mints a short-lived OAuth2 access token from Application Default Credentials and rotates it before expiry. Authenticates as the `default` user — the only username Memorystore supports — so `VALKEY_USERNAME` is ignored. Requires TLS with certificate verification and a CA file: `VALKEY_TLS=true`, `VALKEY_VERIFY_CERT` must not be `"false"`, and `VALKEY_CA_CERT_PATH` must be set (the general verification opt-out does not apply to `gcp-iam`). Startup fails otherwise, since the IAM token is a bearer credential that must reach only your instance. The server passes its own `VALKEY_CA_CERT_PATH` to the collectors it spawns.
- **anything else** — password authentication using `VALKEY_USERNAME` / `VALKEY_PASSWORD`.

### `VALKEY_AWS_REGION`

AWS region used by the IAM credentials provider.

### `VALKEY_REPLICATION_GROUP_ID`

ElastiCache replication group / cluster name used as the IAM `clusterName`.

## Talking Back to the Server

Each metrics process needs to identify itself and tell the Valkey Admin server where to reach it. Two pairs of variables handle this: one pair for the **callback target** (where the server lives), and one pair for the **advertised address** (where the metrics HTTP server can be reached from the server's perspective).

The split matters in container deployments. The metrics process might bind on `0.0.0.0` inside a pod, but the address it should advertise to the orchestrator is the pod IP or service name — not the bind address.

### `SERVER_HOST`

Host of the Valkey Admin server this process should call to register.

- **Default:** `localhost`

### `SERVER_PORT`

Port of the Valkey Admin server.

- **Default:** `8080`

### `METRICS_BIND_HOST`

Network interface the metrics HTTP server binds to. Keep it on loopback unless the server must reach the collector from another host. The Kubernetes sidecar is the only such case, and its manifests set `0.0.0.0`.

Every route except `GET /health` needs a signed request from the server, and a `Host` header that names a loopback address and the collector's port. See [Collector authentication](/configuration/server/#collector-authentication).

- **Default:** `127.0.0.1`, both for a collector that the server spawns and for a collector that starts on its own

### `METRICS_ADVERTISE_HOST`

Host the metrics process advertises to the server in its registration payload — this is the host the orchestrator will actually dial back. Use it to bridge bind-vs-advertise differences in containers.

Outside Kubernetes the collector runs as a loopback child of the server, which pins the advertised host to loopback and rejects a registration naming any other host with `400`. Set a non-loopback value here only in the Kubernetes sidecar case, where the advertised address is the pod IP or service name. See [Collector authentication](/configuration/server/#collector-authentication).

- **Default:** falls back to `METRICS_HOST`, then `127.0.0.1`

### `METRICS_HOST`

Legacy alias for `METRICS_ADVERTISE_HOST`. Kept for backward compatibility; new deployments should prefer `METRICS_ADVERTISE_HOST`.

### `METRICS_ADVERTISE_PORT`

Port advertised to the server. If unset, the process advertises the actual port assigned by `app.listen()`. This is what makes `PORT=0` work — the OS picks a free port and the process tells the server which one.

### `ORCHESTRATOR_KEY`

Key material used to sign the `register` and `ping` requests, and to verify the requests that the server sends to the collector. Registration is authenticated, so a collector cannot advertise itself without it.

When the Valkey Admin server spawns this process — Electron, Web, and Docker deployments — it generates a key for this collector alone and injects it, so there is nothing to configure.

Each request carries an HMAC-SHA256 tag over the node id, the advertised URI, and a timestamp, sent in an `X-Orchestrator-Auth` header. Because the advertised URI is part of what is signed, a credential captured off the wire cannot be reused to advertise a different address.

Starting without this variable is fatal by design: the process logs one error and exits rather than sending requests that can only be refused.

- **Default:** unset; supplied by the spawning server
- **Read in:** `apps/metrics/src/utils/orchestrator-auth.js`

Rejections are reported with the server's reason, which distinguishes the common causes:

| Log line | Cause |
|---|---|
| `Register failed: 401 Unauthorized` | Wrong or missing key, or the server has no entry for this node id |
| `Register failed: 400 Invalid metricsServerUri` | Signed correctly, but the advertised URI is not a usable `http`/`https` address, check `METRICS_ADVERTISE_HOST` and `METRICS_ADVERTISE_PORT` |

A ping answered with `401` triggers one re-registration attempt, which recovers a collector whose entry was pruned by the staleness sweep.


## HTTP & Storage

These three variables override the matching fields in `config.yml`. Setting any of them on the environment wins over whatever is in the YAML.

### `PORT`

TCP port the metrics HTTP server listens on. Setting `PORT=0` lets the OS assign an ephemeral port — the server uses this when spawning many metrics children, so they don't fight over fixed ports.

- **Default:** `cfg.server.port` from `config.yml` (`0` — ephemeral port picked by OS)
- **Overrides:** `cfg.server.port`

### `DATA_DIR`

Directory where NDJSON metric files are written and rotated. The server passes `<base>/<owner>/<nodeId>` here when spawning children, so each child gets its own slice of disk and each Valkey identity keeps its own history. See [`DATA_DIR` on the server](/configuration/server/#data_dir).

The files can hold key names and command arguments, values included (MONITOR). The collector creates this directory with mode `0700` and each data file with mode `0600`, whatever the umask. It also sets these modes on a directory or a file that exists from an older version.

- **Default:** `cfg.server.data_dir` from `config.yml` (`/app/data`)
- **Overrides:** `cfg.server.data_dir`

### `CONFIG_PATH`

Absolute path to the `config.yml` file. When set, the metrics process loads its config from this location instead of the bundled `apps/metrics/config.yml`. A server-spawned child gets the settings file of its Valkey identity, `<DATA_DIR>/<owner>/config.yml`, which the server copies once from its own `CONFIG_PATH` (or the bundled file). The Electron build points the server's `CONFIG_PATH` at a config file packaged inside the app bundle.

`POST /update-config` writes tuning changes back into this file. Mounting it read-only or serving it from a ConfigMap is supported — updates then apply to the running process only and report `"persisted": false`.

## Collector Tuning

These also override fields under `collector` in `config.yml`. Use them to change batch behavior without editing the YAML.

### `BATCH_MS`

How often (in milliseconds) the collector flushes a batch of samples.

- **Overrides:** `collector.batch_ms`

### `BATCH_MAX`

Maximum number of samples in a single batch. The collector flushes whichever comes first — `BATCH_MS` or `BATCH_MAX`.

- **Overrides:** `collector.batch_max`

## OpenTelemetry Export

These variables turn on the OTLP export of memory, keyspace and CPU metrics. See [OpenTelemetry Export](/features/otel-export/) for the metric list, the resource attributes and the limitations.

### `METRICS_OTEL_ENABLED`

Turns on OTLP export. Export is on only for the literal string `"true"`. With any other value, the metrics process creates nothing for OpenTelemetry and sends no OTLP request. If the value is set to something other than `"true"` or `"false"`, for example `True` or `1`, the process logs one warning at startup, so you can see why no metrics arrive.

The standard `OTEL_SDK_DISABLED=true` turns export off even when `METRICS_OTEL_ENABLED` is `"true"`. Its value is read in any letter case, as the OpenTelemetry SDK reads it.

- **Default:** unset (export off)
- **Read in:** `apps/metrics/src/otel/exporter.js`

The export interval is the `poll_ms` of the `memory` epic, or of the `cpu` epic if there is no `memory` epic. If the config has neither, export does not start and the process logs a warning. If the OpenTelemetry SDK cannot start, the process logs an error, turns export off and continues to collect.

### `OTEL_EXPORTER_OTLP_ENDPOINT`

Base URL of the OTLP/HTTP receiver, for example `http://otel-collector:4318`. The process sends to `<endpoint>/v1/metrics`.

- **Default:** `http://localhost:4318`

### Other `OTEL_*` variables

The OpenTelemetry SDK reads these standard variables:

| Variable | Use |
|----------|-----|
| `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | Full metrics URL. Used as given, with no `/v1/metrics` added. Wins over `OTEL_EXPORTER_OTLP_ENDPOINT`. |
| `OTEL_EXPORTER_OTLP_HEADERS` | Request headers as `key=value` pairs separated by commas, for example `authorization=Bearer <token>`. The values are not written to the log. |
| `OTEL_EXPORTER_OTLP_TIMEOUT` | Request timeout in milliseconds. |
| `OTEL_EXPORTER_OTLP_CERTIFICATE` | Path to a PEM CA certificate for an `https` endpoint with a private CA. |
| `OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE`, `OTEL_EXPORTER_OTLP_CLIENT_KEY` | Client certificate and key for mTLS. |
| `OTEL_RESOURCE_ATTRIBUTES` | Extra resource attributes, for example `service.namespace=prod-cache`. It cannot change `service.name` or `service.instance.id`. |
| `OTEL_SDK_DISABLED` | `true` turns export off. See [`METRICS_OTEL_ENABLED`](#metrics_otel_enabled). |

Valkey Admin passes these variables to the SDK unchanged and does not test how the SDK uses them. The exception is `OTEL_SDK_DISABLED`, which Valkey Admin reads itself.

These variables have no effect:

- `OTEL_EXPORTER_OTLP_PROTOCOL`: the protocol is always OTLP over HTTP with protobuf.
- `OTEL_METRIC_EXPORT_INTERVAL` and `OTEL_METRIC_EXPORT_TIMEOUT`: the interval comes from `poll_ms`.
- `OTEL_SERVICE_NAME`: `service.name` is always `valkey`.

Export errors are logged with the `[otel]` prefix, at most once a minute with a count of the errors in between. Collection and the NDJSON files are not affected. On shutdown, the process waits at most 2 seconds for the last export.

## Logging & Debug

### `LOG_LEVEL`

Logger verbosity. Accepted values are the standard `debug` / `info` / `warn` / `error` set; the default is `info`.

If unset, the metrics process inherits `logging.level` from `config.yml`. The environment variable wins when both are set.

### `LOG_FORMAT`

Logger output format.

- **`"pretty"`** — human-readable output (default)
- **`"json"`** — structured JSON lines, intended for log aggregators

If unset, inherits `logging.format` from `config.yml`.

### `DEBUG_METRICS`

When `"1"`, enables verbose metric debug logging in `fetchers.js` and prints the loaded config at startup. Set to `"0"` to disable.

If unset, inherits the boolean `debug_metrics` from `config.yml`. This is the variable to flip when you need to see what the collector is actually doing.
