---
title: Known Limitations
description: Capabilities and behaviors Valkey Admin doesn't currently support.
---

This page lists the capabilities and operational caveats you should know about **before deploying** Valkey Admin. Items are grouped by category so you can scan to the area that matters for your environment.

For runtime issues and fixes, see the [Troubleshooting guide](/reference/troubleshooting/).

## Authentication & access control

- **No built-in authentication.** Valkey Admin does not provide its own login layer. Web deployments rely on an external auth proxy — for example, AWS Cognito in front of an Application Load Balancer, or a reverse proxy such as nginx or oauth2-proxy.
- **No RBAC within the app.** Any user who can reach the UI can run any command the connected Valkey ACL allows. Scope what the connecting Valkey user is permitted to do, not who can use the app.
- **Clients are per Valkey user, deployment and client settings; collectors are shared.** Users who connect as the same Valkey user to the same Valkey deployment, with the same TLS and certificate verification settings, share one client per connection. All users share the collectors of the [collector file](/configuration/collectors/), and each user sees collector data only after an [access check](/configuration/collectors/#access-check) with that user's own Valkey account.
- **The access check needs `~*` for key names.** Big keys and hot keys from hot slots are shown only to a user with read access to all keys (`~*` or `%R~*`) and no ACL selectors. A user with a key pattern such as `~app:*` is denied these two features, also for the keys in that pattern.
- **Shared MONITOR.** One MONITOR run serves all users of a collector. A user whose check allows `MONITOR` can stop the run for every user.
- **The collector binds at connect.** A connection gets its collector when it connects. A connection made while the collector was still starting or restarting, or in `error`, or while a standalone node had just restarted, shows "not part of a cluster or node with metrics collection" until you connect again. The connection does not bind on its own when the collector becomes ready. A connect waits up to 10 s only for a collector that was never ready, and only in the first minute after that collector started.
- **A new primary takes up to 60 s.** A primary that joins the cluster after your connection opened (a scale-out or a replaced node) is not reachable through your connection until your client sees it: up to 60 s with no traffic, a few seconds with traffic to its slots. Until then, Send Command on its node page fails with `ConnectionNotFoundForRoute`, and the access check of its node page is `not-verified`.
- **Cluster ids with no collector are matched by announced addresses.** A cluster with no [configured collector](/configuration/collectors/) gets a server id. A second connection through another seed gets the same id only when the two topologies list each other's seeds, so a seed that the nodes do not announce (a Kubernetes service name, `localhost` for nodes that announce `127.0.0.1`, a hostname alias) gets its own server id. A server id also changes after a server restart. A cluster with a collector keeps the collector name as its id.
- **Password after a page reload.** The web app asks for the password again after a page reload or in a new tab.
- **Failed authentication limit.** Valkey Admin counts failed authentication attempts for one node address and one Valkey user in fixed 60-second windows. The node address is the IP address that the connection reached, so other spellings and DNS names of one node share the count. A node with more than one address (for example IPv4 and IPv6) has one count for each address. A window starts at the first attempt after the previous window ends. After 10 failures in a window, Valkey Admin rejects new attempts until that window ends. Attempts that are still waiting for Valkey's reply count against the limit, so a burst of parallel attempts gets no more than 10. Because the windows are fixed, up to 20 `AUTH` attempts can reach Valkey within about 60 seconds: 10 at the end of one window and 10 at the start of the next. Anyone who knows a username and endpoint can trigger this lockout for that user.
- **DNS failover without certificate verification.** Without TLS certificate verification, a standalone connection stays on the IP address that the host name had at connect. When a failover moves the name to another node and the old primary becomes a replica, writes on the open connection fail with `READONLY`. To recover, close the connection and connect again. A new connect looks up the name again. Glide's own reconnects do not, because the client connects to the IP address, and a `READONLY` error does not start an automatic connect. With certificate verification, the client connects to the host name, so it follows the name when it reconnects.

## TLS

- **mTLS is not currently supported.** Standard TLS with password authentication, AWS ElastiCache IAM authentication, or GCP Memorystore for Valkey IAM authentication is available.

## Managed services

- **ElastiCache Serverless has limited support.** Key Browser and Send Command work. Dashboard metrics, Activity features (Hot Keys, Big Keys, Command Logs), and Monitor are unavailable because Serverless restricts the `INFO` (Memory, CPU, Stats, Clients, Keyspace sections), `MONITOR`, `COMMANDLOG`, `MEMORY USAGE`, and `CLUSTER SLOT-STATS` commands.

## OpenTelemetry export

See [OpenTelemetry Export: Limitations](/features/otel-export/#limitations). In short: a fetch outage shows as a flat line, only primaries export, and the CPU counters start when the collector starts.

## Architecture

- **No bare-metal web server.** Run the web server in Docker or Kubernetes, or use the desktop app. Running `apps/server` directly on a host is not supported.
- **One server for each set of collectors.** Two servers with the same collector file run two sets of collectors on the same clusters. Run one server replica, also in Kubernetes (`replicas: 1`).

- **Primaries only.** A collector collects the primaries that serve slots; replica nodes are not monitored.
- **Big keys and hot keys from hot slots are scans on a schedule.** The tabs show the latest scan that the collector stored, not the keys of this moment: up to 10 min old for big keys and 1 min for hot keys from hot slots, with the default `poll_ms`. A big keys scan reads every key of each database in `settings.databases`, so on a node with many keys, set a longer `poll_ms` (see [Key scan fields](/configuration/metrics/#key-scan-fields)). A database that is not in the list shows `not-collected`.
- **A new primary for up to one topology read.** The server checks access again when the collector reports a new primary, at most one topology read later (5 s by default). Until then, a cluster-wide tab can show data of the new primary, which the last check did not cover. Command logs reach disk only after `batch_ms` (60 s), but a big keys or hot slots scan in that time is written at once.
- **Hot keys from MONITOR and keys with `" `.** A key that contains a quote followed by a space is counted under a wrong name, because the MONITOR client splits the line at that point. Hot keys from hot slots are not affected.
- **Send Command shares the connection of the other views.** Commands that change the state of the connection are blocked (see [Restricted Commands](/features/send-command/#restricted-commands)). `XREAD` and `XREADGROUP` with `BLOCK` are not blocked yet, and block the other views of the connection until they return.
- **Key browser sample size.** The key browser scans up to approximately 1,000 keys across the cluster. Keys beyond this limit are not listed but can still be found using the search function, which uses SCAN with a MATCH pattern (the same mechanism, just filtered).
- **List edits are checked before the save, not during it.** The server refuses a list save when an element that you edited or deleted holds a different value than the editor loaded (see [Saving List Edits](/features/key-browser/#saving-list-edits)). The check compares values, not rows, so a shift that moves an equal value to the index is not detected. A change in the short time between that check and the `MULTI` transaction is not detected. If such a change makes the list shorter than an index, the edits before the failing command stay applied, because `EXEC` does not roll back.
