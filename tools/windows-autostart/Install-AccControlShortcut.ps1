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
Assert-AccRelease $d.artifactRoot $d.commit $d.artifactSha256 $d.ownerSid
if ($d.kind -ne 'production' -or $PSScriptRoot -ine (Join-Path $d.artifactRoot 'source\tools\windows-autostart')) { throw 'acc_shortcut_release_mismatch' }
$task = Get-ScheduledTask -TaskName $d.taskName -TaskPath '\' -ErrorAction Stop
Assert-AccTaskBinding $task $d $DeploymentFile $DeploymentSha256
$desktop = [Environment]::GetFolderPath('DesktopDirectory')
$target = Join-Path $desktop 'Agent Control Center.lnk'
Assert-AccOrdinaryPath $desktop
if (Test-Path -LiteralPath $target) { throw 'An existing shortcut will not be overwritten.' }
if ($Mode -eq 'Plan') {
    [pscustomobject]@{ Mutated = $false; Action = 'Create pinned owner desktop control shortcut' } | ConvertTo-Json -Compress
    return
}
$control = Join-Path $PSScriptRoot 'Show-AccControl.ps1'
foreach ($v in @($control,$DeploymentFile)) { if ($v -match '["\x00-\x1f]') { throw 'acc_argument_invalid' } }
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($target)
$shortcut.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$shortcut.Arguments = '-NoProfile -STA -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "' + $control + '" -DeploymentFile "' + $DeploymentFile + '" -DeploymentSha256 "' + $DeploymentSha256 + '"'
$shortcut.WorkingDirectory = $PSScriptRoot
$shortcut.Description = 'Start, stop, and inspect the pinned owner-managed ACC backend'
$shortcut.Save()
