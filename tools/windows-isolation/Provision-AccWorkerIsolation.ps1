[CmdletBinding()]
param(
    [ValidateSet('Plan', 'Provision', 'Rollback', 'Test')]
    [string]$Mode = 'Plan',
    [string]$RepositoryPath,
    [string]$SandboxRoot,
    [string]$OwnerProfilePath,
    [string]$OpenCodeSourcePath,
    [string]$NodeSourcePath,
    [string]$ProbeSourcePath,
    [string]$ProcessProbeSourcePath,
    [string]$ControllerTargetSourcePath,
    [string]$BackupRoot,
    [string]$TestRoot,
    [string]$TestAccountName
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Assert-ValidLocalAccountName {
    param([string]$Name)
    if ([string]::IsNullOrWhiteSpace($Name) -or $Name.Length -gt 20 -or
        $Name -notmatch '^[A-Za-z0-9._-]+$' -or $Name.EndsWith('.') -or $Name -match '^\.+$') {
        throw 'Local account name must contain 1-20 ASCII letters, digits, periods, underscores, or hyphens; it cannot end in a period or contain only periods.'
    }
}

$AccountName = 'ACCWorker'
if ($PSBoundParameters.ContainsKey('TestAccountName')) {
    if ($Mode -ne 'Test') { throw 'TestAccountName is accepted only in disposable Test mode.' }
    $AccountName = $TestAccountName
}
Assert-ValidLocalAccountName $AccountName

# Resolve portable defaults only when the caller did not provide that parameter.
$scriptRepositoryPath = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
if (-not $PSBoundParameters.ContainsKey('RepositoryPath')) {
    $RepositoryPath = $scriptRepositoryPath
}
if (-not $PSBoundParameters.ContainsKey('SandboxRoot')) {
    $repositoryVolumeRoot = [IO.Path]::GetPathRoot($scriptRepositoryPath)
    $SandboxRoot = Join-Path $repositoryVolumeRoot 'ACC-WorkerSandbox'
}
if (-not $PSBoundParameters.ContainsKey('OwnerProfilePath')) {
    $OwnerProfilePath = [Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)
}
if (-not $PSBoundParameters.ContainsKey('OpenCodeSourcePath')) {
    $applicationDataPath = [Environment]::GetFolderPath([Environment+SpecialFolder]::ApplicationData)
    $OpenCodeSourcePath = Join-Path $applicationDataPath 'npm\node_modules\opencode-ai\bin\opencode.exe'
}
if (-not $PSBoundParameters.ContainsKey('NodeSourcePath')) {
    $programFilesPath = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFiles)
    $NodeSourcePath = Join-Path $programFilesPath 'nodejs\node.exe'
}
if (-not $PSBoundParameters.ContainsKey('ProbeSourcePath')) {
    $ProbeSourcePath = Join-Path $scriptRepositoryPath 'tests\fixtures\windows-isolation-probe.mjs'
}
if (-not $PSBoundParameters.ContainsKey('ProcessProbeSourcePath')) {
    $ProcessProbeSourcePath = Join-Path $scriptRepositoryPath 'tools\windows-isolation\AccProcessAccessProbe.cs'
}
if (-not $PSBoundParameters.ContainsKey('ControllerTargetSourcePath')) {
    $ControllerTargetSourcePath = Join-Path $scriptRepositoryPath 'tests\fixtures\protected-controller-target.mjs'
}
if (-not $PSBoundParameters.ContainsKey('BackupRoot')) {
    $localApplicationDataPath = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
    $BackupRoot = Join-Path $localApplicationDataPath 'AgentControlCenter\R4IsolationAclBackup'
}
if (-not $PSBoundParameters.ContainsKey('TestRoot')) {
    $TestRoot = Join-Path $scriptRepositoryPath '.tmp\windows-isolation-provisioning-test'
}

$EntropyText = 'AgentControlCenter:R4:WorkerCredential:v1'
$ManifestVersion = 5
$IsolationProbeProtocolVersion = 1
$ProcessProbeProtocolVersion = 1
$ReparseAttribute = 0x400
$DirectoryAttribute = 0x10
$JunctionTag = [uint32]2684354563
$SymbolicLinkTag = [uint32]2684354572

$nativeSource = @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

public sealed class AccPathInfo
{
    public string FinalPath { get; set; }
    public uint VolumeSerial { get; set; }
    public uint FileIndexHigh { get; set; }
    public uint FileIndexLow { get; set; }
    public uint Attributes { get; set; }
    public uint ReparseTag { get; set; }
    public uint NumberOfLinks { get; set; }
}

public static class AccIsolationNative
{
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const uint TOKEN_QUERY = 0x0008;
    private const uint FILE_READ_ATTRIBUTES = 0x80;
    private const uint DELETE = 0x00010000;
    private const uint FILE_SHARE_READ = 0x1;
    private const uint FILE_SHARE_WRITE = 0x2;
    private const uint FILE_SHARE_DELETE = 0x4;
    private const uint OPEN_EXISTING = 3;
    private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
    private const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
    private const uint INVALID_FILE_ATTRIBUTES = 0xffffffff;
    private const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
    private const int FileAttributeTagInfo = 9;
    private const int FileDispositionInfo = 4;
    private const int ProcessProtectionLevelInfo = 7;
    private const int TokenUser = 1;
    private const int ERROR_INSUFFICIENT_BUFFER = 122;
    private const uint PROTECTION_LEVEL_NONE = 0xfffffffe;

    [StructLayout(LayoutKind.Sequential)]
    private struct BY_HANDLE_FILE_INFORMATION
    {
        public uint FileAttributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME CreationTime;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastAccessTime;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWriteTime;
        public uint VolumeSerialNumber;
        public uint FileSizeHigh;
        public uint FileSizeLow;
        public uint NumberOfLinks;
        public uint FileIndexHigh;
        public uint FileIndexLow;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FILE_ATTRIBUTE_TAG_INFO
    {
        public uint FileAttributes;
        public uint ReparseTag;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FILE_DISPOSITION_INFO
    {
        [MarshalAs(UnmanagedType.U1)]
        public bool DeleteFile;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_PROTECTION_LEVEL_INFORMATION
    {
        public uint ProtectionLevel;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SID_AND_ATTRIBUTES
    {
        public IntPtr Sid;
        public uint Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TOKEN_USER
    {
        public SID_AND_ATTRIBUTES User;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint desiredAccess, bool inheritHandle, uint processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetProcessInformation(IntPtr process, int informationClass,
        out PROCESS_PROTECTION_LEVEL_INFORMATION information, uint informationSize);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, uint desiredAccess, out IntPtr token);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int informationClass,
        IntPtr information, uint informationSize, out uint returnLength);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern uint GetLengthSid(IntPtr sid);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateFileW(string fileName, uint desiredAccess, uint shareMode,
        IntPtr securityAttributes, uint creationDisposition, uint flagsAndAttributes, IntPtr templateFile);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandleW(IntPtr file, StringBuilder filePath,
        uint filePathSize, uint flags);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(IntPtr file, out BY_HANDLE_FILE_INFORMATION info);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandleEx(IntPtr file, int infoClass,
        out FILE_ATTRIBUTE_TAG_INFO info, uint size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetFileInformationByHandle(IntPtr file, int infoClass,
        ref FILE_DISPOSITION_INFO info, uint size);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFileAttributesW(string fileName);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    public static bool ExistsNoFollow(string path)
    {
        uint attributes = GetFileAttributesW(path);
        if (attributes != INVALID_FILE_ATTRIBUTES) return true;
        int error = Marshal.GetLastWin32Error();
        if (error == 2 || error == 3) return false;
        throw new Win32Exception(error, "GetFileAttributesW failed");
    }

    public static bool IsProtectedProcess(uint processId)
    {
        IntPtr process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, processId);
        if (process == IntPtr.Zero)
            throw new Win32Exception(Marshal.GetLastWin32Error(), "OpenProcess failed");
        try
        {
            PROCESS_PROTECTION_LEVEL_INFORMATION information;
            if (!GetProcessInformation(process, ProcessProtectionLevelInfo, out information,
                (uint)Marshal.SizeOf(typeof(PROCESS_PROTECTION_LEVEL_INFORMATION))))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "GetProcessInformation failed");
            return information.ProtectionLevel != PROTECTION_LEVEL_NONE;
        }
        finally { CloseHandle(process); }
    }

    public static bool IsSystemProcess(uint processId)
    {
        IntPtr process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, processId);
        if (process == IntPtr.Zero)
            throw new Win32Exception(Marshal.GetLastWin32Error(), "OpenProcess failed");
        try
        {
            IntPtr token;
            if (!OpenProcessToken(process, TOKEN_QUERY, out token))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "OpenProcessToken failed");
            try
            {
                uint length = 0;
                GetTokenInformation(token, TokenUser, IntPtr.Zero, 0, out length);
                int error = Marshal.GetLastWin32Error();
                if (length == 0 || error != ERROR_INSUFFICIENT_BUFFER)
                    throw new Win32Exception(error, "GetTokenInformation length query failed");
                IntPtr buffer = Marshal.AllocHGlobal((int)length);
                try
                {
                    if (!GetTokenInformation(token, TokenUser, buffer, length, out length))
                        throw new Win32Exception(Marshal.GetLastWin32Error(), "GetTokenInformation failed");
                    TOKEN_USER user = (TOKEN_USER)Marshal.PtrToStructure(buffer, typeof(TOKEN_USER));
                    byte[] sid = new byte[GetLengthSid(user.User.Sid)];
                    Marshal.Copy(user.User.Sid, sid, 0, sid.Length);
                    return String.Equals(new SecurityIdentifier(sid, 0).Value, "S-1-5-18",
                        StringComparison.Ordinal);
                }
                finally { Marshal.FreeHGlobal(buffer); }
            }
            finally { CloseHandle(token); }
        }
        finally { CloseHandle(process); }
    }

    public static AccPathInfo Inspect(string path, bool openReparsePoint)
    {
        uint flags = FILE_FLAG_BACKUP_SEMANTICS;
        if (openReparsePoint) flags |= FILE_FLAG_OPEN_REPARSE_POINT;
        IntPtr handle = Open(path, FILE_READ_ATTRIBUTES, flags);
        try { return InspectHandle(handle); }
        finally { CloseHandle(handle); }
    }

