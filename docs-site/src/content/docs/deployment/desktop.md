---
title: Desktop Deployment
description: Deploy and use Valkey Admin as a native desktop application
---

Valkey Admin's desktop application is built with Electron, providing full features and native integration on macOS and Linux.

## When to Choose Desktop

Choose the desktop app when you:

- Run macOS or Linux
- Need to monitor hot keys
- Need to monitor command logs (slow logs, large requests and large replies)

## Installation

On macOS, install with [Homebrew](https://brew.sh):

```sh
brew install --cask valkey-admin
```

Or download the latest release from [GitHub Releases](https://github.com/valkey-io/valkey-admin/releases):

- **macOS:** Download the `.dmg` file, open it, and drag Valkey Admin to Applications
- **Linux:** Download the `.AppImage` or `.deb` package

## Metrics Collection

The dashboard history, hot keys, big keys, command logs, MONITOR and OTel export come from collectors. The desktop app reads them from `<userData>/collectors.yml`:

| OS | File |
|----|------|
| macOS | `~/Library/Application Support/Valkey Admin/collectors.yml` |
| Linux | `~/.config/Valkey Admin/collectors.yml` |

Create the file, create the collector account on your Valkey nodes, and restart the app. With no file, the collector features show "Metrics collection is not configured". See [Collectors](/configuration/collectors/) for the format and the account.

## Desktop Features

### Hot Keys

Track the most frequently accessed keys in your cluster in real time. The desktop app surfaces per-key access statistics so you can spot traffic imbalances before they become bottlenecks.

The MONITOR settings (duration and interval) come from the `settings` block of the collector file. The Monitoring dialog shows them as read-only text.

### Command Logs

The desktop app records three categories of commands that are most likely to affect cluster health:

- **Slow Logs** — commands that exceeded the configured execution time threshold
- **Large Requests** — commands with oversized input payloads
- **Large Replies** — commands that returned oversized responses

See [Activity](/features/activity/) for threshold configuration and analysis guidance.

### OpenTelemetry Export

The desktop app can push metrics to an OpenTelemetry Collector. Its collectors read the variables only from the environment that launches the app. An app started from the Dock, Finder or a desktop launcher does not get your shell environment, so launch it from a terminal:

```sh
# macOS
open -a "Valkey Admin" --env METRICS_OTEL_ENABLED=true --env OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318

# Linux (AppImage)
METRICS_OTEL_ENABLED=true OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 ./Valkey-Admin.AppImage
```

Quit the app first if it is already running. Each collector of the collector file exports every primary of its cluster. See [OpenTelemetry Export](/features/otel-export/).

### Keyboard Shortcuts

The desktop app adds a **Shortcuts** menu to the native application menu bar, providing quick keyboard navigation to any section of the app.

| macOS | Linux | Destination |
|-------|-------|-------------|
| `Cmd + 1` | `Ctrl + 1` | Connections |
| `Cmd + 2` | `Ctrl + 2` | Dashboard |
| `Cmd + 3` | `Ctrl + 3` | Key Browser |
| `Cmd + 4` | `Ctrl + 4` | Activity |
| `Cmd + 5` | `Ctrl + 5` | Send Command |
| `Cmd + 6` | `Ctrl + 6` | Cluster Topology |
| `Cmd + 7` | `Ctrl + 7` | Settings |
| `Cmd + 8` | `Ctrl + 8` | Learn More |

These shortcuts are available from anywhere in the app and navigate directly to the corresponding view without using the sidebar.
