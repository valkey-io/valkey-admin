# Contributing to Valkey Admin

First off, thank you for taking the time to contribute! Contributions from the community help make Valkey Admin a powerful tool for everyone. To maintain the quality and architectural integrity of the project, we follow a structured contribution process.

---

## Restrictions on Generative AI Usage
We expect authentic engagement in our community.

If you use generative AI tools as an aid in developing code or documentation changes, ensure that you fully understand the proposed changes and can explain why they are the correct approach.

If you do not fully understand some bits of the AI generated code, call out unknowns and assumptions. You should comment on these cases and point them out to reviewers so that they can use their knowledge of the codebase to clear up any concerns. For example, you might comment “calling this function here seems to work but I’m not familiar with how it works internally, I wonder if there’s a race condition if it is called concurrently”.

Make sure you have added value based on your personal competency to your contributions. Just taking some input, feeding it to an AI and posting the result is not of value to the project. To preserve precious core developer capacity, we reserve the right to rigorously reject seemingly AI generated low-value contributions.

## Design Proposals

Before you start writing code for a new feature or a significant architectural change, you **must** create a design proposal:

1.  **Open an Issue:** If one doesn't already exist, create a GitHub Issue describing the feature or change.
2.  **Start a Discussion:** Open a new [GitHub Discussion](https://github.com/valkey-io/valkey-admin/discussions) in the **Design** category, referencing the issue.
3.  **Design Proposal:** Provide a general design or technical overview of your approach. Explain the *why* and the *how*.
4.  **Tag a Maintainer:** Tag @ravjotbrar, @ArgusLi, and/or @nassery318
5.  **Approval:** Wait for feedback and approval from the project contributors.
6.  **Proceed:** Once the design is approved, you are cleared to begin development and submit a PR.

*Note: Small bug fixes or documentation typos do not require a design proposal.*

---

## Technical Architecture & Patterns

To ensure a maintainable and scalable codebase, please adhere to the following architectural patterns:

### Repository Architecture
* **Frontend (`apps/frontend`):** React/Electron UI. It talks to the local app backend primarily through websocket actions and consumes RTK state through selectors.
* **Server (`apps/server`):** Local Node backend. It serves the frontend with Express REST/static routes and handles websocket actions for Valkey connection, command, dashboard, config, and monitoring workflows.
* **Metrics (`apps/metrics`):** The collector. The server starts one child process for each entry of the collector file. It collects one cluster or one standalone node with the collector account, writes NDJSON snapshots, serves them on loopback, and runs the access check of each user (`apps/metrics/src/access/`).
* **MCP (`apps/mcp`):** Read-only MCP server for AI assistants. It reaches Valkey only through the server's websocket actions, like another frontend, and sends only an allowlist of read actions.
* **Common (`common/`):** Shared constants, types, formatting, parsing, and pure utilities used across apps.

Keep boundaries clear:
* Do not import frontend code into server or metrics code.
* Keep Valkey client and transport details out of React components.
* Normalize API and Valkey responses at ingestion boundaries: server handlers, middleware, reducers, or shared parsers.
* Prefer reusing existing types over copying shapes. Reuse API/schema/domain types for component props when the component truly consumes that shape.

### Connection Tracking
The Server keeps active Valkey clients in an in-memory Client_Map maintained by the Connection_Manager (`apps/server/src/connection.ts`). Each Client_Map entry is keyed by `buildConnectionId(host, port, db)` exported from `common/src/connection-id.ts`. Do not reconstruct this identifier elsewhere.

All per-connection server state is scoped by **owner**: one Valkey identity on one Valkey deployment with one client profile, `<identity>@<host>:<port>#<profileKey>` (`ownerOf` in `apps/server/src/owner.ts`, with the endpoint from `normalizeEndpoint` in `common/src/connection-id.ts`). The client profile (`ClientProfile` in `apps/server/src/client-profile.ts`) holds every setting that changes how a client talks to Valkey: today TLS, certificate verification and the CA file. `profileKeyOf` hashes it to 16 hex characters, so the key keeps its shape when the profile gets a field. The client factory in `valkey-client.ts` takes its transport settings only from a profile. To add a client setting, add it to `ClientProfile` and `clientProfileOf`, and read it in the factory from the profile. Do not give the factory a setting from another source, or two connects with different settings can share a client. The failed-AUTH limit is keyed by identity and by the address that the probe's socket connected to (`peerKeyOf` in `auth-limiter.ts`), not by the client settings or the host text. So a change of client settings, another spelling of the host or another DNS name of the node gives no extra attempts. Each owner has its own `OwnerState`, which holds only its clients and its connects in progress. A client entry holds the nonce client name, the collector that bound it at connect and the Valkey user. The server keeps no user password. CPU baselines and node watchers carry the owner key too. Handlers get the requesting owner through `Deps`.

The collectors are shared. `collectors.ts` starts the supervisor (`collector-supervisor.ts`) from the collector file, and `user-collectors.ts` gives the data actions the collector of a connection. A data action sends collector data only after `featureGate` says that the feature is `allowed` for that socket and connection. The verdicts live in access sessions (`access-sessions.ts`), keyed by socket, connection, page and node, and they come from `POST /access` on the collector. A push to another socket (the MONITOR state) goes only to the sockets that `allowedTargets` returns. Do not send collector data on any other path. The child env filters are in `child-env.ts`.

A WebSocket may act only on connections it opened with credentials Valkey accepted. `resolveAction` in `apps/server/src/socket-binding.ts` resolves every action except a connect to its owner or rejects it. A connect is resolved by `connectPending`: it checks that the connectionId names the normalized endpoint, proves the credentials against that endpoint with a short-lived probe (`openAuthProbe` in `apps/server/src/auth-probe.ts`), reads the topology on the probe, and only then picks the owner. The probe opens its socket first and sends AUTH only inside the failed-AUTH limit (`withAuthLimit` in `apps/server/src/auth-limiter.ts`), which is keyed on the socket's address. Without TLS certificate verification, the working Glide client gets that proven IP address, not the host name (`clientAddressOf` in `connection.ts`), because Glide resolves the name again at every reconnect. With certificate verification, it gets the host name, because Glide checks the certificate against the address it is given. A connect reuses a client only when it selects the same client address (`ClientEntry.address`). Without certificate verification, that address is the IP address that the probe proved. With verification, it is the host name, and the certificate check protects the reuse. A retry, or a connect that selects another address, replaces the client: the new client is made and checked first, and `commitReplacement` then swaps the entries in one step, ends the connection's access sessions, leaves the old cluster record when the cluster id changes, and closes the old client. A replacement that fails leaves the old entry as it was. The probe uses iovalkey, not Glide: when Valkey rejects the credentials, Glide rejects `createClient` but keeps retrying AUTH in its native core until the process exits ([valkey-glide#3352](https://github.com/valkey-io/valkey-glide/issues/3352)). Do not move the probe back to Glide until that issue is fixed. `auth-probe-retry.integration.test.ts` fails if a rejected connect keeps sending AUTH. The owner is always this identity on the proven endpoint (`getOwnerState`).

A node page names the cluster connection's `connectionId` and a `nodeId`. `resolveAction` accepts the `nodeId` only when it is a primary in the topology of that connection's cluster record (`isPrimaryOf` and `topologyOf` in `apps/server/src/cluster-records.ts`). Handlers take the node's address from that topology, never from the payload: `sendRequested` routes with `routeByAddress`, and `nodeTargetOf` in `apps/server/src/actions/utils.ts` picks the node for the dashboard reads. The collector names its nodes by its own address spelling, so the server maps a record node to a collector node by Valkey node id (`collectorNodeIdOf` in `user-collectors.ts`), and maps the collector node ids in replies back to the record keys. Do not accept a db-less node id as a `connectionId`.

The topology of a cluster belongs to a **cluster record** (`apps/server/src/cluster-records.ts`), keyed by the record scope of the owner (`recordScopeOf`: the Valkey identity and the profile key) and the cluster id. A topology (`NodeInfo`) holds no client setting, because each member of a record has its own client. `resolveClusterId` in `apps/server/src/cluster-id.ts` picks the id at connect: the name of the configured collector that finds the connection's nonce client name (`mintClientName` in `valkey-client.ts`), an open server-id record with a proof (same seed and node ids, or the two-way topology check), or a new server id (`~` and 8 characters). A record shares only the topology and the name, never a client. Write the topology only through `setTopology`.

### Per-Node Reads & Reply Contract
A collector reads its data from every collected node and reports a result for each node, so one slow or failed node does not hide the others. When adding or changing a collector read:

* **Shared types live in `valkey-common`.** `NodeResult` (`{ nodeId, success, message }`) and `NodeError` (`{ nodeId, error }`) are in `common/src/node-results.ts`. Do not redefine these shapes.
* **Collector side.** `GET /cluster/:route` (`CLUSTER_ROUTES` in `apps/metrics/src/handlers/node-data.js`) runs one node handler on every target at the same time (`forEachNode`) and answers `{ nodeResults }`, with one `NodeResult` for each collected node.
* **Server side.** `readAllNodes` in `apps/server/src/user-collectors.ts` calls that route, or `GET /nodes/:nodeId/:route` for a standalone collector, and maps each collector `nodeId` back to the record `nodeId` that the frontend uses. A data action turns a failed node into a `NodeError` in its reply (`nodeErrors`), next to the data of the other nodes.
* **Access first.** A data action calls `featureGate` before it reads collector data, and sends the denial in its error reply when the feature is not `allowed`.
* **Settings are read-only.** The UI reads the collector settings with `config/collectorSettingsRequested`. Operators change them in the `settings` block of the collector file.

### State Management & Components
* **RTK as Source of Truth:** RTK slices and selectors are the source of truth for app/domain state.
* **Intent Actions:** Components should dispatch intent actions and consume selectors. Avoid anonymous `useSelector((state) => ...)` in components.
* **Selectors:** Put single-slice selectors near the slice. Put selectors that join multiple state areas in a domain selector file; create a shared/global selector file only when the cross-slice selector does not belong to one domain.
* **Compute Pattern:** Derived Redux fields are valid when intentional. Use the compute pattern when prepared view data improves render simplicity, consistency, or performance.
* **Presentational Components:** Components should focus on rendering prepared state and dispatching actions. Avoid embedding business logic or transport details directly within React components.
* **Local UI State:** React component state should be reserved for local UI concerns such as controlled inputs, toggle states, and transient interaction state.

### Side Effects & Async Flows
We use **RxJS-based middleware (Epics)** to handle side effects and asynchronous logic.
* **Middleware First:** Use middleware/epics for websocket sends, API calls, action chaining, retries, timers, polling, debouncing, and async coordination.
* **Observable Pipelines:** Side effects are modeled as streams of actions. Epics should listen for specific actions and emit new actions using observable pipelines.
* **Pure Reducers:** Keep side effects out of both components and reducers to maintain predictability.
* **No Data Flow Effects:** Avoid `useEffect` for application data flow. Components should not use effects to fetch data, sync Redux state, chain actions, or coordinate websocket/API workflows.

### Hooks Organization
* **Global Hooks:** The `/hooks` folder is strictly for global or truly reusable hooks shared across multiple components.
* **Local Hooks:** If a function or hook is used by only one component, it should live in a file adjacent to that component's file, not in the global directory.
* **Hook Scope:** Hooks are appropriate for reusable component-local behavior, browser/DOM integration, and small UI interaction state. Do not use hooks as hidden service layers for API orchestration, Redux-derived state, websocket flows, retries, polling, or action chaining.
* **External Stores:** For external stores or subscription-based browser/runtime state, prefer `useSyncExternalStore` so React owns snapshot consistency.
* **Manual Memoization:** Do not add `useMemo` or `useCallback` by default. Prefer straightforward code, selectors, compute steps, stable component boundaries, and React Compiler.

### Types & Errors
* **`undefined` vs `null`:** Keep them distinct. `undefined` means a field or value is absent, not requested, not loaded, or not applicable to that shape. `null` means the source explicitly returned no value.
* **Avoid Nil Drift:** Do not use `R.isNil` where the `undefined`/`null` distinction matters. Avoid optional fields that can also be `null` unless both states are real.
* **Type Reuse:** Keep type definitions aligned with source semantics. Do not widen types to make call sites easier unless the wider state really exists.
* **Expected Errors:** Prefer return-style error objects for expected domain failures, validation failures, unsupported Valkey capabilities, and recoverable API outcomes.
* **Thrown Errors:** Throw for programmer errors, impossible states, startup/config failures, or framework-required exception flows.
* **Secrets:** Never log passwords, IAM tokens, credentials, connection strings with secrets, or raw secure-storage payloads. Redact sensitive connection details in logs and errors.

### Agent Skills
Detailed guidance for AI coding agents lives in `.agents/skills/` and should be loaded only when relevant:
* `ramda`: transformation-heavy TypeScript or JavaScript.
* `rx-js`: Redux slices, selectors, epics, websocket flows, and frontend data orchestration.
* `valkey`: Valkey connection, command, dashboard, metrics, key-browser, monitoring, and cluster behavior.
* `react`: React components, hooks, JSX structure, and frontend render data flow.
* `styling`: Tailwind classes, CSS tokens, themes, layout, and visual UI states.

### Consistency
Before contributing, please take the time to familiarize yourself with the existing codebase and conventions. We value consistency in patterns and naming above all else.

---

## Reporting Bugs & Feature Requests

We use GitHub Issues to track bugs and suggest new features.

* **Bugs:** Before opening an issue, please check if it has already been reported. When filing a bug, include your OS and steps to reproduce.
* **Feature Requests:** Open an issue describing the functionality you’d like to see and how it benefits Valkey Admin users.

---

## Development Environment Setup

### Desktop App Setup

For the full-featured desktop application:

1. **Install dependencies:** `npm install`
2. **Start Valkey cluster:** `./tools/valkey-cluster/scripts/build_run_cluster.sh`
3. **Build desktop app:**
   - macOS: `npm run package:mac:nosign`
   - Linux: `npm run package:linux:nosign`
4. **Launch app:** Find the built app in `release/` folder and launch it
5. **Connect:** Manually add a connection to `[YOUR_LOCAL_IP]:7001`
   - Run `ipconfig getifddr en0` to find your local IP 

### Web Development Setup

1. **Install dependencies:** `npm install`
2. **Start Valkey cluster:** `./tools/valkey-cluster/scripts/build_run_cluster.sh`
3. **Start dev servers:** `npm run dev` or use `./quickstart-web.sh`
4. **Connect:** Open http://localhost:5173 and manually add connection to `localhost:7001`

`npm run dev` also starts the MCP server on `http://localhost:8081/mcp`. See `apps/mcp/README.md`.

### All local Valkey deployments

`./tools/build_run_all.sh` starts two clusters and one standalone instance, each with RedisJSON and seed data:

- Cluster with LFU eviction and cluster slot stats enabled: `localhost:7001`–`7006`
- Cluster with Valkey defaults: `localhost:7101`–`7106`
- Standalone: `localhost:6379`

Stop and remove them all with `./tools/build_run_all.sh down`. See [`tools/README.md`](./tools/README.md) for details.

### Tests

| Suite | Command | Needs | In CI |
|---|---|---|---|
| Unit tests | `npm test --workspace=<workspace>` | Nothing | `test.yml` |
| Integration tests | `npm run test:integration` | The compose stack: `docker compose -f docker/docker-compose.test.yml up -d --build --wait` | `integration.yml` |
| Collector e2e tests | `npm run test:e2e --workspace=apps/metrics` | The local test bed: `tools/collector-e2e/start.sh`. Stop it with `tools/collector-e2e/stop.sh`. | `collector-e2e.yml` |
| Server e2e tests | `npm run test:e2e --workspace=apps/server` | The local test bed, and the collector build from `npm run build --workspace=apps/metrics` | `collector-e2e.yml` |
| Failover integration test | `npm run test:integration:failover --workspace=apps/server` | The compose stack | No |
| Kubernetes example | `sh examples/k8s/e2e.sh` | `kind`, `kubectl`, and `docker` or `podman` (`KIND_EXPERIMENTAL_PROVIDER=podman`) | No |
| Docs check | `sh scripts/check-collector-docs.sh` | Nothing | `docs-site.yml` |
| Published port check | `sh scripts/test-check-published-ports.sh && sh scripts/check-published-ports.sh` | Nothing | `docs-site.yml` |

The collector and server e2e tests skip when the test bed does not run. Set `COLLECTOR_E2E_REQUIRED=1` to make them fail in place of a skip. The test bed starts `valkey-server` processes with no container, so it needs `valkey-server` and `valkey-cli` 9.0 or later on `PATH`. See [`tools/collector-e2e/README.md`](./tools/collector-e2e/README.md).

### Windows/WSL Users

Fix line endings before running scripts:
```bash
sed -i 's/\r$//' tools/valkey-cluster/scripts/build_run_cluster.sh
sed -i 's/\r$//' tools/valkey-cluster/scripts/cluster_init.sh
sed -i 's/\r$//' tools/valkey-standalone/build_run_standalone.sh tools/build_run_all.sh
chmod +x tools/valkey-cluster/scripts/*.sh tools/valkey-standalone/*.sh tools/build_run_all.sh
```

### Shutting Down

```bash
cd tools/valkey-cluster
docker compose down -v
```

If you started every deployment with `./tools/build_run_all.sh`, stop them with `./tools/build_run_all.sh down` instead.

### Local Valkey seed data

Both `tools/valkey-cluster` and `tools/valkey-standalone` expose **16 logical databases** by default, and the bundled `populate.mjs` scripts iterate every configured database and seed each one with the typed sample dataset (string, list, set, hash, sorted set, geo, bitmap, stream) plus a 100,000-key bulk string load. 

Keys and string values carry a `db<d>` tag (for example `string:db3:1` with value `value_db3_1`, and `bulk:db3:42` with value `value_db3_42`) so each database is visibly distinguishable in the UI. 

To shrink startup cost, set `POPULATE_DB_COUNT` (positive integer, default `16`) to limit how many databases are seeded, and `POPULATE_BULK_KEYS` (non-negative integer, default `100000`; `0` skips the bulk load) to shrink the per-database load. 

See [`tools/README.md`](./tools/README.md) for the full reference.

## IDE Setup

### VSCode

The repository includes settings for the ESLint extension. Please install it.

**Note:** If you have a formatter i.e. Prettier, it could interfere with the ESLint extension. Please disable it from the workspace.

This requires ESLint v9.0.0 and above.

## Create Linux Packages

### Unsigned Build

In the root directory, build unsigned AppImage and deb packages:
- **x64:** `npm run package:linux:nosign`
- **arm64:** `npm run package:linux:arm64:nosign`

### Signed Build

Requires GPG. See [linux_build/README.md](./linux_build/README.md) for key setup.

- **x64:** `npm run package:linux`
- **arm64:** `npm run package:linux:arm64`

---

## Create DMG

You are able to build notarized or non-notarized Applications.

### Unnotarized Application

#### Overview
    - Much faster build process.
    - While you won't encounter any issues running this on the system that built it, distributing the DMG will lead to a `"Valkey Admin" is damaged and can't be opened` error when running the application. To bypass this, run `xattr -c <path/to/app>` in terminal to disable the quarantine flag.

#### Process
In the root directory, create a DMG by running `npm run package:mac:nosign`.

### Notarized Application

#### Overview
    - Much slower build process (could be hours the first time, and up to 10 minutes consequently).
    - Has additional requirements listed in `mac_build`.

#### Process
In the root directory, create a DMG by running `npm run package:mac`.

Note: you will see
```
• skipped macOS notarization  reason=`notarize` options were set explicitly `false`
```
This is as we are not using electron builder's notarization tool, rather electron-notarize.

---

## Coding Standards

### Linting & Formatting
We use **ESLint v9.0.0+** to maintain code quality.
* **No Prettier:** Please **disable Prettier** in your IDE workspace for this project. It interferes with our ESLint configuration.
* **Automatic Linting:** We recommend the ESLint extension for VSCode. The repository includes settings to help you follow our style guide automatically.

---

## Pull Request Process

1. **Create a Branch:** Create a descriptively named feature branch from `main`.
2. **Commit Changes:** Write clear, concise commit messages.
3. **Sync with Upstream:** Ensure your branch is up to date with the main `valkey-admin` repository.
4. **Submit PR:** Open a Pull Request against the `main` branch.
5. **Approval:** All Pull Requests require at least one approval from a project contributor before they can be merged.

### CI Notes

PR CI is optimized for functional feedback first: linting, tests, and integration checks should catch code regressions quickly.

Docker image builds and desktop packaging builds are treated as distribution work rather than required PR signals, so those workflows run on pushes to `main` and release tags, not on every PR branch update.

Before requesting review on any PR, trigger the Docker, Linux, and macOS distribution workflows manually on your branch via `workflow_dispatch` and include the successful workflow runs in the PR.

---

## License

By contributing to Valkey Admin, you agree that your contributions will be licensed under the **Apache License 2.0**.