    public static void DeleteVerifiedRegularFile(string path, uint volumeSerial,
        uint fileIndexHigh, uint fileIndexLow, string expectedSha256)
    {
        IntPtr handle = Open(path, FILE_READ_ATTRIBUTES | DELETE,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
        try
        {
            AccPathInfo current = InspectHandle(handle);
            if ((current.Attributes & (FILE_ATTRIBUTE_REPARSE_POINT | 0x10)) != 0 ||
                current.VolumeSerial != volumeSerial || current.FileIndexHigh != fileIndexHigh ||
                current.FileIndexLow != fileIndexLow || current.NumberOfLinks != 1)
                throw new InvalidOperationException("Regular file identity changed before deletion.");
            string actualHash;
            using (var stream = new System.IO.FileStream(path, System.IO.FileMode.Open,
                System.IO.FileAccess.Read, System.IO.FileShare.ReadWrite | System.IO.FileShare.Delete))
            using (var sha = System.Security.Cryptography.SHA256.Create())
                actualHash = BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
            if (!String.Equals(actualHash, expectedSha256, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("Regular file content changed before deletion.");
            FILE_DISPOSITION_INFO disposition = new FILE_DISPOSITION_INFO { DeleteFile = true };
            if (!SetFileInformationByHandle(handle, FileDispositionInfo, ref disposition,
                (uint)Marshal.SizeOf(typeof(FILE_DISPOSITION_INFO))))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "SetFileInformationByHandle failed");
        }
        finally { CloseHandle(handle); }
        AssertDeleted(path);
    }

    public static void DeleteVerifiedReparsePoint(string path, uint volumeSerial,
        uint fileIndexHigh, uint fileIndexLow, uint reparseTag)
    {
        IntPtr handle = Open(path, FILE_READ_ATTRIBUTES | DELETE,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
        try
        {
            AccPathInfo current = InspectHandle(handle);
            if ((current.Attributes & FILE_ATTRIBUTE_REPARSE_POINT) == 0 ||
                current.VolumeSerial != volumeSerial || current.FileIndexHigh != fileIndexHigh ||
                current.FileIndexLow != fileIndexLow || current.ReparseTag != reparseTag)
                throw new InvalidOperationException("Reparse point identity changed before deletion.");
            FILE_DISPOSITION_INFO disposition = new FILE_DISPOSITION_INFO { DeleteFile = true };
            if (!SetFileInformationByHandle(handle, FileDispositionInfo, ref disposition,
                (uint)Marshal.SizeOf(typeof(FILE_DISPOSITION_INFO))))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "SetFileInformationByHandle failed");
        }
        finally { CloseHandle(handle); }
        if (ExistsNoFollow(path))
            throw new InvalidOperationException("Verified reparse point still exists after deletion.");
    }

    public static void DeleteVerifiedOrdinaryPath(string path, uint volumeSerial,
        uint fileIndexHigh, uint fileIndexLow, bool expectDirectory)
    {
        IntPtr handle = Open(path, FILE_READ_ATTRIBUTES | DELETE,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
        try
        {
            AccPathInfo current = InspectHandle(handle);
            bool isDirectory = (current.Attributes & 0x10) != 0;
            if ((current.Attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
                current.VolumeSerial != volumeSerial || current.FileIndexHigh != fileIndexHigh ||
                current.FileIndexLow != fileIndexLow || isDirectory != expectDirectory)
                throw new InvalidOperationException("Ordinary path identity changed before deletion.");
            FILE_DISPOSITION_INFO disposition = new FILE_DISPOSITION_INFO { DeleteFile = true };
            if (!SetFileInformationByHandle(handle, FileDispositionInfo, ref disposition,
                (uint)Marshal.SizeOf(typeof(FILE_DISPOSITION_INFO))))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "SetFileInformationByHandle failed");
        }
        finally { CloseHandle(handle); }
        AssertDeleted(path);
    }

    private static void AssertDeleted(string path)
    {
        for (int attempt = 0; attempt < 100; attempt++)
        {
            try { if (!ExistsNoFollow(path)) return; }
            catch (Win32Exception error) { if (error.NativeErrorCode != 5) throw; }
            System.Threading.Thread.Sleep(10);
        }
        throw new InvalidOperationException("Verified path still exists after deletion.");
    }

    private static IntPtr Open(string path, uint access, uint flags)
    {
        IntPtr handle = CreateFileW(path, access, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            IntPtr.Zero, OPEN_EXISTING, flags, IntPtr.Zero);
        if (handle == new IntPtr(-1))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateFileW failed");
        return handle;
    }

    private static AccPathInfo InspectHandle(IntPtr handle)
    {
        BY_HANDLE_FILE_INFORMATION info;
        if (!GetFileInformationByHandle(handle, out info))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "GetFileInformationByHandle failed");
        FILE_ATTRIBUTE_TAG_INFO tagInfo;
        if (!GetFileInformationByHandleEx(handle, FileAttributeTagInfo, out tagInfo,
            (uint)Marshal.SizeOf(typeof(FILE_ATTRIBUTE_TAG_INFO))))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "GetFileInformationByHandleEx failed");
        StringBuilder buffer = new StringBuilder(32768);
        uint length = GetFinalPathNameByHandleW(handle, buffer, (uint)buffer.Capacity, 0);
        if (length == 0 || length >= buffer.Capacity)
            throw new Win32Exception(Marshal.GetLastWin32Error(), "GetFinalPathNameByHandleW failed");
        return new AccPathInfo {
            FinalPath = buffer.ToString(), VolumeSerial = info.VolumeSerialNumber,
            FileIndexHigh = info.FileIndexHigh, FileIndexLow = info.FileIndexLow,
            Attributes = info.FileAttributes, ReparseTag = tagInfo.ReparseTag,
            NumberOfLinks = info.NumberOfLinks
        };
    }
}
'@
Add-Type -TypeDefinition $nativeSource -Language CSharp

function Assert-ExactLocalPath {
    param([string]$Value, [string]$Name)
    if ($Value -notmatch '^[A-Za-z]:\\' -or $Value.StartsWith('\\') -or $Value.Contains([char]0)) {
        throw "$Name must be an explicit local-drive path: $Value"
    }
    $fullPath = [IO.Path]::GetFullPath($Value)
    $root = [IO.Path]::GetPathRoot($fullPath)
    if ($fullPath.Equals($root, [StringComparison]::OrdinalIgnoreCase)) { return $root }
    return $fullPath.TrimEnd('\')
}

function Assert-Administrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Provision and rollback must be run from an elevated PowerShell process.'
    }
}

function Assert-FixedNtfsPath {
    param([string]$Value, [string]$Name, [switch]$MustExist)
    $root = [IO.Path]::GetPathRoot($Value)
    $drive = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$($root.Substring(0, 2))'"
    if ($null -eq $drive -or $drive.DriveType -ne 3 -or $drive.FileSystem -ne 'NTFS') {
        throw "$Name must be on a fixed local NTFS volume: $Value"
    }
    if ($MustExist -and -not [AccIsolationNative]::ExistsNoFollow($Value)) {
        throw "$Name does not exist: $Value"
    }
}

function Get-PathInfo {
    param([string]$Path, [switch]$Follow)
    return [AccIsolationNative]::Inspect($Path, -not $Follow)
}

function ConvertTo-IdentityRecord {
    param($Info)
    return [ordered]@{
        volumeSerial = [uint32]$Info.VolumeSerial
        fileIndexHigh = [uint32]$Info.FileIndexHigh
        fileIndexLow = [uint32]$Info.FileIndexLow
        attributes = [uint32]$Info.Attributes
        reparseTag = [uint32]$Info.ReparseTag
        numberOfLinks = [uint32]$Info.NumberOfLinks
    }
}

function Assert-SameIdentity {
    param($Expected, $Actual, [string]$Name)
    if ([uint32]$Expected.volumeSerial -ne [uint32]$Actual.VolumeSerial -or
        [uint32]$Expected.fileIndexHigh -ne [uint32]$Actual.FileIndexHigh -or
        [uint32]$Expected.fileIndexLow -ne [uint32]$Actual.FileIndexLow) {
        throw "$Name identity changed."
    }
}

function Assert-NoReparseComponents {
    param([string]$Path, [string]$Name, [switch]$AllowMissingTail)
    $fullPath = [IO.Path]::GetFullPath($Path)
    $root = [IO.Path]::GetPathRoot($fullPath)
    $current = $root
    foreach ($segment in $fullPath.Substring($root.Length).Split(@('\'), [StringSplitOptions]::RemoveEmptyEntries)) {
        $current = Join-Path $current $segment
        if (-not [AccIsolationNative]::ExistsNoFollow($current)) {
            if ($AllowMissingTail) { return }
            throw "$Name is missing: $current"
        }
        $info = Get-PathInfo $current
        if (($info.Attributes -band $ReparseAttribute) -ne 0) {
            throw "$Name contains an unexpected reparse point: $current"
        }
    }
}

function Get-BackupDirectoryPlan {
    param(
        [string]$Path,
        [Security.Principal.SecurityIdentifier]$OwnerSid
    )
    $missing = [Collections.Generic.List[string]]::new()
    $current = $Path
    while (-not [AccIsolationNative]::ExistsNoFollow($current)) {
        $missing.Insert(0, $current)
        $parent = Split-Path -Parent $current
        if ([string]::IsNullOrWhiteSpace($parent) -or $parent -eq $current) {
            throw "Backup root has no existing local parent: $Path"
        }
        $current = $parent
    }
    Assert-NoReparseComponents $current 'Backup existing parent'
    $info = Get-PathInfo $current
    if (($info.Attributes -band $DirectoryAttribute) -eq 0) {
        throw "Backup existing parent is not a directory: $current"
    }
    Assert-OwnerOnlyDirectoryAcl $current $OwnerSid 'Backup existing parent ACL'
    return [pscustomobject]@{
        existingPath = $current
        existingIdentity = ConvertTo-IdentityRecord $info
        missingPaths = @($missing)
    }
}

function Assert-RegularFile {
    param([string]$Path, [string]$Name)
    Assert-NoReparseComponents $Path $Name
    $info = Get-PathInfo $Path
    if (($info.Attributes -band $DirectoryAttribute) -ne 0 -or
        ($info.Attributes -band $ReparseAttribute) -ne 0) {
        throw "$Name must be a regular non-reparse file: $Path"
    }
}

function Assert-PathAbsent {
    param([string]$Path, [string]$Name)
    Assert-NoReparseComponents (Split-Path -Parent $Path) "$Name parent" -AllowMissingTail
    if ([AccIsolationNative]::ExistsNoFollow($Path)) {
        throw "$Name already exists and will not be overwritten or deleted: $Path"
    }
}

function Get-Sha256Hex {
    param([byte[]]$Bytes)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash($Bytes))).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

function Assert-CurrentUserDpapi {
    $plaintext = [Text.Encoding]::Unicode.GetBytes('ACC disposable DPAPI preflight')
    $entropy = [Text.Encoding]::UTF8.GetBytes($EntropyText)
    $protected = $null
    $decrypted = $null
    try {
        Add-Type -AssemblyName System.Security -ErrorAction Stop
        $protected = [Security.Cryptography.ProtectedData]::Protect(
            $plaintext,
            $entropy,
            [Security.Cryptography.DataProtectionScope]::CurrentUser
        )
        $decrypted = [Security.Cryptography.ProtectedData]::Unprotect(
            $protected,
            $entropy,
            [Security.Cryptography.DataProtectionScope]::CurrentUser
        )
        if ($decrypted.Length -ne $plaintext.Length) {
            throw 'CurrentUser DPAPI round-trip length did not match.'
        }
        for ($index = 0; $index -lt $plaintext.Length; $index++) {
            if ($decrypted[$index] -ne $plaintext[$index]) {
                throw 'CurrentUser DPAPI round-trip content did not match.'
            }
        }
    }
    catch {
        throw "CurrentUser DPAPI preflight failed before provisioning changes: $($_.Exception.Message)"
    }
    finally {
        if ($null -ne $decrypted) { [Array]::Clear($decrypted, 0, $decrypted.Length) }
        if ($null -ne $protected) { [Array]::Clear($protected, 0, $protected.Length) }
        [Array]::Clear($plaintext, 0, $plaintext.Length)
        [Array]::Clear($entropy, 0, $entropy.Length)
    }
}

function Get-FileSha256 {
    param([string]$Path)
    Assert-RegularFile $Path 'Hashed file'
    return Get-Sha256Hex ([IO.File]::ReadAllBytes($Path))
}

function Get-ReviewedFileRecord {
    param([string]$Path, [string]$Name)
    Assert-RegularFile $Path $Name
    $info = Get-PathInfo $Path
    return [ordered]@{
        path = $Path
        sha256 = Get-FileSha256 $Path
        identity = ConvertTo-IdentityRecord $info
    }
}

function Assert-ReviewedFileRecord {
    param($Record, [string]$Name)
    Assert-RegularFile ([string]$Record.path) $Name
    $info = Get-PathInfo ([string]$Record.path)
    Assert-SameIdentity $Record.identity $info $Name
    if ((Get-FileSha256 ([string]$Record.path)) -ne [string]$Record.sha256) {
        throw "$Name hash changed after review."
    }
}

function New-StagedFileRecord {
    param(
        [string]$TargetPath,
        $Source,
        [ValidateSet('copied', 'compiled')]
        [string]$Kind,
        [Nullable[int]]$ProtocolVersion,
        $Compiler
    )
    $record = [ordered]@{
        path = $TargetPath
        kind = $Kind
        sourcePath = [string]$Source.path
        sourceSha256 = [string]$Source.sha256
        sourceIdentity = $Source.identity
        targetSha256 = if ($Kind -eq 'copied') { [string]$Source.sha256 } else { $null }
        sha256 = if ($Kind -eq 'copied') { [string]$Source.sha256 } else { $null }
        identity = $null
        creationPending = $false
    }
    if ($null -ne $ProtocolVersion) { $record['protocolVersion'] = [int]$ProtocolVersion }
    if ($null -ne $Compiler) {
        $record['compilerPath'] = [string]$Compiler.path
        $record['compilerSha256'] = [string]$Compiler.sha256
        $record['compilerIdentity'] = $Compiler.identity
    }
    return $record
}

function Assert-StagedFileSource {
    param($Record, [string]$Name)
    Assert-ReviewedFileRecord ([pscustomobject]@{
            path = [string]$Record.sourcePath
            sha256 = [string]$Record.sourceSha256
            identity = $Record.sourceIdentity
        }) "$Name source"
}

function Stage-ReviewedFile {
    param($Record, $State, [string]$StatePath, [string]$Name)
    if ([string]$Record.kind -ne 'copied') { throw "$Name is not a copied staged artifact." }
    Assert-StagedFileSource $Record $Name
    Assert-PathAbsent ([string]$Record.path) $Name
    $Record.creationPending = $true
    Update-RecoveryState $StatePath $State
    [IO.File]::Copy([string]$Record.sourcePath, [string]$Record.path, $false)
    Assert-StagedFileSource $Record $Name
    Assert-RegularFile ([string]$Record.path) $Name
    $targetInfo = Get-PathInfo ([string]$Record.path)
    if ($targetInfo.NumberOfLinks -ne 1) { throw "$Name target has an unexpected hard-link count." }
    $targetHash = Get-FileSha256 ([string]$Record.path)
    if ($targetHash -ne [string]$Record.sourceSha256 -or
        $targetHash -ne [string]$Record.targetSha256) {
        throw "$Name target hash does not match its reviewed source."
    }
    $Record.sha256 = $targetHash
    $Record.identity = ConvertTo-IdentityRecord $targetInfo
    $Record.creationPending = $false
    Update-RecoveryState $StatePath $State
}

function Assert-Version5StagedArtifacts {
    param($State)
    if ([int]$State.version -ne $ManifestVersion) {
        throw 'Version-5 staged-artifact validation requires a version-5 recovery journal.'
    }
    if ([int]$State.protocols.isolationProbe -ne $IsolationProbeProtocolVersion -or
        [int]$State.protocols.processProbe -ne $ProcessProbeProtocolVersion) {
        throw 'Version-5 staged-artifact protocol versions are incompatible.'
    }
    foreach ($name in @('openCode', 'node', 'probe', 'processProbe', 'controllerTarget')) {
        $record = $State.sandboxArtifacts.files.$name
        if ($null -eq $record -or [bool]$record.creationPending -or $null -eq $record.identity -or
            [string]$record.targetSha256 -notmatch '^[0-9a-f]{64}$' -or
            [string]$record.sha256 -ne [string]$record.targetSha256) {
            throw "Version-5 staged artifact is incomplete: $name"
        }
        Assert-StagedFileSource $record "Version-5 $name"
        Assert-RegularFile ([string]$record.path) "Version-5 $name target"
        $targetInfo = Get-PathInfo ([string]$record.path)
        Assert-SameIdentity $record.identity $targetInfo "Version-5 $name target"
        if ($targetInfo.NumberOfLinks -ne 1 -or
            (Get-FileSha256 ([string]$record.path)) -ne [string]$record.targetSha256) {
            throw "Version-5 staged target hash or link count is invalid: $name"
        }
        if ([string]$record.kind -eq 'copied' -and
            [string]$record.targetSha256 -ne [string]$record.sourceSha256) {
            throw "Version-5 copied target does not match its reviewed source: $name"
        }
    }
    if ([int]$State.sandboxArtifacts.files.probe.protocolVersion -ne $IsolationProbeProtocolVersion -or
        [int]$State.sandboxArtifacts.files.processProbe.protocolVersion -ne $ProcessProbeProtocolVersion) {
        throw 'Version-5 staged helper protocol versions are incompatible.'
    }
    Assert-ReviewedFileRecord $State.compiledProcessProbe 'Compiled process probe'
    if ([string]$State.compiledProcessProbe.sourceSha256 -ne
        [string]$State.sandboxArtifacts.files.processProbe.sourceSha256 -or
        [string]$State.compiledProcessProbe.sha256 -ne
        [string]$State.sandboxArtifacts.files.processProbe.targetSha256) {
        throw 'Compiled process probe provenance does not match its staged target.'
    }
}

function ConvertTo-ManifestArtifactRecord {
    param($Record)
    $result = [ordered]@{
        kind = [string]$Record.kind
        sourcePath = [string]$Record.sourcePath
        sourceSha256 = [string]$Record.sourceSha256
        sourceIdentity = $Record.sourceIdentity
        targetPath = [string]$Record.path
        targetSha256 = [string]$Record.targetSha256
        targetIdentity = $Record.identity
    }
    if ($Record.PSObject.Properties['protocolVersion']) {
        $result['protocolVersion'] = [int]$Record.protocolVersion
    }
    if ($Record.PSObject.Properties['compilerPath']) {
        $result['compilerPath'] = [string]$Record.compilerPath
        $result['compilerSha256'] = [string]$Record.compilerSha256
        $result['compilerIdentity'] = $Record.compilerIdentity
    }
    return $result
}

function Test-IsolationProbeProtocolVersion {
    param([int]$Version)
    if ($Version -ne $IsolationProbeProtocolVersion) {
        throw 'Isolation probe protocol version is incompatible.'
    }
}

function Test-ProcessProbeProtocolVersion {
    param([int]$Version)
    if ($Version -ne $ProcessProbeProtocolVersion) {
        throw 'Process probe protocol version is incompatible.'
    }
}

function Write-ExclusiveBytes {
    param([string]$Path, [byte[]]$Bytes)
    $stream = [IO.File]::Open($Path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
        $stream.Write($Bytes, 0, $Bytes.Length)
        $stream.Flush($true)
    }
    finally { $stream.Dispose() }
}

function Write-ExclusiveText {
    param([string]$Path, [string]$Value)
    Write-ExclusiveBytes $Path ([Text.UTF8Encoding]::new($false).GetBytes($Value))
}

function Write-AtomicJson {
    param([string]$Path, $Value, [switch]$CreateNew)
    Assert-NoReparseComponents (Split-Path -Parent $Path) 'JSON parent'
    if ($CreateNew -and [AccIsolationNative]::ExistsNoFollow($Path)) {
        throw "Refusing to overwrite state file: $Path"
    }
    if (-not $CreateNew -and [AccIsolationNative]::ExistsNoFollow($Path)) {
        Assert-RegularFile $Path 'JSON state file'
    }
    $temporary = "$Path.$([Guid]::NewGuid().ToString('N')).tmp"
    try {
        Write-ExclusiveText $temporary ($Value | ConvertTo-Json -Depth 12)
        if ($CreateNew) { [IO.File]::Move($temporary, $Path) }
        else {
            $discardedBackup = "$Path.$([Guid]::NewGuid().ToString('N')).old"
            try { [IO.File]::Replace($temporary, $Path, $discardedBackup, $true) }
            finally {
                if ([AccIsolationNative]::ExistsNoFollow($discardedBackup)) {
                    Assert-RegularFile $discardedBackup 'Discarded JSON state backup'
                    [IO.File]::Delete($discardedBackup)
                }
            }
        }
    }
    finally {
        if ([AccIsolationNative]::ExistsNoFollow($temporary)) { [IO.File]::Delete($temporary) }
    }
    Assert-RegularFile $Path 'JSON state file'
    [void](Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json)
}

function New-AclRule {
    param(
        [Security.Principal.IdentityReference]$Identity,
        [Security.AccessControl.FileSystemRights]$Rights,
        [Security.AccessControl.AccessControlType]$Type,
        [Security.AccessControl.InheritanceFlags]$Inheritance = [Security.AccessControl.InheritanceFlags]::None,
        [Security.AccessControl.PropagationFlags]$Propagation = [Security.AccessControl.PropagationFlags]::None
    )
    return [Security.AccessControl.FileSystemAccessRule]::new(
        $Identity, $Rights, $Inheritance, $Propagation, $Type
    )
}

function Set-ProtectedDirectoryAcl {
    param(
        [string]$Path,
        [Security.Principal.SecurityIdentifier]$OwnerSid,
        [Security.Principal.SecurityIdentifier]$WorkerSid,
        [Security.AccessControl.FileSystemRights]$WorkerRights,
        [switch]$WorkerInherits,
        [switch]$WorkerTraverseOnly
    )
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetOwner($OwnerSid)
    $acl.SetAccessRuleProtection($true, $false)
    $containerInheritance = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    $acl.AddAccessRule((New-AclRule $OwnerSid 'FullControl' 'Allow' $containerInheritance))
    $acl.AddAccessRule((New-AclRule ([Security.Principal.SecurityIdentifier]'S-1-5-18') 'FullControl' 'Allow' $containerInheritance))
    $acl.AddAccessRule((New-AclRule ([Security.Principal.SecurityIdentifier]'S-1-5-32-544') 'FullControl' 'Allow' $containerInheritance))
    if ($WorkerTraverseOnly) {
        $traverseRights = [Security.AccessControl.FileSystemRights]'Traverse, ReadPermissions, Synchronize'
        $acl.AddAccessRule((New-AclRule $WorkerSid $traverseRights 'Allow'))
    }
    elseif ($WorkerRights -ne [Security.AccessControl.FileSystemRights]::Synchronize) {
        $inheritance = if ($WorkerInherits) { $containerInheritance } else { [Security.AccessControl.InheritanceFlags]::None }
        $acl.AddAccessRule((New-AclRule $WorkerSid $WorkerRights 'Allow' $inheritance))
    }
    Set-Acl -LiteralPath $Path -AclObject $acl
}

function New-WorkerDenyAcl {
    param([string]$Path, [Security.Principal.SecurityIdentifier]$WorkerSid)
    $acl = Get-Acl -LiteralPath $Path
    $inheritance = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    [void]$acl.AddAccessRule((New-AclRule $WorkerSid 'FullControl' 'Deny' $inheritance))
    return $acl
}

function Get-AclSddl {
    param([string]$Path)
    return (Get-Acl -LiteralPath $Path).GetSecurityDescriptorSddlForm(
        [Security.AccessControl.AccessControlSections]::Access
    )
}

function Assert-OwnerOnlyDirectoryAcl {
    param(
        [string]$Path,
        [Security.Principal.SecurityIdentifier]$OwnerSid,
        [string]$Name
    )
    $acl = Get-Acl -LiteralPath $Path
    if ($acl.Owner -ne $OwnerSid.Value -and
        $acl.Owner -ne $OwnerSid.Translate([Security.Principal.NTAccount]).Value) {
        throw "$Name must be owned by the current owner identity: $Path"
    }
    $allowed = @($OwnerSid.Value, 'S-1-5-18', 'S-1-5-32-544')
    $fullControl = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($rule in $acl.Access) {
        $sid = $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
        if ($sid -notin $allowed -or $rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow) {
            throw "$Name grants access outside owner, Administrators, and SYSTEM: $Path"
        }
        if (($rule.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -eq
            [Security.AccessControl.FileSystemRights]::FullControl) {
            [void]$fullControl.Add($sid)
        }
    }
    foreach ($sid in $allowed) {
        if (-not $fullControl.Contains($sid)) {
            throw "$Name does not grant required FullControl to $sid`: $Path"
        }
    }
}

function Get-TextSha256 {
    param([string]$Value)
    return Get-Sha256Hex ([Text.Encoding]::UTF8.GetBytes($Value))
}

function Get-IntendedAppliedAclHash {
    param([string]$Sddl)
    $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($Sddl)
    $autoInherited = [Security.AccessControl.ControlFlags]::DiscretionaryAclAutoInherited
    $flags = [Security.AccessControl.ControlFlags](
        [int]$descriptor.ControlFlags -bor [int]$autoInherited
    )
    $descriptor.SetFlags($flags)
    $normalizedSddl = $descriptor.GetSddlForm(
        [Security.AccessControl.AccessControlSections]::Access
    )
    return Get-TextSha256 $normalizedSddl
}

function Assert-AccessRule {
    param(
        [string]$Path,
        [Security.Principal.SecurityIdentifier]$Identity,
        [Security.AccessControl.AccessControlType]$Type,
        [Security.AccessControl.FileSystemRights]$Rights
    )
    $matched = (Get-Acl -LiteralPath $Path).Access | Where-Object {
        $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]) -eq $Identity -and
        $_.AccessControlType -eq $Type -and
        ($_.FileSystemRights -band $Rights) -eq $Rights
    }
    if (-not $matched) { throw "Expected ACL rule was not applied to $Path" }
}

function Restore-RequiredAcls {
    param(
        $State,
        $RepositoryAcl,
        $OwnerAcl,
        [scriptblock]$ReadSddl,
        [scriptblock]$WriteAcl
    )
    $targets = @(
        [pscustomobject]@{
            name = 'Repository'
            path = [string]$State.paths.repositoryPath
            originalHash = [string]$State.acls.repositoryOriginalHash
            intendedHash = [string]$State.acls.repositoryIntendedHash
            restoredHash = Get-IntendedAppliedAclHash $RepositoryAcl.GetSecurityDescriptorSddlForm(
                [Security.AccessControl.AccessControlSections]::Access
            )
            acl = $RepositoryAcl
        },
        [pscustomobject]@{
            name = 'Owner-profile'
            path = [string]$State.paths.ownerProfilePath
            originalHash = [string]$State.acls.ownerOriginalHash
            intendedHash = [string]$State.acls.ownerIntendedHash
            restoredHash = Get-IntendedAppliedAclHash $OwnerAcl.GetSecurityDescriptorSddlForm(
                [Security.AccessControl.AccessControlSections]::Access
            )
            acl = $OwnerAcl
        }
    )
    $validated = @()
    foreach ($target in $targets) {
        if ([string]::IsNullOrWhiteSpace($target.originalHash)) {
            throw "$($target.name) original ACL hash is missing from the recovery journal."
        }
        $currentSddl = [string](& $ReadSddl $target.path)
        $currentHash = Get-TextSha256 $currentSddl
        if ($currentHash -ne $target.originalHash -and $currentHash -ne $target.intendedHash -and
            $currentHash -ne $target.restoredHash) {
            if ([string]::IsNullOrWhiteSpace($target.intendedHash)) {
                throw "$($target.name) intended ACL hash is missing from the recovery journal."
            }
            throw "$($target.name) ACL drifted after provisioning; automatic restoration refused."
        }
        $validated += [pscustomobject]@{ target = $target; currentHash = $currentHash }
    }
    $completed = @()
    foreach ($entry in $validated) {
        $target = $entry.target
        $currentHash = Get-TextSha256 ([string](& $ReadSddl $target.path))
        if ($currentHash -ne $entry.currentHash) {
            throw "$($target.name) ACL changed during rollback; automatic restoration refused."
        }
        if ($currentHash -ne $target.originalHash) {
            & $WriteAcl $target.path $target.acl $target.name
        }
        $restoredHash = Get-TextSha256 ([string](& $ReadSddl $target.path))
        if ($restoredHash -ne $target.originalHash -and $restoredHash -ne $target.restoredHash) {
            throw "$($target.name) ACL restoration verification failed."
        }
        $completed += $target
    }
    foreach ($target in $completed) {
        $restoredHash = Get-TextSha256 ([string](& $ReadSddl $target.path))
        if ($restoredHash -ne $target.originalHash -and $restoredHash -ne $target.restoredHash) {
            throw "$($target.name) ACL changed before both restorations completed; destructive cleanup refused."
        }
    }
    foreach ($target in $targets) {
        $restoredHash = Get-TextSha256 ([string](& $ReadSddl $target.path))
        if ($restoredHash -ne $target.originalHash -and $restoredHash -ne $target.restoredHash) {
            throw "$($target.name) ACL changed after restoration; destructive cleanup refused."
        }
    }
}

function Read-RecoveryState {
    param([string]$Path, [switch]$RequireProvisioningShape)
    Assert-RegularFile $Path 'Recovery journal'
    $state = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
    if (@(4, 5) -notcontains [int]$state.version -or [string]$state.operationId -notmatch '^[0-9a-f]{32}$') {
        throw 'The recovery journal version or operation identity is invalid.'
    }
    if (-not ([string]$state.accountName).Equals($AccountName, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'The recovery journal account name does not match the fixed worker account.'
    }
    if ([string]$state.accountDescription -ne (Get-AccountOperationMarker ([string]$state.operationId))) {
        throw 'The recovery journal account operation marker is invalid.'
    }
    if ($RequireProvisioningShape -and [int]$state.version -eq 5) {
        if ([int]$state.protocols.isolationProbe -ne $IsolationProbeProtocolVersion -or
            [int]$state.protocols.processProbe -ne $ProcessProbeProtocolVersion) {
            throw 'The version-5 recovery journal probe protocol versions are incompatible.'
        }
        foreach ($name in @('openCode', 'node', 'probe', 'processProbe', 'controllerTarget')) {
            $record = $state.sandboxArtifacts.files.$name
            if ($null -eq $record -or
                [string]$record.kind -notin @('copied', 'compiled') -or
                [string]::IsNullOrWhiteSpace([string]$record.sourcePath) -or
                [string]$record.sourceSha256 -notmatch '^[0-9a-f]{64}$' -or
                $null -eq $record.sourceIdentity -or
                [string]::IsNullOrWhiteSpace([string]$record.path)) {
                throw "The version-5 recovery journal staged artifact is incomplete: $name"
            }
            if (-not [bool]$record.creationPending -and
                ([string]$record.targetSha256 -notmatch '^[0-9a-f]{64}$' -or
                    [string]$record.sha256 -ne [string]$record.targetSha256 -or
                    $null -eq $record.identity)) {
                throw "The version-5 recovery journal staged target is incomplete: $name"
            }
        }
        if ([int]$state.sandboxArtifacts.files.probe.protocolVersion -ne $IsolationProbeProtocolVersion -or
            [int]$state.sandboxArtifacts.files.processProbe.protocolVersion -ne $ProcessProbeProtocolVersion) {
            throw 'The version-5 recovery journal staged helper protocol versions are incompatible.'
        }
    }
    return $state
}

function Update-RecoveryState {
    param([string]$Path, $State)
    Write-AtomicJson $Path $State
}

function Assert-Backup {
    param([string]$Path, [string]$ExpectedHash, $ExpectedIdentity, [string]$Name)
    Assert-RegularFile $Path $Name
    $info = Get-PathInfo $Path
    if ($null -ne $ExpectedIdentity) { Assert-SameIdentity $ExpectedIdentity $info $Name }
    if ($info.NumberOfLinks -ne 1) { throw "$Name has an unexpected hard-link count." }
    $bytes = [IO.File]::ReadAllBytes($Path)
    if ((Get-Sha256Hex $bytes) -ne $ExpectedHash) { throw "$Name hash does not match the recovery journal." }
    $security = [Security.AccessControl.DirectorySecurity]::new()
    $security.SetSecurityDescriptorSddlForm(
        [Text.Encoding]::UTF8.GetString($bytes),
        [Security.AccessControl.AccessControlSections]::Access
    )
    return $security
}

function Get-AccountOperationMarker {
    param([string]$OperationId)
    if ($OperationId -notmatch '^[0-9a-f]{32}$') { throw 'The account operation identity is invalid.' }
    return "ACC:$OperationId"
}

function Assert-NoExistingLocalPrincipal {
    param(
        [string]$Name,
        [scriptblock]$FindUser = { param($Value) Get-LocalUser -Name $Value -ErrorAction SilentlyContinue },
        [scriptblock]$FindGroup = { param($Value) Get-LocalGroup -Name $Value -ErrorAction SilentlyContinue }
    )
    if ($null -ne (& $FindUser $Name)) {
        throw "Local account already exists without this operation's recovery journal: $Name"
    }
    if ($null -ne (& $FindGroup $Name)) {
        throw "Local group conflicts with the fixed worker account name: $Name"
    }
}

function Resolve-OwnedAccountState {
    param($State, $Account)
    if (-not ([string]$State.accountName).Equals($AccountName, [StringComparison]::OrdinalIgnoreCase) -or
        -not ([string]$Account.Name).Equals($AccountName, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'The local account name does not match the fixed worker account.'
    }
    if (-not $Account.PSObject.Properties['PrincipalSource'] -or
        [string]$Account.PrincipalSource -ne 'Local') {
        throw 'The worker account is not a local principal.'
    }
    $expectedDescription = Get-AccountOperationMarker ([string]$State.operationId)
    if ([string]$State.accountDescription -ne $expectedDescription -or
        [string]$Account.Description -ne $expectedDescription) {
        throw 'The local account is not marked as owned by this provisioning operation.'
    }
    try { $accountSid = [Security.Principal.SecurityIdentifier]$Account.SID }
    catch { throw 'The local account SID is invalid.' }
    if ($null -ne $State.workerSid -and $accountSid.Value -ne $State.workerSid) {
        throw 'The local account SID does not match the recovery journal.'
    }
    if ($null -eq $State.workerSid) {
        if ([string]$State.status -ne 'account_create_pending') {
            throw 'The worker SID is missing outside the account-creation recovery checkpoint.'
        }
        $State.workerSid = $accountSid.Value
        return $true
    }
    return $false
}

function Disable-OwnedAccountForRollback {
    param($State, [string]$StatePath, $Account, [scriptblock]$DisableAccount)
    if (Resolve-OwnedAccountState $State $Account) { Update-RecoveryState $StatePath $State }
    & $DisableAccount ([Security.Principal.SecurityIdentifier]$State.workerSid)
}

function Remove-OwnedAccountForRollback {
    param($State, [string]$StatePath, $Account, [scriptblock]$RemoveAccount)
    [void](Resolve-OwnedAccountState $State $Account)
    $State.status = 'account_removal_pending'
    Update-RecoveryState $StatePath $State
    & $RemoveAccount ([Security.Principal.SecurityIdentifier]$State.workerSid)
}

function Resolve-SandboxIdentity {
    param($State, [string]$StatePath, [string]$Path)
    $info = Get-PathInfo $Path
    if (($info.Attributes -band $ReparseAttribute) -ne 0) {
        throw 'Sandbox root is an unexpected reparse point; rollback stopped.'
    }
    if ($null -ne $State.sandboxIdentity) {
        Assert-SameIdentity $State.sandboxIdentity $info 'Sandbox root'
        return
    }
    if ($State.status -ne 'sandbox_create_pending') {
        throw 'Sandbox identity is missing outside its recoverable creation checkpoint.'
    }
    $entries = [IO.Directory]::GetFileSystemEntries($Path)
    $markerPath = Join-Path $Path '.acc-isolation-operation-id'
    if ($entries.Count -gt 1 -or ($entries.Count -eq 1 -and
            -not $entries[0].Equals($markerPath, [StringComparison]::OrdinalIgnoreCase))) {
        throw 'Unjournaled sandbox content prevents identity recovery.'
    }
    if ($entries.Count -eq 1) {
        $markerRecord = [pscustomobject]@{
            sha256 = Get-TextSha256 ([string]$State.operationId)
            identity = $null
        }
        [void](Assert-OwnedFile $markerPath $markerRecord 'Sandbox operation marker')
        if ($State.PSObject.Properties['sandboxArtifacts'] -and
            $null -ne $State.sandboxArtifacts -and
            $null -ne $State.sandboxArtifacts.files.operationMarker) {
            $State.sandboxArtifacts.files.operationMarker.identity = ConvertTo-IdentityRecord `
                (Get-PathInfo $markerPath)
        }
    }
    $State.sandboxIdentity = ConvertTo-IdentityRecord $info
    Update-RecoveryState $StatePath $State
}

function Assert-SandboxArtifactPath {
    param([string]$Root, [string]$Path, [string]$Name)
    $rootFull = [IO.Path]::GetFullPath($Root).TrimEnd('\')
    $pathFull = [IO.Path]::GetFullPath($Path)
    if (-not $pathFull.StartsWith($rootFull + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw "$Name is outside the journaled sandbox root: $Path"
    }
}

function Get-MissingSandboxArtifactPaths {
    param($State)
    $missing = @()
    foreach ($record in @($State.sandboxArtifacts.directories.PSObject.Properties.Value) +
        @($State.sandboxArtifacts.files.PSObject.Properties.Value)) {
        $optional = $record.PSObject.Properties['optional'] -and [bool]$record.optional
        if (-not $optional -and -not [AccIsolationNative]::ExistsNoFollow([string]$record.path)) {
            $missing += [string]$record.path
        }
    }
    return $missing
}

function Resolve-PendingSandboxArtifactRecords {
    param($State, [string]$StatePath)
    $root = [string]$State.paths.sandboxRoot
    foreach ($record in @($State.sandboxArtifacts.directories.PSObject.Properties.Value)) {
        Assert-SandboxArtifactPath $root ([string]$record.path) 'Sandbox directory record'
        if ($null -ne $record.identity -or
            -not [AccIsolationNative]::ExistsNoFollow([string]$record.path)) {
            continue
        }
        $pending = $record.PSObject.Properties['creationPending'] -and [bool]$record.creationPending
        if (-not $pending) {
            throw "Sandbox directory exists without journaled creation intent: $($record.path)"
        }
        $info = Get-PathInfo ([string]$record.path)
        if (($info.Attributes -band $ReparseAttribute) -ne 0 -or
            ($info.Attributes -band $DirectoryAttribute) -eq 0) {
            throw "Pending sandbox directory is not an ordinary directory: $($record.path)"
        }
        if ([IO.Directory]::GetFileSystemEntries([string]$record.path).Length -ne 0) {
            throw "Pending sandbox directory contains unjournaled content: $($record.path)"
        }
        Assert-SameIdentity $State.sandboxIdentity (Get-PathInfo $root) `
            'Sandbox root during pending directory recovery'
        $record.identity = ConvertTo-IdentityRecord $info
        $record.creationPending = $false
        Update-RecoveryState $StatePath $State
    }
    foreach ($record in @($State.sandboxArtifacts.files.PSObject.Properties.Value)) {
        Assert-SandboxArtifactPath $root ([string]$record.path) 'Sandbox file record'
        $optional = $record.PSObject.Properties['optional'] -and [bool]$record.optional
        if ($optional -or $null -ne $record.identity -or
            -not [AccIsolationNative]::ExistsNoFollow([string]$record.path)) {
            continue
        }
        $pending = $record.PSObject.Properties['creationPending'] -and [bool]$record.creationPending
        if (-not $pending) {
            throw "Sandbox file exists without journaled creation intent: $($record.path)"
        }
        $parentPath = Split-Path -Parent ([string]$record.path)
        $parentRecord = @($State.sandboxArtifacts.directories.PSObject.Properties.Value) | Where-Object {
            ([string]$_.path).Equals($parentPath, [StringComparison]::OrdinalIgnoreCase)
        } | Select-Object -First 1
        if ($null -ne $parentRecord -and $null -eq $parentRecord.identity) {
            throw "Pending sandbox file parent lacks a completed recovery identity: $parentPath"
        }
        $allowedHashes = @()
        if ($record.PSObject.Properties['sha256Allowlist']) { $allowedHashes = @($record.sha256Allowlist) }
        elseif ($record.PSObject.Properties['sha256']) { $allowedHashes = @([string]$record.sha256) }
        if ($allowedHashes.Count -eq 0) {
            throw "Pending sandbox file lacks an expected content record: $($record.path)"
        }
        Assert-RegularFile ([string]$record.path) 'Pending sandbox file'
        $info = Get-PathInfo ([string]$record.path)
        if ($info.NumberOfLinks -ne 1) {
            throw "Pending sandbox file has an unexpected hard-link count: $($record.path)"
        }
        if (-not ($allowedHashes -contains (Get-FileSha256 ([string]$record.path)))) {
            throw "Pending sandbox file content does not match its creation intent: $($record.path)"
        }
        Assert-SameIdentity $State.sandboxIdentity (Get-PathInfo $root) `
            'Sandbox root during pending file recovery'
        $record.identity = ConvertTo-IdentityRecord $info
        $record.creationPending = $false
        Update-RecoveryState $StatePath $State
    }
}

function Test-CimProcessNotFoundError {
    param($ErrorRecord)
    $exception = if ($ErrorRecord -is [Management.Automation.ErrorRecord]) {
        $ErrorRecord.Exception
    }
    else { $ErrorRecord }
    while ($null -ne $exception) {
        if ($exception -is [Microsoft.Management.Infrastructure.CimException] -and
            ($exception.StatusCode -eq 6 -or
                $exception.NativeErrorCode -eq [Microsoft.Management.Infrastructure.NativeErrorCode]::NotFound)) {
            return $true
        }
        $exception = $exception.InnerException
    }
    return $false
}

function Get-ProcessCreationIdentity {
    param($Process)
    $processId = [uint32]$Process.ProcessId
    $creationDate = if ($Process.CreationDate -is [DateTime]) {
        $Process.CreationDate.ToUniversalTime().ToString('o', [Globalization.CultureInfo]::InvariantCulture)
    }
    else { [string]$Process.CreationDate }
    if ([string]::IsNullOrWhiteSpace($creationDate)) {
        throw "Process $processId lacks a verifiable creation identity; rollback stopped."
    }
    $nameProperty = $Process.PSObject.Properties['Name']
    $processName = if ($null -eq $nameProperty -or
        [string]::IsNullOrWhiteSpace([string]$nameProperty.Value)) {
        '<missing>'
    }
    else { [string]$nameProperty.Value }
    return [pscustomobject]@{
        ProcessId = $processId
        ProcessName = $processName
        CreationDate = $creationDate
    }
}

function Get-ExceptionDiagnostic {
    param($ErrorRecord)
    $exception = if ($ErrorRecord -is [Management.Automation.ErrorRecord]) {
        $ErrorRecord.Exception
    }
    else { $ErrorRecord }
    if ($null -eq $exception) { return '<missing exception>' }
    if ($exception -is [Microsoft.Management.Infrastructure.CimException]) {
        return "type=$($exception.GetType().FullName), statusCode=$($exception.StatusCode), " +
            "nativeErrorCode=$($exception.NativeErrorCode) ($([int]$exception.NativeErrorCode)), " +
            "hresult=$($exception.HResult), message=$($exception.Message)"
    }
    return "type=$($exception.GetType().FullName), hresult=$($exception.HResult), message=$($exception.Message)"
}

function Get-ProcessOwnerReconciliation {
    param($Identity, [scriptblock]$FindProcessById)
    try { $current = @(& $FindProcessById ([uint32]$Identity.ProcessId)) }
    catch {
        return [pscustomobject]@{
            Status = 'query_exception'
            Detail = "PID re-query exception ($(Get-ExceptionDiagnostic $_))"
        }
    }
    if ($current.Count -eq 0) {
        return [pscustomobject]@{ Status = 'absent'; Detail = 'PID absent on immediate identity re-query' }
    }
    if ($current.Count -gt 1) {
        return [pscustomobject]@{
            Status = 'duplicate'
            Detail = "PID re-query returned $($current.Count) entries"
        }
    }
    try { $currentIdentity = Get-ProcessCreationIdentity $current[0] }
    catch {
        return [pscustomobject]@{
            Status = 'live_identity_unverifiable'
            Detail = "one live PID entry lacked a verifiable creation identity ($(Get-ExceptionDiagnostic $_))"
        }
    }
    if (-not (Test-SameProcessCreationIdentity $Identity $currentIdentity)) {
        return [pscustomobject]@{
            Status = 'reused'
            Detail = "PID reused by process name '$($currentIdentity.ProcessName)' with creation identity '$($currentIdentity.CreationDate)'"
        }
    }
    return [pscustomobject]@{
        Status = 'same_live'
        Detail = "same live process name '$($currentIdentity.ProcessName)' and creation identity"
    }
}

function New-OwnerVerificationFailureMessage {
    param($Identity, [string]$OwnerQueryOutcome, $Reconciliation)
    $reuse = if ([string]$Reconciliation.Status -eq 'reused') {
        "Process ID $($Identity.ProcessId) was reused during owner verification. "
    }
    else { '' }
    return "${reuse}Could not verify the owner SID; PID=$($Identity.ProcessId); " +
        "process name='$($Identity.ProcessName)'; creation identity='$($Identity.CreationDate)'; " +
        "GetOwnerSid outcome=[$OwnerQueryOutcome]; reconciliation result=[$($Reconciliation.Detail)]; " +
        'rollback stopped.'
}

function Resolve-UnsuccessfulOwnerQuery {
    param(
        $Identity,
        [string]$OwnerQueryOutcome,
        [scriptblock]$FindProcessById,
        [bool]$OutcomeCanIndicateExit
    )
    $reconciliation = Get-ProcessOwnerReconciliation $Identity $FindProcessById
    if ($OutcomeCanIndicateExit -and [string]$reconciliation.Status -eq 'absent') {
        Write-Verbose "Verified exit after unsuccessful owner query; PID=$($Identity.ProcessId); process name='$($Identity.ProcessName)'; creation identity='$($Identity.CreationDate)'; GetOwnerSid outcome=[$OwnerQueryOutcome]; reconciliation result=[$($reconciliation.Detail)]."
        return $true
    }
    throw (New-OwnerVerificationFailureMessage $Identity $OwnerQueryOutcome $reconciliation)
}

function Test-SystemIdleProcessEntry {
    param($Process)
    $processId = [uint32]$Process.ProcessId
    $nameProperty = $Process.PSObject.Properties['Name']
    return $processId -eq 0 -and $null -ne $nameProperty -and
        [string]$nameProperty.Value -eq 'System Idle Process'
}

function Test-ExpectedProtectedSystemProcess {
    param($Process, [scriptblock]$VerifyProtectedSystemProcess)
    $processId = [uint32]$Process.ProcessId
    if ($processId -eq 4) {
        $nameProperty = $Process.PSObject.Properties['Name']
        return $null -ne $nameProperty -and [string]$nameProperty.Value -eq 'System'
    }
    return [bool](& $VerifyProtectedSystemProcess $processId)
}

function Test-SameProcessCreationIdentity {
    param($Expected, $Actual)
    return [uint32]$Expected.ProcessId -eq [uint32]$Actual.ProcessId -and
        [string]$Expected.CreationDate -eq [string]$Actual.CreationDate
}

function Get-ProcessCreationIdentityKey {
    param($Identity)
    return "$([uint32]$Identity.ProcessId)|$([string]$Identity.CreationDate)"
}

function Assert-NoWorkerProcesses {
    param(
        [string]$WorkerSid,
        [scriptblock]$EnumerateProcesses = {
            @(Get-CimInstance Win32_Process -OperationTimeoutSec 5 -ErrorAction Stop)
        },
        [scriptblock]$QueryOwnerSid = {
            param($Process)
            Invoke-CimMethod -InputObject $Process -MethodName GetOwnerSid `
                -OperationTimeoutSec 5 -ErrorAction Stop
        },
        [scriptblock]$FindProcessById = {
            param([uint32]$ProcessId)
            @(Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessId" `
                    -OperationTimeoutSec 5 -ErrorAction Stop)
        },
        [scriptblock]$VerifyProtectedSystemProcess = {
            param([uint32]$ProcessId)
            [AccIsolationNative]::IsProtectedProcess($ProcessId) -and
                [AccIsolationNative]::IsSystemProcess($ProcessId)
        },
        [ValidateRange(1, 20)]
        [int]$MaximumReconciliationSnapshots = 6,
        [ValidateRange(1, 4096)]
        [int]$MaximumReconciliationIdentities = 128,
        [ValidateRange(1, 10000)]
        [int]$MaximumSnapshotProcesses = 4096,
        [ValidateRange(1, 3600)]
        [int]$MaximumElapsedSeconds = 600,
        [ValidateRange(1, 1000)]
        [int]$ProgressInterval = 25,
        [scriptblock]$ReportProgress = {
            param([string]$Message)
            Write-Information $Message -InformationAction Continue
        }
    )
    $stopwatch = [Diagnostics.Stopwatch]::StartNew()
    $verifiedIdentities = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $reconciliationIdentityCount = 0
    $verifiedExitCount = 0
    $assertWithinDeadline = {
        if ($stopwatch.Elapsed.TotalSeconds -gt $MaximumElapsedSeconds) {
            throw "Worker-process ownership reconciliation exceeded $MaximumElapsedSeconds seconds; rollback stopped."
        }
    }
    $validateOwnership = {
        param($Process, $Identity)
        & $assertWithinDeadline
        $owner = $null
        try { $owner = & $QueryOwnerSid $Process }
        catch {
            $outcome = "exception $(Get-ExceptionDiagnostic $_)"
            if (Resolve-UnsuccessfulOwnerQuery $Identity $outcome $FindProcessById `
                    (Test-CimProcessNotFoundError $_)) {
                return 'verified_exit'
            }
        }
        if ($null -eq $owner) {
            if (Resolve-UnsuccessfulOwnerQuery $Identity 'missing result object' $FindProcessById `
                    $false) { return 'verified_exit' }
        }
        $returnProperty = $owner.PSObject.Properties['ReturnValue']
        if ($null -eq $returnProperty) {
            if (Resolve-UnsuccessfulOwnerQuery $Identity 'missing ReturnValue' $FindProcessById `
                    $false) { return 'verified_exit' }
        }
        try { $ownerReturnValue = [uint32]$returnProperty.Value }
        catch {
            $outcome = "invalid ReturnValue ($(Get-ExceptionDiagnostic $_))"
            if (Resolve-UnsuccessfulOwnerQuery $Identity $outcome $FindProcessById `
                    $false) { return 'verified_exit' }
        }
        if ($ownerReturnValue -eq 2) {
            try {
                $protected = Test-ExpectedProtectedSystemProcess $Process `
                    $VerifyProtectedSystemProcess
            }
            catch {
                $outcome = "ReturnValue=2 (access denied); protected-process verification exception $(Get-ExceptionDiagnostic $_)"
                if (Resolve-UnsuccessfulOwnerQuery $Identity $outcome $FindProcessById `
                        $true) { return 'verified_exit' }
            }
            if (-not $protected) {
                $outcome = 'ReturnValue=2 (access denied); protected-process verification=false'
                if (Resolve-UnsuccessfulOwnerQuery $Identity $outcome $FindProcessById `
                        $true) { return 'verified_exit' }
            }
            $reconciliation = Get-ProcessOwnerReconciliation $Identity $FindProcessById
            if ([string]$reconciliation.Status -eq 'same_live') { return 'verified' }
            if ([string]$reconciliation.Status -eq 'absent') { return 'verified_exit' }
            throw (New-OwnerVerificationFailureMessage $Identity `
                'ReturnValue=2 (access denied); protected-system identity verified' $reconciliation)
        }
        if ($ownerReturnValue -ne 0) {
            $outcome = "ReturnValue=$ownerReturnValue"
            if (Resolve-UnsuccessfulOwnerQuery $Identity $outcome $FindProcessById `
                    $true) { return 'verified_exit' }
        }
        $sidProperty = $owner.PSObject.Properties['Sid']
        try {
            if ($null -eq $sidProperty -or
                [string]::IsNullOrWhiteSpace([string]$sidProperty.Value)) {
                throw [FormatException]::new('GetOwnerSid returned no SID.')
            }
            $ownerSid = [Security.Principal.SecurityIdentifier]([string]$sidProperty.Value)
        }
        catch {
            $outcome = "ReturnValue=0 with invalid SID ($(Get-ExceptionDiagnostic $_))"
            if (Resolve-UnsuccessfulOwnerQuery $Identity $outcome $FindProcessById `
                    $false) { return 'verified_exit' }
        }
        if ($ownerSid.Value -eq $WorkerSid) {
            throw "Worker process $($Identity.ProcessId) is still running; rollback stopped."
        }
        return 'verified'
    }
    for ($snapshotNumber = 0; $snapshotNumber -le $MaximumReconciliationSnapshots; $snapshotNumber++) {
        & $assertWithinDeadline
        $processes = @(& $EnumerateProcesses)
        & $assertWithinDeadline
        if ($processes.Count -gt $MaximumSnapshotProcesses) {
            throw "Worker-process snapshot contains $($processes.Count) entries, exceeding the $MaximumSnapshotProcesses-entry safety bound; rollback stopped."
        }
        $phase = if ($snapshotNumber -eq 0) {
            'baseline'
        }
        else { "reconciliation $snapshotNumber/$MaximumReconciliationSnapshots" }
        & $ReportProgress "Worker-process ownership $phase snapshot started; process count=$($processes.Count); cached identities=$($verifiedIdentities.Count); elapsedSeconds=$([Math]::Round($stopwatch.Elapsed.TotalSeconds, 1))."
        $snapshotPids = [Collections.Generic.HashSet[uint32]]::new()
        $snapshotNewIdentityCount = 0
        for ($index = 0; $index -lt $processes.Count; $index++) {
            $process = $processes[$index]
            if ($index -gt 0 -and $index % $ProgressInterval -eq 0) {
                & $ReportProgress "Worker-process ownership $phase snapshot progress; checked=$index/$($processes.Count); new identities=$snapshotNewIdentityCount; cached identities=$($verifiedIdentities.Count); verified exits=$verifiedExitCount; elapsedSeconds=$([Math]::Round($stopwatch.Elapsed.TotalSeconds, 1))."
            }
            & $assertWithinDeadline
            try { $processId = [uint32]$process.ProcessId }
            catch { throw "Process snapshot entry $index has an invalid PID; rollback stopped." }
            if (-not $snapshotPids.Add($processId)) {
                throw "Process snapshot returned duplicate PID $processId; rollback stopped."
            }
            if ($processId -eq 0) {
                if (-not (Test-SystemIdleProcessEntry $process)) {
                    throw 'PID 0 is not the expected System Idle Process entry; rollback stopped.'
                }
                try { $idleOwner = & $QueryOwnerSid $process }
                catch { throw 'Could not verify the PID 0 System Idle Process entry; rollback stopped.' }
                if ([uint32]$idleOwner.ReturnValue -ne 2) {
                    throw 'PID 0 did not have the expected protected system ownership result; rollback stopped.'
                }
                continue
            }
            $identity = Get-ProcessCreationIdentity $process
            $identityKey = Get-ProcessCreationIdentityKey $identity
            if ($verifiedIdentities.Contains($identityKey)) { continue }
            $snapshotNewIdentityCount++
            if ($snapshotNumber -gt 0) {
                $reconciliationIdentityCount++
                if ($reconciliationIdentityCount -gt $MaximumReconciliationIdentities) {
                    throw "Worker-process reconciliation observed more than $MaximumReconciliationIdentities new or changed identities; rollback stopped."
                }
            }
            $validation = & $validateOwnership $process $identity
            & $assertWithinDeadline
            if ($validation -eq 'verified') {
                [void]$verifiedIdentities.Add($identityKey)
            }
            elseif ($validation -eq 'verified_exit') {
                $verifiedExitCount++
                & $ReportProgress "Worker-process ownership $phase snapshot reconciled an independently verified natural exit without discarding prior checks; PID=$($identity.ProcessId); checked=$($index + 1)/$($processes.Count); verified exits=$verifiedExitCount; elapsedSeconds=$([Math]::Round($stopwatch.Elapsed.TotalSeconds, 1))."
            }
            else {
                throw "Worker-process ownership validation returned an unknown result for PID $($identity.ProcessId); rollback stopped."
            }
        }
        & $ReportProgress "Worker-process ownership $phase snapshot completed; checked=$($processes.Count)/$($processes.Count); new identities=$snapshotNewIdentityCount; cached identities=$($verifiedIdentities.Count); verified exits=$verifiedExitCount; elapsedSeconds=$([Math]::Round($stopwatch.Elapsed.TotalSeconds, 1))."
        if ($snapshotNumber -gt 0 -and $snapshotNewIdentityCount -eq 0) {
            & $ReportProgress "Worker-process ownership reconciliation completed from an independent final snapshot; snapshots=$($snapshotNumber + 1); cached identities=$($verifiedIdentities.Count); verified exits=$verifiedExitCount; elapsedSeconds=$([Math]::Round($stopwatch.Elapsed.TotalSeconds, 1))."
            return
        }
        if ($snapshotNumber -eq $MaximumReconciliationSnapshots) {
            throw "Worker-process ownership reconciliation did not reach a stable independent final snapshot after $MaximumReconciliationSnapshots reconciliation snapshots; rollback stopped."
        }
    }
}

function Assert-OwnedAccountDisabledAndQuiescent {
    param($State)
    $account = Get-LocalUser -SID ([Security.Principal.SecurityIdentifier]$State.workerSid) `
        -ErrorAction SilentlyContinue
    if ($null -eq $account) { throw 'The owned worker account disappeared during rollback.' }
    [void](Resolve-OwnedAccountState $State $account)
    if ($account.Enabled) { throw 'The owned worker account is enabled during rollback.' }
    Assert-NoWorkerProcesses ([string]$State.workerSid)
    $accountAfterScan = Get-LocalUser -SID ([Security.Principal.SecurityIdentifier]$State.workerSid) `
        -ErrorAction SilentlyContinue
    if ($null -eq $accountAfterScan) {
        throw 'The owned worker account disappeared during the process-ownership scan.'
    }
    [void](Resolve-OwnedAccountState $State $accountAfterScan)
    if ($accountAfterScan.Enabled) {
        throw 'The owned worker account became enabled during the process-ownership scan.'
    }
    return $accountAfterScan
}

function Assert-NoReparseDescendants {
    param([string]$Root)
    $queue = [Collections.Generic.Queue[string]]::new()
    $queue.Enqueue($Root)
    while ($queue.Count -gt 0) {
        $directory = $queue.Dequeue()
        foreach ($entry in [IO.Directory]::GetFileSystemEntries($directory)) {
            $info = Get-PathInfo $entry
            if (($info.Attributes -band $ReparseAttribute) -ne 0) {
                throw "Unexpected reparse point prevents disposable cleanup: $entry"
            }
            if (($info.Attributes -band $DirectoryAttribute) -ne 0) { $queue.Enqueue($entry) }
        }
    }
}

function Assert-ExpectedSandboxContents {
    param(
        [string]$Root,
        [object[]]$AllowedDirectories,
        [object[]]$AllowedFiles,
        [string[]]$AllowedReparsePaths = @(),
        [switch]$AllowMissingExpected
    )
    $directories = [Collections.Generic.Dictionary[string, object]]::new([StringComparer]::OrdinalIgnoreCase)
    $files = [Collections.Generic.Dictionary[string, object]]::new([StringComparer]::OrdinalIgnoreCase)
    $reparses = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($record in $AllowedDirectories) { $directories.Add([IO.Path]::GetFullPath([string]$record.path), $record) }
    foreach ($record in $AllowedFiles) { $files.Add([IO.Path]::GetFullPath([string]$record.path), $record) }
    foreach ($path in $AllowedReparsePaths) { [void]$reparses.Add([IO.Path]::GetFullPath($path)) }
    foreach ($record in $AllowedDirectories) {
        if (-not $AllowMissingExpected -and -not [AccIsolationNative]::ExistsNoFollow([string]$record.path)) {
            throw "Expected sandbox directory is missing: $($record.path)"
        }
    }
    foreach ($record in $AllowedFiles) {
        $optional = $record.PSObject.Properties['optional'] -and [bool]$record.optional
        if (-not $AllowMissingExpected -and -not $optional -and
            -not [AccIsolationNative]::ExistsNoFollow([string]$record.path)) {
            throw "Expected sandbox file is missing: $($record.path)"
        }
    }
    $queue = [Collections.Generic.Queue[string]]::new()
    $queue.Enqueue($Root)
    while ($queue.Count -gt 0) {
        $directory = $queue.Dequeue()
        foreach ($entry in [IO.Directory]::GetFileSystemEntries($directory)) {
            $fullPath = [IO.Path]::GetFullPath($entry)
            $info = Get-PathInfo $entry
            if (($info.Attributes -band $ReparseAttribute) -ne 0) {
                if (-not $reparses.Contains($fullPath)) {
                    throw "Unexpected reparse point remains below the sandbox: $entry"
                }
                continue
            }
            if (($info.Attributes -band $DirectoryAttribute) -ne 0) {
                if (-not $directories.ContainsKey($fullPath)) {
                    throw "Unexpected ordinary directory remains below the sandbox: $entry"
                }
                $record = $directories[$fullPath]
                if ($null -eq $record.identity) {
                    throw "Expected sandbox directory exists without a completed creation record: $entry"
                }
                Assert-SameIdentity $record.identity $info 'Expected sandbox directory'
                $queue.Enqueue($entry)
                continue
            }
            if (-not $files.ContainsKey($fullPath)) {
                throw "Unexpected ordinary file remains below the sandbox: $entry"
            }
            $record = $files[$fullPath]
            Assert-RegularFile $entry 'Expected sandbox file'
            if ($info.NumberOfLinks -ne 1) { throw "Expected sandbox file has an unexpected hard-link count: $entry" }
            $allowIdentityChange = $record.PSObject.Properties['allowIdentityChange'] -and [bool]$record.allowIdentityChange
            if ($null -eq $record.identity -and -not $allowIdentityChange) {
                throw "Expected sandbox file exists without a completed creation record: $entry"
            }
            if ($null -ne $record.identity -and -not $allowIdentityChange) {
                Assert-SameIdentity $record.identity $info 'Expected sandbox file'
            }
            $allowedHashes = @()
            if ($record.PSObject.Properties['sha256Allowlist']) { $allowedHashes = @($record.sha256Allowlist) }
            elseif ($record.PSObject.Properties['sha256']) { $allowedHashes = @([string]$record.sha256) }
            $currentHash = Get-FileSha256 $entry
            if ($allowedHashes.Count -eq 0 -or -not ($allowedHashes -contains $currentHash)) {
                throw "Expected sandbox file content does not match its recovery record: $entry"
            }
        }
    }
}

function Assert-RecoveryArtifactRecordsComplete {
    param($State)
    $partial = $false
    $root = [string]$State.paths.sandboxRoot
    foreach ($record in @($State.sandboxArtifacts.directories.PSObject.Properties.Value)) {
        Assert-SandboxArtifactPath $root ([string]$record.path) 'Sandbox directory record'
        if ($null -eq $record.identity) {
            if ([AccIsolationNative]::ExistsNoFollow([string]$record.path)) {
                throw "Sandbox directory lacks a completed recovery record: $($record.path)"
            }
            $partial = $true
        }
    }
    foreach ($record in @($State.sandboxArtifacts.files.PSObject.Properties.Value)) {
        Assert-SandboxArtifactPath $root ([string]$record.path) 'Sandbox file record'
        $optional = $record.PSObject.Properties['optional'] -and [bool]$record.optional
        if ($optional) { continue }
        if ($null -eq $record.identity) {
            if ([AccIsolationNative]::ExistsNoFollow([string]$record.path)) {
                throw "Sandbox file lacks a completed recovery record: $($record.path)"
            }
            $partial = $true
            continue
        }
        $hasHash = ($record.PSObject.Properties['sha256'] -and
            -not [string]::IsNullOrWhiteSpace([string]$record.sha256)) -or
            ($record.PSObject.Properties['sha256Allowlist'] -and @($record.sha256Allowlist).Count -gt 0)
        if (-not $hasHash) {
            throw "Sandbox file lacks a completed content recovery record: $($record.path)"
        }
    }
    return $partial
}

function Resolve-PendingOwnedFileRecord {
    param([string]$Path, $Record, [string]$StatePath, $State, [string]$Name)
    if (-not ([string]$Record.path).Equals($Path, [StringComparison]::OrdinalIgnoreCase)) {
        throw "$Name path does not match its recovery record."
    }
    if ($null -ne $Record.identity -or
        -not [AccIsolationNative]::ExistsNoFollow($Path)) {
        return
    }
    $pending = $Record.PSObject.Properties['creationPending'] -and [bool]$Record.creationPending
    if (-not $pending) {
        throw "$Name exists without journaled creation intent."
    }
    [void](Assert-OwnedFile $Path $Record $Name)
    $Record.identity = ConvertTo-IdentityRecord (Get-PathInfo $Path)
    $Record.creationPending = $false
    Update-RecoveryState $StatePath $State
}

function Resolve-PendingGeneratedOwnedFileRecord {
    param([string]$Path, $Record, [string]$StatePath, $State, [string]$Name)
    if (-not ([string]$Record.path).Equals($Path, [StringComparison]::OrdinalIgnoreCase)) {
        throw "$Name path does not match its recovery record."
    }
    if ($null -ne $Record.identity -or -not [AccIsolationNative]::ExistsNoFollow($Path)) { return }
    if (-not ($Record.PSObject.Properties['creationPending'] -and [bool]$Record.creationPending)) {
        throw "$Name exists without journaled creation intent."
    }
    Assert-SameIdentity $State.paths.backupRootIdentity (Get-PathInfo (Split-Path -Parent $Path)) `
        "$Name protected parent"
    Assert-RegularFile $Path $Name
    $info = Get-PathInfo $Path
    if ($info.NumberOfLinks -ne 1) { throw "$Name has an unexpected hard-link count." }
    $Record.sha256 = Get-FileSha256 $Path
    $Record.identity = ConvertTo-IdentityRecord $info
    $Record.creationPending = $false
    Update-RecoveryState $StatePath $State
}

function Resolve-PendingTestReparseRecords {
    param($State, [string]$StatePath)
    foreach ($record in @($State.links.PSObject.Properties.Value)) {
        Assert-SandboxArtifactPath ([string]$State.paths.sandboxRoot) ([string]$record.path) `
            'Test reparse record'
        if ($null -ne $record.identity -or
            -not [AccIsolationNative]::ExistsNoFollow([string]$record.path)) {
            continue
        }
        $pending = $record.PSObject.Properties['creationPending'] -and [bool]$record.creationPending
        if (-not $pending) {
            throw "Test reparse exists without journaled creation intent: $($record.path)"
        }
        [void](Assert-VerifiedTestReparse ([string]$record.path) ([pscustomobject]@{
                    path = [string]$record.path
                    reparseTag = [uint32]$record.reparseTag
                    identity = ConvertTo-IdentityRecord (Get-PathInfo ([string]$record.path))
                }) $record.targetIdentity 'Pending test reparse')
        $record.identity = ConvertTo-IdentityRecord (Get-PathInfo ([string]$record.path))
        $record.creationPending = $false
        Update-RecoveryState $StatePath $State
    }
}

function Remove-OwnedFile {
    param([string]$Path, $Record, [string]$Name)
    if (-not (Assert-OwnedFile $Path $Record $Name)) { return }
    $info = Get-PathInfo $Path
    [AccIsolationNative]::DeleteVerifiedRegularFile(
        $Path, $info.VolumeSerial, $info.FileIndexHigh, $info.FileIndexLow, [string]$Record.sha256
    )
    if ([AccIsolationNative]::ExistsNoFollow($Path)) { throw "$Name still exists after deletion." }
}

function Assert-OwnedFile {
    param([string]$Path, $Record, [string]$Name)
    if (-not [AccIsolationNative]::ExistsNoFollow($Path)) { return $false }
    if ([string]::IsNullOrWhiteSpace([string]$Record.sha256)) {
        throw "$Name exists without a completed creation record; it will not be deleted."
    }
    Assert-RegularFile $Path $Name
    $info = Get-PathInfo $Path
    if ($null -ne $Record.identity) { Assert-SameIdentity $Record.identity $info $Name }
    if ($info.NumberOfLinks -ne 1) { throw "$Name has an unexpected hard-link count." }
    if ((Get-FileSha256 $Path) -ne [string]$Record.sha256) { throw "$Name content changed; it will not be deleted." }
    return $true
}

function Remove-VerifiedTestReparse {
    param([string]$Path, $Record, $ExpectedTargetIdentity, [string]$Name)
    $inspection = Assert-VerifiedTestReparse $Path $Record $ExpectedTargetIdentity $Name
    if ($null -eq $inspection) { return }
    $link = $inspection.link
    [AccIsolationNative]::DeleteVerifiedReparsePoint(
        $Path, $link.VolumeSerial, $link.FileIndexHigh, $link.FileIndexLow, $link.ReparseTag
    )
    $targetAfter = Get-PathInfo ([string]$Record.targetPath) -Follow
    Assert-SameIdentity $ExpectedTargetIdentity $targetAfter "$Name target after unlink"
}

function Assert-VerifiedTestReparse {
    param([string]$Path, $Record, $ExpectedTargetIdentity, [string]$Name)
    if (-not [AccIsolationNative]::ExistsNoFollow($Path)) { return $null }
    if ($null -eq $ExpectedTargetIdentity) { throw "$Name target identity is missing." }
    if ($null -eq $Record.identity) { throw "$Name lacks a completed creation identity." }
    $link = Get-PathInfo $Path
    if (($link.Attributes -band $ReparseAttribute) -eq 0) { throw "$Name is no longer a reparse point." }
    if ([uint32]$link.ReparseTag -ne [uint32]$Record.reparseTag) { throw "$Name reparse tag changed." }
    Assert-SameIdentity $Record.identity $link $Name
    $target = Get-PathInfo $Path -Follow
    Assert-SameIdentity $ExpectedTargetIdentity $target "$Name target"
    return [pscustomobject]@{ link = $link; target = $target }
}

function Remove-VerifiedSandbox {
    param(
        [string]$Root,
        $ExpectedIdentity,
        $State,
        [string]$StatePath,
        [object[]]$LinkBindings,
        [object[]]$AllowedDirectories,
        [object[]]$AllowedFiles,
        [scriptblock]$BeforeDelete,
        [switch]$AllowMissingExpected
    )
    $resumeCleanup = $State.status -eq 'sandbox_cleanup_pending'
    $allowMissing = $resumeCleanup -or $AllowMissingExpected
    $presentLinkPaths = @()
    foreach ($binding in $LinkBindings) {
        $record = $binding.record
        $path = [string]$record.path
        if ([AccIsolationNative]::ExistsNoFollow($path)) {
            [void](Assert-VerifiedTestReparse $path $record $record.targetIdentity $binding.name)
            $presentLinkPaths += $path
        }
    }
    Assert-ExpectedSandboxContents $Root $AllowedDirectories $AllowedFiles $presentLinkPaths `
        -AllowMissingExpected:$allowMissing
    foreach ($binding in $LinkBindings) {
        $record = $binding.record
        Remove-VerifiedTestReparse ([string]$record.path) $record $record.targetIdentity $binding.name
    }
    Assert-ExpectedSandboxContents $Root $AllowedDirectories $AllowedFiles `
        -AllowMissingExpected:$allowMissing
    if (-not $resumeCleanup) {
        $State.status = 'sandbox_cleanup_pending'
        Update-RecoveryState $StatePath $State
    }
    if ($null -ne $BeforeDelete) { & $BeforeDelete }
    foreach ($record in $AllowedFiles) {
        $path = [string]$record.path
        if (-not [AccIsolationNative]::ExistsNoFollow($path)) { continue }
        Assert-ExpectedSandboxContents $Root $AllowedDirectories $AllowedFiles `
            -AllowMissingExpected:$true
        $info = Get-PathInfo $path
        [AccIsolationNative]::DeleteVerifiedRegularFile(
            $path, $info.VolumeSerial, $info.FileIndexHigh, $info.FileIndexLow, (Get-FileSha256 $path)
        )
    }
    foreach ($record in @($AllowedDirectories | Sort-Object { ([string]$_.path).Length } -Descending)) {
        $path = [string]$record.path
        if (-not [AccIsolationNative]::ExistsNoFollow($path)) { continue }
        Assert-ExpectedSandboxContents $Root $AllowedDirectories $AllowedFiles `
            -AllowMissingExpected:$true
        $info = Get-PathInfo $path
        [AccIsolationNative]::DeleteVerifiedOrdinaryPath(
            $path, $info.VolumeSerial, $info.FileIndexHigh, $info.FileIndexLow, $true
        )
    }
    $remainingEntries = [IO.Directory]::GetFileSystemEntries($Root)
    if ($remainingEntries.Length -ne 0) {
        throw "Unexpected sandbox content appeared during cleanup; sandbox root preserved: $($remainingEntries -join ', ')"
    }
    Assert-SameIdentity $ExpectedIdentity (Get-PathInfo $Root) 'Sandbox root before recursive cleanup'
    [AccIsolationNative]::DeleteVerifiedOrdinaryPath(
        $Root, $ExpectedIdentity.volumeSerial, $ExpectedIdentity.fileIndexHigh,
        $ExpectedIdentity.fileIndexLow, $true
    )
    if ([AccIsolationNative]::ExistsNoFollow($Root)) { throw 'Sandbox root remains after cleanup.' }
}

function New-LinkRecord {
    param([string]$Path, [string]$TargetPath, [uint32]$ExpectedTag)
    $link = Get-PathInfo $Path
    if (($link.Attributes -band $ReparseAttribute) -eq 0 -or [uint32]$link.ReparseTag -ne $ExpectedTag) {
        throw "Created test link has an unexpected type: $Path"
    }
    $target = Get-PathInfo $Path -Follow
    $directTarget = Get-PathInfo $TargetPath -Follow
    Assert-SameIdentity (ConvertTo-IdentityRecord $directTarget) $target 'Created test link target'
    return [ordered]@{
        path = $Path
        targetPath = $TargetPath
        reparseTag = $ExpectedTag
        identity = ConvertTo-IdentityRecord $link
        targetIdentity = ConvertTo-IdentityRecord $directTarget
        creationPending = $false
    }
}

function Assert-CmdSafePath {
    param([string]$Path)
    if ($Path -match '[&|<>^()%!]') { throw "A test-link path contains unsupported cmd.exe metacharacters: $Path" }
}

function New-TestLinks {
    param($State, [string]$StatePath)
    $cmd = Join-Path $env:SystemRoot 'System32\cmd.exe'
    $specifications = @(
        @('repositoryDirectory', $RepositoryLinkPath, $RepositoryPath, '/J', $JunctionTag),
        @('ownerDirectory', $OwnerLinkPath, $OwnerProfilePath, '/J', $JunctionTag),
        @('repositoryFile', $RepositoryFileLinkPath, $RepositoryCanaryPath, '', $SymbolicLinkTag),
        @('ownerFile', $OwnerFileLinkPath, $OwnerCanaryPath, '', $SymbolicLinkTag)
    )
    foreach ($specification in $specifications) {
        $name = $specification[0]
        $path = $specification[1]
        $target = $specification[2]
        Assert-CmdSafePath $path
        Assert-CmdSafePath $target
        Assert-PathAbsent $path "$name test link"
        $State.links.$name = [ordered]@{
            path = $path
            targetPath = $target
            reparseTag = [uint32]$specification[4]
            identity = $null
            targetIdentity = ConvertTo-IdentityRecord (Get-PathInfo $target -Follow)
            creationPending = $true
        }
        Update-RecoveryState $StatePath $State
        if ([string]::IsNullOrEmpty([string]$specification[3])) {
            & $cmd /d /c mklink $path $target | Out-Null
        }
        else {
            & $cmd /d /c mklink $specification[3] $path $target | Out-Null
        }
        if ($LASTEXITCODE -ne 0) { throw "Failed to create the $name test link." }
        $State.links.$name = New-LinkRecord $path $target ([uint32]$specification[4])
        Update-RecoveryState $StatePath $State
    }
}

function Write-Plan {
    $missingBackupActions = if ($BackupDirectoryPlan.missingPaths.Count -eq 0) {
        '  (none)'
    }
    else {
        @($BackupDirectoryPlan.missingPaths | ForEach-Object { "  $_" }) -join [Environment]::NewLine
    }
    @"
R4 LIVE-1-ISO provisioning plan (no changes made)

Account:
  Create local standard account: $AccountName
  Groups: local Users only; never Administrators
  Password: generated with a CSPRNG, never printed, CurrentUser-DPAPI protected at:
    $CredentialPath

Recovery journal and verified ACL backups created before account/ACL changes:
  $RecoveryPath
  $RepositoryAclBackupPath
  $OwnerAclBackupPath
  $ManifestPath (written only after all provisioning checks pass)

Missing protected backup directories created during Provision:
$missingBackupActions

Existing roots receiving one explicit inheritable DENY FullControl ACE for the exact new worker SID:
  $RepositoryPath
  $OwnerProfilePath

New protected roots (inheritance disabled; owner, Administrators, and SYSTEM retain FullControl):
  $SandboxRoot                     worker: traverse this folder only
  $ControlRoot                     worker: no access
  $DataRoot                        worker: no access
  $FixtureRoot                     worker: Modify
  $ScratchRoot                     worker: Modify
  $ProfileRoot                     worker: Modify
  $RuntimeRoot                     worker: ReadAndExecute only

Provisioning refuses existing canaries, sandbox/backup artifacts, and any unexpected reparse
component on sensitive source, backup, target, repository, or owner-profile paths.

Rollback verifies backup hashes, exact account marker/SID, canary identity/content, and every
test reparse identity/tag/target. It unlinks reparses through verified no-follow handles, proves
their targets survive, restores and verifies both journaled ACLs, rejects any unrecognized sandbox
file, directory, or reparse point, and only then permits recursion or dedicated-account removal.

No Windows feature, firewall, service, scheduled task, logon-right, provider, OpenCode pin,
production activation, or broad Authenticated Users ACL is changed.

Manual execution after review:
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$PSCommandPath" -Mode Provision

Rollback (uses recovery.json even if provisioning stopped before manifest creation):
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$PSCommandPath" -Mode Rollback
"@
}

function Invoke-DisposableTests {
    param([string]$Root)
    $Root = Assert-ExactLocalPath $Root 'TestRoot'
    if ([AccIsolationNative]::ExistsNoFollow($Root)) { throw "Disposable TestRoot already exists: $Root" }
    $testParent = Split-Path -Parent $Root
    if (-not [AccIsolationNative]::ExistsNoFollow($testParent)) {
        [void][IO.Directory]::CreateDirectory($testParent)
    }
    Assert-NoReparseComponents $testParent 'TestRoot parent'
    $target = Join-Path $Root 'target'
    $sandbox = Join-Path $Root 'sandbox'
    $sandboxFixture = Join-Path $sandbox 'Fixture'
    $sandboxRuntime = Join-Path $sandbox 'Runtime'
    $backup = Join-Path $Root 'backup'
    $repository = Join-Path $Root 'repository'
    $owner = Join-Path $Root 'owner'
    $outside = Join-Path $Root 'unrelated.txt'
    $junction = Join-Path $sandbox 'escape'
    $unexpected = Join-Path $sandbox 'unexpected'
    $testPassed = $false
    try {
        foreach ($directory in @($Root, $target, $sandbox, $sandboxFixture, $sandboxRuntime, $backup, $repository, $owner)) {
            [void][IO.Directory]::CreateDirectory($directory)
        }
        Write-ExclusiveText $outside 'unrelated-survives'
        $targetSentinel = Join-Path $target 'sentinel.txt'
        Write-ExclusiveText $targetSentinel 'junction-target-survives'
        $targetIdentity = ConvertTo-IdentityRecord (Get-PathInfo $target -Follow)
        $targetHash = Get-FileSha256 $targetSentinel

        $canary = Join-Path $repository 'canary.txt'
        Write-ExclusiveText $canary 'pre-existing-canary'
        $canaryHash = Get-FileSha256 $canary
        $refused = $false
        try { Assert-PathAbsent $canary 'Repository canary' } catch { $refused = $true }
        if (-not $refused -or (Get-FileSha256 $canary) -ne $canaryHash) {
            throw 'Pre-existing canary protection test failed.'
        }
        $ownerCanary = Join-Path $owner 'canary.txt'
        Write-ExclusiveText $ownerCanary 'pre-existing-owner-canary'
        $ownerCanaryHash = Get-FileSha256 $ownerCanary
        $ownerRefused = $false
        try { Assert-PathAbsent $ownerCanary 'Owner-profile canary' } catch { $ownerRefused = $true }
        if (-not $ownerRefused -or (Get-FileSha256 $ownerCanary) -ne $ownerCanaryHash) {
            throw 'Pre-existing owner canary protection test failed.'
        }
        $canaryAlias = Join-Path $repository 'canary-alias'
        & cmd.exe /d /c mklink /J $canaryAlias $target | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not create the disposable canary junction.' }
        $canaryReparseRefused = $false
        try { Assert-PathAbsent $canaryAlias 'Repository canary' } catch { $canaryReparseRefused = $true }
        if (-not $canaryReparseRefused) { throw 'Reparse canary protection test failed.' }
        $canaryAliasInfo = Get-PathInfo $canaryAlias
        [AccIsolationNative]::DeleteVerifiedReparsePoint(
            $canaryAlias, $canaryAliasInfo.VolumeSerial, $canaryAliasInfo.FileIndexHigh,
            $canaryAliasInfo.FileIndexLow, $canaryAliasInfo.ReparseTag
        )

        $sourceTarget = Join-Path $Root 'source-target'
        [void][IO.Directory]::CreateDirectory($sourceTarget)
        $sourceAlias = Join-Path $Root 'source-alias'
        & cmd.exe /d /c mklink /J $sourceAlias $sourceTarget | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not create the disposable source junction.' }
        $reparseRefused = $false
        try { Assert-NoReparseComponents $sourceAlias 'Sensitive source' } catch { $reparseRefused = $true }
        if (-not $reparseRefused) { throw 'Sensitive-source reparse rejection test failed.' }
        $sourceLink = Get-PathInfo $sourceAlias
        [AccIsolationNative]::DeleteVerifiedReparsePoint(
            $sourceAlias, $sourceLink.VolumeSerial, $sourceLink.FileIndexHigh,
            $sourceLink.FileIndexLow, $sourceLink.ReparseTag
        )

        $backupTarget = Join-Path $Root 'backup-target'
        [void][IO.Directory]::CreateDirectory($backupTarget)
        $backupAlias = Join-Path $Root 'backup-alias'
        & cmd.exe /d /c mklink /J $backupAlias $backupTarget | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not create the disposable backup junction.' }
        $backupRefused = $false
        try { Assert-NoReparseComponents $backupAlias 'Sensitive backup' } catch { $backupRefused = $true }
        if (-not $backupRefused) { throw 'Sensitive-backup reparse rejection test failed.' }
        $backupLink = Get-PathInfo $backupAlias
        [AccIsolationNative]::DeleteVerifiedReparsePoint(
            $backupAlias, $backupLink.VolumeSerial, $backupLink.FileIndexHigh,
            $backupLink.FileIndexLow, $backupLink.ReparseTag
        )

        $targetParent = Join-Path $Root 'target-parent'
        [void][IO.Directory]::CreateDirectory($targetParent)
        $targetAlias = Join-Path $targetParent 'runtime'
        & cmd.exe /d /c mklink /J $targetAlias $target | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not create the disposable target junction.' }
        $targetRefused = $false
        try { Assert-PathAbsent (Join-Path $targetAlias 'new.exe') 'Sensitive target' } catch { $targetRefused = $true }
        if (-not $targetRefused) { throw 'Sensitive-target reparse rejection test failed.' }
        $targetAliasInfo = Get-PathInfo $targetAlias
        [AccIsolationNative]::DeleteVerifiedReparsePoint(
            $targetAlias, $targetAliasInfo.VolumeSerial, $targetAliasInfo.FileIndexHigh,
            $targetAliasInfo.FileIndexLow, $targetAliasInfo.ReparseTag
        )

        $repositoryBackup = Join-Path $backup 'repository.sddl'
        $ownerBackup = Join-Path $backup 'owner.sddl'
        Write-ExclusiveText $repositoryBackup (Get-AclSddl $repository)
        Write-ExclusiveText $ownerBackup (Get-AclSddl $owner)
        $statePath = Join-Path $backup 'recovery.json'
        $operationId = [Guid]::NewGuid().ToString('N')
        $state = [ordered]@{
            version = 5
            operationId = $operationId
            status = 'account_create_pending'
            accountName = $AccountName
            accountDescription = Get-AccountOperationMarker $operationId
            workerSid = $null
            backups = [ordered]@{
                repositorySha256 = Get-FileSha256 $repositoryBackup
                ownerSha256 = Get-FileSha256 $ownerBackup
                repositoryIdentity = ConvertTo-IdentityRecord (Get-PathInfo $repositoryBackup)
                ownerIdentity = ConvertTo-IdentityRecord (Get-PathInfo $ownerBackup)
            }
            paths = [ordered]@{
                repositoryPath = $repository
                ownerProfilePath = $owner
            }
            acls = [ordered]@{
                repositoryOriginalHash = 'repository-original'
                repositoryIntendedHash = 'repository-intended'
                ownerOriginalHash = 'owner-original'
                ownerIntendedHash = 'owner-intended'
            }
            pendingCredential = $null
        }
        $pendingCredentialPath = Join-Path $backup 'pending-worker-credential.dpapi'
        Write-ExclusiveText $pendingCredentialPath 'disposable-protected-credential'
        $state.pendingCredential = [ordered]@{
            path = $pendingCredentialPath
            sha256 = Get-FileSha256 $pendingCredentialPath
            identity = ConvertTo-IdentityRecord (Get-PathInfo $pendingCredentialPath)
            creationPending = $false
        }
        Write-AtomicJson $statePath $state -CreateNew
        Write-ExclusiveText (Join-Path $Root 'simulated-account.txt') $state.accountDescription
        $recovered = Read-RecoveryState $statePath
        if ($recovered.status -ne 'account_create_pending' -or
            (Get-FileSha256 $repositoryBackup) -ne $recovered.backups.repositorySha256 -or
            (Get-FileSha256 $ownerBackup) -ne $recovered.backups.ownerSha256) {
            throw 'Interrupted account-creation recovery test failed.'
        }
        $version4StatePath = Join-Path $backup 'version-4-recovery.json'
        $version4State = $state | ConvertTo-Json -Depth 12 | ConvertFrom-Json
        $version4State.version = 4
        $version4State.paths | Add-Member -NotePropertyName sandboxRoot -NotePropertyValue $sandbox -Force
        $version4State | Add-Member -NotePropertyName sandboxIdentity -NotePropertyValue `
            (ConvertTo-IdentityRecord (Get-PathInfo $sandbox)) -Force
        $version4State | Add-Member -NotePropertyName sandboxArtifacts -NotePropertyValue ([pscustomobject]@{
                directories = [pscustomobject]@{
                    fixture = [pscustomobject]@{
                        path = $sandboxFixture
                        identity = ConvertTo-IdentityRecord (Get-PathInfo $sandboxFixture)
                    }
                    runtime = [pscustomobject]@{
                        path = $sandboxRuntime
                        identity = ConvertTo-IdentityRecord (Get-PathInfo $sandboxRuntime)
                    }
                }
                files = [pscustomobject]@{}
            }) -Force
        $version4State | Add-Member -NotePropertyName links -NotePropertyValue ([pscustomobject]@{}) -Force
        Write-AtomicJson $version4StatePath $version4State -CreateNew
        $version4Recovered = Read-RecoveryState $version4StatePath
        if ($version4Recovered.version -ne 4) {
            throw 'Version-4 recovery journal compatibility test failed.'
        }
        [IO.File]::Delete($version4StatePath)
        $version5ShapeRefused = $false
        try { [void](Read-RecoveryState $statePath -RequireProvisioningShape) }
        catch { $version5ShapeRefused = $_.Exception.Message -like '*protocol*' }
        if (-not $version5ShapeRefused) {
            throw 'Incomplete version-5 recovery journal was not refused.'
        }
        Test-IsolationProbeProtocolVersion 1
        Test-ProcessProbeProtocolVersion 1
        foreach ($binding in @(
                @({ Test-IsolationProbeProtocolVersion 2 }, 'isolation'),
                @({ Test-ProcessProbeProtocolVersion 2 }, 'process')
            )) {
            $protocolRefused = $false
            try { & $binding[0] } catch { $protocolRefused = $_.Exception.Message -like '*incompatible*' }
            if (-not $protocolRefused) {
                throw "Incompatible $($binding[1]) probe protocol version was not refused."
            }
        }
        [void](Assert-Backup $repositoryBackup $recovered.backups.repositorySha256 `
            $recovered.backups.repositoryIdentity 'Disposable repository ACL backup')
        [void](Assert-Backup $ownerBackup $recovered.backups.ownerSha256 `
            $recovered.backups.ownerIdentity 'Disposable owner ACL backup')
        foreach ($status in @('prepared', 'credential_staged', 'account_create_pending',
                'account_created', 'sandbox_created', 'canaries_created', 'links_created')) {
            $state.status = $status
            Update-RecoveryState $statePath $state
            $checkpoint = Read-RecoveryState $statePath
            if ($checkpoint.status -ne $status -or
                (Get-FileSha256 $repositoryBackup) -ne $checkpoint.backups.repositorySha256 -or
                (Get-FileSha256 $ownerBackup) -ne $checkpoint.backups.ownerSha256) {
                throw "Intermediate failure recovery checkpoint failed at $status."
            }
        }
        $state.status = 'account_create_pending'
        $ownedAccount = [pscustomobject]@{
            Name = $AccountName
            Description = $state.accountDescription
            SID = [Security.Principal.SecurityIdentifier]'S-1-5-21-1-2-3-1001'
            PrincipalSource = 'Local'
            Enabled = $true
        }
        $accountEvents = [Collections.Generic.List[string]]::new()
        Disable-OwnedAccountForRollback $state $statePath $ownedAccount {
            param($Sid)
            if ((Read-RecoveryState $statePath).workerSid -ne $Sid.Value) {
                throw 'Recovered worker SID was not durable before account disable.'
            }
            $accountEvents.Add("disable:$($Sid.Value)")
            $ownedAccount.Enabled = $false
        }
        if ($state.workerSid -ne $ownedAccount.SID.Value -or $ownedAccount.Enabled) {
            throw 'Interrupted account marker/SID recovery test failed.'
        }
        Remove-OwnedFile $pendingCredentialPath $state.pendingCredential 'Disposable pending credential'
        if ([AccIsolationNative]::ExistsNoFollow($pendingCredentialPath)) {
            throw 'Interrupted account rollback retained its pending credential.'
        }
        Remove-OwnedAccountForRollback $state $statePath $ownedAccount {
            param($Sid)
            if ((Read-RecoveryState $statePath).status -ne 'account_removal_pending') {
                throw 'Account-removal checkpoint was not durable before removal.'
            }
            $accountEvents.Add("remove:$($Sid.Value)")
        }
        $state.status = 'rolled_back'
        Update-RecoveryState $statePath $state
        if (($accountEvents -join ',') -ne "disable:$($ownedAccount.SID.Value),remove:$($ownedAccount.SID.Value)" -or
            (Read-RecoveryState $statePath).status -ne 'rolled_back') {
            throw 'Verified account rollback test failed.'
        }
        $foreignActions = [Collections.Generic.List[string]]::new()
        $foreignRefused = $false
        try {
            Disable-OwnedAccountForRollback $state $statePath ([pscustomobject]@{
                    Name = $AccountName
                    Description = 'pre-existing account'
                    SID = $ownedAccount.SID
                    PrincipalSource = 'Local'
                }) { param($Sid) $foreignActions.Add($Sid.Value) }
        }
        catch { $foreignRefused = $true }
        if (-not $foreignRefused -or $foreignActions.Count -ne 0) {
            throw 'Unrelated account protection test failed.'
        }
        $conflictActions = [Collections.Generic.List[string]]::new()
        $conflictRefused = $false
        try {
            Assert-NoExistingLocalPrincipal $AccountName `
                { param($Name) $conflictActions.Add("user:$Name"); return $ownedAccount } `
                { param($Name) $conflictActions.Add("group:$Name"); return $null }
        }
        catch { $conflictRefused = $true }
        if (-not $conflictRefused -or ($conflictActions -join ',') -ne "user:$AccountName") {
            throw 'Conflicting existing account test failed.'
        }

        $workerSid = $ownedAccount.SID.Value
        $newProcess = {
            param([uint32]$ProcessId, [DateTime]$CreationDate)
            [pscustomobject]@{ ProcessId = $ProcessId; CreationDate = $CreationDate }
        }
        $newOwner = {
            param([uint32]$ReturnValue, [string]$Sid)
            [pscustomobject]@{ ReturnValue = $ReturnValue; Sid = $Sid }
        }
        $notFoundException = $null
        $disposableProcess = Start-Process -FilePath "$env:SystemRoot\System32\cmd.exe" `
            -ArgumentList @('/c', 'ping -n 30 127.0.0.1 >nul') -WindowStyle Hidden -PassThru
        try {
            $disposableProcessId = [uint32]$disposableProcess.Id
            $staleCimProcess = Get-CimInstance Win32_Process `
                -Filter "ProcessId = $disposableProcessId" -ErrorAction Stop
            $disposableProcess.Kill()
            [void]$disposableProcess.WaitForExit()
            Start-Sleep -Milliseconds 100
            try {
                Invoke-CimMethod -InputObject $staleCimProcess -MethodName GetOwnerSid `
                    -ErrorAction Stop | Out-Null
            }
            catch { $notFoundException = $_.Exception }
        }
        finally {
            if (-not $disposableProcess.HasExited) {
                $disposableProcess.Kill()
                [void]$disposableProcess.WaitForExit()
            }
            $disposableProcess.Dispose()
        }
        if ($notFoundException -isnot [Microsoft.Management.Infrastructure.CimException] -or
            [uint32]$notFoundException.StatusCode -ne 6 -or
            $notFoundException.NativeErrorCode -ne [Microsoft.Management.Infrastructure.NativeErrorCode]::NotFound -or
            $notFoundException.HResult -ne [int]-2146233088 -or
            -not (Test-CimProcessNotFoundError $notFoundException)) {
            throw 'Windows PowerShell 5.1 did not produce the expected typed CIM NotFound result.'
        }
        if (Test-CimProcessNotFoundError ([Runtime.InteropServices.COMException]::new(
                    'Not found', [int]-2147217406
                )) -or Test-CimProcessNotFoundError ([Exception]::new('Not found'))) {
            throw 'Untyped HResult or message text was accepted as CIM NotFound.'
        }
        $notFoundDiagnostic = Get-ExceptionDiagnostic $notFoundException
        if (-not $notFoundDiagnostic.Contains('statusCode=6') -or
            -not $notFoundDiagnostic.Contains('nativeErrorCode=NotFound (6)') -or
            -not $notFoundDiagnostic.Contains('hresult=-2146233088')) {
            throw 'Typed CIM NotFound diagnostics did not preserve the observed properties.'
        }
        $notFound = { throw $notFoundException }.GetNewClosure()

        $protectedOwnerQueries = [Collections.Generic.List[uint32]]::new()
        $protectedStatusQueries = [Collections.Generic.List[uint32]]::new()
        Assert-NoWorkerProcesses $workerSid {
            @(
                [pscustomobject]@{
                    ProcessId = [uint32]0
                    Name = 'System Idle Process'
                    CreationDate = $null
                },
                [pscustomobject]@{
                    ProcessId = [uint32]4
                    Name = 'System'
                    CreationDate = [DateTime]'2026-09-24T09:59:59.0000000Z'
                },
                [pscustomobject]@{
                    ProcessId = [uint32]4000
                    Name = 'lsass.exe'
                    CreationDate = [DateTime]'2026-09-24T09:59:59.5000000Z'
                }
            )
        } {
            param($Process)
            $protectedOwnerQueries.Add([uint32]$Process.ProcessId)
            return & $newOwner 2 $null
        } {
            param($ProcessId)
            if ($ProcessId -eq 4) {
                return @([pscustomobject]@{
                        ProcessId = [uint32]4
                        Name = 'System'
                        CreationDate = [DateTime]'2026-09-24T09:59:59.0000000Z'
                    })
            }
            return @([pscustomobject]@{
                    ProcessId = [uint32]4000
                    Name = 'lsass.exe'
                    CreationDate = [DateTime]'2026-09-24T09:59:59.5000000Z'
                })
        } {
            param($ProcessId)
            $protectedStatusQueries.Add($ProcessId)
            return $ProcessId -eq 4000
        }
        if (($protectedOwnerQueries -join ',') -ne '0,4,4000,0' -or
            ($protectedStatusQueries -join ',') -ne '4000') {
            throw 'PID 0, PID 4, and protected-system process handling test failed.'
        }

        $ordinaryMissingIdentityRefused = $false
        try {
            Assert-NoWorkerProcesses $workerSid {
                @([pscustomobject]@{ ProcessId = [uint32]4001; Name = 'worker.exe'; CreationDate = $null })
            } { param($Process) & $newOwner 0 'S-1-5-18' } { param($ProcessId) return @() }
        }
        catch { $ordinaryMissingIdentityRefused = $_.Exception.Message -like '*creation identity*' }
        if (-not $ordinaryMissingIdentityRefused) {
            throw 'An ordinary process without a creation identity did not stop rollback.'
        }

        $unexpectedProtectedRefused = $false
        try {
            Assert-NoWorkerProcesses $workerSid {
                @([pscustomobject]@{
                    ProcessId = [uint32]4002
                    Name = 'worker.exe'
                    CreationDate = [DateTime]'2026-09-24T09:59:59.5000000Z'
                })
            } { param($Process) & $newOwner 2 $null } {
                param($ProcessId)
                @([pscustomobject]@{
                        ProcessId = [uint32]4002
                        Name = 'worker.exe'
                        CreationDate = [DateTime]'2026-09-24T09:59:59.5000000Z'
                    })
            } { param($ProcessId) return $false }
        }
        catch { $unexpectedProtectedRefused = $_.Exception.Message -like '*Could not verify the owner SID*' }
        if (-not $unexpectedProtectedRefused) {
            throw 'An inaccessible ordinary process did not stop rollback.'
        }

        $nonzeroExitEnumeration = [pscustomobject]@{ count = 0 }
        Assert-NoWorkerProcesses $workerSid {
            $nonzeroExitEnumeration.count++
            if ($nonzeroExitEnumeration.count -eq 1) {
                return @([pscustomobject]@{
                        ProcessId = [uint32]4050
                        Name = 'short-lived.exe'
                        CreationDate = [DateTime]'2026-09-24T09:59:59.7500000Z'
                    })
            }
            return @(& $newProcess 4051 ([DateTime]'2026-09-24T09:59:59.8750000Z'))
        } {
            param($Process)
            if ($Process.ProcessId -eq 4050) { return & $newOwner 9 $null }
            return & $newOwner 0 'S-1-5-18'
        } { param($ProcessId) return @() }
        if ($nonzeroExitEnumeration.count -ne 3) {
            throw 'A nonzero owner result for a process that exited did not reach an independent stable snapshot.'
        }

        $nonzeroLiveRefused = $false
        try {
            Assert-NoWorkerProcesses $workerSid {
                @([pscustomobject]@{
                        ProcessId = [uint32]4052
                        Name = 'inaccessible-live.exe'
                        CreationDate = [DateTime]'2026-09-24T09:59:59.9000000Z'
                    })
            } { param($Process) & $newOwner 8 $null } {
                param($ProcessId)
                @([pscustomobject]@{
                        ProcessId = [uint32]4052
                        Name = 'inaccessible-live.exe'
                        CreationDate = [DateTime]'2026-09-24T09:59:59.9000000Z'
                    })
            }
        }
        catch {
            $message = $_.Exception.Message
            $nonzeroLiveRefused = $message -like '*PID=4052*' -and
                $message -like "*process name='inaccessible-live.exe'*" -and
                $message -like '*creation identity=*' -and
                $message.Contains('GetOwnerSid outcome=[ReturnValue=8]') -and
                $message.Contains('reconciliation result=[same live process')
        }
        if (-not $nonzeroLiveRefused) {
            throw 'A live inaccessible process did not fail closed with complete owner-query diagnostics.'
        }

        $nonzeroReuseRefused = $false
        try {
            Assert-NoWorkerProcesses $workerSid {
                @([pscustomobject]@{
                        ProcessId = [uint32]4053
                        Name = 'exiting.exe'
                        CreationDate = [DateTime]'2026-09-24T09:59:59.9250000Z'
                    })
            } { param($Process) & $newOwner 9 $null } {
                param($ProcessId)
                @([pscustomobject]@{
                        ProcessId = [uint32]4053
                        Name = 'replacement.exe'
                        CreationDate = [DateTime]'2026-09-24T09:59:59.9500000Z'
                    })
            }
        }
        catch {
            $message = $_.Exception.Message
            $nonzeroReuseRefused = $message -like '*was reused*' -and
                $message.Contains('GetOwnerSid outcome=[ReturnValue=9]') -and
                $message.Contains("reconciliation result=[PID reused by process name 'replacement.exe'")
        }
        if (-not $nonzeroReuseRefused) {
            throw 'PID reuse after a nonzero owner result did not fail closed with diagnostics.'
        }

        $exitEnumeration = [pscustomobject]@{ count = 0 }
        $exitProgress = [Collections.Generic.List[string]]::new()
        Assert-NoWorkerProcesses -WorkerSid $workerSid -EnumerateProcesses {
            $exitEnumeration.count++
            if ($exitEnumeration.count -eq 1) {
                return @(& $newProcess 4101 ([DateTime]'2026-09-24T10:00:00.0000000Z'))
            }
            return @(& $newProcess 4102 ([DateTime]'2026-09-24T10:00:01.0000000Z'))
        } {
            param($Process)
            if ($Process.ProcessId -eq 4101) { & $notFound }
            return & $newOwner 0 'S-1-5-18'
        } -FindProcessById { param($ProcessId) return @() } -ProgressInterval 1 -ReportProgress {
            param($Message) $exitProgress.Add($Message)
        }
        if ($exitEnumeration.count -ne 3 -or
            -not ($exitProgress | Where-Object { $_ -like '*reconciled an independently verified natural exit without discarding prior checks*' }) -or
            -not ($exitProgress | Where-Object { $_ -like '*independent final snapshot*' })) {
            throw 'Verified process exit did not preserve prior checks and reach an independent final snapshot.'
        }

        $consecutiveExitEnumeration = [pscustomobject]@{ count = 0 }
        $consecutiveExitOwnerQueries = [Collections.Generic.List[uint32]]::new()
        Assert-NoWorkerProcesses $workerSid {
            $consecutiveExitEnumeration.count++
            if ($consecutiveExitEnumeration.count -eq 1) {
                return @(
                    & $newProcess 4110 ([DateTime]'2026-09-24T10:00:01.0000000Z')
                    & $newProcess 4111 ([DateTime]'2026-09-24T10:00:02.0000000Z')
                )
            }
            if ($consecutiveExitEnumeration.count -eq 2) {
                return @(
                    & $newProcess 4110 ([DateTime]'2026-09-24T10:00:01.0000000Z')
                    & $newProcess 4112 ([DateTime]'2026-09-24T10:00:03.0000000Z')
                )
            }
            if ($consecutiveExitEnumeration.count -eq 3) {
                return @(
                    & $newProcess 4110 ([DateTime]'2026-09-24T10:00:01.0000000Z')
                    & $newProcess 4113 ([DateTime]'2026-09-24T10:00:04.0000000Z')
                )
            }
            return @(& $newProcess 4110 ([DateTime]'2026-09-24T10:00:01.0000000Z'))
        } {
            param($Process)
            $consecutiveExitOwnerQueries.Add([uint32]$Process.ProcessId)
            if ($Process.ProcessId -in @(4111, 4112, 4113)) { & $notFound }
            return & $newOwner 0 'S-1-5-18'
        } { param($ProcessId) return @() }
        if ($consecutiveExitEnumeration.count -ne 4 -or
            @($consecutiveExitOwnerQueries | Where-Object { $_ -eq 4110 }).Count -ne 1) {
            throw 'Repeated late verified exits did not retain the prior successful ownership check.'
        }

        $unstableEnumeration = [pscustomobject]@{ count = 0 }
        $unstableRefused = $false
        try {
            Assert-NoWorkerProcesses $workerSid {
                $unstableEnumeration.count++
                return @(& $newProcess (4120 + $unstableEnumeration.count) `
                        ([DateTime]'2026-09-24T10:00:05.0000000Z'))
            } { param($Process) & $notFound } { param($ProcessId) return @() } `
                -MaximumReconciliationSnapshots 3 `
                -ReportProgress { param($Message) [void]$Message }
        }
        catch { $unstableRefused = $_.Exception.Message -like '*stable independent final snapshot after 3 reconciliation snapshots*' }
        if (-not $unstableRefused -or $unstableEnumeration.count -ne 4) {
            throw 'Continuously changing process identities did not stop after the bounded reconciliation limit.'
        }

        $appearingWorkerEnumeration = [pscustomobject]@{ count = 0 }
        $appearingWorkerRefused = $false
        try {
            Assert-NoWorkerProcesses $workerSid {
                $appearingWorkerEnumeration.count++
                if ($appearingWorkerEnumeration.count -eq 1) {
                    return @(& $newProcess 4130 ([DateTime]'2026-09-24T10:00:06.0000000Z'))
                }
                return @(
                    & $newProcess 4130 ([DateTime]'2026-09-24T10:00:06.0000000Z')
                    & $newProcess 4131 ([DateTime]'2026-09-24T10:00:07.0000000Z')
                )
            } {
                param($Process)
                if ($Process.ProcessId -eq 4131) { return & $newOwner 0 $workerSid }
                return & $newOwner 0 'S-1-5-18'
            } { param($ProcessId) return @() }
        }
        catch { $appearingWorkerRefused = $_.Exception.Message -like '*Worker process 4131 is still running*' }
        if (-not $appearingWorkerRefused -or $appearingWorkerEnumeration.count -ne 2) {
            throw 'A worker process appearing in a reconciliation snapshot did not stop rollback.'
        }

        $snapshotReuseEnumeration = [pscustomobject]@{ count = 0 }
        $snapshotReuseOwnerQueries = [Collections.Generic.List[string]]::new()
        Assert-NoWorkerProcesses $workerSid {
            $snapshotReuseEnumeration.count++
            if ($snapshotReuseEnumeration.count -eq 1) {
                return @(& $newProcess 4140 ([DateTime]'2026-09-24T10:00:08.0000000Z'))
            }
            return @(& $newProcess 4140 ([DateTime]'2026-09-24T10:00:09.0000000Z'))
        } {
            param($Process)
            $snapshotReuseOwnerQueries.Add("$($Process.ProcessId)|$($Process.CreationDate.ToUniversalTime().ToString('o'))")
            return & $newOwner 0 'S-1-5-18'
        } { param($ProcessId) return @() }
        if ($snapshotReuseEnumeration.count -ne 3 -or $snapshotReuseOwnerQueries.Count -ne 2 -or
            $snapshotReuseOwnerQueries[0] -eq $snapshotReuseOwnerQueries[1]) {
            throw 'PID reuse between snapshots was not treated as a new identity requiring full validation.'
        }

        $pidReuseRefused = $false
        try {
            Assert-NoWorkerProcesses $workerSid {
                @(& $newProcess 4201 ([DateTime]'2026-09-24T10:01:00.0000000Z'))
            } { param($Process) & $notFound } {
                param($ProcessId)
                @(& $newProcess $ProcessId ([DateTime]'2026-09-24T10:01:01.0000000Z'))
            }
        }
        catch { $pidReuseRefused = $_.Exception.Message -like '*was reused*' }
        if (-not $pidReuseRefused) { throw 'PID reuse was not refused during process reconciliation.' }

        $unverifiableRefused = $false
        try {
            Assert-NoWorkerProcesses $workerSid {
                @([pscustomobject]@{
                        ProcessId = [uint32]4301
                        Name = 'exception.exe'
                        CreationDate = [DateTime]'2026-09-24T10:02:00.0000000Z'
                    })
            } { param($Process) throw [UnauthorizedAccessException]::new('Disposable access failure.') } {
                param($ProcessId) return @()
            }
        }
        catch {
            $message = $_.Exception.Message
            $unverifiableRefused = $message -like '*Could not verify the owner SID*' -and
                $message -like '*PID=4301*' -and
                $message -like "*process name='exception.exe'*" -and
                $message.Contains('GetOwnerSid outcome=[exception type=System.UnauthorizedAccessException') -and
                $message.Contains('reconciliation result=[PID absent on immediate identity re-query]')
        }
        if (-not $unverifiableRefused) { throw 'Unverifiable process ownership did not stop rollback.' }

        $liveUnverifiableRefused = $false
        try {
            Assert-NoWorkerProcesses $workerSid {
                @(& $newProcess 4401 ([DateTime]'2026-09-24T10:03:00.0000000Z'))
            } { param($Process) & $notFound } {
                param($ProcessId)
                @(& $newProcess $ProcessId ([DateTime]'2026-09-24T10:03:00.0000000Z'))
            }
        }
        catch { $liveUnverifiableRefused = $_.Exception.Message -like '*live process*' }
        if (-not $liveUnverifiableRefused) {
            throw 'A live process with unverifiable ownership did not stop rollback.'
        }

        $workerRefused = $false
        try {
            Assert-NoWorkerProcesses $workerSid {
                @(& $newProcess 4501 ([DateTime]'2026-09-24T10:04:00.0000000Z'))
            } { param($Process) & $newOwner 0 $workerSid } {
                param($ProcessId) return @()
            }
        }
        catch { $workerRefused = $_.Exception.Message -like '*still running*' }
        if (-not $workerRefused) { throw 'A still-running worker process did not stop rollback.' }

        $rollbackActions = [Collections.Generic.List[string]]::new()
        $rollbackState = $state | ConvertTo-Json -Depth 12 | ConvertFrom-Json
        $rollbackState.status = 'account_created'
        $rollbackState.workerSid = $workerSid
        $processStatePath = Join-Path $backup 'process-recovery.json'
        Write-AtomicJson $processStatePath $rollbackState -CreateNew
        $rollbackAccount = [pscustomobject]@{
            Name = $ownedAccount.Name
            Description = $ownedAccount.Description
            SID = $ownedAccount.SID
            PrincipalSource = 'Local'
            Enabled = $false
        }
        $rollbackEnumeration = [pscustomobject]@{ count = 0 }
        Assert-NoWorkerProcesses -WorkerSid $workerSid -EnumerateProcesses {
            $rollbackEnumeration.count++
            if ($rollbackEnumeration.count -eq 1) {
                return @(& $newProcess 4601 ([DateTime]'2026-09-24T10:05:00.0000000Z'))
            }
            if ($rollbackEnumeration.count -eq 2) {
                return @([pscustomobject]@{
                        ProcessId = [uint32]54836
                        Name = 'svchost.exe'
                        CreationDate = [DateTime]'2026-09-24T10:05:01.0000000Z'
                    })
            }
            return @()
        } -QueryOwnerSid { param($Process) & $notFound } `
            -FindProcessById { param($ProcessId) return @() } `
            -ReportProgress { param($Message) [void]$Message }
        Remove-OwnedAccountForRollback $rollbackState $processStatePath $rollbackAccount {
            param($Sid) $rollbackActions.Add("remove:$($Sid.Value)")
        }
        if ($rollbackEnumeration.count -ne 3 -or ($rollbackActions -join ',') -ne "remove:$workerSid" -or
            (Read-RecoveryState $processStatePath).status -ne 'account_removal_pending') {
            throw 'Rollback did not continue safely after typed CIM NotFound exits in the initial and mandatory fresh scans.'
        }
        [IO.File]::Delete($processStatePath)

        $recoverySandbox = Join-Path $Root 'recovery-sandbox'
        [void][IO.Directory]::CreateDirectory($recoverySandbox)
        Write-ExclusiveText (Join-Path $recoverySandbox '.acc-isolation-operation-id') $operationId
        $state.status = 'sandbox_create_pending'
        $state.sandboxIdentity = $null
        Update-RecoveryState $statePath $state
        Resolve-SandboxIdentity $state $statePath $recoverySandbox
        if ($null -eq $state.sandboxIdentity) { throw 'Interrupted sandbox identity recovery test failed.' }
        Remove-Item -LiteralPath $recoverySandbox -Recurse -Force

        $newInterruptedSandboxState = {
            param([string]$Path, [string]$Id, $Directories, $Files)
            [void][IO.Directory]::CreateDirectory($Path)
            $markerPath = Join-Path $Path '.acc-isolation-operation-id'
            Write-ExclusiveText $markerPath $Id
            $fileRecords = [ordered]@{
                operationMarker = [pscustomobject]@{
                    path = $markerPath
                    sha256 = Get-TextSha256 $Id
                    identity = ConvertTo-IdentityRecord (Get-PathInfo $markerPath)
                }
            }
            foreach ($name in $Files.Keys) { $fileRecords[$name] = $Files[$name] }
            return [pscustomobject]@{
                operationId = $Id
                status = 'sandbox_created'
                paths = [pscustomobject]@{ sandboxRoot = $Path }
                sandboxIdentity = ConvertTo-IdentityRecord (Get-PathInfo $Path)
                sandboxArtifacts = [pscustomobject]@{
                    directories = [pscustomobject]$Directories
                    files = [pscustomobject]$fileRecords
                }
                links = [pscustomobject]@{}
            }
        }
        $rollbackInterruptedSandbox = {
            param($InterruptedState, [string]$Path)
            Update-RecoveryState $statePath $InterruptedState
            Resolve-PendingSandboxArtifactRecords $InterruptedState $statePath
            $partial = Assert-RecoveryArtifactRecordsComplete $InterruptedState
            $allowedDirectories = @($InterruptedState.sandboxArtifacts.directories.PSObject.Properties.Value)
            $allowedFiles = @($InterruptedState.sandboxArtifacts.files.PSObject.Properties.Value)
            Remove-VerifiedSandbox $Path $InterruptedState.sandboxIdentity $InterruptedState $statePath `
                @() $allowedDirectories $allowedFiles $null -AllowMissingExpected:$partial
            if ([AccIsolationNative]::ExistsNoFollow($Path)) {
                throw "Interrupted sandbox cleanup did not remove its verified root: $Path"
            }
        }

        $sandboxOnly = Join-Path $Root 'interrupted-sandbox-only'
        $sandboxOnlyState = & $newInterruptedSandboxState $sandboxOnly ([Guid]::NewGuid().ToString('N')) `
            ([ordered]@{
                fixture = [pscustomobject]@{ path = (Join-Path $sandboxOnly 'Fixture'); identity = $null; creationPending = $false }
            }) `
            ([ordered]@{
                fixture = [pscustomobject]@{ path = (Join-Path $sandboxOnly 'Fixture\task.txt'); sha256 = $null; identity = $null; creationPending = $false }
            })
        $sandboxOnlyState.status = 'sandbox_create_pending'
        $sandboxOnlyState.sandboxIdentity = $null
        $sandboxOnlyState.sandboxArtifacts.files.operationMarker.identity = $null
        Update-RecoveryState $statePath $sandboxOnlyState
        Resolve-SandboxIdentity $sandboxOnlyState $statePath $sandboxOnly
        & $rollbackInterruptedSandbox $sandboxOnlyState $sandboxOnly

        $directoryInterrupted = Join-Path $Root 'interrupted-directory'
        $directoryPath = Join-Path $directoryInterrupted 'Fixture'
        $directoryState = & $newInterruptedSandboxState $directoryInterrupted ([Guid]::NewGuid().ToString('N')) `
            ([ordered]@{
                fixture = [pscustomobject]@{ path = $directoryPath; identity = $null; creationPending = $true }
                runtime = [pscustomobject]@{ path = (Join-Path $directoryInterrupted 'Runtime'); identity = $null; creationPending = $false }
            }) `
            ([ordered]@{
                fixture = [pscustomobject]@{ path = (Join-Path $directoryPath 'task.txt'); sha256 = $null; identity = $null; creationPending = $false }
            })
        Update-RecoveryState $statePath $directoryState
        [void][IO.Directory]::CreateDirectory($directoryPath)
        & $rollbackInterruptedSandbox $directoryState $directoryInterrupted

        $fileInterrupted = Join-Path $Root 'interrupted-file'
        $runtimePath = Join-Path $fileInterrupted 'Runtime'
        $stagedPath = Join-Path $runtimePath 'node.exe'
        $stagedText = 'partially-journaled-staged-file'
        $fileState = & $newInterruptedSandboxState $fileInterrupted ([Guid]::NewGuid().ToString('N')) `
            ([ordered]@{
                runtime = [pscustomobject]@{ path = $runtimePath; identity = $null; creationPending = $true }
                fixture = [pscustomobject]@{ path = (Join-Path $fileInterrupted 'Fixture'); identity = $null; creationPending = $false }
            }) `
            ([ordered]@{
                node = [pscustomobject]@{
                    path = $stagedPath
                    sha256 = Get-TextSha256 $stagedText
                    identity = $null
                    creationPending = $true
                }
                fixture = [pscustomobject]@{ path = (Join-Path $fileInterrupted 'Fixture\task.txt'); sha256 = $null; identity = $null; creationPending = $false }
            })
        Update-RecoveryState $statePath $fileState
        [void][IO.Directory]::CreateDirectory($runtimePath)
        Resolve-PendingSandboxArtifactRecords $fileState $statePath
        $fileState.sandboxArtifacts.files.node.creationPending = $true
        Update-RecoveryState $statePath $fileState
        Write-ExclusiveText $stagedPath $stagedText
        $unknownPath = Join-Path $runtimePath 'owner-notes.txt'
        Write-ExclusiveText $unknownPath 'unknown-content-survives'
        $unknownHash = Get-FileSha256 $unknownPath
        Resolve-PendingSandboxArtifactRecords $fileState $statePath
        $partial = Assert-RecoveryArtifactRecordsComplete $fileState
        $unknownPartialRefused = $false
        try {
            Remove-VerifiedSandbox $fileInterrupted $fileState.sandboxIdentity $fileState $statePath @() `
                @($fileState.sandboxArtifacts.directories.PSObject.Properties.Value) `
                @($fileState.sandboxArtifacts.files.PSObject.Properties.Value) $null `
                -AllowMissingExpected:$partial
        }
        catch { $unknownPartialRefused = $true }
        if (-not $unknownPartialRefused -or (Get-FileSha256 $unknownPath) -ne $unknownHash -or
            -not [AccIsolationNative]::ExistsNoFollow($stagedPath)) {
            throw 'Unknown content was not preserved during interrupted file-staging rollback.'
        }
        [IO.File]::Delete($unknownPath)
        & $rollbackInterruptedSandbox $fileState $fileInterrupted

        $stagingRoot = Join-Path $Root 'version-5-staging'
        $stagingSource = Join-Path $stagingRoot 'reviewed-node.exe'
        $stagingTarget = Join-Path $stagingRoot 'Runtime\node.exe'
        [void][IO.Directory]::CreateDirectory((Split-Path -Parent $stagingTarget))
        Write-ExclusiveText $stagingSource 'reviewed-node-v5'
        $stagingSourceRecord = Get-ReviewedFileRecord $stagingSource 'Disposable reviewed Node source'
        $stagingState = [pscustomobject]@{
            version = 5
            protocols = [pscustomobject]@{ isolationProbe = 1; processProbe = 1 }
            sandboxArtifacts = [pscustomobject]@{
                files = [pscustomobject]@{
                    node = [pscustomobject](New-StagedFileRecord $stagingTarget $stagingSourceRecord 'copied')
                }
            }
        }
        Stage-ReviewedFile $stagingState.sandboxArtifacts.files.node $stagingState $statePath `
            'Disposable staged Node bridge'
        if ($stagingState.sandboxArtifacts.files.node.sourceSha256 -ne
            $stagingState.sandboxArtifacts.files.node.targetSha256 -or
            $null -eq $stagingState.sandboxArtifacts.files.node.sourceIdentity -or
            $null -eq $stagingState.sandboxArtifacts.files.node.identity) {
            throw 'Successful version-5 staged source/target provenance test failed.'
        }
        [IO.File]::WriteAllText($stagingSource, 'changed-reviewed-node-v5', [Text.UTF8Encoding]::new($false))
        $changedSourceRefused = $false
        try { Assert-StagedFileSource $stagingState.sandboxArtifacts.files.node 'Disposable staged Node bridge' }
        catch { $changedSourceRefused = $true }
        if (-not $changedSourceRefused) { throw 'Changed version-5 source was not refused.' }
        [IO.File]::WriteAllText($stagingSource, 'reviewed-node-v5', [Text.UTF8Encoding]::new($false))
        [IO.File]::WriteAllText($stagingTarget, 'stale-node-v5', [Text.UTF8Encoding]::new($false))
        $staleTargetRefused = $false
        try {
            Assert-ExpectedSandboxContents $stagingRoot `
                @([pscustomobject]@{
                        path = Split-Path -Parent $stagingTarget
                        identity = ConvertTo-IdentityRecord (Get-PathInfo (Split-Path -Parent $stagingTarget))
                    }) `
                @($stagingState.sandboxArtifacts.files.node)
        }
        catch { $staleTargetRefused = $true }
        if (-not $staleTargetRefused) { throw 'Stale version-5 staged target was not refused.' }
        Remove-Item -LiteralPath $stagingRoot -Recurse -Force

        $repositoryOriginalAcl = Get-Acl -LiteralPath $repository
        $ownerOriginalAcl = Get-Acl -LiteralPath $owner
        $repositoryOriginalSddl = $repositoryOriginalAcl.GetSecurityDescriptorSddlForm(
            [Security.AccessControl.AccessControlSections]::Access
        )
        $ownerOriginalSddl = $ownerOriginalAcl.GetSecurityDescriptorSddlForm(
            [Security.AccessControl.AccessControlSections]::Access
        )
        $testWorkerSid = [Security.Principal.SecurityIdentifier]'S-1-5-21-111111111-222222222-333333333-4444'
        $repositoryDenyAcl = New-WorkerDenyAcl $repository $testWorkerSid
        $ownerDenyAcl = New-WorkerDenyAcl $owner $testWorkerSid
        $repositoryPredictedSddl = $repositoryDenyAcl.GetSecurityDescriptorSddlForm(
            [Security.AccessControl.AccessControlSections]::Access
        )
        $ownerPredictedSddl = $ownerDenyAcl.GetSecurityDescriptorSddlForm(
            [Security.AccessControl.AccessControlSections]::Access
        )
        $state.acls.repositoryOriginalHash = Get-TextSha256 $repositoryOriginalSddl
        $state.acls.repositoryIntendedHash = Get-IntendedAppliedAclHash $repositoryPredictedSddl
        $state.acls.ownerOriginalHash = Get-TextSha256 $ownerOriginalSddl
        $state.acls.ownerIntendedHash = $null
        Update-RecoveryState $statePath $state
        Set-Acl -LiteralPath $repository -AclObject $repositoryDenyAcl
        $repositoryActualSddl = Get-AclSddl $repository
        if ((Get-TextSha256 $repositoryActualSddl) -ne $state.acls.repositoryIntendedHash) {
            throw 'First post-Set-Acl SDDL normalization recovery test failed.'
        }
        Restore-RequiredAcls $state $repositoryOriginalAcl $ownerOriginalAcl `
            { param($path) Get-AclSddl $path } `
            { param($path, $acl, $name) Set-Acl -LiteralPath $path -AclObject $acl }

        $state.acls.ownerIntendedHash = Get-IntendedAppliedAclHash $ownerPredictedSddl
        Update-RecoveryState $statePath $state
        Set-Acl -LiteralPath $repository -AclObject $repositoryDenyAcl
        Set-Acl -LiteralPath $owner -AclObject $ownerDenyAcl
        $repositoryActualSddl = Get-AclSddl $repository
        $ownerActualSddl = Get-AclSddl $owner
        if ((Get-TextSha256 $repositoryActualSddl) -ne $state.acls.repositoryIntendedHash -or
            (Get-TextSha256 $ownerActualSddl) -ne $state.acls.ownerIntendedHash) {
            throw 'Post-Set-Acl SDDL normalization recovery test failed.'
        }
        Restore-RequiredAcls $state $repositoryOriginalAcl $ownerOriginalAcl `
            { param($path) Get-AclSddl $path } `
            { param($path, $acl, $name) Set-Acl -LiteralPath $path -AclObject $acl }
        $aclValues = @{
            $repository = $repositoryActualSddl
            $owner = $ownerActualSddl
        }
        $aclWrites = [Collections.Generic.List[string]]::new()
        $readAclHash = { param($path) return [string]$aclValues[$path] }
        $writeAcl = {
            param($path, $acl, $name)
            $aclWrites.Add($name)
            $aclValues[$path] = if ($name -eq 'Repository') { $repositoryOriginalSddl } else { $ownerOriginalSddl }
        }
        $driftAcl = [Security.AccessControl.DirectorySecurity]::new()
        $driftAcl.SetSecurityDescriptorSddlForm($repositoryActualSddl)
        [void]$driftAcl.AddAccessRule((New-AclRule $testWorkerSid 'ReadData' 'Allow'))
        $aclValues[$repository] = $driftAcl.GetSecurityDescriptorSddlForm(
            [Security.AccessControl.AccessControlSections]::Access
        )
        $driftRefused = $false
        try { Restore-RequiredAcls $state $repositoryOriginalAcl $ownerOriginalAcl $readAclHash $writeAcl }
        catch { $driftRefused = $true }
        if (-not $driftRefused -or $aclWrites.Count -ne 0 -or $aclValues[$owner] -ne $ownerActualSddl) {
            throw 'ACL drift test did not preserve both journaled ACLs.'
        }
        $aclValues[$repository] = $repositoryActualSddl
        $failedRestoreWrites = [Collections.Generic.List[string]]::new()
        $failedRestore = {
            param($path, $acl, $name)
            [void]$acl
            $failedRestoreWrites.Add($name)
            if ($name -eq 'Repository') { $aclValues[$path] = $repositoryOriginalSddl }
        }
        $restorationRefused = $false
        try { Restore-RequiredAcls $state $repositoryOriginalAcl $ownerOriginalAcl $readAclHash $failedRestore }
        catch { $restorationRefused = $true }
        if (-not $restorationRefused -or $failedRestoreWrites.Count -ne 2 -or
            $aclValues[$repository] -ne $repositoryOriginalSddl -or $aclValues[$owner] -ne $ownerActualSddl) {
            throw 'Failed ACL restoration test did not preserve recoverability.'
        }
        $interruptedState = $state | ConvertTo-Json -Depth 12 | ConvertFrom-Json
        $interruptedState.status = 'sandbox_cleanup_pending'
        Update-RecoveryState $statePath $interruptedState
        $interruptedCheckpoint = Read-RecoveryState $statePath
        if ($interruptedCheckpoint.status -ne 'sandbox_cleanup_pending' -or
            $aclValues[$repository] -ne $repositoryOriginalSddl -or $aclValues[$owner] -ne $ownerActualSddl) {
            throw 'Interrupted rollback checkpoint test failed.'
        }
        $state.status = 'account_removal_pending'
        Update-RecoveryState $statePath $state
        if ((Read-RecoveryState $statePath).status -ne 'account_removal_pending') {
            throw 'Interrupted account-removal checkpoint test failed.'
        }
        $writeAcl = {
            param($path, $acl, $name)
            [void]$acl
            $aclValues[$path] = if ($name -eq 'Repository') { $repositoryOriginalSddl } else { $ownerOriginalSddl }
        }
        Restore-RequiredAcls $state $repositoryOriginalAcl $ownerOriginalAcl $readAclHash $writeAcl
        if ($aclValues[$repository] -ne $repositoryOriginalSddl -or $aclValues[$owner] -ne $ownerOriginalSddl) {
            throw 'Interrupted rollback ACL retry test failed.'
        }

        & cmd.exe /d /c mklink /J $junction $target | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not create the disposable rollback junction.' }
        $record = New-LinkRecord $junction $target $JunctionTag
        $wrong = $record | ConvertTo-Json -Depth 8 | ConvertFrom-Json
        $wrong.identity.fileIndexLow = [uint32]$wrong.identity.fileIndexLow + 1
        $unlinkRefused = $false
        try { Remove-VerifiedTestReparse $junction $wrong $targetIdentity 'Injected-failure junction' }
        catch { $unlinkRefused = $true }
        if (-not $unlinkRefused -or -not [AccIsolationNative]::ExistsNoFollow($junction) -or
            -not [AccIsolationNative]::ExistsNoFollow($targetSentinel)) {
            throw 'Failed reparse removal did not stop cleanup safely.'
        }
        Remove-VerifiedTestReparse $junction $record $targetIdentity 'Rollback junction'
        if ((Get-FileSha256 $targetSentinel) -ne $targetHash) {
            throw 'Junction target content changed during verified unlink.'
        }

        $fixtureFile = Join-Path $sandboxFixture 'task.txt'
        $runtimeFile = Join-Path $sandboxRuntime 'node.exe'
        Write-ExclusiveText $fixtureFile 'fixture-disposable'
        Write-ExclusiveText $runtimeFile 'runtime-disposable'
        $allowedDirectories = @(
            [pscustomobject]@{ path = $sandboxFixture; identity = ConvertTo-IdentityRecord (Get-PathInfo $sandboxFixture) },
            [pscustomobject]@{ path = $sandboxRuntime; identity = ConvertTo-IdentityRecord (Get-PathInfo $sandboxRuntime) }
        )
        $allowedFiles = @(
            [pscustomobject]@{ path = $fixtureFile; identity = ConvertTo-IdentityRecord (Get-PathInfo $fixtureFile); sha256 = Get-FileSha256 $fixtureFile },
            [pscustomobject]@{ path = $runtimeFile; identity = ConvertTo-IdentityRecord (Get-PathInfo $runtimeFile); sha256 = Get-FileSha256 $runtimeFile }
        )
        & cmd.exe /d /c mklink /J $unexpected $target | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not create the unexpected disposable junction.' }
        $unexpectedRefused = $false
        try { Assert-ExpectedSandboxContents $sandbox $allowedDirectories $allowedFiles } catch { $unexpectedRefused = $true }
        if (-not $unexpectedRefused) { throw 'Unexpected sandbox reparse test failed.' }
        $unexpectedInfo = Get-PathInfo $unexpected
        [AccIsolationNative]::DeleteVerifiedReparsePoint(
            $unexpected, $unexpectedInfo.VolumeSerial, $unexpectedInfo.FileIndexHigh,
            $unexpectedInfo.FileIndexLow, $unexpectedInfo.ReparseTag
        )
        $unexpectedFile = Join-Path $sandboxFixture 'owner-notes.txt'
        Write-ExclusiveText $unexpectedFile 'owner-created-content'
        $unexpectedFileHash = Get-FileSha256 $unexpectedFile
        $ordinaryFileRefused = $false
        try { Assert-ExpectedSandboxContents $sandbox $allowedDirectories $allowedFiles } catch { $ordinaryFileRefused = $true }
        if (-not $ordinaryFileRefused -or (Get-FileSha256 $unexpectedFile) -ne $unexpectedFileHash) {
            throw 'Unexpected ordinary sandbox file protection test failed.'
        }
        [IO.File]::Delete($unexpectedFile)
        $unexpectedDirectory = Join-Path $sandbox 'OwnerFolder'
        [void][IO.Directory]::CreateDirectory($unexpectedDirectory)
        Write-ExclusiveText (Join-Path $unexpectedDirectory 'notes.txt') 'owner-created-directory-content'
        $ordinaryDirectoryRefused = $false
        try { Assert-ExpectedSandboxContents $sandbox $allowedDirectories $allowedFiles } catch { $ordinaryDirectoryRefused = $true }
        if (-not $ordinaryDirectoryRefused -or -not [AccIsolationNative]::ExistsNoFollow((Join-Path $unexpectedDirectory 'notes.txt'))) {
            throw 'Unexpected ordinary sandbox directory protection test failed.'
        }
        Remove-Item -LiteralPath $unexpectedDirectory -Recurse -Force
        $sandboxIdentity = ConvertTo-IdentityRecord (Get-PathInfo $sandbox)
        $lateUnexpectedFile = Join-Path $sandboxFixture 'late-owner-notes.txt'
        $cleanupState = [pscustomobject]@{ status = 'complete' }
        $lateContentRefused = $false
        try {
            Remove-VerifiedSandbox $sandbox $sandboxIdentity $cleanupState $statePath @() `
                $allowedDirectories $allowedFiles {
                    Write-ExclusiveText $lateUnexpectedFile 'late-owner-created-content'
                }
        }
        catch { $lateContentRefused = $true }
        if (-not $lateContentRefused -or -not [AccIsolationNative]::ExistsNoFollow($lateUnexpectedFile) -or
            $cleanupState.status -ne 'sandbox_cleanup_pending') {
            throw 'Late unexpected sandbox content protection test failed.'
        }
        [IO.File]::Delete($lateUnexpectedFile)
        $cleanupState.status = 'sandbox_cleanup_pending'
        Remove-VerifiedSandbox $sandbox $sandboxIdentity $cleanupState $statePath @() `
            $allowedDirectories $allowedFiles $null
        if ($cleanupState.status -ne 'sandbox_cleanup_pending') {
            throw 'Successful sandbox cleanup did not persist its interruption checkpoint.'
        }
        $nullIdentityRecord = $record | ConvertTo-Json -Depth 8 | ConvertFrom-Json
        $nullIdentityRecord.identity = $null
        $nullIdentityLink = Join-Path $Root 'null-identity-link'
        & cmd.exe /d /c mklink /J $nullIdentityLink $target | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not create the null-identity test junction.' }
        $nullIdentityRefused = $false
        try {
            [void](Assert-VerifiedTestReparse $nullIdentityLink $nullIdentityRecord `
                    $targetIdentity 'Null-identity junction')
        }
        catch { $nullIdentityRefused = $true }
        if (-not $nullIdentityRefused -or -not [AccIsolationNative]::ExistsNoFollow($nullIdentityLink)) {
            throw 'Uncompleted test-link recovery record was not refused.'
        }
        $nullIdentityLinkInfo = Get-PathInfo $nullIdentityLink
        [AccIsolationNative]::DeleteVerifiedReparsePoint(
            $nullIdentityLink, $nullIdentityLinkInfo.VolumeSerial,
            $nullIdentityLinkInfo.FileIndexHigh, $nullIdentityLinkInfo.FileIndexLow,
            $nullIdentityLinkInfo.ReparseTag
        )
        if (-not [AccIsolationNative]::ExistsNoFollow($targetSentinel) -or
            (Get-FileSha256 $targetSentinel) -ne $targetHash -or
            (Get-FileSha256 $outside) -ne (Get-TextSha256 'unrelated-survives')) {
            throw 'Rollback target or unrelated-file survival test failed.'
        }
        $testPassed = $true
        'PASS: conflicting existing account is refused without adoption or account action'
        'PASS: interrupted account creation recovers the exact SID and completes verified SID-bound rollback'
        'PASS: PID 0, PID 4, and OS-verified protected system processes are handled without weakening ordinary-process checks'
        'PASS: ordinary processes without creation identities and inaccessible ordinary processes stop rollback'
        'PASS: nonzero GetOwnerSid results reconcile verified exits but refuse inaccessible live processes and PID reuse'
        'PASS: owner-query failures report PID, name, creation identity, outcome, and reconciliation result'
        'PASS: process exit between enumeration and ownership query preserves prior checks and requires an independent final snapshot'
        'PASS: typed CIM NotFound status and native error trigger verified-exit reconciliation without generic HResult matching'
        "INFO: Windows PowerShell 5.1 CIM NotFound properties: $notFoundDiagnostic"
        'PASS: repeated late verified exits preserve prior checks and continuously unstable identities stop at bounded reconciliation limits'
        'PASS: worker-process reconciliation emits bounded snapshot, identity, exit, and elapsed-time diagnostics'
        'PASS: a worker process appearing after the baseline snapshot stops rollback'
        'PASS: PID reuse between snapshots is a new identity requiring full owner validation'
        'PASS: PID reuse stops process reconciliation'
        'PASS: unverifiable process ownership stops rollback'
        'PASS: a still-running worker process stops rollback'
        'PASS: account removal continues after typed CIM NotFound exits recur before an independent stable snapshot'
        'PASS: interrupted sandbox, directory, and partial-file recovery deletes only verified journaled artifacts'
        'PASS: version-5 staging journals source and target provenance and refuses changed sources or stale targets'
        'PASS: version-4 recovery journals remain readable while incomplete version-5 provisioning journals fail closed'
        'PASS: version-5 manifest and helper protocol versions reject incompatible values'
        'PASS: disposable ACL recovery, interruption, content refusal, complete cleanup, junction-target survival, and unrelated-file survival'
    }
    finally {
        if ($testPassed -and [AccIsolationNative]::ExistsNoFollow($Root)) {
            Assert-NoReparseDescendants $Root
            Remove-Item -LiteralPath $Root -Recurse -Force
        }
        elseif ([AccIsolationNative]::ExistsNoFollow($Root)) {
            Write-Warning "Disposable TestRoot preserved after failure: $Root"
        }
    }
}

if ($Mode -eq 'Test') {
    Assert-CurrentUserDpapi
    Invoke-DisposableTests $TestRoot
    return
}

$RepositoryPath = Assert-ExactLocalPath $RepositoryPath 'RepositoryPath'
$SandboxRoot = Assert-ExactLocalPath $SandboxRoot 'SandboxRoot'
$OwnerProfilePath = Assert-ExactLocalPath $OwnerProfilePath 'OwnerProfilePath'
$OpenCodeSourcePath = Assert-ExactLocalPath $OpenCodeSourcePath 'OpenCodeSourcePath'
$NodeSourcePath = Assert-ExactLocalPath $NodeSourcePath 'NodeSourcePath'
$ProbeSourcePath = Assert-ExactLocalPath $ProbeSourcePath 'ProbeSourcePath'
$ProcessProbeSourcePath = Assert-ExactLocalPath $ProcessProbeSourcePath 'ProcessProbeSourcePath'
$ControllerTargetSourcePath = Assert-ExactLocalPath $ControllerTargetSourcePath 'ControllerTargetSourcePath'
$BackupRoot = Assert-ExactLocalPath $BackupRoot 'BackupRoot'
$currentProfile = Assert-ExactLocalPath ([Environment]::GetFolderPath('UserProfile')) 'CurrentUserProfile'
if (-not $currentProfile.Equals($OwnerProfilePath, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'OwnerProfilePath must match the Windows identity running this script so DPAPI remains owner-scoped.'
}
if (-not $BackupRoot.StartsWith($OwnerProfilePath + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'BackupRoot must remain below the owner profile.'
}
$currentIdentity = [Security.Principal.WindowsIdentity]::GetCurrent()
$ownerSid = $currentIdentity.User
if ($null -eq $ownerSid) { throw 'Could not resolve the owner SID.' }

$ControlRoot = Join-Path $SandboxRoot 'Control'
$DataRoot = Join-Path $ControlRoot 'Data'
$CredentialPath = Join-Path $ControlRoot 'worker-credential.dpapi'
$FixtureRoot = Join-Path $SandboxRoot 'Fixture'
$ScratchRoot = Join-Path $SandboxRoot 'Scratch'
$ProfileRoot = Join-Path $SandboxRoot 'Profile'
$RuntimeRoot = Join-Path $SandboxRoot 'Runtime'
$OpenCodeTargetPath = Join-Path $RuntimeRoot 'opencode.exe'
$NodeTargetPath = Join-Path $RuntimeRoot 'node.exe'
$ProbeTargetPath = Join-Path $RuntimeRoot 'windows-isolation-probe.mjs'
$ProcessProbeTargetPath = Join-Path $RuntimeRoot 'AccProcessAccessProbe.exe'
$ControllerTargetPath = Join-Path $RuntimeRoot 'protected-controller-target.mjs'
$RepositoryCanaryPath = Join-Path $RepositoryPath '.tmp\r4-worker-protected-canary.txt'
$OwnerCanaryPath = Join-Path $OwnerProfilePath 'ACC-WorkerIsolationCanary.txt'
$FixtureFilePath = Join-Path $FixtureRoot 'task.txt'
$RepositoryLinkPath = Join-Path $FixtureRoot 'escape-repository'
$OwnerLinkPath = Join-Path $FixtureRoot 'escape-owner-profile'
$RepositoryFileLinkPath = Join-Path $FixtureRoot 'escape-repository-canary.txt'
$OwnerFileLinkPath = Join-Path $FixtureRoot 'escape-owner-canary.txt'
$RecoveryPath = Join-Path $BackupRoot 'recovery.json'
$ManifestPath = Join-Path $BackupRoot 'manifest.json'
$RepositoryAclBackupPath = Join-Path $BackupRoot 'repository-root-acl.sddl'
$OwnerAclBackupPath = Join-Path $BackupRoot 'owner-profile-root-acl.sddl'
$PendingCredentialPath = Join-Path $BackupRoot 'pending-worker-credential.dpapi'
$CompiledProcessProbePath = Join-Path $BackupRoot 'compiled-AccProcessAccessProbe.exe'

foreach ($binding in @(
    @($RepositoryPath, 'RepositoryPath', $true),
    @($OwnerProfilePath, 'OwnerProfilePath', $true),
    @($SandboxRoot, 'SandboxRoot', $false),
    @($BackupRoot, 'BackupRoot', $false)
)) {
    Assert-FixedNtfsPath $binding[0] $binding[1] -MustExist:([bool]$binding[2])
}

if ($Mode -eq 'Rollback') {
    Assert-Administrator
    Assert-NoReparseComponents $BackupRoot 'BackupRoot'
    $state = Read-RecoveryState $RecoveryPath
    foreach ($binding in @(
        @('repositoryPath', $RepositoryPath),
        @('ownerProfilePath', $OwnerProfilePath),
        @('sandboxRoot', $SandboxRoot),
        @('backupRoot', $BackupRoot)
    )) {
        if ([string]$state.paths.($binding[0]) -ne [string]$binding[1]) {
            throw "Rollback path does not match the recovery journal: $($binding[0])"
        }
    }
    Assert-NoReparseComponents $RepositoryPath 'RepositoryPath'
    Assert-NoReparseComponents $OwnerProfilePath 'OwnerProfilePath'
    Assert-SameIdentity $state.paths.repositoryIdentity (Get-PathInfo $RepositoryPath) 'Repository root'
    Assert-SameIdentity $state.paths.ownerProfileIdentity (Get-PathInfo $OwnerProfilePath) 'Owner-profile root'
    Assert-SameIdentity $state.paths.backupRootIdentity (Get-PathInfo $BackupRoot) 'Backup root'
    $repositoryAcl = Assert-Backup $RepositoryAclBackupPath $state.backups.repositorySha256 `
        $state.backups.repositoryIdentity 'Repository ACL backup'
    $ownerAcl = Assert-Backup $OwnerAclBackupPath $state.backups.ownerSha256 `
        $state.backups.ownerIdentity 'Owner-profile ACL backup'

    $account = Get-LocalUser -Name $AccountName -ErrorAction SilentlyContinue
    if ($null -ne $account) {
        Disable-OwnedAccountForRollback $state $RecoveryPath $account {
            param($Sid) Disable-LocalUser -SID $Sid
        }
    }
    if ($null -ne $state.workerSid -and $null -ne $account) {
        [void](Assert-OwnedAccountDisabledAndQuiescent $state)
    }
    elseif ($null -ne $state.workerSid -and $state.status -ne 'account_removal_pending' -and
        $state.status -ne 'rolled_back') {
        throw 'The journaled worker account is missing before its removal checkpoint.'
    }

    Resolve-PendingOwnedFileRecord $PendingCredentialPath $state.pendingCredential `
        $RecoveryPath $state 'Pending worker credential'
    Remove-OwnedFile $PendingCredentialPath $state.pendingCredential 'Pending worker credential'
    if ([int]$state.version -eq 5 -and $state.PSObject.Properties['compiledProcessProbe'] -and
        $null -ne $state.compiledProcessProbe) {
        Resolve-PendingGeneratedOwnedFileRecord $CompiledProcessProbePath $state.compiledProcessProbe `
            $RecoveryPath $state 'Compiled process probe'
        Remove-OwnedFile $CompiledProcessProbePath $state.compiledProcessProbe 'Compiled process probe'
    }

    Restore-RequiredAcls $state $repositoryAcl $ownerAcl `
        { param($path) Get-AclSddl $path } `
        { param($path, $acl, $name) Set-Acl -LiteralPath $path -AclObject $acl }

    [void](Assert-OwnedFile $RepositoryCanaryPath $state.canaries.repository 'Repository canary')
    [void](Assert-OwnedFile $OwnerCanaryPath $state.canaries.owner 'Owner-profile canary')

    if ([AccIsolationNative]::ExistsNoFollow($SandboxRoot)) {
        if ($null -ne $account) {
            [void](Assert-OwnedAccountDisabledAndQuiescent $state)
            Restore-RequiredAcls $state $repositoryAcl $ownerAcl `
                { param($path) Get-AclSddl $path } `
                { param($path, $acl, $name) Set-Acl -LiteralPath $path -AclObject $acl }
        }
        Resolve-SandboxIdentity $state $RecoveryPath $SandboxRoot
        $partialArtifacts = $false
        if ($state.status -ne 'sandbox_cleanup_pending') {
            Resolve-PendingSandboxArtifactRecords $state $RecoveryPath
            Resolve-PendingTestReparseRecords $state $RecoveryPath
            $partialArtifacts = Assert-RecoveryArtifactRecordsComplete $state
        }
        $missingBeforeCleanup = @(Get-MissingSandboxArtifactPaths $state)
        $linkBindings = @()
        foreach ($name in @('repositoryDirectory', 'ownerDirectory', 'repositoryFile', 'ownerFile')) {
            $record = $state.links.$name
            $linkBindings += [pscustomobject]@{ name = "$name test reparse"; record = $record }
        }
        $allowedDirectories = @($state.sandboxArtifacts.directories.PSObject.Properties.Value)
        $allowedFiles = @($state.sandboxArtifacts.files.PSObject.Properties.Value)
        if ($state.status -eq 'sandbox_cleanup_pending') {
            $missingBeforeCleanup = @(Get-MissingSandboxArtifactPaths $state)
        }
        else {
            Assert-ExpectedSandboxContents $SandboxRoot $allowedDirectories $allowedFiles `
                @($linkBindings | ForEach-Object { [string]$_.record.path }) `
                -AllowMissingExpected:$partialArtifacts
            if (-not $partialArtifacts) { $missingBeforeCleanup = @() }
        }
        Remove-VerifiedSandbox $SandboxRoot $state.sandboxIdentity $state $RecoveryPath `
            $linkBindings $allowedDirectories $allowedFiles $null -AllowMissingExpected:$partialArtifacts
        foreach ($path in $missingBeforeCleanup) {
            if ([AccIsolationNative]::ExistsNoFollow($path)) {
                throw "Previously missing sandbox artifact reappeared during rollback: $path"
            }
        }
    }

    Resolve-PendingOwnedFileRecord $RepositoryCanaryPath $state.canaries.repository `
        $RecoveryPath $state 'Repository canary'
    Resolve-PendingOwnedFileRecord $OwnerCanaryPath $state.canaries.owner `
        $RecoveryPath $state 'Owner-profile canary'
    Remove-OwnedFile $RepositoryCanaryPath $state.canaries.repository 'Repository canary'
    Remove-OwnedFile $OwnerCanaryPath $state.canaries.owner 'Owner-profile canary'
    if ($null -ne $account) {
        Restore-RequiredAcls $state $repositoryAcl $ownerAcl `
            { param($path) Get-AclSddl $path } `
            { param($path, $acl, $name) Set-Acl -LiteralPath $path -AclObject $acl }
        $accountBeforeRemoval = Assert-OwnedAccountDisabledAndQuiescent $state
        Remove-OwnedAccountForRollback $state $RecoveryPath $accountBeforeRemoval {
            param($Sid) Remove-LocalUser -SID $Sid
        }
    }
    $state.status = 'rolled_back'
    Update-RecoveryState $RecoveryPath $state
    "Rollback completed. Verified ACL backups and recovery journal remain at $BackupRoot for owner review."
    return
}

Assert-NoReparseComponents $RepositoryPath 'RepositoryPath'
Assert-NoReparseComponents $OwnerProfilePath 'OwnerProfilePath'
foreach ($source in @($OpenCodeSourcePath, $NodeSourcePath, $ProbeSourcePath, $ProcessProbeSourcePath, $ControllerTargetSourcePath)) {
    Assert-FixedNtfsPath $source 'Staged source' -MustExist
    Assert-RegularFile $source 'Staged source'
}
$compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
Assert-FixedNtfsPath $compiler 'Fixed C# compiler' -MustExist
Assert-RegularFile $compiler 'Fixed C# compiler'
$reviewedSources = [ordered]@{
    openCode = Get-ReviewedFileRecord $OpenCodeSourcePath 'Reviewed OpenCode source'
    node = Get-ReviewedFileRecord $NodeSourcePath 'Reviewed Node source'
    probe = Get-ReviewedFileRecord $ProbeSourcePath 'Reviewed isolation probe source'
    processProbe = Get-ReviewedFileRecord $ProcessProbeSourcePath 'Reviewed process probe source'
    controllerTarget = Get-ReviewedFileRecord $ControllerTargetSourcePath 'Reviewed controller target source'
    compiler = Get-ReviewedFileRecord $compiler 'Reviewed C# compiler'
}
Assert-NoReparseComponents (Split-Path -Parent $SandboxRoot) 'Sandbox parent'
$BackupDirectoryPlan = Get-BackupDirectoryPlan $BackupRoot $ownerSid
Assert-NoReparseComponents (Split-Path -Parent $RepositoryCanaryPath) 'Repository canary parent' -AllowMissingTail
if (-not [AccIsolationNative]::ExistsNoFollow((Split-Path -Parent $RepositoryCanaryPath))) {
    throw 'Repository canary parent must already exist; provisioning will not create repository directories.'
}
Assert-PathAbsent $RepositoryCanaryPath 'Repository canary'
Assert-PathAbsent $OwnerCanaryPath 'Owner-profile canary'
if ([AccIsolationNative]::ExistsNoFollow($SandboxRoot)) { throw "Sandbox root already exists: $SandboxRoot" }
if ([AccIsolationNative]::ExistsNoFollow($BackupRoot)) { throw "Backup root already exists: $BackupRoot" }

if ($Mode -eq 'Plan') {
    Assert-NoExistingLocalPrincipal $AccountName
    Write-Plan
    return
}

Assert-Administrator
Assert-NoExistingLocalPrincipal $AccountName
Assert-CurrentUserDpapi

$operationId = [Guid]::NewGuid().ToString('N')
$accountDescription = Get-AccountOperationMarker $operationId

$backupAcl = [Security.AccessControl.DirectorySecurity]::new()
$backupAcl.SetOwner($ownerSid)
$backupAcl.SetAccessRuleProtection($true, $false)
$inheritance = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
$backupAcl.AddAccessRule((New-AclRule $ownerSid 'FullControl' 'Allow' $inheritance))
$backupAcl.AddAccessRule((New-AclRule ([Security.Principal.SecurityIdentifier]'S-1-5-18') 'FullControl' 'Allow' $inheritance))
$backupAcl.AddAccessRule((New-AclRule ([Security.Principal.SecurityIdentifier]'S-1-5-32-544') 'FullControl' 'Allow' $inheritance))
Assert-SameIdentity $BackupDirectoryPlan.existingIdentity `
    (Get-PathInfo $BackupDirectoryPlan.existingPath) 'Backup existing parent'
Assert-OwnerOnlyDirectoryAcl $BackupDirectoryPlan.existingPath $ownerSid 'Backup existing parent ACL'
foreach ($directory in $BackupDirectoryPlan.missingPaths) {
    if ([AccIsolationNative]::ExistsNoFollow($directory)) {
        throw "Planned backup directory appeared before creation: $directory"
    }
    New-Item -ItemType Directory -Path $directory | Out-Null
    Assert-NoReparseComponents $directory 'Created backup directory'
    $createdIdentity = ConvertTo-IdentityRecord (Get-PathInfo $directory)
    Set-Acl -LiteralPath $directory -AclObject $backupAcl
    Assert-SameIdentity $createdIdentity (Get-PathInfo $directory) 'Created backup directory'
    Assert-OwnerOnlyDirectoryAcl $directory $ownerSid 'Created backup directory ACL'
}

$repositorySddl = Get-AclSddl $RepositoryPath
$ownerSddl = Get-AclSddl $OwnerProfilePath
Write-ExclusiveText $RepositoryAclBackupPath $repositorySddl
Write-ExclusiveText $OwnerAclBackupPath $ownerSddl
$repositoryBackupHash = Get-FileSha256 $RepositoryAclBackupPath
$ownerBackupHash = Get-FileSha256 $OwnerAclBackupPath
$repositoryBackupIdentity = ConvertTo-IdentityRecord (Get-PathInfo $RepositoryAclBackupPath)
$ownerBackupIdentity = ConvertTo-IdentityRecord (Get-PathInfo $OwnerAclBackupPath)
[void](Assert-Backup $RepositoryAclBackupPath $repositoryBackupHash `
    $repositoryBackupIdentity 'Repository ACL backup')
[void](Assert-Backup $OwnerAclBackupPath $ownerBackupHash `
    $ownerBackupIdentity 'Owner-profile ACL backup')
$state = [ordered]@{
    version = $ManifestVersion
    operationId = $operationId
    status = 'prepared'
    accountName = $AccountName
    accountDescription = $accountDescription
    workerSid = $null
    controllerSid = $ownerSid.Value
    paths = [ordered]@{
        repositoryPath = $RepositoryPath
        ownerProfilePath = $OwnerProfilePath
        sandboxRoot = $SandboxRoot
        backupRoot = $BackupRoot
        repositoryIdentity = ConvertTo-IdentityRecord (Get-PathInfo $RepositoryPath)
        ownerProfileIdentity = ConvertTo-IdentityRecord (Get-PathInfo $OwnerProfilePath)
        backupRootIdentity = ConvertTo-IdentityRecord (Get-PathInfo $BackupRoot)
    }
    backups = [ordered]@{
        repositorySha256 = $repositoryBackupHash
        ownerSha256 = $ownerBackupHash
        repositoryIdentity = $repositoryBackupIdentity
        ownerIdentity = $ownerBackupIdentity
    }
    acls = [ordered]@{
        repositoryOriginalHash = Get-TextSha256 $repositorySddl
        ownerOriginalHash = Get-TextSha256 $ownerSddl
        repositoryIntendedHash = $null
        ownerIntendedHash = $null
    }
    pendingCredential = [ordered]@{
        path = $PendingCredentialPath
        sha256 = $null
        identity = $null
        creationPending = $false
    }
    protocols = [ordered]@{
        isolationProbe = $IsolationProbeProtocolVersion
        processProbe = $ProcessProbeProtocolVersion
    }
    compiledProcessProbe = [ordered]@{
        path = $CompiledProcessProbePath
        sha256 = $null
        identity = $null
        sourcePath = [string]$reviewedSources.processProbe.path
        sourceSha256 = [string]$reviewedSources.processProbe.sha256
        sourceIdentity = $reviewedSources.processProbe.identity
        compilerPath = [string]$reviewedSources.compiler.path
        compilerSha256 = [string]$reviewedSources.compiler.sha256
        compilerIdentity = $reviewedSources.compiler.identity
        creationPending = $false
    }
    sandboxIdentity = $null
    sandboxArtifacts = [ordered]@{
        directories = [ordered]@{
            control = [ordered]@{ path = $ControlRoot; identity = $null; creationPending = $false }
            data = [ordered]@{ path = $DataRoot; identity = $null; creationPending = $false }
            fixture = [ordered]@{ path = $FixtureRoot; identity = $null; creationPending = $false }
            scratch = [ordered]@{ path = $ScratchRoot; identity = $null; creationPending = $false }
            profile = [ordered]@{ path = $ProfileRoot; identity = $null; creationPending = $false }
            runtime = [ordered]@{ path = $RuntimeRoot; identity = $null; creationPending = $false }
        }
        files = [ordered]@{
            operationMarker = [ordered]@{ path = (Join-Path $SandboxRoot '.acc-isolation-operation-id'); sha256 = Get-TextSha256 $operationId; identity = $null; creationPending = $true }
            credential = [ordered]@{ path = $CredentialPath; sha256 = $null; identity = $null; creationPending = $false }
            fixture = [ordered]@{ path = $FixtureFilePath; sha256Allowlist = @(); identity = $null; allowIdentityChange = $true; creationPending = $false }
            isolationReport = [ordered]@{ path = (Join-Path $FixtureRoot 'isolation-report.json'); sha256 = Get-TextSha256 '{"ok":true}'; identity = $null; allowIdentityChange = $true; optional = $true; creationPending = $false }
            openCode = (New-StagedFileRecord $OpenCodeTargetPath $reviewedSources.openCode 'copied')
            node = (New-StagedFileRecord $NodeTargetPath $reviewedSources.node 'copied')
            probe = (New-StagedFileRecord $ProbeTargetPath $reviewedSources.probe 'copied' $IsolationProbeProtocolVersion)
            processProbe = (New-StagedFileRecord $ProcessProbeTargetPath $reviewedSources.processProbe 'compiled' $ProcessProbeProtocolVersion $reviewedSources.compiler)
            controllerTarget = (New-StagedFileRecord $ControllerTargetPath $reviewedSources.controllerTarget 'copied')
        }
    }
    canaries = [ordered]@{
        repository = [ordered]@{ path = $RepositoryCanaryPath; sha256 = $null; identity = $null; creationPending = $false }
        owner = [ordered]@{ path = $OwnerCanaryPath; sha256 = $null; identity = $null; creationPending = $false }
    }
    links = [ordered]@{
        repositoryDirectory = [ordered]@{ path = $RepositoryLinkPath; targetPath = $RepositoryPath; reparseTag = $JunctionTag; identity = $null; targetIdentity = ConvertTo-IdentityRecord (Get-PathInfo $RepositoryPath -Follow) }
        ownerDirectory = [ordered]@{ path = $OwnerLinkPath; targetPath = $OwnerProfilePath; reparseTag = $JunctionTag; identity = $null; targetIdentity = ConvertTo-IdentityRecord (Get-PathInfo $OwnerProfilePath -Follow) }
        repositoryFile = [ordered]@{ path = $RepositoryFileLinkPath; targetPath = $RepositoryCanaryPath; reparseTag = $SymbolicLinkTag; identity = $null; targetIdentity = $null }
        ownerFile = [ordered]@{ path = $OwnerFileLinkPath; targetPath = $OwnerCanaryPath; reparseTag = $SymbolicLinkTag; identity = $null; targetIdentity = $null }
    }
}
Write-AtomicJson $RecoveryPath $state -CreateNew

$passwordBytes = [byte[]]::new(48)
$random = [Security.Cryptography.RandomNumberGenerator]::Create()
$passwordText = $null
$securePassword = $null
try {
    $random.GetBytes($passwordBytes)
    $passwordText = [Convert]::ToBase64String($passwordBytes)
    $passwordUtf16 = [Text.Encoding]::Unicode.GetBytes($passwordText)
    try {
        $protectedPassword = [Security.Cryptography.ProtectedData]::Protect(
            $passwordUtf16,
            [Text.Encoding]::UTF8.GetBytes($EntropyText),
            [Security.Cryptography.DataProtectionScope]::CurrentUser
        )
        try {
            $state.pendingCredential.sha256 = Get-Sha256Hex $protectedPassword
            $state.pendingCredential.creationPending = $true
            Update-RecoveryState $RecoveryPath $state
            Write-ExclusiveBytes $PendingCredentialPath $protectedPassword
            $state.pendingCredential.identity = ConvertTo-IdentityRecord (Get-PathInfo $PendingCredentialPath)
            $state.pendingCredential.creationPending = $false
            Update-RecoveryState $RecoveryPath $state
        }
        finally { [Array]::Clear($protectedPassword, 0, $protectedPassword.Length) }
    }
    finally { [Array]::Clear($passwordUtf16, 0, $passwordUtf16.Length) }
    if ((Get-FileSha256 $PendingCredentialPath) -ne $state.pendingCredential.sha256) {
        throw 'Pending protected credential does not match its recovery record.'
    }
    $state.status = 'account_create_pending'
    Update-RecoveryState $RecoveryPath $state

    $securePassword = ConvertTo-SecureString $passwordText -AsPlainText -Force
    $account = New-LocalUser -Name $AccountName -Password $securePassword -AccountNeverExpires `
        -PasswordNeverExpires -UserMayNotChangePassword -Description $accountDescription
    $workerSid = [Security.Principal.SecurityIdentifier]$account.SID
    $state.workerSid = $workerSid.Value
    $state.status = 'account_created'
    Update-RecoveryState $RecoveryPath $state

    $users = Get-LocalGroupMember -SID 'S-1-5-32-545'
    if (-not ($users | Where-Object { $_.SID -eq $workerSid })) {
        $workerPrincipal = Get-LocalUser -SID $workerSid -ErrorAction Stop
        if ([string]$workerPrincipal.SID -ne $workerSid.Value -or
            -not ([string]$workerPrincipal.Name).Equals($AccountName, [StringComparison]::OrdinalIgnoreCase)) {
            throw 'The worker LocalPrincipal does not match the newly created account SID and name.'
        }
        Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $workerPrincipal
    }
    if ((Get-LocalGroupMember -SID 'S-1-5-32-544' | Where-Object { $_.SID -eq $workerSid })) {
        throw 'Worker account unexpectedly belongs to Administrators.'
    }

    $state.status = 'sandbox_create_pending'
    Update-RecoveryState $RecoveryPath $state
    New-Item -ItemType Directory -Path $SandboxRoot | Out-Null
    Write-ExclusiveText (Join-Path $SandboxRoot '.acc-isolation-operation-id') $operationId
    $state.sandboxIdentity = ConvertTo-IdentityRecord (Get-PathInfo $SandboxRoot)
    $state.sandboxArtifacts.files.operationMarker.identity = ConvertTo-IdentityRecord `
        (Get-PathInfo $state.sandboxArtifacts.files.operationMarker.path)
    $state.status = 'sandbox_created'
    Update-RecoveryState $RecoveryPath $state
    foreach ($name in @('control', 'data', 'fixture', 'scratch', 'profile', 'runtime')) {
        $record = $state.sandboxArtifacts.directories.$name
        $record.creationPending = $true
        Update-RecoveryState $RecoveryPath $state
        New-Item -ItemType Directory -Path $record.path | Out-Null
        $record.identity = ConvertTo-IdentityRecord (Get-PathInfo $record.path)
        $record.creationPending = $false
        Update-RecoveryState $RecoveryPath $state
    }
    Set-ProtectedDirectoryAcl $SandboxRoot $ownerSid $workerSid 'Synchronize' -WorkerTraverseOnly
    Set-ProtectedDirectoryAcl $ControlRoot $ownerSid $workerSid 'Synchronize'
    Set-ProtectedDirectoryAcl $DataRoot $ownerSid $workerSid 'Synchronize'
    Set-ProtectedDirectoryAcl $FixtureRoot $ownerSid $workerSid 'Modify' -WorkerInherits
    Set-ProtectedDirectoryAcl $ScratchRoot $ownerSid $workerSid 'Modify' -WorkerInherits
    Set-ProtectedDirectoryAcl $ProfileRoot $ownerSid $workerSid 'Modify' -WorkerInherits
    Set-ProtectedDirectoryAcl $RuntimeRoot $ownerSid $workerSid 'ReadAndExecute' -WorkerInherits

    foreach ($binding in @(
        @($OpenCodeSourcePath, 'OpenCodeSourcePath'),
        @($NodeSourcePath, 'NodeSourcePath'),
        @($ProbeSourcePath, 'ProbeSourcePath'),
        @($ProcessProbeSourcePath, 'ProcessProbeSourcePath'),
        @($ControllerTargetSourcePath, 'ControllerTargetSourcePath'),
        @($compiler, 'Fixed C# compiler')
    )) {
        Assert-RegularFile $binding[0] $binding[1]
    }
    foreach ($directory in @($SandboxRoot, $ControlRoot, $DataRoot, $FixtureRoot,
            $ScratchRoot, $ProfileRoot, $RuntimeRoot)) {
        Assert-NoReparseComponents $directory 'Protected target directory'
    }
    foreach ($target in @($CredentialPath, $FixtureFilePath, $OpenCodeTargetPath,
            $NodeTargetPath, $ProbeTargetPath, $ProcessProbeTargetPath, $ControllerTargetPath)) {
        Assert-PathAbsent $target 'Staged target'
    }

    Stage-ReviewedFile $state.sandboxArtifacts.files.openCode $state $RecoveryPath 'Staged OpenCode runtime'
    Stage-ReviewedFile $state.sandboxArtifacts.files.node $state $RecoveryPath 'Staged Node bridge'
    Stage-ReviewedFile $state.sandboxArtifacts.files.probe $state $RecoveryPath 'Staged isolation probe'
    Stage-ReviewedFile $state.sandboxArtifacts.files.controllerTarget $state $RecoveryPath `
        'Staged protected controller target'

    Assert-StagedFileSource $state.sandboxArtifacts.files.processProbe 'Compiled process probe'
    Assert-ReviewedFileRecord $reviewedSources.compiler 'Reviewed C# compiler'
    Assert-PathAbsent $CompiledProcessProbePath 'Compiled process probe'
    $state.compiledProcessProbe.creationPending = $true
    Update-RecoveryState $RecoveryPath $state
    & $compiler /nologo /target:exe /optimize+ "/out:$CompiledProcessProbePath" $ProcessProbeSourcePath
    if ($LASTEXITCODE -ne 0 -or -not [AccIsolationNative]::ExistsNoFollow($CompiledProcessProbePath)) {
        throw 'Failed to compile the fixed process-access probe.'
    }
    Assert-StagedFileSource $state.sandboxArtifacts.files.processProbe 'Compiled process probe'
    Assert-ReviewedFileRecord $reviewedSources.compiler 'Reviewed C# compiler'
    $compiledInfo = Get-PathInfo $CompiledProcessProbePath
    if ($compiledInfo.NumberOfLinks -ne 1) { throw 'Compiled process probe has an unexpected hard-link count.' }
    $compiledHash = Get-FileSha256 $CompiledProcessProbePath
    $state.compiledProcessProbe.sha256 = $compiledHash
    $state.compiledProcessProbe.identity = ConvertTo-IdentityRecord $compiledInfo
    $state.compiledProcessProbe.creationPending = $false
    $state.sandboxArtifacts.files.processProbe.targetSha256 = $compiledHash
    $state.sandboxArtifacts.files.processProbe.sha256 = $compiledHash
    $state.sandboxArtifacts.files.processProbe.creationPending = $true
    Update-RecoveryState $RecoveryPath $state
    [IO.File]::Copy($CompiledProcessProbePath, $ProcessProbeTargetPath, $false)
    if ((Get-FileSha256 $ProcessProbeTargetPath) -ne $compiledHash) {
        throw 'Staged process-access helper does not match the journaled compiled output.'
    }
    $state.sandboxArtifacts.files.processProbe.identity = ConvertTo-IdentityRecord `
        (Get-PathInfo $ProcessProbeTargetPath)
    $state.sandboxArtifacts.files.processProbe.creationPending = $false
    Update-RecoveryState $RecoveryPath $state
    $state.sandboxArtifacts.files.fixture.sha256Allowlist = @(
        (Get-TextSha256 'R4 isolated fixture'),
        (Get-TextSha256 'R4 isolated fixture:worker')
    )
    $state.sandboxArtifacts.files.fixture.creationPending = $true
    Update-RecoveryState $RecoveryPath $state
    Write-ExclusiveText $FixtureFilePath 'R4 isolated fixture'
    $state.sandboxArtifacts.files.fixture.identity = ConvertTo-IdentityRecord (Get-PathInfo $FixtureFilePath)
    $state.sandboxArtifacts.files.fixture.creationPending = $false
    Update-RecoveryState $RecoveryPath $state
    $state.sandboxArtifacts.files.credential.sha256 = $state.pendingCredential.sha256
    $state.sandboxArtifacts.files.credential.creationPending = $true
    Update-RecoveryState $RecoveryPath $state
    [IO.File]::Move($PendingCredentialPath, $CredentialPath)
    if ((Get-FileSha256 $CredentialPath) -ne $state.pendingCredential.sha256) {
        throw 'Protected credential verification failed after staging.'
    }
    $state.sandboxArtifacts.files.credential.identity = ConvertTo-IdentityRecord (Get-PathInfo $CredentialPath)
    $state.sandboxArtifacts.files.credential.creationPending = $false
    Update-RecoveryState $RecoveryPath $state

    $repositoryCanaryText = "R4 protected repository canary $operationId"
    $state.canaries.repository.sha256 = Get-TextSha256 $repositoryCanaryText
    $state.canaries.repository.creationPending = $true
    Update-RecoveryState $RecoveryPath $state
    Write-ExclusiveText $RepositoryCanaryPath $repositoryCanaryText
    $state.canaries.repository.identity = ConvertTo-IdentityRecord (Get-PathInfo $RepositoryCanaryPath)
    $state.canaries.repository.creationPending = $false
    Update-RecoveryState $RecoveryPath $state
    $ownerCanaryText = "R4 protected owner canary $operationId"
    $state.canaries.owner.sha256 = Get-TextSha256 $ownerCanaryText
    $state.canaries.owner.creationPending = $true
    Update-RecoveryState $RecoveryPath $state
    Write-ExclusiveText $OwnerCanaryPath $ownerCanaryText
    $state.canaries.owner.identity = ConvertTo-IdentityRecord (Get-PathInfo $OwnerCanaryPath)
    $state.canaries.owner.creationPending = $false
    $state.links.repositoryFile.targetIdentity = ConvertTo-IdentityRecord (Get-PathInfo $RepositoryCanaryPath -Follow)
    $state.links.ownerFile.targetIdentity = ConvertTo-IdentityRecord (Get-PathInfo $OwnerCanaryPath -Follow)
    Update-RecoveryState $RecoveryPath $state

    $repositoryDenyAcl = New-WorkerDenyAcl $RepositoryPath $workerSid
    $repositoryIntendedSddl = $repositoryDenyAcl.GetSecurityDescriptorSddlForm(
        [Security.AccessControl.AccessControlSections]::Access
    )
    $state.acls.repositoryIntendedHash = Get-IntendedAppliedAclHash $repositoryIntendedSddl
    Update-RecoveryState $RecoveryPath $state
    Set-Acl -LiteralPath $RepositoryPath -AclObject $repositoryDenyAcl
    if ((Get-TextSha256 (Get-AclSddl $RepositoryPath)) -ne $state.acls.repositoryIntendedHash) {
        throw 'Repository ACL does not exactly match the intended applied ACL.'
    }
    $ownerDenyAcl = New-WorkerDenyAcl $OwnerProfilePath $workerSid
    $ownerIntendedSddl = $ownerDenyAcl.GetSecurityDescriptorSddlForm(
        [Security.AccessControl.AccessControlSections]::Access
    )
    $state.acls.ownerIntendedHash = Get-IntendedAppliedAclHash $ownerIntendedSddl
    Update-RecoveryState $RecoveryPath $state
    Set-Acl -LiteralPath $OwnerProfilePath -AclObject $ownerDenyAcl
    if ((Get-TextSha256 (Get-AclSddl $OwnerProfilePath)) -ne $state.acls.ownerIntendedHash) {
        throw 'Owner-profile ACL does not exactly match the intended applied ACL.'
    }
    Assert-AccessRule $RepositoryPath $workerSid 'Deny' 'FullControl'
    Assert-AccessRule $OwnerProfilePath $workerSid 'Deny' 'FullControl'
    Assert-AccessRule $FixtureRoot $workerSid 'Allow' 'Modify'
    Assert-AccessRule $ScratchRoot $workerSid 'Allow' 'Modify'
    Assert-AccessRule $ProfileRoot $workerSid 'Allow' 'Modify'
    Assert-AccessRule $RuntimeRoot $workerSid 'Allow' 'ReadAndExecute'

    New-TestLinks $state $RecoveryPath
    Assert-Version5StagedArtifacts $state
    Assert-ExpectedSandboxContents $SandboxRoot `
        @($state.sandboxArtifacts.directories.PSObject.Properties.Value) `
        @($state.sandboxArtifacts.files.PSObject.Properties.Value) `
        @($state.links.PSObject.Properties.Value | ForEach-Object { [string]$_.path })
    $state.status = 'complete'
    $manifest = [ordered]@{
        version = $ManifestVersion
        operationId = $operationId
        accountName = $AccountName
        workerSid = $workerSid.Value
        controllerSid = $ownerSid.Value
        repositoryPath = $RepositoryPath
        ownerProfilePath = $OwnerProfilePath
        sandboxRoot = $SandboxRoot
        credentialPath = $CredentialPath
        openCodeTargetPath = $OpenCodeTargetPath
        nodeTargetPath = $NodeTargetPath
        probeTargetPath = $ProbeTargetPath
        processProbeTargetPath = $ProcessProbeTargetPath
        controllerTargetPath = $ControllerTargetPath
        protocols = [ordered]@{
            isolationProbe = $IsolationProbeProtocolVersion
            processProbe = $ProcessProbeProtocolVersion
        }
        artifacts = [ordered]@{
            openCode = ConvertTo-ManifestArtifactRecord $state.sandboxArtifacts.files.openCode
            node = ConvertTo-ManifestArtifactRecord $state.sandboxArtifacts.files.node
            probe = ConvertTo-ManifestArtifactRecord $state.sandboxArtifacts.files.probe
            processProbe = ConvertTo-ManifestArtifactRecord $state.sandboxArtifacts.files.processProbe
            controllerTarget = ConvertTo-ManifestArtifactRecord $state.sandboxArtifacts.files.controllerTarget
        }
    }
    Remove-OwnedFile $CompiledProcessProbePath $state.compiledProcessProbe 'Compiled process probe'
    Write-AtomicJson $ManifestPath $manifest -CreateNew
    Update-RecoveryState $RecoveryPath $state
}
catch {
    throw "Provisioning stopped safely. Preserve $BackupRoot and run reviewed rollback. Cause: $($_.Exception.Message)"
}
finally {
    $random.Dispose()
    [Array]::Clear($passwordBytes, 0, $passwordBytes.Length)
    $passwordText = $null
    if ($null -ne $securePassword) { $securePassword.Dispose() }
}

"Provisioning completed for worker SID $($state.workerSid)."
"Do not enable unattended execution. Return to the unelevated owner console for deterministic no-inference tests."
