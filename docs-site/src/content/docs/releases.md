---
title: What's New
description: Release notes and changelog for Valkey Admin
sidebar:
  order: 0
---

## v1.5.1

Release Date: December 2026

### Key Features

**Raw mode for string values**: The string editor keeps the line breaks of the value. Before, a save changed every CRLF and CR line break to LF. The header shows **Line breaks: CRLF**, **Line breaks: CR** or **Line breaks: mixed**, and new lines use the style of the value. Turn on **Raw** to see the value with `valkey-cli` style escapes, such as `\r\n`, `\t` and `\x00`. Values with mixed line breaks always open in Raw mode. A save with no changes writes nothing to the key. See [Line Breaks and Raw Mode in String Values](/features/key-browser/#line-breaks-and-raw-mode-in-string-values). ([#613](https://github.com/valkey-io/valkey-admin/issues/613), [#653](https://github.com/valkey-io/valkey-admin/pull/653))

![Key Browser Raw mode](../../assets/releases/v1.5.1/key_browser_raw_mode.png)

### Upgrade Notes

- **Docker Compose:** `docker/docker-compose.yml` and the Docker examples now publish the port on loopback only (`127.0.0.1:8080:8080`). To open the UI from another machine, remove `127.0.0.1:` from the port line, and put an authenticating proxy in front of the server. In Web mode, the server logs a warning at startup when it listens on an address that is not loopback and `VALKEY_ADMIN_ALLOWED_WS_ORIGINS` is not set. The Docker image logs this warning also on a loopback publish, because the server cannot see the `-p` host address. See [Docker Compose](/deployment/docker/#docker-compose) ([#674](https://github.com/valkey-io/valkey-admin/pull/674))
- **Desktop app:** the server of the desktop app always listens on `127.0.0.1:8080`, and ignores `PORT` and `SERVER_BIND_HOST`. When another process holds the port, the app quits at startup and shows no message. See [The desktop app quits at startup](/reference/troubleshooting/#the-desktop-app-quits-at-startup) ([#662](https://github.com/valkey-io/valkey-admin/issues/662), [#667](https://github.com/valkey-io/valkey-admin/pull/667))
- **DNS failover without certificate verification:** a standalone connection with no TLS certificate verification stays on the IP address that the host name had at connect. After a DNS failover, writes fail with `READONLY`. Close the connection and connect again. See [Limitations](/reference/limitations/#authentication--access-control) ([#673](https://github.com/valkey-io/valkey-admin/pull/673))

### Fixes

- The desktop window connected to `ws://localhost:8080`, but the server listens on `127.0.0.1` only. Chromium tries `[::1]` first, so another local user who listened on `[::1]:8080` got the WebSocket token and the passwords. The window now connects to `ws://127.0.0.1:8080`, and the app quits when its server cannot start or stops ([#662](https://github.com/valkey-io/valkey-admin/issues/662), [#667](https://github.com/valkey-io/valkey-admin/pull/667))
- The failed authentication limit counted each spelling of a host separately. `127.1`, `2130706433`, `localhost` and any DNS name of a node each got 10 attempts, and a wildcard DNS name gave an unlimited number. The limit now counts by the IP address that the connection reached. Without TLS certificate verification, the working client also connects to that IP address, so a DNS answer that changes after the check cannot send the password to another node ([#673](https://github.com/valkey-io/valkey-admin/pull/673))
- The shipped Docker examples published port 8080 on every host interface. Web mode has no authentication, so any host that could reach the machine could use the server. On Linux, a published port also skips `ufw` rules. The examples now publish on `127.0.0.1` only ([#674](https://github.com/valkey-io/valkey-admin/pull/674))
- A connect that verified TLS certificates could get the client of a connect with no verification. A retry with no verification could also replace the verified client of other tabs. The server now keeps separate clients and cluster records for each set of TLS, certificate verification and CA file settings ([#644](https://github.com/valkey-io/valkey-admin/issues/644), [#666](https://github.com/valkey-io/valkey-admin/pull/666))
- A list save wrote edits and deletes to other rows when another client changed the list after the Key Browser loaded it. The server now compares each edited or deleted element with the loaded value. When a value is different, the save writes nothing and shows "The list changed after it was loaded". See [Saving List Edits](/features/key-browser/#saving-list-edits) ([#629](https://github.com/valkey-io/valkey-admin/issues/629), [#670](https://github.com/valkey-io/valkey-admin/pull/670))
- Send Command failed on replies that are not valid UTF-8. `LPOP` and `GETDEL` removed the value and showed an empty reply, so the value was lost. Replies now show binary bytes as `\xNN` escapes ([#614](https://github.com/valkey-io/valkey-admin/issues/614), [#620](https://github.com/valkey-io/valkey-admin/pull/620))
- Send Command showed the reply of an older command when the page had a frame ([#647](https://github.com/valkey-io/valkey-admin/issues/647), [#654](https://github.com/valkey-io/valkey-admin/pull/654))
- A connection deleted during its connect attempt saved a broken entry, and then the UI did not load. The app now ignores late results for deleted connections, and removes saved entries with no connection details on load ([#615](https://github.com/valkey-io/valkey-admin/issues/615), [#619](https://github.com/valkey-io/valkey-admin/pull/619))
- A collector `/memory` or `/cpu` request with a very large `until` made the collector run out of heap. The collector now limits `since` and `until` to the retention window ([#646](https://github.com/valkey-io/valkey-admin/issues/646), [#669](https://github.com/valkey-io/valkey-admin/pull/669))

### Contributors

@ArgusLi, @CodingDutchman, @RajGahoi, @jwc1love

**Full Changelog**: [v1.5.0...v1.5.1](https://github.com/valkey-io/valkey-admin/compare/v1.5.0...v1.5.1)

**Release**: [GitHub Releases](https://github.com/valkey-io/valkey-admin/releases/tag/v1.5.1)

**Container Images**:
- Docker Hub: `docker pull valkey/valkey-admin:1.5.1`
- GHCR: `docker pull ghcr.io/valkey-io/valkey-admin:1.5.1`
- ECR Public: `docker pull public.ecr.aws/valkey/valkey-admin:1.5.1`

---

## v1.5.0

Release Date: December 2026

### Key Features

**Shared collectors from a collector file**: The operator lists the metrics collectors in one YAML file, the collector file. Each entry covers one cluster or one standalone node, with a dedicated Valkey account. The server starts one collector process for each entry, and starts it again when it stops. A collector polls every primary of its cluster with one client, and follows failover and resharding with no restart. All users share the collectors, so the number of users does not change the load on Valkey or the memory of the server. In Docker and Kubernetes, set `VALKEY_ADMIN_COLLECTORS_FILE`. The desktop app reads `<userData>/collectors.yml`. With no file, no collector runs. See [Collectors](/configuration/collectors/). ([#649](https://github.com/valkey-io/valkey-admin/pull/649))

**Access check for each user**: Before a page shows collector data, the collector checks that the user's own Valkey account may get the same data. It finds the user's connection with `CLIENT LIST`, and runs `ACL DRYRUN` for each command of the page on each collected node. The server checks again every 30 s (`VALKEY_ADMIN_ACCESS_RECHECK_MS`), and at once when the collector finds a new primary. A page that does not pass shows the reason, with the missing permission and the node. The MCP collector tools use the same check. See [Access check](/configuration/collectors/#access-check). ([#649](https://github.com/valkey-io/valkey-admin/pull/649))

**Stored scans and one shared MONITOR run**: Big keys and hot keys from hot slots come from scans that the collector runs on a schedule. By default, the big keys scan runs every 10 min, and the hot slots scan every 1 min. Opening the tab or pressing Refresh sends no command to Valkey. All users of a collector share one MONITOR run, and the MONITOR banner shows who started and stopped it. The run stops by itself after `maxRunMs` (15 min by default). Hot keys from MONITOR and the key count chart now show only the database of the connection. See [Activity](/features/activity/). ([#649](https://github.com/valkey-io/valkey-admin/pull/649))

**Kubernetes in one pod**: Kubernetes runs the same image as Docker, as one Deployment with one replica. The server starts the collectors inside the pod, so the Valkey pods have no metrics sidecar. The collector file comes from a ConfigMap, the collector passwords come from a Secret volume, and the history is on a PersistentVolumeClaim. See [Kubernetes deployment](/deployment/kubernetes/). ([#649](https://github.com/valkey-io/valkey-admin/pull/649))

**Binary elements in collection keys**: Hash, list, set, sorted set and stream keys that contain elements that are not valid UTF-8 now open. Before, the Key Browser hid the whole key. Binary elements show escaped as `\xNN`, with a **binary** badge, and are read-only. Text elements in the same key stay editable. See [Binary Data](/features/key-browser/#binary-data). ([#557](https://github.com/valkey-io/valkey-admin/pull/557))

**More MCP tools**: The MCP server has three new read-only tools. `get_command_logs` returns slow commands, large requests and large replies, with the command name and the argument count only. `get_cluster_topology` returns the address, role and primary of each node, with memory and CPU for each primary. `get_key_metadata` returns the type, TTL, memory use and element count of named keys, and never their values. See [AI Assistants (MCP)](/features/mcp/). ([#616](https://github.com/valkey-io/valkey-admin/pull/616), [#624](https://github.com/valkey-io/valkey-admin/pull/624), [#631](https://github.com/valkey-io/valkey-admin/pull/631))

### Changed Defaults

Review these before upgrading. See the [collectors](/configuration/collectors/), [server](/configuration/server/) and [metrics](/configuration/metrics/) configuration references for details.

| Setting | v1.4.0 | v1.5.0 | What to do |
|---------|--------|--------|------------|
| Metrics collectors | One collector for each primary of each connected Valkey identity, and collectors for `VALKEY_HOST` and `VALKEY_PORT` | One collector for each entry of the collector file. With no file, the collector features show "Metrics collection is not configured" | Write a collector file, and create the collector account on every node. See [Migration](/configuration/collectors/#migration-from-per-user-collectors) ([#649](https://github.com/valkey-io/valkey-admin/pull/649)) |
| `VALKEY_HOST`, `VALKEY_PORT`, `VALKEY_USERNAME`, `VALKEY_PASSWORD`, `VALKEY_DB`, `VALKEY_TLS`, `VALKEY_VERIFY_CERT`, `VALKEY_ENDPOINT_TYPE`, `VALKEY_AUTH_TYPE`, `VALKEY_AWS_REGION`, `VALKEY_REPLICATION_GROUP_ID` | Gave a preconfigured connection and its collectors | The server does not read them, and logs one warning at start-up | Add connections in the UI, and define collectors in the collector file. The MCP server still reads `VALKEY_HOST`, `VALKEY_PORT`, `VALKEY_USERNAME`, `VALKEY_PASSWORD` and `VALKEY_TLS` ([#649](https://github.com/valkey-io/valkey-admin/pull/649)) |
| `DEPLOYMENT_MODE=K8` | Kubernetes mode, with the bind address `0.0.0.0` | Read as `Web`, with a warning. It does not change the bind address | Set `DEPLOYMENT_MODE=Web`. Set `SERVER_BIND_HOST=0.0.0.0` when the server must listen on all interfaces. The Docker image already sets it ([#649](https://github.com/valkey-io/valkey-admin/pull/649)) |
| Collector settings | Changed in the Monitoring dialog | Set in the `settings` block of each collector entry. The Monitoring dialog shows them as read-only text | Move the settings that you changed in the UI to the collector file. The upgrade does not keep them ([#649](https://github.com/valkey-io/valkey-admin/pull/649)) |
| Big keys | A scan on request, with **Scan Limit** and a **Scan** button | The latest stored scan of the `bigkeys` epic, every 10 min by default. No Scan Limit and no Scan button. `get_big_keys` has no `scanLimit` | Set `poll_ms` and `topN` of `bigkeys` in the collector file. A scan reads every key, so set a longer `poll_ms` on a node with many keys. See [Key scan fields](/configuration/metrics/#key-scan-fields) ([#649](https://github.com/valkey-io/valkey-admin/pull/649)) |
| MONITOR run | Continued until a user stopped it | Stops after `maxRunMs`: 15 min by default, from 1 min to 1 day | Start the run again to continue, or set a larger `maxRunMs` in the collector file ([#649](https://github.com/valkey-io/valkey-admin/pull/649)) |
| Send Command | Allowed transactions, blocking commands, subscribe modes, `MONITOR`, `CLIENT SETNAME` and other commands that change the connection | Blocked, because Send Command uses the same connection as the Key Browser, the dashboard and MCP | Use `valkey-cli` for these commands. See [Restricted Commands](/features/send-command/#restricted-commands) ([#649](https://github.com/valkey-io/valkey-admin/pull/649)) |

### Upgrade Notes

- **History starts empty.** The new collectors write to `DATA_DIR/collectors/<name>/`. They do not move or read the old history directories (`DATA_DIR/<owner>/<nodeId>/`). You can delete every entry in `DATA_DIR` except `collectors/` ([#649](https://github.com/valkey-io/valkey-admin/pull/649))
- **Kubernetes:** remove the `metrics` sidecar from your Valkey StatefulSet, delete the `valkey-admin-orchestrator-key` Secret, and apply the new `app.yaml` with a collector file and a Secret for the collector passwords. `docker/Dockerfile.server`, `docker/Dockerfile.metrics`, `examples/k8s/metrics-configmap.yaml` and `examples/k8s/valkey-statefulset-sidecar-patch.yaml` are removed. See [Old manifests](/deployment/kubernetes/#old-manifests) ([#649](https://github.com/valkey-io/valkey-admin/pull/649))
- **Desktop app:** create `<userData>/collectors.yml` and restart the app to use the collector features. See [Metrics Collection](/deployment/desktop/#metrics-collection) ([#649](https://github.com/valkey-io/valkey-admin/pull/649))
- **The collector account is privileged.** It can run `MONITOR`, `CLIENT LIST` and `ACL DRYRUN`. Keep its password in a file (`passwordFile`) or an environment variable (`passwordEnv`). The collector file cannot hold a password. See [Collector account](/configuration/collectors/#collector-account) ([#649](https://github.com/valkey-io/valkey-admin/pull/649))
- **Managed services:** Memorystore blocks every `ACL` subcommand, so big keys, hot keys and MONITOR show `check-unavailable`. ElastiCache Serverless cannot run a collector. See [Managed services](/configuration/collectors/#managed-services) ([#649](https://github.com/valkey-io/valkey-admin/pull/649))
- **Cluster connections:** a cluster connection now has one client, and the node pages use it. The node rows of Cluster Topology no longer open their own connections. Node connections that an earlier version saved stay in the list, and each one is now a cluster connection through that node. See [One connection for each cluster](/features/connections/#one-connection-for-each-cluster) ([#649](https://github.com/valkey-io/valkey-admin/pull/649))
- **MCP:** the collector tools (`get_server_info`, `get_big_keys`, `get_hot_keys`, `get_command_logs`) need a collector entry for the target, and pass the access check. The read-only ACL rule changed. It now starts with `reset`, and allows only the commands that the tools use. Run the new rule from [Read-only Valkey user](/features/mcp/#read-only-valkey-user) on every node ([#610](https://github.com/valkey-io/valkey-admin/pull/610), [#642](https://github.com/valkey-io/valkey-admin/pull/642), [#649](https://github.com/valkey-io/valkey-admin/pull/649))
- **Sizing:** memory grows with the number of collectors, not with the number of users: about `(collectors × 150 MB) + 1 GB`. See [Resource Sizing](/deployment/resource-sizing/) ([#649](https://github.com/valkey-io/valkey-admin/pull/649))

### Improvements

- Send Command splits arguments as `valkey-cli` does. Inside double quotes, `\n`, `\t` and `\xHH` are escapes. Inside single quotes, backslashes stay as typed. Unbalanced quotes give `Invalid argument(s)`, and nothing runs ([#622](https://github.com/valkey-io/valkey-admin/pull/622))
- The node dashboard and Send Command on a node use the client of the cluster connection. The node switcher in the page header lists every primary ([#649](https://github.com/valkey-io/valkey-admin/pull/649))
- A cluster with a collector uses the collector name as its cluster id, so the id stays the same through failover, resharding and server restarts ([#649](https://github.com/valkey-io/valkey-admin/pull/649))
- The server picks the hot keys source from the collector topology. It uses hot slots when one collected primary has slot stats and an LFU policy, and MONITOR in other cases. A change of `cluster-slot-stats-enabled` or `maxmemory-policy` shows within one scan, with no reconnect ([#649](https://github.com/valkey-io/valkey-admin/pull/649))
- After a reconnect, a saved cluster page opens with the cluster id from the connect reply. When the server rejects a request, the page shows the reason in a banner and a toast. See [Saved pages after a reconnect](/features/connections/#saved-pages-after-a-reconnect) ([#638](https://github.com/valkey-io/valkey-admin/pull/638))
- Collector data directories have mode `0700`, and data files have mode `0600` ([#649](https://github.com/valkey-io/valkey-admin/pull/649))
- A collector stops when its server exits, also after a crash. A collector that answers no topology read for 30 s is stopped and started again ([#649](https://github.com/valkey-io/valkey-admin/pull/649))

### Fixes

- The collector HTTP API had no authentication and no `Host` check. The server now signs every request with the key of the collector. The signature covers the method, the path, the query, the body and a timestamp. The collector binds to `127.0.0.1`, and answers `421` to a `Host` that is not a loopback address ([#633](https://github.com/valkey-io/valkey-admin/issues/633), [#640](https://github.com/valkey-io/valkey-admin/pull/640))
- Hot keys from MONITOR split the arguments on spaces. A key with a space counted as two keys, and escaped bytes counted under their escaped text. The collector now counts keys from the argument array, by their bytes ([#635](https://github.com/valkey-io/valkey-admin/issues/635), [#640](https://github.com/valkey-io/valkey-admin/pull/640))
- A key name or a logged argument that was not valid UTF-8 stopped the command log collection and the big keys scan of the node. The collector now reads them as bytes, and shows them with `\x` escapes ([#636](https://github.com/valkey-io/valkey-admin/issues/636), [#640](https://github.com/valkey-io/valkey-admin/pull/640))
- After a failover of the slot-0 primary, a restored page kept the old cluster id, and every view stayed empty ([#637](https://github.com/valkey-io/valkey-admin/issues/637), [#638](https://github.com/valkey-io/valkey-admin/pull/638))
- A cluster node id such as `__proto__` changed `Object.prototype` in the UI, and the page crashed. The server now checks the node ids from `CLUSTER SLOTS`, and the UI keeps cluster ids out of plain-object keys ([#634](https://github.com/valkey-io/valkey-admin/issues/634), [#639](https://github.com/valkey-io/valkey-admin/pull/639))
- The set editor lost members when edits swapped or chained. For example, `a→b` and `b→a` in `{a,b}` gave `{a}`. An edit of the last member also removed the TTL. Save now adds members first, then removes members ([#611](https://github.com/valkey-io/valkey-admin/issues/611), [#630](https://github.com/valkey-io/valkey-admin/pull/630))
- A list save could delete the wrong element when an edit wrote a copy of a deleted value. Save now deletes list elements by index ([#557](https://github.com/valkey-io/valkey-admin/pull/557))
- The dashboard CPU and memory charts could show data for the wrong time range after a fast change of the range ([#590](https://github.com/valkey-io/valkey-admin/issues/590), [#591](https://github.com/valkey-io/valkey-admin/pull/591))
- A flood of unsigned `/orchestrator` requests used up the rate limit. The collectors then got `429`, and the server restarted them until the flood ended. Now only requests that fail the credential check count against the limit ([#649](https://github.com/valkey-io/valkey-admin/pull/649))
- Hot keys from MONITOR counted the keys of all databases under one name, and read the size and the TTL in database 0. Bytes per key divided by the keys of database 0 only ([#649](https://github.com/valkey-io/valkey-admin/pull/649))
- A hand-made hot keys request could set any count, and the collector then sent `TTL` and `MEMORY USAGE` for every counted key. The count is now an integer from 1 to 500 ([#649](https://github.com/valkey-io/valkey-admin/pull/649))
- After `MULTI` in Send Command, a Key Browser save replied `QUEUED` and was never written. Send Command now blocks the commands that change the state of the connection ([#649](https://github.com/valkey-io/valkey-admin/pull/649))
- A `CONFIG GET` reply was read as an `INFO` reply from each node, so every value showed as empty ([#649](https://github.com/valkey-io/valkey-admin/pull/649))

### Contributors

@ArgusLi, @nassery318, @phoenixphoebus, @CodingDutchman, @RajGahoi, @jwc1love

**Full Changelog**: [v1.4.0...v1.5.0](https://github.com/valkey-io/valkey-admin/compare/v1.4.0...v1.5.0)

**Release**: [GitHub Releases](https://github.com/valkey-io/valkey-admin/releases/tag/v1.5.0)

**Container Images**:
- Docker Hub: `docker pull valkey/valkey-admin:1.5.0`
- GHCR: `docker pull ghcr.io/valkey-io/valkey-admin:1.5.0`
- ECR Public: `docker pull public.ecr.aws/valkey/valkey-admin:1.5.0`

---

## v1.4.0

Release Date: November 2026

### Key Features

**MCP server for AI assistants**: Valkey Admin includes a read-only [MCP](https://modelcontextprotocol.io) server. AI assistants that support MCP, such as Claude Code and Cursor, can read server info, big keys and hot keys through three tools: `get_server_info`, `get_big_keys` and `get_hot_keys`. The MCP server never connects to Valkey directly. It uses the Valkey Admin server's WebSocket API, like one more browser tab. Set `VALKEY_ADMIN_MCP_ENABLED=true`, `VALKEY_ADMIN_MCP_TOKEN` and `VALKEY_ADMIN_MCP_TARGETS`, and the server serves each target at `/mcp/<target>` on port `8080`. The assistant can reach only the listed targets, with the credentials in `VALKEY_ADMIN_MCP_USERNAME` and `VALKEY_ADMIN_MCP_PASSWORD`. The feature needs Web mode. See [AI Assistants (MCP)](/features/mcp/) and [MCP Server](/configuration/server/#mcp-server). ([#592](https://github.com/valkey-io/valkey-admin/pull/592), [#602](https://github.com/valkey-io/valkey-admin/pull/602))

**OpenTelemetry metrics export**: Each metrics collector can push the memory, keyspace and CPU metrics of its Valkey node to an [OpenTelemetry Collector](https://opentelemetry.io/docs/collector/) over OTLP/HTTP. From the Collector, the metrics go to Prometheus or to any other backend. Export uses the `INFO` replies that the collector already polls, so it sends no extra command to Valkey. Export is off by default. Set `METRICS_OTEL_ENABLED=true` and `OTEL_EXPORTER_OTLP_ENDPOINT` where the collectors run. In Web and Docker mode, the collectors get these variables from the server. [`examples/otel/otel-collector-config.yaml`](https://github.com/valkey-io/valkey-admin/blob/main/examples/otel/otel-collector-config.yaml) is a Collector config for Valkey Admin. See [OpenTelemetry Export](/features/otel-export/) for the metric list and the limitations. ([#594](https://github.com/valkey-io/valkey-admin/pull/594))

**Paginated collection keys**: Hash, list, set and sorted set keys show their first 50 elements when you open them. **Load more** gets the next 50, and the footer shows how many elements are loaded out of the total. Before, the Key Browser loaded the full key, or showed the `KEY_VALUE_SIZE_LIMIT_BYTES` warning. These four types now ignore that limit. Saving an edit keeps the pages that you loaded. See [Key Browser](/features/key-browser/). ([#599](https://github.com/valkey-io/valkey-admin/pull/599))

![Load more keys](../../assets/releases/v1.4.0/paginated_keys.png)

### Changed Defaults

Review these before upgrading. See the [server](/configuration/server/) and [metrics](/configuration/metrics/) configuration references for details.

| Setting | v1.3.0 | v1.4.0 | What to do |
|---------|--------|--------|------------|
| `poll_ms` in the collector `config.yml` | Any value was accepted. `0` made the collector poll in a tight loop | An epic whose `poll_ms` is not an integer from `1000` to `3600000` is dropped at load, and an error is logged | Set `poll_ms` to `1000` or more on every epic. These are the bounds that `POST /update-config` already used ([#594](https://github.com/valkey-io/valkey-admin/pull/594)) |
| `KEY_VALUE_SIZE_LIMIT_BYTES` | Applied to every key type | Applies to string, JSON and stream keys only | Nothing. Hash, list, set and sorted set keys load one page at a time ([#599](https://github.com/valkey-io/valkey-admin/pull/599)) |
| Endpoint Type for a host that contains `cfg` | Changed to Discovery when you typed the host, and the database was reset | Stays as you selected it. With Node selected, a hint suggests Discovery | Select **Discovery** yourself when the host is a cluster configuration endpoint ([#595](https://github.com/valkey-io/valkey-admin/pull/595)) |

### Upgrade Notes

- **ElastiCache CloudFormation template:** the app instance now starts with `VALKEY_ADMIN_ALLOWED_WS_ORIGINS=https://<DomainName>`. Stacks created from the v1.3.0 template load the page, but the server refuses the WebSocket with `403`. Update the stack with the new template, or add the variable to the `docker run` command on the instance. See [AWS ElastiCache deployment](/deployment/aws-elasticache/) ([#601](https://github.com/valkey-io/valkey-admin/pull/601))
- **The MCP user is a separate Valkey identity.** Valkey Admin runs its own metrics collectors for it, about 150 MB of RAM per primary node, also when the UI already monitors the same deployment. Use the read-only ACL rule in [Read-only Valkey user](/features/mcp/#read-only-valkey-user), and see [Resource Sizing](/deployment/resource-sizing/) ([#592](https://github.com/valkey-io/valkey-admin/pull/592))

### Improvements

- In Web mode, the connection form tells you that passwords are not saved. The [Docker guide](/deployment/docker/) explains why ([#564](https://github.com/valkey-io/valkey-admin/pull/564))
- The docs site search also shows results from the valkey.io, Valkey GLIDE and Spring Data Valkey docs ([#586](https://github.com/valkey-io/valkey-admin/pull/586))

### Fixes

- A connect that Valkey rejected leaked a credential-check client. The client sent `AUTH` about every 3 seconds until the server restarted, which filled Valkey's ACL log and increased the server's threads and memory. The check now uses one iovalkey connection with no reconnect, and always closes it ([valkey-glide#3352](https://github.com/valkey-io/valkey-glide/issues/3352), [#603](https://github.com/valkey-io/valkey-admin/pull/603))
- Parallel authentication attempts could pass the failed-AUTH limit, because a failure was counted only after Valkey replied. An attempt that waits for a reply now counts against the limit, so at most 10 attempts for one node and Valkey identity can run at the same time ([#603](https://github.com/valkey-io/valkey-admin/pull/603))
- The MCP server process got `VALKEY_USERNAME` and `VALKEY_PASSWORD` from the server environment, and collector error logs printed full error objects. The MCP process no longer gets these variables, and the collector logs only the error message ([#602](https://github.com/valkey-io/valkey-admin/pull/602))
- After a standalone connection reconnected, the retry count was not reset. Later outages continued the count, and the UI could show "Unable to reconnect to Valkey instance" after one attempt ([#598](https://github.com/valkey-io/valkey-admin/pull/598))
- Sizes of 1 TB or more showed as `undefined`, for example in cluster memory totals. Sizes now show in TB and PB ([#596](https://github.com/valkey-io/valkey-admin/pull/596))
- The Key Browser key count could be an empty array instead of `0` before keys loaded ([#597](https://github.com/valkey-io/valkey-admin/pull/597))

### Contributors

@nassery318, @ArgusLi, @yanamolo, @RajGahoi, @danielfrankcom

**Full Changelog**: [v1.3.0...v1.4.0](https://github.com/valkey-io/valkey-admin/compare/v1.3.0...v1.4.0)

**Release**: [GitHub Releases](https://github.com/valkey-io/valkey-admin/releases/tag/v1.4.0)

**Container Images**:
- Docker Hub: `docker pull valkey/valkey-admin:1.4.0`
- GHCR: `docker pull ghcr.io/valkey-io/valkey-admin:1.4.0`
- ECR Public: `docker pull public.ecr.aws/valkey/valkey-admin:1.4.0`

---

## v1.3.0

Release Date: October 2026

### Key Features

**Per-user isolation on the server**: Every Valkey client, cluster topology, and metrics collector now belongs to an *owner*: one Valkey identity on one Valkey deployment. Users who connect as different Valkey users, or as the same user to different servers, share nothing. Commands always run as your own Valkey user, and the metrics you see were collected with your credentials against your server. Valkey checks the credentials on every connect, against the node you named, and the server reaches only that identity's state on that node. In Kubernetes, where sidecars collect under one set of credentials, the collector-backed features show a message instead of data from another user. See [Users and Valkey identities](/configuration/server/#users-and-valkey-identities). ([#581](https://github.com/valkey-io/valkey-admin/pull/581), [#585](https://github.com/valkey-io/valkey-admin/pull/585))

**Hot Slots heatmap**: The Hot Keys heatmap gains a Slots tab in hot-slots mode. Keys are grouped by hash slot, each slot is a tile colored by activity, and clicking a slot lists its keys with size, TTL and owning node. Clicking a key opens it in the Key Browser. The modal reports when some nodes failed to report. ([#503](https://github.com/valkey-io/valkey-admin/pull/503))

![Hot Slots heatmap](../../assets/releases/v1.3.0/hot_slot_heatmap.png)

**Longer CPU and memory history**: The fixed 1H / 6H / 12H buttons are replaced by a **Last [number] [Hours / Days]** picker, up to 30 days. Default retention is unchanged (about a day per node); [Keeping more history](/configuration/metrics/#keeping-more-history) explains how to raise it. ([#554](https://github.com/valkey-io/valkey-admin/pull/554))

![Longer CPU and memory history](../../assets/releases/v1.3.0/longer_history.png)

### Changed Defaults

Review these before upgrading. See the [server](/configuration/server/) configuration reference for details.

| Setting | v1.2.0 | v1.3.0 | What to do |
|---------|--------|--------|------------|
| WebSocket `Host` check in Web mode with no `VALKEY_ADMIN_ALLOWED_WS_ORIGINS` | Any `Host` whose `Origin` matched | `Host` must be `localhost`, a `*.localhost` name, or an IP address; other names are refused with `403` | If users open the UI through a DNS name (Ingress, reverse proxy, LAN hostname), set `VALKEY_ADMIN_ALLOWED_WS_ORIGINS` to that origin. The server log prints the exact value. `kubectl port-forward` and `docker run -p 127.0.0.1:8080:8080` are unaffected. `VALKEY_ADMIN_ALLOW_ANY_HOST=true` (new) turns the check off, with a startup warning ([#585](https://github.com/valkey-io/valkey-admin/pull/585)) |
| `VALKEY_ADMIN_ALLOWED_WS_ORIGINS` when set in Web mode | Listed origins plus same-origin | Listed origins only | Add the origin users load the UI from to the list ([#551](https://github.com/valkey-io/valkey-admin/pull/551)) |
| `gcp-iam` without `VALKEY_CA_CERT_PATH` | Token sent to any host with a publicly trusted certificate | Refused | Point `VALKEY_CA_CERT_PATH` at the Memorystore server CA. Memorystore's per-instance and shared CA modes already require the file ([#585](https://github.com/valkey-io/valkey-admin/pull/585)) |
| `iam` (ElastiCache) without TLS or with verification off | Token sent | Refused | Enable TLS and keep verification on. ElastiCache requires TLS for IAM, so working setups are unaffected ([#585](https://github.com/valkey-io/valkey-admin/pull/585)) |
| `caCertPath` in a WebSocket connection request | Overrode `VALKEY_CA_CERT_PATH` | Ignored | Nothing for UI users; the UI never sent it. Raw WebSocket clients must rely on `VALKEY_CA_CERT_PATH` ([#585](https://github.com/valkey-io/valkey-admin/pull/585)) |
| Collector data directories | `${DATA_DIR}/<nodeId>` | `${DATA_DIR}/<owner>/<nodeId>`, where `<owner>` encodes the Valkey identity and the host and port | Dashboard history and changed collector settings start empty after the upgrade. Delete the old directories when you no longer need them ([#581](https://github.com/valkey-io/valkey-admin/pull/581), [#585](https://github.com/valkey-io/valkey-admin/pull/585)) |
| Send Command | Allowed `SELECT`, `AUTH`, `HELLO`, `RESET`, `QUIT` | Blocked | Use the connection's database setting instead of `SELECT`. The other four changed the shared connection's state for every user ([#534](https://github.com/valkey-io/valkey-admin/pull/534)) |

### Upgrade Notes

- **The preconfigured connection and the metrics collectors are one owner.** A user joins the owner configured through `VALKEY_HOST`, `VALKEY_PORT`, `VALKEY_USERNAME` and `VALKEY_PASSWORD`, and sees its collectors and history, by connecting as that identity to `VALKEY_HOST` and `VALKEY_PORT` spelled as configured. The same node typed as an IP or an alias is a separate owner with its own collectors. See [Users and Valkey identities](/configuration/server/#users-and-valkey-identities) ([#585](https://github.com/valkey-io/valkey-admin/pull/585))
- **Cluster owners are matched by announced addresses.** A second node of a cluster shares the first connection's owner only if the cluster announces the first node's address. Connecting the first node by a Kubernetes service name or a hostname alias gives each node you then connect from the topology view its own collectors. Connect through the **cluster endpoint** form, or by an announced address, to share them. See [Known Limitations](/reference/limitations/) ([#585](https://github.com/valkey-io/valkey-admin/pull/585))
- **Host names are normalized.** Hosts are case-insensitive and lose a trailing dot; the port must be a plain number with no leading zeros. Saved connections are renamed on load. If two saved connections now spell the same host, the one already saved under the new spelling is kept and the other keeps its old name for you to edit or delete ([#585](https://github.com/valkey-io/valkey-admin/pull/585))
- **Kubernetes:** collector-backed features (dashboard history, hot keys, big keys, command logs, Monitor, collector settings) are not available in this release, because sidecars collect under one set of credentials that cannot be scoped to the user. See [Kubernetes deployment](/deployment/kubernetes/) ([#581](https://github.com/valkey-io/valkey-admin/pull/581))
- **Desktop app without an OS keyring:** passwords saved unencrypted by builds before 1.2.0 are removed on startup. Affected connections prompt for the password on next use ([#555](https://github.com/valkey-io/valkey-admin/pull/555))

### Improvements

- Send Command shows how long each command took, next to the response and in the history list ([#553](https://github.com/valkey-io/valkey-admin/pull/553))
- The Cluster Topology view keeps node roles in sync after a failover, and counts memory toward utilization only for nodes with `maxmemory` set; nodes without it show `∞` capacity ([#515](https://github.com/valkey-io/valkey-admin/pull/515))
- The MONITOR dialog shows the Cluster Slot Stats setup commands inline instead of in a tooltip ([#583](https://github.com/valkey-io/valkey-admin/pull/583))
- Failed authentication attempts are limited per node and Valkey identity, so the server cannot be used to guess passwords. The limit key uses the normalized host and port, so different spellings of one endpoint share a budget ([#581](https://github.com/valkey-io/valkey-admin/pull/581), [#585](https://github.com/valkey-io/valkey-admin/pull/585))
- A new troubleshooting page entry explains each of the new connection refusals ([#585](https://github.com/valkey-io/valkey-admin/pull/585))
- Local development: `tools/build_run_all.sh` starts an LFU cluster, a default cluster and a standalone node, all with RedisJSON and seed data ([#584](https://github.com/valkey-io/valkey-admin/pull/584))

### Fixes

- A user who authenticated as a Valkey username against their own server could reach another user's connections to a different server under the same username, and a fake cluster node could overwrite a real cluster's node list and stored password. Server state is now keyed by Valkey user and deployment, the server checks that the connection id names the host the credentials were proven against, and a cluster node joins an existing owner only when both sides' topologies agree ([#585](https://github.com/valkey-io/valkey-admin/pull/585))
- The server's GCP access token (`cloud-platform` scope) and ElastiCache IAM connect token could be sent to any host a client named. IAM credentials now travel only over TLS with verification, `gcp-iam` requires the operator's CA file so the token reaches only the Memorystore instance, and a client-supplied `caCertPath` no longer replaces the server's trust roots ([#585](https://github.com/valkey-io/valkey-admin/pull/585))
- DNS rebinding could give a remote web page the WebSocket API of a local Web-mode server (Docker on loopback, `kubectl port-forward`). The upgrade now requires a local `Host` header when no origins allowlist is set ([#585](https://github.com/valkey-io/valkey-admin/pull/585))
- A retried cluster connection leaked the replaced cluster client and, with `gcp-iam`, its token-refresh timer ([#585](https://github.com/valkey-io/valkey-admin/pull/585))
- CPU chart values were 100× too small; the collector now reports percent of one core, matching Cluster Topology ([#582](https://github.com/valkey-io/valkey-admin/pull/582))
- Dashboard Total Memory showed host RAM when `maxmemory` was 0; it now shows `∞` ([#582](https://github.com/valkey-io/valkey-admin/pull/582))
- The MONITOR "Running for" timer could show a negative value right after starting ([#582](https://github.com/valkey-io/valkey-admin/pull/582))
- UI-initiated connects and discovery fell back to `VALKEY_CA_CERT_PATH` for private-CA TLS ([#535](https://github.com/valkey-io/valkey-admin/pull/535))
- The integration test stack's cluster initializer waited for the wrong node names after the dev-tooling rename, so Integration CI failed on release branches ([#587](https://github.com/valkey-io/valkey-admin/pull/587))

### Contributors

@ravjotbrar, @ArgusLi, @nassery318, @tkesgar

**Full Changelog**: [v1.2.0...v1.3.0](https://github.com/valkey-io/valkey-admin/compare/v1.2.0...v1.3.0)

**Release**: [GitHub Releases](https://github.com/valkey-io/valkey-admin/releases/tag/v1.3.0)

**Container Images**:
- Docker Hub: `docker pull valkey/valkey-admin:1.3.0`
- GHCR: `docker pull ghcr.io/valkey-io/valkey-admin:1.3.0`
- ECR Public: `docker pull public.ecr.aws/valkey/valkey-admin:1.3.0`

---

## v1.2.0

Release Date: September 2026

### Key Features

**Cluster Topology Utilization View**: The Cluster Topology page now shows load as well as layout. Summary cards show total nodes, cluster memory (used / limit), total ops/sec, cluster hit ratio, and flagged nodes. The node table groups replicas under their primary and shows each primary's memory against `maxmemory` (or host RAM when `maxmemory` is unset), main-thread CPU, ops/sec, hit ratio, and connected clients. Each primary gets a Low, Normal, or High badge, and High primaries (memory ≥ 90% or CPU ≥ 85%) are highlighted. You can filter nodes by role or utilization level, and the view refreshes every 5 seconds while open. ([#486](https://github.com/valkey-io/valkey-admin/pull/486))

![New Cluster Topology view](../../assets/releases/v1.2.0/cluster_topology_utilization.png)

**Safer Defaults**: The web server, and the metrics collectors it spawns, now listen on loopback unless you opt in. Collectors must authenticate to register, and TLS connections configured through environment variables verify certificates. The desktop app protects its local connection with a per-launch token. Some of these change behavior on upgrade, so review Changed Defaults and Upgrade Notes below. ([#490](https://github.com/valkey-io/valkey-admin/pull/490), [#494](https://github.com/valkey-io/valkey-admin/pull/494), [#504](https://github.com/valkey-io/valkey-admin/pull/504), [#516](https://github.com/valkey-io/valkey-admin/pull/516), [#521](https://github.com/valkey-io/valkey-admin/pull/521))

### Changed Defaults

Review these before upgrading. See the [server](/configuration/server/) and [metrics](/configuration/metrics/) configuration references for details.

| Setting | v1.1.1 | v1.2.0 | What to do |
|---------|--------|--------|------------|
| Server bind address (`SERVER_BIND_HOST`, new) | All interfaces (desktop app: `127.0.0.1`) | `127.0.0.1`. Kubernetes mode (`DEPLOYMENT_MODE=K8`) and the Docker image use `0.0.0.0` | If you run the server directly on a host or VM and open it from another machine, set `SERVER_BIND_HOST=0.0.0.0`. Web mode has no built-in authentication, so expose it only behind access controls ([#521](https://github.com/valkey-io/valkey-admin/pull/521)) |
| TLS certificate verification for connections configured through environment variables (`VALKEY_VERIFY_CERT`) | Off unless `"true"` | On unless `"false"` | Connections to servers with self-signed or private-CA certificates fail until you set `VALKEY_VERIFY_CERT=false` ([#490](https://github.com/valkey-io/valkey-admin/pull/490)) |
| Bind address of metrics collectors spawned by the server (`METRICS_BIND_HOST`) | `0.0.0.0` | `127.0.0.1`. Kubernetes sidecars keep `0.0.0.0` | Nothing, unless something reached a spawned collector from another host ([#494](https://github.com/valkey-io/valkey-admin/pull/494)) |
| Rate limit on `/orchestrator/*` (`ORCHESTRATOR_RATE_LIMIT_MAX`, new) | None | 600 requests per minute per source address | All collectors the server spawns (one per primary or standalone node) share one loopback budget at about 6 requests per minute each. Raise the limit when you monitor close to 100 primaries at once. The symptom is `Register failed: 429` in collector logs ([#504](https://github.com/valkey-io/valkey-admin/pull/504)) |
| Collector signature age limit (`ORCHESTRATOR_AUTH_WINDOW_MS`, new) | None (collector requests were not authenticated) | 60 seconds | Raise it only if collector and server clocks drift apart by more than that ([#504](https://github.com/valkey-io/valkey-admin/pull/504)) |
| Collector client mode (`VALKEY_MODE`, `valkey.mode`) | `cluster` created a cluster client | Ignored, with a warning | Remove the setting. Each collector samples one node, so it always uses a node-local client ([#528](https://github.com/valkey-io/valkey-admin/pull/528)) |

### Upgrade Notes

- **Kubernetes collector key**: Metrics sidecars now sign their register and ping requests. Create the `valkey-admin-orchestrator-key` Secret and expose it as `ORCHESTRATOR_KEY` on the app Deployment and every sidecar; sidecars exit at startup without it. Web, Docker, and desktop generate collector keys automatically. See the [Kubernetes guide](/deployment/kubernetes/) ([#504](https://github.com/valkey-io/valkey-admin/pull/504), [#512](https://github.com/valkey-io/valkey-admin/pull/512))
- **Collector config**: Epics in `config.yml` are identified by `name` only. `type` and `file_prefix` are no longer read, and an epic with an unrecognized name is skipped. The shipped epic names are unchanged. `POST /update-config` now takes `{ "epics": { "<name>": { ... } } }` and rejects unknown fields and out-of-range values ([#501](https://github.com/valkey-io/valkey-admin/pull/501))
- **Desktop app without an OS keyring**: Passwords are no longer saved when the system has no secure store (previously they were saved in cleartext). You are prompted for the password each session ([#522](https://github.com/valkey-io/valkey-admin/pull/522))

### Improvements

- Key Browser search matches anywhere in a key name (`user` searches `*user*`). Input containing `*`, `?`, `[`, or `]` is used as a pattern exactly as typed ([#479](https://github.com/valkey-io/valkey-admin/pull/479))
- Editing a string value keeps its existing TTL ([#488](https://github.com/valkey-io/valkey-admin/pull/488))
- Adding a String or JSON key that already exists fails with an error instead of overwriting it ([#520](https://github.com/valkey-io/valkey-admin/pull/520))
- Binary string values are detected and can't be edited as text ([#520](https://github.com/valkey-io/valkey-admin/pull/520))
- Big Keys has a Scan button, Hot Keys has a Start Monitor button in its toolbar, and cluster connections have an Open button ([#481](https://github.com/valkey-io/valkey-admin/pull/481))
![Additional buttons screenshot](../../assets/releases/v1.2.0/big_keys_scan_button.png)
![Start Monitor Button](../../assets/releases/v1.2.0/start_monitor_button.png)

- Connection port is validated (1–65535) with an inline error ([#489](https://github.com/valkey-io/valkey-admin/pull/489))
- Unknown routes show a Not Found page instead of a blank screen ([#487](https://github.com/valkey-io/valkey-admin/pull/487))
![Page Not Found screen with a Go to Connections button](../../assets/releases/v1.2.0/not_found_page.png)
- A TTL of `-1` shows "No expiry", and hit ratio shows "-" when there have been no hits or misses ([#531](https://github.com/valkey-io/valkey-admin/pull/531))
- The WebSocket URL includes the page path, so it connects through reverse proxies that serve Valkey Admin under a path prefix ([#471](https://github.com/valkey-io/valkey-admin/pull/471))
- Upgraded Valkey GLIDE to 2.5.2. Valkey Admin connections report a `lib-name` such as `GlideJS(valkey-admin-web:1.2.0)` in `CLIENT LIST` ([#506](https://github.com/valkey-io/valkey-admin/pull/506))

### Fixes

- Require a per-launch token for the desktop app's WebSocket handshake, so web pages can't connect to its local backend ([#516](https://github.com/valkey-io/valkey-admin/pull/516))
- Never store a cleartext password when no OS keystore is available ([#522](https://github.com/valkey-io/valkey-admin/pull/522))
- Default the server bind to loopback ([#521](https://github.com/valkey-io/valkey-admin/pull/521)), and default TLS certificate verification to on for env-configured connections ([#490](https://github.com/valkey-io/valkey-admin/pull/490))
- Authenticate `/orchestrator/register` and `/orchestrator/ping` with HMAC-signed requests, bind spawned collectors to loopback, and accept only loopback metrics URIs outside Kubernetes ([#494](https://github.com/valkey-io/valkey-admin/pull/494), [#504](https://github.com/valkey-io/valkey-admin/pull/504))
- Scope Valkey client reuse, connection retry, and cluster topology broadcasts to the owning session ([#496](https://github.com/valkey-io/valkey-admin/pull/496), [#499](https://github.com/valkey-io/valkey-admin/pull/499), [#500](https://github.com/valkey-io/valkey-admin/pull/500))
- Validate `POST /update-config` against a strict schema with field bounds ([#501](https://github.com/valkey-io/valkey-admin/pull/501))
- Fix quoted command names bypassing Send Command's blocked-command check, and replace the regex parser to remove a ReDoS ([#472](https://github.com/valkey-io/valkey-admin/pull/472))
- Parse cluster `INFO` into null-prototype objects ([#493](https://github.com/valkey-io/valkey-admin/pull/493))
- Update nanoid, express, body-parser, and qs ([#493](https://github.com/valkey-io/valkey-admin/pull/493), [#526](https://github.com/valkey-io/valkey-admin/pull/526))
- Attach provenance and SBOM attestations to Docker images ([#521](https://github.com/valkey-io/valkey-admin/pull/521))
- Pin GitHub Actions to commit SHAs, and replace the labeler's `pull_request_target` trigger with a `pull_request` + `workflow_run` split ([#491](https://github.com/valkey-io/valkey-admin/pull/491), [#492](https://github.com/valkey-io/valkey-admin/pull/492))
- Fix Kubernetes metrics sidecars being rejected at registration (regressed in v1.1.0) ([#512](https://github.com/valkey-io/valkey-admin/pull/512))
- Fix Cluster Topology not picking up topology changes. The server now re-discovers each cluster every 30 seconds (`TOPOLOGY_REFRESH_INTERVAL`) ([#512](https://github.com/valkey-io/valkey-admin/pull/512))
- Fix hot keys being attributed to the wrong node on Kubernetes ([#528](https://github.com/valkey-io/valkey-admin/pull/528))
- Kubernetes examples seed discovery from the headless Service and wait for the cluster to form before starting the app ([#528](https://github.com/valkey-io/valkey-admin/pull/528))
- Fix shutdown clearing cluster and metrics state before cleanup ran, and drain WebSockets before closing Valkey clients ([#469](https://github.com/valkey-io/valkey-admin/pull/469))
- Reduce log noise from JSON module detection, binary string values, and early metrics requests ([#520](https://github.com/valkey-io/valkey-admin/pull/520))

### Contributors

@ravjotbrar, @ArgusLi, @nassery318, @tkesgar

**Full Changelog**: [v1.1.1...v1.2.0](https://github.com/valkey-io/valkey-admin/compare/v1.1.1...v1.2.0)

**Release**: [GitHub Releases](https://github.com/valkey-io/valkey-admin/releases/tag/v1.2.0)

**Container Images**:
- Docker Hub: `docker pull valkey/valkey-admin:1.2.0`
- GHCR: `docker pull ghcr.io/valkey-io/valkey-admin:1.2.0`
- ECR Public: `docker pull public.ecr.aws/valkey/valkey-admin:1.2.0`

---

## v1.1.1

Release Date: August 2026

### Performance

- Pipeline per-key commands (MEMORY USAGE, TYPE, TTL) in Big Keys scan for 20x throughput improvement on large clusters ([#451](https://github.com/valkey-io/valkey-admin/pull/451))

### Security

- Bind server to localhost in Electron mode to prevent LAN access ([#466](https://github.com/valkey-io/valkey-admin/pull/466))
- Update vulnerable dependencies (ip-address, nanoid, js-yaml, postcss) and run containers as non-root ([#467](https://github.com/valkey-io/valkey-admin/pull/467))

**Full Changelog**: [v1.1.0...v1.1.1](https://github.com/valkey-io/valkey-admin/compare/v1.1.0...v1.1.1)

---

## v1.1.0

Release Date: July 2026

### Key Features

**Big Keys Analysis**: Scan your keyspace to identify the largest keys by memory usage. Configurable scan limit and top N, with per-key access frequency via `OBJECT FREQ` when an LFU eviction policy is configured. Results show key name, size, type, TTL, owning node (cluster mode), and access frequency. ([#376](https://github.com/valkey-io/valkey-admin/pull/376), [#378](https://github.com/valkey-io/valkey-admin/pull/378), [#383](https://github.com/valkey-io/valkey-admin/pull/383), [#390](https://github.com/valkey-io/valkey-admin/pull/390))

**Command Autocomplete**: The Send Command interface now provides autocomplete suggestions from a built-in list of Valkey commands with full subcommand support (396 total entries including subcommands like `CLUSTER SHARDS`, `COMMANDLOG GET`, `CLIENT TRACKING`, etc.). ([#361](https://github.com/valkey-io/valkey-admin/pull/361), [#362](https://github.com/valkey-io/valkey-admin/pull/362), [#415](https://github.com/valkey-io/valkey-admin/pull/415))

**Numbered Database Support**: Connect to specific logical databases (db 0–15) via a database dropdown in the connection modal. Each `(host, port, db)` combination opens an independent client. Cluster mode supports multiple databases on Valkey 9.0+. ([#366](https://github.com/valkey-io/valkey-admin/pull/366), [#368](https://github.com/valkey-io/valkey-admin/pull/368))

**Persist State Across Refresh**: Page refreshes no longer kick users back to the connection page. The application auto-reconnects and navigates back to the previous view. Command history also persists across refreshes. ([#389](https://github.com/valkey-io/valkey-admin/pull/389), [#393](https://github.com/valkey-io/valkey-admin/pull/393))

**Cluster Config Retry**: Configuration updates fan out to all cluster nodes with automatic per-node retry and Fibonacci backoff. Live per-node status is streamed to the UI so operators can see which nodes are updating, retrying, or failed. ([#391](https://github.com/valkey-io/valkey-admin/pull/391))

**Large Cluster Reliability**: Fixed intermittent "No primary node found" errors when connecting to clusters with 50+ nodes by upgrading to Valkey GLIDE 2.4 with `NodeDiscoveryMode.STATIC`. ([#371](https://github.com/valkey-io/valkey-admin/pull/371), [#359](https://github.com/valkey-io/valkey-admin/pull/359))

### Improvements

- Preconfigured standalone connections — `VALKEY_HOST`/`VALKEY_PORT` now auto-detect standalone vs cluster ([#379](https://github.com/valkey-io/valkey-admin/pull/379))
- Key Browser uses pagination for all collection types (hash, list, set, sorted set) ([#364](https://github.com/valkey-io/valkey-admin/pull/364))
- Dangerous commands are blocked or require confirmation before execution ([#358](https://github.com/valkey-io/valkey-admin/pull/358))
- Command parsing correctly handles quoted keys and escaped characters ([#381](https://github.com/valkey-io/valkey-admin/pull/381))
- Binary values display as hex (`\x80\x00\x88`) with printable ASCII shown as-is ([#381](https://github.com/valkey-io/valkey-admin/pull/381))
- Monitor and Command Log errors now surface in the Activity view instead of failing silently ([#373](https://github.com/valkey-io/valkey-admin/pull/373))
- Homebrew cask install available for macOS: `brew install --cask valkey-admin` ([#380](https://github.com/valkey-io/valkey-admin/pull/380))
- `KEY_VALUE_SIZE_LIMIT_BYTES` configurable via environment variable ([#370](https://github.com/valkey-io/valkey-admin/pull/370))
- Upgraded Valkey GLIDE client to 2.4.0 ([#359](https://github.com/valkey-io/valkey-admin/pull/359))

### Security

- Enforce session-based connection authorization in WebSocket dispatch loop ([#411](https://github.com/valkey-io/valkey-admin/pull/411))
- Fix Electron CSP blocking WebSocket connections ([#410](https://github.com/valkey-io/valkey-admin/pull/410))
- Update vulnerable dependencies ([#412](https://github.com/valkey-io/valkey-admin/pull/412))
- Upgrade react-router to 8.3.0 ([#420](https://github.com/valkey-io/valkey-admin/pull/420))
- Add explicit permissions to CI workflows

### Bug Fixes

- Fix metrics server not starting for cluster connections in Electron mode ([#388](https://github.com/valkey-io/valkey-admin/pull/388))
- Fix NodeErrorsBanner showing incorrect label across Activity tabs ([#388](https://github.com/valkey-io/valkey-admin/pull/388))
- Fix `upgrade-insecure-requests` breaking non-localhost HTTP deployments ([#385](https://github.com/valkey-io/valkey-admin/pull/385))
- Fix number input spinners snapping to unexpected values ([#421](https://github.com/valkey-io/valkey-admin/pull/421))
- Fix session authorization rejecting db-stripped node IDs ([#419](https://github.com/valkey-io/valkey-admin/pull/419))
- Fix hot keys returning empty on first MONITOR cycle ([#434](https://github.com/valkey-io/valkey-admin/pull/434))
- Fix monitor stop failing when metrics server crashes ([#431](https://github.com/valkey-io/valkey-admin/pull/431))
- Fix closeMetricsServer sending wrong ID to metrics process ([#428](https://github.com/valkey-io/valkey-admin/pull/428))
- Make search case-insensitive in Send Command view ([#426](https://github.com/valkey-io/valkey-admin/pull/426))

### Contributors

@ravjotbrar, @ArgusLi, @nassery318, @dbaker-arch, @michaelstingl, @antonin-suzor

**Full Changelog**: [v1.0.1...v1.1.0](https://github.com/valkey-io/valkey-admin/compare/v1.0.1...release/1.1.0)

**Release**: [GitHub Releases](https://github.com/valkey-io/valkey-admin/releases/tag/v1.1.0)

**Container Images**:
- Docker Hub: `docker pull valkey/valkey-admin:1.1.0`
- GHCR: `docker pull ghcr.io/valkey-io/valkey-admin:1.1.0`
- ECR Public: `docker pull public.ecr.aws/valkey/valkey-admin:1.1.0`

---

## v1.0.1

Release Date: June 2026

Initial stable release with dashboard, key browser, send command, cluster topology, hot keys monitoring, and command logs.
