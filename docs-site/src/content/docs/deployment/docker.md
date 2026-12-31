---
title: Docker Deployment
description: Deploy Valkey Admin using Docker or Docker Compose
---

Run Valkey Admin using Docker or Docker Compose for a zero-install web deployment.

:::note[Run the web server in a container]
Running the web server directly on a host (bare metal or a VM, with `node apps/server/dist/index.js` and no container) is not supported. The server starts one collector process for each entry of the collector file. If the server crashes outside a container, those collectors keep running and cannot register with a new server. When a container stops, the runtime stops all its processes. The desktop app is not affected.
:::

## Docker Images

Valkey Admin images are published to the following registries:

| Registry | Image |
|----------|-------|
| GitHub Container Registry | `ghcr.io/valkey-io/valkey-admin` |
| Docker Hub | `valkey/valkey-admin` |
| Amazon ECR Public Gallery | `public.ecr.aws/valkey/valkey-admin` |

```bash
docker pull valkey/valkey-admin:latest
```

## Docker Compose

Create a `docker-compose.yml`:

```yaml
services:
  valkey-admin:
    image: valkey/valkey-admin:latest
    ports:
      - "127.0.0.1:8080:8080"
    environment:
      DEPLOYMENT_MODE: Web
    restart: unless-stopped
```

Start the service:

```bash
docker compose up -d
```

Open `http://localhost:8080` and add a connection to your Valkey instance through the UI.

:::caution[Publishing `8080` exposes an unauthenticated service]
Valkey Admin Web mode has **no authentication** — anyone who can reach the published
port can use it to access your Valkey instances. `-p 8080:8080` (and the compose
`ports: "8080:8080"`) publishes it on **all** host interfaces. The examples on this
page use `127.0.0.1:8080:8080`, which publishes it on loopback only.

- Keep it local: bind the published port to loopback with `-p 127.0.0.1:8080:8080`
  (or `ports: "127.0.0.1:8080:8080"`).
