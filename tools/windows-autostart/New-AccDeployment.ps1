[CmdletBinding()]
param(
    [ValidateSet('Plan','Write')][string]$Mode = 'Plan',
    [Parameter(Mandatory = $true)][string]$ArtifactRoot,
    [Parameter(Mandatory = $true)][ValidatePattern('^[a-f0-9]{40}$')][string]$Commit,
    [Parameter(Mandatory = $true)][ValidatePattern('^[a-f0-9]{64}$')][string]$ArtifactSha256,
    [Parameter(Mandatory = $true)][string]$OwnerPasswordFile,
    [Parameter(Mandatory = $true)][string]$ProjectPath,
    [Parameter(Mandatory = $true)][string]$PublicOrigin,
    [Parameter(Mandatory = $true)][string]$OpenCodeExecutable,
    [Parameter(Mandatory = $true)][ValidatePattern('^[a-f0-9]{64}$')][string]$OpenCodeSha256,
    [Parameter(Mandatory = $true)][string]$OutputFile,
    [string]$ProjectName = 'Manual workspace',
    [ValidateSet('OnDemand','Boot','Logon')][string]$Trigger = 'OnDemand'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Deployment.Common.ps1')
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
Assert-AccRelease $ArtifactRoot $Commit $ArtifactSha256 $sid
if (Test-Path -LiteralPath $OutputFile) { throw 'acc_descriptor_overwrite_refused' }
$parent = Split-Path -Parent $OutputFile
Assert-AccAcl $parent $sid -Private
if (Test-AccWithin $ArtifactRoot $OutputFile) { throw 'acc_descriptor_inside_release' }
foreach ($p in @($OwnerPasswordFile,$ProjectPath,$OpenCodeExecutable)) { Assert-AccOrdinaryPath $p }
if ($Mode -eq 'Plan') {
    [pscustomobject]@{ Mutated = $false; Trigger = $Trigger; Port = 43127; Kind = 'production'; ContainsPasswords = $false } | ConvertTo-Json -Compress
    return
}
$d = [ordered]@{
    version=1; kind='production'; ownerSid=$sid; taskName='Agent Control Center On Demand v2'
    trigger=$Trigger; artifactRoot=$ArtifactRoot; commit=$Commit; artifactSha256=$ArtifactSha256
    dataDirectory='F:\AgentControlCenterData'; dataIdentity=[Acc.Windows.CanonicalPath]::Identity('F:\AgentControlCenterData'); projectPath=$ProjectPath; projectName=$ProjectName
    ownerPasswordFile=$OwnerPasswordFile; publicOrigin=$PublicOrigin; openCodeExecutable=$OpenCodeExecutable
    openCodeSha256=$OpenCodeSha256; model='acc-strong'; port=43127
}
$text = $d | ConvertTo-Json -Compress
$bytes = [Text.UTF8Encoding]::new($false).GetBytes($text)
$stream = [IO.FileStream]::new($OutputFile,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
try { $stream.Write($bytes,0,$bytes.Length) } finally { $stream.Dispose() }
$digest = (Get-FileHash -LiteralPath $OutputFile -Algorithm SHA256).Hash.ToLowerInvariant()
$null = Get-AccDeployment $OutputFile $digest
[pscustomobject]@{ Written = $true; DeploymentSha256 = $digest; Activated = $false } | ConvertTo-Json -Compress
