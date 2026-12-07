# Testing and evidence

## Layers

| Layer                   | Scope                                                                          |
| ----------------------- | ------------------------------------------------------------------------------ |
| Unit/domain             | Contracts, policy, state transitions, resource admission, redaction            |
| API                     | Fastify injection; authentication, CSRF, authorization, binding and failures   |
| Persistence/integration | SQLite migrations, leases, event cursors, retention and operation outcomes     |
| Adapter                 | Mocked transports, malformed upstream responses and version-gated capabilities |
| UI                      | Testing Library/jsdom; prompts, approvals, emergency controls and reconnect    |
| Native Windows          | Owned Jobs/processes, path identity and synthetic platform fixtures            |
| Demo                    | Separate static/fixture server and browser walkthrough of the actual built UI  |
| Opt-in live/device      | Separate prerequisites and authorization; not implied by mocked tests          |

## Fresh candidate results — 2026-12-07

Windows, Node **24.19.0**, npm **11.17.0**, locked dependencies installed with
scripts disabled. This is a fresh local candidate run, not a historical result.

- Build, typecheck and seven-workspace package boundaries passed.
- **760 passed, 7 opt-in skipped**, 114 passing test files / 4 skipped files.
- Five separate demo-server safety tests passed.
- Eleven isolated Chromium smoke assertions passed: actual React/SSE rendering,
  approval confirmation, demo mutation refusal, project/user/event navigation,
  locked/re-authentication UI, mobile overflow, Host refusal, static-file scope,
  no runtime exceptions and no outgoing application requests beyond loopback.
- Desktop and 390×844 browser-viewport screenshots are fixture demonstrations,
  not production or physical iPhone acceptance evidence.

### Exact scoped test command

```powershell
npm test -- --maxWorkers=2 --exclude tests/windows-deployment.test.ts --exclude tests/windows-private-directory.test.ts --exclude tests/windows-isolation-provisioning.test.ts --exclude tests/windows-lifecycle.test.ts --exclude tests/windows-autostart.test.ts
```

Those five files remain included and unchanged. They were **not executed** during
candidate preparation because the evaluation authorization prohibited ACL changes
and live lifecycle/task operations. The default suite retains them for separately
authorized disposable-runner evaluation. The seven opt-in skips are additional,
not a count of the excluded tests. No assertion was removed to obtain a pass.

## Fresh-checkout quality commands

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm run format:check
npm run check:boundaries
npm run lint
npm run build
npm run typecheck
npm test
npm run demo:test
```

Build precedes typecheck/tests because workspace package exports reference built
declarations. The candidate adds the missing server→adapter project reference so
a clean first build works without pre-existing artifacts.

Native fixtures create disposable files and owned processes. Review prerequisites
before running the full suite; do not enable live integration flags indiscriminately.
No real model/provider is necessary for the mocked API/UI tests. The Windows CI
workflow uses read-only repository permissions, pinned checkout/setup actions,
scripts-disabled locked installation and no deployment or artifact upload.
Remote CI has not been run.

## Release preparation checks — 2026-12-07

Gitleaks **8.30.1**, acquired from its official GitHub release, passed the official
published archive checksum and GitHub asset SHA-256 checks before execution.
Local candidate-tree scanning used fully redacted reports and all 222 upstream
detection rules. Coverage was broadened to include image and JavaScript lockfile
paths excluded by upstream defaults; hidden/ignored-file detection was verified
with separate synthetic controls. Generated candidate output was included;
installed dependencies and native executable formats remain upstream-default
exclusions and are outside the distributable source snapshot. PNG metadata and
SVG content also retain their separate asset review.

All **24 findings** were reviewed individually: 23 synthetic test idempotency
identifiers and one plain-English security-documentation false positive. No live
secret or unresolved finding was identified. No fixture, detection rule or
allowlist was weakened to clear these findings. A complete Git-history/all-refs
scan remains required after the initial commit exists.

The fresh official-registry npm audit initially found three development-only
dependency findings: critical `cross-spawn`, high `ws` and low `minimatch`.
Compatible transitive-only lockfile updates resolved them: `cross-spawn` 7.1.2,
`ws` 8.23.1 and `minimatch` 11.0.11. No direct or production dependency changed.
Fresh full-tree and production-only dependency audits then reported **0
vulnerabilities**. This is a point-in-time advisory result, not a general security
guarantee.

After those updates, lint, package boundaries, build, typecheck and all **82 UI
tests in 11 files** passed. The earlier 760-test result remains the broader
candidate evidence; that entire suite was not repeated for these tooling/UI-test
transitive changes. The additional demo-test attempt failed closed at startup
because its fixed loopback port 4317 was already occupied. That listener was not
modified or stopped. The earlier five passing demo-server safety tests remain
the evidence for the unchanged demo; a new successful rerun is not claimed.

## Remaining checks and acceptance

Final deployed Windows lifecycle/task/profile behavior, real iPhone end-to-end
controls, the ten-minute deployed idle budget and unattended activation remain
open. Repository tests and demo screenshots do not close those gates.
