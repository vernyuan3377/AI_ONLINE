# AI Online · Codex & Antigravity 远程监控与对话中控台

AI Online 采用 [MIT 许可证](LICENSE) 开源。使用和分发本项目时，请保留版权声明和许可证全文。Codex、Antigravity 及第三方依赖仍适用各自的许可和服务条款。

这是一套由 **云端 Web 中控台 (`server/`)**、**Windows 本地守护桥接端 (`agent/`)** 与 **桌面托盘助手 (`AIOnlineControl.exe`)** 组成的远程监控与会话控制系统，支持在电脑或手机浏览器中实时监控 **OpenAI Codex** 与 **Google Antigravity** 的额度消耗、对话流与代码/安全审核，并远程控制执行全流程。

> 📘 完整架构说明、接口清单、安全配置与排障手册请参阅：**[docs/HANDOVER.md](docs/HANDOVER.md)**

---

## 一、核心功能一览

- **多账户与审批** 每个账户独立绑定一台电脑和 Agent。登录页可申请新账户，管理员在「用量面板 → 管理账户与资源」批准申请、查看实际用量、设置限额或停用账户。
- **双应用实时用量监测**：实时读取 Codex 套餐档位、主/次窗口限额与 7 日日柱图；统计 Antigravity 5h / 24h / 7d 窗口 Token 消耗与模型占比。
- **完整远程对话控制**：支持统一会话列表筛选/搜索、实时流式输出与思考过程查看、图片附件双向收发与灯箱预览、新建对话、追问/实时引导（`turn/steer`）、中断、重命名、置顶/星标、归档与删除。
- **正在执行**会话显示在列表顶部。打开后可以跟踪 Codex 当前阶段、运行时间、已输出的消息和折叠的执行记录。桌面无需选中该会话，网页会在 Codex 写入记录后同步，未写入的内容暂时看不到。
- **任务中心**汇总两个引擎的待审批、待回答、暂停队列、异常、运行中、完成未读和空闲会话。点击任务可直接进入聊天。
- **任务和审批提醒**默认在网页内显示。可在 ⚙️ 中分别开关任务结束与人工待处理提醒，按设备开启和测试系统推送。iPhone 请将网页添加到主屏幕，再从主屏幕打开并授权。系统通知不显示对话标题、代码或命令。
- **代码批注**进入「审核 → 工作区改动 Diff」，点选起始行并选择结束行。可编辑或删除单条批注，再将多条意见一次发送给 AI。发送前会重读 Git Diff，若原代码变化则停止发送。聊天中的「批注这次变更」使用历史记录，界面会明确标注。
- **排队与引导** 在 Agent 能跟踪的运行回合中，点击「立即引导」介入当前任务，或点「排队」等当前任务成功后再执行。展开队列可编辑、上移或取消，失败、中断或结果不明时需核对后继续。
- **桌面原会话** 网页按会话 ID 发送，电脑无需选中该会话。显示「桌面待命」时点「交给桌面」，运行中点「排入下一轮」。两者都使用原生队列，沿用桌面模型和权限。桌面取走消息可能需要几秒，展开「桌面原会话」可查看或撤回仍在等待的网页消息。桌面释放会话后，网页可点「发送」直接恢复同一会话。
- **官方 Remote** 在桌面原会话里点「官方 Remote」，核对电脑、项目和标题。首次配对请在电脑旁展开「首次连接或更换手机」，点「在电脑打开配对设置」并确认。用手机扫描电脑显示的二维码，在相同账号和工作区完成验证。此后在手机 ChatGPT 的 Codex 或 Remote 里打开原会话，发送即时引导或处理审批。中断以客户端实际提供的停止按钮为准。面板可复制文字草稿，需自行粘贴发送。AI Online 网页没有官方远程控制权限。
- **自动保存和恢复** 浏览器按会话保存未发送的文字与图片。发送失败保留草稿，网络超时时可核对回执。重连后自动拉取当前会话并补齐结果。
- **审核与变更中心 (`🛡️ 审核`)**：
  - 还原与实时同步 Codex **Guardian AI 安全自动审核**明细、支持人工待批卡片与 `requestUserInput` 交互回答；
  - 展示 Antigravity **方案/文档产物（Artifacts）**全文及 `ask_question` 待确认项；
  - 查看当前工作区实时 **Git Diff**，并支持一键发起 Codex 原生 `/review` 代码审查。
- **四档权限即时切换 & 会话级同类自动放行**：
  - 支持在网页输入框上方一键切换 `Ask for approval` / `Approve for me` / `Full access` / `never`；
  - 审批卡片支持 **「🔓 本会话同类均允许」**，顶部绿色规则栏实时显示自动放行次数并可随时撤销。

