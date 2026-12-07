[CmdletBinding()]
param(
    [ValidateSet('Run', 'Preflight')]
    [string]$Mode = 'Run',

    [string]$OwnerPasswordFile,

    [string]$ManualProjectPath,

    [string]$PublicOrigin,

    [string]$DeploymentFile,
    [string]$DeploymentSha256,
    [switch]$IsolatedTest,

    [string]$OpenCodeExecutable,
    [string]$OpenCodeModel = 'acc-strong',
    [string]$DataDirectory = 'F:\AgentControlCenterData',
    [string]$ManualProjectName = 'Manual workspace',
    [int]$Port = 43127,
    [int]$StartupWaitSeconds = 120,
    [int]$LogRetentionDays = 14,
    [long]$LogRetentionBytes = 268435456
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$LauncherBoundParameters = @($PSBoundParameters.Keys)
. (Join-Path $PSScriptRoot 'Deployment.Common.ps1')

$RepositoryPath = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$NodeExecutable = Join-Path ([Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFiles)) 'nodejs\node.exe'
$ServerEntrypoint = Join-Path $RepositoryPath 'apps\server\dist\index.js'
$WebRoot = Join-Path $RepositoryPath 'apps\web\dist'
$LogDirectory = Join-Path $DataDirectory 'logs\autostart'
$LockName = 'Local\AgentControlCenter.ManualBackend'
$LogPattern = 'manual-backend-*.log'

if (-not $PSBoundParameters.ContainsKey('OpenCodeExecutable')) {
    $OpenCodeExecutable = Join-Path (
        [Environment]::GetFolderPath([Environment+SpecialFolder]::ApplicationData)
    ) 'npm\node_modules\opencode-ai\bin\opencode.exe'
}

function Test-AbsoluteLocalPath {
    param([string]$Path)

    if (
        [string]::IsNullOrWhiteSpace($Path) -or
        $Path.IndexOf([char]0) -ge 0
    ) {
        return $false
    }

    if ($Path -notmatch '^[A-Za-z]:[\\/]') {
        return $false
    }

    return $Path -notmatch '^(?:\\\\|\\\\\?\\|\\\\\.\\)'
}

function Assert-AbsoluteLocalPath {
    param(
        [string]$Path,
        [string]$Name
    )

    if (-not (Test-AbsoluteLocalPath $Path)) {
        throw "$Name must be an absolute local-drive path."
    }
}

function Assert-ExistingLeaf {
    param(
        [string]$Path,
        [string]$Name
    )

    Assert-AbsoluteLocalPath $Path $Name

    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "$Name must identify an existing file."
    }
}

function Assert-ExistingDirectory {
    param(
        [string]$Path,
        [string]$Name
    )

    Assert-AbsoluteLocalPath $Path $Name

    if (-not (Test-Path -LiteralPath $Path -PathType Container)) {
        throw "$Name must identify an existing directory."
    }
}

function Assert-NoReparsePoint {
    param(
        [string]$Path,
        [string]$Name
    )

    $current = [IO.Path]::GetFullPath($Path)
    do {
        $item = Get-Item -LiteralPath $current -Force
        if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "$Name must not resolve through a reparse point."
        }
        $parent = [IO.Directory]::GetParent($current)
        $current = if ($null -eq $parent) { $null } else { $parent.FullName }
    } while ($null -ne $current)
}

function Assert-PrivateOrigin {
    param([string]$Origin)

    $uri = $null

    if (
        -not [Uri]::TryCreate($Origin, [UriKind]::Absolute, [ref]$uri) -or
        $uri.Scheme -ne 'https' -or
        $uri.AbsoluteUri.TrimEnd('/') -ne $Origin -or
        -not [string]::IsNullOrEmpty($uri.UserInfo) -or
        (
            $uri.Host -ne 'localhost' -and
            $uri.Host -ne '127.0.0.1' -and
            -not $uri.Host.EndsWith(
                '.ts.net',
                [StringComparison]::OrdinalIgnoreCase
            )
        )
    ) {
        throw 'PublicOrigin must be an exact private Tailscale HTTPS origin.'
    }
}

function Assert-CurrentOwnerAcl {
    param(
        [string]$Path,
        [string]$Name
    )

    $currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $owner = (Get-Acl -LiteralPath $Path).Owner

    $ownerSid = (
        [Security.Principal.NTAccount]$owner
    ).Translate(
        [Security.Principal.SecurityIdentifier]
    ).Value

    if ($ownerSid -ne $currentSid) {
        throw "$Name must be owned by the account running ACC."
    }
}

function Assert-PortAvailable {
    param([int]$LocalPort)

    $listener = [Net.Sockets.TcpListener]::new(
        [Net.IPAddress]::Loopback,
        $LocalPort
    )

    try {
        $listener.Start()
    }
    catch [Net.Sockets.SocketException] {
        throw "Loopback port $LocalPort is already in use."
    }
    finally {
        $listener.Stop()
    }
}

