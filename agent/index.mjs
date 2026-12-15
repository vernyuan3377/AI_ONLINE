#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { AntigravityBridge } from "./agy-bridge.mjs";
import { CodexBridge } from "./codex-bridge.mjs";
import { Delivery } from "./delivery.mjs";
import { createRemoteSetup } from "./remote-setup.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CONFIG_PATH = path.join(__dirname, "config.json");
// Use a new machine's local Codex profile when it has no custom home.
if (!process.env.CODEX_HOME) {
  process.env.CODEX_HOME = path.join(os.homedir(), ".codex");
}
const STATE_DIR = path.join(__dirname, ".runtime");
const RUNTIME_ENV_PATH = path.join(STATE_DIR, "ai_online_runtime.json");
const LOCK_PATH = path.join(STATE_DIR, "ai_online_agent.lock");
const STATUS_PATH = path.join(STATE_DIR, "ai_online_status.json");
const LOG_PATH = path.join(STATE_DIR, "ai_online_agent.log");
const UPLOADS_DIR = path.join(STATE_DIR, "uploads");

const IMAGE_MIME_MAP = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
};

const MIME_EXT_MAP = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/bmp": ".bmp",
  "image/svg+xml": ".svg",
};

function normalizeLocalMediaPath(rawInput) {
  if (!rawInput) return "";
  let p = String(rawInput).trim();
  if (p.startsWith("file:///")) {
    p = p.slice(8);
  } else if (p.startsWith("file://")) {
    p = p.slice(7);
  }
  try {
    p = decodeURIComponent(p);
  } catch {}
  p = p.replace(/^\\\\\?\\/, "");
  if (process.platform === "win32" && /^\/[a-zA-Z]:[\\/]/.test(p)) {
    p = p.slice(1);
  }
  return path.normalize(p);
}

function readLocalMediaFile(rawPath) {
  if (!rawPath || String(rawPath).includes("...")) {
    return { ok: false, error: "示例占位路径" };
  }
  const cleanPath = normalizeLocalMediaPath(rawPath);
  if (!cleanPath) {
    throw new Error("无效的图片路径");
  }
  const ext = path.extname(cleanPath).toLowerCase();
  const mimeType = IMAGE_MIME_MAP[ext];
  if (!mimeType) {
    throw new Error(`仅允许代理读取图片文件格式，不支持: ${ext || "未知后缀"}`);
  }
  if (!fs.existsSync(cleanPath)) {
    throw new Error(`本地图片不存在: ${cleanPath}`);
  }
  const st = fs.statSync(cleanPath);
  if (!st.isFile()) {
    throw new Error("目标路径不是文件");
  }
  if (st.size > 15 * 1024 * 1024) {
    throw new Error("图片体积超过 15MB 限制");
  }
  const buf = fs.readFileSync(cleanPath);
  return {
    ok: true,
    mimeType,
    dataBase64: buf.toString("base64"),
    size: st.size,
  };
}

function saveUploadedImages(images) {
  if (!Array.isArray(images) || images.length === 0) return [];
  if (images.length > 6) throw new Error("单次最多附加 6 张图片");
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  const savedPaths = [];
  for (let i = 0; i < Math.min(images.length, 6); i++) {
    const img = images[i];
    if (!img || !img.dataBase64) throw new Error("图片数据缺失，请重新添加");
    const rawBase64 = String(img.dataBase64).replace(/^data:[^;]+;base64,/, "");
    const buf = Buffer.from(rawBase64, "base64");
    if (!buf.length || buf.length > 12 * 1024 * 1024) throw new Error("图片无效或超过大小限制");

    let ext = path.extname(String(img.name || "")).toLowerCase();
    if (!IMAGE_MIME_MAP[ext]) {
      ext = MIME_EXT_MAP[String(img.mimeType || "").toLowerCase()] || ".png";
    }
    const baseSafe = path
      .basename(String(img.name || "image"), path.extname(String(img.name || "")))
      .replace(/[^a-zA-Z0-9_-]/g, "_")
      .slice(0, 32) || "upload";
    const fileName = `${Date.now()}_${crypto.randomBytes(3).toString("hex")}_${baseSafe}${ext}`;
    const destPath = path.join(UPLOADS_DIR, fileName);
    fs.writeFileSync(destPath, buf);
    savedPaths.push(destPath);
  }
  return savedPaths;
}

