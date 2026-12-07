using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
namespace Acc.Windows {
    public static class CanonicalPath {
        [StructLayout(LayoutKind.Sequential)]
        struct SecurityAttributes { public int length; public IntPtr descriptor; [MarshalAs(UnmanagedType.Bool)] public bool inherit; }
        [DllImport("kernel32.dll", EntryPoint="CreateDirectoryW", ExactSpelling=true, CharSet=CharSet.Unicode, SetLastError=true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        static extern bool CreateDirectory(string name, ref SecurityAttributes security);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        static extern uint GetFinalPathNameByHandle(SafeFileHandle file, StringBuilder buffer, uint size, uint flags);
        [StructLayout(LayoutKind.Sequential)]
        struct Info { public uint attributes, cLow, cHigh, aLow, aHigh, wLow, wHigh, volume, sizeHigh, sizeLow, links, indexHigh, indexLow; }
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool GetFileInformationByHandle(SafeFileHandle file, out Info info);
        // CreateDirectoryW is exclusive, unlike Directory.CreateDirectory. The protected, self-relative
        // descriptor is pinned for the native call: no inherited/public intermediate ACL or repair.
        public static SafeFileHandle CreatePrivateDirectory(string name, byte[] descriptor) {
            if (descriptor == null || descriptor.Length == 0) throw new ArgumentException("acc_private_directory_descriptor_required");
            var pinned = GCHandle.Alloc(descriptor, GCHandleType.Pinned);
            try {
                var security = new SecurityAttributes { length=Marshal.SizeOf(typeof(SecurityAttributes)), descriptor=pinned.AddrOfPinnedObject(), inherit=false };
                if (!CreateDirectory(name, ref security)) {
                    int error = Marshal.GetLastWin32Error();
                    throw new Win32Exception(error, error == 183 || error == 80 ? "acc_private_directory_exists" : "acc_private_directory_create_failed");
                }
            } finally { pinned.Free(); }
            // Never delete/repair on failure. Deny delete sharing while the caller verifies the object.
            var file = CreateFile(name, 0, 3, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
            try {
                if (file.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error(), "acc_private_directory_open_failed");
                Info info;
                if (!GetFileInformationByHandle(file, out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
                if ((info.attributes & 0x10) == 0 || (info.attributes & 0x400) != 0)
                    throw new InvalidOperationException("acc_private_directory_not_ordinary");
                if (!String.Equals(Resolve(file), name, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("acc_private_directory_path_changed");
                return file;
            } catch { file.Dispose(); throw; }
        }
        public static string Identity(string name) {
            using (var file = CreateFile(name, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
                if (file.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
                return Identity(file);
            }
        }
        public static string Identity(SafeFileHandle file) {
            Info info;
            if (!GetFileInformationByHandle(file, out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
            return info.volume.ToString("x8") + ":" + info.indexHigh.ToString("x8") + info.indexLow.ToString("x8") + ":" + info.cHigh.ToString("x8") + info.cLow.ToString("x8");
        }
        public static string Resolve(string name) {
            using (var file = CreateFile(name, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
                if (file.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
                return Resolve(file);
            }
        }
        public static string Resolve(SafeFileHandle file) {
            Info info;
            if (!GetFileInformationByHandle(file, out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
            if ((info.attributes & 0x10) == 0 && info.links != 1) throw new InvalidOperationException("acc_path_hardlink");
            var buffer = new StringBuilder(32768);
            uint count = GetFinalPathNameByHandle(file, buffer, 32768, 0);
            if (count == 0 || count >= 32768) throw new InvalidOperationException("acc_path_identity_unavailable");
            string path = buffer.ToString();
            if (!path.StartsWith(@"\\?\", StringComparison.Ordinal) || path.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("acc_path_not_local");
            return path.Substring(4);
        }
    }
}
