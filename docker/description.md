# Quick reference

-	**Maintained by**:
	[the Valkey Community](https://github.com/valkey-io/valkey-admin)

-	**Where to get help**:
	Please open an Issue stating your question on [the Valkey Community](https://github.com/valkey-io/valkey-admin/issues).


## Official releases
[1.5.1](https://github.com/valkey-io/valkey-admin/blob/v1.5.1/docker/Dockerfile.app)
[1.5.0](https://github.com/valkey-io/valkey-admin/blob/v1.5.0/docker/Dockerfile.app)
[1.4.0](https://github.com/valkey-io/valkey-admin/blob/v1.4.0/docker/Dockerfile.app)
[1.3.0](https://github.com/valkey-io/valkey-admin/blob/v1.3.0/docker/Dockerfile.app)
[1.2.0](https://github.com/valkey-io/valkey-admin/blob/v1.2.0/docker/Dockerfile.app)
[1.1.1](https://github.com/valkey-io/valkey-admin/blob/v1.1.1/docker/Dockerfile.app)
[1.1.0](https://github.com/valkey-io/valkey-admin/blob/v1.1.0/docker/Dockerfile.app)
[1.0.1](https://github.com/valkey-io/valkey-admin/blob/v1.0.1/docker/Dockerfile.app)

What is [Valkey Admin](https://github.com/valkey-io/valkey-admin)?
--------------
Valkey Admin is a web-based administration tool for Valkey clusters and standalone instances. It provides an intuitive interface to monitor, manage, and interact with your Valkey deployments.

### Features
- **Dashboard:** real-time metrics including memory usage, CPU, connected clients, hit ratio, and command throughput
- **Cluster Topology:** visual map of shards, primaries, and replicas with per-node metrics
- **Key Browser:** browse, search, inspect, and edit keys across all data types 
- **Send Command:** execute Valkey commands with response diffing and command history
- **Hot Keys Monitoring:** identify frequently accessed keys across all cluster nodes
- **Command Logs:** view slow commands, large requests, and large replies aggregated across the cluster

### Compatibility
Valkey Admin works with all versions of Valkey. Some features require newer versions:
- **Command Logs** (slow commands, large requests/replies): Valkey 8.1+
- **Hot Slots Detection** (via `CLUSTER SLOT-STATS`): Valkey 8.0+ with `cluster-slot-stats-enabled` set to `yes`

## How to use this image

### Start Valkey Admin

```console
$ docker run -d --name valkey-admin -p 127.0.0.1:8080:8080 valkey/valkey-admin
```

Then open `http://localhost:8080` in your browser and connect to your Valkey instance.

> **Warning: Web mode has no authentication.** Anyone who can reach the published port can use Valkey Admin to access your Valkey instances. The examples on this page publish the port on loopback only (`-p 127.0.0.1:8080:8080`). `-p 8080:8080` publishes it on **all** host interfaces.
>
> - Publish the port on a routable interface only when an authenticating proxy or a network rule controls access to it.
> - Do not trust a host firewall such as `ufw` to block a published port. On Linux, Docker writes its own iptables rules for published ports, and these rules skip the `ufw` rules.
> - Other containers on the same Docker network can reach the server whatever the published address is.
> - If users open the UI through a DNS name, set `VALKEY_ADMIN_ALLOWED_WS_ORIGINS` to that origin.
>
> See [Docker Deployment](https://valkey-admin.valkey.io/deployment/docker/).

### Metrics collection

The dashboard history, hot keys, big keys, command logs, MONITOR and OTel export come from collectors. List them in a collector file, and keep each password in a file or an environment variable:

```yaml
# collectors.yml
collectors:
  - name: prod
    seed: { host: your-valkey-host, port: 6379 }
    tls: { enabled: true }
    auth: { type: password, username: va_collector, passwordEnv: PROD_COLLECTOR_PASSWORD }
```

```console
$ docker run -d --name valkey-admin -p 127.0.0.1:8080:8080 \
  -e VALKEY_ADMIN_COLLECTORS_FILE=/etc/valkey-admin/collectors.yml \
  -e PROD_COLLECTOR_PASSWORD=your-collector-password \
  -e DATA_DIR=/data \
  -v /path/to/collectors.yml:/etc/valkey-admin/collectors.yml:ro \
  -v valkey-admin-data:/data \
  valkey/valkey-admin
```

Create the collector account on every node first. ElastiCache with IAM (`auth: { type: iam, ... }`) and Memorystore with GCP IAM (`auth: { type: gcp-iam }`) work too. See [Collectors](https://valkey-admin.valkey.io/configuration/collectors/) for the account, the access check and the examples. Each user sees collector data only after an access check with that user's own Valkey account.

### Environment variables

Here are all the relevant environment variables for configuration

| Variable | Description | Default |
|----------|-------------|---------|
| `DEPLOYMENT_MODE` | Deployment mode. `K8` is an old name for `Web` | `Web` |
| `VALKEY_ADMIN_COLLECTORS_FILE` | Path of the collector file. With no file, no collector runs | — |
| `VALKEY_ADMIN_ACCESS_RECHECK_MS` | How often the access check of an open page runs again (minimum `5000`) | `30000` |
| `DATA_DIR` | Directory for collector data. Mount a volume to keep the history | `apps/server/data` |
| `PORT` | Server port | `8080` |
| `VALKEY_ADMIN_ALLOWED_WS_ORIGINS` | Comma-separated origins allowed to open the WebSocket. Set it when users open the UI through a DNS name. Unset: same-origin only, and the `Host` header must be `localhost` or an IP address | — |
| `VALKEY_ADMIN_ALLOW_ANY_HOST` | `true` turns off the local-`Host` rule above. Leaves the server open to DNS rebinding; prefer the allowlist | — |
| `VALKEY_CA_CERT_PATH` | Path to a PEM CA cert used to verify the server's TLS certificate. The only CA source; required for `gcp-iam` | — |
| `HOT_KEYS_COUNT` | Hot keys returned by a query that names no count. Every count is limited to 500 | `50` |
| `COMMAND_LOGS_COUNT` | Maximum command log entries returned per query | `100` |
| `KEY_VALUE_SIZE_LIMIT_BYTES` | Max value size (bytes) shown in the Key Browser before a size warning. Does not apply to hash, list, set and sorted set keys, which are paginated | `2048` |
| `CONFIG_PATH` | Path to a custom base metrics config.yml | — |
| `METRICS_OTEL_ENABLED` | `true` turns on OTLP export of memory, keyspace and CPU metrics from every collector. `OTEL_SDK_DISABLED=true` turns it off again. See [OpenTelemetry Export](https://valkey-admin.valkey.io/features/otel-export/) | — |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Base URL of the OTLP/HTTP receiver, for example `http://otel-collector:4318` | `http://localhost:4318` |

The server no longer reads `VALKEY_HOST`, `VALKEY_PORT`, `VALKEY_USERNAME`, `VALKEY_PASSWORD`, `VALKEY_TLS` and the other `VALKEY_*` connection variables. It logs a warning when they are set. The MCP server still reads some of them.

### Custom metrics configuration

The `settings` block of a collector entry sets the collection intervals and the data retention of that collector. Mount a custom `config.yml` to change the defaults of all collectors:

```console
$ docker run -d --name valkey-admin -p 127.0.0.1:8080:8080 \
  -e CONFIG_PATH=/config/config.yml \
  -v /path/to/your/config.yml:/config/config.yml:ro \
  valkey/valkey-admin
```

For more information on configuration, deployment options, and Kubernetes setup, see the [Valkey Admin README](https://github.com/valkey-io/valkey-admin#readme).

## Resource sizing

Each primary node in your cluster gets a dedicated metrics server process. Plan resources accordingly:

| Cluster Size | Recommended Spec |
|---|---|
| 1–5 primaries | 2 vCPU, 2 GB RAM |
| 5–50 primaries | 4 vCPU, 8 GB RAM |
| 50–100 primaries | 4 vCPU, 16 GB RAM |
| 100–200 primaries | 16 vCPU, 32 GB RAM |
| 200–400+ primaries | 32 vCPU, 64 GB RAM |

# License

View [license information](https://github.com/valkey-io/valkey-admin/blob/main/NOTICES) for the software contained in this image.

As with all Docker images, these likely also contain other software which may be under other licenses (such as Bash, etc from the base distribution, along with any direct or indirect dependencies of the primary software being contained).

As for any pre-built image usage, it is the image user's responsibility to ensure that any use of this image complies with any relevant licenses for all software contained within.
