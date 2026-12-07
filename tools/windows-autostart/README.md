# Windows lifecycle implementation

These sources implement pinned deployment validation, retained Windows Job/process
ownership and an authenticated local lifecycle channel. They are included for
code review and isolated regression testing, not as a turnkey public installation.

Production composition requires a separately reviewed, owner-private deployment
descriptor binding artifact identity, executables, account, ingress and data roots.
Missing bindings fail closed. Mutable source checkouts are not production artifacts.

`Start-AccManual.ps1 -IsolatedTest` is used by disposable regression fixtures. It
does not authorize deployment, scheduled-task registration, migration, maintenance,
recovery or emergency unlock. Browser demonstration uses the separate synthetic
[demo server](../../docs/development.md), with no lifecycle tooling invocation.

See [security design](../../docs/security-design.md) and
[testing](../../docs/testing.md). Final Windows deployment, real-device acceptance
and unattended activation remain pending. Private runbooks and operational records
are intentionally outside this source snapshot.
