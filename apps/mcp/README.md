# Valkey Admin MCP Server

A read-only [MCP](https://modelcontextprotocol.io) server that lets AI assistants such as Claude Code and Cursor read Valkey data through Valkey Admin.

```
AI assistant --HTTP--> MCP server --websocket--> Valkey Admin server --> Valkey
```

The MCP server never connects to Valkey directly. It behaves like one more Valkey Admin frontend, and the Valkey Admin server does the Valkey work.

## Two ways to choose the Valkey deployment

| | Targets (Docker and any exposed server) | Headers (local development) |
|---|---|---|
| Who chooses the deployment | You, with `VALKEY_ADMIN_MCP_TARGETS` | The AI client, with `X-Valkey-*` headers |
| URL | `/mcp/<target>`, such as `/mcp/prod` | `/mcp` |
| Valkey credentials | `VALKEY_ADMIN_MCP_USERNAME` and `VALKEY_ADMIN_MCP_PASSWORD`, on the server | Headers, or the `VALKEY_*` variables |
| `X-Valkey-*` headers | Refused with `400` | Used |

When `VALKEY_ADMIN_MCP_TARGETS` is set, the MCP server uses targets. Otherwise it uses headers.

## Start the server

Valkey Admin must be running in Web mode, as in Docker and Kubernetes. The desktop app is not supported in this release.

### Docker

Set `VALKEY_ADMIN_MCP_ENABLED=true`, a token of at least 32 characters and the targets. The Valkey Admin server starts the MCP server and serves it under `/mcp/` on its own port:

```bash
MCP_TOKEN="$(openssl rand -hex 32)"
echo "$MCP_TOKEN"  # keep it: the assistant sends this token

docker run -d --name valkey-admin -p 127.0.0.1:8080:8080 \
  -e VALKEY_ADMIN_MCP_ENABLED=true \
  -e VALKEY_ADMIN_MCP_TOKEN="$MCP_TOKEN" \
  -e VALKEY_ADMIN_MCP_TARGETS="prod=valkey-prod:6379,cache=valkeys://valkey-cache:6380" \
  -e VALKEY_ADMIN_MCP_USERNAME=mcp_readonly \
  -e VALKEY_ADMIN_MCP_PASSWORD="<password>" \
  valkey/valkey-admin
```

The URLs are `http://localhost:8080/mcp/prod` and `http://localhost:8080/mcp/cache`, and every request must send `Authorization: Bearer <token>`, with the token printed above. The server listens on all interfaces in the container, so it does not start the MCP server unless both the token and the targets are set, and logs which one is missing.

Target hosts are resolved inside the container, where `localhost` is the container itself. Use `host.docker.internal` for Valkey on your machine, or the service name for Valkey in the same Compose project. On Linux, `host.docker.internal` resolves only with Docker Desktop; with Docker Engine, add `--add-host=host.docker.internal:host-gateway` to `docker run`.

### Development

From the repository root, this starts the frontend, the Valkey Admin server and the MCP server together, using headers:

```bash
npm run dev
```

### Standalone process

Build and start only the MCP server. The Valkey Admin server must already be running, and its `VALKEY_ADMIN_ALLOWED_WS_ORIGINS` must include `valkey-admin-mcp://localhost`.

```bash
npm run build:common
npm run build:mcp
npm --workspace apps/mcp run start
```

### How the Valkey Admin server runs it

With `VALKEY_ADMIN_MCP_ENABLED=true`, the server starts the MCP server as a child process and gives it a per-launch websocket token, so its origin does not need to be in `VALKEY_ADMIN_ALLOWED_WS_ORIGINS`. The server forwards `/mcp` and `/mcp/*` on its own port to it. A server bound to loopback needs neither the token nor the targets; any other bind, as in Docker, needs both.

The MCP server itself listens on port `8081` and binds to `127.0.0.1` only.

### Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `VALKEY_ADMIN_MCP_ENABLED` | none | Set to `true` on the Valkey Admin server to have it start the MCP server |
| `VALKEY_ADMIN_MCP_TOKEN` | none | Bearer token callers must send, at least 32 characters |
| `VALKEY_ADMIN_MCP_TARGETS` | none | Comma-separated `name=host:port` entries. Use `name=valkeys://host:port` for TLS. Names use letters, digits, `-` and `_` |
| `VALKEY_ADMIN_MCP_USERNAME` | none | Valkey username for every target |
| `VALKEY_ADMIN_MCP_PASSWORD` | none | Valkey password for every target |
| `VALKEY_ADMIN_MCP_PORT` | `8081` | Port the MCP server listens on |
| `VALKEY_ADMIN_URL` | `ws://localhost:8080` | Valkey Admin server websocket |
| `VALKEY_ADMIN_MCP_ORIGIN` | `valkey-admin-mcp://localhost` | Origin sent to the Valkey Admin server |
| `VALKEY_ADMIN_WS_TOKEN` | none | Token sent to the Valkey Admin server. Set by the server when it starts the MCP server; do not set it yourself |
| `VALKEY_HOST` | `localhost` | Header mode: default Valkey host |
| `VALKEY_PORT` | `6379` | Header mode: default Valkey port |
| `VALKEY_USERNAME` | none | Header mode: default Valkey username |
| `VALKEY_PASSWORD` | none | Header mode: default Valkey password |
| `VALKEY_TLS` | `false` | Header mode: default TLS setting |

The `VALKEY_*` connection variables apply only in header mode, to requests that send no `X-Valkey-*` headers. When the Valkey Admin server starts the MCP server, the MCP server inherits `VALKEY_HOST`, `VALKEY_PORT` and `VALKEY_TLS` from the server's own environment, but not `VALKEY_USERNAME` or `VALKEY_PASSWORD`, so requests without headers connect without credentials.

## Tools

| Tool | Returns | Parameters | Standalone | Cluster |
|---|---|---|---|---|
| `get_server_info` | INFO and memory data | None | Yes | Connected node only |
| `get_big_keys` | Largest keys by memory, from the latest stored scan | `topN` (default 20, at most the collector's `topN`) | Yes | All nodes |
| `get_hot_keys` | Most frequently accessed keys | `count` (default 20) | No | All nodes |
| `get_command_logs` | Recent slow commands, large requests or large replies, largest first | `type` (`slow`, `large-request` or `large-reply`, default `slow`), `count` (default 20, max 100) | Yes | All nodes |
| `get_cluster_topology` | Every node's address, role and primary, with memory, CPU and warnings per primary | None | No | All nodes |
| `get_key_metadata` | Type, TTL, memory use and element count of named keys, never their values | `keys` (1 to 100 key names) | Yes | All nodes |

`get_hot_keys` requires cluster mode, `cluster-slot-stats-enabled yes` and an LFU `maxmemory-policy` such as `allkeys-lfu` on at least one primary. A primary without them is listed in `nodeErrors` with the reason.

`get_command_logs` reads `COMMANDLOG`, which needs Valkey 8.1 or later. Each node keeps its latest entries per log, so results show recent activity, not a time range. Results include the command name and argument count only, never the arguments, so key names and values stay out.

`get_cluster_topology` returns the same data as the Cluster Topology view. Memory and CPU come from `INFO` on the primaries, so replicas are listed with their role and primary but no figures. CPU use compares two samples, so the first call after connecting waits about a second for the second sample.

`get_key_metadata` runs `TYPE`, `TTL`, `MEMORY USAGE` and, for hash, list, set, sorted set and stream keys, the matching length command (`HLEN`, `LLEN`, `SCARD`, `ZCARD` or `XLEN`). It never reads values. `MEMORY USAGE` samples large collections, so memory use is approximate. Keys that do not exist are returned with `exists: false`. In cluster mode each key is read from the node that owns it.

`get_big_keys` and `get_hot_keys` add no load to the nodes. They read the latest scan that the collector stored for the database of the connection: every key for big keys (every 10 min by default), and the keys of the hottest slots for hot keys (every 1 min by default). `scannedAt` and `collectedAt` give the time of that scan. A reply has at most the `topN` that the collector stores for each node (50 by default).

## Add it to your AI assistant

Create one MCP entry for each Valkey deployment you want to reach. For a cluster, one entry is enough: point it at any node, and Valkey Admin detects the cluster and finds the other nodes.

### Targets

Each target has its own URL, and the only header is the token:

```bash
claude mcp add --transport http valkey-prod http://localhost:8080/mcp/prod \
  --header "Authorization: Bearer <token>"
```

### Headers

All entries use the same URL, and the `X-Valkey-*` headers choose the deployment:

```bash
claude mcp add --transport http valkey-standalone http://localhost:8081/mcp \
  --header "X-Valkey-Port: 6379"

claude mcp add --transport http valkey-cluster http://localhost:8081/mcp \
  --header "X-Valkey-Port: 7001"
```

### Other assistants

Most assistants accept the same settings as JSON, though the file location and exact format vary by assistant:

```json
{
  "mcpServers": {
    "valkey-prod": {
      "type": "http",
      "url": "http://localhost:8080/mcp/prod",
      "headers": { "Authorization": "Bearer <token>" }
    },
    "valkey-standalone": {
      "type": "http",
      "url": "http://localhost:8081/mcp",
      "headers": { "X-Valkey-Port": "6379" }
    }
  }
}
```

## Connection headers

Header mode only.

| Header | Default | Purpose |
|---|---|---|
| `X-Valkey-Host` | `localhost` | Valkey host, as seen by the Valkey Admin server |
| `X-Valkey-Port` | `6379` | Valkey port |
| `X-Valkey-Username` | none | Valkey username |
| `X-Valkey-Password` | none | Valkey password |
| `X-Valkey-Tls` | `false` | Set to `true` to use TLS |

If a request sends any `X-Valkey-*` header, the headers replace the `VALKEY_*` connection variables completely. Unset headers use the defaults above, not the environment values.

Assistants may store headers in plain text in their config files. To keep passwords out of them, use targets.

## Read-only Valkey user

Connect as a dedicated user that can see key names, types and sizes, but cannot read values or write. The rule allows only the commands the tools use. Rules apply in order: `-@dangerous` must come after `+@connection`, to take away `CLIENT KILL` and `CLIENT LIST`:

```
ACL SETUSER mcp_readonly reset on >password ~* +@connection -@dangerous +dbsize +scan +type +ttl +memory|usage +object|freq +hlen +llen +scard +zcard +xlen +info +memory|stats +cluster|slots +cluster|slot-stats +commandlog|get +command|info
```

The rule starts with `reset`, so it always produces the same read-only user, even when run again. If a user with that name already exists, it loses its earlier grants and passwords, and any client that logs in as it stops working. Pick a user name that nothing else uses.

| Allowed | Used for |
|---|---|
| `@connection` | Connecting |
| `DBSIZE`, `SCAN`, `TYPE`, `TTL`, `MEMORY USAGE`, `OBJECT FREQ` | Big keys, hot keys, key metadata |
| `HLEN`, `LLEN`, `SCARD`, `ZCARD`, `XLEN` | Element counts in key metadata |
| `INFO`, `MEMORY STATS` | Server info and the dashboard data |
| `CLUSTER SLOTS`, `CLUSTER SLOT-STATS` | Finding cluster nodes, cluster topology, hot keys |
| `COMMANDLOG GET`, `COMMAND INFO` | Command logs |

Reading values, such as `GET`, `HGETALL` or `JSON.GET`, is blocked. Writes, `FLUSHALL`, `CONFIG GET`, `CONFIG SET`, `KEYS`, `MONITOR`, `CLIENT KILL` and the other admin commands stay blocked.

`COMMANDLOG GET` is allowed for command logs. Valkey keeps up to 128 bytes of each argument of slow or large commands in that log, so parts of values can appear there. `get_command_logs` returns only the command name and argument count.

The collector tools read the shared metrics collectors, and the [access check](#access-check) tests the MCP user's privileges for the data of each tool on each node that the data comes from. The user needs the commands of that data, as in the table above.

- Create the user on every node. A cluster does not replicate ACL users.
- Persist it with `ACL SAVE` when the node uses an ACL file, or `CONFIG REWRITE` when users live in `valkey.conf`. Otherwise it is lost on restart.
- On ElastiCache, create the user in the console or with the AWS CLI. Use the rule without the user name, `reset` and `>password` as its access string, and add the user to the cluster's user group. User groups need in-transit encryption, so use `valkeys://` in the target.
- Give the MCP server the same username and password for every target, with `VALKEY_ADMIN_MCP_USERNAME` and `VALKEY_ADMIN_MCP_PASSWORD`.
- New tools may need more commands, so check this rule after upgrading.
- If a collector tool fails with `does not have the privileges`, the error names the node and the missing command, or the key rule that the tool needs (`~*` or `%R~*`). Add the command with `+<command>`, or give the user the key rule. `get_cluster_topology` and `get_key_metadata` return the `NOPERM` message.

## Access check

The tools that read collector data (`get_server_info`, `get_big_keys`, `get_hot_keys` and `get_command_logs`) read the shared metrics collectors of the Valkey Admin server. The deployment needs an entry in the collector file. See [Collectors](../../docs-site/src/content/docs/configuration/collectors.md).

Before each call, the tool asks for the access check of the page that shows the same data, as the UI does. The check tests the MCP user's privileges for that data on every node that the data comes from. The tool reads the data only when the check allows it. Otherwise it fails with the text of the state:

| State | Tool error | What to do |
|---|---|---|
| `denied` | `The Valkey user <user> does not have the privileges for this data. <reason> (node <host:port>).` | Add the command or the key rule in the reason to the user on that node |
| `not-configured` | `Metrics collection is not configured in Valkey Admin ...` | Add a collector file to the Valkey Admin server |
| `not-collected` | `The collector does not scan database N. An operator can add the database ...` | `get_big_keys` and `get_hot_keys` only. Add the database to `settings.databases` in the collector file |
| `not-bound` | `No metrics collector of Valkey Admin covers this target ...` | Add the deployment to the collector file. If it has an entry, the collector was starting or in `error`: check the server log, and call the tool again when the collector is ready |
| `not-ready` | `Metrics collection is starting ...` | The tool tries again for a few seconds. Try again shortly |
| `check-unavailable` | `Valkey Admin cannot check the privileges ...` | The service blocks the check for this data, for example big keys and hot keys on Memorystore |
| `not-verified` | `Valkey Admin could not check the privileges ... on <host:port>` | A node did not answer the check. Try again later |

`get_cluster_topology` and `get_key_metadata` read no collector data, so they have no access check.

## Check the connection

In Claude Code, run `/mcp` and confirm the entry is connected, then ask:

> Get the big keys for my cluster.

If a cluster result is correct, `nodeId` shows keys from more than one node and `nodeErrors` is empty. Nodes can legitimately be missing from the top results when many keys tie on size.

## Troubleshooting

| Error | What to do |
|---|---|
| `401 Unauthorized` | Send `Authorization: Bearer <token>` with the value of `VALKEY_ADMIN_MCP_TOKEN` |
| `404 Unknown MCP target` | With targets, use `/mcp/<name>` with a name from `VALKEY_ADMIN_MCP_TARGETS`. Without them, use `/mcp` |
| `400 X-Valkey-* headers are not accepted ...` | Remove the `X-Valkey-*` headers from the client. With targets, the URL chooses the deployment |
| `503` from `/mcp` | The MCP server is not running. Check the Valkey Admin server log: a missing token or targets, a short token or an invalid target entry stops it |
| `Cannot reach Valkey Admin at ...` | Start the Valkey Admin server and check `VALKEY_ADMIN_URL`. If it is running, add the MCP origin to its `VALKEY_ADMIN_ALLOWED_WS_ORIGINS`, because a rejected origin shows this same error |
| `No reply from Valkey Admin for ...` | The request passed its time limit: 20 seconds for the connect and the access check, 10 seconds for the data. Try again |
| `Hot keys use cluster slot stats, which need ...` | Apply the settings listed in the error |
| `Command logs need Valkey 8.1 or later ...` | `get_command_logs` needs Valkey 8.1 or later. Upgrade the nodes, or use the other tools |
| `Metrics collection is starting ...` | The collector is still starting. Tools retry for a few seconds, so try again shortly |
| `... does not have the privileges for this data ...`, or another access state | See [Access check](#access-check) |
| `NOPERM ...` | The Valkey user lacks a command the tools use. See [Read-only Valkey user](#read-only-valkey-user) |

## Security

- **Read-only:** tools take no raw commands, and the client refuses any websocket action that isn't on its allowlist.
- **Caller check:** the server binds to `127.0.0.1` and refuses non-local `Origin` headers. With `VALKEY_ADMIN_MCP_TOKEN` set, every request must send the token. Without it, the `Host` header must be local, and any local program can call it.
- **Server-chosen targets:** with `VALKEY_ADMIN_MCP_TARGETS`, a caller can reach only the listed deployments, with the MCP server's own credentials, and never sends a host or password. In header mode, a caller can point the Valkey Admin server at any host it can reach, which is why an exposed server requires targets.
- **Least privilege:** connect with a dedicated read-only Valkey user, not `default`, as in [Read-only Valkey user](#read-only-valkey-user). Valkey's ACL is the real access control.
- **Data sent to the assistant:** tool results, including key names, go to your AI assistant and its model provider.
