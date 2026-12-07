# Security design

## Threat model

A controller can cause an agent to modify code and run tools under a Windows identity. Network requests, repository content, agent output and integration responses are untrusted. A private network does not replace application authentication or authorization.

## Controls implemented in source

- Argon2id credentials, hashed opaque session tokens, expiry/revocation and secure cookies.
- Owner/collaborator roles, assigned-project filtering and action-time authorization rechecks.
- Host/origin checks, CSRF on mutations, bounded request bodies and runtime schemas.
- Central deny-overrides policy and native structured permission translation only.
- Approve-once/deny, binding/version/expiry checks and replay-safe journaled delivery.
- Fixed backend operations and bounded argument-array process/Git calls; no general remote shell or arbitrary upstream proxy.
- Canonical Windows workspace validation, reparse/alias restrictions and native process ownership.
- Durable emergency execution gate separate from concurrency/admission state.
- Bounded event/log retention and schema-oriented redaction; credentials do not belong in browser payloads or normal logs.
- API requests and mutations are excluded from service-worker offline caching/replay.

## Limits

The separate `tools/demo` server serves only a built UI and synthetic read-only
contracts on loopback. It imports no control backend and refuses every mutation.
Its simulated signed-in state is a fixture, not a production authentication mode.
The production composition never imports or enables this server.

The manual agent runs with its account's operating-system permissions. Application path policy is not a kernel sandbox. Unattended isolation and activation remain blocked pending their own capability gates. Public source availability does not make public exposure of the control server supported.

Tests demonstrate defined scenarios, not immunity from every race or compromise. Deployment identities, incident details, sealed evidence and runtime configuration are deliberately outside public documentation. No private operational finding is resolved by publication preparation.
