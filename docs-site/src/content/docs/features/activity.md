---
title: Activity
description: Track hot keys, big keys, slow logs, large requests, and large replies
---

The Activity view provides real-time visibility into hot keys, big keys, and [command logs](https://valkey.io/commands/commandlog-get/) across your cluster.

## Collector data and access

The Activity data comes from the [collector](/configuration/collectors/) of the cluster or the node, which all users share. Each tab shows its data only when your own Valkey user passes the [access check](/configuration/collectors/#access-check) on every collected node:

| Tab | Your user needs |
|-----|-----------------|
| Command Logs | `COMMANDLOG GET` |
| Big Keys | `SCAN`, `DBSIZE`, `MEMORY USAGE`, `TYPE`, `TTL`, `OBJECT FREQ`, read access to all keys (`~*` or `%R~*`), and the database of the connection |
| Hot Keys from hot slots | `CLUSTER SLOT-STATS`, `SCAN`, `OBJECT FREQ`, `MEMORY USAGE`, `TTL`, read access to all keys, and the database of the connection |
| Hot Keys from MONITOR | `MONITOR`, `MEMORY USAGE`, `TTL` |
| Start and stop MONITOR | `MONITOR` |

When a tab does not pass, it shows the reason in place of the data, with the missing permission and the node, for example "no permissions to run the 'commandlog|get' command". A user with an ACL key pattern such as `~app:*`, or with ACL selectors, does not see big keys or hot keys from hot slots. When the collector does not scan the database of the connection, these two tabs show "The collector does not scan database N" (the `not-collected` state). An operator adds the database to `settings.databases` in the [collector file](/configuration/collectors/#format). The check runs again every 30 s while the page is open (the interval is `VALKEY_ADMIN_ACCESS_RECHECK_MS`).

## Hot Keys Monitoring

Track the most frequently accessed keys in your cluster.

![Hot Keys Monitoring](../../../assets/monitoring_hot_keys.png)

### What are Hot Keys?

Hot keys are keys that receive disproportionately high traffic, potentially causing:
- Performance bottlenecks
- Uneven load distribution
- Memory pressure on specific nodes

Valkey Admin supports two detection methods: **Hot Slots** (recommended) and **Monitor-based detection**.

### Hot Slots Detection (Recommended)

Uses the `CLUSTER SLOT-STATS` command to identify hot slots by CPU usage, network ingress, and network egress. This is the preferred method as it has **no performance impact** on your cluster.

**Requirements:**
- Valkey 8.0+ (`CLUSTER SLOT-STATS` was introduced in Valkey 8.0)
- `cluster-slot-stats-enabled` set to `yes`
- LFU eviction policy (`allkeys-lfu` or `volatile-lfu`) configured on the cluster
- Cluster mode (not available for standalone instances)

The collector scans each primary on the `hotslots` schedule (every 1 min by default): it reads the slot statistics, finds the 50 hottest slots by `cpu-usec`, and stores the hottest keys in those slots for the database of each connection that it scans (`settings.databases`). The page shows the latest stored scan and sends no command to Valkey. The configure button sets how many of the stored keys the page shows, up to the `topN` of the collector (50 by default).

The page uses hot slots when at least one collected primary meets the conditions. A primary that does not meet them is listed in the partial-data warning with the reason, for example "cluster-slot-stats-enabled is not yes on this node". The collector checks the conditions on each scan, so a change of `cluster-slot-stats-enabled` or `maxmemory-policy` shows within one scan, with no reconnect.

:::note
The access count shown for hot slots keys is the LFU logarithmic frequency (0–255), not a raw access count. A key accessed millions of times may show a frequency of ~70.
:::

### Monitor-based Detection

Uses the Valkey `MONITOR` command to capture all commands in real time, then aggregates key access frequency from the command stream. Works with any Valkey or Redis version, in both standalone and cluster modes.

Five settings control the sampling behavior. The operator sets them in the `settings` block of the [collector file](/configuration/collectors/). The Monitoring dialog shows them as read-only text, and its **Start** button starts the shared run:

- **Duration:** How long each sampling run captures commands (default: 10 seconds).
- **Interval:** How long to wait between sampling runs (default: 10 seconds).
- **Max Commands Per Run:** Maximum commands captured per cycle (default: 1,000,000). Lower values reduce memory usage on busy clusters.
- **Cutoff Frequency:** Minimum access count for a key to be considered hot (default: 100). Lower values show more keys; higher values surface only the most active keys.
- **Max Run Time:** How long the shared run continues after its start (default: 15 minutes). Then the collector stops it, also when no user stops it.

This creates a repeating cycle: capture for *duration*, pause for *interval*, capture again, until a user stops the run or the *max run time* ends. The hot keys displayed are from the most recent sampling run.

One MONITOR run sees the commands of every database. The collector keeps the database of each command, and the tab counts only the commands of the connection's database. Rows from a version before this one have no database, and count as database 0. The size and the TTL of each key come from the collector's client of that database. For a database that is not in `settings.databases` of the [collector file](/configuration/collectors/), the collector has no such client, so the tab shows the counts with no size and no TTL, and a notice that says why.

**One shared run.** The collector runs one MONITOR run on all its primaries, for all users. Any user whose access check allows `MONITOR` can start or stop it, and a stop ends the run for every user. The MONITOR banner shows who started the run and when, when it stops by itself, and who stopped the last one. A run that stopped at its max run time shows that reason. To continue after that, start the run again. Hot keys are aggregated across all primaries and sorted by access count.

Valkey Admin counts each key under its exact bytes, so a key with a space or a newline counts as one key. A key that is not valid UTF-8 shows with `\x` escapes for the bytes that are not printable, as in the key browser. A key that contains a quote followed by a space (`" `) is counted under a wrong name, because the MONITOR client splits the line at that point.

If some nodes are unreachable during a run, the other nodes still run; monitoring is reported as running, and the failed nodes are listed in a separate partial-data warning. Each run opens a new MONITOR connection to each node, so a node that comes back joins the next run.

:::caution
`MONITOR` has a performance impact on the server — it streams every command to the monitoring client. Best suited for short diagnostic sessions, not continuous monitoring.
:::

When no collected primary meets the hot slots requirements, or the connection is not a cluster, Valkey Admin prompts you to start monitoring to calculate hot keys.


## Big Keys

Identify the largest keys in your keyspace by memory usage. The collector scans every key with `SCAN` and ranks them by `MEMORY USAGE`.

![Big Keys](../../../assets/monitoring_big_keys.png)

### How It Works

The collector scans every key of each database in `settings.databases` (default `[0]`) on each primary, on the `bigkeys` schedule (every 10 min by default). It stores the `topN` largest keys of each node and database (50 by default). The tab shows the latest stored scan of the connection's database, with the time of the scan. Opening the tab or pressing Refresh sends no command to Valkey.

For cluster connections, the keys of every primary are merged into one ranked list, which shows the node of each key. The scan time is the time of the oldest scan of the primaries.

The operator sets the schedule and `topN` in the [collector file](/configuration/collectors/#format). See [Key scan fields](/configuration/metrics/#key-scan-fields) for the cost of a scan.

### Configuration

The configure button in the Activity view shows the scan interval and the database, read only, and sets how many keys the tab shows:

| Setting | Default | Description |
|---------|---------|-------------|
| **Top N** | `50` | Number of largest keys to show. At most the `topN` of the collector. |

### Results

Each result shows:

- **Key**: Key name
- **Size**: Memory usage in bytes (via `MEMORY USAGE` with 5-element sampling)
- **Type**: Data structure type (string, hash, list, set, zset, stream)
- **TTL**: Time to live, or `-1` if no expiry
- **Node**: Owning primary node (cluster mode only)
- **Access Frequency**: LFU logarithmic frequency via `OBJECT FREQ` (0–255 scale, requires LFU eviction policy)

:::note
Access frequency requires an LFU eviction policy (`allkeys-lfu` or `volatile-lfu`). Without it, frequency shows `0`. The value is logarithmic — a key accessed millions of times may show ~70.
:::

---

## Command Logs

Command Logs ([`COMMANDLOG`](https://valkey.io/commands/commandlog-get/)) capture commands that exceed configured thresholds for execution time, request size, or reply size. They replace the legacy `SLOWLOG` interface and require Valkey 8.1+.

Thresholds can be adjusted using the configure button in the Activity view, or via environment variables (see [Server Configuration](/configuration/server/)).

Valkey Admin gives each user connection a random client name, and uses it to check each user's access. In a command log, such a name shows as `valkey_admin_…` in the command arguments (for example in `CLIENT SETNAME`), and it is masked in the data that the [MCP tools](/features/mcp/) return. Valkey Admin does not show these names to other users.

### Slow Commands

Monitor commands that take longer than expected to execute.

![Slow Logs](../../../assets/monitoring_slow_logs.png)

Slow command logs record commands exceeding a configured execution time threshold, helping identify:
- Inefficient commands
- Large data operations
- Potential optimization targets

**Configuration:**

```bash
# Log commands taking longer than 10ms (value in microseconds)
CONFIG SET commandlog-slow-execution-time-threshold 10000
```

Each entry shows:

- **Timestamp**: When command was executed
- **Duration**: Execution time (microseconds)
- **Command**: Full command text
- **Arguments**: Command arguments (abbreviated if large)
- **Client Address**: Source of the command

### Large Requests

Track commands with large input payloads.

![Large Requests Monitoring](../../../assets/monitoring_large_requests.png)

Large requests can saturate network bandwidth, increase memory usage, block other operations, and slow down replication.

**Configuration:**

```bash
# Log requests larger than 1KB (value in bytes)
CONFIG SET commandlog-request-larger-than 1000
```

Each entry shows:

- **Request Size**: Payload size in bytes
- **Command**: Operation type
- **Key**: Target key
- **Timestamp**: When received
- **Client**: Source address

### Large Replies

Monitor commands returning large response payloads.

![Large Replies Monitoring](../../../assets/monitoring_large_replies.png)

Large replies indicate oversized data structures, inefficient queries, or potential network saturation.

**Configuration:**

```bash
# Log replies larger than 1KB (value in bytes)
CONFIG SET commandlog-reply-larger-than 1000
```

Each entry shows:

- **Reply Size**: Response payload size
- **Command**: Query that generated response
- **Duration**: Time to generate and send
- **Node**: Source node
- **Client**: Destination address

### Common Offenders

- `KEYS *`: Scans entire keyspace (use SCAN instead)
- Large `HGETALL`: Fetching huge hashes
- `SORT`: Without LIMIT on large sets
- `SMEMBERS` / `LRANGE` on large collections without limits

## Next Steps

- Optimize queries found in the [Send Command](/features/send-command/)
- Analyze key distribution in [Key Browser](/features/key-browser/)
- Review cluster health on the [Dashboard](/features/dashboard/)