- Do not trust a host firewall such as `ufw` to block a published port. On Linux,
  Docker writes its own iptables rules for published ports, and traffic to the
  container does not go through the `ufw` rules. See
  [Packet filtering and firewalls](https://docs.docker.com/engine/network/packet-filtering-firewalls/).
- Other containers on the same Docker network can reach the server whatever the
  published address is.
- The server logs a warning at startup when it listens on a non-loopback address
  in Web mode and `VALKEY_ADMIN_ALLOWED_WS_ORIGINS` is not set.
- Only publish on a routable interface if you have placed an authenticating proxy
  in front of it or otherwise restricted access. Treat external exposure as a
  deliberate decision.
- If users open the UI through a DNS name instead of `localhost` or an IP address,
  set `VALKEY_ADMIN_ALLOWED_WS_ORIGINS` to that origin. Without it the server refuses
  the WebSocket with `403`, because a DNS-name `Host` with no allowlist is what a
  DNS rebinding attack looks like. See
  [`VALKEY_ADMIN_ALLOWED_WS_ORIGINS`](/configuration/server/#valkey_admin_allowed_ws_origins).
:::

## With Metrics Collection

The dashboard history, hot keys, big keys, command logs, MONITOR and OTel export come from collectors. Define them in a [collector file](/configuration/collectors/), mount it, and keep each collector password in a secret or an environment variable:

```yaml
services:
  valkey-admin:
    image: valkey/valkey-admin:latest
    ports:
      - "127.0.0.1:8080:8080"
    environment:
      DEPLOYMENT_MODE: Web
      VALKEY_ADMIN_COLLECTORS_FILE: /etc/valkey-admin/collectors.yml
      PROD_COLLECTOR_PASSWORD: ${PROD_COLLECTOR_PASSWORD}
      DATA_DIR: /data
    volumes:
      - ./collectors.yml:/etc/valkey-admin/collectors.yml:ro
      - valkey-admin-data:/data
    restart: unless-stopped
volumes:
  valkey-admin-data:
```

```yaml
# collectors.yml
collectors:
  - name: prod
    seed: { host: my-valkey-host.example.com, port: 6379 }
    tls: { enabled: true }
    auth: { type: password, username: va_collector, passwordEnv: PROD_COLLECTOR_PASSWORD }
```

Create the collector account `va_collector` on every node first (see [Collector account](/configuration/collectors/#collector-account)). Each collector covers a whole cluster: it finds the primaries itself and follows failover. Users still add their own connections in the UI, and each user sees collector data only after an access check with that user's own Valkey account.

Earlier versions started collectors from `VALKEY_HOST`, `VALKEY_PORT` and the other `VALKEY_*` variables. The server no longer reads them, and logs a warning when they are set. See [Migration](/configuration/collectors/#migration-from-per-user-collectors).

## Environment Variable Reference

| Variable | Default | Description |
|----------|---------|-------------|
| `KEY_VALUE_SIZE_LIMIT_BYTES` | `2048` | Maximum value size (bytes) the Key Browser will render. Values larger than this show a size warning instead of their contents. Does not apply to hash, list, set and sorted set keys, which are paginated. |

See the [Server Configuration](/configuration/server/) page for all available environment variables.

## Custom Metrics Configuration

The `settings` block of each collector entry sets its collection and retention settings. To change the defaults for all collectors, mount a custom `config.yml`:

```yaml
services:
  valkey-admin:
    image: valkey/valkey-admin:latest
    ports:
      - "127.0.0.1:8080:8080"
    environment:
      DEPLOYMENT_MODE: Web
      CONFIG_PATH: /app/custom-config.yml
    volumes:
      - ./my-config.yml:/app/custom-config.yml:ro
    restart: unless-stopped
```

See the [Metrics Configuration](/configuration/metrics/) page for available options.

## OpenTelemetry Export

To send metrics to Prometheus or another backend through an OpenTelemetry Collector, set these variables on the Valkey Admin container:

```yaml
    environment:
      METRICS_OTEL_ENABLED: "true"
      OTEL_EXPORTER_OTLP_ENDPOINT: http://otel-collector:4318
```

The server passes them to every collector it starts. See [OpenTelemetry Export](/features/otel-export/) for the Collector config and the exported metrics.

## AI Assistants (MCP)

To let AI assistants read your Valkey deployments, enable the read-only MCP server. It is served under `/mcp/<target>` on port `8080`:

```yaml
services:
  valkey-admin:
    image: valkey/valkey-admin:latest
    ports:
      - "127.0.0.1:8080:8080"
    environment:
      DEPLOYMENT_MODE: Web
      VALKEY_ADMIN_MCP_ENABLED: "true"
      VALKEY_ADMIN_MCP_TOKEN: ${VALKEY_ADMIN_MCP_TOKEN}
      VALKEY_ADMIN_MCP_TARGETS: prod=valkey-prod:6379
      VALKEY_ADMIN_MCP_USERNAME: mcp_readonly
      VALKEY_ADMIN_MCP_PASSWORD: ${VALKEY_ADMIN_MCP_PASSWORD}
    restart: unless-stopped
```

Target hosts are resolved inside the container: use `host.docker.internal` for Valkey on your machine (on Linux with Docker Engine, add `--add-host=host.docker.internal:host-gateway`). See [AI Assistants (MCP)](/features/mcp/) to connect an assistant.

## Resource Sizing

Valkey Admin runs one collector process for each entry of the collector file, whatever number of users connect. See [Resource Sizing](/deployment/resource-sizing/) for formulas, recommendations, and retention guidance.

See the [Configuration](/configuration/server/) section for all available environment variables.

## Password Persistence

In Docker (Web) mode, passwords are not saved across sessions for security reasons, as browsers do not provide a secure encrypted credential store. You will need to enter the connection password when reconnecting. In desktop mode (macOS and Linux), passwords are encrypted using the operating system's native keychain.

## Next Steps

- [Kubernetes deployment](/deployment/kubernetes/) for large clusters
- [AWS ElastiCache deployment](/deployment/aws-elasticache/) for production on AWS
