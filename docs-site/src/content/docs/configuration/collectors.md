---
title: Collectors
description: The collector file, which defines the metrics collectors that Valkey Admin runs
---

:::note[Not active yet]
Valkey Admin reads and checks this file at start-up in a later version. In this version the file has no effect. The page describes the file format, so that you can prepare the file before you upgrade.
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

- **No passwords in the file.** An entry names a password file or an environment variable, never the password. Valkey Admin reads the password source each time it connects, so a rotated password works with no restart.
- **IAM needs TLS.** `iam` and `gcp-iam` need `tls.enabled: true` and `tls.verify: true`.
- **Strict format.** An unknown key, a value out of bounds, or a duplicate name stops the server at start-up. The message names the file, the entry and the field, for example:

  ```text
  The collector file /etc/valkey-admin/collectors.yml is not valid:
    collectors[1] ("cache") tls: iam needs TLS with verify: true
  ```

  The message never shows a value from the file.
- **Changes.** A change to the file takes effect when the server restarts.
