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
npm audit
```

Build precedes typecheck/tests because workspace package exports reference built
declarations. The candidate adds the missing server→adapter project reference so
a clean first build works without pre-existing artifacts. Core→contracts,
adapter→contracts/core and platform→core project references also let typed lint
resolve workspace sources before the first build; generated declarations must
not be a hidden prerequisite for the earlier lint gate.
Vitest's global setup creates the ignored `.tmp/` parent before any fixture opens
its disposable SQLite database or temporary directory. A fresh checkout must not
depend on a leftover local test directory.

Native fixtures create disposable files and owned processes. Review prerequisites
before running the full suite; do not enable live integration flags indiscriminately.
No real model/provider is necessary for the mocked API/UI tests. The Windows CI
workflow uses read-only repository permissions, pinned checkout/setup actions,
scripts-disabled locked installation and no deployment or artifact upload.
The full suite remains enabled on GitHub's disposable hosted Windows runner;
the five-file local exclusion above is not applied to CI. Local authorization
does not cover those lifecycle, ACL and task-operation tests.

### Reproducible checkout formatting

The first GitHub Actions run stopped at formatting: its Windows checkout converted
LF text blobs to CRLF, while Prettier required LF. A fresh Windows checkout with
`core.autocrlf=true`, Node 24.19.0, npm 11.17.0 and locked Prettier 3.9.8 reproduced
all 350 failures. Checking that same checkout with only `--end-of-line crlf`
overridden passed, isolating the cause to line endings rather than source layout
or dependency drift.

Repository attributes now enforce LF text checkouts independently of a user's
Git default; binary screenshots are exempt. Existing source blobs were already
LF, so this repair requires no application-code reformat. The workflow reports
Git's effective checkout policy, file line endings and Node/npm versions before
running the unchanged quality gates. Both pinned setup actions use the Node 24
action runtime, separately from the application's pinned Node version.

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

### CI repair validation — 2026-12-12

A new disposable Windows checkout with `core.autocrlf=true`, Node **24.19.0** and
npm **11.17.0** passed the quality commands above in order, using the exact scoped
local test command documented earlier. Results: locked installation, formatting,
all seven workspace boundaries, strict lint, build and typecheck passed;
**760 tests passed / 7 opt-in skipped**, followed by **5 demo tests passed** and
**0 dependency vulnerabilities**. No existing test assertion was changed.
The five native-operation test files remain unexecuted locally and enabled in
the full hosted-runner CI gate. Screenshots remain byte-identical to the initial
portfolio release; application sources were also unchanged at that checkpoint.
The hosted follow-up below constrains the native identity helper's module path.
No browser/device acceptance was repeated for this CI repair.

The first corrective hosted run passed formatting through typecheck, then exposed
runner-only test prerequisites. CI now starts commands in Windows PowerShell 5.1
so child native fixtures do not inherit PowerShell 7's incompatible module search
path. Fixtures select an existing disk path, canonicalize their temporary
credential path and explicitly supply the launcher's documented Node installation
and disposable data path. These changes retain the original assertions and the
production alias, deployment, ACL and lifecycle checks.

Native hosted tests additionally require an owner-controlled NTFS namespace. The
workflow creates a new private workspace directly below the system drive and
clones the exact CI commit there; it does not repair the image's existing
checkout/profile ancestors. The isolated launcher and provisioning-plan fixtures
set ownership/ACLs only on their own newly created disposable paths. All original
ACL assertions remain enabled. This hosted setup is not run during the locally
restricted test command and is not deployed-environment acceptance.
The hosted setup also aligns the conventional native-launcher Node executable
with the checksum-identical setup-node 24.19.0 executable, so that composition
fixture does not silently use the image's preinstalled Node 22. No Node binary is
committed, no service is operated, and existing runner-directory ACLs are retained.

The native path-identity helper uses only Windows PowerShell's built-in module
directory, alongside its already trusted executable path. This avoids inherited
PowerShell 7/third-party module discovery in a cold isolated profile and prevents
module shadowing. The 10-second helper deadline and all path/alias checks remain
unchanged. Case-insensitive environment-key variants are removed before the trusted
module path is set, so an inherited spelling cannot override it on Windows.
A native regression test supplies a shadow `Add-Type` module and checks
that identity validation still uses the built-in command. Test workers are capped
at two, matching the scoped local command, without excluding any hosted tests.
After that follow-up, a new `core.autocrlf=true` checkout passed the full documented
local sequence again: **761 passed / 7 opt-in skipped**, **5 demo tests passed**,
and **0 audit vulnerabilities**, with the same five local native-file exclusions.

Cold hosted profiles also exposed runtime C# compiler latency in the identity
helper. It now defines the same four read-only Win32 P/Invokes in memory, without
starting a compiler or writing a temporary assembly. Access/share flags, final
reparse-point handling, unsigned identity fields, handle cleanup and the
10-second subprocess deadline are retained. The old and new helpers returned
byte-identical identity records for a directory, file, volume root and temporary
directory, plus a final junction retaining its reparse attribute. Both helpers
also refuse a missing path. A regression test blocks `Add-Type` and still requires native identity
to succeed; all path-containment negative tests remain enabled.
Fresh local validation after this change passed every documented gate again:
**762 passed / 7 opt-in skipped**, **5 demo tests passed**, **0 vulnerabilities**;
the five locally unauthorized native-operation files were still excluded.

Final deployed Windows lifecycle/task/profile behavior, real iPhone end-to-end
controls, the ten-minute deployed idle budget and unattended activation remain
open. Repository tests and demo screenshots do not close those gates.
