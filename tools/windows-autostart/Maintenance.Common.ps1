. (Join-Path $PSScriptRoot 'Deployment.Common.ps1')

function Assert-AccAdministrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    if (-not [Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'acc_administrator_required' }
}

function Get-AccBootIdentity {
    $boot = (Get-CimInstance Win32_OperatingSystem -ErrorAction Stop).LastBootUpTime.ToUniversalTime()
    $event = Get-WinEvent -FilterHashtable @{ LogName='System'; ProviderName='Microsoft-Windows-Kernel-General'; Id=12 } -MaxEvents 1 -ErrorAction Stop
    if ([Math]::Abs(($event.TimeCreated.ToUniversalTime() - $boot).TotalSeconds) -gt 120) { throw 'acc_boot_evidence_unverifiable' }
    return [pscustomobject]@{ bootUtc=$boot.ToString('o'); bootEventRecordId=[long]$event.RecordId }
}

function Get-AccVerifiedRestartTicket {
    param([string]$File, [string]$Digest, [string]$OwnerSid)
    $ticketPath = $File + '.restart-required.json'
    Assert-AccAcl $ticketPath $OwnerSid -Private
    $ticket = [IO.File]::ReadAllText($ticketPath) | ConvertFrom-Json
    $boot = Get-AccBootIdentity
    if ($ticket.deploymentSha256 -cne $Digest -or $boot.bootEventRecordId -eq $ticket.bootEventRecordId -or
        [DateTime]::Parse($boot.bootUtc).ToUniversalTime() -le [DateTime]::Parse($ticket.bootUtc).ToUniversalTime()) {
        throw 'acc_separately_approved_kernel_restart_not_verified'
    }
    return $ticket
}

function New-AccPrivateDirectory {
    param([string]$Path, [string]$OwnerSid)
    # A single canonical child of an existing parent; never create missing parents or adopt a target.
    if ($Path -notmatch '^[A-Za-z]:\\' -or $Path -match '[\x00-\x1f"*?<>|/]' -or
        $Path.Substring(2).Contains(':') -or $Path -match '[ .\\]$' -or
        [IO.Path]::GetFullPath($Path) -ine $Path) { throw 'acc_path_invalid' }
    if ($OwnerSid -cne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { throw 'acc_private_directory_owner_mismatch' }
    Assert-AccOrdinaryPath (Split-Path -Parent $Path)
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetOwner([Security.Principal.SecurityIdentifier]::new($OwnerSid))
    $acl.SetAccessRuleProtection($true,$false)
    foreach ($s in @($OwnerSid,'S-1-5-18','S-1-5-32-544')) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($s),'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
    }
    $created = [Acc.Windows.CanonicalPath]::CreatePrivateDirectory($Path,$acl.GetSecurityDescriptorBinaryForm())
    try {
        Assert-AccAcl $Path $OwnerSid -Private
        $actual = Get-Acl -LiteralPath $Path -ErrorAction Stop
        if ($actual.GetOwner([Security.Principal.SecurityIdentifier]).Value -cne $OwnerSid -or
            -not $actual.AreAccessRulesProtected -or -not $actual.AreAccessRulesCanonical -or
            $actual.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access) -cne
                $acl.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access)) { throw 'acc_private_directory_acl_mismatch' }
        if (@(Get-ChildItem -LiteralPath $Path -Force -ErrorAction Stop).Count -ne 0) { throw 'acc_private_directory_not_empty' }
        if ([Acc.Windows.CanonicalPath]::Resolve($created) -ine $Path -or
            [Acc.Windows.CanonicalPath]::Identity($created) -cne [Acc.Windows.CanonicalPath]::Identity($Path)) { throw 'acc_private_directory_identity_changed' }
    } finally { $created.Dispose() }
}

function Set-AccPrivateTree {
    param([string]$Path, [string]$OwnerSid, [switch]$Release)
    Assert-AccOrdinaryPath $Path
    # Gather/reject links before changing anything. Release workspace links are verified separately.
    $items = @(); $stack = [Collections.Generic.Stack[string]]::new(); $stack.Push($Path)
    while ($stack.Count -gt 0) {
        $dir = $stack.Pop(); $items += Get-Item -LiteralPath $dir -Force
        foreach ($item in Get-ChildItem -LiteralPath $dir -Force -ErrorAction Stop) {
            if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
                if ($Release) { continue } # Assert-AccRelease below checks the exact internal allowlist.
                throw 'acc_remediation_reparse'
            }
            if ($item.PSIsContainer) { $stack.Push($item.FullName) }
            else {
                if ($item.PSObject.Properties['LinkType'] -and $item.LinkType -eq 'HardLink') { throw 'acc_remediation_hardlink' }
                $items += $item
            }
            if ($items.Count -gt 100000) { throw 'acc_remediation_limit' }
        }
    }
    foreach ($item in $items) {
        $acl = if ($item.PSIsContainer) { [Security.AccessControl.DirectorySecurity]::new() } else { [Security.AccessControl.FileSecurity]::new() }
        $acl.SetAccessRuleProtection($true,$false)
        foreach ($s in @($OwnerSid,'S-1-5-18','S-1-5-32-544')) {
            $rule = if ($item.PSIsContainer) {
                [Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($s),'FullControl','ContainerInherit,ObjectInherit','None','Allow')
            } else { [Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($s),'FullControl','Allow') }
            $acl.AddAccessRule($rule)
        }
        if ($item.PSIsContainer) { [IO.Directory]::SetAccessControl($item.FullName,$acl) }
        else { [IO.File]::SetAccessControl($item.FullName,$acl) }
        Assert-AccAcl $item.FullName $OwnerSid -Private
    }
}

function Assert-AccStopped {
    param($Deployment, [string]$File, [string]$Digest)
    if (-not (Test-Path -LiteralPath ($File + '.hold') -PathType Leaf)) { throw 'acc_maintenance_hold_required' }
    Assert-AccAcl ($File + '.hold') $Deployment.ownerSid -Private
    if ([IO.File]::ReadAllText($File + '.hold') -cne $Digest) { throw 'acc_hold_binding_mismatch' }
    if ($Deployment.kind -eq 'production') {
        $null = Get-AccVerifiedRestartTicket $File $Digest $Deployment.ownerSid
        Assert-AccLegacyDisabled
        $errors = @()
        $task = Get-ScheduledTask -TaskName $Deployment.taskName -TaskPath '\' -ErrorAction SilentlyContinue -ErrorVariable errors
        if ($null -ne $task) {
            Assert-AccTaskBinding $task $Deployment $File $Digest
            if ($task.State -eq 'Running' -or $task.Settings.Enabled) { throw 'acc_replacement_not_stopped_disabled' }
        } elseif (@($errors | Where-Object { $_.CategoryInfo.Category -ne 'ObjectNotFound' }).Count) { throw 'acc_task_state_unverifiable' }
    }
    Initialize-AccLifecycleTypes
    if ([Acc.Windows.OwnedBackend]::ListenerPid($Deployment.port) -ne 0) { throw 'acc_backend_still_listening' }
    $probe = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,$Deployment.port)
    try { $probe.Start() } finally { $probe.Stop() }
    # No task/listener is not writer proof. Backup/restore additionally requires exclusive DB access.
}

function Get-AccLegacyXmlHash {
    $xml = Export-ScheduledTask -TaskName 'Agent Control Center Manual Backend' -TaskPath '\' -ErrorAction Stop
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return -join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($xml)) | ForEach-Object { $_.ToString('x2') }) }
    finally { $sha.Dispose() }
}