function log(level, msg) {
  const line = `${new Date().toISOString()} [${level}] ${msg}`;
  console.log(line);
  if (process.env.AI_ONLINE_DETACHED !== "1") {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      fs.appendFileSync(LOG_PATH, line + "\n", "utf-8");
    } catch {}
  }
}

function persistEnvCredentialsIfPresent() {
  if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      fs.writeFileSync(
        RUNTIME_ENV_PATH,
        JSON.stringify(
          {
            lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS,
            csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN,
            defaultProjectId: process.env.ANTIGRAVITY_PROJECT_ID || "",
            callerConversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || "",
            lsVersion: process.env.ANTIGRAVITY_LS_VERSION || "Antigravity",
            agentApiExe: process.env.ANTIGRAVITY_AGENTAPI_EXE || "",
            updatedAt: Date.now(),
          },
          null,
          2
        ),
        "utf-8"
      );
    } catch {}
  }
}

function isPidAlive(pid) {
  if (!pid || Number.isNaN(Number(pid))) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
}

function readLock() {
  let obj;
  try {
    obj = JSON.parse(fs.readFileSync(LOCK_PATH, "utf-8"));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  if (!obj || !Number.isSafeInteger(obj.pid) || obj.pid <= 0 || !isPidAlive(obj.pid)) return null;
  if (process.platform === "win32" && obj.pid !== process.pid) {
    const result = spawnSync(path.join(__dirname, "..", "AIOnlineControl.exe"), ["--check-agent"], { windowsHide: true });
    if (result.status === 3) return null;
    if (result.status !== 0) throw new Error("无法核实已有守护进程身份");
  }
  return obj;
}

function writeLock() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(
    LOCK_PATH,
    JSON.stringify({ pid: process.pid, startedAt: Date.now(), launchCwd: process.cwd() }, null, 2),
    "utf-8"
  );
}

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(`未找到配置文件: ${CONFIG_PATH}`);
  }
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8"));
  const endpoint = new URL(config.serverWsUrl);
  if (endpoint.protocol === "ws:") endpoint.protocol = "wss:";
  if (endpoint.protocol !== "wss:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("serverWsUrl 必须是无凭据、无查询参数的 WSS 地址");
  }
  config.serverWsUrl = endpoint.href;
  return config;
}

class LocalAgentDaemon {
  constructor(config) {
    this.config = config;
    this.ws = null;
    this.wsConnected = false;
    this.reconnectTimer = null;
    this.pushDebounceTimer = null;
    this.pollTimer = null;
    this.heartbeatTimer = null;
    this.stopping = false;

    this.openRemoteSetup = createRemoteSetup();
    this.codex = new CodexBridge({
      receipt: id => this.delivery.receipt(id),
      onSnapshotChange: () => this.scheduleSnapshotPush(),
      onStreamEvent: (ev) => this.sendWs(ev),
    });

    this.agy = new AntigravityBridge({
      runtimeFilePath: RUNTIME_ENV_PATH,
      onSnapshotChange: () => this.scheduleSnapshotPush(),
      onStreamEvent: (ev) => this.sendWs(ev),
    });
  }

  getAgentInfo() {
    return {
      hostname: os.hostname(),
      canOpenRemoteSettings: process.platform === "win32",
      platform: `${os.platform()} ${os.release()}`,
      arch: os.arch(),
      nodeVersion: process.version,
      pid: process.pid,
      freeMemMb: Math.round(os.freemem() / 1048576),
      totalMemMb: Math.round(os.totalmem() / 1048576),
    };
  }

