[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$DeploymentFile,
    [Parameter(Mandatory = $true)][string]$DeploymentSha256
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Deployment.Common.ps1')
$deployment = Get-AccDeployment $DeploymentFile $DeploymentSha256
if ($deployment.kind -ne 'production' -or $PSScriptRoot -ine (Join-Path $deployment.artifactRoot 'source\tools\windows-autostart')) { throw 'acc_controller_release_mismatch' }
Assert-AccRelease $deployment.artifactRoot $deployment.commit $deployment.artifactSha256 $deployment.ownerSid
$TaskName = $deployment.taskName
$Port = $deployment.port
$PublicOrigin = $deployment.publicOrigin
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Initialize-AccLifecycleTypes
$uri = [Uri]$PublicOrigin
if ($uri.Scheme -ne 'https' -or $uri.AbsoluteUri.TrimEnd('/') -ne $PublicOrigin -or
    $uri.UserInfo -ne '' -or -not $uri.Host.EndsWith('.ts.net', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'An exact private Tailscale HTTPS origin is required.'
}
function Get-ReviewedTask {
    $task = Get-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction Stop
    if ((Get-FileHash -LiteralPath $DeploymentFile -Algorithm SHA256).Hash -ine $DeploymentSha256) { throw 'acc_deployment_drift' }
    Assert-AccTaskBinding $task $deployment $DeploymentFile $DeploymentSha256
    return $task
}
$form = [Windows.Forms.Form]::new()
$form.Text = 'Agent Control Center'
$form.ClientSize = [Drawing.Size]::new(520, 240)
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$status = [Windows.Forms.Label]::new()
$status.SetBounds(20, 20, 480, 65)
$status.Text = 'Checking local backend...'
$form.Controls.Add($status)
$detail = [Windows.Forms.Label]::new()
$detail.SetBounds(20, 150, 480, 75)
$form.Controls.Add($detail)
$start = [Windows.Forms.Button]::new(); $start.Text = 'Start ACC'; $start.SetBounds(20, 95, 140, 35)
$stop = [Windows.Forms.Button]::new(); $stop.Text = 'Stop ACC'; $stop.SetBounds(180, 95, 140, 35)
$open = [Windows.Forms.Button]::new(); $open.Text = 'Open ACC'; $open.SetBounds(340, 95, 140, 35)
$form.Controls.AddRange(@($start, $stop, $open))
$script:pending = ''; $script:deadline = [DateTime]::MinValue
function Update-State {
    try {
        $task = Get-ReviewedTask
        $automatic = @($task.Triggers | Where-Object { $null -ne $_ }).Count -gt 0
        $detail.Text = 'Startup: ' + $(if ($automatic) { 'Automatic' } else { 'On-demand' }) +
            ". Only Running confirms local readiness; iPhone/tailnet reachability requires a remote check."
        try {
            $state = [Acc.Windows.LifecycleHost]::RequestBound($Port, 'status', $DeploymentSha256)
            $script:pending = ''
        } catch {
            $listening = @([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() |
                Where-Object { $_.Port -eq $Port }).Count -gt 0
            $info = Get-ScheduledTaskInfo -TaskName $TaskName -TaskPath '\'
            if ($script:pending -eq 'Stopping' -and -not $listening -and
                [string]$task.State -ne 'Running' -and $info.LastTaskResult -eq 0) {
                $script:pending = ''; $state = 'Stopped'
            } elseif ($script:pending -ne '' -and [DateTime]::UtcNow -lt $script:deadline) {
                $state = $script:pending
            } elseif ($listening -or [string]$task.State -eq 'Running') {
                $state = 'Failed control unavailable; backend ownership/readiness unverified'
            } elseif ($info.LastTaskResult -notin @(0, 267011)) {
                $state = 'Failed task result ' + $info.LastTaskResult
            } else { $state = 'Stopped' }
        }
        $status.Text = $state
        $start.Enabled = $state -eq 'Stopped' -or $state.StartsWith('Failed task result ')
        $stop.Enabled = $state.StartsWith('Running') -or $state.StartsWith('Starting') -or $state -eq 'Failed health_unavailable'
        $open.Enabled = $state.StartsWith('Running')
    } catch {
        $status.Text = 'Failed: ' + $_.Exception.Message
        $start.Enabled = $false; $stop.Enabled = $false; $open.Enabled = $false
    }
}
$start.Add_Click({
    try {
        $null = Get-ReviewedTask
        Start-ScheduledTask -TaskName $TaskName -TaskPath '\'
        $script:pending = 'Starting'; $script:deadline = [DateTime]::UtcNow.AddSeconds(130)
        Update-State
    } catch { $status.Text = 'Failed: scheduled start was rejected. ' + $_.Exception.Message }
})
$stop.Add_Click({
    try {
        $null = Get-ReviewedTask
        $status.Text = [Acc.Windows.LifecycleHost]::RequestBound($Port, 'stop', $DeploymentSha256)
        $script:pending = 'Stopping'; $script:deadline = [DateTime]::UtcNow.AddSeconds(20)
    } catch { $status.Text = 'Failed: local stop was not acknowledged; no process was adopted.' }
})
$open.Add_Click({ [Diagnostics.Process]::Start($PublicOrigin) | Out-Null })
$timer = [Windows.Forms.Timer]::new(); $timer.Interval = 3000
$timer.Add_Tick({ Update-State }); $timer.Start()
$form.Add_Shown({ Update-State })
try { [Windows.Forms.Application]::Run($form) }
finally { $timer.Stop(); $timer.Dispose(); $form.Dispose() }