---

## 二、统一工程目录结构

```text
AI_ONLINE\
├── AIOnlineControl.exe        # Windows 桌面管控工具（双击启动，支持固定到任务栏）
├── README.md                  # 本说明文件
├── .gitignore                 # 忽略运行时锁、日志及敏感配置文件
├── agent\                     # Windows 本地 Node.js 守护桥接端
│   ├── index.mjs              # 守护入口、单实例锁、WS 长连与 RPC 调度
│   ├── codex-bridge.mjs       # Codex app-server 协议桥接与 Guardian/Git Diff 解析
│   ├── desktop-sessions.mjs   # 桌面会话状态识别与原生队列
│   ├── agy-bridge.mjs         # Antigravity LS / transcript / Artifacts / agentapi 桥接
│   └── config.example.json    # 本地配置模板（实际运行读取 agent/config.json）
├── server\                    # 云端 Web 服务与前端页面
│   ├── app.py                 # Python aiohttp 服务（HTTPS 443 + SQLite + 会话级自动放行）
│   ├── accounts.py            # 注册、审批、登录与独立电脑绑定
│   ├── resources.py           # 缓存配额与按月中转流量
│   ├── requirements.txt       # Python 依赖列表
│   ├── ai-online-hub.service  # systemd 服务单元定义
│   └── static\                # index.html / style.css / app.js
├── desktop\                   # Windows 桌面管控工具源码与编译脚本
│   ├── Program.cs             # WinForms 托盘与状态面板源码
│   └── build-desktop.cmd      # 一键编译生成根目录 AIOnlineControl.exe
├── scripts\                   # 日常运维与云端部署脚本
│   ├── start-agent.cmd        # 打开桌面管控工具
│   ├── stop-agent.cmd         # 停止本地守护进程
│   ├── status-agent.cmd       # 查询本地守护与双桥接状态
│   ├── start-daemon-silent.vbs# 无黑框静默拉起辅助脚本
│   ├── restart-agent.ps1      # 校验并停止本工程的守护端，再后台拉起
│   ├── deploy-server.py       # 打包 server/ 并热部署到云服务器（保留 data/）
│   ├── package-agent.py       # 为新电脑打包，不包含本机配置和运行数据
│   └── sidecar.example.json   # Antigravity Sidecar 注册模板
└── docs\
    └── HANDOVER.md            # 总体工程交接与运维手册
```

---

## 三、快速使用与运维入口

仓库提供源码、构建脚本和示例配置。**首次使用**请先运行 `desktop\build-desktop.cmd` 生成 `AIOnlineControl.exe`。连接已部署的服务时，请向管理员获取控制台地址，登录后下载本账户的 `agent/config.json`。示例域名 `hub.example.com` 仅作占位。

自行部署前请参阅 [部署说明](docs/HANDOVER.md)，设置环境变量 `AI_HUB_SSH_TARGET`（SSH 目标）和 `AI_HUB_PUBLIC_HOST`（证书对应的 IPv4 地址或主机名，不含协议及端口）。使用自定义 Codex 数据目录时设置 `CODEX_HOME`。不要提交真实配置、密钥、运行记录或数据库。

- **云端管控网页**：`https://hub.example.com`
  - 升级后用 `admin` 和原网页密码重新登录。原电脑、历史记录、缓存和设置归管理员，无需重新绑定。备份时保留完整的云端 `data/`，包括 `accounts.db` 和各账户数据。
  - 新用户在登录页点「申请新账户」。管理员在「用量面板 → 管理账户与资源」设定限额并批准。用户登录后在「设置 → 绑定电脑」下载自己的 `agent/config.json`。请勿分享已配置的工程目录。
  - 执行 `python scripts/package-agent.py` 生成可分发的 `dist/AI-Online-Agent-Windows.zip`。参阅[新电脑接入说明](docs/AGENT_SETUP.md)。
- **启动/管理本地服务**：直接双击 `AIOnlineControl.exe` 或运行 [scripts/start-agent.cmd](scripts/start-agent.cmd)；命令行查询与停止可使用 [scripts/status-agent.cmd](scripts/status-agent.cmd) / [scripts/stop-agent.cmd](scripts/stop-agent.cmd)。
- **云端服务热更新**（不中断本地守护进程与在跑任务）：
  ```powershell
  python scripts\deploy-server.py
  ```
- **桌面端显示与构建**：桌面助手使用 .NET Framework 4.8。请将 `AIOnlineControl.exe.config` 与 EXE 放在同一目录，以启用跨显示器 DPI 缩放。重编译时退出桌面助手，再运行 `desktop\build-desktop.cmd`。可运行 `desktop\tests\check-layout.ps1` 检查各显示器上的窗口布局。
