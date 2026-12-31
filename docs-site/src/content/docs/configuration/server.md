---
title: Server
description: Configuration for the apps/server process
---

The `apps/server` process is the heart of Valkey Admin. It serves the built frontend, accepts WebSocket connections from the UI, and starts one metrics collector for each entry of the [collector file](/configuration/collectors/). The collectors register with the server through the `/orchestrator` routes.

The server has no config file of its own. Everything below is read from `process.env` at startup, mostly in `apps/server/src/index.ts`.

## Picking a Mode

`DEPLOYMENT_MODE` selects how the server runs. The collectors are the same in every mode: one child process of the server for each entry of the [collector file](/configuration/collectors/). User connections never start or stop a collector.

The server runs only as the desktop app, in a Docker container, or in Kubernetes. Running `apps/server` directly on a host (bare metal or a VM, without a container) is not supported: if the server process crashes there, the collectors it started keep running and cannot register with a new server.

### Electron mode (desktop default)

When `DEPLOYMENT_MODE=Electron`, the collector file is `<userData>/collectors.yml`, and the data is in `<userData>/metrics-data`.

### Web mode (Docker and Kubernetes)

When `DEPLOYMENT_MODE=Web`, the collector file is the path in `VALKEY_ADMIN_COLLECTORS_FILE`, and the data is in `DATA_DIR`. Kubernetes runs the same image with the same mode (see [Kubernetes deployment](/deployment/kubernetes/)).

`DEPLOYMENT_MODE=K8` is an old name for `Web`. The server reads it as `Web` and logs one warning.

## Users and Valkey identities

Valkey Admin has no login of its own. A user's identity is the Valkey user they connect as, and Valkey's ACLs decide what that user may do.

