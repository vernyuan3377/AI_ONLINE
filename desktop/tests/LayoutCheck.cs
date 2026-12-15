using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Windows.Forms;
using AIOnlineDesktop;

[assembly: System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.8")]

internal static class LayoutCheck
{
    static void CheckBounds(Control parent)
    {
        Rectangle area = parent is Form ? parent.DisplayRectangle : parent.ClientRectangle;
        foreach (Control child in parent.Controls)
        {
            if (!area.Contains(child.Bounds))
                throw new Exception(child.GetType().Name + " " + child.Text + " " + child.Bounds
                    + " outside " + parent.GetType().Name + " " + area);
            if (child is Label || child is Button || child is CheckBox)
            {
                foreach (Control other in parent.Controls)
                    if (other != child && child.Bounds.IntersectsWith(other.Bounds))
                        throw new Exception("Overlap: " + child.Text + " / " + other.Text);
                Size text = child.GetPreferredSize(Size.Empty);
                if (text.Width > child.Width + 1 || text.Height > child.Height + 1)
                    throw new Exception("Clipped text: " + child.Text);
            }
            CheckBounds(child);
        }
    }

    [STAThread]
    public static void Main()
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        string dir = AppDomain.CurrentDomain.BaseDirectory;
        if (!Path.GetFileName(dir.TrimEnd(Path.DirectorySeparatorChar)).StartsWith("AIOnlineLayout-"))
            throw new InvalidOperationException("Run check-layout.ps1 to create an isolated fixture.");
        string runtime = Path.Combine(dir, "agent", ".runtime");
        Directory.CreateDirectory(runtime);
        string lockPath = Path.Combine(runtime, "ai_online_agent.lock");
        string statusPath = Path.Combine(runtime, "ai_online_status.json");
        string fakeLock = File.ReadAllText(lockPath);
        CheckLogTail(Path.Combine(runtime, "fixture.log"));
        using (MainForm form = new MainForm())
        {
            form.Opacity = 0;
            form.ShowInTaskbar = false;
            form.Show();
            MethodInfo refresh = typeof(MainForm).GetMethod("RefreshStatus", BindingFlags.Instance | BindingFlags.NonPublic);
            foreach (Screen screen in Screen.AllScreens)
            {
                form.Location = new Point(screen.WorkingArea.Left + 8, screen.WorkingArea.Top + 8);
                Application.DoEvents();
                float zoom = form.DeviceDpi / 96f;
                foreach (Size size in new Size[] { new Size(540,456), new Size(425,420), new Size(349,250), new Size(780,540) })
                {
                    Size frame = form.Size - form.ClientSize;
                    form.Size = new Size((int)(size.Width * zoom), (int)(size.Height * zoom)) + frame;
                    foreach (string state in new string[] { "online", "connecting", "stopped" })
                    {
                        File.WriteAllText(lockPath, fakeLock);
                        File.WriteAllText(statusPath, "{\"wsConnected\":" + (state == "online" ? "true" : "false")
                            + ",\"codexOnline\":true,\"agyOnline\":true}");
                        if (state == "stopped") File.Delete(lockPath);
                        refresh.Invoke(form, null);
                        Application.DoEvents();
                        try { CheckBounds(form); }
                        catch (Exception error)
                        {
                            Console.Error.WriteLine("{0} / {1} DPI / {2} / {3}: {4}",
                                screen.DeviceName, form.DeviceDpi, form.ClientSize, state, error.Message);
                            Environment.ExitCode = 1;
                            return;
                        }
                    }
                }
                Console.WriteLine("{0} at {1} DPI: 12 layout checks passed.", screen.DeviceName, form.DeviceDpi);
            }
        }
    }

    static void CheckLogTail(string path)
    {
        var type = typeof(MainForm).Assembly.GetType("AIOnlineDesktop.LogTail", true);
        var tail = Activator.CreateInstance(type, BindingFlags.Instance | BindingFlags.NonPublic, null, new object[] {path}, null);
        var method = type.GetMethod("ReadChanges", BindingFlags.Instance | BindingFlags.NonPublic);
        Func<string> read = () => (string)method.Invoke(tail, null);
        using (var output = new StreamWriter(path))
            for (int i = 0; i < 25000; i++) output.WriteLine("日志 " + i);
        string first = read();
        if (!first.StartsWith("日志 24965\r\n") || read() != null) throw new Exception("Initial tail or unchanged poll failed");
        File.AppendAllText(path, "新");
        if (!read().EndsWith("新")) throw new Exception("Partial line missing");
        File.AppendAllText(path, "行\n");
        if (!read().EndsWith("新行\r\n")) throw new Exception("Incremental tail failed");
        File.WriteAllText(path, "short\n");
        if (read() != "short\r\n") throw new Exception("Truncation failed");
        File.WriteAllText(path, "regrown-contents\n");
        if (read() != "regrown-contents\r\n") throw new Exception("Regrowth failed");
        File.Move(path, path + ".old");
        File.WriteAllText(path, "replacement\n");
        if (read() != "replacement\r\n") throw new Exception("Rotation failed");
        Console.WriteLine("Log tail: initial, unchanged, append, truncate, regrowth and rotation passed.");
    }
}
