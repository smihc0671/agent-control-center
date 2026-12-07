[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$DeploymentFile,
    [Parameter(Mandatory = $true)][string]$DeploymentSha256,
    [ValidateRange(1,3600)][int]$Seconds = 600,
    [ValidateRange(0,600)][int]$WarmupSeconds = 60,
    [ValidateRange(1,30)][int]$SampleSeconds = 5
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Deployment.Common.ps1')
$d = Get-AccDeployment $DeploymentFile $DeploymentSha256
Assert-AccRelease $d.artifactRoot $d.commit $d.artifactSha256 $d.ownerSid
Assert-AccTaskBinding (Get-ScheduledTask -TaskName $d.taskName -TaskPath '\' -ErrorAction Stop) $d $DeploymentFile $DeploymentSha256
Initialize-AccLifecycleTypes
if ([Acc.Windows.LifecycleHost]::RequestBound($d.port,'status',$DeploymentSha256) -ne 'Running local-ready') { throw 'acc_measurement_not_ready' }
$listenerPid = [Acc.Windows.OwnedBackend]::ListenerPid($d.port)
if ($listenerPid -eq 0) { throw 'acc_measurement_listener_unverifiable' }
$backend = $null; $hostProcess = $null
try {
    $backend = [Acc.Windows.ObservedProcess]::new($listenerPid)
    $created = [Acc.Windows.OwnedBackend]::CreationOf($backend.Handle)
    if ([Acc.Windows.OwnedBackend]::ImageOf($backend.Handle) -ine (Join-Path $d.artifactRoot 'runtime\node.exe') -or
        [Acc.Windows.OwnedBackend]::OwnerOf($backend.Handle) -cne $d.ownerSid) { throw 'acc_measurement_backend_drift' }
    $metadata = Get-CimInstance Win32_Process -Filter "ProcessId = $listenerPid" -ErrorAction Stop
    $hostProcess = [Acc.Windows.ObservedProcess]::new([uint32]$metadata.ParentProcessId)
    if ([Acc.Windows.OwnedBackend]::ImageOf($hostProcess.Handle) -ine "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -or
        [Acc.Windows.OwnedBackend]::OwnerOf($hostProcess.Handle) -cne $d.ownerSid -or
        [Acc.Windows.OwnedBackend]::CreationOf($hostProcess.Handle) -gt $created) { throw 'acc_measurement_parent_drift' }
    Start-Sleep -Seconds $WarmupSeconds
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $processes = @($backend,$hostProcess)
    $cpu = @($processes | ForEach-Object { $_.CpuMilliseconds })
    $samples = @()
    do {
        if ($backend.Exited -or $hostProcess.Exited) { throw 'acc_measurement_process_exited' }
        foreach ($i in 0..1) {
            $samples += [pscustomobject]@{ Process=$i; WorkingSetMiB=$processes[$i].WorkingSetMiB; PrivateMiB=$processes[$i].PrivateMiB; Handles=$processes[$i].Handles }
        }
        if ($watch.Elapsed.TotalSeconds -ge $Seconds) { break }
        Start-Sleep -Milliseconds ([int][Math]::Min($SampleSeconds*1000,[Math]::Max(1,($Seconds-$watch.Elapsed.TotalSeconds)*1000)))
    } while ($true)
    $elapsed = $watch.Elapsed.TotalMilliseconds
    $summary = @()
    foreach ($i in 0..1) {
        $s = @($samples | Where-Object Process -eq $i)
        $delta = $processes[$i].CpuMilliseconds - $cpu[$i]
        $summary += [pscustomobject]@{
            Role=$(if ($i -eq 0) {'Backend'} else {'Launcher'}); Samples=$s.Count
            CpuOneCorePercent=[Math]::Round(100*$delta/$elapsed,4)
            CpuMachinePercent=[Math]::Round(100*$delta/$elapsed/[Environment]::ProcessorCount,4)
            StartWorkingSetMiB=$s[0].WorkingSetMiB; EndWorkingSetMiB=$s[-1].WorkingSetMiB
            SampledPeakWorkingSetMiB=($s | Measure-Object WorkingSetMiB -Maximum).Maximum
            SampledPeakPrivateMiB=($s | Measure-Object PrivateMiB -Maximum).Maximum
            StartHandles=$s[0].Handles; EndHandles=$s[-1].Handles
            SampledPeakHandles=($s | Measure-Object Handles -Maximum).Maximum
        }
    }
    if ($backend.Exited -or $hostProcess.Exited -or [Acc.Windows.OwnedBackend]::ListenerPid($d.port) -ne $listenerPid) { throw 'acc_measurement_identity_changed' }
    [pscustomobject]@{ Mutated=$false; ObservationSeconds=$elapsed/1000; SampleIntervalSeconds=$SampleSeconds
        Processes=$summary; ActiveWorkVerifiedAbsent=$false; PeaksAreSampledNotContinuous=$true } | ConvertTo-Json -Depth 4
} catch {
    [pscustomobject]@{ Measured=$false; Reason='identity_or_counter_unavailable'; Mutated=$false } | ConvertTo-Json -Compress
    exit 1
} finally {
    if ($null -ne $backend) { $backend.Dispose() }
    if ($null -ne $hostProcess) { $hostProcess.Dispose() }
}
