# AI Online 总体工程交接文档 (`HANDOVER.md`)

> 适用范围为 `AI_ONLINE` 工程
>
> 文档定位：面向后续研发与运维接手人员的系统架构、模块设计、接口契约、部署运维与已知边界说明。

---

## 1. 项目背景与核心能力总览

**AI Online** 是一套轻量级**云端中继管控面 + Windows 本地常驻守护桥接端 + 桌面可视化托盘工具**，用于在手机端或任意外部浏览器中，实时监测并远程控制本机运行的 **OpenAI Codex** 与 **Google Antigravity**。

### 核心能力清单
1. **双引擎实时用量监控**：
   - **OpenAI Codex**：通过 `codex app-server` 获取套餐类型、主/次滚动限额窗口（如 5h / 7d 已用百分比与重置倒计时）、今日/累计/单日峰值 Token 及近 7 日日趋势柱状图。
   - **Google Antigravity**：扫描本地对话日志与 `ConversationService` 接口，统计 5 小时、24 小时及 7 天窗口内的输入、缓存读取与输出 Token，按模型聚合消耗，并对照网页可配置预算参考条展示水位。
2. **远程会话管理与实时交互**：
   - 统一会话列表支持平台筛选（`全部 / Codex / Antigravity`）、关键词搜索、已归档开关、待审核红点提示（`🔔 待审核`）及运行状态指示。
   - 支持新建远程对话（指定工作目录、沙箱/权限模式、模型与附图）、追问与运行中实时引导（`turn/steer`）、中断当前回合、重命名、置顶/星标（Antigravity）、归档与删除。
   - 完整双向图片能力：网页附图上传/粘贴/拖拽、自动识别会话产物及消息内本地图片并经 `/api/media` 安全代理预览与大图灯箱查看。
   - 深度适配手机浏览器与 iOS 虚拟键盘（`visualViewport` 动态视口、底部 Tab 栏与原生返回手势）。
3. **审核与变更中心（Review Center）**：
   - **Codex Guardian AI 安全自动审核回溯与实时同步**：解析本地 `state_5.sqlite`（`thread_source = 'guardian_review'`）及关联 rollout 日志，并合并实时 `item/guardianApprovalReview/started|completed` 通知，按对话回合内嵌折叠审核卡片。
   - **实时人工待审批与提问交互**：覆盖 Codex 命令执行、文件变更 Diff、附加目录/网络沙箱权限、MCP 授权、`requestUserInput` 问答，以及 Antigravity `ask_question` 和 `requestFeedback` 方案产物审阅。
   - **工作区代码改动与原生代码审查**：支持直接拉取会话所在 Git 仓库状态与高亮 `git diff`，以及远程一键发起 Codex 原生 `/review`（未提交改动 / 对比基准分支 / 自定义审查指令）。
4. **四档权限即时切换与会话级同类免审**：
   - 聊天输入框上方提供对齐 Codex 官方的四档权限切换（`on-request` / `guardian` / `full-access` / `never`），切换后通过 `thread/settings/update` 即时生效。
   - 云端 Hub 内置会话级同类请求自动放行规则引擎（`session_approval_rules`），点击审批卡片上的 **「🔓 本会话同类均允许」** 后，同一会话内后续同类请求（如 `writeStdin` 向已开启外部终端/SSH 发送指令）由云端自动回复 `accept`，顶部绿色规则栏 `#sessionRulesBar` 实时展示放行次数并支持单条或一键全部撤销。
5. **Windows 原生桌面托盘助手 (`AIOnlineControl.exe`)**：
   - 基于 .NET Framework 4.8 WinForms。根目录的 `AIOnlineControl.exe.config` 与 EXE 配套启用逐显示器 DPI 缩放。任务栏与系统托盘图标显示服务连接状态，主窗口支持启停守护进程、重启、打开云端控制台及查看滚动日志。

---

## 2. 系统总体架构与数据流

```mermaid
flowchart LR
    Browser["浏览器 / 手机 Web UI<br/>(server/static/*)"] <-->|"HTTPS API + WSS /ws/ui"| Hub["云端 Web 中控台<br/>hub.example.com:443<br/>(Python aiohttp + SQLite)"]
    Hub <-->|"WebSocket /ws/agent<br/>(Token 鉴权 + JSON RPC)"| Agent["Windows 本地守护桥接端<br/>(Node.js agent/index.mjs)"]
    Desktop["AIOnlineControl.exe<br/>(WinForms 托盘管控端)"] -.->|"启停 PID / 读取状态与日志<br/>(agent/.runtime/*)"| Agent
    Agent <-->|"stdio JSON-RPC 2.0<br/>codex app-server"| Codex["OpenAI Codex<br/>(rollout JSONL + state_5.sqlite)"]
    Agent <-->|"HTTP ConversationService<br/>+ agentapi CLI + brain 目录"| Agy["Google Antigravity<br/>(Language Server + transcript.jsonl)"]
```

