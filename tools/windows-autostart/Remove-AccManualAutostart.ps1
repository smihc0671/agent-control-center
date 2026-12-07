[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'High')]
param(
    [string]$TaskName = 'Agent Control Center On Demand v2',
    [string]$DeploymentFile,
    [string]$DeploymentSha256
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Deployment.Common.ps1')

$CurrentIdentity = [Security.Principal.WindowsIdentity]::GetCurrent()
$CurrentAccount = $CurrentIdentity.Name
$CurrentSid = $CurrentIdentity.User.Value
$ExpectedDescription = "ACC manual backend owner SID $CurrentSid. Managed by Install-AccManualAutostart.ps1."
$TaskPath = '\'

if ([string]::IsNullOrWhiteSpace($TaskName) -or $TaskName.Length -gt 120 -or $TaskName.IndexOf([char]0) -ge 0 -or $TaskName -match '[\\/]') {
    throw 'TaskName is invalid.'
}
$task = Get-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -ErrorAction SilentlyContinue
if ($null -eq $task) {
    [pscustomobject]@{ Removed = $false; TaskName = $TaskName; Reason = 'not_found' } | ConvertTo-Json -Compress
    return
}
if ($TaskName -eq 'Agent Control Center Manual Backend') { throw 'acc_legacy_removal_requires_maintenance' }
$d = Get-AccDeployment $DeploymentFile $DeploymentSha256
Assert-AccTaskBinding $task $d $DeploymentFile $DeploymentSha256
if ($task.Description -ne $ExpectedDescription -or $d.ownerSid -cne $CurrentSid) {
    throw 'The scheduled task is not owned by this installer and will not be removed.'
}

if ($task.State -eq 'Running') {
    if ($PSCmdlet.ShouldProcess($TaskName, 'Disable the running ACC task before removal')) {
        Disable-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -ErrorAction Stop | Out-Null
        [pscustomobject]@{
            Removed = $false
            Disabled = $true
            TaskName = $TaskName
            Reason = 'restart_required'
        } | ConvertTo-Json -Compress
    }
    return
}

if ($PSCmdlet.ShouldProcess($TaskName, 'Unregister the ACC manual backend scheduled task')) {
    Unregister-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -Confirm:$false
    [pscustomobject]@{ Removed = $true; TaskName = $TaskName } | ConvertTo-Json -Compress
}
