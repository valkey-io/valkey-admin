---
title: Configuration
description: Runtime, build-time, and code-level configuration for the Valkey Admin server, metrics, and frontend processes
---

Valkey Admin is composed of three processes — a **server** that handles WebSocket and orchestrator traffic, one **metrics** collector process for each entry of the collector file, and a **frontend** Vite/Electron client. Together with the shared `common` package they expose three kinds of configuration:

- **Environment variables** read at startup from `process.env`
- **YAML config** loaded by the metrics process from `config.yml`
- **Code-level constants** in `common/src/constants.ts` that act as compile-time tunables

This section documents every knob the application actually reads, what it does, and which process consumes it.

## Process Overview

| Process | Purpose | Docs |
|---|---|---|
| `apps/server` | Express + WebSocket server, collector supervisor | [Server](/configuration/server/) |
| `apps/metrics` | The collector of one cluster or standalone node, which registers with the server | [Metrics](/configuration/metrics/) |
| Collector file | The operator's list of collectors, read by the server | [Collectors](/configuration/collectors/) |
| `apps/frontend` | React/Vite client (browser or Electron) | [Frontend](/configuration/frontend/) |
| `apps/mcp` | Optional read-only MCP server for AI assistants, started by the server in Web mode | [MCP Server](/configuration/server/#mcp-server) |
| `common` | Shared constants compiled into both server and frontend | [Shared constants](/configuration/shared/) |

## Where Configuration Comes From

Each process has a slightly different story. Read this once and the rest of the section will make sense.

### Server

The server reads everything from environment variables at startup. There is no config file.

What it cares about:

- Its own listen port (`PORT`).
- Which mode to run in (`DEPLOYMENT_MODE`): `Electron` (desktop default) or `Web` (Docker and Kubernetes). `K8` is an old name for `Web`. See [Picking a Mode](/configuration/server/#picking-a-mode).
- The [collector file](/configuration/collectors/) (`VALKEY_ADMIN_COLLECTORS_FILE`). The server starts one collector child for each entry, at start-up. It copies its own environment into the child without the secrets, and adds the collector entry, the data directory `<DATA_DIR>/collectors/<name>` and a new key. User connections never start a collector.

In short: configure the server and the collector file, and the collectors get the rest from the server.

### Metrics

The metrics process has **two** sources of configuration, and they layer on top of each other:

1. **`config.yml`** — loaded from `apps/metrics/config.yml` by default, or from the path in `CONFIG_PATH`. This file holds collector definitions, per-epic retention rules, server defaults, and logging defaults.
2. **Environment variables** — a small set is allowed to override values from the YAML at load time:
   - `PORT` overrides `server.port`
   - `DATA_DIR` overrides `server.data_dir`
   - `BATCH_MS` overrides `collector.batch_ms`
   - `BATCH_MAX` overrides `collector.batch_max`
   - `LOG_LEVEL` and `LOG_FORMAT` override the matching fields under `logging`
   - `DEBUG_METRICS` overrides the top-level `debug_metrics` flag

Connection details (the seed, the collector account, TLS, AWS/IAM settings) come **only** from the collector file, through the `VALKEY_ADMIN_COLLECTOR_*` variables that the server sets. The YAML never carries them.

### Frontend

The frontend is a Vite build, so its configuration is captured at **build time** and baked into the bundle. There is nothing to set at runtime in the browser.

Two flavors:

- **`VITE_*` variables** (`VITE_LOCAL_VALKEY_HOST`, `VITE_LOCAL_VALKEY_PORT`, `VITE_LOCAL_VALKEY_NAME`) are inlined via `import.meta.env` and used to prefill a "local Valkey" entry in the connection list.
- **`VALKEY_ADMIN_WS_URL`** is read from `process.env` in `wsEpics.ts` and overrides the WebSocket URL the client dials. Use this when the frontend is served from a different origin than the server (for example behind a reverse proxy).

To change any frontend setting you must rebuild.

### Shared constants

`common/src/constants.ts` is compiled into both the server and the frontend bundles. It contains:

- Plain code constants (`FETCH_TIMEOUT_MS`, `RETRY_CONFIG`, scan defaults, eviction interval) that you tune by editing the file and rebuilding.
- One environment variable: **`MAX_CONNECTIONS`**, which caps how many simultaneous Valkey connections the UI will allow. Because it is read inside `common`, it is captured at build time, not at browser runtime.

### A starter file

A starter `env.example` listing the most common variables lives at `apps/metrics/env.example`.
