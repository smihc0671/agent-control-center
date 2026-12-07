# Engineering highlights

## Ownership instead of PID guessing

Native process handles and non-breakaway Windows Jobs establish ownership. Assignment occurs before child execution. Kill-on-close trades runtime survival after controller failure for predictable owned-tree cleanup. Persisted PIDs are diagnostics, not authority to kill or adopt a process.

## Approval as an external side effect

The approval service rechecks native pending state, project/session identity, expiry, version, authorization, emergency state and central policy. It records intent before a native reply. A timeout is not equivalent to rejection: unknown delivery blocks a second reply until reconciliation. Negative tests exercise replay, changed native resources, denied operations and loss of authorization.

## Reconnect without lifecycle coupling

Events carry a global durable sequence. Snapshots define a recovery baseline and bounded catch-up handles normal disconnects; retention gaps trigger resync. Streams follow authentication lifetime. A closed phone tab affects delivery, not process lifetime.

## Independent safety state

Heavy-work concurrency leases cannot clear the persistent emergency latch. Admission and emergency termination avoid depending on healthy telemetry or successful logging before acting on retained process ownership. Unknown durable/process state stays visible and conservative.

## Windows-aware containment

Canonical local paths, identity checks and reparse/alias rejection constrain backend operations. Tests include sibling-prefix and replacement cases. Those checks do not revoke the agent account's ambient Windows permissions; this is deliberately not marketed as a hard sandbox.

## Scope-aware observability

Unavailable/stale telemetry is represented explicitly. Costs are upstream estimates and observed providers are tied to their actual observation scope. Read-only Git uses fixed operations, not a general command endpoint.

## Public snapshot adaptations

The snapshot restores a missing server→OpenCode-adapter TypeScript project
reference so the first clean build can resolve package declarations. CI builds
before typechecking for the same reason. The separate synthetic demo imports no
backend control composition and rejects mutations; it does not weaken production
authentication to obtain screenshots.

The legacy artifact CLI is fail-closed because this snapshot contains no approved
deployment baseline or private history. Its inventory and integrity verification
functions remain testable. A historical staging plan is excluded; all application
packages and their functional test dependencies remain present.

## Honest maturity

Repository tests, isolated native fixtures, historical device-transport checks and deployed acceptance are different evidence classes. The public project should show those distinctions rather than collapsing them into a production-ready badge.
