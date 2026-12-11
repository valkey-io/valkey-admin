# Timestream Metrics

## Overview
Standalone service to poll info, memory and other data from Valkey cluster and store in files to produce timeseries of CPU load changes and other metrics trends over time.

## Getting started
**Note:** valkey-cluster must be running before the following steps.

`docker compose up --build`

To push the metrics to an OpenTelemetry Collector over OTLP, set `METRICS_OTEL_ENABLED=true` and `OTEL_EXPORTER_OTLP_ENDPOINT` (for example `http://localhost:4318`). See [OpenTelemetry Export](https://valkey-admin.valkey.io/features/otel-export/) and `examples/otel/`.

The collector listens on `127.0.0.1` by default. Every route except `GET /health` needs a request that the Valkey Admin server signs with the collector's `ORCHESTRATOR_KEY`, so a plain `curl` gets `401`. See [Collector authentication](https://valkey-admin.valkey.io/configuration/server/#collector-authentication).

`curl -s http://127.0.0.1:3000/health`

The end-to-end tests start local Valkey servers with `tools/collector-e2e/start.sh` and run with `npm run test:e2e --workspace=apps/metrics`. See `tools/collector-e2e/README.md`.