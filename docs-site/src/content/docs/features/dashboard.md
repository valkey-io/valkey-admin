---
title: Dashboard
description: Real-time metrics and cluster overview
---

The Valkey Admin dashboard provides a comprehensive overview of your cluster's health, performance, and key metrics at a glance.

## Overview

The dashboard is your central hub for monitoring cluster node activity, displaying real-time metrics, node status, and performance indicators.

For a cluster, the dashboard shows one primary. **Dashboard** in the sidebar opens the node that you connected to, or the first primary when that node is not a primary under the name that you typed. The address is `/<clusterId>/<connectionId>/nodes/<nodeId>/dashboard`. Use the node switcher in the page header, or **Dashboard** on a node row of the [Cluster Topology](/features/cluster-topology/), to open another primary. The CPU and memory charts show that node only. The key count chart shows the keys of the connection's database. Bytes per key divides the dataset memory of the node by the keys of all its databases.

The dashboard data comes from the [collector](/configuration/collectors/) of the cluster or the node. Before it shows the data, the server checks that your own Valkey user may run `INFO` and `MEMORY STATS` (the cards and metric groups) and `INFO cpu`, `INFO memory` and `INFO keyspace` (the charts) on that node. When the check does not pass, the page shows the reason in place of the data, for example "Your Valkey user `alice` does not have the privileges for this data", or "Metrics collection is not configured for this cluster or node". See [Collectors: Access check](/configuration/collectors/#access-check) for every message. The check of a node page runs on its own node only, so a slow node does not hide the data of another node.

![Dashboard Overview](../../../assets/dashboard.png)

## Key Metrics

### Stat Cards

The top of the dashboard displays four summary cards for the connected node:

- **Total Memory**: The server's configured `maxmemory`, or `∞` if unbounded
- **Used Memory**: Current memory consumption
- **Operations**: Total commands processed
- **Hit Ratio**: Cache hit rate (keyspace hits vs misses)

### Metric Groups

Below the stat cards, searchable accordion sections display detailed metrics from the Valkey `INFO` command:

- **Memory Usage Metrics**: Detailed metrics for tracking Valkey's memory usage across data, scripts, functions, and peak consumption.
- **Uptime Metrics**: Tracks server uptime and script eviction to monitor overall system activity and availability.
- **Replication & Persistence**: Metrics that track database snapshots, data changes, and replication backlog health to ensure reliable syncing and persistence.
- **Client Connectivity**: Metrics tracking client connections, activity, and connection limits to monitor workload and health.
- **Command Execution**: Metrics showing command volume, failures, slow operations, and errors to evaluate performance and stability.
- **Data Effectiveness & Eviction**: Tracks key activity, expirations, evictions, and cache hit-rates to assess data efficiency and access performance.
- **Messaging**: Tracks Pub/Sub channels, patterns, and clients to measure real-time activity.

Use the search bar to filter metrics by name across all groups.

## Real-Time Usage Metrics

The dashboard shows CPU and memory usage metrics over a selectable time range:

- **Default**: Last 1 hour
- **Configurable**: Open a chart and set **Last [number] [Hours / Days]**, from 1 to 720 hours or 1 to 30 days

How far back a chart can go depends on how much history the collector keeps. When less data exists than the selected range, a *Data available since …* note appears under the range picker. See [Keeping more history](/configuration/metrics/#keeping-more-history).

### Metrics and Anomaly Detection

The metrics view displays a grid of time-series charts, giving a detailed breakdown of CPU and memory behavior over the selected interval.

![Metrics and Anomaly Detection](../../../assets/dashboard_charts.png)

| Chart | Description |
|-------|-------------|
| **CPU Usage Over Time** | Real-time CPU utilization monitoring |
| **Allocated Bytes** | How much physical memory is actively being used by data and internal structures |
| **Active Bytes** | How much memory has been accessed or touched by Valkey, including unused bytes |
| **Resident Bytes** | How much actual physical memory this process occupies in RAM |
| **Peak Allocated Bytes** | The maximum amount of memory jemalloc has ever allocated to Valkey |
| **Dataset Bytes** | How much memory is used to store actual Valkey data |
| **Overhead Bytes** | Memory spent on internal, non-data structures — Valkey's own overhead |
| **Dataset Percentage** | Fraction of allocated memory being used for actual data |
| **Fragmentation Ratio** | A value growing over time may indicate memory fragmentation |

Anomaly detection highlights unusual patterns across these charts, making it easier to spot memory leaks, unexpected spikes, or fragmentation trends before they affect cluster performance.


## Next Steps

- Explore the [Key Browser](/features/key-browser/) for managing your data
- Use the [Send Command interface](/features/send-command/) to execute operations
- View [Cluster Topology](/features/cluster-topology/) for node relationships
