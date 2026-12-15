import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { collectGitWorkspaceDiff } from "./codex-bridge.mjs";
import { mergeResult } from "./tool-result.mjs";

const execFileAsync = promisify(execFile);
const IMG_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;
const WIN_IMG_PATH_RE = /[A-Za-z]:[\\/][^\r\n"'<>|?*`\]]+?\.(?:png|jpe?g|gif|webp|bmp)/gi;

function unwrapArgString(val) {
  if (typeof val !== "string") return "";
  const s = val.trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {}
  }
  return s;
}

function normalizeMediaUri(rawUri) {
  if (!rawUri) return "";
  let p = String(rawUri).trim();
  if (p.startsWith("file:///")) p = p.slice(8);
  else if (p.startsWith("file://")) p = p.slice(7);
  try {
    p = decodeURIComponent(p);
  } catch {}
  if (process.platform === "win32" && /^\/[a-zA-Z]:[\\/]/.test(p)) {
    p = p.slice(1);
  }
  return path.normalize(p);
}

function extractStepMedia(mediaArr) {
  const images = [];
  const otherFiles = [];
  if (!Array.isArray(mediaArr)) return { images, otherFiles };
  for (const m of mediaArr) {
    if (!m || !m.uri) continue;
    const localPath = normalizeMediaUri(m.uri);
    const mime = String(m.mime_type || m.mimeType || "").toLowerCase();
    const base = path.basename(localPath);
    if (mime.startsWith("image/") || IMG_EXT_RE.test(localPath)) {
      if (fs.existsSync(localPath)) {
        images.push({ localPath, caption: base });
      }
    } else if (base) {
      otherFiles.push(base);
    }
  }
  return { images, otherFiles };
}

function buildPromptWithImages(prompt, imagePaths = []) {
  const parts = [];
  if (prompt && prompt.trim()) parts.push(prompt.trim());
  if (Array.isArray(imagePaths) && imagePaths.length > 0) {
    const mdImgs = imagePaths
      .map((p) => `![上传图片](file:///${p.replace(/\\/g, "/")})`)
      .join("\n");
    const instructions = imagePaths
      .map((p) => `- 本地图片路径: \`${p}\`（请使用 read_file 工具直接读取查看）`)
      .join("\n");
    parts.push(`${mdImgs}\n\n[附带本地图片]\n${instructions}`);
  }
  return parts.join("\n\n").trim();
}

function cleanUserPrompt(raw) {
  if (!raw) return "";
  const match = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (match) return match[1].trim();
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .trim();
}

export class AntigravityBridge {
  constructor({ runtimeFilePath, onSnapshotChange, onStreamEvent } = {}) {
    this.onSnapshotChange = onSnapshotChange || (() => {});
    this.onStreamEvent = onStreamEvent || (() => {});

    const defaultAppData =
      process.env.ANTIGRAVITY_APP_DATA_DIR ||
      path.join(os.homedir(), ".gemini", "antigravity");
    this.appDataDir = path.normalize(defaultAppData);
    this.brainDir = path.join(this.appDataDir, "brain");
    this.runtimeFilePath =
      runtimeFilePath || path.join(this.appDataDir, "ai_online_runtime.json");

    this.lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || "";
    this.csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || "";
    this.defaultProjectId = process.env.ANTIGRAVITY_PROJECT_ID || "";
    this.callerConversationId = process.env.ANTIGRAVITY_CONVERSATION_ID || "";
    this.lsVersion = process.env.ANTIGRAVITY_LS_VERSION || "Antigravity";
    this.agentApiExe =
      process.env.ANTIGRAVITY_AGENTAPI_EXE ||
      path.join(
        process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
        "Programs",
        "antigravity",
        "resources",
        "bin",
        "language_server.exe"
      );

    this.online = false;
    this.transcriptOnly = false;
    this.lastError = null;

    this.transcriptCache = new Map(); // convId -> { mtimeMs, size, parsed }
    this.conversations = [];
    this.usage = null;
    this.pendingApprovals = new Map();
    this.dismissedApprovalKeys = new Set();

    this._syncRuntimeCredentials();
  }

