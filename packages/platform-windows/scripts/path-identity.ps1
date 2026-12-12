param(
    [Parameter(Mandatory = $true)]
    [string]$LiteralPath
)

$ErrorActionPreference = 'Stop'

# Define only the four read-only identity P/Invokes in memory. Unlike Add-Type,
# this does not start a C# compiler or create a temporary assembly on each query.
$assemblyName = [Reflection.AssemblyName]::new('AccPathIdentity')
$assembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly(
    $assemblyName, [Reflection.Emit.AssemblyBuilderAccess]::Run
)
$module = $assembly.DefineDynamicModule('AccPathIdentity')
$builder = $module.DefineType('AccPathIdentity', [Reflection.TypeAttributes]::Public)
$attributes = [Reflection.MethodAttributes]::Public -bor
    [Reflection.MethodAttributes]::Static -bor [Reflection.MethodAttributes]::PinvokeImpl

foreach ($definition in @(
    @{ Name = 'CreateFileW'; Return = [IntPtr]; Parameters = [Type[]]@([string], [uint32], [uint32], [IntPtr], [uint32], [uint32], [IntPtr]) },
    @{ Name = 'GetFinalPathNameByHandleW'; Return = [uint32]; Parameters = [Type[]]@([IntPtr], [Text.StringBuilder], [uint32], [uint32]) },
    @{ Name = 'GetFileInformationByHandle'; Return = [int]; Parameters = [Type[]]@([IntPtr], [IntPtr]) },
    @{ Name = 'CloseHandle'; Return = [int]; Parameters = [Type[]]@([IntPtr]) }
)) {
    $method = $builder.DefinePInvokeMethod(
        $definition.Name, 'kernel32.dll', $attributes, [Reflection.CallingConventions]::Standard,
        $definition.Return, $definition.Parameters, [Runtime.InteropServices.CallingConvention]::Winapi,
        [Runtime.InteropServices.CharSet]::Unicode
    )
    $method.SetImplementationFlags([Reflection.MethodImplAttributes]::PreserveSig)
}
$native = $builder.CreateType()

# FILE_READ_ATTRIBUTES; share READ|WRITE|DELETE; OPEN_EXISTING;
# FILE_FLAG_BACKUP_SEMANTICS|FILE_FLAG_OPEN_REPARSE_POINT. Never follow a final
# reparse point or request write/delete access while establishing identity.
$handle = $native::CreateFileW(
    [IO.Path]::GetFullPath($LiteralPath), 0x80, 0x7, [IntPtr]::Zero, 3, 0x02200000, [IntPtr]::Zero
)
if ($handle -eq [IntPtr]::new(-1)) { throw [IO.IOException]::new('CreateFileW failed') }
$information = [IntPtr]::Zero
try {
    $buffer = [Text.StringBuilder]::new(32768)
    $length = $native::GetFinalPathNameByHandleW($handle, $buffer, [uint32]$buffer.Capacity, 0)
    if ($length -eq 0 -or $length -ge $buffer.Capacity) {
        throw [IO.IOException]::new('GetFinalPathNameByHandleW failed')
    }
    # BY_HANDLE_FILE_INFORMATION is 52 bytes on both Win32 and Win64. Read its
    # fixed-width DWORD fields as unsigned values, including high-bit file IDs.
    $information = [Runtime.InteropServices.Marshal]::AllocHGlobal(52)
    if ($native::GetFileInformationByHandle($handle, $information) -eq 0) {
        throw [IO.IOException]::new('GetFileInformationByHandle failed')
    }
    $bytes = [byte[]]::new(52)
    [Runtime.InteropServices.Marshal]::Copy($information, $bytes, 0, $bytes.Length)
    '{0}|{1}|{2}|{3}|{4}' -f $buffer.ToString(),
        [BitConverter]::ToUInt32($bytes, 28), [BitConverter]::ToUInt32($bytes, 44),
        [BitConverter]::ToUInt32($bytes, 48), [BitConverter]::ToUInt32($bytes, 0)
} finally {
    if ($information -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::FreeHGlobal($information) }
    [void]$native::CloseHandle($handle)
}
