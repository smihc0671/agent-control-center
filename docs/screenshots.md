# Interface walkthrough

All captures show the actual built React application using the separate
`tools/demo` read-only fixture server, captured on 2026-12-07 in isolated headless
Chromium. No production runtime, agent execution, account, database, host telemetry
or model inference was used. Every metric, message, model and project identity is
synthetic. PNG ancillary metadata was stripped and every image visually reviewed.

## Execution Console

![Actual desktop console with synthetic session and runtime inspector](images/sessions-desktop.png)

## Session activity and prompt composer

![Real session detail and prompt composer with synthetic activity](images/session-detail.png)

The demo refuses prompt submission and all other control mutations. Native prompt
acceptance, unknown delivery and retries are covered separately by source tests.

## Native approval confirmation

![Actual approve-once confirmation for a synthetic read request](images/approval.png)

This is a UI fixture, not a native authorization receipt. The real backend
rechecks policy, binding, expiry and pending state; the demo performs no native reply.

## Projects

![Project registration and name-only creation with a synthetic workspace](images/projects.png)

`F:\Projects` is the selected source's fixed project-creation root, not an
observed private workspace. No directory is created by the demo.

## Collaborator access

![Owner and synthetic reviewer with an assigned demo project](images/project-access.png)

## Monitoring and read-only Git

![Actual runtime inspector with synthetic host telemetry and repository summary](images/monitoring.png)

All metrics are illustrative host aggregates, not measured production values or
session-attributed billing.

## Structured events

![Activity view showing synthetic structured events over local SSE](images/activity.png)

## Safety and storage

![Locked execution gate, recent-auth requirement and owned-runtime controls](images/safety.png)

The locked scenario uses a synthetic cookie; it changes no persistent safety state.

## Responsive mobile viewport

<img src="images/sessions-mobile.png" alt="Real responsive UI at a 390 by 844 browser-emulated viewport" width="390" />

This is browser viewport emulation, **not a physical iPhone capture or acceptance test**.
