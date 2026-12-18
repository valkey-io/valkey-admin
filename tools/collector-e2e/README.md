# Collector end-to-end test bed

Local Valkey servers for the collector end-to-end tests (`npm run test:e2e --workspace=apps/metrics`, and later `--workspace=apps/server`). The scripts start `valkey-server` processes directly, with no container. CI runs the metrics e2e tests in `.github/workflows/collector-e2e.yml`, with the binaries from the `valkey/valkey` image.

## Requirements

- `valkey-server` and `valkey-cli` 9.0 or later on `PATH`.
- Node 22.

## Commands

Run the commands from the repository root.

| Command | Result |
|---------|--------|
| `tools/collector-e2e/start.sh` | Starts a cluster with 3 primaries and 3 replicas (`cluster-databases 4`), and one standalone node. The ports go to `tools/collector-e2e/.env`. |
| `tools/collector-e2e/start.sh --latency 100` | Starts a separate cluster with 3 primaries. Each node announces the port of a latency proxy, so every client connection to a node goes through a proxy that adds 100 ms in each direction. The ports go to `tools/collector-e2e/.env.latency`. |
| `tools/collector-e2e/stop.sh` | Stops all servers and proxies, and deletes their data. |

The scripts pick free ports at random. The data is in `$TMPDIR/valkey-admin-collector-e2e`. Set `COLLECTOR_E2E_DIR` to use another directory.

## Users

Each node gets the same users:

| User | ACL | Use |
|------|-----|-----|
| `va_collector` | Read-only keys, MONITOR, and the commands of the access check | The collector |
| `va_nodry` | The collector account with no `acl\|dryrun`, `acl\|getuser` or `client\|list` | The probe fallback |
| `alice` | `~* &* +@all` | All keys |
| `bob` | `~app:* &* +@all` | Some keys |
| `carol` | `%W~* &* +@all` | Write-only keys |
| `dave` | `~app:*` with a selector `(~other:* +@all)` | A selector |
| `erin` | `~* &* +@all -commandlog -monitor` | No command logs and no MONITOR |
| `rdb` | `%R~* &* +@all` | Read-only keys |
| `frank` | `~* &* +@all resetdbs db=0,1` | Databases 0 and 1 only |

The collector password is `collector-e2e` and the user password is `user-e2e`. Set `COLLECTOR_E2E_COLLECTOR_PASSWORD` and `COLLECTOR_E2E_USER_PASSWORD` to change them. The passwords are for local tests only.

## Latency proxy

`latency-proxy.mjs` writes `proxy-<port>.json` in the data directory. For each client connection, the file has the request bursts and the command names in each burst, but no argument. A burst is the bytes that a client sends with no reply in between, so commands that a client sends in parallel are one burst. The tests use the count to check that the access check sends at most 2 rounds of commands to each node.
