# Versioned repository-only collector adapter. Dot-source AFTER the pinned historical helper/windows
# operations, in a separately approved new entrypoint. No live queries at import; old tools unchanged.
. (Join-Path $PSScriptRoot '..\windows-autostart\TaskIdentity.Common.ps1')

function Get-AccLegacyTaskIdentityObservation($Task) {
    return ([ordered]@{
        name = $Task.TaskName; path = $Task.TaskPath; state = [string]$Task.State
        enabled = $Task.Settings.Enabled; user = $Task.Principal.UserId
        runLevel = [string]$Task.Principal.RunLevel; logonType = [string]$Task.Principal.LogonType
        actions = @($Task.Actions | ForEach-Object {
            [ordered]@{ execute = $_.Execute; arguments = $_.Arguments; workingDirectory = $_.WorkingDirectory }
        })
    } | ConvertTo-Json -Depth 8 -Compress)
}

function Get-AccCollectorTaskRaw($Task, [string]$XmlHash) {
    if ($null -eq $Task -or $Task -is [Array] -or
        $Task.TaskName -cne 'Agent Control Center Manual Backend' -or $Task.TaskPath -cne '\' -or
        $XmlHash -cne $script:AccCollectorXml) { throw 'acc_collector_task_state_or_binding_refused' }
    $before = Get-AccLegacyTaskIdentityObservation $Task
    $xml = Export-ScheduledTask -TaskName 'Agent Control Center Manual Backend' -TaskPath '\' -ErrorAction Stop
    if ($xml -isnot [string]) { throw 'acc_task_xml_identity_unverifiable' }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $digest = -join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($xml)) | ForEach-Object { $_.ToString('x2') }) }
    finally { $sha.Dispose() }
    if ($digest -cne $XmlHash) { throw 'acc_collector_task_state_or_binding_refused' }
    $owner = Get-AccSid $Task.Principal.UserId -ExpectedSid $script:AccCollectorOwner -XmlSid (Get-AccTaskXmlSid $xml)
    $fresh = @(Get-ScheduledTask -TaskName 'Agent Control Center Manual Backend' -TaskPath '\' -ErrorAction Stop)
    if ($fresh.Count -ne 1 -or (Get-AccLegacyTaskIdentityObservation $fresh[0]) -cne $before -or
        (Export-ScheduledTask -TaskName 'Agent Control Center Manual Backend' -TaskPath '\' -ErrorAction Stop) -cne $xml) { throw 'acc_task_binding_changed' }
    return [pscustomobject]@{
        state = [string]$Task.State; enabled = $Task.Settings.Enabled; xmlSha256 = $digest
        ownerSid = $owner; runLevel = [string]$Task.Principal.RunLevel; logonType = [string]$Task.Principal.LogonType
    }
}
