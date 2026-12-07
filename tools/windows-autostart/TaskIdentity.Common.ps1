# Read-only identity mapping. Import performs no account/task queries. Never logs account names.
Set-StrictMode -Version Latest

function ConvertTo-AccCanonicalSid {
    param([string]$Value)
    if ($Value -cnotmatch '^S-1-\d+(?:-\d+)+$') { throw 'acc_principal_sid_unverifiable' }
    try {
        $sid = [Security.Principal.SecurityIdentifier]::new($Value).Value
        if ($sid -cne $Value) { throw 'acc_principal_sid_unverifiable' }
        return $sid
    } catch { throw 'acc_principal_sid_unverifiable' }
}

function Get-AccTaskXmlSid {
    param([string]$Text)
    if ([string]::IsNullOrWhiteSpace($Text) -or $Text.Length -gt 1048576) { throw 'acc_task_xml_identity_unverifiable' }
    $reader = $null
    try {
        $settings = [Xml.XmlReaderSettings]::new()
        $settings.DtdProcessing = [Xml.DtdProcessing]::Prohibit
        $settings.XmlResolver = $null
        $settings.MaxCharactersInDocument = 1048576
        $reader = [Xml.XmlReader]::Create([IO.StringReader]::new($Text), $settings)
        $doc = [Xml.XmlDocument]::new(); $doc.XmlResolver = $null; $doc.Load($reader)
        $ns = [Xml.XmlNamespaceManager]::new($doc.NameTable)
        $ns.AddNamespace('t', 'http://schemas.microsoft.com/windows/2004/02/mit/task')
        $principals = $doc.SelectNodes('/t:Task/t:Principals/t:Principal', $ns)
        $users = $doc.SelectNodes('/t:Task/t:Principals/t:Principal/t:UserId', $ns)
        if ($doc.SelectNodes('/t:Task/t:Principals', $ns).Count -ne 1 -or $principals.Count -ne 1 -or $users.Count -ne 1 -or
            $doc.SelectNodes('/t:Task/t:Principals/t:Principal/t:GroupId', $ns).Count -ne 0) { throw 'acc_task_xml_identity_unverifiable' }
        return ConvertTo-AccCanonicalSid $users[0].InnerText
    } catch { throw 'acc_task_xml_identity_unverifiable' }
    finally { if ($null -ne $reader) { $reader.Dispose() } }
}

# Small Windows API boundaries allow isolated negative/race fixtures without any real lookups.
function Get-AccLocalSamUsers { Get-LocalUser -ErrorAction Stop }
function Get-AccAccountForSid([string]$Sid) {
    return ([Security.Principal.SecurityIdentifier]::new($Sid)).Translate([Security.Principal.NTAccount]).Value
}
function Get-AccSidForAccount([string]$Account) {
    return ([Security.Principal.NTAccount]::new($Account)).Translate([Security.Principal.SecurityIdentifier]).Value
}
function Get-AccSamBinding([string]$Name) {
    $users = @(Get-AccLocalSamUsers)
    if ($users.Count -gt 128) { throw 'acc_principal_sid_unverifiable' }
    $matches = @($users | Where-Object { [string]::Equals($_.Name, $Name, [StringComparison]::OrdinalIgnoreCase) })
    if ($matches.Count -ne 1 -or $matches[0].Name -isnot [string] -or
        $matches[0].Enabled -isnot [bool] -or -not $matches[0].Enabled) { throw 'acc_principal_sid_unverifiable' }
    $sid = ConvertTo-AccCanonicalSid $matches[0].SID.Value
    if (@($users | Where-Object { $_.SID.Value -ceq $sid }).Count -ne 1) { throw 'acc_principal_sid_unverifiable' }
    return [pscustomobject]@{ Name = $matches[0].Name; Sid = $sid }
}

function Get-AccSid {
    param([string]$Identity, [string]$ExpectedSid, [string]$XmlSid)
    try {
        if ([string]::IsNullOrWhiteSpace($Identity) -or $Identity.Length -gt 512 -or
            $Identity -match '[\x00-\x1f]' -or $Identity -cne $Identity.Trim()) { throw 'acc_principal_sid_unverifiable' }
        $bound = $PSBoundParameters.ContainsKey('ExpectedSid') -or $PSBoundParameters.ContainsKey('XmlSid')
        if ($bound) {
            $expected = ConvertTo-AccCanonicalSid $ExpectedSid
            if ((ConvertTo-AccCanonicalSid $XmlSid) -cne $expected) { throw 'acc_principal_sid_unverifiable' }
        }
        if ($Identity -cmatch '^S-1-') { $actual = ConvertTo-AccCanonicalSid $Identity }
        elseif ($Identity.Contains('\')) {
            $parts = $Identity.Split('\')
            if ($parts.Count -ne 2 -or [string]::IsNullOrWhiteSpace($parts[0]) -or
                [string]::IsNullOrWhiteSpace($parts[1])) { throw 'acc_principal_sid_unverifiable' }
            $actual = ConvertTo-AccCanonicalSid (Get-AccSidForAccount $Identity)
        } else {
            # No bare lookup/fallback: select the real SID by unique current SAM name first.
            if (-not $bound -or $Identity.Contains('@')) { throw 'acc_principal_sid_unverifiable' }
            $sam = Get-AccSamBinding $Identity
            if ($sam.Sid -cne $expected) { throw 'acc_principal_sid_unverifiable' }
            $canonical = Get-AccAccountForSid $sam.Sid
            if ($canonical -isnot [string] -or $canonical.Length -gt 512 -or $canonical -match '[\x00-\x1f]') { throw 'acc_principal_sid_unverifiable' }
            $parts = $canonical.Split('\')
            if ($parts.Count -ne 2 -or [string]::IsNullOrWhiteSpace($parts[0]) -or
                -not [string]::Equals($parts[1], $sam.Name, [StringComparison]::OrdinalIgnoreCase)) { throw 'acc_principal_sid_unverifiable' }
            $actual = ConvertTo-AccCanonicalSid (Get-AccSidForAccount $canonical)
            $after = Get-AccSamBinding $Identity
            if ($after.Sid -cne $sam.Sid -or $after.Name -cne $sam.Name -or
                (Get-AccAccountForSid $after.Sid) -cne $canonical) { throw 'acc_principal_sid_unverifiable' }
        }
        if ($bound -and $actual -cne $expected) { throw 'acc_principal_sid_unverifiable' }
        return $actual
    } catch { throw 'acc_principal_sid_unverifiable' }
}
