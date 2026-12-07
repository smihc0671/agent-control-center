[CmdletBinding()]
param(
    [ValidateSet('Plan','Install')][string]$Mode = 'Plan',
    [Parameter(Mandatory = $true)][string]$DeploymentFile,
    [Parameter(Mandatory = $true)][string]$DeploymentSha256
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Deployment.Common.ps1')
$d = Get-AccDeployment $DeploymentFile $DeploymentSha256
Assert-AccProductionPreflight $d
$TaskName = $d.taskName
$TaskPath = '\'
$LauncherPath = Join-Path $d.artifactRoot 'source\tools\windows-autostart\Start-AccManual.ps1'
$RepositoryPath = Join-Path $d.artifactRoot 'source'
$PowerShellPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$ExpectedDescription = "ACC manual backend owner SID $($d.ownerSid). Managed by Install-AccManualAutostart.ps1."
$arguments = Get-AccTaskArguments $LauncherPath $DeploymentFile $DeploymentSha256
$errors = @()
$existing = Get-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -ErrorAction SilentlyContinue -ErrorVariable errors
if ($null -eq $existing -and @($errors | Where-Object { $_.CategoryInfo.Category -ne 'ObjectNotFound' }).Count) { throw 'acc_task_query_failed' }
if ($null -ne $existing) {
    Assert-AccTaskBinding $existing $d $DeploymentFile $DeploymentSha256
    if ($existing.Description -cne $ExpectedDescription -or $existing.State -eq 'Running') { throw 'acc_task_replacement_refused' }
}
if ($Mode -eq 'Plan') {
    [pscustomobject]@{
        Mutated = $false; Installable = ($d.kind -eq 'production'); TaskName = $TaskName
        Trigger = $d.trigger; LogonType = $(if ($d.trigger -eq 'Logon') { 'Interactive' } else { 'S4U' })
        MultipleInstances = 'IgnoreNew'; RestartCount = 3; RestartIntervalMinutes = 1
        WorkingDirectory = $RepositoryPath; ActionArguments = $arguments
    } | ConvertTo-Json -Compress
    return
}
if ($d.kind -ne 'production') { throw 'acc_test_task_install_forbidden' }
if ($PSScriptRoot -ine (Join-Path $RepositoryPath 'tools\windows-autostart')) { throw 'acc_installer_release_mismatch' }
$action = New-ScheduledTaskAction -Execute $PowerShellPath -Argument $arguments -WorkingDirectory $RepositoryPath
$trigger = if ($d.trigger -eq 'Boot') { New-ScheduledTaskTrigger -AtStartup }
elseif ($d.trigger -eq 'Logon') { New-ScheduledTaskTrigger -AtLogOn -User $d.ownerSid }
$principal = if ($d.trigger -ne 'Logon') {
    New-ScheduledTaskPrincipal -UserId $d.ownerSid -LogonType S4U -RunLevel Limited
} else { New-ScheduledTaskPrincipal -UserId $d.ownerSid -LogonType Interactive -RunLevel Limited }
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Days 3650) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$parameters = @{ Action = $action; Principal = $principal; Settings = $settings; Description = $ExpectedDescription }
if ($null -ne $trigger) { $parameters['Trigger'] = $trigger }
$definition = New-ScheduledTask @parameters
# Never use -Force to replace a task which could have changed since inspection.
if ($null -ne $existing) { throw 'acc_existing_task_requires_explicit_removal' }
Register-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -InputObject $definition -ErrorAction Stop | Out-Null
$registered = Get-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -ErrorAction Stop
Assert-AccTaskBinding $registered $d $DeploymentFile $DeploymentSha256
[pscustomobject]@{ Installed = $true; TaskName = $TaskName; Started = $false } | ConvertTo-Json -Compress
