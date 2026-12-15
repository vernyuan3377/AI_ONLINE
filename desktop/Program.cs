using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

[assembly: System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.8")]

namespace AIOnlineDesktop
{
    internal static class NativeMethods
    {
        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        public static extern bool DestroyIcon(IntPtr handle);

        [DllImport("dwmapi.dll")]
        public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);
    }

    public class MainForm : Form
    {
        private readonly string baseDir;
        private readonly string agentScript;
        private readonly string runtimeDir;
        private readonly string lockPath;
        private readonly string statusPath;
        private readonly string logPath;
        private readonly string nodeExe;
        private readonly string cloudWebUrl;

        private Process managedProc;
        private System.Windows.Forms.Timer pollTimer;
        private NotifyIcon trayIcon;
        private ContextMenuStrip trayMenu;

        private Label statusDotLabel;
        private Label mainStatusLabel;
        private Label subStatusLabel;
        private Button toggleBtn;
        private Button restartBtn;

        private Label cloudValLabel;
        private Label codexValLabel;
        private Label agyValLabel;

        private TextBox logBox;
        private CheckBox minimizeToTrayCheck;

        private Icon iconOnline;
        private Icon iconConnecting;
        private Icon iconStopped;

        private readonly LogTail logTail;
        private bool readingLogs;
        private Process verifiedDaemon;
        private string currentVisualState = ""; // "online" | "connecting" | "stopped"
        private bool allowRealExit = false;

        public MainForm()
        {
            baseDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
            agentScript = Path.Combine(baseDir, "agent", "index.mjs");
            runtimeDir = Path.Combine(baseDir, "agent", ".runtime");
            lockPath = Path.Combine(runtimeDir, "ai_online_agent.lock");
            statusPath = Path.Combine(runtimeDir, "ai_online_status.json");
            logPath = Path.Combine(runtimeDir, "ai_online_agent.log");
            logTail = new LogTail(logPath);
            cloudWebUrl = "https://hub.example.com";
            try
            {
                var config = new System.Web.Script.Serialization.JavaScriptSerializer()
                    .Deserialize<System.Collections.Generic.Dictionary<string, object>>(File.ReadAllText(Path.Combine(baseDir, "agent", "config.json")));
                var url = new Uri((string)config["serverWsUrl"]);
                if ((url.Scheme == "ws" || url.Scheme == "wss") && url.UserInfo.Length == 0)
                    cloudWebUrl = new UriBuilder("https", url.Host, url.IsDefaultPort ? -1 : url.Port).Uri.GetLeftPart(UriPartial.Authority);
            }
            catch (Exception) { }
            nodeExe = ResolveNodeExe();

            iconOnline = CreateStatusIcon(Color.FromArgb(16, 185, 129));
            iconConnecting = CreateStatusIcon(Color.FromArgb(245, 158, 11));
            iconStopped = CreateStatusIcon(Color.FromArgb(100, 116, 139));

            BuildUI();
            BuildTray();
            ApplyDarkTitleBar();

            // Auto-start service on launch if not already running
            if (GetRunningDaemonPid() <= 0)
            {
                StartDaemon();
            }
            RefreshStatus();

            pollTimer = new System.Windows.Forms.Timer();
            pollTimer.Interval = 1200;
            pollTimer.Tick += (s, e) => RefreshStatus();
            pollTimer.Start();
        }

        private string ResolveNodeExe()
        {
            string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string candidate = Path.Combine(pf, "nodejs", "node.exe");
            if (File.Exists(candidate)) return candidate;
            return "node.exe";
        }

        private void ApplyDarkTitleBar()
        {
            try
            {
                int useDark = 1;
                NativeMethods.DwmSetWindowAttribute(this.Handle, 20, ref useDark, sizeof(int));
            }
            catch { }
        }

        private Icon CreateStatusIcon(Color badgeColor)
        {
            using (Bitmap bmp = new Bitmap(64, 64))
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);

                // Rounded dark baseplate so it stands out on both light and dark Windows taskbars
                using (GraphicsPath bgPath = RoundedRect(new Rectangle(4, 4, 56, 56), 14))
                using (SolidBrush bgBrush = new SolidBrush(Color.FromArgb(17, 24, 39)))
                using (Pen borderPen = new Pen(Color.FromArgb(60, 148, 163, 184), 2f))
                {
                    g.FillPath(bgBrush, bgPath);
                    g.DrawPath(borderPen, bgPath);
                }

                // Stylized "AI" text
                using (Font f = new Font("Segoe UI", 17f, FontStyle.Bold, GraphicsUnit.Pixel))
                using (SolidBrush txtBrush = new SolidBrush(Color.FromArgb(241, 245, 249)))
                {
                    g.DrawString("AI", f, txtBrush, new PointF(10f, 11f));
                }

                // Prominent status indicator circle in bottom-right corner
                using (SolidBrush halo = new SolidBrush(Color.FromArgb(17, 24, 39)))
                using (SolidBrush fill = new SolidBrush(badgeColor))
                {
                    g.FillEllipse(halo, 32, 32, 28, 28);
                    g.FillEllipse(fill, 35, 35, 22, 22);
                }

                IntPtr hIcon = bmp.GetHicon();
                Icon cloned = (Icon)Icon.FromHandle(hIcon).Clone();
                NativeMethods.DestroyIcon(hIcon);
                return cloned;
            }
        }

        private static GraphicsPath RoundedRect(Rectangle bounds, int radius)
        {
            int d = radius * 2;
            GraphicsPath path = new GraphicsPath();
            path.AddArc(bounds.X, bounds.Y, d, d, 180, 90);
            path.AddArc(bounds.Right - d, bounds.Y, d, d, 270, 90);
            path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0, 90);
            path.AddArc(bounds.X, bounds.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }

        private void BuildUI()
        {
            SuspendLayout();
            this.Text = "AI Online 本地助手";
            this.Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Regular);
            AutoScaleDimensions = new SizeF(96f, 96f);
            AutoScaleMode = AutoScaleMode.Dpi;
            ClientSize = new Size(540, 456);
            this.StartPosition = FormStartPosition.CenterScreen;
            this.BackColor = Color.FromArgb(11, 15, 23);
            this.ForeColor = Color.FromArgb(241, 245, 249);
            this.ShowInTaskbar = true;
            this.Icon = iconStopped;

            TableLayoutPanel root = new TableLayoutPanel
            {
                Dock = DockStyle.Fill,
                Padding = new Padding(14),
                ColumnCount = 1,
                RowCount = 6,
                BackColor = Color.FromArgb(11, 15, 23)
            };
            root.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.Percent, 100f));  // Log box
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));

            // 1. Header Card
            TableLayoutPanel headerCard = new TableLayoutPanel
            {
                AutoSize = true,
                ColumnCount = 4,
                RowCount = 2,
                Dock = DockStyle.Fill,
                BackColor = Color.FromArgb(23, 32, 51),
                Padding = new Padding(14, 12, 14, 12),
                Margin = new Padding(0, 0, 0, 10)
            };
            headerCard.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            headerCard.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
            headerCard.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            headerCard.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            headerCard.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            headerCard.RowStyles.Add(new RowStyle(SizeType.AutoSize));

            statusDotLabel = new Label
            {
                Text = "●",
                Font = new Font("Segoe UI", 11f, FontStyle.Bold),
                ForeColor = Color.FromArgb(100, 116, 139),
                AutoSize = true,
                Anchor = AnchorStyles.Left,
                Margin = new Padding(0, 0, 6, 0)
            };

            mainStatusLabel = new Label
            {
                Text = "正在检测服务状态...",
                Font = new Font("Microsoft YaHei UI", 11f, FontStyle.Bold),
                ForeColor = Color.FromArgb(241, 245, 249),
                AutoSize = true,
                Anchor = AnchorStyles.Left,
                Margin = new Padding(0, 0, 8, 0)
            };

            subStatusLabel = new Label
            {
                Text = "云端: " + new Uri(cloudWebUrl).Authority,
                Font = new Font("Microsoft YaHei UI", 8.5f, FontStyle.Regular),
                ForeColor = Color.FromArgb(148, 163, 184),
                AutoSize = true,
                Anchor = AnchorStyles.Left,
                Margin = new Padding(0, 5, 0, 0)
            };

            toggleBtn = CreateFlatButton("启动服务", Color.FromArgb(16, 120, 88), Color.White);
            toggleBtn.Margin = new Padding(0, 0, 6, 0);
            toggleBtn.Click += (s, e) => ToggleDaemon();

            restartBtn = CreateFlatButton("重启", Color.FromArgb(38, 52, 73), Color.FromArgb(226, 232, 240));
            restartBtn.Click += (s, e) =>
            {
                if (!StopDaemon()) return;
                Thread.Sleep(250);
                StartDaemon();
                RefreshStatus();
            };

            headerCard.Controls.Add(statusDotLabel, 0, 0);
            headerCard.Controls.Add(mainStatusLabel, 1, 0);
            headerCard.Controls.Add(toggleBtn, 2, 0);
            headerCard.Controls.Add(restartBtn, 3, 0);
            headerCard.Controls.Add(subStatusLabel, 0, 1);
            headerCard.SetColumnSpan(subStatusLabel, 4);

            // 2. Three Live Connection Cards
            TableLayoutPanel grid = new TableLayoutPanel
            {
                AutoSize = true,
                Dock = DockStyle.Fill,
                ColumnCount = 3,
                RowCount = 1,
                Margin = new Padding(0, 0, 0, 10)
            };
            grid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 33.33f));
            grid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 33.33f));
            grid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 33.34f));

            grid.Controls.Add(CreateMetricCard("云端服务器", out cloudValLabel, new Padding(0, 0, 4, 0)), 0, 0);
            grid.Controls.Add(CreateMetricCard("Codex", out codexValLabel, new Padding(2, 0, 2, 0)), 1, 0);
            grid.Controls.Add(CreateMetricCard("Antigravity", out agyValLabel, new Padding(4, 0, 0, 0)), 2, 0);

            // 3. Action Buttons Row
            TableLayoutPanel actionRow = new TableLayoutPanel
            {
                AutoSize = true,
                Dock = DockStyle.Fill,
                ColumnCount = 3,
                RowCount = 1,
                Margin = new Padding(0, 0, 0, 8)
            };
            actionRow.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 40f));
            actionRow.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 30f));
            actionRow.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 30f));

            Button openWebBtn = CreateFlatButton("打开云端控制台", Color.FromArgb(37, 99, 190), Color.White);
            openWebBtn.Margin = new Padding(0, 0, 8, 0);
            openWebBtn.Click += (s, e) => OpenUrl(cloudWebUrl);

            Button openDirBtn = CreateFlatButton("项目目录", Color.FromArgb(30, 41, 59), Color.FromArgb(203, 213, 225));
            openDirBtn.Margin = new Padding(0, 0, 8, 0);
            openDirBtn.Click += (s, e) => OpenUrl(baseDir);

            Button quitAllBtn = CreateFlatButton("停止并退出", Color.FromArgb(127, 29, 29), Color.FromArgb(254, 202, 202));
            quitAllBtn.Margin = new Padding(0);
            quitAllBtn.Click += (s, e) => ExitApplication(true);

            actionRow.Controls.Add(openWebBtn);
            actionRow.Controls.Add(openDirBtn);
            actionRow.Controls.Add(quitAllBtn);

            // 4. Live Log Box
            logBox = new TextBox
            {
                Dock = DockStyle.Fill,
                Multiline = true,
                ReadOnly = true,
                ScrollBars = ScrollBars.Vertical,
                BackColor = Color.FromArgb(9, 13, 20),
                ForeColor = Color.FromArgb(148, 163, 184),
                BorderStyle = BorderStyle.FixedSingle,
                Font = new Font("Consolas", 8.8f, FontStyle.Regular),
                Margin = new Padding(0, 0, 0, 8)
            };

            // 5. Footer Bar
            minimizeToTrayCheck = new CheckBox
            {
                Text = "关闭窗口时最小化，保持后台连接",
                Checked = false,
                AutoSize = true,
                ForeColor = Color.FromArgb(148, 163, 184),
                Font = new Font("Microsoft YaHei UI", 8.5f),
                Margin = new Padding(0),
                Anchor = AnchorStyles.Left
            };

            root.Controls.Add(headerCard, 0, 0);
            root.Controls.Add(grid, 0, 1);
            root.Controls.Add(actionRow, 0, 2);
            root.Controls.Add(new Label { Text = "运行日志", AutoSize = true, Margin = new Padding(0, 2, 0, 4) }, 0, 3);
            root.Controls.Add(logBox, 0, 4);
            root.Controls.Add(minimizeToTrayCheck, 0, 5);

            this.Controls.Add(root);
            ResumeLayout(true);

            this.FormClosing += (s, e) =>
            {
                if (!allowRealExit && e.CloseReason == CloseReason.UserClosing && minimizeToTrayCheck.Checked)
                {
                    e.Cancel = true;
                    this.WindowState = FormWindowState.Minimized;
                    return;
                }
                // If user closes window without minimize-to-tray checked, ask or stop cleanly
                if (!allowRealExit && e.CloseReason == CloseReason.UserClosing && GetRunningDaemonPid() > 0)
                {
                    DialogResult dr = MessageBox.Show(
                        this,
                        "关闭窗口时是否同时停止本地监控连接？\n\n• 点击【是】：彻底停止服务并退出\n• 点击【否】：仅最小化窗口保持后台运行\n• 点击【取消】：返回",
                        "AI Online 本地助手",
                        MessageBoxButtons.YesNoCancel,
                        MessageBoxIcon.Question
                    );
                    if (dr == DialogResult.Cancel)
                    {
                        e.Cancel = true;
                        return;
                    }
                    if (dr == DialogResult.No)
                    {
                        e.Cancel = true;
                        this.WindowState = FormWindowState.Minimized;
                        return;
                    }
                    if (!StopDaemon()) { e.Cancel = true; return; }
                }
                CleanupTray();
            };
        }

        private void SetMinimumWindowSize()
        {
            MinimumSize = SizeFromClientSize(new Size(LogicalToDeviceUnits(350), LogicalToDeviceUnits(295)));
        }

        protected override void OnLoad(EventArgs e)
        {
            base.OnLoad(e);
            SetMinimumWindowSize();
            Rectangle area = Screen.FromControl(this).WorkingArea;
            if (Width > area.Width || Height > area.Height)
            {
                Size = new Size(Math.Min(Width, area.Width), Math.Min(Height, area.Height));
                CenterToScreen();
            }
        }

        protected override void OnDpiChanged(DpiChangedEventArgs e)
        {
            base.OnDpiChanged(e);
            SetMinimumWindowSize();
        }

        private TableLayoutPanel CreateMetricCard(string title, out Label valueLabel, Padding margin)
        {
            TableLayoutPanel p = new TableLayoutPanel
            {
                AutoSize = true,
                ColumnCount = 1,
                RowCount = 2,
                Dock = DockStyle.Fill,
                BackColor = Color.FromArgb(17, 24, 39),
                Padding = new Padding(10),
                Margin = margin
            };
            Label t = new Label
            {
                Text = title,
                ForeColor = Color.FromArgb(148, 163, 184),
                Font = new Font("Microsoft YaHei UI", 8.5f),
                AutoSize = true,
                Margin = new Padding(0, 0, 0, 4)
            };
            valueLabel = new Label
            {
                Text = "--",
                ForeColor = Color.FromArgb(241, 245, 249),
                Font = new Font("Microsoft YaHei UI", 10f, FontStyle.Bold),
                AutoSize = true,
                Margin = new Padding(0)
            };
            p.Controls.Add(t);
            p.Controls.Add(valueLabel);
            return p;
        }

        private Button CreateFlatButton(string text, Color bg, Color fg)
        {
            Button b = new Button
            {
                Text = text,
                Dock = DockStyle.Fill,
                AutoSize = true,
                AutoSizeMode = AutoSizeMode.GrowAndShrink,
                Padding = new Padding(5, 3, 5, 3),
                Margin = new Padding(0),
                FlatStyle = FlatStyle.Flat,
                BackColor = bg,
                ForeColor = fg,
                Cursor = Cursors.Hand,
                Font = new Font("Microsoft YaHei UI", 9f, FontStyle.Bold)
            };
            b.FlatAppearance.BorderSize = 0;
            return b;
        }

        private void BuildTray()
        {
            trayMenu = new ContextMenuStrip();
            trayMenu.Items.Add("🪟 显示主窗口", null, (s, e) => RestoreWindow());
            trayMenu.Items.Add("🌐 打开云端管控网页", null, (s, e) => OpenUrl(cloudWebUrl));
            trayMenu.Items.Add(new ToolStripSeparator());
            trayMenu.Items.Add("▶ 启动本地服务", null, (s, e) => { StartDaemon(); RefreshStatus(); });
            trayMenu.Items.Add("⏹ 停止本地服务", null, (s, e) => { StopDaemon(); RefreshStatus(); });
            trayMenu.Items.Add(new ToolStripSeparator());
            trayMenu.Items.Add("❌ 彻底停止并退出", null, (s, e) => ExitApplication(true));

            trayIcon = new NotifyIcon
            {
                Icon = iconStopped,
                Text = "AI Online 本地助手 - 已停止",
                ContextMenuStrip = trayMenu,
                Visible = true
            };
            trayIcon.DoubleClick += (s, e) => RestoreWindow();
        }

        private void RestoreWindow()
        {
            this.Show();
            if (this.WindowState == FormWindowState.Minimized)
            {
                this.WindowState = FormWindowState.Normal;
            }
            this.Activate();
        }

        private void ExitApplication(bool stopService)
        {
            if (stopService && !StopDaemon()) return;
            allowRealExit = true;
            CleanupTray();
            Application.Exit();
        }

        private void CleanupTray()
        {
            if (trayIcon != null)
            {
                trayIcon.Visible = false;
                trayIcon.Dispose();
                trayIcon = null;
            }
        }

        private void OpenUrl(string target)
        {
            try
            {
                Process.Start(new ProcessStartInfo(target) { UseShellExecute = true });
            }
            catch { }
        }

        private int GetRunningDaemonPid()
        {
            if (managedProc != null)
            {
                try
                {
                    if (!managedProc.HasExited) return managedProc.Id;
                }
                catch { }
            }
            try
            {
                if (File.Exists(lockPath))
                {
                    var info = DaemonProcess.ReadLock(lockPath);
                    if (verifiedDaemon != null && verifiedDaemon.Id == info.pid && !verifiedDaemon.HasExited &&
                        DaemonProcess.MatchesStart(verifiedDaemon, info)) return info.pid;
                    if (verifiedDaemon != null) { verifiedDaemon.Dispose(); verifiedDaemon = null; }
                    using (Process probe = Process.GetProcessById(info.pid))
                    {
                        if (DaemonProcess.MatchesStart(probe, info) && DaemonProcess.MatchesCommand(info.pid, info, agentScript))
                        {
                            verifiedDaemon = Process.GetProcessById(info.pid);
                            return info.pid;
                        }
                    }
                }
            }
            catch { }
            return -1;
        }

        private void ToggleDaemon()
        {
            if (GetRunningDaemonPid() > 0)
            {
                StopDaemon();
            }
            else
            {
                StartDaemon();
            }
            RefreshStatus();
        }

        private void StartDaemon()
        {
            if (GetRunningDaemonPid() > 0) return;
            if (!File.Exists(agentScript))
            {
                MessageBox.Show("未找到本地守护脚本: " + agentScript, "错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }
            try
            {
                Directory.CreateDirectory(runtimeDir);
                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = nodeExe,
                    Arguments = "\"" + agentScript + "\" run",
                    WorkingDirectory = baseDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden
                };
                managedProc = Process.Start(psi);
                AppendUiLog("已启动本地桥接守护进程 (PID " + managedProc.Id + ")");
            }
            catch (Exception ex)
            {
                MessageBox.Show("启动失败: " + ex.Message, "AI Online", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private bool StopDaemon()
        {
            try
            {
                if (managedProc != null && !managedProc.HasExited && !File.Exists(lockPath))
                    throw new IOException("服务正在启动，请稍后重试");
                if (!DaemonProcess.Stop(lockPath, agentScript))
                    throw new IOException("锁文件与运行进程不匹配，或进程未退出");
                managedProc = null;
                AppendUiLog("已确认本地桥接守护服务停止。");
                return true;
            }
            catch (Exception ex)
            {
                AppendUiLog("无法确认停止：" + ex.Message);
                return false;
            }
        }

        private void AppendUiLog(string msg)
        {
            try
            {
                Directory.CreateDirectory(runtimeDir);
                string line = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " [UI] " + msg + Environment.NewLine;
                File.AppendAllText(logPath, line, Encoding.UTF8);
            }
            catch { }
        }

        private void RefreshStatus()
        {
            int pid = GetRunningDaemonPid();
            bool running = pid > 0;
            bool wsConnected = false;
            bool codexOnline = false;
            bool agyOnline = false;
            bool agyTranscript = false;

            if (running && File.Exists(statusPath))
            {
                try
                {
                    string sJson = File.ReadAllText(statusPath, Encoding.UTF8);
                    wsConnected = ParseJsonBool(sJson, "wsConnected");
                    codexOnline = ParseJsonBool(sJson, "codexOnline");
                    agyOnline = ParseJsonBool(sJson, "agyOnline");
                    agyTranscript = ParseJsonBool(sJson, "agyTranscriptOnly");
                }
                catch { }
            }

            if (!running)
            {
                SetVisualMode("stopped", "服务已停止", "启动服务后将恢复监控同步");
                toggleBtn.Text = "启动服务";
                toggleBtn.BackColor = Color.FromArgb(16, 120, 88);

                SetMetric(cloudValLabel, "○ 已断开", Color.FromArgb(100, 116, 139));
                SetMetric(codexValLabel, "○ 已停止", Color.FromArgb(100, 116, 139));
                SetMetric(agyValLabel, "○ 已停止", Color.FromArgb(100, 116, 139));
            }
            else if (wsConnected)
            {
                SetVisualMode("online", "云端已连接", "PID: " + pid + "  ·  服务器: " + new Uri(cloudWebUrl).Authority);
                toggleBtn.Text = "停止服务";
                toggleBtn.BackColor = Color.FromArgb(220, 38, 38);

                SetMetric(cloudValLabel, "● 在线同步", Color.FromArgb(52, 211, 153));
                SetMetric(codexValLabel, codexOnline ? "● 运行中" : "○ 连接中", codexOnline ? Color.FromArgb(129, 140, 248) : Color.FromArgb(245, 158, 11));
                if (agyOnline)
                    SetMetric(agyValLabel, "● LS 已连接", Color.FromArgb(52, 211, 153));
                else if (agyTranscript)
                    SetMetric(agyValLabel, "● 日志模式", Color.FromArgb(245, 158, 11));
                else
                    SetMetric(agyValLabel, "○ 待连接", Color.FromArgb(148, 163, 184));
            }
            else
            {
                SetVisualMode("connecting", "正在连接云端", "PID: " + pid + "  ·  自动重连 " + new Uri(cloudWebUrl).Authority);
                toggleBtn.Text = "停止服务";
                toggleBtn.BackColor = Color.FromArgb(220, 38, 38);

                SetMetric(cloudValLabel, "● 连接中...", Color.FromArgb(245, 158, 11));
                SetMetric(codexValLabel, codexOnline ? "● 运行中" : "○ 初始化", codexOnline ? Color.FromArgb(129, 140, 248) : Color.FromArgb(148, 163, 184));
                SetMetric(agyValLabel, agyOnline ? "● LS 已连接" : "○ 初始化", agyOnline ? Color.FromArgb(52, 211, 153) : Color.FromArgb(148, 163, 184));
            }

            RefreshLogs();
        }

        private void SetVisualMode(string mode, string mainText, string subText)
        {
            mainStatusLabel.Text = mainText;
            subStatusLabel.Text = subText;

            if (currentVisualState == mode) return;
            currentVisualState = mode;

            if (mode == "online")
            {
                statusDotLabel.ForeColor = Color.FromArgb(16, 185, 129);
                this.Icon = iconOnline;
                this.Text = "🟢 在线 · AI Online 本地助手";
                if (trayIcon != null)
                {
                    trayIcon.Icon = iconOnline;
                    trayIcon.Text = "AI Online 本地助手 - 云端已连接";
                }
            }
            else if (mode == "connecting")
            {
                statusDotLabel.ForeColor = Color.FromArgb(245, 158, 11);
                this.Icon = iconConnecting;
                this.Text = "🟡 连接中 · AI Online 本地助手";
                if (trayIcon != null)
                {
                    trayIcon.Icon = iconConnecting;
                    trayIcon.Text = "AI Online 本地助手 - 正在连接云端";
                }
            }
            else
            {
                statusDotLabel.ForeColor = Color.FromArgb(100, 116, 139);
                this.Icon = iconStopped;
                this.Text = "⚪ 已停止 · AI Online 本地助手";
                if (trayIcon != null)
                {
                    trayIcon.Icon = iconStopped;
                    trayIcon.Text = "AI Online 本地助手 - 已停止";
                }
            }
        }

        private static void SetMetric(Label lbl, string text, Color color)
        {
            if (lbl.Text != text) lbl.Text = text;
            if (lbl.ForeColor != color) lbl.ForeColor = color;
        }

        private async void RefreshLogs()
        {
            if (readingLogs) return;
            readingLogs = true;
            try
            {
                string snap = await Task.Run(() => logTail.ReadChanges());
                if (snap != null && !IsDisposed && !Disposing && snap != logBox.Text)
                {
                    logBox.Text = snap;
                    logBox.SelectionStart = logBox.Text.Length;
                    logBox.ScrollToCaret();
                }
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            finally { readingLogs = false; }
        }

        private static bool ParseJsonBool(string json, string key)
        {
            Match m = Regex.Match(json, "\"" + Regex.Escape(key) + "\"\\s*:\\s*(true|false)", RegexOptions.IgnoreCase);
            return m.Success && string.Equals(m.Groups[1].Value, "true", StringComparison.OrdinalIgnoreCase);
        }
    }

    internal static class Program
    {
        [STAThread]
        private static void Main(string[] args)
        {
            if (args.Length == 1 && (args[0] == "--stop-agent" || args[0] == "--check-agent"))
            {
                string dir = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "agent");
                string file = Path.Combine(dir, ".runtime", "ai_online_agent.lock");
                string script = Path.Combine(dir, "index.mjs");
                try
                {
                    if (args[0] == "--stop-agent")
                        Environment.ExitCode = DaemonProcess.Stop(file, script) ? 0 : 2;
                    else
                    {
                        var info = DaemonProcess.ReadLock(file);
                        using (Process target = Process.GetProcessById(info.pid))
                            Environment.ExitCode = DaemonProcess.MatchesStart(target, info)
                                && DaemonProcess.MatchesCommand(info.pid, info, script) ? 0 : 3;
                    }
                }
                catch (ArgumentException) { Environment.ExitCode = 3; }
                catch (Exception) { Environment.ExitCode = 2; }
                return;
            }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            bool createdNew;
            using (Mutex mutex = new Mutex(true, "Local\\AIOnlineControlDesktopAppMutex", out createdNew))
            {
                if (!createdNew)
                {
                    MessageBox.Show("AI Online 本地助手已经在运行中，请查看任务栏或右下角系统托盘。", "AI Online 本地助手", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return;
                }

                Application.Run(new MainForm());
            }
        }
    }
}
