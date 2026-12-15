import { execFile, execSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { commandItem, mergeResult, outputTail } from "./tool-result.mjs";
import { DesktopSessions } from "./desktop-sessions.mjs";
import { runningDesktop, activityFor, readRolloutWindow } from "./codex-activity.mjs";

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTRACTED_MEDIA_DIR = path.join(__dirname, ".runtime", "extracted_media");
const IMG_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;
const WIN_ABS_IMG_RE = /(?:file:\/\/\/)?[A-Za-z]:[\\/][^\r\n"'<>|?*`)\]]+?\.(?:png|jpe?g|gif|webp|bmp)/gi;

const SANDBOX_MAP = {
  workspaceWrite: "workspace-write",
  "workspace-write": "workspace-write",
  readOnly: "read-only",
  "read-only": "read-only",
  dangerFullAccess: "danger-full-access",
  "danger-full-access": "danger-full-access",
};

function cleanWinPath(rawInput) {
  if (!rawInput) return "";
  let p = String(rawInput).trim();
  if (p.startsWith("file:///")) p = p.slice(8);
  else if (p.startsWith("file://")) p = p.slice(7);
  try {
    p = decodeURIComponent(p);
  } catch {}
  p = p.replace(/^\\\\\?\\/, "");
  if (process.platform === "win32" && /^\/[a-zA-Z]:[\\/]/.test(p)) {
    p = p.slice(1);
  }
  return path.normalize(p);
}

function materializeDataUrlImage(dataUrl) {
  if (!dataUrl || !dataUrl.startsWith("data:image/")) return null;
  const commaIdx = dataUrl.indexOf(",");
  if (commaIdx < 0) return null;
  const header = dataUrl.slice(5, commaIdx);
  const b64 = dataUrl.slice(commaIdx + 1);
  let ext = ".png";
  if (header.includes("jpeg") || header.includes("jpg")) ext = ".jpg";
  else if (header.includes("webp")) ext = ".webp";
  else if (header.includes("gif")) ext = ".gif";
  const hash = crypto
    .createHash("sha1")
    .update(b64.slice(0, 4096) + b64.length)
    .digest("hex")
    .slice(0, 20);
  fs.mkdirSync(EXTRACTED_MEDIA_DIR, { recursive: true });
  const outPath = path.join(EXTRACTED_MEDIA_DIR, `${hash}${ext}`);
  if (!fs.existsSync(outPath)) {
    fs.writeFileSync(outPath, Buffer.from(b64, "base64"));
  }
  return outPath;
}

function extractInlineLocalImagesFromText(text, cwd) {
  const found = [];
  const seen = new Set();
  if (!text) return found;

  const matches = text.match(WIN_ABS_IMG_RE) || [];
  for (const m of matches) {
    const norm = cleanWinPath(m);
    if (!seen.has(norm) && fs.existsSync(norm)) {
      seen.add(norm);
      found.push({ localPath: norm, caption: path.basename(norm) });
    }
  }

  // Also check backticked relative image paths when cwd is known
  if (cwd) {
    const relRe = /`([^`\r\n]+?\.(?:png|jpe?g|gif|webp|bmp))`/gi;
    let rm;
    while ((rm = relRe.exec(text)) !== null) {
      const candidate = rm[1].trim();
      if (/^[A-Za-z]:[\\/]/.test(candidate) || candidate.startsWith("http")) continue;
      const joined = cleanWinPath(path.resolve(cleanWinPath(cwd), candidate));
      if (!seen.has(joined) && fs.existsSync(joined)) {
        seen.add(joined);
        found.push({ localPath: joined, caption: path.basename(joined) });
      }
    }
  }
  return found;
}

function detectWindowsProxyEnv() {
  if (process.platform !== "win32") return {};
  if (process.env.HTTPS_PROXY || process.env.HTTP_PROXY) return {};
  try {
    const out = execSync(
      "powershell -NoProfile -Command \"$p = Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' -ErrorAction SilentlyContinue; if ($p.ProxyEnable -eq 1 -and $p.ProxyServer) { Write-Output $p.ProxyServer }\"",
      { encoding: "utf-8", timeout: 3000, windowsHide: true }
    ).trim();
    if (out) {
      const proxyUrl = out.startsWith("http") ? out : `http://${out}`;
      return {
        HTTP_PROXY: proxyUrl,
        HTTPS_PROXY: proxyUrl,
        NO_PROXY: "localhost,127.0.0.1",
      };
    }
  } catch {}
  return {};
}