function Wait-ForRequiredStorage {
    $deadline = [DateTime]::UtcNow.AddSeconds($StartupWaitSeconds)

    do {
        if (
            (Test-Path -LiteralPath $RepositoryPath -PathType Container) -and
            (Test-Path -LiteralPath $DataDirectory -PathType Container) -and
            (Test-Path -LiteralPath $ManualProjectPath -PathType Container)
        ) {
            return
        }

        if ([DateTime]::UtcNow -ge $deadline) {
            break
        }

        Start-Sleep -Seconds 2
    }
    while ($true)

    throw 'Required local storage was not available before the startup deadline.'
}

function Remove-ExpiredLogs {
    if (-not (Test-Path -LiteralPath $LogDirectory -PathType Container)) {
        return
    }

    $cutoff = [DateTime]::UtcNow.AddDays(-$LogRetentionDays)

    $logs = @(
        Get-ChildItem `
            -LiteralPath $LogDirectory `
            -File `
            -Filter $LogPattern |
        Sort-Object LastWriteTimeUtc, Name
    )

    foreach ($log in @($logs | Where-Object LastWriteTimeUtc -lt $cutoff)) {
        Remove-Item -LiteralPath $log.FullName -Force
    }

    $logs = @(
        Get-ChildItem `
            -LiteralPath $LogDirectory `
            -File `
            -Filter $LogPattern |
        Sort-Object LastWriteTimeUtc, Name
    )

    [long]$total = 0

    if ($logs.Count -gt 0) {
        $measure = $logs | Measure-Object -Property Length -Sum

        if ($null -ne $measure.Sum) {
            $total = [long]$measure.Sum
        }
    }

    foreach ($log in $logs) {
        if ($total -le $LogRetentionBytes) {
            break
        }

        $total -= $log.Length
        Remove-Item -LiteralPath $log.FullName -Force
    }
}

