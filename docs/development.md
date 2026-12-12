# Development and synthetic evaluation

Use a clean checkout with Node 24 and locked dependencies installed using `npm ci --ignore-scripts --no-audit --no-fund`. Windows integration requires the documented Windows/NTFS target; cross-platform support is not asserted.

## Safe evaluation path

1. Inspect package boundaries and shared contracts.
2. Run suitable mocked UI/API tests in a disposable checkout.
3. Run `npm run build` before typecheck/tests to produce workspace declarations.
4. Run `npm run demo` and open `http://127.0.0.1:4317`. Navigate the actual
   application with synthetic read-only API/SSE fixtures. Stop with Ctrl+C.

The demo binds only `127.0.0.1`, rejects an unexpected Host/Origin, inventories
only built static assets and returns 409 for every mutation. It has no backend
imports, database, filesystem mutation API, credentials, agent process or outgoing
network client. A conflicting port causes startup failure. `npm run demo:test`
checks its safe-failure behavior.

To inspect the locked/re-authentication UI, set the non-sensitive cookie
`demo_scenario=locked` for this loopback origin in browser developer tools, then
reload and select Safety. Clear the cookie to return to the default scenario.
This changes only fixture responses, not the production authentication boundary.

Useful starting points are `apps/web/test/app-fixture.ts`, approval/emergency/stream UI tests, `tests/http-security.test.ts`, `tests/http-authentication.test.ts`, `tests/approval-decision-service.test.ts` and the adapter capability map.

## Focused UI fixtures

```powershell
npm exec -- vitest run apps/web/test/app.test.tsx apps/web/test/app-approval.test.tsx apps/web/test/app-emergency.test.tsx apps/web/test/app-stream.test.tsx
```

These tests use mocks. The separate demo is for presentation; neither establishes
native lifecycle or deployment acceptance.

## Runtime distinction

The existing manual runtime is a controlled private deployment composition. It requires explicit configuration, owner credentials, an exact supported OpenCode executable and pinned lifecycle/deployment checks. Standalone mutable-checkout startup can refuse intentionally. Do not present an environment-variable shortcut or isolated-test flag as a replacement for these controls.

No public credential file, production data directory, operational descriptor,
existing case directory or real provider account is needed for source evaluation.
The included demo is synthetic by construction.

## Contribution workflow

The repository's `.gitattributes` keeps normal text files LF in both Git blobs and
working trees, including Windows checkouts with `core.autocrlf=true`. Prettier's
`endOfLine: 'lf'` enforces the same policy. PNG screenshots are explicitly binary.
The reviewed PowerShell and C# sources also use LF; no tracked file requires CRLF
or encoding conversion. No global Git configuration change is needed.

Keep agent-specific behavior in its adapter and third-party-specific behavior in its integration package. New runtime behavior needs contract validation, authorization, explicit failure behavior and relevant negative tests. Follow the reviewed public snapshot's quality gates. Private operational work is synchronized through reviewed allowlist exports, not branch merges from private history.