export function resolveCodexCommand(codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex")) {
  // A resumed desktop chat can use a model newer than the managed daemon's catalog.
  // Respect the explicitly configured Desktop CLI before trying the managed copy.
  try {
    const cfgFile = path.join(codexHome, "config.toml");
    if (fs.existsSync(cfgFile)) {
      const toml = fs.readFileSync(cfgFile, "utf-8");
      const m = toml.match(/^\s*CODEX_CLI_PATH\s*=\s*(['"])([^\r\n]+?)\1\s*(?:#.*)?$/mi);
      const exe = m?.[1] === '"' ? JSON.parse('"' + m[2] + '"') : m?.[2];
      if (exe && path.isAbsolute(exe) && path.basename(exe).toLowerCase() === "codex.exe" && fs.statSync(exe).isFile()) {
        return { command: exe, args: ["app-server"] };
      }
    }
  } catch {}

  const managedExe = path.join(codexHome, "packages", "app-server-daemon", "current", "bin", "codex.exe");
  if (fs.existsSync(managedExe)) return { command: managedExe, args: ["app-server"] };

  // Check WindowsApps OpenAI.Codex_* package directory dynamically
  try {
    const winApps = "C:\\Program Files\\WindowsApps";
    if (fs.existsSync(winApps)) {
      const dirs = fs
        .readdirSync(winApps)
        .filter((d) => d.startsWith("OpenAI.Codex_"))
        .sort()
        .reverse();
      for (const d of dirs) {
        const exe = path.join(winApps, d, "app", "resources", "codex.exe");
        if (fs.existsSync(exe)) {
          return { command: exe, args: ["app-server"] };
        }
      }
    }
  } catch {}

  // Fallback to global npm @openai/codex
  const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  const globalScript = path.join(appData, "npm", "node_modules", "@openai", "codex", "bin", "codex.js");
  if (fs.existsSync(globalScript)) {
    return { command: process.execPath, args: [globalScript, "app-server"] };
  }
  return { command: "codex", args: ["app-server"] };
}

function toEpochMs(val) {
  if (!val) return 0;
  if (typeof val === "number") return val < 1e12 ? val * 1000 : val;
  const parsed = Date.parse(val);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export async function collectGitWorkspaceDiff(rawCwd) {
  const cwd = cleanWinPath(rawCwd || "");
  if (!cwd || !fs.existsSync(cwd)) {
    return { isGitRepo: false, cwd, branch: "", statusText: "", diffText: "", files: [] };
  }
  try {
    const branchRes = await execFileAsync("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], {
      windowsHide: true,
      timeout: 6000,
    });
    const branch = (branchRes.stdout || "").trim();

    const statusRes = await execFileAsync("git", ["-C", cwd, "status", "--short"], {
      windowsHide: true,
      timeout: 8000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const statusText = (statusRes.stdout || "").trim();
    const files = statusText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 120);

    let diffRaw = "";
    try {
      const diffRes = await execFileAsync("git", ["-C", cwd, "diff", "HEAD", "--no-color"], {
        windowsHide: true,
        timeout: 10000,
        maxBuffer: 6 * 1024 * 1024,
      });
      diffRaw = diffRes.stdout || "";
    } catch {
      const diffFallback = await execFileAsync("git", ["-C", cwd, "diff", "--no-color"], {
        windowsHide: true,
        timeout: 10000,
        maxBuffer: 6 * 1024 * 1024,
      }).catch(() => ({ stdout: "" }));
      diffRaw = diffFallback.stdout || "";
    }

    const maxChars = 90000;
    const truncated = diffRaw.length > maxChars;
    const diffText = truncated ? diffRaw.slice(0, maxChars) + "\n\n... (Diff 较长，已截断显示前 90KB)" : diffRaw;
    return { isGitRepo: true, cwd, branch, statusText, diffText, files, truncated };
  } catch {
    return { isGitRepo: false, cwd, branch: "", statusText: "", diffText: "", files: [] };
  }
}

function summarizeGuardianAction(actionObj) {
  if (!actionObj || typeof actionObj !== "object") return { summary: "动作安全评估", detail: "" };
  if (actionObj.type === "command" || typeof actionObj.command === "string") {
    const cmd = Array.isArray(actionObj.command) ? actionObj.command.join(" ") : String(actionObj.command || "");
    return { summary: `终端命令: ${cmd.slice(0, 90)}`, detail: cmd };
  }
  if (actionObj.type === "execve" && actionObj.program) {
    const cmd = [actionObj.program, ...(actionObj.argv || [])].join(" ");
    return { summary: `执行程序: ${cmd.slice(0, 90)}`, detail: cmd };
  }
  if (actionObj.type === "applyPatch" && Array.isArray(actionObj.files)) {
    return {
      summary: `修改文件 (${actionObj.files.length} 个): ${actionObj.files.map((f) => path.basename(String(f))).join(", ").slice(0, 80)}`,
      detail: actionObj.files.join("\n"),
    };
  }
  if (actionObj.type === "networkAccess") {
    const target = actionObj.target || `${actionObj.protocol || "tcp"}://${actionObj.host || ""}:${actionObj.port || ""}`;
    return { summary: `网络访问请求: ${target}`, detail: JSON.stringify(actionObj, null, 2) };
  }
  if (actionObj.type === "mcpToolCall" || actionObj.toolName || actionObj.tool) {
    const title = actionObj.toolTitle || actionObj.arguments?.title || `${actionObj.server || "mcp"}.${actionObj.toolName || actionObj.tool}`;
    const code = actionObj.arguments?.code || JSON.stringify(actionObj.arguments || actionObj, null, 2);
    return { summary: `工具操作: ${String(title).slice(0, 90)}`, detail: String(code).slice(0, 2000) };
  }
  if (actionObj.arguments) {
    const title = actionObj.arguments.title || actionObj.name || "脚本/工具调用";
    const code = actionObj.arguments.code || JSON.stringify(actionObj.arguments, null, 2);
    return { summary: String(title).slice(0, 90), detail: String(code).slice(0, 2000) };
  }
  const raw = JSON.stringify(actionObj, null, 2);
  return { summary: raw.replace(/\s+/g, " ").slice(0, 90), detail: raw.slice(0, 2000) };
}

export class CodexBridge {
  constructor({ onSnapshotChange, onStreamEvent, receipt = () => null } = {}) {
    this.onSnapshotChange = onSnapshotChange || (() => {});
    this.onStreamEvent = onStreamEvent || (() => {});

    this.proc = null;
    this.online = false;
    this.lastError = null;
    this.stopping = false;
    this.nextReqId = 1;
    this.pending = new Map();

    this.rateLimits = null;
    this.tokenUsage = null;
    this.models = [];
    this.projects = [];
    this.threadsMap = new Map();
    this.loadedThreads = new Set();
    this.loadedModels = new Map();
    this.unsubscribeTimers = new Map(); // threadId -> Timeout
    this.activeTurns = new Map();
    this.scanRunning = runningDesktop;
    this.activity = new Map();
    this.commandSequence = new Map();
    this.rolloutCache = new Map();
    this.desktop = new DesktopSessions({
      request: (...args) => this.request(...args),
      owned: id => this.activeTurns.has(id) || this.loadedThreads.has(id),
      receipt,
    });
    this.outcomes = new Map();
    this.commandItems = new Map();
    this.lastTurnErrors = new Map(); // threadId -> error text
    this.threadTokens = new Map();
    this.pendingApprovals = new Map();
    this.liveItems = new Map(); // itemId -> item (tracks fileChange/command diffs for approval popups)
    this.liveGuardianReviews = new Map(); // threadId -> Map(reviewId -> reviewEntry)
    this.threadPermissionModes = new Map(); // threadId -> "on-request" | "guardian" | "full-access" | "never"
  }

  _cancelUnsubscribe(threadId) {
    const t = this.unsubscribeTimers.get(threadId);
    if (t) {
      clearTimeout(t);
      this.unsubscribeTimers.delete(threadId);
    }
  }

  _scheduleUnsubscribe(threadId, delayMs = 1500) {
    if (!threadId) return;
    this._cancelUnsubscribe(threadId);
    const timer = setTimeout(async () => {
      this.unsubscribeTimers.delete(threadId);
      if (this.activeTurns.has(threadId) || !this.loadedThreads.has(threadId)) return;
      try {
        await this.request("thread/unsubscribe", { threadId }, 8000);
      } catch {}
      this.loadedThreads.delete(threadId);
      this.loadedModels.delete(threadId);
    }, delayMs);
    if (typeof timer.unref === "function") timer.unref();
    this.unsubscribeTimers.set(threadId, timer);
  }

  async start() {
    this.stopping = false;
    this._spawnProcess();
  }

  async stop() {
    this.stopping = true;
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {}
      this.proc = null;
    }
    this.online = false;
  }

  _spawnProcess() {
    if (this.stopping) return;
    const { command, args } = resolveCodexCommand();
    const proxyEnv = detectWindowsProxyEnv();
    try {
      const child = spawn(command, args, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: {
          ...process.env,
          CODEX_HOME: process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
          ...proxyEnv,
        },
      });
      this.proc = child;

      const rl = readline.createInterface({ input: child.stdout });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith("{")) return;
        try {
          const msg = JSON.parse(trimmed);
          this._handleRpcMessage(msg);
        } catch {}
      });

      child.stderr.on("data", (chunk) => {
        const s = chunk.toString("utf-8").trim();
        if (
          s &&
          !s.includes("failed to clean up stale arg0") &&
          !s.includes("could not create PATH aliases") &&
          !s.includes("failed to load models cache") &&
          !s.includes("responses_websocket")
        ) {
          this.lastError = s.slice(0, 300);
        }
      });

      child.on("exit", (code) => {
        this.online = false;
        this.proc = null;
        this.loadedThreads.clear();
        this.loadedModels.clear();
        this.models = [];
        for (const [tid, turnId] of this.activeTurns) {
          this.outcomes.set(tid, { turnId, status: "interrupted", ts: Date.now() });
        }
        this.activeTurns.clear();
        this.activity.clear();
        this.commandSequence.clear();
        this.rolloutCache.clear();
        this.pendingApprovals.clear();
        this.commandItems.clear();
        for (const [, t] of this.unsubscribeTimers) clearTimeout(t);
        this.unsubscribeTimers.clear();
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error(`codex app-server exited (${code})`));
        }
        this.pending.clear();
        this.onSnapshotChange();
        if (!this.stopping) {
          setTimeout(() => this._spawnProcess(), 4000);
        }
      });

      this._initializeSession().catch((err) => {
        this.lastError = err.message;
        this.online = false;
        this.onSnapshotChange();
      });
    } catch (err) {
      this.lastError = err.message;
      this.online = false;
      if (!this.stopping) {
        setTimeout(() => this._spawnProcess(), 6000);
      }
    }
  }

  _sendRaw(obj) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new Error("Codex app-server 未运行");
    }
    this.proc.stdin.write(JSON.stringify(obj) + "\n");
  }

  request(method, params = null, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
        return reject(new Error("Codex app-server 未连接"));
      }
      const id = this.nextReqId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex RPC 超时: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this._sendRaw({ id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async _initializeSession() {
    await this.request("initialize", {
      clientInfo: {
        name: "ai-online-agent",
        title: "AI Online Bridge",
        version: "1.1.0",
      },
      capabilities: {
        experimentalApi: true,
        requiredHumanApproval: true,
      },
    });
    this._sendRaw({ method: "initialized" });
    this.online = true;
    this.lastError = null;
    await this.refreshAll();
  }

  _handleRpcMessage(msg) {
    if (msg.id !== undefined && msg.method === undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(msg.id);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg.id !== undefined && msg.method) {
      this._handleServerRequest(msg);
      return;
    }

    if (msg.method) {
      this._handleNotification(msg.method, msg.params || {});
    }
  }

  _handleServerRequest(msg) {
    const { id, method, params = {} } = msg;
    const threadId = params.threadId || params.conversationId || null;

    if (
      method === "item/commandExecution/requestApproval" ||
      method === "execCommandApproval"
    ) {
      const approvalId = `cdx-${id}-${Date.now()}`;
      const cmdStr = Array.isArray(params.command)
        ? params.command.join(" ")
        : typeof params.command === "string"
        ? params.command
        : "";
      const netCtx = params.networkApprovalContext
        ? `${params.networkApprovalContext.protocol || "net"}://${params.networkApprovalContext.host}:${params.networkApprovalContext.port || ""}`
        : "";
      const extraNet = params.additionalPermissions?.network?.enabled ? "请求临时开启网络访问权限" : "";
      const avail = Array.isArray(params.availableDecisions) ? params.availableDecisions : null;
      const canSession =
        method === "item/commandExecution/requestApproval" &&
        params.kind !== "humanCommand" &&
        (!avail ||
          avail.includes("acceptForSession") ||
          (Array.isArray(params.proposedNetworkPolicyAmendments) &&
            params.proposedNetworkPolicyAmendments.some((a) => a.action === "allow")) ||
          (Array.isArray(params.proposedExecpolicyAmendment) &&
            params.proposedExecpolicyAmendment.length > 0));
      this.pendingApprovals.set(approvalId, {
        approvalId,
        rpcId: id,
        provider: "codex",
        kind: "command",
        method,
        threadId,
        cwd: cleanWinPath(params.cwd || ""),
        command: cmdStr,
        reason: params.reason || (netCtx ? `请求访问目标主机: ${netCtx}` : extraNet),
        allowSessionScope: canSession,
        summary: netCtx
          ? `请求网络/SSH连接授权 (${netCtx})`
          : extraNet
          ? `请求终端与网络执行授权`
          : "请求执行终端命令授权",
        rawParams: params,
        createdAt: Date.now(),
      });
      this.onSnapshotChange();
      return;
    }

    if (
      method === "item/fileChange/requestApproval" ||
      method === "applyPatchApproval"
    ) {
      const approvalId = `cdx-${id}-${Date.now()}`;
      let files = [];
      let diffPreview = "";
      if (params.fileChanges && typeof params.fileChanges === "object") {
        files = Object.keys(params.fileChanges);
        diffPreview = Object.entries(params.fileChanges)
          .map(([fp, ch]) => `--- ${fp}\n${ch?.unified_diff || ch?.diff || ch?.content || JSON.stringify(ch)}`)
          .join("\n\n")
          .slice(0, 12000);
      } else if (params.itemId && this.liveItems.has(params.itemId)) {
        const tracked = this.liveItems.get(params.itemId);
        const chArr = Array.isArray(tracked?.changes) ? tracked.changes : [];
        files = chArr.map((c) => c.path).filter(Boolean);
        diffPreview = chArr
          .map((c) => `--- ${c.path || "file"}\n${c.diff || ""}`)
          .join("\n\n")
          .slice(0, 12000);
      }
      this.pendingApprovals.set(approvalId, {
        approvalId,
        rpcId: id,
        provider: "codex",
        kind: "fileChange",
        method,
        threadId,
        command: files.length ? files.join(", ") : params.grantRoot || "",
        reason: params.reason || (params.grantRoot ? `授权写入目录: ${params.grantRoot}` : ""),
        diff: diffPreview,
        allowSessionScope: method === "item/fileChange/requestApproval",
        summary: `请求修改本地文件审批${files.length ? ` (${files.length} 个文件)` : ""}`,
        rawParams: params,
        createdAt: Date.now(),
      });
      this.onSnapshotChange();
      return;
    }

    if (method === "item/permissions/requestApproval") {
      const approvalId = `cdx-${id}-${Date.now()}`;
      const perms = params.permissions || {};
      const detail = JSON.stringify(perms, null, 2);
      this.pendingApprovals.set(approvalId, {
        approvalId,
        rpcId: id,
        provider: "codex",
        kind: "permissions",
        method,
        threadId,
        command: params.reason || "附加沙箱读写 / 网络权限",
        reason: params.reason || "",
        diff: detail,
        allowSessionScope: true,
        summary: "请求附加沙箱目录或网络访问权限",
        rawParams: params,
        createdAt: Date.now(),
      });
      this.onSnapshotChange();
      return;
    }

    if (method === "item/tool/requestUserInput") {
      const approvalId = `cdx-${id}-${Date.now()}`;
      const questions = Array.isArray(params.questions) ? params.questions : [];
      this.pendingApprovals.set(approvalId, {
        approvalId,
        rpcId: id,
        provider: "codex",
        kind: "question",
        method,
        threadId,
        questions,
        summary: `Codex 请求您的确认/选择 (${questions[0]?.header || "待回答问题"})`,
        command: questions.map((q) => q.question).join(" / "),
        rawParams: params,
        createdAt: Date.now(),
      });
      this.onSnapshotChange();
      return;
    }

    if (method === "mcpServer/elicitation/request") {
      const approvalId = `cdx-${id}-${Date.now()}`;
      this.pendingApprovals.set(approvalId, {
        approvalId,
        rpcId: id,
        provider: "codex",
        kind: "elicitation",
        method,
        threadId,
        summary: `MCP 插件请求授权 (${params.serverName || "MCP"})`,
        command: params.message || "",
        rawParams: params,
        createdAt: Date.now(),
      });
      this.onSnapshotChange();
      return;
    }

    try {
      this._sendRaw({
        id,
        error: { code: -32601, message: `Unsupported client request: ${method}` },
      });
    } catch {}
  }

  respondApproval(approvalId, decision = "accept", extra = {}) {
    const item = this.pendingApprovals.get(approvalId);
    if (!item) {
      throw new Error("该审批请求已过期或已处理");
    }
    if (item.kind === "permissions") {
      const granted =
        decision === "accept" || decision === "acceptForSession"
          ? item.rawParams?.permissions || {}
          : {};
      this._sendRaw({
        id: item.rpcId,
        result: {
          permissions: granted,
          scope: decision === "acceptForSession" ? "session" : "turn",
        },
      });
    } else if (item.kind === "question") {
      const answersPayload = {};
      const qs = item.questions || [];
      const userAnswers = extra.answers || {};
      for (const q of qs) {
        const val = userAnswers[q.id] || extra.customText || (q.options?.[0]?.label ?? "");
        answersPayload[q.id] = {
          answers: Array.isArray(val) ? val : [String(val)],
        };
      }
      this._sendRaw({
        id: item.rpcId,
        result: { answers: answersPayload },
      });
    } else if (item.kind === "elicitation") {
      const action = decision === "accept" || decision === "acceptForSession" ? "accept" : "decline";
      this._sendRaw({
        id: item.rpcId,
        result: { action, content: extra.content || {} },
      });
    } else if (item.method === "execCommandApproval" || item.method === "applyPatchApproval") {
      const legacyDecision =
        decision === "acceptForSession"
          ? "approved_for_session"
          : decision === "accept"
          ? "approved"
          : "denied";
      this._sendRaw({
        id: item.rpcId,
        result: { decision: legacyDecision },
      });
    } else {
      let v2Decision =
        decision === "accept" ? "accept" : decision === "acceptForSession" ? "acceptForSession" : "decline";
      if (decision === "acceptForSession") {
        const rp = item.rawParams || {};
        const avail = Array.isArray(rp.availableDecisions) ? rp.availableDecisions : null;
        if (rp.kind === "humanCommand") {
          v2Decision = "accept";
        } else if (avail && !avail.includes("acceptForSession")) {
          const allowNet = (rp.proposedNetworkPolicyAmendments || []).find((a) => a.action === "allow");
          if (allowNet) {
            v2Decision = { applyNetworkPolicyAmendment: { network_policy_amendment: allowNet } };
          } else if (Array.isArray(rp.proposedExecpolicyAmendment) && rp.proposedExecpolicyAmendment.length > 0) {
            v2Decision = {
              acceptWithExecpolicyAmendment: { execpolicy_amendment: rp.proposedExecpolicyAmendment },
            };
          } else {
            v2Decision = "accept";
          }
        }
      }
      this._sendRaw({
        id: item.rpcId,
        result: { decision: v2Decision },
      });
    }

    this.pendingApprovals.delete(approvalId);
    this.onSnapshotChange();
    return { ok: true };
  }

  _handleNotification(method, params) {
    if (method === "account/rateLimits/updated") {
      if (params.rateLimits) {
        this.rateLimits = params.rateLimits;
        this.onSnapshotChange();
      }
    } else if (method === "thread/tokenUsage/updated") {
      const total = params.tokenUsage?.total?.totalTokens;
      if (params.threadId && typeof total === "number") {
        this.threadTokens.set(params.threadId, total);
        const existing = this.threadsMap.get(params.threadId);
        if (existing) {
          existing.totalTokens = total;
          this.onSnapshotChange();
        }
      }
    } else if (method === "turn/started") {
      const tid = params.threadId;
      const turnId = params.turn?.id || params.turnId;
      if (tid) {
        this._cancelUnsubscribe(tid);
        this.lastTurnErrors.delete(tid);
        if (turnId) this.activeTurns.set(tid, turnId);
        const existing = this.threadsMap.get(tid) || this._normalizeThreadSummary({id:tid});
        existing.status = "running";
        existing.updatedAtMs = Date.now();
        if (existing.desktop) existing.desktop = {};
        this.threadsMap.set(tid, existing);
        if (turnId) this.activity.set(tid, activityFor(existing.path, turnId, toEpochMs(params.turn?.startedAt) || Date.now()));
        this.onSnapshotChange();
      }
    } else if (method === "error") {
      if (params.threadId && params.willRetry === false && params.error?.message) {
        this.lastTurnErrors.set(params.threadId, params.error.message);
      }
    } else if (method === "turn/completed") {
      const tid = params.threadId;
      if (tid) {
        const turnId = params.turn?.id || params.turnId || this.activeTurns.get(tid);
        if (this.activeTurns.has(tid) && turnId !== this.activeTurns.get(tid)) return;
        this.activeTurns.delete(tid);
        this.activity.delete(tid);
        this.commandSequence.delete(tid);
        this.rolloutCache.delete(tid);
        for (const [apId, ap] of this.pendingApprovals) {
          if (ap.threadId === tid) this.pendingApprovals.delete(apId);
        }
        if (params.turn?.error?.message) {
          this.lastTurnErrors.set(tid, params.turn.error.message);
        }
        const status = params.turn?.error || this.lastTurnErrors.has(tid) ? "failed" : params.turn?.status || "unknown";
        this.outcomes.set(tid, { turnId, status, ts: Date.now() });
        const existing = this.threadsMap.get(tid);
        if (existing) {
          existing.status = "idle";
          existing.updatedAtMs = Date.now();
        }
        this.onStreamEvent({
          type: "stream_event",
          provider: "codex",
          conversationId: tid,
          eventKind: "turn_completed",
          turnId, status,
        });
        // Drop our subscription. The app-server may retain the idle writer.
        this._scheduleUnsubscribe(tid, 1500);
        this.onSnapshotChange();
        this.refreshAll().catch(() => {});
      }
    } else if (method === "serverRequest/resolved") {
      const reqId = params.requestId;
      if (reqId !== undefined) {
        let removed = false;
        for (const [apId, ap] of this.pendingApprovals) {
          if (ap.rpcId === reqId) {
            this.pendingApprovals.delete(apId);
            removed = true;
          }
        }
        if (removed) this.onSnapshotChange();
      }
    } else if (method === "item/commandExecution/outputDelta") {
      const live = this.commandItems.get(params.itemId);
      if (live && live.threadId === params.threadId && params.delta) {
        live.entry.output = outputTail((live.entry.output || "") + params.delta);
        this.commandSequence.set(params.threadId, (this.commandSequence.get(params.threadId) || 0) + 1);
      }
    } else if ((method === "item/started" || method === "item/completed") && params.item?.id) {
      if (method === "item/started") this.liveItems.set(params.item.id, params.item);
      else this.liveItems.delete(params.item.id);
      const item = params.item;
      if (item.type === "commandExecution" && params.threadId) {
        const entry = this.commandItems.get(item.id)?.entry || commandItem(item, Date.now());
        mergeResult(entry, item);
        if (method === "item/started") entry.status = "running";
        this.commandItems.set(item.id, { threadId: params.threadId, entry, turnId: params.turnId });
        this.commandSequence.set(params.threadId, (this.commandSequence.get(params.threadId) || 0) + 1);
        if (this.commandItems.size > 200) this.commandItems.delete(this.commandItems.keys().next().value);
        this.onSnapshotChange();
      }
      if (this.liveItems.size > 300) {
        const firstKey = this.liveItems.keys().next().value;
        this.liveItems.delete(firstKey);
      }
    } else if (
      method === "item/guardianApprovalReview/started" ||
      method === "item/guardianApprovalReview/completed"
    ) {
      const tid = params.threadId;
      const revId = params.reviewId || `${tid}-${params.startedAtMs || Date.now()}`;
      if (tid) {
        if (!this.liveGuardianReviews.has(tid)) {
          this.liveGuardianReviews.set(tid, new Map());
        }
        const act = summarizeGuardianAction(params.action);
        const rev = params.review || {};
        this.liveGuardianReviews.get(tid).set(revId, {
          reviewId: revId,
          ts: params.completedAtMs || params.startedAtMs || Date.now(),
          status: rev.status || (method.endsWith("started") ? "inProgress" : "approved"),
          riskLevel: rev.riskLevel || null,
          userAuthorization: rev.userAuthorization || null,
          rationale: rev.rationale || "",
          actionSummary: act.summary,
          actionDetail: act.detail,
        });
        this.onStreamEvent({
          type: "stream_event",
          provider: "codex",
          conversationId: tid,
          eventKind: "refresh_detail",
        });
      }
    } else if (method === "item/agentMessage/delta") {
      if (params.threadId && params.delta) {
        this.onStreamEvent({
          type: "stream_event",
          provider: "codex",
          conversationId: params.threadId,
          eventKind: "delta",
          text: params.delta,
        });
      }
    } else if (
      method === "thread/started" ||
      method === "thread/name/updated" ||
      method === "thread/archived" ||
      method === "thread/unarchived" ||
      method === "thread/deleted"
    ) {
      this.refreshThreads().then(() => this.onSnapshotChange()).catch(() => {});
    }
  }

  _normalizeThreadSummary(t, archived = false) {
    const id = t.id;
    const isRunning =
      this.activeTurns.has(id) ||
      t.status === "running" ||
      t.status?.type === "active";
    const updatedAtMs = toEpochMs(t.updatedAt) || toEpochMs(t.createdAt) || Date.now();
    return {
      id,
      provider: "codex",
      desktop: t.originator === "Codex Desktop" ? { unavailable: true } : undefined,
      title:
        (t.name && t.name.trim()) ||
        (t.preview && t.preview.trim().slice(0, 80)) ||
        `Codex 会话 ${id.slice(0, 8)}`,
      cwd: cleanWinPath(t.cwd || ""),
      path: cleanWinPath(t.path || ""),
      status: isRunning ? "running" : "idle",
      archived: !!archived,
      pinned: false,
      starred: false,
      updatedAtMs,
      totalTokens: this.threadTokens.get(id) || null,
    };
  }

  // Independent of account, usage and Antigravity polling. Only state changes
  // require a full snapshot. A log advance emits one small, thread-scoped event.
  async refreshActivity() {
    if (!this.online || this.pollingActivity) return;
    this.pollingActivity = true;
    try {
      const desktop = this.scanRunning();
      let changed = false;
      let ended = false;
      const turns = new Map();
      for (const [id, row] of desktop || []) {
        if (this.desktop.owned(id)) continue;
        const summary = this.threadsMap.get(id) || this._normalizeThreadSummary(row);
        if (summary.desktop?.turnId !== row.turnId || summary.status !== "running") {
          summary.desktop = {turnId:row.turnId};
          summary.status = "running";
          summary.updatedAtMs = Math.max(summary.updatedAtMs, row.startedAtMs || 0);
          this.threadsMap.set(id, summary);
          changed = true;
        }
        if (row.path) summary.path = cleanWinPath(row.path);
        turns.set(id, row.turnId);
      }
      for (const [id, turn] of this.activeTurns) turns.set(id, turn);
      for (const [id, turnId] of turns) {
        const summary = this.threadsMap.get(id);
        if (!summary) continue;
        const old = this.activity.get(id);
        const start = this.activeTurns.has(id) ? old?.startedAtMs || summary.updatedAtMs : desktop.get(id).startedAtMs;
        const next = activityFor(summary.path, turnId, start, old, this.commandSequence.get(id));
        if (old === next) continue;
        this.activity.set(id, next);
        if (old?.turnId !== turnId) changed = true;
        else this.onStreamEvent({type:"stream_event", provider:"codex", conversationId:id, eventKind:"activity", activity:next});
      }
      if (desktop) {
        for (const [id, summary] of this.threadsMap) {
          if (summary.desktop?.turnId && !turns.has(id)) ended = true;
        }
        for (const id of this.activity.keys()) {
          if (!turns.has(id)) {
            this.activity.delete(id);
            this.rolloutCache.delete(id);
            this.commandSequence.delete(id);
          }
        }
      }
      if (changed) this.onSnapshotChange();
      if (ended) {
        await this.refreshThreads();
        this.onSnapshotChange();
      }
    } finally {
      this.pollingActivity = false;
    }
  }

  async refreshThreads() {
    if (!this.online) return;
    const commonParams = {
      useStateDbOnly: true,
      sortKey: "updated_at",
      sourceKinds: ["cli", "vscode", "exec", "appServer"],
    };
    const [activeRes, archivedRes] = await Promise.allSettled([
      this.request("thread/list", { ...commonParams, limit: 50, archived: false }),
      this.request("thread/list", { ...commonParams, limit: 25, archived: true }),
    ]);

    const nextMap = new Map();
    if (activeRes.status === "fulfilled" && Array.isArray(activeRes.value?.data)) {
      for (const t of activeRes.value.data) {
        nextMap.set(t.id, this._normalizeThreadSummary(t, false));
      }
    }
    if (archivedRes.status === "fulfilled" && Array.isArray(archivedRes.value?.data)) {
      for (const t of archivedRes.value.data) {
        if (!nextMap.has(t.id)) {
          nextMap.set(t.id, this._normalizeThreadSummary(t, true));
        }
      }
    }
    // Do not drop a running conversation just because it fell outside a page.
    for (const [id, current] of this.threadsMap) {
      if (!nextMap.has(id) && (this.activeTurns.has(id) || current.desktop?.turnId)) {
        nextMap.set(id, { ...current, status:this.activeTurns.has(id) ? "running" : "idle" });
      }
    }
    const rows = this.desktop.inspect(nextMap.keys());
    const locked = [...(rows || [])].filter(([id, info]) => info.writerLocked && !this.desktop.owned(id)).map(([id]) => id);
    const external = await this.desktop.externalWriters(locked).catch(() => null);
    for (const [id, summary] of nextMap) {
      const info = rows?.get(id);
      const previous = this.threadsMap.get(id)?.desktop;
      if (!info && !summary.desktop && !previous) continue;
      summary.desktop = {};
      if (this.desktop.owned(id)) continue;
      if (!info || info.unavailable || (info.writerLocked && !external)) {
        summary.desktop.unavailable = true;
        if (previous?.turnId) summary.status = "running";
      } else if (info.turnId && !info.archived) {
        summary.desktop.turnId = info.turnId;
        summary.status = "running";
      } else {
        summary.desktop.lastTurnId = info.lastTurnId;
        if (external?.has(id)) summary.desktop.writerLocked = true;
        if (info.outcome && (previous?.turnId === info.outcome.turnId ||
            (previous?.writerLocked && previous.lastTurnId !== info.outcome.turnId))) {
          this.outcomes.set(id, info.outcome);
        }
      }
    }
    this.threadsMap = nextMap;
  }

  async refreshUsage() {
    if (!this.online) return;
    const [rlRes, tokRes, modRes] = await Promise.allSettled([
      this.request("account/rateLimits/read", null),
      this.request("account/usage/read", null),
      this.models.length ? Promise.resolve(null) : this.request("model/list", {}),
    ]);

    if (rlRes.status === "fulfilled" && rlRes.value) {
      this.rateLimits = rlRes.value.rateLimits || rlRes.value;
    }
    if (tokRes.status === "fulfilled" && tokRes.value) {
      this.tokenUsage = tokRes.value;
    }
    if (modRes.status === "fulfilled" && modRes.value?.data) {
      this.models = modRes.value.data;
    }
  }

  async refreshProjects() {
    if (!this.online) return;
    try {
      const res = await this.request("project/list", { limit: 100 }, 10000);
      if (Array.isArray(res?.data)) {
        this.projects = res.data;
      }
    } catch {}
  }

  async _resolveProjectIdForCwd(rawCwd, parentThreadId = null) {
    const normTarget = cleanWinPath(rawCwd || "")
      .replace(/[\\/]+$/, "")
      .toLowerCase();

    if (!this.projects.length) {
      await this.refreshProjects();
    }

    const matchFromProjects = () => {
      if (!normTarget) return null;
      let bestId = null;
      let bestLen = -1;
      for (const p of this.projects) {
        for (const r of p.roots || []) {
          const rp = cleanWinPath(r.path || "")
            .replace(/[\\/]+$/, "")
            .toLowerCase();
          if (!rp) continue;
          if (normTarget === rp) return p.id;
          if (
            (normTarget.startsWith(rp + "\\") || normTarget.startsWith(rp + "/")) &&
            rp.length > bestLen
          ) {
            bestLen = rp.length;
            bestId = p.id;
          }
        }
      }
      return bestId;
    };

    let found = matchFromProjects();
    if (found) return found;

    await this.refreshProjects();
    found = matchFromProjects();
    if (found) return found;

    if (parentThreadId) {
      try {
        const pr = await this.request("thread/read", {
          threadId: parentThreadId,
          includeTurns: false,
        });
        if (pr?.thread?.projectId) return pr.thread.projectId;
      } catch {}
    }

    const cleanCwd = cleanWinPath(rawCwd || "").replace(/[\\/]+$/, "");
    if (cleanCwd && fs.existsSync(cleanCwd)) {
      try {
        const created = await this.request("project/create", {
          idempotencyKey: `ai-online:${normTarget}`,
          name: path.basename(cleanCwd) || cleanCwd,
          roots: [{ path: cleanCwd }],
        });
        if (created?.project?.id) {
          await this.refreshProjects();
          return created.project.id;
        }
      } catch {}
    }

    return null;
  }

  async _ensureThreadProjectAssigned(threadId, rawCwd, parentThreadId = null) {
    if (!threadId) return null;
    try {
      const projectId = await this._resolveProjectIdForCwd(rawCwd, parentThreadId);
      if (projectId) {
        await this.request("thread/metadata/update", { threadId, projectId }, 10000);
        return projectId;
      }
    } catch {}
    return null;
  }

  async refreshAll() {
    if (!this.online) return;
    await Promise.allSettled([this.refreshUsage(), this.refreshThreads(), this.refreshProjects()]);
    this.onSnapshotChange();
  }

  getSnapshot() {
    return {
      online: this.online,
      error: this.lastError,
      usage: {
        rateLimits: this.rateLimits,
        tokenUsage: this.tokenUsage,
      },
      models: this.models.slice(0, 20),
      conversations: Array.from(this.threadsMap.values(), c => ({
        ...c, activeTurnId: this.activeTurns.get(c.id), outcome: this.outcomes.get(c.id),
        activity: c.status === "running" ? this.activity.get(c.id) : undefined,
      })),
    };
  }

  getPendingApprovals() {
    return Array.from(this.pendingApprovals.values());
  }

  _parseRolloutJsonl(rawFilePath, cwd, fallbackTs, cache = null) {
    let entries = [];
    const filePath = cleanWinPath(rawFilePath);
    if (!filePath || !fs.existsSync(filePath)) return entries;
    try {
      const {text:raw, append, cursor} = readRolloutWindow(filePath, cache?.cursor, !!cache);
      if (append) entries = cache.entries.map(e => ({...e}));
      const seenUserTexts = new Set(entries.filter(e=>e.kind==="user").map(e=>e.text));
      const seenImageViewIds = new Set();
      const tools = new Map(entries.filter(e=>e.callId).map(e=>[e.callId,e]));
      function addTool(tool) {
        if (tool.callId && tools.has(tool.callId)) {
          const existing = tools.get(tool.callId);
          if (!existing.args) existing.args = tool.args;
          if (tool.exitCode != null || tool.output) mergeResult(existing, tool);
          return;
        }
        if (tool.callId) tools.set(tool.callId, tool);
        entries.push(tool);
      }

      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          const ts = toEpochMs(ev.timestamp) || fallbackTs || Date.now();
          const p = ev.payload || {};

          if (ev.type === "response_item") {
            if (p.type === "message" && (p.role === "user" || p.role === "assistant")) {
              const parts = Array.isArray(p.content) ? p.content : [];
              const textChunks = [];
              const images = [];
              for (const c of parts) {
                if (c.type === "input_image" || c.type === "image") {
                  const rawUrl = c.image_url || c.url || "";
                  const rawPath = c.path || c.file_path || "";
                  if (rawPath) {
                    const cp = cleanWinPath(rawPath);
                    if (fs.existsSync(cp)) images.push({ localPath: cp, caption: path.basename(cp) });
                  } else if (typeof rawUrl === "string" && rawUrl.startsWith("data:image/")) {
                    const saved = materializeDataUrlImage(rawUrl);
                    if (saved) images.push({ localPath: saved });
                  } else if (typeof rawUrl === "string" && /^https?:\/\//i.test(rawUrl)) {
                    images.push({ url: rawUrl });
                  }
                } else {
                  const t = c.text || c.input_text || c.output_text || "";
                  if (t) textChunks.push(t);
                }
              }
              const text = textChunks.join("\n").trim();
              if (!text && images.length === 0) continue;

              // Skip injected system/environment context blocks in user role
              if (
                p.role === "user" &&
                images.length === 0 &&
                (text.startsWith("<environment_context>") ||
                  text.startsWith("<permissions instructions>") ||
                  text.startsWith("<app-context>") ||
                  text.startsWith("<codex_apps_client_time_context>") ||
                  text.startsWith("# AGENTS.md instructions"))
              ) {
                continue;
              }

              // Also auto-attach local image files mentioned in assistant reply text
              if (p.role === "assistant" && text) {
                for (const extraImg of extractInlineLocalImagesFromText(text, cwd)) {
                  if (!images.some((x) => x.localPath === extraImg.localPath)) {
                    images.push(extraImg);
                  }
                }
              }

              if (p.role === "user" && text) seenUserTexts.add(text);
              entries.push({
                kind: p.role === "user" ? "user" : "assistant",
                text,
                images: images.length ? images : undefined,
                ts,
              });
            } else if (p.type === "reasoning") {
              const sumArr = Array.isArray(p.summary) ? p.summary : [];
              const sTxt = sumArr
                .map((s) => (typeof s === "string" ? s : s.text || ""))
                .filter(Boolean)
                .join("\n")
                .trim();
              if (sTxt) entries.push({ kind: "thinking", text: sTxt, ts });
            } else if (p.type === "function_call" || p.type === "custom_tool_call") {
              const rawArgs =
                typeof p.arguments === "string"
                  ? p.arguments
                  : typeof p.input === "string"
                  ? p.input
                  : JSON.stringify(p.arguments || p.input || {}, null, 2);
              const toolImages = [];
              try {
                const parsedArgs = typeof p.arguments === "string" ? JSON.parse(p.arguments) : p.arguments;
                const cand = parsedArgs?.path || parsedArgs?.file_path || parsedArgs?.image_path;
                if (typeof cand === "string") {
                  const cp = cleanWinPath(cand);
                  if (IMG_EXT_RE.test(cp) && fs.existsSync(cp)) {
                    toolImages.push({ localPath: cp, caption: path.basename(cp) });
                  }
                }
              } catch {}
              addTool({
                kind: "tool",
                callId: p.call_id || p.id,
                title: `工具调用: ${p.name || p.call_id || "tool"}`,
                status: p.status || (ts >= cache?.startedAtMs ? "running" : "unknown"),
                args: rawArgs.slice(0, 4000),
                images: toolImages.length ? toolImages : undefined,
                ts,
              });
            } else if (p.type === "custom_tool_call_output" || p.type === "function_call_output") {
              const tool = tools.get(p.call_id || p.id);
              if (tool) {
                if (tool.status === "running") tool.status = "unknown";
                mergeResult(tool, p);
              }
              if (Array.isArray(p.output)) {
                const outImgs = [];
                for (const item of p.output) {
                  if (item?.type === "input_image" && item.image_url?.startsWith("data:image/")) {
                    const saved = materializeDataUrlImage(item.image_url);
                    if (saved) outImgs.push({ localPath: saved });
                  }
                }
                if (tool && outImgs.length) tool.images = [...(tool.images || []), ...outImgs];
                else if (outImgs.length > 0) {
                  entries.push({
                    kind: "assistant",
                    text: `🖼️ 工具输出图片 (${outImgs.length} 张)`,
                    images: outImgs,
                    ts,
                  });
                }
              }
            } else if (p.type === "local_shell_call") {
              const cmdArr = p.action?.command || [];
              const cmdStr = Array.isArray(cmdArr) ? cmdArr.join(" ") : String(cmdArr);
              addTool({
                kind: "tool",
                callId: p.call_id || p.id,
                title: `终端命令: ${cmdStr.slice(0, 90)}`,
                status: p.status || (ts >= cache?.startedAtMs ? "running" : "unknown"),
                args: cmdStr.slice(0, 4000),
                ts,
              });
            }
          } else if (ev.type === "event_msg") {
            if (p.type === "exec_command_begin" || p.type === "exec_command_end") {
              const tool = tools.get(p.call_id);
              if (tool) mergeResult(tool, p.type === "exec_command_begin" ? { status: "running" } : p);
              else addTool(commandItem(p, ts));
            } else if (p.type === "user_message" && p.message) {
              const t = String(p.message).trim();
              if (t && !seenUserTexts.has(t)) {
                seenUserTexts.add(t);
                entries.push({ kind: "user", text: t, ts });
              }
            } else if (p.type === "item_completed" && p.item) {
              const it = p.item;
              const itType = String(it.type || "");
              if (/^commandExecution$/i.test(itType)) {
                if (tools.has(it.id)) mergeResult(tools.get(it.id), it);
                else addTool(commandItem(it, ts));
              } else if ((itType === "ImageView" || itType === "imageView") && it.path) {
                const cp = cleanWinPath(it.path);
                const dedupKey = `${it.id || ""}:${cp}`;
                if (!seenImageViewIds.has(dedupKey) && fs.existsSync(cp)) {
                  seenImageViewIds.add(dedupKey);
                  entries.push({
                    kind: "assistant",
                    text: `🖼️ 会话图片：\`${path.basename(cp)}\``,
                    images: [{ localPath: cp, caption: path.basename(cp) }],
                    ts,
                  });
                }
              } else if (itType === "ImageGeneration" || itType === "imageGeneration") {
                const sp = cleanWinPath(it.savedPath || it.saved_path || "");
                if (sp && fs.existsSync(sp)) {
                  entries.push({
                    kind: "assistant",
                    text: it.revisedPrompt ? `🎨 生成图片：${it.revisedPrompt}` : "🎨 已生成图片",
                    images: [{ localPath: sp, caption: path.basename(sp) }],
                    ts,
                  });
                }
              } else if (
                (itType === "exitedReviewMode" || itType === "ExitedReviewMode") &&
                it.review
              ) {
                entries.push({
                  kind: "code_review",
                  title: "📋 Codex 代码审查报告 (/review)",
                  text: String(it.review).trim(),
                  ts,
                });
              } else if (
                (itType === "fileChange" || itType === "FileChange") &&
                Array.isArray(it.changes) &&
                it.changes.length > 0
              ) {
                const fileNames = it.changes.map((c) => path.basename(String(c.path || ""))).filter(Boolean);
                const diffStr = it.changes
                  .map((c) => `--- ${cleanWinPath(c.path || "")}\n${c.diff || ""}`)
                  .join("\n\n")
                  .slice(0, 12000);
                entries.push({
                  kind: "file_diff",
                  title: `📝 文件修改 (${it.changes.length} 个): ${fileNames.join(", ").slice(0, 80)}`,
                  status: it.status || "completed",
                  diff: diffStr,
                  ts,
                });
              }
            }
          }
        } catch {}
      }
      if (cache) {
        cache.cursor = cursor;
        cache.entries = entries.slice(-260).map(e => ({...e}));
      }
    } catch {
      if (cache?.entries) return cache.entries.map(e => ({...e}));
    }
    return entries.slice(-260);
  }

  _readGuardianReviewsForThread(threadId, cache) {
    const reviews = [];
    const seenIds = new Set();
    const files = cache && (cache.reviewFiles ??= new Map());
    const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
    const stateDbPath = path.join(codexHome, "state_5.sqlite");

    if (fs.existsSync(stateDbPath)) {
      let db = null;
      try {
        db = new DatabaseSync(stateDbPath, { open: true, readOnly: true });
        const rows = db
          .prepare(
            "SELECT id, rollout_path, updated_at FROM threads WHERE thread_source = 'guardian_review' ORDER BY updated_at DESC LIMIT 80"
          )
          .all();
        db.close();
        db = null;

        if (files) {
          const ids = new Set(rows.map(r=>r.id));
          for (const id of files.keys()) if (!ids.has(id)) files.delete(id);
        }
        const matchingRollouts = [];
        for (const r of rows) {
          const rPath = cleanWinPath(r.rollout_path || "");
          const known = files?.get(r.id);
          if (known?.path === rPath) {
            if (known.matches) matchingRollouts.push({id:r.id, rPath, updatedAt:r.updated_at});
            continue;
          }
          if (!rPath || !fs.existsSync(rPath)) continue;
          try {
            const fd = fs.openSync(rPath, "r");
            const headBuf = Buffer.alloc(4096);
            const bytesRead = fs.readSync(fd, headBuf, 0, headBuf.length, 0);
            fs.closeSync(fd);
            const headStr = headBuf.subarray(0, bytesRead).toString("utf-8");
            const escId = threadId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const matchRe = new RegExp(`"(?:parent_thread_id|session_id)"\\s*:\\s*"${escId}"`);
            const matches = matchRe.test(headStr);
            if (bytesRead && (matches || headStr.includes("\n"))) files?.set(r.id,{path:rPath,matches});
            if (matches) {
              matchingRollouts.push({ id: r.id, rPath, updatedAt: r.updated_at });
            }
          } catch {}
        }

        // Oldest rollout first so timeline order is chronological
        matchingRollouts.reverse();

        for (const mr of matchingRollouts) {
          try {
            const saved = files?.get(mr.id);
            const {text:raw, append, cursor} = readRolloutWindow(mr.rPath, saved?.cursor, !!saved, Number.MAX_SAFE_INTEGER);
            const items = append ? saved.items : [];
            let pendingAction = append ? saved.pendingAction : null;
            let idx = items.length;
            for (const line of raw.split(/\r?\n/)) {
              if (!line.includes('"response_item"') || !line.includes('"message"')) continue;
              let ev;
              try {
                ev = JSON.parse(line);
              } catch {
                continue;
              }
              if (ev.type !== "response_item" || ev.payload?.type !== "message") continue;
              const role = ev.payload.role;
              const text = (ev.payload.content || [])
                .map((c) => c.text || c.input_text || c.output_text || "")
                .join("\n");
              const ts = toEpochMs(ev.timestamp) || toEpochMs(mr.updatedAt) || Date.now();

              if (role === "user") {
                const marker = "Planned action JSON:";
                const mIdx = text.lastIndexOf(marker);
                if (mIdx !== -1) {
                  let jsonSlice = text.slice(mIdx + marker.length).trim();
                  const endMarker = jsonSlice.indexOf(">>> APPROVAL REQUEST END");
                  if (endMarker !== -1) jsonSlice = jsonSlice.slice(0, endMarker).trim();
                  try {
                    const parsedAct = JSON.parse(jsonSlice);
                    pendingAction = summarizeGuardianAction(parsedAct);
                  } catch {
                    pendingAction = {
                      summary: jsonSlice.replace(/\s+/g, " ").slice(0, 90),
                      detail: jsonSlice.slice(0, 1500),
                    };
                  }
                }
              } else if (role === "assistant" && text.trim().startsWith("{")) {
                try {
                  const verdict = JSON.parse(text.trim());
                  const outcome = verdict.outcome || verdict.status || "allow";
                  const revId = `${mr.id}-${++idx}`;
                  items.push({
                    reviewId: revId,
                    ts,
                    status: outcome === "deny" || outcome === "denied" ? "denied" : "approved",
                    riskLevel: verdict.risk_level || verdict.riskLevel || "low",
                    userAuthorization: verdict.user_authorization || verdict.userAuthorization || null,
                    rationale: verdict.rationale || (outcome === "allow" ? "Guardian 安全策略自动放行" : "Guardian 安全策略拦截"),
                    actionSummary: pendingAction?.summary || "受控工具/命令动作评估",
                    actionDetail: pendingAction?.detail || "",
                  });
                  pendingAction = null;
                } catch {}
              }
            }
            if (saved) Object.assign(saved,{cursor,items,pendingAction});
            for (const item of items) {
              seenIds.add(item.reviewId);
              reviews.push(item);
            }
          } catch {}
        }
      } catch {
        if (db) {
          try {
            db.close();
          } catch {}
        }
      }
    }

    // Merge any live streaming Guardian review items
    const liveMap = this.liveGuardianReviews.get(threadId);
    if (liveMap) {
      for (const [, lr] of liveMap) {
        if (!seenIds.has(lr.reviewId)) {
          reviews.push(lr);
        }
      }
    }

    reviews.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    return reviews;
  }

  _interleaveGuardianReviews(entries, guardianReviews) {
    if (!guardianReviews.length) return entries;
    if (!entries.length) {
      return [
        {
          kind: "guardian_review_group",
          items: guardianReviews,
          deniedCount: guardianReviews.filter((r) => r.status === "denied").length,
          ts: guardianReviews[guardianReviews.length - 1].ts,
        },
      ];
    }

    // Bucket guardian reviews into their corresponding user turn intervals
    const userIndices = [];
    for (let i = 0; i < entries.length; i++) {
      if (entries[i].kind === "user") userIndices.push(i);
    }
    if (!userIndices.length) {
      return [
        ...entries,
        {
          kind: "guardian_review_group",
          items: guardianReviews,
          deniedCount: guardianReviews.filter((r) => r.status === "denied").length,
          ts: guardianReviews[guardianReviews.length - 1].ts,
        },
      ];
    }

    const buckets = new Map(); // insertBeforeEntryIdx (or entries.length) -> review[]
    for (const gr of guardianReviews) {
      let targetInsertIdx = entries.length;
      for (let u = 0; u < userIndices.length; u++) {
        const curUserTs = entries[userIndices[u]].ts || 0;
        const nextUserIdx = u + 1 < userIndices.length ? userIndices[u + 1] : entries.length;
        const nextUserTs = nextUserIdx < entries.length ? entries[nextUserIdx].ts || Infinity : Infinity;
        if (gr.ts >= curUserTs - 2000 && gr.ts < nextUserTs) {
          // Place right before the final assistant answer of this turn if possible, or at turn end
          targetInsertIdx = nextUserIdx;
          for (let k = nextUserIdx - 1; k > userIndices[u]; k--) {
            if (entries[k].kind === "assistant" && !String(entries[k].text || "").startsWith("🖼️")) {
              targetInsertIdx = k;
              break;
            }
          }
          break;
        }
      }
      if (!buckets.has(targetInsertIdx)) buckets.set(targetInsertIdx, []);
      buckets.get(targetInsertIdx).push(gr);
    }

    const merged = [];
    for (let i = 0; i <= entries.length; i++) {
      const grp = buckets.get(i);
      if (grp && grp.length) {
        merged.push({
          kind: "guardian_review_group",
          items: grp,
          deniedCount: grp.filter((r) => r.status === "denied").length,
          ts: grp[grp.length - 1].ts,
        });
      }
      if (i < entries.length) merged.push(entries[i]);
    }
    return merged;
  }

  async getConversation(threadId, after = null) {
    const summary = this.threadsMap.get(threadId);
    const turnId = this.activeTurns.get(threadId) || summary?.desktop?.turnId;
    let cache;
    if (turnId) {
      cache = this.rolloutCache.get(threadId);
      if (cache?.turnId !== turnId) cache = {turnId, startedAtMs:this.activity.get(threadId)?.startedAtMs};
      this.rolloutCache.delete(threadId);
      this.rolloutCache.set(threadId, cache);
      if (this.rolloutCache.size > 6) this.rolloutCache.delete(this.rolloutCache.keys().next().value);
    }
    let thread = null;
    // Avoid waiting for a cross-process full-history RPC on every live update.
    let rolloutEntries = turnId && summary?.path ?
      this._parseRolloutJsonl(summary.path, summary.cwd, summary.updatedAtMs, cache) : null;
    if (!cache?.cursor && !rolloutEntries?.length) {
      try {
        const res = await this.request("thread/read", { threadId, includeTurns:true });
        thread = res?.thread;
      } catch {}
    }

    if (!thread && !summary) {
      throw new Error("未找到指定的 Codex 会话");
    }

    const cwd = cleanWinPath(thread?.cwd || summary?.cwd || "");
    const rolloutPath = cleanWinPath(thread?.path || summary?.path || "");

    if (!rolloutEntries || (!cache?.cursor && thread?.path)) {
      rolloutEntries = this._parseRolloutJsonl(rolloutPath, cwd, summary?.updatedAtMs, cache);
    }

    // If rolloutPath wasn't present (e.g. brand-new ephemeral thread), fall back to thread.turns
    let finalEntries = rolloutEntries;
    if (finalEntries.length === 0 && Array.isArray(thread?.turns)) {
      const memEntries = [];
      for (const turn of thread.turns) {
        const ts = toEpochMs(turn.startedAt) || toEpochMs(thread?.updatedAt) || Date.now();
        for (const item of turn.items || []) {
          if (item.type === "userMessage") {
            const textArr = [];
            const images = [];
            for (const c of item.content || []) {
              if (c.type === "text" && c.text) textArr.push(c.text);
              else if (c.type === "localImage" && c.path) {
                const cp = cleanWinPath(c.path);
                images.push({ localPath: cp, caption: path.basename(cp) });
              }
            }
            if (textArr.length || images.length) {
              memEntries.push({
                kind: "user",
                text: textArr.join("\n").trim(),
                images: images.length ? images : undefined,
                ts,
              });
            }
          } else if (item.type === "commandExecution") {
            memEntries.push(commandItem(item, ts));
          } else if (item.type === "agentMessage" && item.text) {
            memEntries.push({ kind: "assistant", text: item.text, ts });
          } else if (item.type === "exitedReviewMode" && item.review) {
            memEntries.push({
              kind: "code_review",
              title: "📋 Codex 代码审查报告 (/review)",
              text: item.review,
              ts,
            });
          } else if (item.type === "imageView" && item.path) {
            const cp = cleanWinPath(item.path);
            memEntries.push({
              kind: "assistant",
              text: `🖼️ 会话图片：\`${path.basename(cp)}\``,
              images: [{ localPath: cp, caption: path.basename(cp) }],
              ts,
            });
          }
        }
      }
      finalEntries = memEntries;
    }

    const byCall = new Map(finalEntries.filter(e => e.callId).map(e => [e.callId, e]));
    // Rollouts often include a call before its output. Prefer a matching structured result.
    for (const turn of thread?.turns || []) {
      for (const item of turn.items || []) {
        if (item.type === "commandExecution" && byCall.has(item.id)) {
          mergeResult(byCall.get(item.id), item);
        }
      }
    }
    for (const live of this.commandItems.values()) {
      if (live.threadId !== threadId) continue;
      const entry = byCall.get(live.entry.callId);
      if (entry) {
        if ((entry.exitCode == null && entry.status !== "failed") || live.entry.exitCode != null) {
          Object.assign(entry, live.entry, { ts: entry.ts, args: live.entry.args || entry.args });
        }
      } else if (this.activeTurns.has(threadId) && live.turnId === this.activeTurns.get(threadId)) {
        finalEntries.push({ ...live.entry });
      }
    }
    const guardianReviews = this._readGuardianReviewsForThread(threadId, cache);
    if (guardianReviews.length > 0) {
      finalEntries = this._interleaveGuardianReviews(finalEntries, guardianReviews);
    }

    const codeReviews = finalEntries.filter((e) => e.kind === "code_review");
    const fileDiffs = finalEntries.filter((e) => e.kind === "file_diff");

    const lastErr = this.lastTurnErrors.get(threadId);
    if (lastErr) {
      finalEntries.push({
        kind: "assistant",
        text: `⚠️ 上一轮执行返回错误：\n\`\`\`\n${lastErr}\n\`\`\``,
        ts: Date.now(),
      });
    }

    const permissionMode = this._detectThreadPermissionMode(threadId, rolloutPath);
    const desktopQueue = summary?.desktop && !this.desktop.owned(threadId) && !summary.archived
      ? await this.desktop.list(threadId).catch(() => ({ unavailable: true, items: [] })) : undefined;

    // A command can finish in place. Send the changed suffix starting at the
    // first differing entry. A stale/foreign cursor always gets a full detail.
    let keep = 0, drop = 0;
    let revision;
    let entries = finalEntries;
    let reuseTimeline = false;
    if (cache) {
      const hashes = finalEntries.map(entry => crypto.createHash("sha256").update(JSON.stringify(entry)).digest("hex"));
      if (after && after === cache.revision) {
        // When a long conversation advances, the 260-entry window drops its oldest rows.
        drop = hashes.length ? Math.max(0, cache.hashes.indexOf(hashes[0])) : 0;
        while (keep < hashes.length && hashes[keep] === cache.hashes[drop + keep]) ++keep;
        // A late command result or a moving audit group can change an early
        // entry. Refer to unchanged later rows by index instead of resending them.
        const indices = new Map(cache.hashes.map((h,i)=>[h,i]));
        entries = finalEntries.slice(keep).map((entry,i) => {
          const reuse = indices.get(hashes[keep+i]);
          return reuse == null ? entry : {reuse};
        });
        reuseTimeline = true;
      }
      revision = crypto.createHash("sha256").update(threadId + "/" + turnId + "/" + hashes.join("")).digest("hex");
      cache.hashes = hashes;
      cache.revision = revision;
    }
    return {
      id: threadId,
      provider: "codex",
      revision,
      drop: drop || undefined,
      keep: keep || undefined,
      title:
        (thread?.name && thread.name.trim()) ||
        summary?.title ||
        `Codex ${threadId.slice(0, 8)}`,
      cwd,
      status: this.activeTurns.has(threadId) || summary?.desktop?.turnId ? "running" : "idle",
      desktop: summary?.desktop,
      desktopQueue,
      permissionMode,
      totalTokens: this.threadTokens.get(threadId) || null,
      reviewCenter: reuseTimeline ? {fromEntries:true,fileDiffCount:fileDiffs.length} : {
        guardianReviews,
        codeReviews,
        fileDiffCount: fileDiffs.length,
      },
      entries,
    };
  }

  _detectThreadPermissionMode(threadId, rolloutPath = "") {
    if (this.threadPermissionModes.has(threadId)) {
      return this.threadPermissionModes.get(threadId);
    }
    const cleanRollout = cleanWinPath(rolloutPath || "");
    if (cleanRollout && fs.existsSync(cleanRollout)) {
      try {
        const stat = fs.statSync(cleanRollout);
        const tailBytes = Math.min(stat.size, 65536);
        const fd = fs.openSync(cleanRollout, "r");
        const buf = Buffer.alloc(tailBytes);
        fs.readSync(fd, buf, 0, tailBytes, stat.size - tailBytes);
        fs.closeSync(fd);
        const lines = buf.toString("utf-8").split(/\r?\n/).reverse();
        for (const line of lines) {
          if (!line.trim()) continue;
          if (!line.includes("approval_policy") && !line.includes("sandbox_policy")) continue;
          try {
            const ev = JSON.parse(line);
            const settings =
              ev.type === "turn_context"
                ? ev.payload
                : ev.payload?.type === "thread_settings_applied"
                ? ev.payload.thread_settings
                : null;
            if (!settings) continue;
            const sbStr = JSON.stringify(settings.sandbox_policy || settings.permission_profile || "");
            if (/danger[-_]?full[-_]?access/i.test(sbStr)) {
              return "full-access";
            }
            if (settings.approval_policy === "never") {
              return "never";
            }
            if (
              settings.approvals_reviewer === "auto_review" ||
              settings.approvals_reviewer === "guardian_subagent"
            ) {
              return "guardian";
            }
            return "on-request";
          } catch {}
        }
      } catch {}
    }
    return "on-request";
  }

  _mapApprovalSettings(approvalPolicy, prevMode = null) {
    if (approvalPolicy === "full-access") {
      return {
        mode: "full-access",
        approvalPolicy: "never",
        approvalsReviewer: "user",
        sandboxPolicy: { type: "dangerFullAccess" },
      };
    }
    const restoreSandbox =
      prevMode === "full-access" ? { type: "workspaceWrite" } : undefined;
    if (approvalPolicy === "guardian") {
      return {
        mode: "guardian",
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        sandboxPolicy: restoreSandbox,
      };
    }
    if (approvalPolicy === "never") {
      return {
        mode: "never",
        approvalPolicy: "never",
        approvalsReviewer: "user",
        sandboxPolicy: restoreSandbox,
      };
    }
    // Default to "on-request" (Ask for approval) so network/SSH/outside-sandbox prompts work cleanly
    return {
      mode: "on-request",
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandboxPolicy: restoreSandbox,
    };
  }

  _rememberLoadedThread(id, response) {
    this.loadedThreads.add(id);
    this.loadedModels.set(id, {
      model: response?.model || response?.thread?.model,
      provider: response?.modelProvider || response?.thread?.modelProvider,
    });
  }

  async _checkTurnModel(threadId, selected) {
    const current = this.loadedModels.get(threadId);
    const model = selected || current?.model;
    const matches = m => typeof m === "string" ? m === model : m.id === model || m.model === model;
    if (!model || current?.provider !== "openai" || this.models.some(matches)) return;
    // Only reject a confirmed mismatch. Custom providers, API keys, hidden
    // models and an unavailable catalog must not be treated as unsupported.
    try {
      const info = await this.request("account/read", {refreshToken:false}, 5000);
      if (info?.account?.type !== "chatgpt") return;
      const seen = new Set();
      let cursor;
      do {
        const page = await this.request("model/list", {includeHidden:true, limit:100, cursor}, 5000);
        if (!page?.data?.length || page.data.some(matches)) return;
        cursor = page.nextCursor;
        if (seen.has(cursor)) return;
        seen.add(cursor);
      } while (cursor);
    } catch { return; }
    throw new Error("本机网页桥接的 Codex 暂不支持模型 " + model + "。消息未发送，请在模型菜单选择可用模型或更新桥接程序。");
  }

  async createConversation({ title, cwd, prompt, model, sandbox, approvalPolicy, imagePaths = [] }) {
    const targetCwd = cleanWinPath(cwd || process.cwd());
    const projectId = await this._resolveProjectIdForCwd(targetCwd);
    const effectiveMode =
      sandbox === "dangerFullAccess" && !approvalPolicy ? "full-access" : approvalPolicy || "on-request";
    const apCfg = this._mapApprovalSettings(effectiveMode);
    const startParams = {
      cwd: targetCwd,
      sandbox: effectiveMode === "full-access" ? "danger-full-access" : SANDBOX_MAP[sandbox] || "workspace-write",
      approvalPolicy: apCfg.approvalPolicy,
      approvalsReviewer: apCfg.approvalsReviewer,
      threadSource: "user",
    };
    if (projectId) startParams.projectId = projectId;
    if (model) startParams.model = model;

    const startRes = await this.request("thread/start", startParams);
    const threadId = startRes?.thread?.id;
    if (!threadId) throw new Error("创建 Codex 会话失败：未返回 threadId");
    this._rememberLoadedThread(threadId, startRes);
    this.threadPermissionModes.set(threadId, apCfg.mode);

    if (projectId) {
      await this.request("thread/metadata/update", { threadId, projectId }).catch(() => {});
    }

    if (title && title.trim()) {
      await this.request("thread/name/set", { threadId, name: title.trim() }).catch(() => {});
    }

    const inputItems = [
      ...(imagePaths || []).map((p) => ({ type: "localImage", path: p })),
      ...(prompt && prompt.trim() ? [{ type: "text", text: prompt.trim() }] : []),
    ];

    if (inputItems.length > 0) {
      try {
        await this._checkTurnModel(threadId, model);
        const turnParams = {
          threadId,
          input: inputItems,
          approvalPolicy: apCfg.approvalPolicy,
          approvalsReviewer: apCfg.approvalsReviewer,
          model: model || null,
        };
        if (apCfg.sandboxPolicy) turnParams.sandboxPolicy = apCfg.sandboxPolicy;
        const turnRes = await this.request("turn/start", turnParams);
        if (turnRes?.turn?.id) {
          this.activeTurns.set(threadId, turnRes.turn.id);
        }
      } catch (err) {
        this._scheduleUnsubscribe(threadId, 500);
        throw err;
      }
    } else {
      this._scheduleUnsubscribe(threadId, 1000);
    }

    await this.refreshThreads();
    this.onSnapshotChange();
    return { ok: true, conversationId: threadId };
  }

  _repairRolloutOrdinals(rawFilePath) {
    const filePath = cleanWinPath(rawFilePath);
    if (!filePath || !fs.existsSync(filePath)) return false;
    try {
      const content = fs.readFileSync(filePath, "utf-8");
      const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
      let maxOrd = -1;
      let changed = false;
      const repaired = [];

      for (const line of lines) {
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof obj.ordinal === "number") {
          if (obj.ordinal > maxOrd) maxOrd = obj.ordinal;
          repaired.push(line);
        } else {
          // Drop empty aborted CLI turns (`last_agent_message: null`) that lack ordinals, or assign sequential ordinal
          if (
            obj.type === "event_msg" &&
            (obj.payload?.type === "task_started" ||
              (obj.payload?.type === "task_complete" && obj.payload?.last_agent_message === null))
          ) {
            changed = true;
            continue;
          }
          maxOrd += 1;
          const withOrd = { timestamp: obj.timestamp, ordinal: maxOrd, ...obj };
          repaired.push(JSON.stringify(withOrd));
          changed = true;
        }
      }

      if (changed) {
        fs.writeFileSync(filePath, repaired.join("\n") + "\n", "utf-8");
      }
      return changed;
    } catch {
      return false;
    }
  }

  _checkDesktopWriter(id) {
    if (this.desktop.owned(id)) return;
    const info = this.desktop.current(id, this.threadsMap.get(id)?.desktop);
    if (info?.turnId) throw new Error("桌面 Codex 正在运行，请刷新后使用「排入下一轮」");
    if (info?.writerLocked && this.threadsMap.get(id)?.desktop?.writerLocked) {
      throw new Error("原会话仍由桌面持有，请刷新网页后点「交给桌面」。未创建副本");
    }
    return info;
  }

  async _ensureThreadReadyForWrite(conversationId, approvalPolicyMode = "on-request", allowFork = true) {
    let targetThreadId = conversationId;
    let switchedNotice = null;
    const prevSummary = this.threadsMap.get(targetThreadId);
    const desktop = this._checkDesktopWriter(conversationId);
    if (desktop) {
      if ((await this.desktop.list(conversationId)).items.length) {
        throw new Error("原会话还有桌面排队消息，请先在电脑端确认或撤回");
      }
      this._checkDesktopWriter(conversationId);
      allowFork = false;
    }
    const prevMode = this._detectThreadPermissionMode(targetThreadId, prevSummary?.path);
    const apCfg = this._mapApprovalSettings(approvalPolicyMode, prevMode);
    this._cancelUnsubscribe(targetThreadId);

    if (!this.loadedThreads.has(targetThreadId)) {
      try {
        const resumeRes = await this.request(
          "thread/resume",
          {
            threadId: targetThreadId,
            excludeTurns: true,
            approvalPolicy: apCfg.approvalPolicy,
            approvalsReviewer: apCfg.approvalsReviewer,
          },
          35000
        );
        this._rememberLoadedThread(targetThreadId, resumeRes);
        const resumedCwd = resumeRes?.thread?.cwd || this.threadsMap.get(targetThreadId)?.cwd;
        if (resumedCwd && !resumeRes?.thread?.projectId) {
          await this._ensureThreadProjectAssigned(targetThreadId, resumedCwd);
        }
      } catch (resumeErr) {
        const errMsg = String(resumeErr?.message || resumeErr || "");

        if (!desktop && errMsg.includes("missing an ordinal")) {
          const summary = this.threadsMap.get(targetThreadId);
          if (summary?.path && this._repairRolloutOrdinals(summary.path)) {
            const resumeRes = await this.request(
              "thread/resume",
              {
                threadId: targetThreadId,
                excludeTurns: true,
                approvalPolicy: apCfg.approvalPolicy,
                approvalsReviewer: apCfg.approvalsReviewer,
              },
              35000
            );
            this._rememberLoadedThread(targetThreadId, resumeRes);
            const resumedCwd = resumeRes?.thread?.cwd || summary?.cwd;
            if (resumedCwd && !resumeRes?.thread?.projectId) {
              await this._ensureThreadProjectAssigned(targetThreadId, resumedCwd);
            }
          } else {
            throw resumeErr;
          }
        } else if (errMsg.includes("already has an active writer")) {
          if (!allowFork || prevSummary?.desktop) throw new Error("原会话仍由桌面持有，请刷新网页后点「交给桌面」。未创建副本");
          const origSummary = this.threadsMap.get(targetThreadId);
          const forkParams = {
            threadId: targetThreadId,
            excludeTurns: true,
            approvalPolicy: apCfg.approvalPolicy,
            approvalsReviewer: apCfg.approvalsReviewer,
            threadSource: "user",
          };
          const forkRes = await this.request("thread/fork", forkParams, 35000);
          const forkedId = forkRes?.thread?.id;
          if (!forkedId) throw resumeErr;
          targetThreadId = forkedId;
          this._cancelUnsubscribe(targetThreadId);
          this._rememberLoadedThread(targetThreadId, forkRes);

          const forkCwd = forkRes?.thread?.cwd || forkRes?.cwd || origSummary?.cwd || "";
          await this._ensureThreadProjectAssigned(targetThreadId, forkCwd, conversationId);

          if (origSummary?.title) {
            const baseTitle = origSummary.title.replace(/\s*\(远程续接\)$/, "");
            await this.request("thread/name/set", {
              threadId: targetThreadId,
              name: `${baseTitle} (远程续接)`,
            }).catch(() => {});
          }
          switchedNotice =
            "原会话正被电脑端 Codex 窗口占用写锁，已自动在同项目下派生续接会话（回到电脑端 Codex 按 Ctrl+R 刷新即可看到）！";
        } else {
          throw resumeErr;
        }
      }
    }

    const settingsPayload = {
      threadId: targetThreadId,
      approvalPolicy: apCfg.approvalPolicy,
      approvalsReviewer: apCfg.approvalsReviewer,
    };
    if (apCfg.sandboxPolicy) {
      settingsPayload.sandboxPolicy = apCfg.sandboxPolicy;
    }
    await this.request("thread/settings/update", settingsPayload).catch(() => {});
    this.threadPermissionModes.set(targetThreadId, apCfg.mode);

    return { targetThreadId, switchedNotice, apCfg };
  }

  async setApprovalMode({ conversationId, approvalPolicy }) {
    const { targetThreadId, switchedNotice, apCfg } = await this._ensureThreadReadyForWrite(
      conversationId,
      approvalPolicy || "on-request"
    );
    if (!this.activeTurns.has(targetThreadId)) {
      this._scheduleUnsubscribe(targetThreadId, 1500);
    }
    return {
      ok: true,
      permissionMode: apCfg.mode,
      switchedConversationId: targetThreadId !== conversationId ? targetThreadId : undefined,
      notice: switchedNotice || undefined,
    };
  }

  async sendMessage({ conversationId, prompt, model, approvalPolicy, imagePaths = [], mode, expectedTurnId }) {
    if (mode === "desktop") throw new Error("桌面任务必须通过原生队列发送");
    const before = this.activeTurns.get(conversationId);
    if (mode === "steer" && (!before || (expectedTurnId && expectedTurnId !== before))) {
      throw new Error("原回合已结束或不受当前 Agent 管理，请刷新后再操作");
    }
    if ((mode === "queued" || mode === "start") && before) throw new Error("会话已有新回合，请刷新后重试");
    if (mode === "queued") {
      const summary = this.threadsMap.get(conversationId);
      if (!summary || summary.archived || summary.status === "running") throw new Error("会话暂不可用");
      approvalPolicy = this._detectThreadPermissionMode(conversationId, summary.path);
    }
    const { targetThreadId, switchedNotice, apCfg } = await this._ensureThreadReadyForWrite(
      conversationId,
      approvalPolicy || "on-request",
      mode !== "queued" && mode !== "steer"
    );

    const inputItems = [
      ...(imagePaths || []).map((p) => ({ type: "localImage", path: p })),
      ...(prompt && prompt.trim() ? [{ type: "text", text: prompt.trim() }] : []),
    ];
    if (inputItems.length === 0) {
      throw new Error("消息内容与图片不能同时为空");
    }

    const activeTurnId = this.activeTurns.get(targetThreadId);
    if (activeTurnId !== before || (mode === "queued" && this.getPendingApprovals().some(ap => ap.threadId === conversationId))) {
      throw new Error("会话状态已变更，请核对后重试");
    }
    if (activeTurnId) {
      // A failed steer must never fall through to starting a second turn.
      await this.request("turn/steer", {
        threadId: targetThreadId, expectedTurnId: activeTurnId, input: inputItems,
      });
      return { ok: true, steered: true, turnId: activeTurnId };
    }

    let turnRes;
    try {
      await this._checkTurnModel(targetThreadId, model);
      if (this.activeTurns.has(targetThreadId)) throw new Error("会话已有新回合，请刷新后重试");
      this.lastTurnErrors.delete(targetThreadId);
      const turnParams = {
        threadId: targetThreadId,
        input: inputItems,
        model: model || null,
        approvalPolicy: apCfg.approvalPolicy,
        approvalsReviewer: apCfg.approvalsReviewer,
      };
      if (apCfg.sandboxPolicy) {
        turnParams.sandboxPolicy = apCfg.sandboxPolicy;
      }
      turnRes = await this.request("turn/start", turnParams);
      if (model && this.loadedModels.has(targetThreadId)) this.loadedModels.get(targetThreadId).model = model;
    } catch (err) {
      this._scheduleUnsubscribe(targetThreadId, 500);
      throw err;
    }
    if (turnRes?.turn?.id && this.outcomes.get(targetThreadId)?.turnId !== turnRes.turn.id) {
      this.activeTurns.set(targetThreadId, turnRes.turn.id);
    }
    await this.refreshThreads();
    const existing = this.threadsMap.get(targetThreadId);
    if (existing && this.activeTurns.has(targetThreadId)) existing.status = "running";
    this.onSnapshotChange();
    return {
      ok: true,
      turnId: turnRes?.turn?.id,
      switchedConversationId: targetThreadId !== conversationId ? targetThreadId : undefined,
      notice: switchedNotice || undefined,
    };
  }

  async getReviewDiff(conversationId) {
    const summary = this.threadsMap.get(conversationId);
    let cwd = summary?.cwd || "";
    if (!cwd) {
      try {
        const res = await this.request("thread/read", {
          threadId: conversationId,
          includeTurns: false,
        });
        cwd = cleanWinPath(res?.thread?.cwd || "");
      } catch {}
    }
    return collectGitWorkspaceDiff(cwd);
  }

  async startCodeReview({ conversationId, targetType = "uncommittedChanges", baseBranch = "", instructions = "" }) {
    const { targetThreadId, switchedNotice } = await this._ensureThreadReadyForWrite(
      conversationId,
      "never"
    );
    let target = { type: "uncommittedChanges" };
    if (targetType === "baseBranch" && baseBranch.trim()) {
      target = { type: "baseBranch", branch: baseBranch.trim() };
    } else if (targetType === "custom" && instructions.trim()) {
      target = { type: "custom", instructions: instructions.trim() };
    }

    try {
      const revRes = await this.request("review/start", {
        threadId: targetThreadId,
        target,
        delivery: "inline",
      });
      if (revRes?.turn?.id) {
        this.activeTurns.set(targetThreadId, revRes.turn.id);
      }
    } catch (err) {
      this._scheduleUnsubscribe(targetThreadId, 500);
      throw err;
    }

    await this.refreshThreads();
    const existing = this.threadsMap.get(targetThreadId);
    if (existing) existing.status = "running";
    this.onSnapshotChange();
    return {
      ok: true,
      switchedConversationId: targetThreadId !== conversationId ? targetThreadId : undefined,
      notice: switchedNotice || "已启动 Codex 代码审查 (/review)，结果将实时输出在对话流中！",
    };
  }

  async interruptConversation(conversationId) {
    const turnId = this.activeTurns.get(conversationId);
    if (!turnId) throw new Error("没有由本机 Agent 控制的回合，桌面任务请在原客户端操作");
    await this.request("turn/interrupt", { threadId: conversationId, turnId });
    this.activeTurns.delete(conversationId);
    this._scheduleUnsubscribe(conversationId, 500);
    const existing = this.threadsMap.get(conversationId);
    if (existing) existing.status = "idle";
    this.onSnapshotChange();
    return { ok: true };
  }

  async updateConversation({ conversationId, title, archived }) {
    if (archived) this._checkDesktopWriter(conversationId);
    if (title !== undefined) {
      await this.request("thread/name/set", { threadId: conversationId, name: title });
    }
    if (archived === true) {
      await this.request("thread/archive", { threadId: conversationId });
    } else if (archived === false) {
      await this.request("thread/unarchive", { threadId: conversationId });
    }
    await this.refreshThreads();
    this.onSnapshotChange();
    return { ok: true };
  }

  async deleteConversation(conversationId) {
    this._checkDesktopWriter(conversationId);
    await this.request("thread/delete", { threadId: conversationId });
    this.threadsMap.delete(conversationId);
    this.loadedThreads.delete(conversationId);
    this.loadedModels.delete(conversationId);
    this.activeTurns.delete(conversationId);
    this.onSnapshotChange();
    return { ok: true };
  }
}
