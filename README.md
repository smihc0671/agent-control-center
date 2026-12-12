# Agent Control Center

[![CI](https://github.com/smihc0671/agent-control-center/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/smihc0671/agent-control-center/actions/workflows/ci.yml)

**A Windows-first control plane for AI coding agents, with a mobile-friendly React interface and explicit human control.**

Agent Control Center brings project registration, managed OpenCode sessions, structured activity, permission decisions and host monitoring into one authenticated application. It is designed for checking and controlling coding work from a phone without exposing a remote terminal.

The engineering focus is reliable control across difficult boundaries: browser requests, agent APIs, SQLite transactions and Windows process lifetimes.

> **Status:** The manual application is implemented and repository-tested. Final Windows deployment, real iPhone end-to-end acceptance and deployed idle-performance acceptance remain pending. Unattended activation remains blocked. This repository is an engineering portfolio, not a claim of a production-ready public service.

## Explore

- [Capabilities](#implemented-capabilities)
- [Architecture](#architecture)
- [Development](#local-development)
- [Testing](#testing-and-evidence)
- [Security](#security-architecture)
- [Trade-offs](#engineering-decisions)
- [Status and roadmap](#status-and-roadmap)

## The problem

An agent can continue working while its operator is away, but terminal output alone is a poor remote control interface. A useful controller needs to identify the project and owned runtime, show trustworthy activity, handle native permission requests, survive browser reconnects and stop the correct processes when something goes wrong.

ACC separates the control plane from the agent runtime and provider gateway. The browser requests defined operations; backend services enforce authorization, policy, workspace identity and lifecycle invariants.

## Implemented capabilities

- **Projects and managed sessions:** register existing local projects, create a validated empty direct-child project under the server-controlled fixed root, start an owned OpenCode session, submit prompts and inspect session history.
- **Structured activity:** normalized agent events and assistant output, durable SSE cursors, reconnect snapshots and bounded catch-up.
- **Human approval:** native structured permission requests, approve-once or deny, expiry/version checks, central policy and journaled native delivery.
- **Emergency control:** a persistent execution latch, separate heavy-work leases and bounded termination of retained owned Windows Jobs. Closing the browser does not stop work.
- **Small-team authorization:** one owner and up to two named collaborators, with project assignments and filtered reads/streams.
- **Operational visibility:** host/process resource summaries, resource-based admission, read-only Git summaries, storage status and best-effort OmniRoute telemetry.
- **Responsive web application:** session, project, activity, safety and user-management views; a PWA manifest and custom static-asset service worker. Offline control actions are not queued.

Capabilities are intentionally explicit. OpenCode is the implemented agent adapter. Native pause/resume and policy-preserving attachment to arbitrary existing CLI sessions are unsupported. The manual adapter is pinned to OpenCode **1.18.35**; a separate gated unattended composition retains **1.18.31**.

## Architecture

One Node.js modular monolith owns authentication, authorization, persistence, policy and supervision. Agent-specific behavior stays in its adapter; provider telemetry stays in its integration package.

```mermaid
flowchart TB
    Browser["Desktop / mobile React PWA"]
    Ingress["Private HTTPS ingress — Tailscale Serve"]
    API["Fastify API + authenticated SSE"]
    Services["Project/session services · policy · approvals · safety"]
    DB[("SQLite WAL · durable events · operation journal · audit")]
    Adapter["OpenCode adapter"]
    Jobs["Windows Job/process ownership — Koffi / Win32"]
    Agent["Owned OpenCode sidecar — authenticated loopback HTTP/SSE"]
    Work["Registered local workspace"]
    Telemetry["OmniRoute telemetry integration"]
    Gateway["Externally managed OmniRoute gateway"]
    Providers["Configured model providers"]
    Browser -->|"HTTPS · app session · CSRF on mutations"| Ingress
    Ingress -->|"Loopback"| API
    API --> Services
    Services --> DB
    Services --> Adapter
    Services --> Jobs
    Jobs -->|"Create suspended · assign before resume · retain handles"| Agent
    Adapter <-->|"Structured API/events"| Agent
    Agent --> Work
    Services --> Telemetry
    Telemetry -->|"Bounded read-only summaries"| Gateway
    Agent -->|"Configured model traffic"| Gateway
    Gateway --> Providers
```

The diagram describes the intended private manual composition. It does not claim final deployment acceptance. OmniRoute is externally managed; ACC does not start or stop it. Provider traffic through the gateway is distinct from ACC's read-only telemetry requests.

See [architecture](docs/architecture.md) and [engineering highlights](docs/engineering.md).

## Technology stack

| Layer                 | Implementation                                                                        |
| --------------------- | ------------------------------------------------------------------------------------- |
| Runtime and language  | Node.js 24, TypeScript 5.9                                                            |
| Backend and contracts | Fastify 5, TypeBox runtime validation                                                 |
| Persistence           | Built-in `node:sqlite`, WAL, migrations and repository interfaces                     |
| Frontend              | React 19, Vite, CSS, custom service worker and web app manifest                       |
| Authentication        | Argon2id, opaque server-side sessions, secure cookies                                 |
| Windows integration   | Koffi 3.3.1, Win32 process/Job/path primitives, PowerShell/C# lifecycle tooling       |
| Agent transport       | Authenticated loopback OpenCode HTTP/SSE                                              |
| Testing and tooling   | Vitest, Testing Library, jsdom, ESLint, Prettier, TypeScript, GitHub Actions workflow |
| Workspace management  | npm workspaces and package-lock-based installs                                        |

The lockfile is authoritative for exact package versions. The project does not require Docker or Kubernetes.

## Monorepo structure

```text
apps/
  server/                 # Composition, API, persistence, sessions and safety
  web/                    # React application and PWA assets
packages/
  contracts/              # DTOs, schemas and runtime validation
  core/                   # Domain models, ports, policy and resource admission
  adapter-opencode/       # Version checks, HTTP/SSE and native event mapping
  integration-omniroute/  # Bounded telemetry client and summary mapping
  platform-windows/       # Job ownership, paths, metrics and platform primitives
tests/                    # API, domain, integration and Windows tests
tools/                    # Reviewed boundary and Windows lifecycle tooling
docs/                     # Public architecture, engineering and development guides
.github/workflows/        # Windows quality workflow
```

## Screenshots and demonstration

The actual React application, captured locally with **synthetic API/SSE fixtures**.
No backend control runtime, real agents, provider accounts or production database
were used. All displayed resource/model values are illustrative.

![Execution Console with a synthetic OpenCode session, native approval and runtime inspector](docs/images/sessions-desktop.png)

| Explicit permission review                                                          | Responsive browser viewport                                                                                                                             |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ![Approve-once confirmation for a synthetic read request](docs/images/approval.png) | <img src="docs/images/sessions-mobile.png" alt="Actual responsive console at a 390 by 844 browser viewport; not physical iPhone testing" width="290" /> |

See the [screenshot gallery](docs/screenshots.md) for safety, project assignment,
activity and session detail. Mobile captures are **browser-emulated**, not physical
iPhone acceptance.

### Synthetic evaluation

After installation and build, run `npm run demo` and open
`http://127.0.0.1:4317`. Navigate Console, Projects, Events, Safety and Users.
This separate read-only server serves the unchanged application build and
synthetic contracts. Every control mutation returns an explicit demo refusal.
It imports no control backend and starts no agent or provider. Stop it with
Ctrl+C. See [development](docs/development.md).

## Local development

### Prerequisites

- Windows 11 on a supported local NTFS volume for platform integration tests.
- Node.js **24**; the existing CI workflow pins **24.19.0**.
- npm compatible with the lockfile; the root manifest records **11.17.0**.
- Git and Windows PowerShell 5.1 for the corresponding platform checks.

From a fresh, reviewed source checkout:

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm run check:boundaries
npm run lint
npm run build
npm run typecheck
npm test
npm run demo:test
```

The locked Windows x64 Koffi prebuilt supports installation with scripts disabled on the documented target. Compatibility is version-specific; do not enable install scripts as an unreviewed workaround.

After building, a **static UI-shell preview** can run on a separate loopback port:

```powershell
npm exec --workspace @agent-control-center/web -- vite preview --host 127.0.0.1 --port 4173 --strictPort
```

This preview does not provide a control backend, login session or functioning agent operations. It is not the full synthetic demonstration environment.

Production manual startup requires a pinned owned deployment and private configuration; `npm run start:manual` is not a turnkey development setup. Private deployment descriptors, credentials, databases and operational evidence do not belong in a public checkout. No runtime setup is needed to inspect the code, run suitable fixture tests or build the application.

## Testing and evidence

Tests cover runtime contracts, state transitions, authorization and CSRF, approval binding/replay/ambiguous delivery, event reconnect behavior, emergency-stop failure paths, persistence/retention, native process ownership and Windows path cases. React tests use Testing Library/jsdom; they are not substitutes for device/browser acceptance.

Fresh candidate validation on **2026-12-07**, Windows / Node **24.19.0**:
**760 tests passed, 7 opt-in skipped** (114 passing files, 4 skipped files).
Five additional Windows ACL/deployment/lifecycle test files were retained but
not executed under the local evaluation's no-ACL/no-live-lifecycle boundary.
Build, typecheck and package-boundary checks passed. Eleven isolated browser
smoke assertions passed, with no application requests outside loopback.
Five additional demo-server safety tests passed.
See [testing](docs/testing.md) for exact scope and remaining checks. These results
do not establish production or device acceptance.

```powershell
npm run format:check
npm run check:boundaries
npm run lint
npm run build
npm run typecheck
npm test
npm run demo:test
```

Native, live-integration and browser checks have different prerequisites. See [testing](docs/testing.md) for evidence scope and remaining gates. A configured GitHub Actions workflow is not evidence that a remote CI run has passed.

## Security architecture

- Private HTTPS ingress is independent from application authentication.
- Opaque login tokens are hashed server-side; cookies are Secure, HttpOnly and SameSite Strict.
- Mutations validate origin/host, CSRF, runtime contracts and authorization.
- Approval decisions recheck the native pending request, bindings, expiry, version and central policy; unknown delivery outcomes block blind replay.
- Windows process ownership uses retained handles and non-breakaway kill-on-close Jobs, rather than trusting persisted PIDs.
- Workspace checks use canonical paths and identity/reparse checks. Application-level containment is **not a kernel sandbox**.
- Prompts/events are untrusted; log fields and payload sizes are bounded and redacted. API responses do not expose generic shell, filesystem or upstream proxy access.
- The emergency latch is independent of concurrency leases and remains conservative when durable state or process exit is uncertain.

See [security design](docs/security-design.md) and [security reporting](SECURITY.md). Public portfolio visibility does not imply public network deployment.

## Engineering decisions

1. **Modular monolith:** reduces single-workstation operational overhead while package boundaries keep integrations replaceable.
2. **Capability-driven adapter:** unsupported native semantics remain explicit instead of being approximated by terminal scraping.
3. **SSE with durable cursors:** fits server-to-browser activity and reconnect recovery without a bidirectional terminal channel.
4. **Journaled external effects:** SQLite cannot atomically commit a Windows spawn or native permission reply; intent, outcome and reconciliation are modeled separately.
5. **Retained process ownership:** reliable shutdown matters more than preserving an agent through a controller crash. Kill-on-close is an intentional lifecycle trade-off.
6. **Conservative admission:** one heavy-work lease and resource gates limit workstation pressure; telemetry failure is represented honestly.

## Status and roadmap

Implemented manual controls and repository tests are the current foundation. Remaining work includes:

- Final Windows deployment/recovery and lifecycle acceptance under their separate authorization gates.
- Real iPhone end-to-end project/session/approval/emergency flows and the deployed idle budget.
- Richer synthetic scenarios and automated cross-browser walkthroughs.
- Further agent adapters only after dedicated capability/compatibility tests.
- Unattended activation only after unresolved isolation, process-control and native capability gates pass.

No production deployment, native pause/resume, autonomous local-model fallback, multi-agent scheduling or exact per-session billing is claimed. See the [public roadmap](docs/roadmap.md).

## Author and licensing

Author and maintainer: **Semih Can Kasar** ([smihc0671](https://github.com/smihc0671)).

This project currently declares **UNLICENSED**; no open-source license has been
granted. Dependency licenses are separate; see [third-party notices](THIRD_PARTY_NOTICES.md).
This is a reviewed public-source snapshot, not a reproduction of the original
private development Git history. Public history begins with its publication commit.
