# Shared closed deployment contract. No registration, process control, ACL writes or secret reads.
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'TaskIdentity.Common.ps1')
if (-not ('Acc.Windows.CanonicalPath' -as [type])) { Add-Type -Path (Join-Path $PSScriptRoot 'AccPathNative.cs') }
$script:AccParentAclCache = $null
$script:AccOrdinaryDirectoryCache = $null

function Initialize-AccLifecycleTypes {
    $hostType = 'Acc.Windows.LifecycleHost' -as [type]
    $ownedType = 'Acc.Windows.OwnedBackend' -as [type]
    if ($null -ne $hostType -and $null -ne $ownedType -and $null -ne $hostType.GetMethod('RequestBound') -and $null -ne $ownedType.GetMethod('ListenerPid')) { return }
    if ($null -ne $hostType -or $null -ne $ownedType) { throw 'acc_native_types_require_fresh_owner_console' }
    Add-Type -Path @((Join-Path $PSScriptRoot 'AccProcessNative.cs'),(Join-Path $PSScriptRoot 'AccLifecycleHost.cs')) -ErrorAction Stop
}

function Assert-AccOrdinaryPath {
    param([string]$Path)
    if ($Path -notmatch '^[A-Za-z]:\\' -or $Path -match '[\x00-\x1f"*?]' -or $Path.Contains('/') -or
        $Path.Substring(2).Contains(':') -or
        [IO.Path]::GetFullPath($Path).TrimEnd('\') -ine $Path.TrimEnd('\')) { throw 'acc_path_invalid' }
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($Path))
    if ($drive.DriveType -ne [IO.DriveType]::Fixed -or $drive.DriveFormat -ne 'NTFS') { throw 'acc_path_requires_fixed_ntfs' }
    $current = $Path
    do {
        $directoryKey = $current.TrimEnd('\').ToUpperInvariant()
        if ($null -ne $script:AccOrdinaryDirectoryCache -and $script:AccOrdinaryDirectoryCache.ContainsKey($directoryKey)) { break }
        $item = Get-Item -LiteralPath $current -Force -ErrorAction Stop
        if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'acc_path_reparse' }
        if ($item.PSIsContainer -and $null -ne $script:AccOrdinaryDirectoryCache) {
            if ([Acc.Windows.CanonicalPath]::Resolve($current).TrimEnd('\') -ine $current.TrimEnd('\')) { throw 'acc_path_alias' }
            $script:AccOrdinaryDirectoryCache[$directoryKey]=$true
        }
        $parent = [IO.Directory]::GetParent($current)
        $current = if ($null -eq $parent) { $null } else { $parent.FullName }
    } while ($null -ne $current)
    if ([Acc.Windows.CanonicalPath]::Resolve($Path).TrimEnd('\') -ine $Path.TrimEnd('\')) { throw 'acc_path_alias' }
}

function Test-AccWithin {
    param([string]$Root, [string]$Path)
    $r = [IO.Path]::GetFullPath($Root).TrimEnd('\')
    $p = [IO.Path]::GetFullPath($Path).TrimEnd('\')
    return $p.Equals($r, [StringComparison]::OrdinalIgnoreCase) -or
        $p.StartsWith($r + '\', [StringComparison]::OrdinalIgnoreCase)
}

function Assert-AccProductionNamespace {
    param([string]$Path, [string]$OwnerSid)
    $trusted = @($OwnerSid,'S-1-5-18','S-1-5-32-544')
    $parent = [IO.Directory]::GetParent($Path)
    # DELETE on an ordinary ancestor permits renaming that whole directory, even if its
    # protected descendants cannot be deleted. A drive root itself cannot be renamed this way.
    while ($null -ne $parent -and $null -ne $parent.Parent) {
        $acl = Get-Acl -LiteralPath $parent.FullName -ErrorAction Stop
        foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
            if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $trusted -and
                -not ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
                (([long]$rule.FileSystemRights -band 65536) -ne 0)) { throw 'acc_production_namespace_renameable' }
        }
        $parent = $parent.Parent
    }
}

function Assert-AccAcl {
    param([string]$Path, [string]$OwnerSid, [switch]$Private)
    Assert-AccOrdinaryPath $Path
    $acl = Get-Acl -LiteralPath $Path -ErrorAction Stop
    $trusted = @($OwnerSid, 'S-1-5-18', 'S-1-5-32-544')
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) { throw 'acc_acl_owner_untrusted' }
    # Code may be publicly readable; private state may not. Reject even an allow shadowed by a deny.
    $writeMask = 2 -bor 4 -bor 16 -bor 64 -bor 256 -bor 65536 -bor 262144 -bor 524288
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -ne 'Allow') { continue }
        if ($rule.IdentityReference.Value -in $trusted) { continue }
        if ($rule.IdentityReference.Value -eq 'S-1-3-0' -and
            ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly)) { continue }
        if ($Private -or (([long]$rule.FileSystemRights -band $writeMask) -ne 0)) { throw 'acc_acl_untrusted_allow' }
    }
    # A protected child is not safe if an ancestor grants outsiders DELETE_CHILD/DACL/ownership.
    $parent = [IO.Directory]::GetParent($Path)
    while ($null -ne $parent) {
        $cacheKey = $OwnerSid + '|' + $parent.FullName.ToUpperInvariant()
        if ($null -ne $script:AccParentAclCache -and $script:AccParentAclCache.ContainsKey($cacheKey)) { $parent=$parent.Parent; continue }
        $parentAcl = Get-Acl -LiteralPath $parent.FullName -ErrorAction Stop
        $parentOwner = $parentAcl.GetOwner([Security.Principal.SecurityIdentifier]).Value
        $trustedInstaller = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
        if ($parentOwner -notin ($trusted + @($trustedInstaller))) { throw 'acc_acl_ancestor_owner_untrusted' }
        foreach ($rule in $parentAcl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
            if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $trusted -and
                -not ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
                (([long]$rule.FileSystemRights -band (64 -bor 262144 -bor 524288)) -ne 0)) { throw 'acc_acl_ancestor_replaceable' }
        }
        if ($null -ne $script:AccParentAclCache) { $script:AccParentAclCache[$cacheKey]=$true }
        $parent = $parent.Parent
    }
}

function Assert-AccDataTree {
    param([string]$Root, [string]$OwnerSid)
    Assert-AccAcl $Root $OwnerSid -Private
    # Inspect before Node/SQLite creates anything. Future WAL/SHM inherit this exact private DACL.
    $stack = [Collections.Generic.Stack[string]]::new()
    $stack.Push($Root)
    $count = 0
    while ($stack.Count -gt 0) {
        foreach ($item in Get-ChildItem -LiteralPath $stack.Pop() -Force -ErrorAction Stop) {
            if (++$count -gt 100000) { throw 'acc_data_inventory_limit' }
            Assert-AccAcl $item.FullName $OwnerSid -Private
            if ($item.PSIsContainer) { $stack.Push($item.FullName) }
            elseif ($item.PSObject.Properties['LinkType'] -and $item.LinkType -eq 'HardLink') { throw 'acc_data_hardlink' }
        }
    }
}

function Assert-AccRelease {
    param([string]$Root, [string]$Commit, [string]$Digest, [string]$OwnerSid)
    # Deduplicate ancestor reads only within this single verification, never across operations.
    $script:AccParentAclCache = @{}
    $script:AccOrdinaryDirectoryCache = @{}
    try { Assert-AccReleaseInventory $Root $Commit $Digest $OwnerSid }
    finally { $script:AccParentAclCache = $null; $script:AccOrdinaryDirectoryCache = $null }
}

function Assert-AccReleaseInventory {
    param([string]$Root, [string]$Commit, [string]$Digest, [string]$OwnerSid)
    Assert-AccAcl $Root $OwnerSid
    $manifestPath = Join-Path $Root 'artifact-manifest.json'
    Assert-AccAcl $manifestPath $OwnerSid
    if ((Get-FileHash -LiteralPath $manifestPath -Algorithm SHA256).Hash -ine $Digest) { throw 'acc_release_manifest_drift' }
    $m = [IO.File]::ReadAllText($manifestPath) | ConvertFrom-Json
    if ($m.version -isnot [int] -or $m.version -ne 1 -or $m.commit -cne $Commit -or $m.activationApproved -isnot [bool] -or $m.activationApproved -ne $false) { throw 'acc_release_pin_invalid' }
    $seen = @{}
    $stack = [Collections.Generic.Stack[string]]::new(); $stack.Push($Root)
    $workspaces = @('server', 'web', 'adapter-opencode', 'contracts', 'core', 'integration-omniroute', 'platform-windows')
    while ($stack.Count -gt 0) {
        foreach ($item in Get-ChildItem -LiteralPath $stack.Pop() -Force -ErrorAction Stop) {
            $relative = $item.FullName.Substring($Root.TrimEnd('\').Length + 1).Replace('\', '/')
            if ($relative -eq 'artifact-manifest.json') { continue }
            if ($seen.Count -gt 100000) { throw 'acc_release_inventory_limit' }
            if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
                $name = $relative -replace '^source/node_modules/@agent-control-center/', ''
                $property = $m.files.PSObject.Properties[$relative]
                $expected = 'source/' + $(if ($name -in @('server','web')) { 'apps/' } else { 'packages/' }) + $name
                if ($relative -cne ('source/node_modules/@agent-control-center/' + $name) -or $name -notin $workspaces -or $null -eq $property -or $property.Value.link -cne $expected -or
                    @($item.Target).Count -ne 1 -or [IO.Path]::GetFullPath(@($item.Target)[0]).TrimEnd('\') -ine (Join-Path $Root $expected)) { throw 'acc_release_link_invalid' }
                Assert-AccAcl (Join-Path $Root $expected) $OwnerSid
                $seen[$relative] = $true; continue
            }
            Assert-AccAcl $item.FullName $OwnerSid
            if ($item.PSIsContainer) { $stack.Push($item.FullName); continue }
            $property = $m.files.PSObject.Properties[$relative]
            if ($null -eq $property -or $null -eq $property.Value.PSObject.Properties['sha256'] -or
                (Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash -ine $property.Value.sha256) { throw 'acc_release_file_drift' }
            $seen[$relative] = $true
        }
    }
    if ($seen.Count -ne @($m.files.PSObject.Properties).Count) { throw 'acc_release_inventory_drift' }
}

function Get-AccDeployment {
    param([string]$File, [string]$Digest)
    $owner = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    if ($Digest -notmatch '^[a-f0-9]{64}$') { throw 'acc_deployment_digest_invalid' }
    Assert-AccAcl $File $owner -Private
    if ((Get-Item -LiteralPath $File).Length -gt 16384 -or
        (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -ine $Digest) { throw 'acc_deployment_drift' }
    $d = [IO.File]::ReadAllText($File) | ConvertFrom-Json
    $keys = @('version','kind','ownerSid','taskName','trigger','artifactRoot','commit','artifactSha256','dataDirectory','dataIdentity','projectPath','projectName','ownerPasswordFile','publicOrigin','openCodeExecutable','openCodeSha256','model','port')
    if (@($d.PSObject.Properties).Count -ne $keys.Count) { throw 'acc_deployment_shape' }
    foreach ($key in $keys) { if ($null -eq $d.PSObject.Properties[$key]) { throw 'acc_deployment_shape' } }
    foreach ($key in $keys | Where-Object { $_ -notin @('version','port') }) { if ($d.$key -isnot [string]) { throw 'acc_deployment_type' } }
    if ($d.version -isnot [int] -or $d.version -ne 1 -or $d.ownerSid -cne $owner -or $d.kind -notin @('production','isolated-test') -or
        $d.taskName -notmatch '^[A-Za-z0-9 _-]{1,120}$' -or $d.taskName -eq 'Agent Control Center Manual Backend' -or
        $d.trigger -notin @('OnDemand','Boot','Logon') -or $d.commit -notmatch '^[a-f0-9]{40}$' -or
        $d.artifactSha256 -notmatch '^[a-f0-9]{64}$' -or $d.openCodeSha256 -notmatch '^[a-f0-9]{64}$' -or
        $d.model -notmatch '^[A-Za-z0-9._:/-]{1,200}$' -or $d.projectName -notmatch '^[^\x00-\x1f]{1,100}$' -or
        $d.port -isnot [int] -or $d.port -lt 1 -or $d.port -gt 65535) { throw 'acc_deployment_invalid' }
    $uri = [Uri]$d.publicOrigin
    if ($uri.Scheme -ne 'https' -or $uri.AbsoluteUri.TrimEnd('/') -cne $d.publicOrigin -or $uri.UserInfo -ne '' -or
        $uri.AbsolutePath -ne '/' -or $uri.Query -ne '' -or $uri.Fragment -ne '' -or
        -not $uri.Host.EndsWith('.ts.net', [StringComparison]::OrdinalIgnoreCase)) { throw 'acc_deployment_origin' }
    if ($d.kind -eq 'production') {
        if ($d.taskName -cne 'Agent Control Center On Demand v2' -or $d.port -ne 43127 -or $d.dataDirectory -ine 'F:\AgentControlCenterData') { throw 'acc_production_binding' }
    } else {
        $testRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\.tmp'))
        foreach ($path in @($d.dataDirectory,$d.projectPath,$d.ownerPasswordFile)) { if (-not (Test-AccWithin $testRoot $path)) { throw 'acc_test_scope' } }
        if ($d.port -eq 43127 -or $d.trigger -ne 'OnDemand') { throw 'acc_test_binding' }
    }
    foreach ($path in @($d.artifactRoot,$d.dataDirectory,$d.projectPath,$d.ownerPasswordFile,$d.openCodeExecutable)) { Assert-AccOrdinaryPath $path }
    if ($d.kind -eq 'production') {
        foreach ($path in @($File,$d.artifactRoot,$d.dataDirectory,$d.ownerPasswordFile,$d.openCodeExecutable)) { Assert-AccProductionNamespace $path $owner }
    }
    if ([Acc.Windows.CanonicalPath]::Identity($d.dataDirectory) -cne $d.dataIdentity) { throw 'acc_data_identity_drift' }
    if ((Test-AccWithin $d.artifactRoot $d.dataDirectory) -or (Test-AccWithin $d.dataDirectory $d.artifactRoot) -or
        (Test-AccWithin $d.projectPath $d.dataDirectory) -or (Test-AccWithin $d.dataDirectory $d.projectPath) -or
        (Test-AccWithin $d.projectPath $d.artifactRoot)) { throw 'acc_release_state_overlap' }
    if ($d.kind -eq 'isolated-test' -and $d.openCodeExecutable -ine (Join-Path $d.artifactRoot 'runtime\node.exe')) { throw 'acc_test_agent_disabled' }
    return $d
}

function Get-AccTaskArguments {
    param([string]$Launcher, [string]$File, [string]$Digest)
    foreach ($v in @($Launcher,$File)) { if ($v -match '["\x00-\x1f]' -or $v.EndsWith('\')) { throw 'acc_argument_invalid' } }
    return '-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "' + $Launcher + '" -DeploymentFile "' + $File + '" -DeploymentSha256 "' + $Digest + '"'
}

function Assert-AccTaskBinding {
    param($Task, $Deployment, [string]$File, [string]$Digest)
    try {
    # Verify the queried representation against the same registration's authoritative XML.
    # Repeat configuration/query/export around mapping; never cache an identity acceptance.
    $xml = Export-ScheduledTask -TaskName $Deployment.taskName -TaskPath '\' -ErrorAction Stop
    $xmlSid = Get-AccTaskXmlSid $xml
    Assert-AccTaskConfiguration $Task $Deployment $File $Digest $xmlSid
    $fresh = @(Get-ScheduledTask -TaskName $Deployment.taskName -TaskPath '\' -ErrorAction Stop)
    if ($fresh.Count -ne 1) { throw 'acc_task_binding_mismatch' }
    Assert-AccTaskConfiguration $fresh[0] $Deployment $File $Digest $xmlSid
    $after = Export-ScheduledTask -TaskName $Deployment.taskName -TaskPath '\' -ErrorAction Stop
    if ($after -isnot [string] -or $after -cne $xml) { throw 'acc_task_binding_changed' }
    } catch { throw 'acc_task_binding_unverifiable' }
}

function Assert-AccTaskConfiguration {
    param($Task, $Deployment, [string]$File, [string]$Digest, [string]$XmlSid)
    $d = $Deployment
    $launcher = Join-Path $d.artifactRoot 'source\tools\windows-autostart\Start-AccManual.ps1'
    $shell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    if ($Task.TaskName -cne $d.taskName -or $Task.TaskPath -cne '\' -or
        (Get-AccSid $Task.Principal.UserId -ExpectedSid $d.ownerSid -XmlSid $XmlSid) -cne $d.ownerSid -or [string]$Task.Principal.RunLevel -ne 'Limited' -or
        [string]$Task.Principal.LogonType -ne $(if ($d.trigger -eq 'Logon') { 'Interactive' } else { 'S4U' }) -or
        @($Task.Actions).Count -ne 1 -or $Task.Actions[0].Execute -ine $shell -or
        $Task.Actions[0].WorkingDirectory -ine (Join-Path $d.artifactRoot 'source') -or
        $Task.Actions[0].Arguments -cne (Get-AccTaskArguments $launcher $File $Digest) -or
        [string]$Task.Settings.MultipleInstances -ne 'IgnoreNew' -or $Task.Settings.RestartCount -ne 3) { throw 'acc_task_binding_mismatch' }
    $triggers = @($Task.Triggers | Where-Object { $null -ne $_ })
    if ($d.trigger -eq 'OnDemand') { if ($triggers.Count -ne 0) { throw 'acc_task_trigger_mismatch' } }
    else {
        $type = if ($d.trigger -eq 'Boot') { 'MSFT_TaskBootTrigger' } else { 'MSFT_TaskLogonTrigger' }
        if ($triggers.Count -ne 1 -or $triggers[0].CimClass.CimClassName -ne $type) { throw 'acc_task_trigger_mismatch' }
        if ($d.trigger -eq 'Logon' -and (Get-AccSid $triggers[0].UserId -ExpectedSid $d.ownerSid -XmlSid $XmlSid) -cne $d.ownerSid) { throw 'acc_task_trigger_owner' }
    }
}

function Assert-AccLegacyDisabled {
    $errors = @()
    $legacy = Get-ScheduledTask -TaskName 'Agent Control Center Manual Backend' -TaskPath '\' -ErrorAction SilentlyContinue -ErrorVariable errors
    if ($null -eq $legacy) {
        if (@($errors | Where-Object { $_.CategoryInfo.Category -ne 'ObjectNotFound' }).Count) { throw 'acc_legacy_task_unverifiable' }
        return
    }
    if ($legacy.Settings.Enabled -or [string]$legacy.State -eq 'Running') { throw 'acc_legacy_task_not_retired' }
}

function Assert-AccProductionPreflight {
    param($Deployment, [switch]$AllowRunning)
    $d = $Deployment
    Assert-AccRelease $d.artifactRoot $d.commit $d.artifactSha256 $d.ownerSid
    foreach ($relative in @('runtime\node.exe','source\apps\server\dist\index.js','source\apps\web\dist\index.html',
        'source\tools\windows-autostart\Start-AccManual.ps1','source\tools\windows-autostart\Deployment.Common.ps1',
        'source\tools\windows-autostart\TaskIdentity.Common.ps1',
        'source\tools\windows-autostart\AccProcessNative.cs','source\tools\windows-autostart\AccLifecycleHost.cs',
        'source\tools\windows-autostart\AccPathNative.cs','source\tools\windows-autostart\Test-AccDeployment.ps1')) {
        if (-not (Test-Path -LiteralPath (Join-Path $d.artifactRoot $relative) -PathType Leaf)) { throw 'acc_release_component_missing' }
    }
    Assert-AccDataTree $d.dataDirectory $d.ownerSid
    Assert-AccAcl $d.ownerPasswordFile $d.ownerSid -Private
    Assert-AccAcl $d.openCodeExecutable $d.ownerSid
    if ((Get-FileHash -LiteralPath $d.openCodeExecutable -Algorithm SHA256).Hash -ine $d.openCodeSha256) { throw 'acc_opencode_drift' }
    if ($d.kind -eq 'production') { Assert-AccLegacyDisabled }
    if (-not $AllowRunning) {
        $tcp = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $d.port)
        try { $tcp.Start() } finally { $tcp.Stop() }
    }
}
