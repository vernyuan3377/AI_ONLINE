using System;
using System.Diagnostics;
using System.IO;
using System.Management;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;

namespace AIOnlineDesktop
{
    internal static class DaemonProcess
    {
        internal sealed class LockInfo
        {
            public int pid { get; set; }
            public long startedAt { get; set; }
            public string launchCwd { get; set; }
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        static extern IntPtr CommandLineToArgvW(string text, out int count);
        [DllImport("kernel32.dll")]
        static extern IntPtr LocalFree(IntPtr pointer);

        internal static LockInfo ReadLock(string file)
        {
            return new JavaScriptSerializer().Deserialize<LockInfo>(File.ReadAllText(file));
        }

        internal static bool MatchesStart(Process process, LockInfo info)
        {
            long created = new DateTimeOffset(process.StartTime).ToUnixTimeMilliseconds();
            return process.ProcessName.Equals("node", StringComparison.OrdinalIgnoreCase)
                && created <= info.startedAt && info.startedAt - created < 60000;
        }

        internal static bool MatchesCommand(int pid, LockInfo info, string script)
        {
            using (var row = new ManagementObject("Win32_Process.Handle='" + pid + "'"))
            {
                string command = (string)row["CommandLine"];
                if (String.IsNullOrEmpty(command)) return false;
                int argc;
                IntPtr argv = CommandLineToArgvW(command, out argc);
                if (argv == IntPtr.Zero) return false;
                try
                {
                    if (argc != 2 && argc != 3) return false;
                    if (argc == 3 && Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv, 2 * IntPtr.Size)) != "run") return false;
                    string arg = Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv, IntPtr.Size));
                    if (!Path.IsPathRooted(arg))
                    {
                        if (String.IsNullOrEmpty(info.launchCwd)) return false;
                        arg = Path.Combine(info.launchCwd, arg);
                    }
                    return String.Equals(Path.GetFullPath(arg), script, StringComparison.OrdinalIgnoreCase);
                }
                finally { LocalFree(argv); }
            }
        }

        // Hold the OS process handle from identity verification through termination.
        internal static bool Stop(string lockPath, string script)
        {
            if (!File.Exists(lockPath)) return true;
            LockInfo info = ReadLock(lockPath);
            Process target;
            try { target = Process.GetProcessById(info.pid); }
            catch (ArgumentException) { return true; }
            using (target)
            {
                IntPtr handle = target.Handle;
                if (!MatchesStart(target, info) || !MatchesCommand(target.Id, info, script)) return false;
                LockInfo current = ReadLock(lockPath);
                if (current.pid != info.pid || current.startedAt != info.startedAt) return false;
                if (target.HasExited) return true;
                var command = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "taskkill.exe"),
                    "/PID " + target.Id + " /T /F") { UseShellExecute = false, CreateNoWindow = true };
                using (Process kill = Process.Start(command))
                    return kill.WaitForExit(5000) && kill.ExitCode == 0 && target.WaitForExit(2000);
            }
        }
    }
}
