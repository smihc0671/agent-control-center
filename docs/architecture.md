# Architecture

ACC is a Windows-first modular monolith. `apps/server` composes authentication, typed HTTP operations, SSE, application services, SQLite repositories and process supervision. `apps/web` renders the authenticated control interface. Shared contracts are validated at runtime, not trusted because they have TypeScript types.

## Boundaries

| Component             | Responsibility                                                        |
| --------------------- | --------------------------------------------------------------------- |
| contracts             | Public DTOs, schemas, errors and validation                           |
| core                  | Domain rules, state models, policy, admission and ports               |
| adapter-opencode      | Version-gated native sessions, prompts, permissions and event mapping |
| integration-omniroute | Read-only bounded telemetry summaries                                 |
| platform-windows      | Native Job/process/path/metrics primitives                            |
| server                | Composition, persistence, authorization and orchestration             |
| web                   | User interaction and authenticated server-state presentation          |

The boundary checker validates internal workspace import/dependency directions. Packages remain in-process modules, not distributed services.

## Session flow

1. An authenticated request passes host/origin/CSRF, contract and project-access checks.
2. The server revalidates the registered workspace and execution/resource gates.
3. A configured OpenCode executable is created suspended and assigned to a retained Windows Job before resume.
4. The adapter creates the native session over authenticated loopback HTTP and maps structured events.
5. Browser-visible sequenced events are durably recorded before fan-out; browser reconnect uses a cursor or a bounded snapshot/resync.
6. Normal stop attempts native abort, then bounded owned-Job escalation if needed. Restart reconciliation does not adopt persisted PIDs.

## State and effects

SQLite stores control metadata, prompts, approvals, durable events, audit records, work leases and operation delivery state. External effects are not part of the same atomic transaction: intent and observed outcome are persisted, and ambiguous outcomes remain blocked until reconciled.

The emergency latch, active-work lease and deployment/admission holds are distinct concepts. Normal completion or closing a browser does not unlock an emergency stop.

## Provider integration

OpenCode is the agent runtime. OmniRoute is an externally managed model gateway. ACC's optional integration consumes validated health/usage/call-log summaries, not its private database. Most-recent host-request attribution and daily host aggregates must not be presented as guaranteed per-session metrics.

## Deployment status

The manual private-ingress composition is implemented. Actual Windows deployment, task/S4U/boot behavior and final phone acceptance remain gated. The public architecture omits private deployment descriptors, machine identities and operational evidence. It does not authorize their replacement or any recovery action.
