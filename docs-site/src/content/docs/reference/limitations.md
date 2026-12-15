---
title: Known Limitations
description: Capabilities and behaviors Valkey Admin doesn't currently support.
---

This page lists the capabilities and operational caveats you should know about **before deploying** Valkey Admin. Items are grouped by category so you can scan to the area that matters for your environment.

For runtime issues and fixes, see the [Troubleshooting guide](/reference/troubleshooting/).

## Authentication & access control

- **No built-in authentication.** Valkey Admin does not provide its own login layer. Web deployments rely on an external auth proxy — for example, AWS Cognito in front of an Application Load Balancer, or a reverse proxy such as nginx or oauth2-proxy.
- **No RBAC within the app.** Any user who can reach the UI can run any command the connected Valkey ACL allows. Scope what the connecting Valkey user is permitted to do, not who can use the app.
- **Isolation is per Valkey user and deployment.** Users who connect as the same Valkey user to the same Valkey deployment share one client per connection and one set of metrics collectors. Users who connect as different Valkey users, or to different deployments, share nothing. Two spellings of one host (a hostname and its IP) count as two deployments and get two sets of collectors. The cost is one collector per node per owner; see [Resource Sizing](/deployment/resource-sizing/).
- **Cluster owners are matched by announced addresses.** A second node of a cluster joins an existing owner only if that owner's first node appears in the topology the cluster announces (`CLUSTER SLOTS`). If you connected the first node by a name the cluster does not announce, for example a Kubernetes service name, `localhost` for nodes that announce `127.0.0.1`, or a hostname alias, nodes you then connect from the topology view each get their own owner and their own collectors. To share collectors, connect through the **cluster endpoint** form (discovery connects to an announced node) or connect the first node by the address the cluster announces. The preconfigured connection (`VALKEY_HOST`) is exempt: nodes join it whenever they are in its topology. This rule goes away when the node rows stop connecting each node.
- **Cluster ids with no collector are matched by announced addresses.** A cluster with no [configured collector](/configuration/collectors/) gets a server id. A second connection through another seed gets the same id only when the two topologies list each other's seeds, so a seed that the nodes do not announce (a Kubernetes service name, `localhost` for nodes that announce `127.0.0.1`, a hostname alias) gets its own server id. A server id also changes after a server restart. A cluster with a collector keeps the collector name as its id.
- **Password after a page reload.** The web app asks for the password again after a page reload or in a new tab.
- **Failed authentication limit.** Valkey Admin counts failed authentication attempts for one node and one Valkey user in fixed 60-second windows. A window starts at the first attempt after the previous window ends. After 10 failures in a window, Valkey Admin rejects new attempts until that window ends. Attempts that are still waiting for Valkey's reply count against the limit, so a burst of parallel attempts gets no more than 10. Because the windows are fixed, up to 20 attempts can reach Valkey within about 60 seconds: 10 at the end of one window and 10 at the start of the next. Anyone who knows a username and endpoint can trigger this lockout for that user.

## TLS

- **mTLS is not currently supported.** Standard TLS with password authentication, AWS ElastiCache IAM authentication, or GCP Memorystore for Valkey IAM authentication is available.

## Managed services

- **ElastiCache Serverless has limited support.** Key Browser and Send Command work. Dashboard metrics, Activity features (Hot Keys, Big Keys, Command Logs), and Monitor are unavailable because Serverless restricts the `INFO` (Memory, CPU, Stats, Clients, Keyspace sections), `MONITOR`, `COMMANDLOG`, `MEMORY USAGE`, and `CLUSTER SLOT-STATS` commands.

## OpenTelemetry export

See [OpenTelemetry Export: Limitations](/features/otel-export/#limitations). In short: a fetch outage shows as a flat line, replicas export only in Kubernetes, the desktop app exports only the connected node, all clusters of one server share one `service.namespace`, the CPU counters start when the collector starts, and two Valkey users on one node give duplicate series.

## Architecture

- **No bare-metal web server.** Run the web server in Docker or Kubernetes, or use the desktop app. Running `apps/server` directly on a host is not supported.
- **Kubernetes metrics.** The collector-backed features (dashboard history, hot keys, big keys, command logs, Monitor) are not available in Kubernetes in this release.

- **Metrics servers are per-primary only.** Each primary node gets its own metrics collector; replica nodes are not independently monitored.
- **Hot keys from MONITOR and keys with `" `.** A key that contains a quote followed by a space is counted under a wrong name, because the MONITOR client splits the line at that point. Hot keys from hot slots are not affected.
- **Key browser sample size.** The key browser scans up to approximately 1,000 keys across the cluster. Keys beyond this limit are not listed but can still be found using the search function, which uses SCAN with a MATCH pattern (the same mechanism, just filtered).
