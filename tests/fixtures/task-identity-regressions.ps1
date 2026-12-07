# All account/task APIs below are fixtures. Never queries SAM/Scheduler or changes host state.
param([string]$Repository)
$ErrorActionPreference = 'Stop'
. (Join-Path $Repository 'tools\windows-autostart\Deployment.Common.ps1')
. (Join-Path $Repository 'tools\windows-staging\LegacyTaskIdentity.v2.ps1')
$script:owner = 'S-1-5-21-1-2-3-1001'
$script:foreign = 'S-1-5-21-1-2-3-1002'
$script:results = @()
function New-User($Name = 'Sam', $Sid = $script:owner, $Enabled = $true) {
    return [pscustomobject]@{ Name = $Name; SID = [pscustomobject]@{ Value = $Sid }; Enabled = $Enabled }
}
function Get-AccLocalSamUsers {
    $script:reads++
    if ($script:mode -eq 'sam-denied') { throw 'fixture sensitive account detail' }
    if ($script:reads -gt 1) {
        switch ($script:mode) {
            'sid-race' { return New-User 'Sam' $script:foreign }
            'disable-race' { return New-User 'Sam' $script:owner $false }
            'rename-race' { return New-User 'Renamed' }
            'duplicate-race' { return @((New-User),(New-User)) }
        }
    }
    return $script:users
}
function Get-AccAccountForSid($Sid) {
    $script:reverseReads++
    if ($script:mode -eq 'reverse-denied') { throw 'fixture sensitive account detail' }
    if ($script:mode -eq 'authority-race' -and $script:reverseReads -gt 1) { return 'Other\Sam' }
    return $script:canonical
}
function Get-AccSidForAccount($Account) {
    $script:lookups += @($Account)
    if (-not $Account.Contains('\') -or $script:mode -eq 'unmapped') { throw 'fixture sensitive account detail' }
    return $script:translated
}
function Export-ScheduledTask {
    param($TaskName, $TaskPath)
    if ($script:mode -eq 'xml-denied') { throw 'fixture sensitive task detail' }
    $script:exports++
    if ($script:mode -eq 'xml-race' -and $script:exports -gt 1) { return $script:xml + ' ' }
    return $script:xml
}
function Get-ScheduledTask {
    param($TaskName, $TaskPath)
    switch ($script:mode) {
        'task-missing' { return @() }
        'task-duplicate' { return @($script:task,$script:task) }
        'action-race' { $script:task.Actions[0].Arguments += ' -unexpected' }
        'task-owner-race' { $script:task.Principal.UserId = $script:foreign }
    }
    return $script:task
}
function Reset-Fixture {
    $script:mode = ''; $script:reads = 0; $script:reverseReads = 0; $script:exports = 0
    $script:users = @((New-User)); $script:canonical = 'Authority\Sam'
    $script:translated = $script:owner; $script:lookups = @()
    $script:xml = '<Task xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Principals><Principal><UserId>' + $script:owner + '</UserId></Principal></Principals></Task>'
    $script:d = [pscustomobject]@{ ownerSid = $script:owner; taskName = 'ACC fixture'; trigger = 'OnDemand'; artifactRoot = (Join-Path $Repository '.tmp\identity-inert') }
    $script:file = Join-Path $Repository '.tmp\identity-inert.json'; $script:digest = 'a' * 64
    $script:task = [pscustomobject]@{
        TaskName = $script:d.taskName; TaskPath = '\'; State = 'Ready'
        Principal = [pscustomobject]@{ UserId = 'Sam'; RunLevel = 'Limited'; LogonType = 'S4U' }
        Actions = @([pscustomobject]@{
            Execute = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
            WorkingDirectory = (Join-Path $script:d.artifactRoot 'source')
            Arguments = (Get-AccTaskArguments (Join-Path $script:d.artifactRoot 'source\tools\windows-autostart\Start-AccManual.ps1') $script:file $script:digest)
        })
        Settings = [pscustomobject]@{ Enabled = $true; MultipleInstances = 'IgnoreNew'; RestartCount = 3 }; Triggers = @()
    }
}
function Case([string]$Name, [bool]$Accept, [scriptblock]$Action) {
    Reset-Fixture
    $passed = $false
    try { & $Action | Out-Null; $passed = $Accept }
    catch { $passed = -not $Accept -and $_.Exception.Message -cmatch '^acc_' }
    $script:results += @([pscustomobject]@{ name = $Name; passed = $passed })
}
function Resolve-Fixture($Identity = 'Sam', $Expected = $script:owner, $Xml = $script:owner) {
    $actual = Get-AccSid $Identity -ExpectedSid $Expected -XmlSid $Xml
    if ($actual -cne $Expected) { throw 'fixture_wrong_returned_sid' }
}
Case 'bare SAM uses authoritative qualified round trip' $true {
    Resolve-Fixture
    if ($script:lookups.Count -ne 1 -or $script:lookups[0] -cne 'Authority\Sam' -or $script:reads -ne 2) { throw 'fixture_wrong_lookup' }
}
Case 'ordinal case-insensitive SAM representation' $true { Resolve-Fixture 'sAM' }
Case 'SID representation' $true { Resolve-Fixture $script:owner }
Case 'qualified representation' $true { Resolve-Fixture 'Authority\Sam' }
Case 'bare identity without XML authority' $false { Get-AccSid 'Sam' }
Case 'missing SAM' $false { $script:users = @(); Resolve-Fixture }
Case 'ambiguous SAM' $false { $script:users += New-User 'sAM' $script:foreign; Resolve-Fixture }
Case 'duplicate SID' $false { $script:users += New-User 'Other'; Resolve-Fixture }
Case 'disabled SAM' $false { $script:users = @((New-User 'Sam' $script:owner $false)); Resolve-Fixture }
Case 'nonboolean enabled' $false { $script:users = @((New-User 'Sam' $script:owner 'true')); Resolve-Fixture }
Case 'foreign SAM SID' $false { $script:users = @((New-User 'Sam' $script:foreign)); Resolve-Fixture }
Case 'display name cannot replace SAM' $false { Resolve-Fixture 'Display Name' }
Case 'UPN cannot be guessed' $false { Resolve-Fixture 'Sam@example.invalid' }
Case 'no trimming' $false { Resolve-Fixture ' Sam' }
Case 'control character' $false { Resolve-Fixture "Sam`n" }
Case 'malformed SID' $false { Resolve-Fixture 'S-1-invalid' }
Case 'foreign SID representation' $false { Resolve-Fixture $script:foreign }
Case 'foreign qualified mapping' $false { $script:translated = $script:foreign; Resolve-Fixture 'Authority\Sam' }
Case 'XML SID mismatch' $false { Resolve-Fixture 'Sam' $script:owner $script:foreign }
Case 'missing XML SID' $false { Resolve-Fixture 'Sam' $script:owner '' }
Case 'reverse suffix mismatch' $false { $script:canonical = 'Authority\Other'; Resolve-Fixture }
Case 'unqualified reverse lookup' $false { $script:canonical = 'Sam'; Resolve-Fixture }
Case 'ambiguous reverse qualification' $false { $script:canonical = 'A\B\Sam'; Resolve-Fixture }
Case 'foreign round trip' $false { $script:translated = $script:foreign; Resolve-Fixture }
foreach ($fault in @('sam-denied','reverse-denied','unmapped','sid-race','disable-race','rename-race','duplicate-race','authority-race')) {
    Case $fault $false { $script:mode = $fault; Resolve-Fixture }
}
Case 'XML canonical singleton SID' $true { if ((Get-AccTaskXmlSid $script:xml) -cne $script:owner) { throw 'fixture_xml' } }
Case 'XML namespace mismatch' $false { Get-AccTaskXmlSid ($script:xml.Replace('http://schemas.microsoft.com/windows/2004/02/mit/task','urn:wrong')) }
Case 'XML duplicate principals' $false { Get-AccTaskXmlSid ($script:xml.Replace('</Principals>','<Principal><UserId>'+ $script:owner +'</UserId></Principal></Principals>')) }
Case 'XML group principal' $false { Get-AccTaskXmlSid ($script:xml.Replace('</Principal>','<GroupId>S-1-5-32-544</GroupId></Principal>')) }
Case 'XML DTD forbidden' $false { Get-AccTaskXmlSid ('<!DOCTYPE Task [<!ENTITY x "fixture">]>' + $script:xml) }
Case 'XML malformed' $false { Get-AccTaskXmlSid '<Task' }
Case 'XML name is not authoritative SID' $false { Get-AccTaskXmlSid ($script:xml.Replace($script:owner,'Authority\Sam')) }
Case 'full installer/controller binding' $true { Assert-AccTaskBinding $script:task $script:d $script:file $script:digest }
foreach ($fault in @('xml-denied','xml-race','task-missing','task-duplicate','action-race','task-owner-race')) {
    Case $fault $false { $script:mode = $fault; Assert-AccTaskBinding $script:task $script:d $script:file $script:digest }
}
Case 'Logon trigger SAM representation' $true {
    $script:d.trigger = 'Logon'; $script:task.Principal.LogonType = 'Interactive'
    $script:task.Triggers = @([pscustomobject]@{ UserId = 'Sam'; CimClass = [pscustomobject]@{ CimClassName = 'MSFT_TaskLogonTrigger' } })
    Assert-AccTaskBinding $script:task $script:d $script:file $script:digest
}
Case 'foreign Logon trigger' $false {
    $script:d.trigger = 'Logon'; $script:task.Principal.LogonType = 'Interactive'
    $script:task.Triggers = @([pscustomobject]@{ UserId = $script:foreign; CimClass = [pscustomobject]@{ CimClassName = 'MSFT_TaskLogonTrigger' } })
    Assert-AccTaskBinding $script:task $script:d $script:file $script:digest
}
function Collector-Fixture {
    $script:task.TaskName = 'Agent Control Center Manual Backend'
    $script:AccCollectorOwner = $script:owner
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $script:AccCollectorXml = -join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($script:xml)) | ForEach-Object { $_.ToString('x2') }) }
    finally { $sha.Dispose() }
    $raw = Get-AccCollectorTaskRaw $script:task $script:AccCollectorXml
    if ($raw.ownerSid -cne $script:owner -or $raw.xmlSha256 -cne $script:AccCollectorXml) { throw 'fixture_collector' }
}
Case 'versioned collector shared resolver' $true { Collector-Fixture }
Case 'collector task race' $false { $script:mode = 'action-race'; Collector-Fixture }
Case 'collector XML race' $false { $script:mode = 'xml-race'; Collector-Fixture }
Case 'collector foreign identity' $false { $script:users = @((New-User 'Sam' $script:foreign)); Collector-Fixture }
$script:results | ConvertTo-Json -Compress
