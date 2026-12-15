---
title: Collectors
description: The collector file, which defines the metrics collectors that Valkey Admin runs
---

:::note[Collection only]
In this version, Valkey Admin reads the file at start-up and runs one collector for each entry, but no page shows their data yet. The pages still use the collectors that Valkey Admin starts for each user connection. A later version switches the pages to these collectors, and stops the collectors for user connections.

Until then, a node that a user connects to and that a collector covers is collected twice, by the collector of the user connection and by the configured collector. The configured collectors keep OTel export off, so each node exports one series set.
:::

A collector is one process that collects metrics from one Valkey cluster or one standalone node, with one dedicated Valkey account. The operator defines the collectors in one YAML file, the collector file.

## File location

| Mode | Path |
|------|------|
| Docker and Kubernetes | The path in `VALKEY_ADMIN_COLLECTORS_FILE`, for example `/etc/valkey-admin/collectors.yml` |
| Desktop (Electron) | `<userData>/collectors.yml`, or the path in `VALKEY_ADMIN_COLLECTORS_FILE` when it is set |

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
      epics:
        memory: { poll_ms: 5000, data_retention_mb: 15, data_retention_days: 5 }
        monitor: { monitoringDuration: 10000, monitoringInterval: 10000, maxCommandsPerRun: 1000000 }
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

- **Process.** Each collector is a child process of the server. It listens on `127.0.0.1` only, with a new key for each start, and it writes its data to `DATA_DIR/collectors/<name>/`, with one directory for each collected node.
- **Environment.** A collector gets the server environment without the user credentials (`VALKEY_USERNAME`, `VALKEY_PASSWORD`), without `ORCHESTRATOR_KEY` and the WebSocket and MCP tokens, and without any variable that a `passwordEnv` names. It gets only its own password. The MCP server and the collectors for user connections also do not get the variables that a `passwordEnv` names.
- **Settings.** The `settings` block is merged onto the defaults of `apps/metrics/config.yml`.

The server logs one line each time a collector changes state:

| State | Meaning |
|-------|---------|
| `starting` | The process started, and has not registered with the server yet. |
| `ready` | The collector registered with the server. |
| `error` | The collector account failed AUTH on the seed, or the password source cannot be read. The server tries again every 60 s, and reads the password source again each time. |
| `stopped` | The server stopped. |

A collector process that exits for another reason, for example a seed that does not answer, starts again after 1 s, then 2 s, 4 s and so on up to 60 s. The wait goes back to 1 s after the collector registers.

A failed AUTH of a collector does not count against the failed-AUTH limit of user connections.