### 控制流与状态同步机制
1. **上行遥测**：本地 `agent/index.mjs` 按 `pollIntervalMs`（默认 `8000ms`）定时轮询 `CodexBridge` 与 `AntigravityBridge`，遇流式输出、回合结束或新审批请求时防抖（`280ms`）推送 `snapshot`、`stream_event` 或 `conversation_detail_push` 至云端 Hub，Hub 经 `/ws/ui` 广播至全部已登录浏览器。
2. **下行控制**：浏览器发起动作请求到 `/api/rpc`，Hub 校验登录态后通过 `/ws/agent` 转发 `rpc_request` 给本地守护端执行并返回结果（部分规则/拦截逻辑如 `set_session_approval_rule` 与同类自动放行直接在云端 Hub 处理）。
3. **离线容错** 每个账户的 `hub.db` 保存最新快照、已缓存的会话详情、会话放行规则和 14 天用量记录。电脑离线时仍可查看已缓存的内容。

---

## 3. 统一工程目录结构与核心文件清单

```text
AI_ONLINE\
├── AIOnlineControl.exe              # 编译好的 Windows 桌面管控工具（直接双击运行）
├── README.md                        # 工程快速上手与日常使用说明
├── .gitignore                       # Git 忽略规则（排除敏感配置、运行时锁与缓存）
├── agent\                           # Windows 本地守护桥接端（Node.js v24 原生 ESM，零 npm 依赖）
│   ├── index.mjs                    # 守护主程序：CLI(start/stop/status/run)、单实例锁、WS 重连、RPC 路由与媒体代理
│   ├── codex-bridge.mjs             # Codex 桥接：app-server JSON-RPC、写锁冲突自动 fork、Guardian 审计解析、/review 与 Git Diff
│   ├── agy-bridge.mjs               # Antigravity 桥接：LS HTTP 服务、transcript 扫描、Artifacts/ask_question 解析、agentapi 发信
│   ├── config.example.json          # 本地配置文件模板
│   ├── config.json                  # [敏感·不入库] 真实云端 WSS 地址与 agentToken
│   └── .runtime\                    # [运行时·不入库] 锁文件、状态快照、日志、图片上传及提取缓存
├── server\                          # 云端中继服务端与前端静态资源
│   ├── app.py                       # Python aiohttp 服务：鉴权、SQLite 持久化、媒体代理、RPC 转发与会话级自动放行引擎
│   ├── requirements.txt             # Python 依赖声明（aiohttp>=3.9.0,<4.0.0）
│   ├── ai-online-hub.service        # Linux systemd 服务单元配置（HTTPS 443, MemoryMax=240M）
│   └── static\
│       ├── index.html               # 单页应用骨架（含登录页、监控卡片、会话区、审核中心模态框与权限菜单）
│       ├── style.css                # 暗色响应式样式表（含移动端 Tab、Diff 高亮、Guardian/Artifact 卡片、规则栏）
│       └── app.js                   # 前端交互逻辑（WS 同步、流式渲染、审批交互、审核中心 3 Tab 与规则管理）
├── desktop\                         # 桌面端 GUI 源码与构建脚本
│   ├── Program.cs                   # WinForms 桌面工具完整源码（单实例互斥、动态图标生成、进程树启停与日志视图）
│   └── build-desktop.cmd            # 使用 .NET Framework csc.exe 重编译 AIOnlineControl.exe 的脚本
├── scripts\                         # 运维、部署与后台托管脚本集
│   ├── start-agent.cmd              # 启动桌面可视化管控助手
│   ├── stop-agent.cmd               # 停止后台守护进程
│   ├── status-agent.cmd             # 查看守护进程与双桥接在线状态
│   ├── start-daemon-silent.vbs      # 无黑框静默拉起守护进程辅助脚本
│   ├── restart-agent.ps1            # 校验锁文件与 Windows 进程身份，停止本工程的守护端后再启动
│   ├── deploy-server.py             # 打包 server/ 并通过 SSH 部署至云端服务器、校验服务与健康接口
│   └── sidecar.example.json         # Antigravity Sidecar 自动拉起配置模板
└── docs\
    └── HANDOVER.md                  # 本文档（总体工程架构与运维交接手册）
```

---

## 4. 各子系统技术设计要点

### 4.1 云端服务 (`server/app.py`)
- **鉴权与会话管理**：
  - `server/accounts.py` 管理注册申请、账户、登录会话和电脑绑定。14 天有效的随机会话凭据通过 Secure、HttpOnly Cookie 发送，服务端保存摘要。退出、停用和重置密码会撤销相应登录。旧版登录凭据在升级后失效。
  - 用户名和密码提交后先进入待审批列表。只有管理员能在「用量面板 → 管理账户与资源」拒绝或批准申请，也可以直接创建普通账户。未获批准的申请无法登录、访问数据或绑定电脑。
  - 登录接口 `/api/auth/login` 按来源 IP 做限流保护（60 秒内最多失败 10 次）。
  - 本地 Agent 通过 TLS 上的首帧 authenticate 或 Bearer 头连接 `/ws/agent`。同一账户的第二条连接会顶替旧连接。更换绑定需验证当前密码，会撤销原密钥并断开原电脑。停用账户保留数据，重置密码保留电脑绑定。