  engineSnapshot() {
    return {
      codex: this.codex.getSnapshot(),
      antigravity: this.agy.getSnapshot(),
      pendingApprovals: [
        ...this.codex.getPendingApprovals(),
        ...this.agy.getPendingApprovals(),
      ],
      updatedAt: Date.now(),
    };
  }

  buildSnapshot() {
    return { ...this.engineSnapshot(), deliveryVersion: 1, queues: this.delivery.list() };
  }

  writeLocalStatus() {
    try {
      fs.writeFileSync(
        STATUS_PATH,
        JSON.stringify(
          {
            pid: process.pid,
            wsConnected: this.wsConnected,
            serverUrl: this.config.serverWsUrl,
            codexOnline: this.codex.online,
            agyOnline: this.agy.online,
            agyTranscriptOnly: this.agy.transcriptOnly,
            updatedAt: new Date().toISOString(),
          },
          null,
          2
        ),
        "utf-8"
      );
    } catch {}
  }

  sendWs(obj) {
    if (this.wsConnected && this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(obj));
      } catch {}
    }
  }

  scheduleSnapshotPush() {
    this.writeLocalStatus();
    if (this.pushDebounceTimer) return;
    this.pushDebounceTimer = setTimeout(() => {
      this.pushDebounceTimer = null;
      this.delivery.advance().catch(err => log("WARN", "Queue: " + err.message));
      this.sendWs({
        type: "snapshot",
        snapshot: this.buildSnapshot(),
      });
    }, 280);
  }

  connectCloud() {
    if (this.stopping) return;
    clearTimeout(this.reconnectTimer);

    try {
      const ws = new WebSocket(this.config.serverWsUrl);
      this.ws = ws;

      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ type: "authenticate", token: this.config.agentToken }));
      });

      ws.addEventListener("message", async (ev) => {
        try {
          const text = typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf-8");
          const msg = JSON.parse(text);
          if (msg.type === "authenticated" && !this.wsConnected) {
            this.wsConnected = true;
            log("INFO", `Connected to Cloud Hub: ${this.config.serverWsUrl}`);
            this.writeLocalStatus();
            this.sendWs({ type: "hello", agentInfo: this.getAgentInfo() });
            this.sendWs({ type: "snapshot", snapshot: this.buildSnapshot() });
          } else if (this.wsConnected && msg.type === "rpc_request") {
            const result = await this.handleRpc(msg.action, msg.params || {});
            this.sendWs({
              type: "rpc_response",
              reqId: msg.reqId,
              result,
            });
          }
        } catch (err) {
          log("ERROR", `WS message handling error: ${err.message}`);
        }
      });

      ws.addEventListener("close", (event) => {
        this.wsConnected = false;
        this.ws = null;
        this.writeLocalStatus();
        if (!this.stopping) {
          const delay = [1008,4008].includes(event.code) ? 60000 : 3500;
          this.reconnectTimer = setTimeout(() => this.connectCloud(), delay);
        }
      });

      ws.addEventListener("error", () => {
        // close event will handle reconnect
      });
    } catch (err) {
      log("ERROR", `Failed creating WebSocket: ${err.message}`);
      if (!this.stopping) {
        this.reconnectTimer = setTimeout(() => this.connectCloud(), 5000);
      }
    }
  }

  async handleRpc(action, params) {
    try {
      if (action === "open_remote_settings") return await this.openRemoteSetup(params, this.codex);
      if (action === "refresh_all") {
        await Promise.allSettled([this.codex.refreshAll(), this.agy.refreshAll()]);
        this.scheduleSnapshotPush();
        return { ok: true };
      }

      if (action === "respond_approval") {
        if (String(params.approvalId || "").startsWith("agy-")) {
          return await this.agy.respondApproval(params.approvalId, params.decision, params);
        }
        return this.codex.respondApproval(params.approvalId, params.decision, params);
      }

      if (action === "get_review_diff") {
        const diff =
          params.provider === "codex"
            ? await this.codex.getReviewDiff(params.conversationId)
            : await this.agy.getReviewDiff(params.conversationId);
        return { ok: true, diff };
      }

      if (action === "start_code_review") {
        if (params.provider !== "codex") {
          throw new Error("当前仅 Codex 会话支持一键 /review 代码审查");
        }
        return await this.codex.startCodeReview(params);
      }

      if (action === "set_approval_mode") {
        if (params.provider !== "codex") {
          return { ok: true };
        }
        return await this.codex.setApprovalMode(params);
      }

      if (action === "read_media") {
        return readLocalMediaFile(params.path);
      }

      const provider = params.provider;
      if (action === "get_conversation") {
        const detail =
          provider === "codex"
            ? await this.codex.getConversation(params.conversationId, params.after)
            : await this.agy.getConversation(params.conversationId);
        return { ok: true, detail };
      }

      if (action === "message_status") return this.delivery.receipt(params.clientMessageId);
      if (action === "enqueue_desktop" || action === "cancel_desktop") {
        if (provider !== "codex") throw new Error("请选择 Codex 原会话");
        if (action === "cancel_desktop") return await this.codex.desktop.cancel(params);
        return await this.delivery.once(action, params, () => this.delivery.immediate(params, () =>
          this.codex.desktop.enqueue({ ...params, imagePaths: saveUploadedImages(params.images) })));
      }
      if (action === "update_queue") return this.delivery.edit(params);
      if (["create_conversation", "send_message", "enqueue_message"].includes(action)) {
        if (!["codex", "antigravity"].includes(provider)) throw new Error("不支持的引擎");
        return await this.delivery.once(action, params, () => {
          if (action === "enqueue_message") return this.delivery.enqueue(params);
          const bridge = provider === "codex" ? this.codex : this.agy;
          const merged = { ...params, imagePaths: saveUploadedImages(params.images) };
          delete merged.images;
          if (action === "create_conversation") return bridge.createConversation(merged);
          return this.delivery.immediate(params, () => bridge.sendMessage(merged));
        });
      }

      if (action === "interrupt_conversation" || action === "delete_conversation" ||
          (action === "update_conversation" && params.archived)) {
        this.delivery.pause(params, "会话被中断或归档，请核对后继续");
      }

      if (action === "interrupt_conversation") {
        return provider === "codex"
          ? await this.codex.interruptConversation(params.conversationId)
          : await this.agy.interruptConversation(params.conversationId);
      }

      if (action === "update_conversation") {
        return provider === "codex"
          ? await this.codex.updateConversation(params)
          : await this.agy.updateConversation(params);
      }

      if (action === "delete_conversation") {
        const result = provider === "codex"
          ? await this.codex.deleteConversation(params.conversationId)
          : await this.agy.deleteConversation(params.conversationId);
        if (result.ok) this.delivery.save({ provider, conversationId: params.conversationId, items: [] });
        return result;
      }

      return { ok: false, error: `未知操作: ${action}` };
    } catch (err) {
      log("WARN", `RPC ${action} failed: ${err.message}`);
      return { ok: false, error: err.message || String(err) };
    }
  }

  async start() {
    writeLock();
    this.delivery = new Delivery(path.join(STATE_DIR, "delivery.sqlite"), {
      snapshot: () => this.engineSnapshot(),
      changed: () => this.scheduleSnapshotPush(),
      saveImages: saveUploadedImages,
      send: p => (p.provider === "codex" ? this.codex : this.agy).sendMessage(p),
    });
    log("INFO", `Starting AI Online Agent Daemon (PID ${process.pid})`);

    this.connectCloud();
    await this.codex.start();
    this.activityTimer = setInterval(() => {
      this.codex.refreshActivity().catch(err => log("WARN", "Codex activity: " + err.message));
    }, 1100);
    this.agy.refreshAll().catch((err) => log("WARN", `Initial AGY refresh error: ${err.message}`));

    const pollMs = Math.max(4000, Number(this.config.pollIntervalMs) || 8000);
    this.pollTimer = setInterval(async () => {
      await Promise.allSettled([this.agy.refreshAll(), this.codex.refreshThreads()]);
      this.scheduleSnapshotPush();
    }, pollMs);

    // Refresh Codex rateLimits every 45s even when idle
    this.usageTimer = setInterval(() => {
      this.codex.refreshUsage().then(() => this.scheduleSnapshotPush()).catch(() => {});
    }, 45000);

    this.heartbeatTimer = setInterval(() => {
      this.sendWs({ type: "heartbeat", agentInfo: this.getAgentInfo() });
      this.writeLocalStatus();
    }, 20000);

    const shutdown = async () => {
      if (this.stopping) return;
      this.stopping = true;
      clearInterval(this.pollTimer);
      clearInterval(this.activityTimer);
      clearInterval(this.usageTimer);
      clearInterval(this.heartbeatTimer);
      clearTimeout(this.reconnectTimer);
      await this.codex.stop();
      if (this.ws) {
        try {
          this.ws.close();
        } catch {}
      }
      try {
        const cur = readLock();
        if (cur && cur.pid === process.pid) fs.unlinkSync(LOCK_PATH);
      } catch {}
      process.exit(0);
    };

    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  }
}