function Open-OwnerRestrictedLog {
    New-Item `
        -ItemType Directory `
        -Path $LogDirectory `
        -Force |
        Out-Null

    Assert-NoReparsePoint $LogDirectory 'Log directory'
    Assert-CurrentOwnerAcl $LogDirectory 'Log directory'

    Remove-ExpiredLogs

    $path = Join-Path $LogDirectory (
        "manual-backend-{0:yyyyMMdd-HHmmss}-{1}.log" -f
        [DateTime]::UtcNow,
        $PID
    )

    $security = [Security.AccessControl.FileSecurity]::new()
    $security.SetAccessRuleProtection($true, $false)

    $rights = [Security.AccessControl.FileSystemRights]::FullControl
    $type = [Security.AccessControl.AccessControlType]::Allow

    foreach (
        $sidValue in @(
            [Security.Principal.WindowsIdentity]::GetCurrent().User.Value,
            'S-1-5-18',
            'S-1-5-32-544'
        )
    ) {
        $security.AddAccessRule(
            [Security.AccessControl.FileSystemAccessRule]::new(
                [Security.Principal.SecurityIdentifier]::new($sidValue),
                $rights,
                $type
            )
        )
    }

    $stream = [IO.FileStream]::new(
        $path,
        [IO.FileMode]::CreateNew,
        [Security.AccessControl.FileSystemRights]::Write,
        [IO.FileShare]::Read,
        4096,
        [IO.FileOptions]::None,
        $security
    )

    $logWriter = [IO.StreamWriter]::new(
        $stream,
        [Text.UTF8Encoding]::new($false)
    )

    $logWriter.AutoFlush = $true

    return $logWriter
}

function Invoke-Preflight {
    if ($DeploymentFile) {
        $d = Get-AccDeployment $DeploymentFile $DeploymentSha256
        if (Test-Path -LiteralPath ($DeploymentFile + '.hold')) { throw 'acc_maintenance_hold' }
        if ($d.kind -eq 'production') {
            . (Join-Path $PSScriptRoot 'Maintenance.Common.ps1')
            $ticket = Get-AccVerifiedRestartTicket $DeploymentFile $DeploymentSha256 $d.ownerSid
            if ($ticket.admissionReleased -isnot [bool] -or (-not $ticket.admissionReleased -and -not (Test-Path -LiteralPath ($DeploymentFile + '.admission-hold')))) { throw 'acc_admission_hold_missing' }
        }
        if ($IsolatedTest -or @($LauncherBoundParameters | Where-Object { $_ -notin @('Mode','DeploymentFile','DeploymentSha256') }).Count -gt 0) { throw 'acc_deployment_override_refused' }
        if ((Join-Path $d.artifactRoot 'source\tools\windows-autostart') -ine $PSScriptRoot) { throw 'acc_launcher_release_mismatch' }
        Assert-AccProductionPreflight $d
        $script:RepositoryPath = Join-Path $d.artifactRoot 'source'
        $script:NodeExecutable = Join-Path $d.artifactRoot 'runtime\node.exe'
        $script:ServerEntrypoint = Join-Path $script:RepositoryPath 'apps\server\dist\index.js'
        $script:WebRoot = Join-Path $script:RepositoryPath 'apps\web\dist'
        $script:OwnerPasswordFile = $d.ownerPasswordFile
        $script:ManualProjectPath = $d.projectPath
        $script:PublicOrigin = $d.publicOrigin
        $script:DataDirectory = $d.dataDirectory
        $script:ManualProjectName = $d.projectName
        $script:OpenCodeExecutable = $d.openCodeExecutable
        $script:OpenCodeModel = $d.model
        $script:Port = $d.port
        $script:LogDirectory = Join-Path $d.dataDirectory 'logs\autostart'
        $script:IsolatedTest = $d.kind -eq 'isolated-test'
    } else {
        if (-not $IsolatedTest) { throw 'acc_production_requires_pinned_deployment' }
        $testRoot = Join-Path $RepositoryPath '.tmp'
        foreach ($p in @($DataDirectory,$ManualProjectPath,$OwnerPasswordFile)) {
            Assert-AccOrdinaryPath $p
            if (-not (Test-AccWithin $testRoot $p)) { throw 'acc_test_scope' }
        }
        if ($Port -eq 43127 -or $OpenCodeExecutable -ine $NodeExecutable) { throw 'acc_test_binding' }
    }
    Wait-ForRequiredStorage

    Assert-ExistingLeaf $NodeExecutable 'Node executable'
    Assert-ExistingLeaf $ServerEntrypoint 'Built server entrypoint'
    Assert-ExistingLeaf $OpenCodeExecutable 'OpenCode executable'
    Assert-ExistingLeaf $OwnerPasswordFile 'Owner password file'

    Assert-ExistingDirectory $ManualProjectPath 'Manual project path'
    Assert-ExistingDirectory $WebRoot 'Built web root'
    Assert-ExistingDirectory $DataDirectory 'Data directory'

    Assert-NoReparsePoint $OwnerPasswordFile 'Owner password file'
    Assert-NoReparsePoint $DataDirectory 'Data directory'
    Assert-NoReparsePoint $NodeExecutable 'Node executable'
    Assert-NoReparsePoint $ServerEntrypoint 'Built server entrypoint'
    Assert-NoReparsePoint $OpenCodeExecutable 'OpenCode executable'
    Assert-NoReparsePoint $ManualProjectPath 'Manual project path'
    Assert-NoReparsePoint $WebRoot 'Built web root'

    Assert-CurrentOwnerAcl $OwnerPasswordFile 'Owner password file'
    Assert-CurrentOwnerAcl $DataDirectory 'Data directory'

    Assert-PrivateOrigin $PublicOrigin

    if ($OpenCodeModel -notmatch '^[A-Za-z0-9._:/-]{1,200}$') {
        throw 'OpenCodeModel is invalid.'
    }

    if (
        [string]::IsNullOrWhiteSpace($ManualProjectName) -or
        $ManualProjectName.Length -gt 100 -or
        $ManualProjectName.IndexOf([char]0) -ge 0
    ) {
        throw 'ManualProjectName is invalid.'
    }

    if ($Port -lt 1 -or $Port -gt 65535) {
        throw 'Port must be between 1 and 65535.'
    }

    if ($StartupWaitSeconds -lt 0 -or $StartupWaitSeconds -gt 600) {
        throw 'StartupWaitSeconds must be between 0 and 600.'
    }

    if ($LogRetentionDays -lt 1 -or $LogRetentionDays -gt 180) {
        throw 'LogRetentionDays must be between 1 and 180.'
    }

    if (
        $LogRetentionBytes -lt 1048576 -or
        $LogRetentionBytes -gt 10737418240
    ) {
        throw 'LogRetentionBytes must be between 1 MiB and 10 GiB.'
    }

    Assert-PortAvailable $Port
}

$createdNew = $false
$mutex = $null
$writer = $null

try {
    $mutex = [Threading.Mutex]::new(
        $true,
        $LockName,
        [ref]$createdNew
    )

    if (-not $createdNew) {
        throw 'Another ACC manual backend launcher is already running.'
    }

    Invoke-Preflight

    if ($Mode -eq 'Preflight') {
        'ACC manual backend preflight passed.'
        return
    }

    $writer = Open-OwnerRestrictedLog

    $writer.WriteLine((
        '{0:o} level=info event=launcher_start' -f
        [DateTime]::UtcNow
    ))

    $environment = [ordered]@{
        'NODE_ENV' = 'production'
        'ACC_HOST' = '127.0.0.1'
        'ACC_PORT' = [string]$Port
        'ACC_DATA_DIR' = $DataDirectory
        'ACC_OWNER_PASSWORD_FILE' = $OwnerPasswordFile
        'ACC_OPENCODE_EXECUTABLE' = $OpenCodeExecutable
        'ACC_OPENCODE_MODEL' = $OpenCodeModel
        'ACC_MANUAL_PROJECT_PATH' = $ManualProjectPath
        'ACC_MANUAL_PROJECT_NAME' = $ManualProjectName
        'ACC_PUBLIC_ORIGIN' = $PublicOrigin
        'ACC_WEB_ROOT' = $WebRoot

        'SystemRoot' = $env:SystemRoot
        'WINDIR' = $env:WINDIR
        'ComSpec' = $env:ComSpec

        'ProgramFiles' = [Environment]::GetFolderPath(
            [Environment+SpecialFolder]::ProgramFiles
        )

        'ProgramData' = [Environment]::GetFolderPath(
            [Environment+SpecialFolder]::CommonApplicationData
        )

        'USERPROFILE' = [Environment]::GetFolderPath(
            [Environment+SpecialFolder]::UserProfile
        )

        'APPDATA' = [Environment]::GetFolderPath(
            [Environment+SpecialFolder]::ApplicationData
        )

        'LOCALAPPDATA' = [Environment]::GetFolderPath(
            [Environment+SpecialFolder]::LocalApplicationData
        )

        'TEMP' = [IO.Path]::GetTempPath().TrimEnd('\')
        'TMP' = [IO.Path]::GetTempPath().TrimEnd('\')

        'PATH' = "$(
            Split-Path -Parent $NodeExecutable
        );$env:SystemRoot\System32;$env:SystemRoot"
    }

    if ($IsolatedTest) {
        # This opt-in is a fixture-only composition: no real agent, production telemetry or roots.
        $environment['ACC_ISOLATED_TEST_ROOT'] = $DataDirectory
        foreach ($key in @('USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP')) { $environment[$key] = $DataDirectory }
    } else {
        $environment['ACC_DEPLOYMENT_FILE'] = $DeploymentFile
        $environment['ACC_DEPLOYMENT_SHA256'] = $DeploymentSha256
    }

    $arguments = @(
        $ServerEntrypoint,
        '--manual'
    )

    Initialize-AccLifecycleTypes
    $random = [Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $bytes = [byte[]]::new(32)
        $random.GetBytes($bytes)
        $token = -join ($bytes | ForEach-Object { $_.ToString('x2') })
        $random.GetBytes($bytes)
        $pipe = 'acc-backend-' + (-join ($bytes[0..23] | ForEach-Object { $_.ToString('x2') }))
    }
    finally { $random.Dispose() }
    $environment['ACC_LIFECYCLE_PIPE'] = $pipe
    $environment['ACC_LIFECYCLE_TOKEN'] = $token
    $block = (($environment.Keys | Sort-Object | ForEach-Object {
        '{0}={1}' -f $_, $environment[$_]
    }) -join [char]0) + [char]0 + [char]0
    $audit = [Action[string]] {
        param($eventName)
        $writer.WriteLine(('{0:o} level=info event={1}' -f [DateTime]::UtcNow, $eventName))
    }
    $exitCode = if ($IsolatedTest) {
        [Acc.Windows.LifecycleHost]::Run($NodeExecutable, $arguments, $RepositoryPath, $block, $Port, $pipe, $token, $DataDirectory, $audit)
    } else {
        [Acc.Windows.LifecycleHost]::RunBound($NodeExecutable, $arguments, $RepositoryPath, $block, $Port, $pipe, $token, $DataDirectory, $audit, $DeploymentSha256)
    }

    $writer.WriteLine((
        '{0:o} level=info event=launcher_exit code={1}' -f
        [DateTime]::UtcNow,
        $exitCode
    ))

    if ($exitCode -ne 0) {
        exit $exitCode
    }
}
catch {
    if ($null -ne $writer) {
        $writer.WriteLine(
            '{0:o} level=error event=launcher_failure' -f
            [DateTime]::UtcNow
        )
    }

    $code = $_.Exception.Message
    if ($code -ne 'Another ACC manual backend launcher is already running.' -and $code -notmatch '^acc_[a-z_]+$') { $code = 'ACC manual backend failed closed; review protected deployment preflight.' }
    Write-Error $code
    exit 1
}
finally {
    if ($null -ne $writer) {
        $writer.Dispose()
    }

    if ($null -ne $mutex) {
        if ($createdNew) {
            $mutex.ReleaseMutex()
        }

        $mutex.Dispose()
    }
}
