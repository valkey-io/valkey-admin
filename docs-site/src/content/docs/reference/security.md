---
title: Security
description: Security policy and vulnerability reporting for Valkey Admin
---

## Reporting a Vulnerability

If you believe you've discovered a security vulnerability in Valkey Admin, please contact the Valkey team at **security@lists.valkey.io**.

Please **do not** create a public GitHub issue for security vulnerabilities. We follow a responsible disclosure procedure — depending on the severity of the issue, we may notify Valkey vendors before releasing a public fix.

## Collector API

Each metrics collector has an HTTP API that only the Valkey Admin server calls.

- The collector listens on `127.0.0.1` by default.
- Every route except `GET /health` needs a request that the server signs with the collector's own key. The signature covers the method, the path, the query, the body and a timestamp.
- The collector rejects a request whose `Host` header is not a loopback address with the collector's port.
- The collector data directory has mode `0700`, and each data file has mode `0600`. Only the user that runs the collector can read the metrics history.

See [Collector authentication](/configuration/server/#collector-authentication) for the details.