- **Separate clients per Valkey user, deployment and client settings.** The server keeps one Valkey client per connection for each *owner*: a Valkey identity on one Valkey deployment with one set of client settings. The identity is the auth type and the Valkey username (`default` when no password is given); for ElastiCache IAM, the region and replication group are part of it. The deployment is the host and port the credentials were accepted on, for a cluster the seed node. The client settings are TLS, certificate verification and the CA file (`VALKEY_CA_CERT_PATH`). So a connection that verifies the certificate never uses a client of a connection that does not verify it, and a retry with other settings does not replace the client of another tab or user. Commands always run as the user's own Valkey user.
- **Shared collectors, own access check.** All users share the collectors of the collector file. A page shows collector data only after the [access check](/configuration/collectors/#access-check) proves that the user's connection runs as that user on a collected node, and that the user's own Valkey account may run the commands behind the page. The server repeats the check every `VALKEY_ADMIN_ACCESS_RECHECK_MS`.
- **Valkey checks every connect, against the node that will be used.** The owner key is not secret, so it never grants access by itself. Before every connect, the server opens a short-lived connection to the requested host and port and sends `AUTH` with the presented credentials. This probe is a single iovalkey connection with no reconnect, and it is closed whatever Valkey replies. It does not use Glide, because a Glide client that Valkey rejects keeps retrying AUTH until the server restarts ([valkey-glide#3352](https://github.com/valkey-io/valkey-glide/issues/3352)). The server continues only when Valkey accepts the credentials, and it then reaches only the state of that identity on that host and port. Without TLS certificate verification, the working client connects to the IP address that the probe reached, not to the host name, so a DNS answer that changes later cannot send the client and the password to another node. With certificate verification, the client connects to the host name, and the certificate check stops a connection to a node that does not hold the certificate for that name. The server also checks that the connection id names that host and port. Valkey Admin does not compare passwords itself, and it keeps no user password after the connect.
- **Cluster connections and node pages.** A cluster connection has one client and one owner: the identity on the seed that you typed. The node pages (the node dashboard and Send Command on a node) use that client, and the server takes each node's address from the cluster's own topology, never from the browser. A connection through a second seed of the same cluster is a separate connection with its own owner and its own client. It shares the cluster's topology only when it has the same client settings, and the server can prove that both reach the same cluster (see **Cluster ids**). When a collector covers the cluster, the cluster id is the collector name for every connection, also for connections with other client settings. Those connections still keep separate topologies.
- **Cluster ids.** The server chooses the cluster id at connect, and the id stays the same while the connection is open. The id is in the page addresses (`/<clusterId>/<connectionId>/...`).
  - **Collector name.** When a [configured collector](/configuration/collectors/) covers the cluster, the id is the collector name, for example `prod`. The server picks the collector whose collected primaries have the most node ids in common with the cluster. The collector then must find the client name of the user's new connection on its nodes, with the user's Valkey user. So the id stays the same through failover, resharding and server restarts.
  - **Server id.** With no collector, the id is a server id: `~` and 8 random characters, for example `~k3x9a0bq`. A second connection of the same Valkey user with the same client settings gets the same server id only when the server can prove that it reaches the same cluster. Either it uses the same seed and at least half of the primary node ids match, or the two topologies list each other's seeds. A server id lives in server memory only. It changes after a server restart, and after the last connection to the cluster closes.
  - **Client names.** Each user connection gets a random client name, `valkey_admin_` and 24 hex characters, which a collector uses to find the connection with `CLIENT LIST`. The server never logs it and never sends it to the browser. A user who runs `CLIENT LIST` or `CLIENT INFO` in Send Command sees the name of their own connection.
- **Failed authentication limit.** The server counts failed authentication attempts for one node address, port and Valkey identity in fixed 60-second windows. The node address is the IP address that the probe's socket connected to, not the host text, so `127.1`, `localhost`, a DNS name and the IP address of one node share one count. All loopback addresses (`127.0.0.0/8` and `::1`) are one address, and an IPv4-mapped IPv6 address counts as the IPv4 address. A node that answers on more than one address, for example on IPv4 and IPv6, has one count for each address. A window starts at the first attempt after the previous window ends. After 10 failures in a window, the server rejects new attempts for that pair until the window ends. A rejected attempt sends no `AUTH`: the server still opens a TCP or TLS connection to read the node address, and then closes it. Up to 20 `AUTH` attempts can reach Valkey within about 60 seconds, 10 on each side of a window boundary. An attempt that is still waiting for Valkey's reply counts against the limit until it ends, so at most 10 attempts for one pair can run at the same time. An attempt that succeeds, or fails for a reason other than the credentials, stops counting when it ends.
- **Connections belong to the browser connection.** A browser's WebSocket may act only on Valkey connections it opened itself. When the WebSocket drops briefly, the UI reconnects with the credentials it holds in memory. After a full page reload, or in a new tab, the user must enter the password again (the desktop app with an OS keystore reconnects without asking). IAM, GCP IAM and passwordless connections reconnect without a prompt.
- **Release.** A Valkey client is closed about 10 seconds after the last browser that uses it disconnects or closes the connection. The collectors do not stop.

## Network

### `PORT`

The TCP port the Express + WebSocket server listens on. The same port serves the static frontend, the WebSocket endpoint, and the `/orchestrator` REST routes.

- **Default:** `8080`
- **Read in:** `apps/server/src/index.ts`
- **Note:** If another process holds the port, the server logs `Could not listen on …` and exits. The desktop app ignores this variable. Its server always listens on `127.0.0.1:8080`, and the app quits when its server cannot start.

```bash
PORT=9090
```

### `SERVER_BIND_HOST`

Network interface the server binds to. Defaults to loopback (`127.0.0.1`) so an unauthenticated Web server is not reachable off-host unless you opt in. Web mode has no authentication, so only bind a routable interface when access is otherwise restricted (authenticating proxy, security groups, etc.).

- **Default:** `127.0.0.1` (loopback). `Dockerfile.app` sets `0.0.0.0`.
- **Read in:** `apps/server/src/index.ts`
- **Note:** The Docker image sets `SERVER_BIND_HOST=0.0.0.0` so published ports (`-p`) are reachable; bind the published port to loopback (`-p 127.0.0.1:8080:8080`) to keep it local.
- **Note:** In Web mode, the server logs a warning at startup when it listens on an address that is not loopback (`localhost`, or an IP address in `127.0.0.0/8` or `::1`, in any spelling) and [`VALKEY_ADMIN_ALLOWED_WS_ORIGINS`](#valkey_admin_allowed_ws_origins) is not set. The server cannot see the host address that `docker run -p` publishes, so the Docker image logs this warning also when the port is published on loopback. Set the allowlist when an authenticating proxy is in front of the server.
- **Note:** The desktop app ignores this variable. Its server always listens on `127.0.0.1:8080`, the address that its window connects to.

```bash
SERVER_BIND_HOST=0.0.0.0
```

## Mode & Orchestrator

### `DEPLOYMENT_MODE`

`Electron` (desktop default) or `Web` (Docker and Kubernetes). It selects the collector file path and where the collector entry script is. `K8` is an old name for `Web`: the server reads it as `Web` and logs one warning. `K8` no longer sets the default of `SERVER_BIND_HOST`.

- **Read in:** `apps/server/src/legacy-env.ts`, `apps/server/src/collectors.ts`, `apps/server/src/websocket-origin.ts`

### `TOPOLOGY_REFRESH_INTERVAL`

How long (in milliseconds) the server waits between cluster topology refresh cycles. Shorter values keep the node list more current at the cost of more frequent Valkey queries.

- **Default:** `30000`
- **Read in:** `apps/server/src/index.ts`

### `VALKEY_ADMIN_COLLECTORS_FILE`

Path of the [collector file](/configuration/collectors/). The desktop app sets it to `<userData>/collectors.yml` when it is not set. The server reads it before it listens, and starts one collector for each entry. A file that is not valid stops the server with a message.

- **Default:** unset (no collector file)
- **Read in:** `apps/server/src/collector-file.ts`

### `VALKEY_ADMIN_ACCESS_RECHECK_MS`

How often (in milliseconds) the server repeats the [access check](/configuration/collectors/#access-check) of each open page that shows collector data. The server also checks at once when a collector finds a new primary. A request for a page whose last check ended less than 5 s ago gets the result of that check, with no new check.

- **Default:** `30000`
- **Minimum:** `5000`. A smaller value is read as 5000.
- **Read in:** `apps/server/src/access-sessions.ts`

### `ORCHESTRATOR_AUTH_WINDOW_MS`

How far (in milliseconds) a signed timestamp may sit from the receiver's time before its credential is refused. The server applies it to `register`, and each collector applies it to the requests from the server. Widen this only if collectors and the server run on hosts whose clocks cannot be kept closely in sync.

A registration rejected for skew is logged with the measured offset, so a clock problem is distinguishable from a bad credential:

```text
Rejected metrics registration for collector:prod: stale_timestamp (clock skew 94000ms)
```

- **Default:** `60000`
- **Read in:** `apps/server/src/metrics-orchestrator.ts`, `apps/metrics/src/index.js`

### `ORCHESTRATOR_KEY`

The key that a collector uses to sign its requests. The server mints a new key for each collector start and passes it to that child only. Do not set it yourself: a value in the server environment never reaches a collector. See [Collector authentication](#collector-authentication).

- **Read in:** `apps/metrics/src/utils/orchestrator-auth.js`

### `ORCHESTRATOR_RATE_LIMIT_MAX`

Requests per minute allowed on `/orchestrator/*`, counted per source address and tracked separately from the UI's own limit.

The server checks the credential before a request counts. A register with a valid credential never counts, so the limit applies only to requests that fail the check: unsigned requests, requests with another key, bodies over 4 KB and bodies that are not JSON. A flood of such requests gets `429`, and the collectors still register. Each collector sends one register when it starts and nothing after that.

The server logs the first rejected request of each minute. The next line gives the number of requests rejected since the last line, so a flood writes about one line each minute.

## Collector Authentication

The `/orchestrator/register` route accepts a write that changes where the server sends its own requests: a registration records the URI the server will later fetch metrics from. The route therefore requires a credential, and an unauthenticated or unverifiable request is answered with `401` and changes nothing.

A collector registers once when it starts. After that, the server checks that the collector is alive with its own `GET /topology` reads, at least every 10 s. A ready collector that answers no read for 30 s is stopped and started again.

This needs no configuration. When the server starts a collector it generates a random key for that collector alone, keeps it in memory, and passes it to the child through the spawn environment as `ORCHESTRATOR_KEY`. The key is discarded when the collector stops.

The collector signs each request with an HMAC-SHA256 tag over its subject (`collector:<name>`), the URI it is advertising, and a timestamp, and sends the result in an `X-Orchestrator-Auth` header:

```text
POST /orchestrator/register
X-Orchestrator-Auth: v1;<tag>
{"nodeId":"collector:prod","metricsServerUri":"http://127.0.0.1:54321","timestamp":1772404800000}
```

Because the advertised URI is covered by the tag, a captured credential cannot be reused to point the server at a different address — it can only re-assert the URI it was issued for. The timestamp bounds how long a captured credential stays usable, and a credential of one domain is never valid for another.

Every field in the request body is signed. The server ignores anything else it receives, so an unsigned field cannot influence what gets recorded.

Beyond authentication, the server validates the advertised URI itself. It must be an `http`/`https` origin with no path, query, or fragment, and its host must be loopback (`127.0.0.1`, `localhost`, or `::1`), because a collector is always a child of the server. A URI naming any other host is rejected with `400`. This is defense in depth: authentication already restricts *who* may register, and this restricts *where* a registration can point the server's own requests, so a collector whose key leaked still cannot turn the server into an SSRF relay.

A collector that starts without `ORCHESTRATOR_KEY` logs a single error and shuts down rather than issuing requests that can only be refused.

### Requests from the server to a collector

The server signs every request that it sends to a collector with the same key, under a third domain, `request`. The tag covers the method, the path, the query string, a SHA-256 hash of the body and a timestamp. The credential goes in the `X-Orchestrator-Auth` header, and the timestamp in the `X-Orchestrator-Timestamp` header:

```text
GET /memory?since=1772404740000&maxPoints=60
Host: 127.0.0.1:54321
X-Orchestrator-Auth: v1;<tag>
X-Orchestrator-Timestamp: 1772404800000
```

The signed message is `v1`, `request`, the method, the path, the query string without `?`, the hex SHA-256 of the body (of the empty string when there is no body) and the timestamp, joined with newlines.

The collector answers:

- `421` when the `Host` header is not `127.0.0.1`, `localhost` or `[::1]` with the collector's own port. This blocks a web page that uses DNS rebinding to reach the collector through a browser.
- `401` when the credential is missing, is not valid, is for another method, path, query or body, or has a timestamp outside [`ORCHESTRATOR_AUTH_WINDOW_MS`](#orchestrator_auth_window_ms).

Every route needs the credential, `GET /health` included.

Requests to `/orchestrator/*` that fail the credential check are rate limited separately from the UI, by default 2000 per minute for each source address. See [`ORCHESTRATOR_RATE_LIMIT_MAX`](#orchestrator_rate_limit_max).

### `VALKEY_ADMIN_ALLOWED_WS_ORIGINS`

Comma-separated list of trusted origins allowed to open a WebSocket connection to the server. Origin validation is enforced in **all** deployment modes — connections with no `Origin` header are always rejected.

- **Web mode:** when unset, allows same-origin (compares `Origin` against the `Host` header) **and** requires the `Host` header to name this machine: `localhost`, a `*.localhost` name, or an IP address. A `Host` with any other DNS name is refused with `403`, and the server logs one line per name that says which variable to set. When set, **only** the listed origins are allowed, so include the origin users load the UI from. The `Host` rule does not apply when an allowlist is set.
- **Electron mode:** allows `file://`, `null` (packaged Electron renderers), and loopback origins (`localhost`, `127.0.0.1`, `::1`) plus any configured origins. Other remote origins are rejected.

The `Host` rule stops DNS rebinding. A web page from a name the attacker controls can point that name at `127.0.0.1` and open a WebSocket to a local server. The browser then sends the attacker's name in both `Origin` and `Host`, so a same-origin check alone passes. A rebinding page cannot send `localhost` or an IP address as `Host`, so the rule refuses it. Local access through `docker run -p 127.0.0.1:8080:8080` or `kubectl port-forward` uses `localhost`, so it keeps working.

If users open the UI through a DNS name (an Ingress, a reverse proxy, a LAN hostname), list that origin here:

```bash
VALKEY_ADMIN_ALLOWED_WS_ORIGINS=https://valkey-admin.example.com,https://other.example.com
```

- **Default:** unset (Web mode enforces same-origin plus the `Host` rule; Electron mode enforces its allowlist of file:// and loopback)
- **Read in:** `apps/server/src/websocket-origin.ts`

### `VALKEY_ADMIN_ALLOW_ANY_HOST`

Set to the literal string `true` to turn off the `Host` rule described under [`VALKEY_ADMIN_ALLOWED_WS_ORIGINS`](#valkey_admin_allowed_ws_origins). Same-origin matching still applies. Any other value is ignored.

Use this only when you cannot list the origins, for example behind an authenticating proxy that serves the UI under many names. The server logs a warning at startup when the flag is set. With the flag on and no allowlist, a DNS rebinding page can reach the server from the user's browser.

```bash
VALKEY_ADMIN_ALLOW_ANY_HOST=true
```

- **Default:** unset (the `Host` rule applies)
- **Read in:** `apps/server/src/websocket-origin.ts`

## MCP Server

The server can start the read-only [MCP server](/features/mcp/) as a child process in Web mode. It serves `/mcp` and `/mcp/*` on its own port and forwards those requests to the child, which listens on `127.0.0.1` only. The child connects back over WebSocket with a per-launch token, so its origin does not need to be in `VALKEY_ADMIN_ALLOWED_WS_ORIGINS`.

When the server binds to a non-loopback address, as in Docker, it starts the MCP server only if both `VALKEY_ADMIN_MCP_TOKEN` and `VALKEY_ADMIN_MCP_TARGETS` are set, and otherwise logs which one is missing. The desktop app ignores these variables.

### `VALKEY_ADMIN_MCP_ENABLED`

Set to the literal string `true` to start the MCP server. Any other value leaves it off, and `/mcp` returns `404`.

- **Default:** unset
- **Read in:** `apps/server/src/mcp-process.ts`

### `VALKEY_ADMIN_MCP_TOKEN`

Bearer token that every MCP request must send as `Authorization: Bearer <token>`. It must be at least 32 characters. Generate one with `openssl rand -hex 32`.

- **Default:** unset
- **Read in:** `apps/mcp/src/config.ts`

### `VALKEY_ADMIN_MCP_TARGETS`

Comma-separated list of the Valkey deployments the MCP server may read, as `name=host:port`. Use `name=valkeys://host:port` for TLS. Names use letters, digits, `-` and `_`, and each target is served at `/mcp/<name>`. Requests that send `X-Valkey-*` connection headers are refused with `400`.

```bash
VALKEY_ADMIN_MCP_TARGETS=prod=valkey-prod:6379,cache=valkeys://valkey-cache:6380
```

- **Default:** unset
- **Read in:** `apps/mcp/src/targets.ts`

### `VALKEY_ADMIN_MCP_USERNAME`

Valkey username the MCP server uses for every target. Use a [read-only user](/features/mcp/#read-only-valkey-user).

- **Default:** unset
- **Read in:** `apps/mcp/src/config.ts`

### `VALKEY_ADMIN_MCP_PASSWORD`

Valkey password the MCP server uses for every target.

- **Default:** unset
- **Read in:** `apps/mcp/src/config.ts`

### `VALKEY_ADMIN_MCP_PORT`

Loopback port the MCP server listens on. Clients use the server's own port, not this one.

- **Default:** `8081`
- **Read in:** `apps/server/src/mcp-process.ts`, `apps/mcp/src/config.ts`

## Valkey TLS

### `VALKEY_CA_CERT_PATH`

Filesystem path to a PEM CA certificate used to verify the Valkey server's TLS certificate. Only consulted when `VALKEY_TLS=true` and verification is enabled (`VALKEY_VERIFY_CERT` is not `false`). Glide performs TLS in its Rust core, so a private CA must be supplied this way — Node's trust store and `NODE_EXTRA_CA_CERTS` do not apply. The AUTH probe that runs before each connect uses Node's TLS, and it trusts the same roots as Glide: this file when it is set, or else the OS trust store. Typical use: mount your server CA (for example a Memorystore for Valkey CA) as a secret and point this at the mounted file.

This is the only CA source. It applies to every connection the server opens: connections users add in the UI, topology discovery, and the collectors. A `caCertPath` field in a WebSocket connection request is ignored; a client must not pick a file on the server's disk as a trust root.

**Required for `gcp-iam`.** When set, Glide and the AUTH probe trust only certificates from this CA, so the server's GCP access token (a bearer token with the `cloud-platform` scope) can reach only your Memorystore instance. Without it, the token would go to any host that presents a publicly trusted certificate. A `gcp-iam` connection is refused with a message that names this variable when it is unset. Memorystore's per-instance and shared CA modes already require you to download this CA; for a customer-managed CA, point this at the same CA file.

## Removed Variables

The server no longer reads `VALKEY_HOST`, `VALKEY_PORT`, `VALKEY_USERNAME`, `VALKEY_PASSWORD`, `VALKEY_DB`, `VALKEY_TLS`, `VALKEY_VERIFY_CERT`, `VALKEY_ENDPOINT_TYPE`, `VALKEY_AUTH_TYPE`, `VALKEY_AWS_REGION` and `VALKEY_REPLICATION_GROUP_ID`. They configured a connection that the server opened at start-up, and the collectors of that connection. Collectors now come only from the [collector file](/configuration/collectors/). When one of these variables is set, the server logs one warning at start-up.

The [MCP server](/features/mcp/) still reads `VALKEY_HOST`, `VALKEY_PORT`, `VALKEY_USERNAME`, `VALKEY_PASSWORD` and `VALKEY_TLS`. Keep them when you use it.

`TTL` is also no longer read.

## Collector Children

The server starts each collector with a copy of its own environment, without the secrets named in [Collectors: How collectors run](/configuration/collectors/#how-collectors-run), and with the collector variables. These server variables also apply to the collectors.

### `SERVER_HOST`

Not read for the collectors that the server starts. A collector always calls the server on the loopback address: `127.0.0.1`, or `[::1]` when `SERVER_BIND_HOST` is `::1`.

### `METRICS_OTEL_ENABLED` and `OTEL_*`

Set `METRICS_OTEL_ENABLED=true` and `OTEL_EXPORTER_OTLP_ENDPOINT` on the server to turn on OTLP export in every collector. The collectors inherit every `OTEL_*` variable, so `OTEL_SDK_DISABLED=true` on the server turns export off in every collector. Each collector sets `service.namespace` to its own name. See [OTel Export](/features/otel-export/).

- **Default:** unset (export off)

### `DATA_DIR`

Base directory for collector data. Each collector writes `${DATA_DIR}/collectors/<name>/<nodeId>/`, with directory mode `0700` and file mode `0600`.

History from earlier releases is in other directories (`${DATA_DIR}/<owner>/<nodeId>`, `${DATA_DIR}/<identity>` or `${DATA_DIR}/<nodeId>`). The server does not read, move or delete them. Delete every entry in `DATA_DIR` except `collectors/` when you no longer need the old history.

- **Default:** `apps/server/data`, resolved relative to the compiled server entry point

## Behaviour & Limits

### `HOT_KEYS_COUNT`

The number of hot keys that a query returns when the query names no count. Applies to both monitor-based and slot-stats-based hot key detection. The Activity view and the MCP server name their own count.

The server and the collector limit every count to `500`, the largest `topN` that a collector stores. A larger value, here or in a query, is read as `500`. A value that is not a positive integer is read as `50`. For hot slots, a query also gets at most the `topN` of the `hotslots` epic.

- **Default:** `50`
- **Read in:** `apps/server/src/actions/hotkeys.ts`

### `COMMAND_LOGS_COUNT`

Maximum number of command log entries (slow logs, large requests, large replies) returned per query. This can also be configured from the Activity view in the UI.

- **Default:** `100`
- **Read in:** `apps/server/src/actions/commandLogs.ts`

### `KEY_VALUE_SIZE_LIMIT_BYTES`

Maximum value size (in bytes) the Key Browser will render. Keys larger than this show a size warning instead of their contents. Hash, list, set and sorted set keys are not subject to this limit because they load one page of elements at a time.

- **Default:** `2048`
- **Read in:** `apps/server/src/keys-browser.ts`

## Electron Packaging

This variable is set automatically when the server runs as part of the Electron desktop app. It tells the server where to find bundled assets that live outside the workspace `node_modules` layout. You generally do not need to touch it by hand.

### `PROCESS_RESOURCES_PATH`

Absolute path to the bundled Electron resources directory containing `server-metrics.js` and `config.yml`. When set, the server resolves the collector entry point and `config.yml` from this path instead of the workspace layout.

- **Default:** `""`
- **Read in:** `apps/server/src/collectors.ts`
