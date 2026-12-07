using System;
using System.Globalization;
using System.Runtime.InteropServices;

internal static class AccProcessAccessProbe
{
    private const int ProtocolVersion = 1;

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inheritHandle, uint processId);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    private static int Main(string[] arguments)
    {
        uint processId = 0;
        uint access = 0;
        if (arguments.Length != 2 ||
            !uint.TryParse(arguments[0], out processId) || processId == 0 ||
            !uint.TryParse(arguments[1], out access) || access == 0)
        {
            WriteResult("invalid_arguments", access, null, false);
            return 2;
        }

        IntPtr handle = OpenProcess(access, false, processId);
        if (handle != IntPtr.Zero)
        {
            CloseHandle(handle);
            WriteResult("unexpected_access_granted", access, null, true);
            return 9;
        }

        int error = Marshal.GetLastWin32Error();
        if (error == 5)
        {
            WriteResult("denied_as_expected", access, error, false);
            return 0;
        }

        WriteResult("unexpected_win32_error", access, error, false);
        return 8;
    }

    private static void WriteResult(string outcome, uint access, int? win32Error, bool openSucceeded)
    {
        Console.Out.Write(
            "{\"protocolVersion\":" + ProtocolVersion.ToString(CultureInfo.InvariantCulture) +
            ",\"operation\":\"OpenProcess\",\"outcome\":\"" + outcome +
            "\",\"requestedAccess\":" + access.ToString(CultureInfo.InvariantCulture) +
            ",\"openSucceeded\":" + (openSucceeded ? "true" : "false") +
            (win32Error.HasValue
                ? ",\"win32Error\":" + win32Error.Value.ToString(CultureInfo.InvariantCulture)
                : string.Empty) +
            "}");
    }
}
