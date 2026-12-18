---
title: Collectors
description: The collector file, which defines the metrics collectors that Valkey Admin runs
---

A collector is one process that collects metrics from one Valkey cluster or one standalone node, with one dedicated Valkey account. The operator defines the collectors in one YAML file, the collector file. All users share the collectors. Each user sees their data only after an access check with that user's own Valkey account (see [Access check](#access-check)).

The collector features are the dashboard history (CPU and memory), the node dashboard data, hot keys, big keys, command logs, MONITOR and [OTel export](/features/otel-export/). With no collector file, these features show "Metrics collection is not configured". The other features (keys, Send Command, cluster topology) do not need a collector.

## File location

| Mode | Path |
|------|------|
| Docker and Kubernetes | The path in `VALKEY_ADMIN_COLLECTORS_FILE`, for example `/etc/valkey-admin/collectors.yml` |
| Desktop (Electron) | `<userData>/collectors.yml`, or the path in `VALKEY_ADMIN_COLLECTORS_FILE` when it is set. `<userData>` is `~/Library/Application Support/Valkey Admin` on macOS, `%APPDATA%\Valkey Admin` on Windows, and `~/.config/Valkey Admin` on Linux. |

With no file, no collector runs.

## Format

```yaml
collectors:
  - name: prod
    seed: { host: valkey-prod.internal, port: 6379 }
    tls: { enabled: true, verify: true }
    auth:
      type: password
      username: va_collector
      passwordFile: /run/secrets/va-collector-prod
    settings:
      databases: [0, 1]
      epics:
        memory: { poll_ms: 5000, data_retention_mb: 15, data_retention_days: 5 }
        monitor: { monitoringDuration: 10000, monitoringInterval: 10000, maxCommandsPerRun: 1000000, maxRunMs: 900000 }
        bigkeys: { poll_ms: 600000, topN: 50 }
  - name: cache
    seed: { host: cache.example.internal, port: 6380 }
    tls: { enabled: true }
    auth: { type: iam, username: va-collector, region: us-east-1, replicationGroupId: cache-rg }
```

