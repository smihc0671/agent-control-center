param([string]$Node, [string]$Fixture, [string]$Record, [int]$Port, [string]$Behavior = 'graceful', [string]$Binding)
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\tools\windows-autostart'))
Add-Type -Path @((Join-Path $root 'AccProcessNative.cs'), (Join-Path $root 'AccLifecycleHost.cs'))
$token = 'a' * 64
$pipe = 'acc-backend-' + [Guid]::NewGuid().ToString('N') + '0123456789abcdef'
$values = @{
    SystemRoot = $env:SystemRoot; PATH = $env:PATH; TEMP = $env:TEMP
    ACC_LIFECYCLE_TOKEN = $token; ACC_LIFECYCLE_PIPE = $pipe
    FIXTURE_PORT = [string]$Port; FIXTURE_RECORD = $Record; FIXTURE_BEHAVIOR = $Behavior
}
$block = (($values.Keys | Sort-Object | ForEach-Object { $_ + '=' + $values[$_] }) -join [char]0) + [char]0 + [char]0
$audit = [Action[string]] { param($eventName) [Console]::Out.WriteLine($eventName) }
if ($Binding) { exit [Acc.Windows.LifecycleHost]::RunBound($Node, @($Fixture), $PSScriptRoot, $block, $Port, $pipe, $token, [IO.Path]::GetDirectoryName($Record), $audit, $Binding) }
exit [Acc.Windows.LifecycleHost]::Run($Node, @($Fixture), $PSScriptRoot, $block, $Port, $pipe, $token, [IO.Path]::GetDirectoryName($Record), $audit)