  _readArtifactsForConversation(conversationId) {
    const cDir = path.join(this.brainDir, conversationId);
    const out = [];
    if (!fs.existsSync(cDir)) return out;
    let files = [];
    try {
      files = fs.readdirSync(cDir);
    } catch {
      return out;
    }

    for (const f of files) {
      if (!f.endsWith(".metadata.json")) continue;
      const targetName = f.slice(0, -".metadata.json".length);
      const metaPath = path.join(cDir, f);
      const docPath = path.join(cDir, targetName);
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
        const st = fs.existsSync(docPath) ? fs.statSync(docPath) : fs.statSync(metaPath);
        let content = "";
        if (fs.existsSync(docPath) && st.isFile() && /\.(md|txt|json)$/i.test(targetName) && st.size <= 512 * 1024) {
          content = fs.readFileSync(docPath, "utf-8").slice(0, 60000);
        }
        const updatedAtMs = meta.updatedAt ? Date.parse(meta.updatedAt) || st.mtimeMs : st.mtimeMs;
        out.push({
          fileName: targetName,
          filePath: docPath,
          summary: meta.summary || meta.Summary || "",
          userFacing: meta.userFacing !== false && meta.UserFacing !== false,
          requestFeedback: !!(meta.requestFeedback || meta.RequestFeedback),
          updatedAtMs,
          content,
        });
      } catch {}
    }