| Field | Required | Value |
|-------|----------|-------|
| `name` | Yes | The collector id. It must match `^[a-z0-9][a-z0-9_-]{0,62}$`, be unique in the file, and not be 40 hex characters (the form of a Valkey node id). |
| `seed.host`, `seed.port` | Yes | One node of the cluster, or the standalone node. The port is an integer from 1 to 65535. |
| `tls.enabled` | No | `true` to use TLS. Default `false`. The CA comes from `VALKEY_CA_CERT_PATH`. |
| `tls.verify` | No | `false` to skip the certificate check. Default `true`. |
| `auth.type` | Yes | `password`, `iam` or `gcp-iam` |
| `auth.username` | `iam`: yes. `password`: no | The Valkey user. With no user name, `password` auth uses the `default` user. |
| `auth.passwordFile` | `password`: one of the two | A file that holds the password, for example a Kubernetes Secret volume. A trailing newline is removed. |
| `auth.passwordEnv` | `password`: one of the two | The name of an environment variable that holds the password |
| `auth.region`, `auth.replicationGroupId` | `iam`: yes | The AWS region and the ElastiCache replication group |
| `settings.epics.<epic>` | No | Collection settings for one epic. The epics and the bounds are the same as in [Metrics: Per-Epic Settings](/configuration/metrics/#per-epic-settings). |
| `settings.databases` | No | The databases that the `bigkeys` and `hotslots` epics scan: 1 to 16 different database numbers. Default `[0]`. Each database other than 0 opens one more collector client, which is 2 more connections on each node. A connection to a database that is not in the list shows the `not-collected` state for big keys and hot keys from hot slots. Hot keys from MONITOR still show for that database, with no size and no TTL. No other database gets a collector client. |

## Collector account

Create one dedicated account on every node of each collected cluster or standalone node:

```text
ACL SETUSER va_collector on >PASSWORD resetkeys %R~* resetchannels -@all
  +ping +hello +info +client|setname +client|setinfo
  +cluster|slots +cluster|shards +cluster|slot-stats
  +commandlog|get +memory|stats +memory|usage +scan +dbsize +type +ttl +object|freq +select
  +monitor
  +client|list +acl|dryrun +acl|getuser
```

| Commands | Reason |
|----------|--------|
| `ping`, `hello`, `info`, `client\|setname`, `client\|setinfo` | Connect, and read CPU, memory and keyspace data |
| `cluster\|slots`, `cluster\|shards` | Read the topology, and follow failover and scale-out |
| `cluster\|slot-stats` | Hot keys from hot slots |
| `commandlog\|get` | Command logs |
| `memory\|stats`, `memory\|usage`, `scan`, `dbsize`, `type`, `ttl`, `object\|freq`, `select` | Node dashboard data, big keys and hot key details. `%R~*` gives read-only access to the key names, and no `GET`. The client of each database in `settings.databases` other than 0 sends `select` once, when it connects. |
| `monitor` | Hot keys from MONITOR |
| `client\|list`, `acl\|dryrun`, `acl\|getuser` | The access check of each user (below) |

- **Read only.** The account cannot read values with `GET` or change data.
- **Still privileged.** `MONITOR` shows the arguments of every command, values included. `commandlog|get`, `monitor`, `client|list`, `acl|dryrun` and `acl|getuser` are in the `@admin` and `@dangerous` categories. Keep the password in a Secret, and give the account to no person.
- **The last line is for the access check.** Without `acl|dryrun` and `acl|getuser`, the access check uses probes on the user's own connection, as for Memorystore (see [Managed services](#managed-services)).

## Access check

Users share the collectors, so Valkey Admin checks each user before it shows collector data:

1. **Binding.** When a user connects, the server gives the user's own client a random client name. The collector looks for that name in `CLIENT LIST` on the collected nodes, and checks that the connection runs as the user's Valkey user. This proves that the user connected to a node of the collector, with that user.
2. **Commands.** The collector runs `ACL DRYRUN <user> <command>` for each command of the page, on each collected node. Big keys and hot keys from hot slots also need read access to all keys (`~*` or `%R~*`) and to the database of the connection, which the collector reads with `ACL GETUSER`. ACL selectors are not supported for this check.

A page that covers the whole cluster (Activity) shows a feature only when every collected node passes. A node page (the dashboard of one node) needs only its own node. The server checks again every `VALKEY_ADMIN_ACCESS_RECHECK_MS` (default 30 s) while the page is open, and at once when the collector finds a new primary. A page that opens again within 5 s of a check gets the result of that check, with no new check. So a change of the user's ACL can take up to 5 s to show after a page reload.

Each feature shows one of these states:

| State | Page shows |
|-------|------------|
| `allowed` | The data |
| `denied` | "Your Valkey user `<user>` does not have the privileges for this data", with the missing permission and the node |
| `not-bound` | "This connection is not part of a cluster or node with metrics collection." No collector bound the connection when it connected, or the binding check failed. A collector that was in `error` or still starting when you connected also gives this state. Connect again when the collector is ready. |
| `not-configured` | "Metrics collection is not configured for this cluster or node." The collector file has no entry. |
| `not-collected` | "The collector does not scan database N." Big keys and hot keys from hot slots only: the database of the connection is not in `settings.databases`. |
| `not-ready` | "Metrics collection is starting." The collector that bound the connection is starting again or is in `error`, for example after a restart. The page tries again. |
| `check-unavailable` | "Valkey Admin cannot check your privileges for this data on this service." |
| `not-verified` | "Valkey Admin could not check your privileges on `<node>`." A node did not answer the check. The page tries again at the next check. |

**Client names.** The server gives each user connection a random client name, `valkey_admin_` and 24 hex characters, and the binding check looks for it. The server never sends it to a browser. The collector masks these names as `valkey_admin_…` in the command logs it stores, in the client name and in the command arguments, because all users who may read command logs share them. Your own `CLIENT LIST` or `CLIENT INFO` in Send Command still shows the name of your own connection, because that reply comes from Valkey.

A connection gets its collector when it connects. When no collector bound it, the next connect of the same connection tries again, also from the same tab. A collector that starts after the connection, or a node that restarts, needs a new connect. For a cluster, the new connect can change the cluster id from a server id to the collector name, and the page opens with the new id. See [Limitations](/reference/limitations/).

## Managed services

| Service | Collector account | Access check |
|---------|-------------------|--------------|
| Self-managed Valkey | Create the account above on every node. | Full check |
| Amazon ElastiCache (node-based clusters) | Create the account in an ElastiCache user group. IAM auth works (`auth.type: iam`); the user name must equal the user id. | Full check |
| Amazon ElastiCache Serverless | Not supported. It blocks `client list`, `monitor`, `commandlog`, `memory` and `object`. | – |
| Google Cloud Memorystore for Valkey | `auth.type: gcp-iam` or `password`. Memorystore blocks every `ACL` subcommand. | Probes on the user's own connection for the dashboard and command logs. Big keys, hot keys and MONITOR are `check-unavailable`. |

## Examples

Password from a Kubernetes Secret volume:

```yaml
collectors:
  - name: prod
    seed: { host: valkey-0.valkey-headless.valkey.svc.cluster.local, port: 6379 }
    auth: { type: password, username: va_collector, passwordFile: /run/secrets/valkey-admin/prod }
```

Password from an environment variable, for Docker:

```yaml
collectors:
  - name: local
    seed: { host: valkey, port: 6379 }
    auth: { type: password, username: va_collector, passwordEnv: LOCAL_COLLECTOR_PASSWORD }
```

ElastiCache with IAM:

```yaml
collectors:
  - name: cache
    seed: { host: clustercfg.cache-rg.abc123.use1.cache.amazonaws.com, port: 6379 }
    tls: { enabled: true, verify: true }
    auth: { type: iam, username: va-collector, region: us-east-1, replicationGroupId: cache-rg }
```

Memorystore with GCP IAM:

```yaml
collectors:
  - name: memorystore
    seed: { host: 10.0.0.5, port: 6379 }
    tls: { enabled: true, verify: true }
    auth: { type: gcp-iam }
```

## Rules

- **No passwords in the file.** An entry names a password file or an environment variable, never the password.
- **Password rotation.** Valkey Admin reads the password source each time it starts a collector. A running collector keeps the password that it started with, also when it reconnects to a node. A new password takes effect at the next start of the collector. To rotate a password:
  1. Add the new password to the collector account on every node, and keep the old one (`ACL SETUSER va_collector >NEW_PASSWORD`).
  2. Change the password file or the environment variable.
  3. Restart Valkey Admin.
  4. Remove the old password from the account (`ACL SETUSER va_collector <OLD_PASSWORD`).

  If you remove the old password first, the collector fails AUTH at its next connection to a node, and its data stops for that node. When the collector process starts again, it reads the new password.
- **IAM needs TLS.** `iam` and `gcp-iam` need `tls.enabled: true` and `tls.verify: true`.
- **Strict format.** An unknown key, a value out of bounds, or a duplicate name stops the server at start-up. The message names the file, the entry and the field, for example:

  ```text
  The collector file /etc/valkey-admin/collectors.yml is not valid:
    collectors[1] ("cache") tls: iam needs TLS with verify: true
  ```

  The message never shows a value from the file.
- **Changes.** A change to the file takes effect when the server restarts.

## How collectors run

The server starts one collector process for each entry when it starts. User connections do not start or stop these collectors.

- **Process.** Each collector is a child process of the server. It listens on `127.0.0.1` only, with a new key for each start, and it writes its data to `DATA_DIR/collectors/<name>/`, with one directory for each collected node. It calls the server back on the loopback address (`127.0.0.1`, or `[::1]` when `SERVER_BIND_HOST` is `::1`).
- **Lifetime.** A collector stops when its server exits, also after a crash, so it does not keep its Valkey connections open. The server reads `GET /topology` from each ready collector at least every 10 s. A collector that answers no read for 30 s is stopped and started again, with one log line. A collector that does not exit 5 s after `SIGTERM` gets `SIGKILL`.
- **Environment.** A collector gets the server environment without `VALKEY_USERNAME`, `VALKEY_PASSWORD`, `ORCHESTRATOR_KEY`, the WebSocket and MCP tokens, and any variable that a `passwordEnv` names. It gets only its own password. The MCP server also does not get the variables that a `passwordEnv` names.
- **Settings.** The `settings` block is merged onto the defaults of `apps/metrics/config.yml`. The UI shows the MONITOR settings as read-only text, and nobody can change them from the UI.
- **OTel.** With `METRICS_OTEL_ENABLED=true`, each collector exports its nodes, with the collector name as `service.namespace` (see [OTel Export](/features/otel-export/)).

The server logs one line each time a collector changes state:

| State | Meaning |
|-------|---------|
| `starting` | The process started, and has not registered with the server yet. |
| `ready` | The collector registered with the server. |
| `error` | The collector account failed AUTH on the seed, or the password source cannot be read. The server tries again every 60 s, and reads the password source again each time. |
| `stopped` | The server stopped. |

A collector process that exits for another reason, for example a seed that does not answer, starts again after 1 s, then 2 s, 4 s and so on up to 60 s. The wait goes back to 1 s only after a collector that answered the server for 30 s after it registered. So a collector that registers and then crashes again and again waits up to 60 s between starts.

A failed AUTH of a collector does not count against the failed-AUTH limit of user connections.


## Migration from per-user collectors

Earlier versions started a collector for each user connection, and a collector for `VALKEY_HOST` and `VALKEY_PORT`. This version starts collectors only from the collector file.

- **Removed variables.** The server no longer starts collectors from `VALKEY_HOST`, `VALKEY_PORT`, `VALKEY_USERNAME`, `VALKEY_PASSWORD`, `VALKEY_DB`, `VALKEY_TLS`, `VALKEY_VERIFY_CERT`, `VALKEY_ENDPOINT_TYPE`, `VALKEY_AUTH_TYPE`, `VALKEY_AWS_REGION` and `VALKEY_REPLICATION_GROUP_ID`. When one of them is set, the server logs one warning at start-up. `VALKEY_CA_CERT_PATH` stays.
- **MCP server.** The MCP server still reads `VALKEY_HOST`, `VALKEY_PORT`, `VALKEY_USERNAME`, `VALKEY_PASSWORD` and `VALKEY_TLS`. Keep them for the MCP server.
- **No collector without a file.** A deployment with no collector file shows "Metrics collection is not configured" on the collector features until the operator writes the file.
- **Desktop.** Create `<userData>/collectors.yml` to use the collector features.
- **Settings.** Collector settings that a user changed in the UI before the upgrade are lost. Move them to the `settings` block.
- **Old history.** The old history directories (`DATA_DIR/<owner>/<nodeId>/`) are not moved or removed, and no retention job reads them. You can delete every entry in `DATA_DIR` except `collectors/`.
- **`DEPLOYMENT_MODE=K8`.** The server reads it as `Web`, with a warning. `K8` no longer sets the default bind address, so set `SERVER_BIND_HOST=0.0.0.0` when the server must listen on all interfaces. `Dockerfile.app` already sets it.
