# Experimental Windows worker isolation

`Provision-AccWorkerIsolation.ps1` and `AccProcessAccessProbe.cs` retain the
reviewable implementation of dedicated-worker identity, NTFS checks, DPAPI-bound
credentials, source identities and journaled rollback. Unattended activation is
blocked; inclusion of this code does not establish a supported deployment path.

The provisioning script can change local accounts and ACLs in its mutation modes.
It is not invoked by the application or synthetic demonstration. Its disposable
`Test` mode also changes fixture ACLs and requires separate authorization when
such changes are outside the evaluation scope.

Private provisioning records, account identities, manifests and completed rollback
evidence are excluded. Do not infer real host configuration from fixture names or
synthetic SIDs in the tests. See [security design](../../docs/security-design.md).
