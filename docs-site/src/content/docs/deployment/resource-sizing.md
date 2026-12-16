---
title: Resource Sizing
description: How to size Valkey Admin deployments across Web, Kubernetes, and Desktop modes.
---

Valkey Admin runs one collector process for each entry of the [collector file](/configuration/collectors/). The number of users does not change the number of collectors: all users share them. This page shows how to size the host, the pod or the laptop.

## Overview

| Mode | Where collectors run | Where sizing matters |
|------|----------------------|----------------------|
| Web / Docker | Child processes of the main app | The Valkey Admin container |
| Kubernetes | Child processes of the main app, in the app pod | The app pod |
| Desktop (Electron) | Child processes on the user's machine | The user's machine |

## Memory

One collector for a cluster with 3 primaries used about **120 MB RSS** when idle, and about **130 MB** during a MONITOR run with light traffic (Valkey 9.1, the default settings in `apps/metrics/config.yml`). A collector keeps one connection to each node and the latest data of each node, so its memory grows with the number of primaries and with the MONITOR traffic. Measure it on your largest cluster, with MONITOR on, before you set the limits of a container or a pod.

**Starting point:**

- **RAM:** `(collectors × 150 MB) + 1 GB` for the server and the UI. Add more for a collector of a large cluster, or for a long MONITOR run on a busy cluster.
- **Disk:** `primaries × the sum of data_retention_mb of the epics` for each collector, plus 1 GB. The shipped defaults are about 50 MB for each primary.

### Approximate recommendations

| Collectors and primaries | Recommended Spec |
|---|---|
| 1 collector, 1–5 primaries | 2 vCPU, 2 GB RAM |
| Up to 5 collectors, up to 50 primaries in total | 4 vCPU, 8 GB RAM |
| Up to 100 primaries in total | 8 vCPU, 16 GB RAM |
| Up to 200 primaries in total | 16 vCPU, 32 GB RAM |

:::note
These recommendations are based on default retention settings. If you increase `data_retention_mb` or `data_retention_days` for any epic, adjust your resource allocation accordingly. See [Per-Epic Settings](/configuration/metrics/#per-epic-settings) for tuning options.
:::

## Valkey connections

- **Each user cluster connection** holds two connections on each node: one with its own client name and one named `glide_management_connection`. Node pages open no more connections.
- **Each collector** holds one cluster client with the same two connections on each node. During a MONITOR run, it opens one more connection to each primary.
- **The access check** of a page adds 2 rounds of commands on the collected nodes (on its own node only for a node page), every `VALKEY_ADMIN_ACCESS_RECHECK_MS` while the page is open.

## Kubernetes

The collectors run in the app pod. Size the app pod with the formulas above. `examples/k8s/e2e.sh` measured the app pod with one collector of 3 primaries, over 7 runs:

| State | Memory of the app pod (`kubectl top`) |
|---|---|
| Idle | 120 MiB to 195 MiB |
| During a MONITOR run, with about 66,000 commands per second | 340 MiB to 600 MiB |

A MONITOR run keeps up to `maxCommandsPerRun` lines (1,000,000 by default), so a busy cluster needs the most memory during a run. Add the memory of one collector for each more collector, and more for each more primary. `examples/k8s/app.yaml` requests 512 MiB and limits the pod to 1 GiB. Measure your largest cluster with MONITOR on, and change the limit to match. See the [Kubernetes deployment guide](/deployment/kubernetes/) for the manifest layout.

## Desktop (Electron)

The desktop app runs the collectors of `<userData>/collectors.yml` on your machine. Apply the formulas above to your laptop. If your laptop cannot host them comfortably, use the [Docker](/deployment/docker/) deployment instead.

## Retention tuning

Disk usage scales linearly with how long each epic keeps NDJSON files. The two relevant fields are `data_retention_mb` (per-epic disk budget) and `data_retention_days` (age-based cleanup). Both are documented under [Per-Epic Settings](/configuration/metrics/#per-epic-settings), and the `settings` block of a collector entry sets them for one collector.

The shipped `apps/metrics/config.yml` uses conservative defaults (3–15 MB per epic, 5 days). Raising either field on busy clusters shifts the disk recommendations above proportionally.
