[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'High')]
param(
    [ValidateSet('Inspect','Fence','ProtectData','ProtectRelease','BackupStopped','VerifyBackup','RestoreDatabase','ReleaseHold','HoldReplacement','ReleaseAdmission')]
    [string]$Mode = 'Inspect',
    [Parameter(Mandatory = $true)][string]$DeploymentFile,
    [Parameter(Mandatory = $true)][string]$DeploymentSha256,
    [switch]$Execute,
    [string]$ExpectedLegacyXmlSha256,
    [string]$EvidenceDirectory,
    [string]$BackupFile,
    [string]$BackupSha256,
    [switch]$AcceptDiscardLaterDatabaseWrites
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Maintenance.Common.ps1')
$d = Get-AccDeployment $DeploymentFile $DeploymentSha256
if ($Mode -eq 'Inspect') {
    $listeners = @([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object Port -eq $d.port)
    $aclSecure = $false
    try { Assert-AccDataTree $d.dataDirectory $d.ownerSid; $aclSecure = $true } catch { }
    $legacyDisabled = $false; $xmlHash = $null
    if ($d.kind -eq 'production') {
        try { Assert-AccLegacyDisabled; $legacyDisabled = $true } catch { }
        try { $xmlHash = Get-AccLegacyXmlHash } catch { }
    } else { $legacyDisabled = $true }
    $identity = [pscustomobject]@{ Verified=$false; Reason='no_unique_retained_identity'; CanTerminate=$false }
    $observed = $null
    try {
        Initialize-AccLifecycleTypes
        $pidObserved = [Acc.Windows.OwnedBackend]::ListenerPid($d.port)
        if ($pidObserved -ne 0) {
            $observed = [Acc.Windows.ObservedProcess]::new($pidObserved)
            $h = $observed.Handle
            $identity = [pscustomobject]@{ HandleIdentityObserved=$true; Pid=$pidObserved
                CreationFileTime=[Acc.Windows.OwnedBackend]::CreationOf($h).ToString()
                OwnerMatches=([Acc.Windows.OwnedBackend]::OwnerOf($h) -eq $d.ownerSid)
                ImageMatches=([Acc.Windows.OwnedBackend]::ImageOf($h) -ieq 'C:\Program Files\nodejs\node.exe')
                Exited=$observed.Exited; CanTerminate=$false; AdmissionFreezeVerified=$false }
        }
    } catch { } finally { if ($null -ne $observed) { $observed.Dispose() } }
    [pscustomobject]@{
        ObservedUtc = [DateTime]::UtcNow.ToString('o'); Mutated = $false
        ListenerCount = $listeners.Count; DataAclSecure = $aclSecure; LegacyDisabledOrAbsent = $legacyDisabled
        LegacyTaskXmlSha256 = $xmlHash; HoldPresent = (Test-Path -LiteralPath ($DeploymentFile + '.hold'))
        ObservedIdentity = $identity
        CanTerminateLegacy = $false; LegacyRecovery = 'unsupported_without_ownership_and_native_admission_freeze'
        DurableGateState = 'unknown_until_authorized_backup_or_authenticated_inspection'
        KernelRestartFallbackRequiresSeparateApproval = ($listeners.Count -gt 0)
    } | ConvertTo-Json -Compress
    return
}
if (-not $Execute) {
    [pscustomobject]@{ Mutated=$false; PlannedMode=$Mode; RequiresSeparateOwnerMaintenanceApproval=$true } | ConvertTo-Json -Compress
    return
}
if ($d.kind -eq 'production') { Assert-AccAdministrator }
if (-not $PSCmdlet.ShouldProcess('Exact pinned ACC deployment', $Mode)) { return }
if ($Mode -eq 'Fence') {
    # This fences NEW code, not the legacy listener. No false native-admission claim.
    Assert-AccAcl (Split-Path -Parent $DeploymentFile) $d.ownerSid -Private
    if (Test-Path -LiteralPath ($DeploymentFile + '.hold')) { throw 'acc_hold_already_exists_review_state' }
    if ($d.kind -eq 'production') {
        if ($ExpectedLegacyXmlSha256 -notmatch '^[a-f0-9]{64}$' -or (Get-AccLegacyXmlHash) -cne $ExpectedLegacyXmlSha256) { throw 'acc_legacy_registration_drift' }
        $ticketPath = $DeploymentFile + '.restart-required.json'
        if (Test-Path -LiteralPath $ticketPath) { throw 'acc_restart_ticket_already_exists' }
        $boot = Get-AccBootIdentity
        $ticket = @{ deploymentSha256=$DeploymentSha256; bootUtc=$boot.bootUtc; bootEventRecordId=$boot.bootEventRecordId; admissionReleased=$false }
        $bytes = [Text.Encoding]::UTF8.GetBytes(($ticket | ConvertTo-Json -Compress))
        $ticketFile = [IO.FileStream]::new($ticketPath,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
        try { $ticketFile.Write($bytes,0,$bytes.Length) } finally { $ticketFile.Dispose() }
        Assert-AccAcl $ticketPath $d.ownerSid -Private
    }
    $hold = [IO.FileStream]::new($DeploymentFile + '.hold',[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    try { $bytes=[Text.Encoding]::ASCII.GetBytes($DeploymentSha256);$hold.Write($bytes,0,$bytes.Length) } finally { $hold.Dispose() }
    Assert-AccAcl ($DeploymentFile + '.hold') $d.ownerSid -Private
    $admission = [IO.FileStream]::new($DeploymentFile + '.admission-hold',[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    $admission.Dispose()
    if ($d.kind -eq 'production') {
        Disable-ScheduledTask -TaskName 'Agent Control Center Manual Backend' -TaskPath '\' -ErrorAction Stop | Out-Null
        Assert-AccLegacyDisabled
    }
    [pscustomobject]@{ NewLaunchesHeld=$true; LegacyAdmissionFrozen=$false; CanTerminateLegacy=$false; RequiresSeparateRecoveryOrRestartApproval=$true } | ConvertTo-Json -Compress
    return
}
if ($Mode -eq 'HoldReplacement') {
    Assert-AccLegacyDisabled
    $task = Get-ScheduledTask -TaskName $d.taskName -TaskPath '\' -ErrorAction Stop
    Assert-AccTaskBinding $task $d $DeploymentFile $DeploymentSha256
    if ($task.State -eq 'Running' -or @([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object Port -eq $d.port).Count) { throw 'acc_stop_owned_replacement_first' }
    Disable-ScheduledTask -TaskName $d.taskName -TaskPath '\' -ErrorAction Stop | Out-Null
    $hold = [IO.FileStream]::new($DeploymentFile + '.hold',[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    try { $bytes=[Text.Encoding]::ASCII.GetBytes($DeploymentSha256);$hold.Write($bytes,0,$bytes.Length) } finally { $hold.Dispose() }
    'acc_replacement_launches_held'; return
}
if ($Mode -eq 'VerifyBackup') {
    Assert-AccAcl $BackupFile $d.ownerSid -Private
    if ($BackupSha256 -notmatch '^[a-f0-9]{64}$') { throw 'acc_backup_digest_required' }
    & (Join-Path $d.artifactRoot 'runtime\node.exe') (Join-Path $PSScriptRoot 'database-backup.mjs') verify $BackupFile $BackupSha256
    if ($LASTEXITCODE -ne 0) { throw 'acc_backup_invalid' }; return
}
Assert-AccStopped $d $DeploymentFile $DeploymentSha256
if ($Mode -eq 'ProtectData' -or $Mode -eq 'ProtectRelease') {
    # Evidence must be outside source data/release, private and created before reading sensitive ACLs.
    Assert-AccAcl $EvidenceDirectory $d.ownerSid -Private
    if ((Test-AccWithin $d.dataDirectory $EvidenceDirectory) -or (Test-AccWithin $d.artifactRoot $EvidenceDirectory)) { throw 'acc_evidence_overlap' }
    $root = if ($Mode -eq 'ProtectData') { $d.dataDirectory } else { $d.artifactRoot }
    $saved = Join-Path $EvidenceDirectory ($Mode + '-root-acl.sddl')
    if (Test-Path -LiteralPath $saved) { throw 'acc_evidence_overwrite' }
    [IO.File]::WriteAllText($saved, (Get-Acl -LiteralPath $root).Sddl)
    Set-AccPrivateTree $root $d.ownerSid -Release:($Mode -eq 'ProtectRelease')
    if ($Mode -eq 'ProtectData') { Assert-AccDataTree $root $d.ownerSid }
    else { Assert-AccRelease $root $d.commit $d.artifactSha256 $d.ownerSid }
    'acc_permissions_verified'; return
}
if ($Mode -eq 'ReleaseHold') {
    Assert-AccProductionPreflight $d
    if ([IO.File]::ReadAllText($DeploymentFile + '.hold') -cne $DeploymentSha256) { throw 'acc_hold_binding_mismatch' }
    Remove-Item -LiteralPath ($DeploymentFile + '.hold') -ErrorAction Stop
    # Removing a backend-launch hold is NOT an emergency/execution-gate unlock.
    'acc_launch_hold_released_execution_gate_unchanged'; return
}
if ($Mode -eq 'ReleaseAdmission') {
    Assert-AccProductionPreflight $d
    $marker = $DeploymentFile + '.admission-hold'
    Assert-AccAcl $marker $d.ownerSid -Private
    $ticket = [IO.File]::ReadAllText($DeploymentFile + '.restart-required.json') | ConvertFrom-Json
    $ticket.admissionReleased = $true
    [IO.File]::WriteAllText($DeploymentFile + '.restart-required.json',($ticket | ConvertTo-Json -Compress))
    Remove-Item -LiteralPath $marker -ErrorAction Stop
    'acc_next_start_admission_released_execution_gate_unchanged'; return
}
Assert-AccDataTree $d.dataDirectory $d.ownerSid
Assert-AccAcl $EvidenceDirectory $d.ownerSid -Private
if ((Test-AccWithin $d.dataDirectory $EvidenceDirectory) -or (Test-AccWithin $d.artifactRoot $EvidenceDirectory)) { throw 'acc_backup_overlap' }
$database = Join-Path $d.dataDirectory 'database\control-center.sqlite'
$wal = $database + '-wal'
if ($Mode -eq 'RestoreDatabase' -and (Test-Path -LiteralPath $wal) -and (Get-Item -LiteralPath $wal).Length -gt 0) { throw 'acc_nonempty_wal_requires_preserving_post_cutover_state_before_restore' }
$held = [IO.FileStream]::new($database,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::None)
try {
    if ($Mode -eq 'BackupStopped') {
        $destination = Join-Path $EvidenceDirectory 'data-backup'
        if (Test-Path -LiteralPath $destination) { throw 'acc_backup_overwrite' }
        New-AccPrivateDirectory $destination $d.ownerSid
        # Exclusive source main handle remains held. Recover ONLY the separately captured copy.
        foreach ($item in Get-ChildItem -LiteralPath $d.dataDirectory -Force) {
            if ($item.Name -in @('backups','database')) { continue }
            Copy-Item -LiteralPath $item.FullName -Destination $destination -Recurse -ErrorAction Stop
        }
        $dbDir = Join-Path $destination 'database'; New-AccPrivateDirectory $dbDir $d.ownerSid
        $cloneDir = Join-Path $EvidenceDirectory '.sqlite-recovery-copy'
        if (Test-Path -LiteralPath $cloneDir) { throw 'acc_recovery_copy_exists' }
        New-AccPrivateDirectory $cloneDir $d.ownerSid
        $clone = Join-Path $cloneDir 'control-center.sqlite'
        $out = [IO.FileStream]::new($clone,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
        try { $held.CopyTo($out) } finally { $out.Dispose() }
        foreach ($suffix in @('-wal','-shm','-journal')) {
            if (Test-Path -LiteralPath ($database + $suffix)) {
                $side = [IO.FileStream]::new($database + $suffix,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::None)
                $out = [IO.FileStream]::new($clone + $suffix,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
                try { $side.CopyTo($out) } finally { $out.Dispose(); $side.Dispose() }
            }
        }
        Assert-AccDataTree $destination $d.ownerSid
        $outFile = Join-Path $dbDir 'control-center.sqlite'
        & (Join-Path $d.artifactRoot 'runtime\node.exe') (Join-Path $PSScriptRoot 'database-backup.mjs') recover-copy $clone $outFile
        if ($LASTEXITCODE -ne 0) { throw 'acc_backup_verification_failed' }
    } elseif ($Mode -eq 'RestoreDatabase') {
        if (-not $AcceptDiscardLaterDatabaseWrites -or $BackupSha256 -notmatch '^[a-f0-9]{64}$') { throw 'acc_restore_requires_explicit_data_loss_approval' }
        Assert-AccAcl $BackupFile $d.ownerSid -Private
        & (Join-Path $d.artifactRoot 'runtime\node.exe') (Join-Path $PSScriptRoot 'database-backup.mjs') verify $BackupFile $BackupSha256
        if ($LASTEXITCODE -ne 0) { throw 'acc_backup_verification_failed' }
        # A restored database may contain an older unlocked latch. Require a held first start;
        # the backend locks for maintenance instead of implicitly restoring execution authority.
        $ticketPath = $DeploymentFile + '.restart-required.json'
        $ticket = [IO.File]::ReadAllText($ticketPath) | ConvertFrom-Json
        $ticket.admissionReleased = $false
        [IO.File]::WriteAllText($ticketPath,($ticket | ConvertTo-Json -Compress))
        if (-not (Test-Path -LiteralPath ($DeploymentFile + '.admission-hold'))) {
            $marker=[IO.FileStream]::new($DeploymentFile + '.admission-hold',[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None);$marker.Dispose()
        }
        $failed = Join-Path $EvidenceDirectory 'pre-restore.sqlite'
        $out = [IO.FileStream]::new($failed,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
        try { $held.CopyTo($out) } finally { $out.Dispose() }
        $held.Dispose(); $held = $null
        $archive = $database + '.before-restore'
        if (Test-Path -LiteralPath $archive) { throw 'acc_restore_archive_exists' }
        Move-Item -LiteralPath $database -Destination $archive -ErrorAction Stop
        # Never overwrite source/backup; old main remains as a private recovery artifact.
        [IO.File]::Copy($BackupFile,$database,$false)
        foreach ($suffix in @('-wal','-shm')) {
            if (Test-Path -LiteralPath ($database + $suffix)) { Move-Item -LiteralPath ($database + $suffix) -Destination ($archive + $suffix) -ErrorAction Stop }
        }
        & (Join-Path $d.artifactRoot 'runtime\node.exe') (Join-Path $PSScriptRoot 'database-backup.mjs') verify $database $BackupSha256
        if ($LASTEXITCODE -ne 0) { throw 'acc_restored_database_invalid' }
        'acc_database_restored_hold_retained_gate_not_unlocked'
    }
} finally { if ($null -ne $held) { $held.Dispose() } }
