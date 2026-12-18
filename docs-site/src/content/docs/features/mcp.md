---
title: AI Assistants (MCP)
description: Let AI assistants such as Claude Code and Cursor read Valkey data through Valkey Admin
---

Valkey Admin includes a read-only [MCP](https://modelcontextprotocol.io) server. AI assistants that support MCP, such as Claude Code and Cursor, can use it to read server info, big keys, hot keys, command logs, cluster topology and key metadata from your Valkey deployments.

```
AI assistant --HTTP--> MCP server --WebSocket--> Valkey Admin server --> Valkey
```

The MCP server never connects to Valkey directly. It talks to the Valkey Admin server like one more browser tab, and the server does the Valkey work.

The MCP server needs Web mode, as in Docker and Kubernetes. It is not available in the desktop app in this release.

## Tools

| Tool | Returns | Parameters | Standalone | Cluster |
|---|---|---|---|---|
| `get_server_info` | INFO and memory data | None | Yes | Connected node only |
| `get_big_keys` | Largest keys by memory, from the latest stored scan | `topN` (default 20, at most the collector's `topN`) | Yes | All nodes |
| `get_hot_keys` | Most frequently accessed keys | `count` (default 20) | No | All nodes |
| `get_command_logs` | Recent slow commands, large requests or large replies, largest first | `type` (`slow`, `large-request` or `large-reply`, default `slow`), `count` (default 20, max 100) | Yes | All nodes |
| `get_cluster_topology` | Every node's address, role and primary, with memory, CPU and warnings per primary | None | No | All nodes |
| `get_key_metadata` | Type, TTL, memory use and element count of named keys, never their values | `keys` (1 to 100 key names) | Yes | All nodes |

`get_hot_keys` requires cluster mode, `cluster-slot-stats-enabled yes` and an LFU `maxmemory-policy` such as `allkeys-lfu` on at least one primary. A primary without them is listed in `nodeErrors` with the reason. See [Hot Slots Detection](/features/activity/#hot-slots-detection-recommended).

`get_command_logs` reads `COMMANDLOG`, which needs Valkey 8.1 or later. Each node keeps its latest entries per log, so results show recent activity, not a time range. Results include the command name and argument count only, never the arguments, so key names and values stay out. See [Command Logs](/features/activity/#command-logs).

`get_cluster_topology` returns the same data as the [Cluster Topology](/features/cluster-topology/) view. Memory and CPU come from `INFO` on the primaries, so replicas are listed with their role and primary but no figures. CPU use compares two samples, so the first call after connecting waits about a second for the second sample.

`get_key_metadata` runs `TYPE`, `TTL`, `MEMORY USAGE` and, for hash, list, set, sorted set and stream keys, the matching length command (`HLEN`, `LLEN`, `SCARD`, `ZCARD` or `XLEN`). It never reads values. `MEMORY USAGE` samples large collections, so memory use is approximate. Keys that do not exist are returned with `exists: false`. In cluster mode each key is read from the node that owns it.

`get_big_keys` and `get_hot_keys` add no load to the nodes. They read the latest scan that the collector stored for the database of the connection: every key for big keys (every 10 min by default), and the keys of the hottest slots for hot keys (every 1 min by default). `scannedAt` and `collectedAt` give the time of that scan. A reply has at most the `topN` that the collector stores for each node (50 by default).

## Enable it in Docker

Set `VALKEY_ADMIN_MCP_ENABLED=true`, a token of at least 32 characters and the Valkey deployments the assistant may read:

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

The Valkey Admin server starts the MCP server and serves each target on port `8080`, at `/mcp/<target>`. Here those are `http://localhost:8080/mcp/prod` and `http://localhost:8080/mcp/cache`. Every request must send `Authorization: Bearer <token>`, with the token printed above.

The server does not start the MCP server unless both the token and the targets are set, and its log names what is missing. Target hosts are resolved inside the container, so use `host.docker.internal` for Valkey on your machine, or the service name for Valkey in the same Compose project. On Linux, `host.docker.internal` resolves only with Docker Desktop; with Docker Engine, add `--add-host=host.docker.internal:host-gateway` to `docker run`.

See [MCP Server](/configuration/server/#mcp-server) for every variable.

## Add it to your AI assistant

Add one entry per target. For a cluster, one target is enough: point it at any node, and Valkey Admin finds the other nodes.

```bash
claude mcp add --transport http valkey-prod http://localhost:8080/mcp/prod \
  --header "Authorization: Bearer <token>"
```

Other assistants accept the same settings as JSON, though the file location and exact format vary:

```json
{
  "mcpServers": {
    "valkey-prod": {
      "type": "http",
      "url": "http://localhost:8080/mcp/prod",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

In Claude Code, run `/mcp` to confirm the entry is connected, then ask for the big keys of that deployment.

## Read-only Valkey user

Connect as a dedicated Valkey user that can see key names, types and sizes, but cannot read values or write. The rule allows only the commands the tools use. Rules apply in order: `-@dangerous` must come after `+@connection`, to take away `CLIENT KILL` and `CLIENT LIST`:

```
ACL SETUSER mcp_readonly reset on >password ~* +@connection -@dangerous +dbsize +scan +type +ttl +memory|usage +object|freq +hlen +llen +scard +zcard +xlen +info +memory|stats +cluster|slots +cluster|slot-stats +commandlog|get +command|info
```

| Allowed | Used for |
|---|---|
| `@connection` | Connecting |
| `DBSIZE`, `SCAN`, `TYPE`, `TTL`, `MEMORY USAGE`, `OBJECT FREQ` | Big keys, hot keys, key metadata |
| `HLEN`, `LLEN`, `SCARD`, `ZCARD`, `XLEN` | Element counts in key metadata |
| `INFO`, `MEMORY STATS` | Server info and the dashboard data |
| `CLUSTER SLOTS`, `CLUSTER SLOT-STATS` | Finding cluster nodes, cluster topology, hot keys |
| `COMMANDLOG GET`, `COMMAND INFO` | Command logs |

The rule starts with `reset`, so it always produces the same read-only user, even when run again. If a user with that name already exists, it loses its earlier grants and passwords, and any client that logs in as it stops working. Pick a user name that nothing else uses.

The tools that read collector data (server info, big keys, hot keys, command logs) read the shared [collectors](/configuration/collectors/). They need a collector for the target in the collector file, and the [access check](#access-check) tests the user's privileges for the data of each tool on each node that the data comes from.

- Reading values, such as `GET`, `HGETALL` or `JSON.GET`, is blocked. Writes, `FLUSHALL`, `CONFIG GET`, `CONFIG SET`, `KEYS`, `MONITOR` and `CLIENT KILL` stay blocked.
- `COMMANDLOG GET` is allowed for command logs. Valkey keeps up to 128 bytes of each argument of slow or large commands in that log, so parts of values can appear there. `get_command_logs` returns only the command name and argument count.
- New tools may need more commands, so check this rule after upgrading.
- Create the user on every node. A cluster does not replicate ACL users.
- Persist it with `ACL SAVE` when the node uses an ACL file, or `CONFIG REWRITE` when users live in `valkey.conf`. Otherwise it is lost on restart.
- On ElastiCache, create the user in the console or with the AWS CLI. Use the rule without the user name, `reset` and `>password` as its access string, and add the user to the cluster's user group. User groups need in-transit encryption, so use `valkeys://` in the target.
- If a collector tool fails with `does not have the privileges`, the error names the node and the missing command, or the key rule that the tool needs (`~*` or `%R~*`). Add the command with `+<command>`, or give the user the key rule. `get_cluster_topology` and `get_key_metadata` return the `NOPERM` message.

## Access check

Before each call, a collector tool asks for the access check of the page that shows the same data, as the UI does: the dashboard for `get_server_info`, and the activity page for the other tools. The tool reads the data only when the check allows it. Otherwise it fails with the text of the state. See [access states](/configuration/collectors/#access-check) for when each state applies.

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

## Security

- **Read-only:** the tools take no raw commands, and the MCP server sends only an allowlist of read actions to the Valkey Admin server.
- **Token:** every request must send `VALKEY_ADMIN_MCP_TOKEN`. Requests with a non-local `Origin` are refused.
- **Server-chosen targets:** an assistant can reach only the listed deployments, with the MCP server's own credentials. It never sends a host or password, and `X-Valkey-*` connection headers are refused.
- **Least privilege:** Valkey's ACL is the real access control, so use the [read-only user](#read-only-valkey-user), not `default`.
- **Data sent to the assistant:** tool results, including key names, go to your AI assistant and its model provider.

Valkey Admin itself has no authentication, so keep publishing port `8080` on loopback, as in the example above. See [Docker Deployment](/deployment/docker/).

## Troubleshooting

| Error | What to do |
|---|---|
| `401 Unauthorized` | Send `Authorization: Bearer <token>` with the value of `VALKEY_ADMIN_MCP_TOKEN` |
| `404 Unknown MCP target` | Use `/mcp/<name>` with a name from `VALKEY_ADMIN_MCP_TARGETS` |
| `400 X-Valkey-* headers are not accepted ...` | Remove the `X-Valkey-*` headers from the assistant. The URL chooses the deployment |
| `404` from `/mcp` | `VALKEY_ADMIN_MCP_ENABLED` is not `true` |
| `503` from `/mcp` | The MCP server is not running. The Valkey Admin server log says why: a missing token or targets, a short token or an invalid target entry |
| `No reply from Valkey Admin for ...` | The request passed its time limit: 20 seconds for the connect and the access check, 10 seconds for the data. Try again |
| `... does not have the privileges for this data ...`, or another access state | See [Access check](#access-check) |
| `Hot keys use cluster slot stats, which need ...` | Apply the settings listed in the error |
| `Command logs need Valkey 8.1 or later ...` | `get_command_logs` needs Valkey 8.1 or later. Upgrade the nodes, or use the other tools |
| `Metrics collection is starting ...` | The collector is still starting. Tools retry for a few seconds, so try again shortly |
| `NOPERM ...` | The Valkey user lacks a command the tools use. See [Read-only Valkey user](#read-only-valkey-user) |
| `WRONGPASS ...` | Check `VALKEY_ADMIN_MCP_USERNAME` and `VALKEY_ADMIN_MCP_PASSWORD`, and that the user exists on every node |

## Development

`npm run dev` starts the MCP server on `http://localhost:8081/mcp` next to the frontend and the server, without a token or targets. There, the assistant chooses the deployment with `X-Valkey-*` headers. See the [MCP server README](https://github.com/valkey-io/valkey-admin/blob/main/apps/mcp/README.md).
