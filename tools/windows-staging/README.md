# Artifact implementation utilities

The inventory, verified-copy and publication utilities are retained because
application regression tests exercise their path/link/integrity behavior. They
are separate from the public-source synchronization workflow.

The artifact CLI is explicitly disabled in this public snapshot because its
approved baseline belongs to private development history. No private revision is
embedded here. Reusable inventory/verification functions remain available. A new
deployment artifact needs its own reviewed source pin, dependency inventory and
deployment acceptance. No fallback or weakened integrity check has been added.
This limitation does not affect application source compilation, tests or the
synthetic demo.

A historical host/VM staging plan is excluded because it embeds private operational
status and environment assumptions. It is not a runtime or test dependency.
Private deployment descriptors and operational evidence are not distributed.