// --- CLI Entrypoint ---
async function main() {
  persistEnvCredentialsIfPresent();
  const subcmd = (process.argv[2] || "run").toLowerCase();

  if (subcmd === "status") {
    const lock = readLock();
    let status = null;
    try {
      if (fs.existsSync(STATUS_PATH)) {
        status = JSON.parse(fs.readFileSync(STATUS_PATH, "utf-8"));
      }
    } catch {}
    console.log(
      JSON.stringify(
        {
          ...(lock && status?.pid === lock.pid ? status : {}),
          running: !!lock,
          pid: lock?.pid || null,
        },
        null,
        2
      )
    );
    return;
  }

  if (subcmd === "stop") {
    const result = spawnSync(path.join(__dirname, "..", "AIOnlineControl.exe"), ["--stop-agent"], { windowsHide: true });
    if (result.status !== 0) throw new Error("未能验证并停止本工程的守护进程，锁文件已保留");
    console.log("已确认本地守护进程停止。");
    return;
  }

  if (subcmd === "start") {
    const existing = readLock();
    if (existing) {
      console.log(`守护进程已在后台运行中 (PID ${existing.pid})，已同步最新环境变量。`);
      return;
    }
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const outFd = fs.openSync(LOG_PATH, "a");
    const child = spawn(process.execPath, [__filename, "run"], {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", outFd, outFd],
      env: { ...process.env, AI_ONLINE_DETACHED: "1" },
    });
    child.unref();
    console.log(`已在后台启动 AI Online 守护进程 (PID ${child.pid})。日志文件: ${LOG_PATH}`);
    return;
  }

  // Default: "run" (foreground / Sidecar mode)
  const existing = readLock();
  if (existing && existing.pid !== process.pid) {
    log(
      "INFO",
      `Another daemon instance (PID ${existing.pid}) is already active; refreshed runtime credentials and idling.`
    );
    // If launched by Sidecar with restart_policy=always, stay alive quietly monitoring the primary PID
    setInterval(() => {
      persistEnvCredentialsIfPresent();
      if (!readLock()) {
        log("INFO", "Primary daemon exited; taking over lock.");
        process.exit(0); // Sidecar will immediately restart or take over cleanly
      }
    }, 10000);
    return;
  }

  const config = loadConfig();
  const daemon = new LocalAgentDaemon(config);
  await daemon.start();
}

main().catch((err) => {
  log("FATAL", err.stack || err.message);
  process.exit(1);
});
