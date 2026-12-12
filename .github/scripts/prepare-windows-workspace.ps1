Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:GITHUB_RUN_ID -notmatch '^\d+$' -or $env:GITHUB_RUN_ATTEMPT -notmatch '^\d+$' -or
    $env:GITHUB_SHA -notmatch '^[0-9a-f]{40}$') {
    throw 'This fixture workspace is only for a disposable GitHub-hosted runner.'
}

# The standalone native launcher intentionally uses the conventional Node
# installation. Align that disposable runner dependency with setup-node rather
# than silently running the composition fixture under the image's older Node.
$node = (Get-Command node.exe -CommandType Application).Source
if ((& $node --version) -cne 'v24.19.0') { throw 'Pinned CI Node runtime is unavailable.' }
$nativeNode = Join-Path $env:ProgramFiles 'nodejs\node.exe'
if ($node -ine $nativeNode) {
    if (-not (Test-Path -LiteralPath $nativeNode -PathType Leaf) -or
        ((Get-Item -LiteralPath $nativeNode).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Unexpected conventional Node installation.'
    }
    Copy-Item -LiteralPath $node -Destination $nativeNode -Force
}
if ((Get-FileHash -LiteralPath $node -Algorithm SHA256).Hash -cne
    (Get-FileHash -LiteralPath $nativeNode -Algorithm SHA256).Hash) {
    throw 'Native fixture Node runtime differs from setup-node.'
}

# The image's D:\a ancestors can belong to its provisioning identity. Create a
# new trusted namespace instead of changing an existing runner directory's ACL.
. (Join-Path $env:GITHUB_WORKSPACE 'tools\windows-autostart\Maintenance.Common.ps1')
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$root = Join-Path ($env:SystemDrive + '\') ("acc-ci-$env:GITHUB_RUN_ID-$env:GITHUB_RUN_ATTEMPT")
if (Test-Path -LiteralPath $root) { throw 'CI fixture workspace already exists.' }
New-AccPrivateDirectory $root $sid

$source = Join-Path $root 'source'
git -c "safe.directory=$env:GITHUB_WORKSPACE" clone --no-local --no-hardlinks -- $env:GITHUB_WORKSPACE $source
if ($LASTEXITCODE -ne 0) { throw 'CI fixture clone failed.' }

# Git and the strict owner-local launcher need an explicit owner, even when the
# hosted account's elevated token defaults new filesystem objects to Administrators.
$acl = Get-Acl -LiteralPath $source
$acl.SetOwner([Security.Principal.SecurityIdentifier]::new($sid))
Set-Acl -LiteralPath $source -AclObject $acl
Assert-AccAcl $source $sid -Private
$head = git -C $source rev-parse HEAD
if ($LASTEXITCODE -ne 0 -or $head -cne $env:GITHUB_SHA) { throw 'CI fixture commit mismatch.' }

[IO.File]::AppendAllText($env:GITHUB_ENV, "ACC_CI_WORKSPACE=$source`n", [Text.UTF8Encoding]::new($false))
"Owner-private CI workspace prepared for commit $head"
