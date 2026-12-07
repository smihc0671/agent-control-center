using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

namespace Acc.Windows {
    // All handles are non-inheritable. No child code runs before non-breakaway Job assignment.
    public sealed class OwnedBackend : IDisposable {
        IntPtr job, process;
        public uint Pid { get; private set; }
        public string Image { get; private set; }
        public long Created { get; private set; }
        public string Owner { get; private set; }
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct Startup {
            public int cb; public string reserved, desktop, title;
            public int x, y, width, height, charsX, charsY, fill, flags;
            public short show, reservedSize; public IntPtr reservedBytes, input, output, error;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct ProcessInfo { public IntPtr process, thread; public uint pid, tid; }
        [StructLayout(LayoutKind.Sequential)]
        struct BasicLimits {
            public long processTime, jobTime; public uint flags;
            public UIntPtr min, max; public uint active; public UIntPtr affinity;
            public uint priority, scheduling;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct Limits {
            public BasicLimits basic;
            public ulong reads, writes, others, readBytes, writeBytes, otherBytes;
            public UIntPtr processMemory, jobMemory, peakProcess, peakJob;
        }
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern IntPtr CreateJobObject(IntPtr attributes, string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits limits, int size);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern bool CreateProcess(string image, StringBuilder command, IntPtr pa, IntPtr ta,
            bool inherit, uint flags, IntPtr environment, string cwd, ref Startup startup, out ProcessInfo info);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
        [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr thread);
        [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr process, uint code);
        [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint code);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr buffer, int length, IntPtr returned);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern uint WaitForSingleObject(IntPtr handle, uint ms);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder path, ref uint size);
        [DllImport("advapi32.dll", SetLastError = true)]
        static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
        [DllImport("kernel32.dll", SetLastError = true)]
        internal static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint pid);
        [DllImport("kernel32.dll", SetLastError = true)]
        internal static extern bool GetNamedPipeClientProcessId(IntPtr pipe, out uint pid);
        [DllImport("iphlpapi.dll", SetLastError = true)]
        static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool order, int family, int kind, uint reserved);
        static void Check(bool success) { if (!success) throw new Win32Exception(Marshal.GetLastWin32Error()); }
        public static string OwnerOf(IntPtr process) {
            IntPtr token; Check(OpenProcessToken(process, 8, out token));
            try { using (var identity = new WindowsIdentity(token)) return identity.User.Value; }
            finally { CloseHandle(token); }
        }
        public static string ImageOf(IntPtr process) {
            var text = new StringBuilder(32768); uint size = 32768;
            Check(QueryFullProcessImageName(process, 0, text, ref size)); return text.ToString();
        }
        public static long CreationOf(IntPtr process) {
            long creation, exit, kernel, user;
            Check(GetProcessTimes(process, out creation, out exit, out kernel, out user)); return creation;
        }
        public static string Quote(string value) {
            var result = new StringBuilder("\""); int slashes = 0;
            foreach (char c in value) {
                if (c == '\\') { slashes++; continue; }
                if (c == '"') result.Append('\\', slashes * 2 + 1);
                else result.Append('\\', slashes);
                result.Append(c); slashes = 0;
            }
            return result.Append('\\', slashes * 2).Append('"').ToString();
        }
        public static OwnedBackend Launch(string image, string[] args, string cwd, string environment) {
            var owned = new OwnedBackend(); ProcessInfo info = new ProcessInfo();
            IntPtr block = Marshal.StringToHGlobalUni(environment);
            try {
                owned.job = CreateJobObject(IntPtr.Zero, null); Check(owned.job != IntPtr.Zero);
                var limits = new Limits(); limits.basic.flags = 0x2000; // KILL_ON_JOB_CLOSE; no breakaway
                Check(SetInformationJobObject(owned.job, 9, ref limits, Marshal.SizeOf(limits)));
                var command = new StringBuilder(Quote(image));
                foreach (string arg in args) command.Append(" ").Append(Quote(arg));
                var startup = new Startup(); startup.cb = Marshal.SizeOf(startup);
                Check(CreateProcess(image, command, IntPtr.Zero, IntPtr.Zero, false,
                    0x08000404, block, cwd, ref startup, out info)); // suspended, Unicode, no window
                owned.process = info.process; owned.Pid = info.pid;
                owned.Image = ImageOf(owned.process); owned.Created = CreationOf(owned.process);
                owned.Owner = OwnerOf(owned.process);
                if (!String.Equals(owned.Image, image, StringComparison.OrdinalIgnoreCase) ||
                    owned.Owner != WindowsIdentity.GetCurrent().User.Value) throw new InvalidOperationException("identity_mismatch");
                Check(AssignProcessToJobObject(owned.job, owned.process));
                Check(ResumeThread(info.thread) != UInt32.MaxValue);
                return owned;
            } catch {
                if (owned.process != IntPtr.Zero) {
                    TerminateProcess(owned.process, 1); WaitForSingleObject(owned.process, 5000);
                }
                owned.Dispose(); throw;
            } finally {
                if (info.thread != IntPtr.Zero) CloseHandle(info.thread);
                Marshal.FreeHGlobal(block);
            }
        }
        public bool Exited { get {
            uint result = WaitForSingleObject(process, 0);
            if (result != 0 && result != 258) throw new InvalidOperationException("exit_unverifiable");
            return result == 0;
        } }
        public bool Wait(int milliseconds) {
            uint result = WaitForSingleObject(process, (uint)milliseconds);
            if (result != 0 && result != 258) throw new InvalidOperationException("exit_unverifiable");
            return result == 0;
        }
        public void Terminate() { Check(TerminateJobObject(job, 1)); }
        public bool WaitTree(int milliseconds) {
            var watch = System.Diagnostics.Stopwatch.StartNew();
            IntPtr buffer = Marshal.AllocHGlobal(48);
            try {
                do {
                    Check(QueryInformationJobObject(job, 1, buffer, 48, IntPtr.Zero));
                    if (Marshal.ReadInt32(buffer, 40) == 0 && Exited) return true;
                    ThreadSleep();
                } while (watch.ElapsedMilliseconds < milliseconds);
                return false;
            } finally { Marshal.FreeHGlobal(buffer); }
        }
        static void ThreadSleep() { System.Threading.Thread.Sleep(25); }
        public bool OwnsListener(int port) {
            return ListenerPid(port) == Pid && !Exited;
        }
        // TCP_TABLE_OWNER_PID_LISTENER (3) is documented to return listening endpoints only.
        // Some Windows builds leave dwState=0 in this filtered table; it is not a second filter.
        // Never substitute OWNER_PID_ALL or accept arbitrary states from an unfiltered table.
        public static uint ListenerPid(int port) {
            int size = 0; uint result = GetExtendedTcpTable(IntPtr.Zero, ref size, false, 2, 3, 0);
            if (result != 122 || size < 4 || size > 4194304) return 0;
            IntPtr buffer = Marshal.AllocHGlobal(size);
            try {
                if (GetExtendedTcpTable(buffer, ref size, false, 2, 3, 0) != 0) return 0;
                int count = Marshal.ReadInt32(buffer); if (count < 0 || count > (size - 4) / 24) return 0;
                uint found = 0;
                for (int i = 0; i < count; i++) {
                    IntPtr row = IntPtr.Add(buffer, 4 + i * 24);
                    int localPort = (Marshal.ReadByte(row, 8) << 8) | Marshal.ReadByte(row, 9);
                    if (localPort == port && Marshal.ReadInt32(row, 4) == 0x0100007f) {
                        if (found != 0) return 0; // ambiguous owner rows are never readiness proof
                        found = (uint)Marshal.ReadInt32(row, 20);
                    }
                }
                return found;
            } finally { Marshal.FreeHGlobal(buffer); }
        }
        public void Dispose() {
            if (job != IntPtr.Zero) { Check(CloseHandle(job)); job = IntPtr.Zero; }
            if (process != IntPtr.Zero) { Check(CloseHandle(process)); process = IntPtr.Zero; }
        }
    }
    // Read-only retained-handle inspection. Opening ALL_ACCESS fails for some limited S4U tokens.
    public sealed class ObservedProcess : IDisposable {
        IntPtr handle;
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern IntPtr OpenProcess(uint rights, bool inherit, uint pid);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetProcessHandleCount(IntPtr process, out uint count);
        [StructLayout(LayoutKind.Sequential)]
        struct Memory {
            public uint size, faults;
            public UIntPtr peakWorking, working, peakPaged, paged, peakNonPaged, nonPaged, pagefile, peakPagefile, privateBytes;
        }
        [DllImport("psapi.dll", SetLastError = true)]
        static extern bool GetProcessMemoryInfo(IntPtr process, ref Memory memory, uint size);
        public ObservedProcess(uint pid) {
            handle = OpenProcess(0x00101000, false, pid); // SYNCHRONIZE | QUERY_LIMITED_INFORMATION only
            if (handle == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        public IntPtr Handle { get { return handle; } }
        public bool Exited { get { return OwnedBackend.WaitForSingleObject(handle, 0) != 258; } }
        public double CpuMilliseconds { get {
            long creation, exit, kernel, user;
            if (!GetProcessTimes(handle, out creation, out exit, out kernel, out user)) throw new Win32Exception(Marshal.GetLastWin32Error());
            return (kernel + user) / 10000.0;
        } }
        public double WorkingSetMiB { get { return MemorySample().working.ToUInt64() / 1048576.0; } }
        public double PrivateMiB { get { return MemorySample().privateBytes.ToUInt64() / 1048576.0; } }
        Memory MemorySample() {
            var memory = new Memory(); memory.size = (uint)Marshal.SizeOf(memory);
            if (!GetProcessMemoryInfo(handle, ref memory, memory.size)) throw new Win32Exception(Marshal.GetLastWin32Error());
            return memory;
        }
        public uint Handles { get {
            uint count; if (!GetProcessHandleCount(handle, out count)) throw new Win32Exception(Marshal.GetLastWin32Error());
            return count;
        } }
        public void Dispose() { if (handle != IntPtr.Zero) { OwnedBackend.CloseHandle(handle); handle = IntPtr.Zero; } }
    }
}
