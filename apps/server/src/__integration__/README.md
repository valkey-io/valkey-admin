# Integration tests

End-to-end tests that drive the server's WebSocket API against a live Valkey stack containing both a 6-node cluster (the cluster suites) and a single standalone instance (the db-aware connection suite). Both come up from a single docker-compose file.

## Quick run

With Podman, use `podman compose` in place of `docker compose`. On Apple silicon, set `DOCKER_PLATFORM=linux/arm64`.

```bash
docker compose -f docker/docker-compose.test.yml up -d --build --wait
npm run test:integration
docker compose -f docker/docker-compose.test.yml down -v
```

## Stack

- **Cluster:** `valkey-7001..7006` on ports `7001..7006`. Initialized by the `cluster-init` service and seeded by `populate`. Used by `cluster-topology`, `connection`, `key-browser`, `key-metadata`, `monitoring`, and `send-command` integration tests via `defaultConnectionDetails()`.
- **Standalone:** `valkey-standalone` on port `6379`. No cluster mode. Used by the "two databases" test in `connection.integration.test.ts` via `defaultStandaloneConnectionDetails(db)` to verify that `(host, port, db)` triples produce isolated clients.
- **Second cluster:** `valkey-u7011..7013` on ports `7011..7013`, three primaries with no replicas and `cluster-databases 4`. No collector covers it. `cluster_init.sh` forms it when `SECOND_CLUSTER_NODES` is set. Used by `cluster-records.integration.test.ts` for the server-id rules.
- **Configured collectors:** `docker/collectors.test.yml` defines `integration` (the cluster) and `standalone`, with the account `va_collector`/`collector`. `cluster_init.sh` creates the account on the cluster nodes when `COLLECTOR_USER` is set, and the standalone node gets it from its `--user` arguments.
- **ACL users:** Every node has the users `appuser`/`admin` (all commands) and `restricted`/`restricted` (all commands except `ACL` and `COMMANDLOG`). The standalone node also keeps the passwordless `default` user. `cluster_init.sh` sets the cluster users on every run, and the standalone node gets them from its `--user` arguments. `identity-isolation.integration.test.ts` uses the two users to check that users who connect as different Valkey users share no client and no metrics collector. The cluster nodes also have `nodepages`/`nodepages` (all commands), which only `node-pages.integration.test.ts` uses: it counts that user's connections on each primary with `CLIENT LIST`, so no other test may connect as it.
- **OpenTelemetry Collector:** `otel-collector` runs with `examples/otel/otel-collector-config.yaml` and exposes Prometheus metrics on port `8889`. The app runs with `METRICS_OTEL_ENABLED=true`, `OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318` and `OTEL_RESOURCE_ATTRIBUTES=service.namespace=integration`, so every metrics collector it spawns pushes OTLP to it. `otel-export.integration.test.ts` reads `http://localhost:8889/metrics`.

- **Failed-connect AUTH check:** `auth-probe-retry.integration.test.ts` sends connects with a wrong password to the standalone node. It reads Valkey's `ACL LOG` for that user and fails if any AUTH attempt arrives in the 30 seconds after the rejections. This guards against a probe that keeps retrying AUTH, as a Glide probe does ([valkey-glide#3352](https://github.com/valkey-io/valkey-glide/issues/3352)).

## Note

Integration tests are run serially to prevent race conditions. Each `connectionId` is now `buildConnectionId(host, port, db)`, so tests targeting the same `host:port` with the default `db: 0` share an id. The two-database test intentionally uses two distinct `connectionId`s to exercise per-`db` keying.
