[CmdletBinding()]
param(
    [string]$TaskName = 'Agent Control Center On Demand v2'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$TaskPath = '\'
if ([string]::IsNullOrWhiteSpace($TaskName) -or $TaskName.Length -gt 120 -or $TaskName.IndexOf([char]0) -ge 0 -or $TaskName -match '[\\/]') {
    throw 'TaskName is invalid.'
}

function Get-TaskStatus {
    $task = Get-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -ErrorAction SilentlyContinue
    if ($null -eq $task) {
        return [pscustomobject]@{ Installed = $false; TaskName = $TaskName }
    }
    $info = Get-ScheduledTaskInfo -TaskName $TaskName -TaskPath $TaskPath -ErrorAction Stop
    return [pscustomobject]@{
        Installed = $true
        TaskName = $TaskName
        State = [string]$task.State
        LastRunTime = $info.LastRunTime.ToUniversalTime().ToString('o')
        LastTaskResult = $info.LastTaskResult
        NextRunTime = $(if ($info.NextRunTime -eq [DateTime]::MinValue) { $null } else { $info.NextRunTime.ToUniversalTime().ToString('o') })
        MissedRuns = $info.NumberOfMissedRuns
    }
}

Get-TaskStatus | ConvertTo-Json -Compress