- **SQLite 存储与隔离**
  - `data/accounts.db` 保存账户和申请、密码哈希、连接密钥摘要、登录会话、资源限额和实际用量。网页按登录凭据、Agent 按专属密钥定位账户。客户端提供的账户 ID 仅供一致性检查或管理员执行管理操作。
  - 管理员沿用 `data/hub.db`、`data/media_cache/`。普通账户在 `data/accounts/<随机账户ID>/` 下使用独立的数据库和图片目录。管理面板提供资源数据和连接状态。多人共用一台浏览器时请分开浏览器配置文件，避免他人通过本地存储访问草稿。
  - 每个 `hub.db` 的 `kv_store` 保存设置、快照、电脑状态、放行规则等。原 `conversation_cache` 迁入 `cached_conversations` 表，会话正文按需读取。
  - `usage_history`：每 5 分钟采样记录一次 Codex 5h/7d 百分比与 Antigravity 5h/7d Token，自动清理超过 14 天的数据。
- **媒体代理 (`/api/media`)**：
  - 先查询本账户的图片缓存。未命中时通过 RPC `read_media` 从对应电脑读取允许的图片。
- **资源用量与限制**
  - 管理员可在审批时设置限额，也可展开任意账户的「调整资源限额」。图片默认 64 MiB，上限 4096 MiB。会话正文默认 12 MiB、40 条，上限 32 MiB、500 条。月中转默认不限，可设到 1048576 MiB。
  - 图片按缓存文件大小统计，会话按序列化后的 UTF-8 字节数和条数统计。设为 0 会关闭相应缓存。下调限额时优先清理较旧的云端缓存，原电脑文件和会话不受影响。页面显示的是缓存内容用量，数据库文件及索引可能另占空间。
  - 中转按 Agent 与 Hub 双向业务 JSON 的 UTF-8 字节数计量，包含 Base64 图片，排除鉴权、心跳、TLS 开销与网页读取。流量为 0 表示不限。上线后开始累计，北京时间每月 1 日重置。若额度不足以传递下一条消息，该账户暂停中转，提高限额或跨月后可自动重连。
- **会话级自动放行引擎**：
  - `classify_approval_rule()` 将除 `question` 外的待批项归类为 `writeStdin`、`net:<host>`、`command`、`fileChange`、`permissions`、`elicitation`。
  - 实时快照中匹配规则的请求保留在待批列表并标记 `autoApproving`。Agent 确认后才移除并递增次数。拒绝或超时的请求写入 `manual_approvals`，后续快照及 Hub 重启均保留人工处理状态，直至该请求消失。
  - 用户选择 `acceptForSession` 时，Hub 向 Agent 提交单次 `accept`，成功后再保存可撤销规则。恢复缓存本身不会发起自动审批。

### 4.2 Web 前端 (`server/static/index.html`, `style.css`, `app.js`)
- **状态与渲染**：纯原生 ES5+/DOM 零构建架构，通过 `/ws/ui` 接收 `init`、`agent_status`、`snapshot`、`settings_updated`、`session_rules_updated`、`stream_event`、`conversation_detail_push`。
- **审核中心 (`#reviewCenterModal`)**：
  - **Tab 1 (`audits`)**：展示当前会话待批项（含命令/网络授权、Diff 预览、`requestUserInput` 选项按钮+自定义回答框）、Antigravity 方案与文档产物全文折叠审阅 + 一键批准/回填修改意见、Codex `/review` 报告，以及完整 Guardian 审核时间线。
  - **Tab 2 (`diff`)**：触发 `get_review_diff`，展示当前工作区 Git 分支、变更文件 chip 与红绿高亮 Diff（最多渲染前 2500 行）。
  - **Tab 3 (`codex_review`)**：面向 Codex 会话，支持 `uncommittedChanges`、`baseBranch`、`custom` 三种范围启动原生 `/review`。
- **权限模式与规则栏**：
  - `#composerApprovalSelect` 实时绑定当前会话的 `permissionMode`，变更即调用 `set_approval_mode`。
  - `#sessionRulesBar` 紧邻 `#convApprovalBox` 上方展示当前会话已开启的自动放行规则 chip，支持单条 `✕` 撤销或 `全部撤销`（`ruleKey: "*"`）。
- **会话执行记录**将连续工具调用及其间的思考摘要合并为一行。点击可查看各步骤，详情刷新时保留展开状态和阅读位置。用户消息、助手答复和待审批项各自显示。
- **缓存控制**通过 `handle_index` 为 `index.html` 设置 `Cache-Control: no-store`。发布 JS 或 CSS 时同步更新页面引用的查询版本号。
- **任务中心和草稿**由侧边栏进入。未读时间戳、草稿文字和未确认的编号保存在此浏览器的 localStorage，图片保存在 IndexedDB，按引擎与会话隔离。共享设备上退出后仍保留草稿，应在离开前自行清除敏感草稿或站点数据。重连及切回前台时重新拉取当前详情。
- **执行详情**由 `agent/tool-result.mjs` 依据调用 ID 合并持久日志与实时事件。参数与结果分别展示，输出最多保留末尾 6000 个字符。没有确定结果时标为未知。
- **通知**由 `server/notifications.py` 根据 Agent 的 `outcome`、待审批项及暂停队列生成 `activity_notice`。仅空闲状态不触发完成通知。自动审批进行中不提醒，失败转人工时再提醒。Hub 记录最近 1024 个事件编号，避免轮询和重连重复提醒。浏览器通过 `static/notifications.js` 管理当前设备偏好与订阅，网页提醒默认打开，系统推送需用户主动授权。iOS 从主屏幕启动，点击通知定位目标会话，审批类打开审核中心。
- **推送运维**使用 aiohttp 与系统的 python3-cryptography。Web Push 采用 RFC 8291 的 aes128gcm 和 RFC 8292 的 VAPID，由根路径 `/sw.js` 接收。Worker 不缓存控制台或 API 内容。订阅限 32 台，服务返回 404/410 后移除，退出登录会注销当前设备的订阅。保护 SQLite 中的 `push_signing_key` 和 `push_devices`，避免输出到日志或替换签名密钥。系统通知只展示引擎和事件类型，密文中含跳转所需的会话编号。推送有效期为 15 分钟，实际交付受设备、浏览器和网络影响。
- **批注**由 `static/annotations.js` 解析统一 Diff 的文件头和变更块，分别跟踪删除前与变更后的行号。点文件统计可定位，批注每次可选同一侧的 1 到 20 行，最多合并 30 条。批注和回执编号按会话及历史记录保存在本机浏览器，包含所选代码，使用共享设备时注意清理站点数据。实时 Diff 提交前核对工作区、分支、文件、行号和片段。历史变更仅核对原记录并要求 AI 先确认当前文件。发送使用已有消息回执和引导协议，不覆盖聊天草稿。

