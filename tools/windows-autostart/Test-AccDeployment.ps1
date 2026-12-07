[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$DeploymentFile,
    [Parameter(Mandatory = $true)][string]$DeploymentSha256,
    [Parameter(Mandatory = $true)][string]$ExpectedNode,
    [Parameter(Mandatory = $true)][string]$ExpectedSourceRoot,
    [Parameter(Mandatory = $true)][string]$EnvironmentBinding
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Deployment.Common.ps1')
$d = Get-AccDeployment $DeploymentFile $DeploymentSha256
$source = Join-Path $d.artifactRoot 'source'
if ($d.kind -ne 'production' -or $ExpectedNode -ine (Join-Path $d.artifactRoot 'runtime\node.exe') -or
    $ExpectedSourceRoot -ine $source -or $PSScriptRoot -ine (Join-Path $source 'tools\windows-autostart')) { throw 'acc_backend_release_mismatch' }
$values = @{
    ACC_HOST = '127.0.0.1'; ACC_PORT = [string]$d.port; ACC_DATA_DIR = $d.dataDirectory
    ACC_OWNER_PASSWORD_FILE = $d.ownerPasswordFile; ACC_OPENCODE_EXECUTABLE = $d.openCodeExecutable
    ACC_OPENCODE_MODEL = $d.model; ACC_MANUAL_PROJECT_PATH = $d.projectPath
    ACC_MANUAL_PROJECT_NAME = $d.projectName; ACC_PUBLIC_ORIGIN = $d.publicOrigin
    ACC_WEB_ROOT = (Join-Path $source 'apps\web\dist')
}
$sha = [Security.Cryptography.SHA256]::Create()
try {
    $bytes = [Text.Encoding]::UTF8.GetBytes((($values.Keys | Sort-Object | ForEach-Object { $_ + '=' + $values[$_] }) -join [char]0))
    $expected = -join ($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') })
} finally { $sha.Dispose() }
if ($EnvironmentBinding -cne $expected) { throw 'acc_backend_environment_drift' }
if (Test-Path -LiteralPath ($DeploymentFile + '.hold')) { throw 'acc_maintenance_hold' }
. (Join-Path $PSScriptRoot 'Maintenance.Common.ps1')
$ticket = Get-AccVerifiedRestartTicket $DeploymentFile $DeploymentSha256 $d.ownerSid
$held = Test-Path -LiteralPath ($DeploymentFile + '.admission-hold')
if ($ticket.admissionReleased -isnot [bool] -or (-not $ticket.admissionReleased -and -not $held)) { throw 'acc_admission_hold_missing' }
if ($held) { Assert-AccAcl ($DeploymentFile + '.admission-hold') $d.ownerSid -Private }
Assert-AccProductionPreflight $d
if ($held) { 'acc_preflight_verified held' } else { 'acc_preflight_verified open' }
