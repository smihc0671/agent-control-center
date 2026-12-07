[CmdletBinding()]
param(
    [ValidateRange(1, 65535)][int]$Port = 43127,
    [Parameter(Mandatory = $true)][string]$ExpectedCreationFileTime,
    [Parameter(Mandatory = $true)][string]$LauncherEvidenceFile,
    [Parameter(Mandatory = $true)][string]$DatabaseFile
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
Add-Type -Path @((Join-Path $PSScriptRoot 'AccProcessNative.cs'), (Join-Path $PSScriptRoot 'AccLifecycleHost.cs'))
$node = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'nodejs\node.exe'
$entry = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\apps\server\dist\index.js'))
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$held = $null
try {
    $listeners = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop)
    if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1') { throw 'listener_unverifiable' }
    $listenerPid = [int]$listeners[0].OwningProcess
    $held = [Acc.Windows.ObservedProcess]::new([uint32]$listenerPid)
    $handle = $held.Handle
    $created = [Acc.Windows.OwnedBackend]::CreationOf($handle)
    if ($created.ToString() -ne $ExpectedCreationFileTime -or
        [Acc.Windows.OwnedBackend]::ImageOf($handle) -ne $node -or
        [Acc.Windows.OwnedBackend]::OwnerOf($handle) -ne $sid -or $held.Exited) { throw 'identity_unverifiable' }
    $metadata = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $listenerPid"
    if ([Math]::Abs($metadata.CreationDate.ToUniversalTime().ToFileTimeUtc() - $created) -gt 9) { throw 'generation_mismatch' }
    $expectedCommand = [Acc.Windows.OwnedBackend]::Quote($node) + ' ' +
        [Acc.Windows.OwnedBackend]::Quote($entry) + ' "--manual"'
    if ($metadata.CommandLine -cne $expectedCommand) { throw 'command_unverifiable' }
    if ((Get-Item -LiteralPath $LauncherEvidenceFile).Length -gt 4096) { throw 'evidence_limit' }
    $evidence = [IO.File]::ReadAllText($LauncherEvidenceFile) | ConvertFrom-Json
    # Evidence must have been recorded before recovery; a process-name match is not launcher evidence.
    if ($evidence.pid -ne $listenerPid -or $evidence.creationFileTime -ne $created.ToString() -or
        $evidence.ownerSid -ne $sid -or $evidence.launcher -ne 'Start-AccManual.ps1' -or
        $evidence.parentPid -ne $metadata.ParentProcessId) { throw 'launcher_evidence_unverifiable' }
    $check = Join-Path $PSScriptRoot 'check-recovery-quiescence.mjs'
    $snapshot = & $node $check $DatabaseFile | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or -not $snapshot.idleSnapshot) { throw 'work_not_quiescent' }
    $again = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop)
    if ($held.Exited -or $again.Count -ne 1 -or $again[0].OwningProcess -ne $listenerPid -or
        [Acc.Windows.OwnedBackend]::CreationOf($handle) -ne $created) { throw 'listener_identity_changed' }
    [pscustomobject]@{
        IdentityVerified = $true; IdleSnapshot = $true; CanTerminate = $false
        Reason = 'legacy_backend_has_no_atomic_admission_freeze_or_authenticated_lifecycle_channel'
    } | ConvertTo-Json -Compress
} catch {
    [pscustomobject]@{ CanTerminate = $false; Reason = 'recovery_evidence_or_quiescence_unverifiable' } | ConvertTo-Json -Compress
    exit 1
} finally { if ($null -ne $held) { $held.Dispose() } }