### 4.3 Codex 桥接 (`agent/codex-bridge.mjs`)
- **可执行文件发现顺序 (`resolveCodexCommand`)**：
  1. `%CODEX_HOME%\config.toml` 中明确配置的桌面 `CODEX_CLI_PATH`，须为有效的 `codex.exe` 绝对路径（默认 `CODEX_HOME=%USERPROFILE%\.codex`）
  2. `%CODEX_HOME%\packages\app-server-daemon\current\bin\codex.exe`
  3. `C:\Program Files\WindowsApps\OpenAI.Codex_*\app\resources\codex.exe`
  4. 全局 `@openai/codex` 或 PATH 中的 `codex`
- **模型兼容性** 桌面与托管 CLI 的模型列表可能不同。优先使用桌面配置的版本，重启子进程时清空旧列表。网页直接恢复会话时保留原模型，明确选择的模型优先。OpenAI 提供方使用 ChatGPT 登录且当前模型不在普通列表时，在启动回合前复核完整的 `model/list`。确认不支持时保留网页草稿，不自动更换模型或重发消息。原生排队仍由桌面决定模型。
- **子进程启动与初始化**：以 `codex app-server` 启动并自动探测 Windows 系统代理环境变量（`HTTP_PROXY` / `HTTPS_PROXY`），在 `initialize` 握手中声明 `capabilities: { experimentalApi: true, requiredHumanApproval: true }`。
- **历史解析与完整性维护**：
  - `_parseRolloutJsonl()` 优先解析持久化 `.jsonl` 文件，首次读取末尾最多 12 MiB，保留最近 260 条记录，包括用户消息、助手输出、thinking、工具调用、图片、`exitedReviewMode` 和 `fileChange` Diff。
  - 若 `thread/resume` 因旧 CLI 会话缺少 `ordinal` 报错，`_repairRolloutOrdinals()` 会自动修复并补齐顺序 `ordinal` 后重试。
- **写锁冲突与 Desktop 侧边栏兼容**：
  - 每次回合完成（`turn/completed`）后 1.5 秒自动触发 `thread/unsubscribe`。取消事件订阅后，app-server 仍可能保留空闲会话和写锁。
  - 对已识别的 Codex Desktop 原会话，写锁冲突时保留草稿，禁止自动派生会话及修复正在使用的历史。其他来源的会话保留原有的写锁冲突续接逻辑。

#### 桌面原会话与手机排队

- `agent/codex-activity.mjs` 每约 1.1 秒只读检查未归档桌面会话的最新回合，覆盖常规列表前 50 个会话之外的运行任务。开始和结束推送快照，运行中按文件变化或命令事件推送 `stream_event` 的 `activity`。事件仅包含标识、阶段、时间和版本。桌面消息取决于实际落盘时间，Agent 自管回合保留原有文本流。
- 正在执行的会话排在普通置顶会话之前。网页只为当前可见的聊天请求增量详情。首次读取使用常规详情接口，此后 `get_conversation` 可带上一次的 `after` 版本。收到 `keep` 时，先跳过旧记录开头的 `drop` 条，保留接下来的 `keep` 条，再拼接新记录。版本不符时返回整个窗口。Agent 缓存最多 6 个运行会话，按字节追加读取完整行，结束后清理。重连、回到前台或普通快照轮询会补查详情。
- 增量响应中 `reviewCenter.fromEntries` 为真时，`reuse` 指向上个版本中的原始行号。网页先还原记录，再从合并后的时间线重建审核列表。Guardian 历史按文件缓存偏移量和待匹配的操作，避免重复解析、传输和渲染未展开的审核明细。

