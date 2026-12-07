# Third-party software

Agent Control Center currently declares `UNLICENSED`. No open-source license has
been granted for ACC-owned source. Third-party software retains its own licenses;
this document does not relicense it.

This source snapshot references dependencies through `package.json` and
`package-lock.json`; it does not distribute `node_modules`, native executables,
bundled application output or external integration runtimes. Preserve installed
package LICENSE/NOTICE files. A future binary, container or bundled web release
requires a distribution-specific license and notice review.

## Dependency license inventory

The lockfile contains external packages labeled MIT (249 entries), BlueOak-1.0.0
(5), MIT-0 (2), Apache-2.0 (17), BSD-3-Clause (9), BSD-2-Clause (8), ISC (9),
MPL-2.0 (12), and CC0-1.0 (1). Counts include optional platform variants, not only
the packages installed on one workstation. Lockfile metadata is an inventory,
not a legal determination of source ownership or compliance.

- **React, Fastify, TypeScript, Vite, Vitest, Koffi and other MIT packages:** retain
  their copyright/license notices when redistributing covered material.
- **Apache-2.0 dependencies:** retain licenses, applicable NOTICE content and
  required change notices in a redistribution.
- **Lightning CSS and optional native variants (MPL-2.0):** preserve the license
  and file-level source/notice obligations for covered software if distributed.
  This does not automatically license independent ACC source under MPL.
- **BSD/ISC/BlueOak/MIT-0/CC0 dependencies:** honor the actual upstream terms;
  retain applicable notices rather than applying an ACC-only license to a bundle.

## Source-only distribution review

Semih Can Kasar confirmed the rights to publish his contributions, including the
two SVG application icons and nine synthetic-data screenshots. The reviewed
source snapshot contains no vendored dependency source, third-party fonts or
dependency binaries. Dependency references and lockfile integrity metadata do not
redistribute those packages. No additional third-party source attribution was
identified in the reviewed distributable files.

Applicable upstream licenses and notices remain intact in locally installed
packages, which are excluded from this source distribution. Apache-2.0 notice
and Lightning CSS MPL-2.0 source obligations must be reconciled for any future
distribution that actually includes that covered software. This source-only
review does not clear compiled or bundled releases.

OpenCode, OmniRoute and Tailscale are separately managed external integrations.
They are not included or relicensed by this snapshot.