    out.sort((a, b) => (a.updatedAtMs || 0) - (b.updatedAtMs || 0));
    return out;
  }

  _refreshPendingApprovals() {
    const nextApprovals = new Map();
    const candidates = (this.conversations || [])
      .filter((c) => !c.archived && c.status !== "running")
      .slice(0, 15);

    for (const conv of candidates) {
      const tPath = path.join(this.brainDir, conv.id, ".system_generated", "logs", "transcript.jsonl");
      let lastUserTs = 0;
      let pendingAsk = null;

      if (fs.existsSync(tPath)) {
        try {
          const stat = fs.statSync(tPath);
          const maxTail = 256 * 1024;
          let raw = "";
          if (stat.size <= maxTail) {
            raw = fs.readFileSync(tPath, "utf-8");
          } else {
            const fd = fs.openSync(tPath, "r");
            const buf = Buffer.alloc(maxTail);
            fs.readSync(fd, buf, 0, maxTail, stat.size - maxTail);
            fs.closeSync(fd);
            raw = buf.toString("utf-8");
            raw = raw.slice(raw.indexOf("\n") + 1);
          }

          for (const line of raw.split(/\r?\n/)) {
            if (!line.trim()) continue;
            try {
              const step = JSON.parse(line);
              const ts = step.created_at ? Date.parse(step.created_at) || 0 : 0;
              if (step.type === "USER_INPUT" || step.type === "SYSTEM_MESSAGE") {
                if (ts > lastUserTs) lastUserTs = ts;
                pendingAsk = null;
              } else if (step.type === "PLANNER_RESPONSE" && Array.isArray(step.tool_calls)) {
                for (const tc of step.tool_calls) {
                  if (tc.name === "ask_question" && Array.isArray(tc.args?.questions)) {
                    pendingAsk = { ts, questions: tc.args.questions };
                  }
                }
              }
            } catch {}
          }
        } catch {}
      }

      if (pendingAsk && pendingAsk.ts >= lastUserTs) {
        const dedupKey = `ask:${conv.id}:${pendingAsk.ts}`;
        if (!this.dismissedApprovalKeys.has(dedupKey)) {
          const approvalId = `agy-ask-${conv.id}`;
          const qs = pendingAsk.questions.map((q, i) => ({
            id: `q${i}`,
            header: conv.title || "问题确认",
            question: q.question || "",
            options: (q.options || []).map((opt) => ({
              label: typeof opt === "string" ? opt : opt.label || String(opt),
            })),
          }));
          nextApprovals.set(approvalId, {
            approvalId,
            dedupKey,
            provider: "antigravity",
            kind: "question",
            threadId: conv.id,
            questions: qs,
            summary: `Antigravity 等待您的选项确认 (${conv.title || conv.id.slice(0, 8)})`,
            command: qs.map((x) => x.question).join(" / "),
            createdAt: pendingAsk.ts || Date.now(),
          });
        }
      }

      const artifacts = this._readArtifactsForConversation(conv.id);
      for (const art of artifacts) {
        if (art.requestFeedback && art.updatedAtMs > lastUserTs) {
          const dedupKey = `plan:${conv.id}:${art.fileName}:${art.updatedAtMs}`;
          if (!this.dismissedApprovalKeys.has(dedupKey)) {
            const approvalId = `agy-plan-${conv.id}-${art.fileName.replace(/[^a-zA-Z0-9]/g, "_")}`;
            nextApprovals.set(approvalId, {
              approvalId,
              dedupKey,
              provider: "antigravity",
              kind: "plan",
              threadId: conv.id,
              summary: `待审核执行方案: ${art.fileName} (${conv.title || conv.id.slice(0, 8)})`,
              command: art.summary || art.fileName,
              diff: (art.content || "").slice(0, 12000),
              createdAt: art.updatedAtMs || Date.now(),
            });
          }
        }
      }
    }

    this.pendingApprovals = nextApprovals;
  }

  getPendingApprovals() {
    return Array.from(this.pendingApprovals.values());
  }

  async respondApproval(approvalId, decision = "accept", extra = {}) {
    const item = this.pendingApprovals.get(approvalId);
    if (!item) {
      throw new Error("该待审核项已处理或已更新");
    }
    const confirmed = () => {
      if (item.dedupKey) this.dismissedApprovalKeys.add(item.dedupKey);
      if (this.pendingApprovals.get(approvalId)?.dedupKey === item.dedupKey) this.pendingApprovals.delete(approvalId);
      this.onSnapshotChange();
      return { ok: true };
    };

    if (item.kind === "question") {
      if (decision === "decline" && !extra.customText) {
        return confirmed();
      }
      const parts = [];
      const userAnswers = extra.answers || {};
      for (const q of item.questions || []) {
        const ans = userAnswers[q.id] || extra.customText || q.options?.[0]?.label || "";
        if (ans) parts.push(`${q.question}\n答：${Array.isArray(ans) ? ans.join("、") : ans}`);
      }
      const promptText = parts.join("\n\n") || extra.customText || "请按推荐选项继续。";
      await this.sendMessage({ conversationId: item.threadId, prompt: promptText });
      return confirmed();
    }

    if (decision === "accept" || decision === "acceptForSession") {
      const promptText =
        extra.customText?.trim() || "我已审阅并批准当前方案，请按计划继续执行（Proceed）。";
      await this.sendMessage({ conversationId: item.threadId, prompt: promptText });
    } else if (extra.customText?.trim()) {
      await this.sendMessage({
        conversationId: item.threadId,
        prompt: `暂不按原方案执行，请根据以下审核意见调整：\n${extra.customText.trim()}`,
      });
    }
    return confirmed();
  }

  _syncRuntimeCredentials() {
    // If current process received fresh env vars from Antigravity, persist them
    if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
      const payload = {
        lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS,
        csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN,
        defaultProjectId: process.env.ANTIGRAVITY_PROJECT_ID || this.defaultProjectId || "",
        callerConversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || this.callerConversationId || "",
        lsVersion: process.env.ANTIGRAVITY_LS_VERSION || this.lsVersion || "Antigravity",
        agentApiExe: process.env.ANTIGRAVITY_AGENTAPI_EXE || this.agentApiExe,
        updatedAt: Date.now(),
      };
      try {
        fs.mkdirSync(path.dirname(this.runtimeFilePath), { recursive: true });
        fs.writeFileSync(this.runtimeFilePath, JSON.stringify(payload, null, 2), "utf-8");
      } catch {}
    }

    // Load persisted runtime credentials if available and newer/missing
    if (fs.existsSync(this.runtimeFilePath)) {
      try {
        const saved = JSON.parse(fs.readFileSync(this.runtimeFilePath, "utf-8"));
        if (saved.lsAddress && saved.csrfToken) {
          this.lsAddress = saved.lsAddress;
          this.csrfToken = saved.csrfToken;
        }
        if (saved.defaultProjectId && !this.defaultProjectId) {
          this.defaultProjectId = saved.defaultProjectId;
        }
        if (saved.callerConversationId && !this.callerConversationId) {
          this.callerConversationId = saved.callerConversationId;
        }
        if (saved.lsVersion) this.lsVersion = saved.lsVersion;
        if (saved.agentApiExe && fs.existsSync(saved.agentApiExe)) {
          this.agentApiExe = saved.agentApiExe;
        }
      } catch {}
    }
  }

  async _callConversationService(method, body = {}) {
    this._syncRuntimeCredentials();
    if (!this.lsAddress || !this.csrfToken) {
      throw new Error("尚未获取到 Antigravity LS 连接凭证（请在 Antigravity 开启 Sidecar 或运行一次同步）");
    }
    const url = `http://${this.lsAddress}/product.v1.ConversationService/${method}`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": this.csrfToken,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    if (!res.ok) {
      throw new Error(data.message || data.error || `ConversationService ${method} HTTP ${res.status}`);
    }
    return data;
  }

  _scanTranscriptFile(convId, filePath) {
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return null;
    }

    const prev = this.transcriptCache.get(convId);
    if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) {
      return prev.parsed;
    }

    const content = fs.readFileSync(filePath, "utf-8");
    const lines = content.split(/\r?\n/);
    const stepRecords = [];
    let firstUserPrompt = "";
    let lastModel = "";
    let lastTsMs = stat.mtimeMs;
    let finalResponseTs = 0;
    let totalTokens = 0;

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        const tsMs = obj.created_at ? Date.parse(obj.created_at) || stat.mtimeMs : stat.mtimeMs;
        if (tsMs > lastTsMs) lastTsMs = tsMs;
        if (obj.type === "PLANNER_RESPONSE" || obj.type === "USER_INPUT" || obj.type === "ERROR") {
          finalResponseTs = obj.type === "PLANNER_RESPONSE" && !obj.tool_calls?.length && obj.content?.trim?.() ? tsMs : 0;
        }

        if (obj.type === "USER_INPUT" && !firstUserPrompt && obj.content) {
          firstUserPrompt = cleanUserPrompt(obj.content).slice(0, 80);
        }

        const inTok = Number(obj.input_tokens) || 0;
        const cacheTok = Number(obj.cache_read_tokens) || 0;
        const outTok = Number(obj.output_tokens) || 0;
        const sumTok = inTok + cacheTok + outTok;

        if (obj.model) lastModel = obj.model;
        if (sumTok > 0) {
          totalTokens += sumTok;
          stepRecords.push({
            tsMs,
            model: obj.model || "gemini",
            inTok,
            cacheTok,
            outTok,
            sumTok,
          });
        }
      } catch {}
    }

    const parsed = {
      convId,
      firstUserPrompt,
      lastModel,
      lastTsMs,
      finalResponseTs,
      totalTokens,
      stepRecords,
    };

    const grew = prev && stat.size > prev.size;
    this.transcriptCache.set(convId, { mtimeMs: stat.mtimeMs, size: stat.size, parsed });

    if (grew) {
      this.onStreamEvent({
        type: "stream_event",
        provider: "antigravity",
        conversationId: convId,
        eventKind: "refresh_detail",
      });
    }
    return parsed;
  }

  _scanAllTranscripts() {
    const map = new Map();
    if (!fs.existsSync(this.brainDir)) return map;

    let dirs = [];
    try {
      dirs = fs.readdirSync(this.brainDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      return map;
    }

    const candidates = [];
    const cut14d = Date.now() - 14 * 86400 * 1000;
    for (const d of dirs) {
      const convId = d.name;
      const tPath = path.join(this.brainDir, convId, ".system_generated", "logs", "transcript.jsonl");
      try {
        const st = fs.statSync(tPath);
        if (st.mtimeMs >= cut14d && st.size <= 25 * 1024 * 1024) {
          candidates.push({ convId, tPath, mtimeMs: st.mtimeMs });
        }
      } catch {}
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of candidates.slice(0, 80)) {
      const info = this._scanTranscriptFile(item.convId, item.tPath);
      if (info) map.set(item.convId, info);
    }
    return map;
  }

  _computeUsageFromTranscripts(transcriptMap) {
    const now = Date.now();
    const cut5h = now - 5 * 3600 * 1000;
    const cut24h = now - 24 * 3600 * 1000;
    const cut7d = now - 7 * 86400 * 1000;

    const w5h = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, steps: 0 };
    const w24h = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, steps: 0 };
    const w7d = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, steps: 0 };
    const byModel7d = {};

    for (const [, info] of transcriptMap) {
      for (const rec of info.stepRecords) {
        if (rec.tsMs >= cut7d) {
          w7d.inputTokens += rec.inTok;
          w7d.cacheReadTokens += rec.cacheTok;
          w7d.outputTokens += rec.outTok;
          w7d.totalTokens += rec.sumTok;
          w7d.steps += 1;
          byModel7d[rec.model] = (byModel7d[rec.model] || 0) + rec.sumTok;
        }
        if (rec.tsMs >= cut24h) {
          w24h.inputTokens += rec.inTok;
          w24h.cacheReadTokens += rec.cacheTok;
          w24h.outputTokens += rec.outTok;
          w24h.totalTokens += rec.sumTok;
          w24h.steps += 1;
        }
        if (rec.tsMs >= cut5h) {
          w5h.inputTokens += rec.inTok;
          w5h.cacheReadTokens += rec.cacheTok;
          w5h.outputTokens += rec.outTok;
          w5h.totalTokens += rec.sumTok;
          w5h.steps += 1;
        }
      }
    }

    return { window5h: w5h, window24h: w24h, window7d: w7d, byModel7d };
  }

  async refreshAll() {
    const refresh = this.latestRefresh = {};
    const transcriptMap = this._scanAllTranscripts();
    this.usage = this._computeUsageFromTranscripts(transcriptMap);

    try {
      const res = await this._callConversationService("ListConversations", {
        pageSize: 60,
        includeArchived: true,
      });
      const list = Array.isArray(res.conversations) ? res.conversations : [];
      if (this.latestRefresh !== refresh) return;
      const prev = new Map(this.conversations.map(c => [c.id, c]));
      this.conversations = list.map((c) => {
        const tInfo = transcriptMap.get(c.id);
        const runState = c.state?.runState || "RUN_STATE_IDLE";
        const isRunning = runState === "RUN_STATE_RUNNING" || runState === "RUN_STATE_CANCELLING";
        const before = prev.get(c.id);
        const initialReply = before?.activeTurnId ? before.initialReply : tInfo?.finalResponseTs || 0;
        const runFailed = Boolean(c.state?.error || c.state?.lastError || /ERROR|FAIL|CANCEL|INTERRUPT/.test(runState));
        let outcome = before?.outcome;
        if (before?.activeTurnId && !isRunning) {
          const ok = runState === "RUN_STATE_COMPLETED" ||
            (c.state?.runState === "RUN_STATE_IDLE" && tInfo?.finalResponseTs > initialReply);
          const status = runFailed || before.runFailed ? "failed" : ok ? "completed" : "unknown";
          outcome = { status, turnId: before.activeTurnId, ts: Date.now() };
        }
        const updatedAtMs = c.state?.updateTime
          ? Date.parse(c.state.updateTime)
          : tInfo?.lastTsMs || Date.now();
        return {
          id: c.id,
          provider: "antigravity",
          title:
            c.annotations?.title ||
            c.state?.summary ||
            tInfo?.firstUserPrompt ||
            `Antigravity ${c.id.slice(0, 8)}`,
          projectId: c.metadata?.projectId || "",
          status: isRunning ? "running" : "idle",
          runState,
          initialReply, runFailed, outcome,
          activeTurnId: isRunning ? before?.activeTurnId || ("agy-" + Date.now()) : undefined,
          archived: !!c.annotations?.archived,
          pinned: !!c.annotations?.pinned,
          starred: !!c.annotations?.starred,
          model: tInfo?.lastModel || "",
          totalTokens: tInfo?.totalTokens || null,
          updatedAtMs,
        };
      });

      if (!this.defaultProjectId) {
        const withProj = list.find((c) => c.metadata?.projectId);
        if (withProj) this.defaultProjectId = withProj.metadata.projectId;
      }

      this.online = true;
      this.transcriptOnly = false;
      this.lastError = null;
    } catch (err) {
      if (this.latestRefresh !== refresh) return;
      this.online = false;
      this.lastError = err.message;
      // Fallback to local transcript directories if LS is temporarily closed
      if (transcriptMap.size > 0) {
        this.transcriptOnly = true;
        this.conversations = Array.from(transcriptMap.values())
          .sort((a, b) => b.lastTsMs - a.lastTsMs)
          .slice(0, 50)
          .map((info) => ({
            id: info.convId,
            provider: "antigravity",
            title: info.firstUserPrompt || `Antigravity ${info.convId.slice(0, 8)}`,
            projectId: "",
            status: "idle",
            archived: false,
            pinned: false,
            starred: false,
            model: info.lastModel || "",
            totalTokens: info.totalTokens || null,
            updatedAtMs: info.lastTsMs,
          }));
      } else {
        this.transcriptOnly = false;
      }
    }

    this._refreshPendingApprovals();
    this.onSnapshotChange();
  }

  getSnapshot() {
    return {
      online: this.online,
      transcriptOnly: this.transcriptOnly,
      lsVersion: this.lsVersion,
      error: this.lastError,
      usage: this.usage,
      conversations: this.conversations,
    };
  }

  async getConversation(conversationId) {
    let meta = null;
    try {
      meta = await this._callConversationService("GetConversation", { conversationId });
    } catch {}

    const tPath = path.join(this.brainDir, conversationId, ".system_generated", "logs", "transcript.jsonl");
    const entries = [];
    const toolCalls = new Map();
    let totalTokens = 0;
    let lastModel = "";

    if (fs.existsSync(tPath)) {
      const content = fs.readFileSync(tPath, "utf-8");
      for (const line of content.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const step = JSON.parse(line);
          const ts = step.created_at ? Date.parse(step.created_at) : Date.now();
          const stepTok =
            (Number(step.input_tokens) || 0) +
            (Number(step.cache_read_tokens) || 0) +
            (Number(step.output_tokens) || 0);
          totalTokens += stepTok;
          if (step.model) lastModel = step.model;

          const { images: stepMediaImgs, otherFiles: stepOtherFiles } = extractStepMedia(step.media);

          if (step.type === "USER_INPUT") {
            let cleaned = step.content ? cleanUserPrompt(step.content) : "";
            if (stepOtherFiles.length > 0) {
              const attachNote = stepOtherFiles.map((f) => `📎 附件: \`${f}\``).join("  ");
              cleaned = cleaned ? `${cleaned}\n\n${attachNote}` : attachNote;
            }
            if (cleaned || stepMediaImgs.length > 0) {
              entries.push({
                kind: "user",
                text: cleaned,
                images: stepMediaImgs.length ? stepMediaImgs : undefined,
                ts,
              });
            }
          } else if (step.type === "SYSTEM_MESSAGE" && typeof step.content === "string") {
            const msgMatch = step.content.match(/\[Message\]\s+timestamp=\S+\s+sender=([^\s/]+)\s+priority=\S+\s+content=([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/);
            if (msgMatch && msgMatch[2]) {
              entries.push({
                kind: "user",
                text: msgMatch[2].trim(),
                ts,
              });
            }
          } else if (step.type === "PLANNER_RESPONSE") {
            if (step.thinking && step.thinking.trim()) {
              entries.push({ kind: "thinking", text: step.thinking.trim(), ts });
            }
            if (Array.isArray(step.tool_calls)) {
              for (const tc of step.tool_calls) {
                const toolImages = [];
                const rawPath = unwrapArgString(tc.args?.Path || tc.args?.path || "");
                if (rawPath && IMG_EXT_RE.test(rawPath) && fs.existsSync(rawPath)) {
                  toolImages.push({ localPath: rawPath, caption: path.basename(rawPath) });
                }
                const tool = mergeResult({
                  kind: "tool",
                  callId: tc.id || tc.tool_call_id,
                  title: `调用工具: ${tc.name}`,
                  args: JSON.stringify(tc.args || {}, null, 2).slice(0, 4000),
                  images: toolImages.length ? toolImages : undefined,
                  ts,
                }, tc);
                if (tool.callId) toolCalls.set(tool.callId, tool);
                entries.push(tool);
              }
            }
            if ((step.content && step.content.trim()) || stepMediaImgs.length > 0) {
              entries.push({
                kind: "assistant",
                text: (step.content || "").trim(),
                model: step.model || "Antigravity",
                tokens: stepTok || null,
                images: stepMediaImgs.length ? stepMediaImgs : undefined,
                ts,
              });
            }
          } else if (["GENERIC", "TOOL_RESULT", "TOOL_RESPONSE"].includes(step.type)) {
            const matched = toolCalls.get(step.tool_call_id || step.call_id);
            if (matched) mergeResult(matched, step);
            const foundImgs = [...stepMediaImgs];
            const seen = new Set(foundImgs.map((x) => x.localPath));
            if (typeof step.content === "string") {
              const matches = step.content.match(WIN_IMG_PATH_RE) || [];
              for (const m of matches) {
                const norm = path.normalize(m);
                if (!seen.has(norm) && fs.existsSync(norm)) {
                  seen.add(norm);
                  foundImgs.push({ localPath: norm, caption: path.basename(norm) });
                }
              }
            }
            if (foundImgs.length > 0) {
              entries.push({
                kind: "assistant",
                text: `🖼️ 会话关联图片 (${foundImgs.length} 张)`,
                model: lastModel || "Antigravity",
                images: foundImgs,
                ts,
              });
            }
          }
        } catch {}
      }
    }

    const artifacts = this._readArtifactsForConversation(conversationId);
    for (const art of artifacts) {
      if (!art.userFacing) continue;
      entries.push({
        kind: "review_artifact",
        title: `${art.requestFeedback ? "📝 待审核方案" : "📄 文档产物"}: ${art.fileName}`,
        fileName: art.fileName,
        summary: art.summary,
        requestFeedback: art.requestFeedback,
        text: art.content || art.summary || "",
        ts: art.updatedAtMs || Date.now(),
      });
    }

    entries.sort((a, b) => (a.ts || 0) - (b.ts || 0));

    const convObj = meta?.conversation || meta || {};
    const runState = convObj.state?.runState || "RUN_STATE_IDLE";
    const summaryTitle =
      convObj.annotations?.title ||
      convObj.state?.summary ||
      entries.find((e) => e.kind === "user")?.text?.slice(0, 60) ||
      `Antigravity ${conversationId.slice(0, 8)}`;

    return {
      id: conversationId,
      provider: "antigravity",
      title: summaryTitle,
      status: runState === "RUN_STATE_RUNNING" ? "running" : "idle",
      model: lastModel,
      totalTokens: totalTokens || null,
      reviewCenter: {
        guardianReviews: [],
        codeReviews: [],
        artifacts,
      },
      entries,
    };
  }

  async getReviewDiff(conversationId) {
    let detectedDir = "";
    const tPath = path.join(this.brainDir, conversationId, ".system_generated", "logs", "transcript.jsonl");
    if (fs.existsSync(tPath)) {
      try {
        const raw = fs.readFileSync(tPath, "utf-8").slice(-200000);
        const m = raw.match(/"Path"\s*:\s*"([A-Za-z]:\\\\[^"]+)"/);
        if (m && m[1]) {
          const p = path.normalize(JSON.parse(`"${m[1]}"`));
          if (!p.toLowerCase().includes(".gemini\\antigravity")) {
            detectedDir = fs.existsSync(p) && fs.statSync(p).isDirectory() ? p : path.dirname(p);
          }
        }
      } catch {}
    }
    const targetCwd = detectedDir || path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
    return collectGitWorkspaceDiff(targetCwd);
  }

  async createConversation({ title, prompt, model, useDefaultProject = true, imagePaths = [] }) {
    const reqBody = {
      model: model || "pro",
      tags: ["ai-online"],
    };
    if (title) reqBody.title = title;
    if (useDefaultProject && this.defaultProjectId) {
      reqBody.projectId = this.defaultProjectId;
    }
    const finalPrompt = buildPromptWithImages(prompt, imagePaths);
    if (finalPrompt) {
      reqBody.prompt = [{ text: finalPrompt }];
    }

    const res = await this._callConversationService("CreateConversation", reqBody);
    const newId = res?.conversation?.id || res?.id;
    await this.refreshAll();
    return { ok: true, conversationId: newId };
  }

  async sendMessage({ conversationId, prompt, model, imagePaths = [], mode, expectedTurnId }) {
    const conv = this.conversations.find(c => c.id === conversationId);
    if (mode === "queued" && (!this.online || conv?.status !== "idle" || conv.archived)) throw new Error("当前会话不可用");
    if (mode === "start" && conv?.status === "running") throw new Error("当前会话已开始新回合，请刷新");
    if (mode === "steer" && (!conv?.activeTurnId || conv.activeTurnId !== expectedTurnId)) throw new Error("当前回合已变化");
    this._syncRuntimeCredentials();
    if (!fs.existsSync(this.agentApiExe)) {
      throw new Error(`未找到本地 agentapi 可执行文件: ${this.agentApiExe}`);
    }
    if (!this.lsAddress || !this.csrfToken) {
      throw new Error("尚未获取到 Antigravity LS 连接凭证");
    }

    const finalPrompt = buildPromptWithImages(prompt, imagePaths);
    if (!finalPrompt) {
      throw new Error("消息内容与图片不能同时为空");
    }

    const execEnv = {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: this.lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: this.csrfToken,
    };

    const primaryArgs = ["agentapi", "send-message", "--as-user"];
    if (model) primaryArgs.push(`--model=${model}`);
    primaryArgs.push(conversationId, finalPrompt);

    try {
      await execFileAsync(this.agentApiExe, primaryArgs, {
        windowsHide: true,
        timeout: 20000,
        env: execEnv,
      });
    } catch (firstErr) {
      if (firstErr.killed || firstErr.signal || !/as-user|sidecar/i.test(firstErr.stderr || "")) throw firstErr;
      // `--as-user` is restricted to Sidecar processes; fall back to standard message delivery when running outside Sidecar
      const fallbackEnv = { ...execEnv };
      if (!fallbackEnv.ANTIGRAVITY_CONVERSATION_ID && this.callerConversationId) {
        fallbackEnv.ANTIGRAVITY_CONVERSATION_ID = this.callerConversationId;
      }
      const fallbackArgs = [
        "agentapi",
        "send-message",
        "--title=远程网页中控台指令",
        conversationId,
        finalPrompt,
      ];
      await execFileAsync(this.agentApiExe, fallbackArgs, {
        windowsHide: true,
        timeout: 20000,
        env: fallbackEnv,
      });
    }

    await this.refreshAll();
    return { ok: true, turnId: this.conversations.find(c => c.id === conversationId)?.activeTurnId };
  }

  async interruptConversation(conversationId) {
    return this.sendMessage({
      conversationId,
      prompt: "请立即停止当前正在执行的任务，不要再调用新工具，等待我的下一条指令。",
    });
  }

  async updateConversation({ conversationId, title, archived, pinned, starred }) {
    const annotations = {};
    if (title !== undefined) annotations.title = title;
    if (archived !== undefined) annotations.archived = archived;
    if (pinned !== undefined) annotations.pinned = pinned;
    if (starred !== undefined) annotations.starred = starred;

    await this._callConversationService("UpdateConversation", {
      conversationId,
      annotations,
    });
    await this.refreshAll();
    return { ok: true };
  }

  async deleteConversation(conversationId) {
    await this._callConversationService("DeleteConversation", { conversationId });
    await this.refreshAll();
    return { ok: true };
  }
}