- `agent/desktop-sessions.mjs` 只读查询同一 Codex 配置下的 `state_5.sqlite` 和 `thread_history_1.sqlite`。优先使用 `originator = Codex Desktop` 与最新一轮的 `inProgress`。其他进程的 `thread/read` 可能把在跑的回合显示为中断。桌面回合只暴露 `desktop.turnId`，不写入由 Agent 控制的 `activeTurns`。状态库是版本相关的实现细节，升级后需复测。
- 长会话可能出现日志持续增长而 `thread_turns` 停留在早期回合的情况。运行列表、普通快照和发送前校验共用 `agent/desktop-rollout.mjs`。当 `thread_history_projection_state` 的字节位置与文件不符时，核对会话标识、事件序号、时间和桌面写锁。只有桌面仍持有写锁，更新的开始事件才可补报运行状态。首次按块从文件末尾向前找完整的回合事件，此后从上一条完整记录后继续。完成、失败和中断会结束相应状态。只缓存状态和偏移量，不改写 Codex 数据库或日志。
- 桌面是否选中会话不影响目标。Windows 下的空闲原会话通过只读探测 `thread-writer-locks/<id>.lock` 的首字节是否返回 `EBUSY` 判断写锁，不能只凭文件存在判定。再通过 `thread/loaded/list` 排除本桥接进程仍加载的会话。只读检测依赖本机 Codex 实现，版本升级后用双进程测试复核。
- 「桌面待命」用「交给桌面」，运行中用「排入下一轮」。消息和批注走 `enqueue_desktop`。运行时核对 `expectedTurnId`，待命时核对写锁归属和上次回合 `expectedIdleTurnId`。在写入前再核对一次，状态变化时拒绝发送，禁止自动改投。用 `thread/queue/add` 提交到指定线程，只发送文字和已保存的图片，不调用 `thread/resume`、`thread/fork` 或更新模型与权限。消息回执由本机 Delivery 去重。原生 API 无原子回合条件，极短时间内回合仍可能切换。
- 「桌面原会话」通过 `thread/queue/list` 显示最多 20 条。只有本系统存在匹配会话和原生消息编号的成功回执才能通过 `cancel_desktop` 调用 `thread/queue/delete`。已执行的消息无法撤回。回执只确认排队，实际执行由桌面 Codex 决定。若电脑退出、任务失败或消息仍在等待，请在桌面核对队列，不要重复发送。
- 本机 Windows 桌面客户端通过独立 stdio 持有回合。跨进程发送 `turn/steer` 和 `turn/interrupt` 在实测版本中均返回找不到线程。没有转接桌面审批或改变权限。完整远程操作可参阅 [OpenAI Remote 配对说明](https://developers.openai.com/training/walkthroughs/working-on-your-phone)。
- 回归可运行 `node --test tests/activity.test.mjs tests/desktop.test.mjs` 和 `python -m unittest discover -s tests -q`。跨进程测试运行 `node tests/desktop-integration.mjs "<桌面 codex.exe 路径>" "<Agent codex.exe 路径>"`。它使用隔离的临时配置和本机模拟 Responses 服务，校验运行中详情、线程 ID、去重、撤回、回合切换及完成状态。

#### 官方 Remote 入口

- 电脑桌面应用与 Agent 各自启动 stdio app-server。实测只有持有回合的进程在 `thread/loaded/list` 中列出该线程。官方开源的 [Remote 控制器](https://github.com/openai/codex/blob/main/codex-rs/app-server/src/request_processors/remote_control_processor.rs) 负责所在服务的连接和配对。不要调用 Agent 自身的 `remoteControl/enable` 或生成配对码来代替桌面配对。
- 从桌面原会话进入「官方 Remote」。面板显示 AI Online 看到的电脑、项目、会话与回合变化，无法查询手机配对状态。复制只发生在用户点击时，保留文字草稿，不提交指令或附件。回合变化、断线和待核对回执时暂停草稿复制。
- Windows Agent 通过 `agentInfo.canOpenRemoteSettings` 声明支持打开设置。登录后的用户在电脑旁确认后，`open_remote_settings` 检查目标进程和会话，只调用官方[固定设置链接](https://learn.chatgpt.com/docs/reference/commands) `codex://settings/connections/computer`。桌面窗口可能切至前台。30 秒内不会重复拉起，接口不接受自定义链接或命令，不接触二维码、验证码或登录令牌。成功回执仅代表 Windows 接受了打开请求。
- 手机按 [OpenAI 连接步骤](https://learn.chatgpt.com/docs/remote-connections) 完成验证，进入 ChatGPT 手机应用的 Codex 或 Remote，选同一台电脑和同一会话。引导和审批在官方应用完成。中断取决于当前客户端是否提供停止操作，缺少时请使用电脑端。
- `node --test tests/remote-setup.test.mjs` 使用模拟启动器验证固定链接与授权条件。浏览器回归使用模拟 RPC 和剪贴板，不打开用户窗口。真实配对和手机操作需要用户在场验证。

- **Guardian 审核关联**：`_readGuardianReviewsForThread()` 只读查询 `%USERPROFILE%\.codex\state_5.sqlite` 中 `thread_source = 'guardian_review'` 的记录，用 4KB 头部匹配 `parent_thread_id` 或 `session_id`（兼容超长 `session_meta` 行），解析用户拟执行动作 JSON 与 Guardian 裁决 JSON，并与内存实时流事件按时间交错插回消息流。

### 4.4 Antigravity 桥接 (`agent/agy-bridge.mjs`)
- **凭证持久化与双重通道**：每次被 Sidecar 或环境变量注入 `ANTIGRAVITY_LS_ADDRESS`、`ANTIGRAVITY_CSRF_TOKEN` 时自动落盘到 `agent/.runtime/ai_online_runtime.json`。优先调用本地 Language Server 的 HTTP `ConversationService`（`ListConversations` / `GetConversation` / `CreateConversation` / `UpdateConversation` / `DeleteConversation`）；若 LS 离线，自动降级至只读扫描 `~/.gemini/antigravity/brain/<convId>/.system_generated/logs/transcript.jsonl`（最近 14 天内最多 80 个会话），保证用量与历史可看。
- **消息投递**：通过 `agentapi send-message --as-user` 发送追问；若当前非 Sidecar 上下文导致 `--as-user` 被拒，自动回退为标准 `agentapi send-message --title=远程网页中控台指令`（附带 `ANTIGRAVITY_CONVERSATION_ID`）。
- **产物与提问识别**：扫描 `brain/<convId>/*.metadata.json` 提取用户可见 Markdown 产物及 `requestFeedback: true` 待审方案，并扫描空闲会话末尾未回答的 `ask_question` 工具调用映射为网页待审核卡片。

### 4.5 本地守护与桌面工具 (`agent/index.mjs`, `desktop/Program.cs`)
- `agent/index.mjs` 支持 4 个子命令：
  - `run`：前台运行守护进程（Sidecar 与桌面工具均以此模式启动），检测 `.runtime/ai_online_agent.lock` 单实例锁；若已有主实例运行，副实例进入凭证刷新保活守望循环，主实例退出时自动退位重拉。
  - `start`：由 CLI 以 `detached + windowsHide` 启动后台进程。
  - `status` / `stop`：读取锁与 `ai_online_status.json`，输出或终止守护 PID。
- `agent/delivery.mjs` 使用 `agent/.runtime/delivery.sqlite` 保存消息回执与跟随任务。确认过的回执保留 30 天，启动时清理过期记录。相同编号、相同负载命中回执时不会重复投递，未确认状态不会自动重发。跨引擎请求与本机数据库没有分布式事务，异常退出时需结合会话记录人工核对。
- `snapshot.deliveryVersion=1` 表示支持队列。每个会话最多排 20 条，全局最多 64 条。队列在本机推进，手机离线仍可执行。Codex 要求同一回合明确完成，且禁止排队指令派生会话或变成引导。Antigravity 依据在线服务状态及新产生的最终回复判断完成，仅日志模式不能推进。审批未结束时等待，失败、中断、结果未知、守护端重启时暂停。继续队列前须确认会话已空闲。
- `desktop/Program.cs` 维护系统托盘菜单与主窗口，每 `1200ms` 轮询锁文件与 `ai_online_status.json` 刷新三张状态卡及末尾 35 行日志，日志在线程池按偏移读取，首次或轮换时最多读取末尾 64 KiB。停止服务前校验 Windows 进程的启动时间、Node 名称、入口脚本路径与启动参数，然后调用 `taskkill.exe /PID <pid> /T /F` 清理整棵进程树。

---

## 5. 接口与通信协议速查

### 5.1 云端 HTTP & WebSocket 接口 (`server/app.py`)
| 路由 | 方法 | 鉴权 | 说明 |
| :--- | :--- | :--- | :--- |
| `/` | `GET` | 否 | 返回前端单页 `index.html`（禁用浏览器缓存） |
| `/api/health` | `GET` | 否 | 返回健康状态，匿名请求的 `agentOnline` 为 null |
| `/api/auth/check` | `GET` | 否 | 检查登录态、返回账户身份并续期 Cookie |
| `/api/auth/login` | `POST` | 否 | 验证账户名、密码和启用状态，设置 `ai_hub_session` Cookie |
| `/api/auth/apply` | `POST` | 否 | 提交申请，返回 202 表示待审批 |
| `/api/auth/logout` | `POST` | 否 | 撤销当前会话并清除 Cookie |
| `/api/accounts` | `GET/POST` | 管理员 | 查看账户、申请、用量及限额，审批申请、管理账户与资源 |
| `/api/resources` | `GET` | 是 | 本账户的缓存用量、月中转流量、限额及暂停状态 |
| `/api/account/pair` | `POST` | 是 | 验证密码，首次绑定或确认更换电脑密钥 |
| `/api/state` | `GET` | 是 | 获取完整运行状态、快照、`ui_settings` 及 `sessionApprovalRules` |
| `/api/history` | `GET` | 是 | 获取最近 14 天用量历史（最多 500 点，保留首尾，超限时按时间分桶） |
| `/api/settings` | `PUT` | 是 | 更新本账户的参考预算、默认 Codex 目录或修改自己的密码 |
| `/api/notifications` | `GET/PUT/DELETE/POST` | 是 | 依次为获取 VAPID 公钥、订阅或更新当前设备偏好、注销订阅、测试当前设备推送 |
| `/sw.js` | `GET` | 否 | 根作用域通知服务脚本 |
| `/api/conversations/{provider}/{conv_id}` | `GET` | 是 | 获取会话完整消息、产物与审核详情（PC 离线时降级读缓存） |
| `/api/media` | `GET` | 是 | 从本账户的 Agent 获取图片并按限额缓存 |
| `/api/rpc` | `POST` | 是 | 统一控制接口（云端截获规则管理动作，其余转发至本地 Agent） |
| `/ws/ui` | `WS` | 是 | 前端浏览器实时消息推送通道 |
| `/ws/agent` | `WS` | Agent Token | 本地 PC 守护端持久化长连接通道 |

### 5.2 `/api/rpc` 支持的 `action` 列表
| `action` | 执行端 | 用途与关键参数 |
| :--- | :--- | :--- |
| `set_session_approval_rule` | 云端 Hub | 开关或撤销（`ruleKey: "*"`）会话级同类自动放行规则 |
| `respond_approval` | 云端 + Agent | 回复待批请求（`approvalId`、`decision`: `accept`/`acceptForSession`/`decline`、回答内容），云端同步记录规则并防重 |
| `refresh_all` | 本地 Agent | 立即刷新 Codex 与 Antigravity 状态及对话列表并推送快照 |
| `get_conversation` | 本地 Agent | 读取单个会话完整记录与 `reviewCenter` 数据 |
| `create_conversation` | 本地 Agent | 创建 Codex 或 Antigravity 新会话（支持附图数组） |
| `send_message` | 本地 Agent | 发送追问/引导消息（支持 `approvalPolicy` 与附图） |
| `enqueue_message` | 本地 Agent | 将消息与附件加入指定会话的队列。与创建和发送消息共用 `clientMessageId` 去重 |
| `message_status` | 本地 Agent | 通过 `clientMessageId` 查询 confirmed、missing 或 uncertain |
| `update_queue` | 本地 Agent | 要求匹配快照中的 `version`，支持 edit、up、cancel、resume |
| `interrupt_conversation` | 本地 Agent | 中断当前正在执行的回合 |
| `update_conversation` | 本地 Agent | 重命名、归档/恢复（Codex/AGY）或置顶/星标（AGY） |
| `delete_conversation` | 本地 Agent | 永久删除指定会话 |
| `set_approval_mode` | 本地 Agent | 即时切换 Codex 会话的四档权限模式并持久化 |
| `get_review_diff` | 本地 Agent | 采集会话工作区的 Git 分支、变更文件与 `git diff` |
| `start_code_review` | 本地 Agent | 在 Codex 会话中发起原生 `/review` 代码审查 |
| `read_media` | 本地 Agent | 读取白名单本地图片 Base64 数据供 `/api/media` 缓存返回 |

---

## 6. 部署环境、配置路径与安全管理

### 6.1 运行环境清单
- **云端主机**：Ubuntu 24.04 (`hub.example.com`)，部署目录 `/opt/ai-online-hub`
  - 系统服务：`/etc/systemd/system/ai-online-hub.service`（HTTPS 端口 `443`，`MemoryMax=240M`）
  - 依赖要求：系统包 `python3-aiohttp`，已配置 `/swapfile`（1GB）防低内存 OOM
  - 持久化数据位于 `/opt/ai-online-hub/data/`。部署保留此目录。备份应包含 `accounts.db`、`server_config.json`、管理员和全部普通账户的数据库及媒体目录。在线备份 SQLite 请使用备份接口，避免遗漏 WAL 中未合并的数据。
- **本地 PC 环境**：Windows 10/11
  - Node.js：`"C:\Program Files\nodejs\node.exe"`（需 v24+ 以原生支持 `node:sqlite` 与内置 `WebSocket`）
  - 外部数据依赖：
    - Codex 状态库与会话：`%USERPROFILE%\.codex\state_5.sqlite`、`%USERPROFILE%\.codex\sessions\...`（或通过 `CODEX_HOME` 环境变量指定）
    - Antigravity 会话与产物：`%USERPROFILE%\.gemini\antigravity\brain\`
    - Antigravity Sidecar 注册路径（可选）：`%USERPROFILE%\.gemini\config\sidecars\ai-online-agent\sidecar.json`
    - 编译工具：`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`（Windows 系统自带）

### 6.2 敏感凭证存放位置（严禁写入代码或文档）
- **管理员凭据** 首次从 `server_config.json` 初始化 `admin`，保留旧密码和原电脑绑定。首次成功登录后移除配置中的初始密码。正常使用时通过网页「设置」修改密码。启动时的 `AI_HUB_PASSWORD` 或 `AI_HUB_AGENT_TOKEN` 可覆盖管理员凭据。请保护整个数据目录和备份，不要丢弃或重建 `accounts.db`。
- **本地 Agent 连接密钥**：仅保存在 `agent/config.json`（已被 `.gitignore` 忽略），字段包括 `serverWsUrl`、`agentToken`、`pollIntervalMs`。
- **SSH 部署凭证**：使用本机 SSH 公钥免密登录，或在运行 `scripts\deploy-server.py` 时通过交互提示输入 / 临时设置 `SSH_ASKPASS`（用完即删）。

---

## 7. 日常运维、构建与发布 SOP

### 7.1 本地桌面端与守护进程操作
- **日常使用（推荐）**：直接双击项目根目录的 `AIOnlineControl.exe`（或 `scripts\start-agent.cmd`），可右键固定到 Windows 任务栏；点击右上角 `✕` 可选择仅最小化后台保持同步，或彻底停止并退出。
- **命令行查看状态 / 停止**：
  - 查看状态：运行 `scripts\status-agent.cmd`（等价于 `node agent\index.mjs status`）
  - 停止守护：运行 `scripts\stop-agent.cmd`（等价于 `node agent\index.mjs stop`）
- **本地修改 `agent/` 后独立平滑重启**（注意：**仅当确认没有长耗时 Codex 回合在运行，或允许中断时才执行**）：
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\restart-agent.ps1
  ```
- **重编译桌面端 `AIOnlineControl.exe`**（修改 `desktop/Program.cs` 后）：
  1. 先完全退出正在运行的 `AIOnlineControl.exe` 窗口与托盘。
  2. 运行 `desktop\build-desktop.cmd`。

### 7.2 云端服务端与前端热部署 SOP

示例地址为 `https://hub.example.com`，本地 Agent 使用 `wss://hub.example.com/ws/agent`。80 端口只为首页跳转与 ACME HTTP-01 验证提供服务。控制接口和 WebSocket 由 aiohttp 在 443 提供，访问日志不记录 URL 查询串。

证书目录为 `/etc/letsencrypt/live/ai-online-hub`。首次部署时先在 80 提供 `/var/lib/ai-online-acme/.well-known/acme-challenge/`，再用 Certbot 5.4+ 执行 `certbot certonly --preferred-profile shortlived --webroot -w /var/lib/ai-online-acme --ip-address <PUBLIC_IPV4> --cert-name ai-online-hub`。证书签发后再发布服务。启用 Certbot 自带的续签定时器；部署脚本安装的续签钩子通过 SIGHUP 重载证书，保留已有连接。用 `certbot renew --dry-run --cert-name ai-online-hub` 检查续签。

旧版 Agent 的云端连接只能使用明文，首次迁移时需在桥接端没有运行中回合或待审批项时重启它一次。桌面助手必须与新版 Agent 一起发布，它也为命令行启停提供 Windows 进程身份校验。
1. 若修改了 `server/static/index.html`、`style.css` 或 `app.js`，请同步递增 `index.html` 中引用的 `?v=YYYYMMDDx` 静态版本号。
2. 本地快速语法校验：
   ```powershell
   python -m py_compile server\app.py
   node --check server\static\app.js
   node --check server\static\drafts.js
   node tests\delivery.test.mjs
   node tests\notices.test.mjs
   python -m unittest discover -s tests
   ```
3. 先设置环境变量 `AI_HUB_SSH_TARGET` 和 `AI_HUB_PUBLIC_HOST`，分别指定 SSH 目标和外部访问主机名或 IPv4 地址。执行部署（会自动保留云端 `data/` 中的密码与数据库，重启后本地 Agent 约 `3.5s` 自动重连，**不会打断本地正在运行的 Codex/Antigravity 回合**）：
   ```powershell
   python scripts\deploy-server.py
   ```
   出现 `active`、`/api/health` JSON 及 `DEPLOY_SUCCESS` 即表示成功。

### 7.3 日志排查命令
- **本地日志**：查看 `agent\.runtime\ai_online_agent.log` 及 `agent\.runtime\ai_online_status.json`。
- **云端日志**（SSH 登录服务器后）：
  ```bash
  systemctl status ai-online-hub
  journalctl -u ai-online-hub -n 100 -f
  ```

### 7.4 Antigravity Sidecar 自动拉起配置（可选）
如需随 Antigravity 启动自动托管本地守护端，可将 `scripts\sidecar.example.json` 复制到 `C:\Users\<用户名>\.gemini\config\sidecars\ai-online-agent\sidecar.json` 并在 Antigravity 的 Sidecars 面板启用。

---

## 8. 常见排障与已知技术边界

1. **网页提示 `already has an active writer` 或看不到并发续接会话**：
   - 刷新网页确认状态。桌面待命时点「交给桌面」，执行中点「排入下一轮」。桌面已释放时可点「发送」恢复原会话。已入队请勿重复提交。无需切换或结束桌面进程。
   - 若手动调试时曾遗留过多个旧 `node.exe ... index.mjs` 进程，旧进程可能持续持有写锁；此时应检查并结束多余 `node.exe` 进程或运行 `scripts\restart-agent.ps1`。
2. **`writeStdin`（向已开启外部终端/SSH发送输入）在桌面端仅显示“仅允许本次”的边界说明**：
   - Codex 底层协议对沙箱外终端输入（`kind: "writeStdin"`）会限制 `availableDecisions` 仅下发单次批准选项，这是 Codex 引擎自身机制，云端网页无法改写 **Codex 电脑端桌面窗口** 的原生弹窗按钮。
   - 因此，**网页端的「🔓 本会话同类均允许」与自动放行规则仅对通过网页/本地桥接发起并运行的回合生效**（因为服务端审批请求只发往发起该回合的 Codex 进程）。
   - 若任务是在桌面端窗口发起且不希望反复手工点击，可在桌面端暂时将权限切为 **Approve for me**（Guardian 自动审核）或 **Full access**，任务完成后再切回 **Ask for approval**。
3. **修改前端 JS/CSS 后浏览器未生效**：
   - 检查 `server/static/index.html` 中 `style.css?v=...` 与 `app.js?v=...` 是否已更新版本号，并强制刷新页面。
4. **本地升级 `agent/` 会终止子进程**：
   - `codex app-server` 作为本地守护端 `node.exe` 的子进程运行；因此**只改云端 `server/` 可零中断热更新**，而**重启本地 `agent/` 会连带结束由桥接端拉起的正在执行中的 Codex 回合**，操作前务必确认无长期后台任务。
