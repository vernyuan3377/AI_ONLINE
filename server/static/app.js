(() => {
  "use strict";

  const state = {
    agentOnline: false,
    agentConnectedAt: null,
    agentLastSeen: null,
    agentInfo: {},
    snapshot: {
      codex: { online: false, usage: null, conversations: [], models: [] },
      antigravity: { online: false, usage: null, conversations: [] },
      pendingApprovals: [],
    },
    settings: {
      agy5hBudgetTokens: 25000000,
      agy7dBudgetTokens: 150000000,
      defaultCodexCwd: "",
    },
    filterProvider: "all",
    searchQuery: "",
    showArchived: false,
    activeConv: null, // { provider, id }
    activeDetail: null,
    detailRequest: null,
    lastDetailRead: 0,
    mobileTab: "list", // "list" | "chat" | "usage"
    composerImages: [], // [{ name, mimeType, dataUrl }]
    newConvImages: [], // [{ name, mimeType, dataUrl }]
    streamBuffers: {}, // key: `${provider}:${convId}` -> text
    reviewTab: "audits", // "audits" | "diff" | "codex_review"
    sessionApprovalRules: {},
    ws: null,
    wsReconnectTimer: null,
  };

  // --- Helpers ---
  const $ = (id) => document.getElementById(id);
  const drafts = new ChatDrafts(toast);
  const convKey = c => c && `${c.provider}:${c.id}`;
  const activeKey = () => convKey(state.activeConv);
  function desktopDelivery(summary) {
    const desktop = summary?.desktop;
    if (summary?.archived || summary?.activeTurnId || desktop?.unavailable) return null;
    if (desktop?.turnId) return {mode:"desktop", expectedTurnId:desktop.turnId};
    if (desktop?.writerLocked) return {mode:"desktop", expectedIdleTurnId:desktop.lastTurnId ?? null};
    return null;
  }
  const messageId = () => crypto.randomUUID();
  let restoreComposer;
  let checkReceipt;
  let notices;
  let account;
  let storageScope = "";
  const annotations = new DiffAnnotations({ callRpc, toast, activeKey,
    context: () => {
      const c = state.activeConv;
      const summary = findSummaryConv(c.provider, c.id);
      const native = desktopDelivery(summary);
      if (native) return { provider:c.provider, conversationId:c.id, ...native };
      return { provider: c.provider, conversationId: c.id, expectedTurnId: summary?.activeTurnId,
        mode: summary?.status === "running" ? "steer" : "start",
        approvalPolicy: c.provider === "codex" ? $("composerApprovalSelect").value : undefined };
    },
    onSent: (c, res) => {
      $("reviewCenterModal").classList.add("hidden");
      if (res.switchedConversationId) selectConversation(c.provider, res.switchedConversationId);
      else loadConversationDetail(c.provider, c.conversationId, true);
    },
  });
  const isMobileViewport = () => window.matchMedia("(max-width: 768px)").matches;

  function syncViewportHeight() {
    const vv = window.visualViewport;
    const h = vv ? vv.height : window.innerHeight;
    document.documentElement.style.setProperty("--app-height", `${Math.round(h)}px`);
    if (vv && window.innerHeight - vv.height > 120) {
      document.body.classList.add("keyboard-open");
      window.scrollTo(0, 0);
    } else if (document.activeElement !== $("composerInput")) {
      document.body.classList.remove("keyboard-open");
    }
  }
  syncViewportHeight();
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", syncViewportHeight);
    window.visualViewport.addEventListener("scroll", syncViewportHeight);
  }
  window.addEventListener("resize", syncViewportHeight);
  window.addEventListener("orientationchange", () => setTimeout(syncViewportHeight, 150));

  function setMobileTab(tab, pushHistory = false) {
    const returning = state.mobileTab !== "chat" && tab === "chat";
    state.mobileTab = tab;
    document.body.dataset.mobileTab = tab;
    document.querySelectorAll(".m-tab").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.mtab === tab);
    });
    if (pushHistory && isMobileViewport()) {
      try {
        history.pushState({ mobileTab: tab }, "");
      } catch {}
    }
    if (returning && state.activeDetail && isMobileViewport()) recoverConversation();
  }

  function toast(msg, type = "info") {
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = msg;
    $("toastContainer").appendChild(el);
    setTimeout(() => el.remove(), 3400);
  }

  function fmtTokens(n) {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return "--";
    const num = Number(n);
    if (num >= 1_000_000_000) return (num / 1_000_000_000).toFixed(2) + "B";
    if (num >= 1_000_000) return (num / 1_000_000).toFixed(2) + "M";
    if (num >= 1_000) return (num / 1_000).toFixed(1) + "K";
    return String(num);
  }

  function fmtRelativeTime(tsInput) {
    if (!tsInput) return "";
    let ms = typeof tsInput === "number"
      ? (tsInput < 1e12 ? tsInput * 1000 : tsInput)
      : Date.parse(tsInput);
    if (Number.isNaN(ms)) return "";
    const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (diffSec < 15) return "刚刚";
    if (diffSec < 60) return `${diffSec}秒前`;
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前`;
    return `${Math.floor(diffSec / 86400)}天前`;
  }

  function fmtResetCountdown(epochSec) {
    if (!epochSec) return "";
    const ms = epochSec < 1e12 ? epochSec * 1000 : epochSec;
    const diff = Math.floor((ms - Date.now()) / 1000);
    const d = new Date(ms);
    const timeStr = d.toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    if (diff <= 0) return `即将刷新 (${timeStr})`;
    const hrs = Math.floor(diff / 3600);
    const mins = Math.floor((diff % 3600) / 60);
    if (hrs >= 24) {
      return `剩余 ${Math.floor(hrs / 24)}天${hrs % 24}小时 (${timeStr})`;
    }
    return `剩余 ${hrs}h ${mins}m (${timeStr})`;
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function resolveImageSrc(rawSrc) {
    const s = String(rawSrc || "").trim();
    if (!s || s === "..." || s.includes("...")) return "";
    if (/^(https?:\/\/|data:image\/)/i.test(s)) return s;
    if (s.startsWith("/api/media")) {
      const url = new URL(s, location.origin);
      url.searchParams.delete("session");
      if (account) url.searchParams.set("account", account.id);
      return url.pathname + url.search;
    }
    return `/api/media?path=${encodeURIComponent(s)}&account=${encodeURIComponent(account?.id || "")}`;
  }

  window.__openLightbox = (src, caption = "图片预览") => {
    if (!src) return;
    $("lightboxImg").src = src;
    $("lightboxCaption").textContent = caption || "图片预览";
    $("lightboxOpenRaw").href = src;
    $("lightboxOverlay").classList.remove("hidden");
  };

  function renderImagesGallery(images) {
    if (!Array.isArray(images) || images.length === 0) return "";
    const cards = images
      .map((img) => {
        const src = img.dataUrl
          ? img.dataUrl
          : img.url
          ? resolveImageSrc(img.url)
          : img.localPath
          ? resolveImageSrc(img.localPath)
          : "";
        if (!src) return "";
        const cap = img.caption || (img.localPath ? img.localPath.split(/[\\/]/).pop() : "");
        const safeSrc = escapeHtml(src);
        const safeCap = escapeHtml(cap);
        return `
          <div class="entry-img-card">
            <img loading="lazy" src="${safeSrc}" alt="${safeCap}" onclick="window.__openLightbox(this.src, this.alt)" />
            ${safeCap ? `<div class="entry-img-caption" title="${safeCap}">${safeCap}</div>` : ""}
          </div>
        `;
      })
      .filter(Boolean)
      .join("");
    return cards ? `<div class="entry-images-grid">${cards}</div>` : "";
  }

  function renderLightMarkdown(raw) {
    if (!raw) return "";
    const codeBlocks = [];
    let working = String(raw).replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, _lang, code) => {
      const idx = codeBlocks.length;
      codeBlocks.push(`<pre><code>${escapeHtml(code)}</code></pre>`);
      return `@@CODEBLOCK_${idx}@@`;
    });

    let text = escapeHtml(working);

    // Markdown image syntax: ![alt](target)
    text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (full, alt, rawUrl) => {
      const unescapedUrl = rawUrl.replace(/&amp;/g, "&");
      const resolved = resolveImageSrc(unescapedUrl);
      if (!resolved) return full;
      const finalSrc = escapeHtml(resolved);
      const safeAlt = alt || "图片";
      return `<img class="md-inline-img" loading="lazy" src="${finalSrc}" alt="${safeAlt}" onclick="window.__openLightbox(this.src, this.alt)" />`;
    });

    // Markdown file links pointing directly to image files: [label](file:///...png)
    text = text.replace(
      /\[([^\]]+)\]\((file:\/\/[^)\s]+\.(?:png|jpe?g|gif|webp|bmp|svg))\)/gi,
      (full, label, fileUrl) => {
        const unescapedUrl = fileUrl.replace(/&amp;/g, "&");
        const resolved = resolveImageSrc(unescapedUrl);
        if (!resolved) return full;
        const finalSrc = escapeHtml(resolved);
        return `<img class="md-inline-img" loading="lazy" src="${finalSrc}" alt="${label}" onclick="window.__openLightbox(this.src, this.alt)" />`;
      }
    );

    text = text.replace(/^(#{1,4})\s+(.+)$/gm, "<strong>$2</strong>");
    text = text.replace(/`([^`\n]+)`/g, "<code>$1</code>");
    text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    text = text.replace(/\n/g, "<br/>");
    text = text.replace(/@@CODEBLOCK_(\d+)@@/g, (_, idx) => codeBlocks[Number(idx)] || "");
    return text;
  }

  function renderColorizedDiff(diffText) {
    const raw = String(diffText || "").trim();
    if (!raw) {
      return `<div style="color:var(--text-muted);white-space:normal;">暂无代码差异内容</div>`;
    }
    const lines = raw.split(/\r?\n/);
    const maxLines = 2500;
    const sliced = lines.slice(0, maxLines);
    const html = sliced
      .map((line) => {
        let cls = "";
        if (line.startsWith("diff --git") || line.startsWith("+++") || line.startsWith("---") || line.startsWith("index ")) {
          cls = "diff-line-meta";
        } else if (line.startsWith("@@")) {
          cls = "diff-line-hunk";
        } else if (line.startsWith("+")) {
          cls = "diff-line-add";
        } else if (line.startsWith("-")) {
          cls = "diff-line-del";
        }
        return `<div${cls ? ` class="${cls}"` : ""}>${escapeHtml(line) || " "}</div>`;
      })
      .join("");
    const moreNote =
      lines.length > maxLines
        ? `<div class="diff-line-hunk">... 已折叠剩余 ${lines.length - maxLines} 行 Diff</div>`
        : "";
    return html + moreNote;
  }

  function renderRiskBadge(riskLevel) {
    const lvl = String(riskLevel || "low").toLowerCase();
    if (lvl === "high" || lvl === "critical") {
      return `<span class="risk-badge risk-high">高风险</span>`;
    }
    if (lvl === "medium") {
      return `<span class="risk-badge risk-medium">中风险</span>`;
    }
    return `<span class="risk-badge risk-low">低风险</span>`;
  }

  function renderGuardianItemHtml(gr) {
    const isDenied = gr.status === "denied";
    const statusLabel = isDenied
      ? "🚫 已拦截"
      : gr.status === "in_progress"
      ? "⏳ 审核中"
      : "✅ 自动放行";
    const hasExtraDetail =
      gr.actionDetail &&
      String(gr.actionDetail).trim() &&
      String(gr.actionDetail).trim() !== String(gr.actionSummary || "").trim();
    return `
      <div class="guardian-item${isDenied ? " denied" : ""}">
        <div class="guardian-item-head">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <strong>${statusLabel}</strong>
            ${renderRiskBadge(gr.riskLevel)}
            <span class="guardian-action-sub">${escapeHtml(gr.actionSummary || "受控动作安全评估")}</span>
          </div>
          <span class="conv-time">${escapeHtml(fmtRelativeTime(gr.ts))}</span>
        </div>
        ${gr.rationale ? `<div class="guardian-rationale">${escapeHtml(gr.rationale)}</div>` : ""}
        ${
          hasExtraDetail
            ? `<details class="fold-card" style="margin-top:4px;">
                 <summary><span>查看完整指令 / 目标文件</span><span>展开 ▾</span></summary>
                 <div class="fold-body">${escapeHtml(gr.actionDetail)}</div>
               </details>`
            : ""
        }
      </div>
    `;
  }

  function setBarStyle(el, pct, isAgy = false) {
    const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
    el.style.width = `${clamped}%`;
    el.className = "progress-fill" + (isAgy ? " agy-fill" : "");
    if (clamped >= 90) el.classList.add("critical");
    else if (clamped >= 70) el.classList.add("warn");
  }

  async function apiFetch(url, opts = {}) {
    const res = await fetch(url, {
      ...opts,
      headers: { "Content-Type": "application/json", ...(opts.headers || {}),
        ...(account ? {"X-AI-Account":account.id} : {}) },
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && !url.includes("/api/auth/")) {
      location.reload();
      throw new Error("登录已过期，请重新输入密码");
    }
    if (!res.ok || data.ok === false) {
      throw Object.assign(new Error(data.error || `请求失败 (${res.status})`), {
        uncertain: !!data.uncertain || [500, 502, 504].includes(res.status),
      });
    }
    return data;
  }

  async function callRpc(action, params = {}, timeout = 45) {
    if (["send_message", "enqueue_message", "create_conversation"].includes(action)) {
      params.clientMessageId ||= messageId();
    }
    return apiFetch("/api/rpc", {
      method: "POST",
      signal: AbortSignal.timeout((timeout + 5) * 1000),
      body: JSON.stringify({ action, params, timeout }),
    });
  }

  // --- Auth & Lifecycle ---
  function showLogin() {
    if (notices) notices.ready = false;
    document.querySelectorAll(".modal-backdrop").forEach(el => el.classList.add("hidden"));
    $("toastContainer").replaceChildren();
    $("loginView").classList.remove("hidden");
    $("appShell").classList.add("hidden");
    if (state.ws) {
      state.ws.close();
      state.ws = null;
    }
  }

  function showApp(user) {
    account = user;
    storageScope = user && !user.isAdmin ? user.id + "." : "";
    drafts.scope = annotations.scope = storageScope;
    notices = new ActivityNotices({apiFetch, toast, open:openNotice, scope:storageScope, accountId:user?.id});
    if (user) bindAccounts(user, apiFetch, toast);
    $("loginView").classList.add("hidden");
    $("appShell").classList.remove("hidden");
    connectWebSocket();
  }

  async function init() {
    bindEvents();
    try {
      try { localStorage.removeItem("ai_hub_session_tok"); } catch {}
      const auth = await fetch("/api/auth/check").then((r) => r.json());
      if (auth.authenticated) {
        showApp(auth.account);
      } else {
        showLogin();
      }
    } catch {
      showLogin();
    }
  }

  function connectWebSocket() {
    if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    clearTimeout(state.wsReconnectTimer);
    const scope = account ? "?account=" + encodeURIComponent(account.id) : "";
    const ws = new WebSocket(`wss://${location.host}/ws/ui` + scope);
    state.ws = ws;

    ws.onmessage = (ev) => {
      if (state.ws !== ws) return;
      clearTimeout(ws.wakeTimeout);
      try {
        const msg = JSON.parse(ev.data);
        handleWsMessage(msg);
      } catch (e) {
        console.error("WS parse error", e);
      }
    };

    ws.onclose = async event => {
      clearTimeout(ws.wakeTimeout);
      if (state.ws !== ws) return;
      state.ws = null;
      if (event?.code === 4003) return location.reload();
      if (account && event?.code === 1006) {
        try {
          const auth = await fetch("/api/auth/check").then(r=>r.json());
          if (auth.account?.id !== account.id) return location.reload();
        } catch {}
      }
      state.agentOnline = false;
      renderTopStatus();
      renderLiveIndicators();
      refreshRemotePanel();
      if (!$("appShell").classList.contains("hidden")) {
        state.wsReconnectTimer = setTimeout(connectWebSocket, 2500);
      }
    };
  }

  let pendingLiveTimer;
  function scheduleLiveRead(key) {
    if (key !== activeKey() || !state.agentOnline || document.hidden ||
        (isMobileViewport() && state.mobileTab !== "chat")) return;
    if (pendingLiveTimer) return;
    const read = () => {
      pendingLiveTimer = null;
      if (key !== activeKey() || !state.agentOnline || document.hidden ||
          (isMobileViewport() && state.mobileTab !== "chat")) return;
      const { provider, id } = state.activeConv;
      if (findSummaryConv(provider, id)?.status !== "running") return;
      if (state.detailRequest) {
        pendingLiveTimer = setTimeout(read, 180);
        return;
      }
      loadConversationDetail(provider, id, true);
    };
    pendingLiveTimer = setTimeout(read, Math.max(0, 350 - (Date.now() - state.lastDetailRead)));
  }

  function recoverConversation() {
    const conv = state.activeConv;
    if (!conv || !state.agentOnline || document.hidden) return;
    if (findSummaryConv(conv.provider, conv.id)?.status !== "running") delete state.streamBuffers[activeKey()];
    loadConversationDetail(conv.provider, conv.id, true);
    checkReceipt(conv);
  }

  function handleWsMessage(msg) {
    if (msg.resources) window.dispatchEvent(new CustomEvent("account-usage",{detail:msg.resources}));
    if (msg.type === "applications_changed") window.dispatchEvent(new Event("account-requests"));
    if (msg.type === "init") {
      state.agentOnline = !!msg.agentOnline;
      state.agentConnectedAt = msg.agentConnectedAt;
      state.agentLastSeen = msg.agentLastSeen;
      state.agentInfo = msg.agentInfo || {};
      if (msg.snapshot) state.snapshot = msg.snapshot;
      if (msg.settings) state.settings = { ...state.settings, ...msg.settings };
      if (msg.sessionApprovalRules) state.sessionApprovalRules = msg.sessionApprovalRules;
      renderAll();
      recoverConversation();
      notices.connected();
    } else if (msg.type === "activity_notice") {
      notices.show(msg, findSummaryConv(msg.provider, msg.conversationId)?.title);
    } else if (msg.type === "agent_status") {
      const reconnected = msg.agentOnline && (!state.agentOnline || state.agentConnectedAt !== msg.agentConnectedAt);
      state.agentOnline = !!msg.agentOnline;
      if (msg.agentConnectedAt) state.agentConnectedAt = msg.agentConnectedAt;
      if (msg.agentLastSeen) state.agentLastSeen = msg.agentLastSeen;
      if (msg.agentInfo) state.agentInfo = msg.agentInfo;
      renderTopStatus();
      renderLiveIndicators();
      refreshRemotePanel();
      if (reconnected) recoverConversation();
    } else if (msg.type === "snapshot") {
      const current = state.activeConv;
      const prev = current && findSummaryConv(current.provider, current.id);
      state.snapshot = msg.snapshot || state.snapshot;
      if (msg.agentLastSeen) state.agentLastSeen = msg.agentLastSeen;
      renderAll();
      const conv = state.activeConv;
      if (conv && state.agentOnline && !document.hidden && (!isMobileViewport() || state.mobileTab === "chat")) {
        const next = findSummaryConv(conv.provider, conv.id);
        if (prev?.status !== next?.status || prev?.outcome?.ts !== next?.outcome?.ts ||
            prev?.activeTurnId !== next?.activeTurnId ||
            prev?.desktop?.turnId !== next?.desktop?.turnId ||
            prev?.desktop?.lastTurnId !== next?.desktop?.lastTurnId ||
            prev?.desktop?.writerLocked !== next?.desktop?.writerLocked) {
          recoverConversation();
        } else if (next?.activity && next.activity.revision !== prev?.activity?.revision) {
          scheduleLiveRead(activeKey());
        } else if ((next?.status === "running" || state.activeDetail?.desktopQueue?.items?.length) &&
                   !state.detailRequest && Date.now() - state.lastDetailRead >= 8000) {
          loadConversationDetail(conv.provider, conv.id, true);
        }
      }
    } else if (msg.type === "settings_updated") {
      state.settings = { ...state.settings, ...(msg.settings || {}) };
      renderUsage();
    } else if (msg.type === "session_rules_updated") {
      state.sessionApprovalRules = msg.sessionApprovalRules || {};
      renderSessionRulesBar();
    } else if (msg.type === "stream_event") {
      handleStreamEvent(msg);
    } else if (msg.type === "conversation_detail_push") {
      if (
        state.activeConv &&
        state.activeConv.provider === msg.provider &&
        state.activeConv.id === msg.conversationId
      ) {
        state.detailRequest = null;
        state.activeDetail = msg.detail;
        updateActiveHeaderFromSnapshot();
        delete state.streamBuffers[`${msg.provider}:${msg.conversationId}`];
        renderActiveConversation();
        markConversationRead();
      }
    }
  }

  function handleStreamEvent(ev) {
    const key = `${ev.provider}:${ev.conversationId}`;
    if (ev.eventKind === "activity") {
      const row = findSummaryConv(ev.provider, ev.conversationId);
      const turnId = row?.activeTurnId || row?.desktop?.turnId;
      if (row?.status !== "running" || !turnId || turnId !== ev.activity?.turnId ||
          row.activity?.revision === ev.activity.revision) return;
      row.activity = ev.activity;
      renderLiveIndicators();
      scheduleLiveRead(key);
    } else if (ev.eventKind === "delta") {
      state.streamBuffers[key] = (state.streamBuffers[key] || "") + (ev.text || "");
      if (state.activeConv && `${state.activeConv.provider}:${state.activeConv.id}` === key) {
        renderStreamingTail();
      }
    } else if (ev.eventKind === "turn_completed" || ev.eventKind === "refresh_detail") {
      if (ev.eventKind === "turn_completed") delete state.streamBuffers[key];
      if (state.activeConv && `${state.activeConv.provider}:${state.activeConv.id}` === key) {
        if (ev.eventKind === "refresh_detail" && findSummaryConv(ev.provider, ev.conversationId)?.status === "running") {
          scheduleLiveRead(key);
          return;
        }
        loadConversationDetail(ev.provider, ev.conversationId, true);
      }
    }
  }

  // --- Render Functions ---
  function renderAll() {
    renderTopStatus();
    renderUsage();
    renderApprovals();
    renderConversationList();
    renderTasks();
    if (state.activeConv) {
      updateActiveHeaderFromSnapshot();
    }
  }

  function renderTopStatus() {
    const pill = $("pcStatusPill");
    const txt = $("pcStatusText");
    const host = state.agentInfo?.hostname || "PC";
    if (state.agentOnline) {
      pill.className = "status-pill online";
      txt.textContent = isMobileViewport() ? "PC 在线" : `PC 在线 · ${host}`;
    } else {
      pill.className = "status-pill offline";
      const last = state.agentLastSeen ? ` (${fmtRelativeTime(state.agentLastSeen)})` : "";
      txt.textContent = isMobileViewport() ? "PC 离线" : `PC 离线${last}`;
    }
  }

  function renderUsage() {
    const codex = state.snapshot?.codex || {};
    const cOnline = $("codexOnlineBadge");
    cOnline.textContent = codex.online ? "运行中" : (codex.error ? "异常" : "未连接");
    cOnline.className = `mini-badge ${codex.online ? "status-on" : "status-off"}`;

    const rl = codex.usage?.rateLimits || {};
    const plan = (rl.planType || codex.usage?.planType || "--").toUpperCase();
    $("codexPlanBadge").textContent = `PLAN: ${plan}`;

    const p5h = rl.primary;
    const fmtWinLabel = (mins, fallback) => {
      if (!mins) return fallback;
      if (mins === 300) return "5小时滚动窗口限额";
      if (mins === 10080) return "7天周度窗口限额";
      if (mins === 1440) return "24小时窗口限额";
      if (mins % 1440 === 0) return `${mins / 1440}天周期窗口限额`;
      if (mins % 60 === 0) return `${mins / 60}小时滚动窗口限额`;
      return `${mins}分钟窗口限额`;
    };

    if (p5h && typeof p5h.usedPercent === "number") {
      $("codexPrimaryLabel").textContent = fmtWinLabel(p5h.windowDurationMins, "主配额窗口限额");
      setBarStyle($("codex5hBar"), p5h.usedPercent, false);
      const resetTxt = p5h.resetsAt ? ` · ${fmtResetCountdown(p5h.resetsAt)}` : "";
      $("codex5hMeta").textContent = `已用 ${p5h.usedPercent}%${resetTxt}`;
    } else {
      $("codexPrimaryLabel").textContent = "主配额窗口限额";
      setBarStyle($("codex5hBar"), 0, false);
      $("codex5hMeta").textContent = "暂无速率配额数据";
    }

    const s7d = rl.secondary;
    if (s7d && typeof s7d.usedPercent === "number") {
      $("codexSecondaryRow").classList.remove("hidden");
      $("codexSecondaryLabel").textContent = fmtWinLabel(s7d.windowDurationMins, "7天周度总额度");
      setBarStyle($("codex7dBar"), s7d.usedPercent, false);
      const resetTxt = s7d.resetsAt ? ` · ${fmtResetCountdown(s7d.resetsAt)}` : "";
      $("codex7dMeta").textContent = `已用 ${s7d.usedPercent}%${resetTxt}`;
    } else {
      $("codexSecondaryRow").classList.add("hidden");
    }

    const tokUsage = codex.usage?.tokenUsage || {};
    const buckets = Array.isArray(tokUsage.dailyUsageBuckets) ? tokUsage.dailyUsageBuckets : [];
    const todayTok = buckets.length > 0 ? buckets[buckets.length - 1]?.tokens : null;
    $("codexTodayTokens").textContent = fmtTokens(todayTok);
    $("codexLifetimeTokens").textContent = fmtTokens(tokUsage.summary?.lifetimeTokens);
    $("codexPeakTokens").textContent = fmtTokens(tokUsage.summary?.peakDailyTokens);

    const spark = $("codexSparkline");
    spark.innerHTML = "";
    const recentBuckets = buckets.slice(-7);
    const maxB = Math.max(1, ...recentBuckets.map((b) => Number(b.tokens) || 0));
    recentBuckets.forEach((b) => {
      const bar = document.createElement("div");
      bar.className = "spark-bar";
      const h = Math.max(10, Math.round(((Number(b.tokens) || 0) / maxB) * 100));
      bar.style.height = `${h}%`;
      bar.title = `${b.startDate}: ${fmtTokens(b.tokens)} tokens`;
      spark.appendChild(bar);
    });

    // Antigravity Usage
    const agy = state.snapshot?.antigravity || {};
    const aOnline = $("agyOnlineBadge");
    aOnline.textContent = agy.online
      ? "LS 已连接"
      : agy.transcriptOnly
      ? "日志模式"
      : "未连接";
    aOnline.className = `mini-badge ${agy.online || agy.transcriptOnly ? "status-on" : "status-off"}`;
    $("agyVersionBadge").textContent = agy.lsVersion || "Antigravity";

    const au = agy.usage || {};
    const w5 = au.window5h || { totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, steps: 0 };
    const w24 = au.window24h || { totalTokens: 0 };
    const w7 = au.window7d || { totalTokens: 0 };

    const b5 = Math.max(1, Number(state.settings.agy5hBudgetTokens) || 25_000_000);
    const b7 = Math.max(1, Number(state.settings.agy7dBudgetTokens) || 150_000_000);
    const pct5 = Math.min(100, Math.round((w5.totalTokens / b5) * 100));
    const pct7 = Math.min(100, Math.round((w7.totalTokens / b7) * 100));

    setBarStyle($("agy5hBar"), pct5, true);
    $("agy5hMeta").textContent = `${fmtTokens(w5.totalTokens)} / ${fmtTokens(b5)} (${pct5}%)`;

    setBarStyle($("agy7dBar"), pct7, true);
    $("agy7dMeta").textContent = `${fmtTokens(w7.totalTokens)} / ${fmtTokens(b7)} (${pct7}%)`;

    $("agy5hIo").textContent = `入 ${fmtTokens(w5.inputTokens)} / 出 ${fmtTokens(w5.outputTokens)}`;
    $("agy5hCache").textContent = fmtTokens(w5.cacheReadTokens);
    $("agy24hTokens").textContent = fmtTokens(w24.totalTokens);

    const agyConvs = agy.conversations || [];
    const runningCount = agyConvs.filter((c) => c.status === "running").length;
    $("agyConvCounts").textContent = `${runningCount} 运行 / ${agyConvs.length} 会话`;

    const chipsBox = $("agyModelChips");
    chipsBox.innerHTML = "";
    const byModel = au.byModel7d || {};
    Object.entries(byModel)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .forEach(([mName, mTok]) => {
        const chip = document.createElement("span");
        chip.className = "model-chip";
        chip.textContent = `${mName}: ${fmtTokens(mTok)}`;
        chipsBox.appendChild(chip);
      });
  }

  function getPendingApprovalsForConv(provider, convId) {
    const all = state.snapshot?.pendingApprovals || [];
    if (!provider || !convId) return [];
    return all.filter((ap) => ap.provider === provider && ap.threadId === convId);
  }

  function buildApprovalCardHtml(ap, { showJumpBtn = false } = {}) {
    const safeId = escapeHtml(ap.approvalId);
    const provLabel = ap.provider === "codex" ? "CDX" : "AGY";
    const jumpHtml =
      showJumpBtn && ap.threadId
        ? `<button type="button" class="btn btn-ghost btn-sm" onclick="window.__jumpToApprovalConv('${escapeHtml(ap.provider)}', '${escapeHtml(ap.threadId)}')">↗ 定位会话</button>`
        : "";

    if (ap.kind === "question") {
      const qBlocks = (ap.questions || [])
        .map((q, qIdx) => {
          const opts = (q.options || [])
            .map(
              (opt, optIdx) => `
              <button type="button" class="btn btn-secondary btn-sm" onclick="window.__answerApprovalOpt('${safeId}', ${qIdx}, ${optIdx})">
                ${escapeHtml(opt.label || String(opt))}
              </button>`
            )
            .join("");
          return `
            <div style="margin-top:4px;">
              <div style="font-weight:600;color:var(--text-main);">❓ ${escapeHtml(q.question || "请确认选项")}</div>
              ${opts ? `<div class="question-options-list">${opts}</div>` : ""}
            </div>
          `;
        })
        .join("");

      return `
        <div class="approval-card">
          <div class="approval-card-top">
            <div>
              <span class="provider-tag ${ap.provider === "codex" ? "codex" : "agy"}">${provLabel}</span>
              <strong style="margin-left:6px;">💬 待回答确认：${escapeHtml(ap.summary || "需要您的输入")}</strong>
            </div>
            ${jumpHtml}
          </div>
          ${qBlocks}
          <div style="display:flex;gap:6px;margin-top:4px;flex-wrap:wrap;">
            <input id="apCustom_${safeId}" type="text" placeholder="或直接输入自定义答复 / 补充意见..." style="flex:1;min-width:180px;padding:6px 10px;border-radius:6px;border:1px solid var(--border);background:var(--bg-root);color:var(--text-main);font-size:12.5px;" />
            <button type="button" class="btn btn-primary btn-sm" onclick="window.__submitApprovalCustom('${safeId}')">发送答复</button>
            <button type="button" class="btn btn-ghost btn-sm" onclick="window.__approveReq('${safeId}', 'decline')">忽略</button>
          </div>
        </div>
      `;
    }

    const diffHtml = ap.diff
      ? `<details class="fold-card" style="margin-top:4px;">
           <summary>
             <span>📄 ${ap.kind === "plan" ? "展开审阅完整方案内容" : "查看待审批代码改动 / 权限详情"}</span>
             <span>展开 ▾</span>
           </summary>
           <div class="fold-body" style="${ap.kind === "fileChange" ? "padding:0;white-space:normal;" : "white-space:normal;font-family:inherit;color:var(--text-main);"}">
             ${
               ap.kind === "fileChange"
                 ? `<div class="diff-viewer" style="border:none;border-radius:0;">${renderColorizedDiff(ap.diff)}</div>`
                 : `<div class="msg-content">${renderLightMarkdown(ap.diff)}</div>`
             }
           </div>
         </details>`
      : "";

    const acceptLabel = ap.kind === "plan" ? "✅ 批准方案继续执行" : "✅ 仅允许本次";
    let sessionBtn = "";
    if (ap.allowSessionScope) {
      if (ap.sessionRuleLabel) {
        const tip = `以后本会话中「${ap.sessionRuleLabel}」类请求将自动放行，可随时撤销`;
        sessionBtn = `<button type="button" class="btn btn-secondary btn-sm" title="${escapeHtml(tip)}" onclick="window.__approveReq('${safeId}', 'acceptForSession')">🔓 本会话同类均允许</button>`;
      } else {
        sessionBtn = `<button type="button" class="btn btn-secondary btn-sm" onclick="window.__approveReq('${safeId}', 'acceptForSession')">🔓 本会话均允许</button>`;
      }
    }
    const feedbackBtn =
      ap.kind === "plan"
        ? `<button type="button" class="btn btn-ghost btn-sm" onclick="window.__prefillFeedback('${escapeHtml(ap.command || "当前方案")}')">💬 提修改意见</button>`
        : "";

    return `
      <div class="approval-card">
        <div class="approval-card-top">
          <div style="min-width:0;flex:1;">
            <span class="provider-tag ${ap.provider === "codex" ? "codex" : "agy"}">${provLabel}</span>
            <strong style="margin-left:6px;">⚠️ ${escapeHtml(ap.summary || ap.method || "待人工审批")}</strong>
            ${ap.approvalError ? `<div class="tool-failure">${escapeHtml(ap.approvalError)}</div>` : ""}
            ${ap.autoApproving ? '<div class="field-hint">正在确认自动审批…</div>' : ""}
            ${ap.reason && ap.reason !== ap.command ? `<div class="field-hint" style="margin-top:3px;">原因: ${escapeHtml(ap.reason)}</div>` : ""}
            ${ap.command ? `<div style="margin-top:4px;"><code>${escapeHtml(ap.command)}</code></div>` : ""}
          </div>
          <div class="approval-actions">
            ${jumpHtml}
            <button type="button" class="btn btn-primary btn-sm" onclick="window.__approveReq('${safeId}', 'accept')">${acceptLabel}</button>
            ${sessionBtn}
            ${feedbackBtn}
            <button type="button" class="btn btn-danger btn-sm" onclick="window.__approveReq('${safeId}', 'decline')">❌ 拒绝</button>
          </div>
        </div>
        ${diffHtml}
      </div>
    `;
  }

  function renderSessionRulesBar() {
    const bar = $("sessionRulesBar");
    if (!bar) return;
    if (!state.activeConv) {
      bar.classList.add("hidden");
      bar.innerHTML = "";
      return;
    }
    const { provider, id } = state.activeConv;
    const rulesObj = state.sessionApprovalRules[`${provider}:${id}`] || {};
    const entries = Object.values(rulesObj).filter(Boolean);
    if (!entries.length) {
      bar.classList.add("hidden");
      bar.innerHTML = "";
      return;
    }
    const safeProv = escapeHtml(provider);
    const safeConvId = escapeHtml(id);
    const chipsHtml = entries
      .map((rule) => {
        const key = rule.key || "";
        const label = rule.label || key;
        const cnt = Number(rule.autoCount) || 0;
        return `
          <span class="session-rule-chip">
            <span>${escapeHtml(label)} · 已自动放行 ${cnt} 次</span>
            <button type="button" class="session-rule-revoke" title="撤销该条自动放行规则" onclick="window.__revokeSessionRule('${safeProv}', '${safeConvId}', '${escapeHtml(key)}')">✕</button>
          </span>
        `;
      })
      .join("");
    bar.classList.remove("hidden");
    bar.innerHTML = `
      <span class="session-rules-prefix">🔓 本会话已自动放行：</span>
      ${chipsHtml}
      <button type="button" class="btn btn-ghost btn-sm" onclick="window.__revokeSessionRule('${safeProv}', '${safeConvId}', '*')">全部撤销</button>
    `;
  }

  window.__revokeSessionRule = async (provider, conversationId, ruleKey) => {
    try {
      const res = await callRpc("set_session_approval_rule", {
        provider,
        conversationId,
        ruleKey,
        enabled: false,
      });
      if (res.sessionApprovalRules) {
        state.sessionApprovalRules = res.sessionApprovalRules;
      }
      renderSessionRulesBar();
      toast(ruleKey === "*" ? "已撤销本会话全部自动放行规则" : "已撤销该类自动放行规则", "success");
    } catch (e) {
      toast(e.message, "error");
    }
  };

  function renderConvApprovals() {
    renderSessionRulesBar();
    const box = $("convApprovalBox");
    if (!box) return;
    if (!state.activeConv) {
      box.classList.add("hidden");
      box.innerHTML = "";
      return;
    }
    const localApprovals = getPendingApprovalsForConv(state.activeConv.provider, state.activeConv.id);
    if (!localApprovals.length) {
      box.classList.add("hidden");
      box.innerHTML = "";
      return;
    }
    box.classList.remove("hidden");
    box.innerHTML = localApprovals.map((ap) => buildApprovalCardHtml(ap, { showJumpBtn: false })).join("");
  }

  function updateReviewBadges() {
    const deskBtn = $("openReviewCenterBtn");
    const mobBtn = $("mobileReviewBtn");
    const deskPill = $("reviewCountBadge");
    const mobPill = $("mobileReviewCountBadge");

    if (!state.activeConv) {
      if (deskPill) deskPill.classList.add("hidden");
      if (mobPill) mobPill.classList.add("hidden");
      return;
    }

    const { provider, id } = state.activeConv;
    const pendingForConv = getPendingApprovalsForConv(provider, id);
    const rc = state.activeDetail?.reviewCenter || {};
    const guardianList = rc.guardianReviews || [];
    const codeReviews = rc.codeReviews || [];
    const artifacts = rc.artifacts || [];
    const fileDiffCount = Number(rc.fileDiffCount) || 0;

    const total =
      pendingForConv.length +
      guardianList.length +
      codeReviews.length +
      artifacts.length +
      fileDiffCount;
    const hasUrgent =
      pendingForConv.length > 0 ||
      guardianList.some((g) => g.status === "denied") ||
      artifacts.some((a) => a.requestFeedback);

    [deskPill, mobPill].forEach((pill) => {
      if (!pill) return;
      if (total > 0) {
        pill.textContent = String(total);
        pill.classList.remove("hidden");
      } else {
        pill.classList.add("hidden");
      }
    });

    [deskBtn, mobBtn].forEach((btn) => {
      if (!btn) return;
      btn.classList.toggle("has-pending", hasUrgent);
    });

    if (!$("reviewCenterModal").classList.contains("hidden") && state.reviewTab === "audits") {
      renderReviewAuditsPane();
    }
  }

  function renderApprovals() {
    const approvals = state.snapshot?.pendingApprovals || [];
    const bar = $("globalApprovalsBar");
    const globalList = approvals.filter(
      (ap) =>
        !state.activeConv ||
        ap.provider !== state.activeConv.provider ||
        ap.threadId !== state.activeConv.id
    );
    if (!globalList.length) {
      bar.classList.add("hidden");
      bar.innerHTML = "";
    } else {
      bar.classList.remove("hidden");
      bar.innerHTML = globalList.map((ap) => buildApprovalCardHtml(ap, { showJumpBtn: true })).join("");
    }
    renderConvApprovals();
    updateReviewBadges();
  }

  window.__jumpToApprovalConv = (provider, convId) => {
    if (!provider || !convId) return;
    $("reviewCenterModal").classList.add("hidden");
    selectConversation(provider, convId);
  };

  window.__approveReq = async (approvalId, decision, extra = {}) => {
    if (state.snapshot.pendingApprovals?.find(ap => ap.approvalId === approvalId)?.autoApproving) return;
    try {
      await callRpc("respond_approval", { approvalId, decision, ...extra });
      state.snapshot.pendingApprovals = (state.snapshot.pendingApprovals || []).filter(
        (x) => x.approvalId !== approvalId
      );
      renderApprovals();
      renderConversationList();
      renderTasks();
      toast(
        decision === "decline"
          ? "已拒绝/忽略该请求"
          : decision === "acceptForSession"
          ? "已允许，本会话同类请求将自动放行"
          : "已批准继续执行",
        "success"
      );
      if (state.activeConv) {
        setTimeout(() => loadConversationDetail(state.activeConv.provider, state.activeConv.id, true), 1200);
      }
    } catch (e) {
      toast(e.message, "error");
    }
  };

  window.__answerApprovalOpt = async (approvalId, qIdx, optIdx) => {
    const ap = (state.snapshot?.pendingApprovals || []).find((x) => x.approvalId === approvalId);
    if (!ap) return;
    const q = (ap.questions || [])[qIdx];
    const opt = (q?.options || [])[optIdx];
    const label = opt?.label || String(opt || "");
    const answers = {};
    if (q?.id) answers[q.id] = [label];
    await window.__approveReq(approvalId, "accept", { answers, customText: label });
  };

  window.__submitApprovalCustom = async (approvalId) => {
    const inputEl = document.getElementById(`apCustom_${approvalId}`);
    const customText = inputEl ? inputEl.value.trim() : "";
    if (!customText) {
      toast("请先输入您的答复内容", "error");
      return;
    }
    const ap = (state.snapshot?.pendingApprovals || []).find((x) => x.approvalId === approvalId);
    const answers = {};
    if (ap && Array.isArray(ap.questions) && ap.questions[0]?.id) {
      answers[ap.questions[0].id] = [customText];
    }
    await window.__approveReq(approvalId, "accept", { answers, customText });
  };

  window.__quickReplyConv = async (promptText) => {
    if (!state.activeConv || !promptText) return;
    const { provider, id } = state.activeConv;
    if (desktopDelivery(findSummaryConv(provider, id))) return toast("桌面任务请在电脑端审批", "error");
    try {
      $("reviewCenterModal").classList.add("hidden");
      const res = await callRpc("send_message", {
        provider,
        conversationId: id,
        prompt: promptText,
        approvalPolicy: provider === "codex" ? ($("composerApprovalSelect")?.value || "on-request") : undefined,
      }, 60);
      if (res.switchedConversationId && res.switchedConversationId !== id) {
        toast(res.notice || "已在续接会话发送审核结论", "success");
        await selectConversation(provider, res.switchedConversationId);
      } else {
        toast("已发送审核批准指令", "success");
        setTimeout(() => loadConversationDetail(provider, id, true), 1200);
      }
    } catch (e) {
      toast(e.message, "error");
    }
  };

  window.__prefillFeedback = (docTitle = "当前方案") => {
    $("reviewCenterModal").classList.add("hidden");
    const ta = $("composerInput");
    if (!ta) return;
    ta.value = `针对《${docTitle}》的修改意见：\n1. `;
    ta.focus();
    ta.dispatchEvent(new Event("input"));
  };

  const taskLabels = {
    all: "全部", review: "待审批", question: "待回答", paused: "队列暂停",
    failed: "异常 / 中断", running: "运行中", unread: "完成未读", idle: "空闲",
  };
  let taskFilter = "all";
  const seen = new Map();
  function readStamp(key) {
    try { return Number(localStorage.getItem("ai-online.read." + storageScope + key)) || 0; }
    catch { return seen.get(key) || 0; }
  }

  function markConversationRead() {
    const c = state.activeConv;
    if (!c || document.hidden || (isMobileViewport() && state.mobileTab !== "chat")) return;
    const outcome = findSummaryConv(c.provider, c.id)?.outcome;
    if (!outcome?.ts || outcome.ts <= readStamp(activeKey()) || state.activeDetail?.status === "running") return;
    seen.set(activeKey(), outcome.ts);
    try { localStorage.setItem("ai-online.read." + storageScope + activeKey(), String(outcome.ts)); } catch {}
    renderTasks();
  }

  function queueFor(c) {
    return (state.snapshot.queues || []).find(q => q.provider === c.provider && q.conversationId === c.id);
  }

  function taskRows() {
    const rows = new Map();
    function add(c) {
      if (!c.id) return;
      const row = rows.get(convKey(c)) || { ...c, pending: [] };
      rows.set(convKey(c), row);
      return row;
    }
    for (const provider of ["codex", "antigravity"]) {
      for (const c of state.snapshot[provider]?.conversations || []) {
        if (!c.archived || c.status === "running") add({ ...c, provider });
      }
    }
    for (const ap of state.snapshot.pendingApprovals || []) {
      if (ap.threadId) add({ provider: ap.provider || "codex", id: ap.threadId }).pending.push(ap);
    }
    for (const q of state.snapshot.queues || []) {
      add({ provider: q.provider, id: q.conversationId }).queue = q;
    }
    const order = Object.keys(taskLabels);
    for (const row of rows.values()) {
      const unread = row.outcome?.ts > readStamp(convKey(row));
      row.category = row.pending.some(a => a.kind !== "question") ? "review" :
        row.pending.length ? "question" : row.queue?.reason ? "paused" :
        row.status === "running" ? "running" :
        row.runFailed || (unread && row.outcome.status !== "completed") ? "failed" :
        unread ? "unread" : "idle";
    }
    return [...rows.values()].sort((a, b) => order.indexOf(a.category) - order.indexOf(b.category) ||
      (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
  }

  function renderTasks() {
    const rows = taskRows();
    const counts = { all: rows.length };
    for (const r of rows) counts[r.category] = (counts[r.category] || 0) + 1;
    const attention = rows.length - (counts.running || 0) - (counts.idle || 0);
    $("tasksHint").textContent = `${rows.filter(r => r.status === "running").length} 运行中 · ${attention} 待查看`;
    if ($("tasksModal").classList.contains("hidden")) return;
    $("taskFilters").innerHTML = Object.entries(taskLabels).map(([key, label]) =>
      `<button type="button" class="btn btn-sm" data-filter="${key}" aria-pressed="${key === taskFilter}">${label} ${counts[key] || 0}</button>`
    ).join("");
    const filtered = rows.filter(r => taskFilter === "all" || r.category === taskFilter);
    const list = $("taskList");
    const top = list.scrollTop;
    list.replaceChildren();
    if (!filtered.length) list.textContent = "此分类暂无任务";
    for (const r of filtered) {
      const button = document.createElement("button");
      button.className = "task-row";
      button.dataset.status = r.category;
      const project = r.cwd?.split(/[\\/]/).filter(Boolean).pop() || r.projectId || "";
      const extra = r.pending[0]?.summary || r.queue?.reason || "";
      const info = [r.provider === "codex" ? "Codex" : "Antigravity", project,
        r.queue && `${r.queue.items.length} 条排队`, fmtRelativeTime(r.updatedAtMs)].filter(Boolean);
      button.innerHTML = `<span class="task-status">${taskLabels[r.category]}</span>
        <strong>${escapeHtml(r.title || r.id)}</strong><small>${escapeHtml(info.join(" · "))}</small>
        ${extra ? `<small>${escapeHtml(extra)}</small>` : ""}`;
      if (r.status === "running") {
        const live = document.createElement("small");
        live.dataset.liveProvider = r.provider;
        live.dataset.liveId = r.id;
        live.textContent = liveLabel(r.provider, r);
        button.appendChild(live);
      }
      button.onclick = () => {
        $("tasksModal").classList.add("hidden");
        selectConversation(r.provider, r.id);
        if (r.queue?.reason) $("queuePanel").open = true;
      };
      list.append(button);
    }
    list.scrollTop = top;
  }

  let remoteTarget = null;

  function refreshRemotePanel() {
    if ($("remoteModal").classList.contains("hidden")) return;
    const target = remoteTarget;
    const conv = state.activeConv;
    if (!target || activeKey() !== target.key) {
      $("remoteModal").classList.add("hidden");
      return;
    }
    const summary = findSummaryConv("codex", conv.id);
    const sameHost = state.agentInfo.hostname === target.host && state.agentInfo.pid === target.pid;
    const live = state.agentOnline && sameHost && !!summary?.desktop && !summary.desktop.unavailable &&
      !summary.archived && !summary.activeTurnId;
    const sameTurn = live && summary.desktop.turnId === target.turn;
    const warning = $("remoteState");
    warning.classList.toggle("changed", !sameTurn);
    warning.textContent = !state.agentOnline ? "AI Online 已离线，请在官方应用核实状态。" :
      !live ? "电脑或会话状态已变化，请重新选择会话。" :
      !sameTurn ? "原回合已结束或已切换，请重新核对任务。" :
      target.turn ? "桌面运行中 · 配对状态请在 ChatGPT 核实" : "桌面会话空闲";
    const draft = drafts.get(target.key);
    const pending = !!(draft.ticket || draft.sending || draft.loading);
    $("copyRemoteDraft").disabled = !sameTurn || pending || !$("composerInput").value.trim();
    $("remoteCopyHint").textContent = pending ? "草稿正在发送或等待回执，请先核对原会话，避免重复发送。" :
      "复制后请在 ChatGPT 粘贴发送。这里只复制文字，保留原草稿，不会加入队列。";
    const setup = $("openRemoteSettings");
    setup.classList.toggle("hidden", !state.agentInfo.canOpenRemoteSettings);
    setup.disabled = target.busy || !live;
  }

  function showRemotePanel() {
    const conv = state.activeConv;
    if (conv?.provider !== "codex") return;
    const summary = findSummaryConv("codex", conv.id);
    if (!summary?.desktop || summary.archived || summary.activeTurnId) return;
    remoteTarget = { key:activeKey(), host:state.agentInfo.hostname, pid:state.agentInfo.pid,
      title:summary.title || conv.id, turn:summary.desktop.turnId };
    $("remoteHost").textContent = remoteTarget.host || "当前电脑";
    $("remoteThread").textContent = remoteTarget.title;
    $("remoteProject").textContent = summary.cwd || "";
    $("remoteResult").textContent = "";
    $("remotePairing").open = false;
    $("remoteModal").classList.remove("hidden");
    refreshRemotePanel();
    $("copyRemoteTitle").focus();
  }

  async function copyForRemote(draft) {
    refreshRemotePanel();
    const target = remoteTarget;
    if (!target || $("remoteModal").classList.contains("hidden") || (draft && $("copyRemoteDraft").disabled)) return;
    try {
      await navigator.clipboard.writeText(draft ? $("composerInput").value : target.title);
      if (target === remoteTarget) $("remoteResult").textContent = draft ? "草稿文字已复制，尚未发送。" : "已复制会话标题。";
    } catch {
      if (target === remoteTarget) $("remoteResult").textContent = "浏览器未允许复制，请长按原文手动复制。";
    }
  }

  async function openRemoteSettings() {
    refreshRemotePanel();
    const target = remoteTarget;
    if (!target || $("remoteModal").classList.contains("hidden") || $("openRemoteSettings").disabled ||
        !state.agentInfo.canOpenRemoteSettings || !target.pid) return;
    if (!confirm("将在 " + target.host + " 前台打开官方配对设置，可能切换电脑窗口。请确认你在电脑旁，且没有任务正在操作屏幕。继续吗？")) return;
    target.busy = true;
    $("remoteResult").textContent = "正在请求电脑打开设置…";
    refreshRemotePanel();
    try {
      await callRpc("open_remote_settings", {conversationId:state.activeConv.id, agentPid:target.pid, confirmed:true}, 12);
      if (target === remoteTarget) $("remoteResult").textContent = "已向电脑发送打开设置的请求。请在电脑上完成配对。";
    } catch (err) {
      if (target === remoteTarget) $("remoteResult").textContent = err.message;
    } finally {
      target.busy = false;
      refreshRemotePanel();
    }
  }

  function renderNativeQueue(summary) {
    const { provider, id } = state.activeConv;
    const panel = $("nativeQueue");
    const queue = summary.desktop && !summary.activeTurnId && state.activeDetail?.desktopQueue;
    const list = $("nativeItems");
    const items = queue?.items || [];
    const message = $("desktopHint");
    message.textContent = summary.desktop?.unavailable ? "暂时无法核对桌面状态，请刷新后再操作。" :
      queue?.unavailable ? "暂时无法读取桌面队列，请稍后刷新。" :
      summary.desktop?.turnId ? "即时引导和审批请用 ChatGPT 手机端。" :
      summary.desktop?.writerLocked ? "消息交给桌面原会话，通常需等几秒。无需切换电脑窗口。" :
      items.length ? "桌面仍有待执行消息，请在电脑端核对或撤回。" : "";
    const remote = provider === "codex" && !!summary.desktop && !summary.archived && !summary.activeTurnId;
    $("desktopRoute").classList.toggle("hidden", !remote && !message.textContent);
    $("remoteBtn").classList.toggle("hidden", !remote);
    message.classList.toggle("hidden", !message.textContent);
    refreshRemotePanel();
    panel.classList.toggle("hidden", !items.length);
    if (panel.renderedQueue === queue) return;
    panel.renderedQueue = queue;
    list.replaceChildren();
    $("nativeSummary").textContent = "桌面原会话 · " + items.length + (queue?.more ? "+" : "") + " 条待执行";
    for (const [index,item] of items.entries()) {
      const row = document.createElement("div");
      const label = document.createElement("span");
      label.textContent = (index + 1) + ". " + item.prompt;
      row.appendChild(label);
      if (item.phone) {
        const cancel = document.createElement("button");
        cancel.type = "button";
        cancel.className = "btn btn-ghost btn-sm";
        cancel.textContent = "撤回";
        cancel.onclick = async () => {
          cancel.disabled = true;
          try {
            await callRpc("cancel_desktop", {provider, conversationId:id, id:item.id});
            toast("已从桌面队列撤回", "success");
          } catch (err) { toast(err.message, "error"); }
          finally {
            await loadConversationDetail(provider, id, true);
            cancel.disabled = false;
          }
        };
        row.appendChild(cancel);
      }
      list.appendChild(row);
    }
  }

  function renderQueue() {
    const c = state.activeConv;
    const q = queueFor(c);
    const summary = findSummaryConv(c.provider, c.id);
    const panel = $("queuePanel");
    $("queueBtn").classList.toggle("hidden", !!desktopDelivery(summary) || !state.snapshot.deliveryVersion || (!q && !summary?.activeTurnId));
    panel.classList.toggle("hidden", !q);
    if (!q) { panel.dataset.version = ""; return; }
    if (panel.dataset.version === q.version) return;
    panel.dataset.version = q.version;
    $("queueSummary").textContent = `${q.items.length} 条排队 · ${q.reason || (q.sending ? "正在发送" : "上一轮成功后依次发送")}`;
    panel.classList.toggle("paused", !!q.reason);
    const list = $("queueItems");
    list.replaceChildren();
    const control = (parent, label, op, item) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-ghost btn-sm";
      btn.disabled = !!q.sending;
      btn.textContent = label;
      btn.onclick = () => {
        const params = { provider: q.provider, conversationId: q.conversationId, version: q.version, op, id: item?.id };
        if (op === "edit") {
          $("queuePrompt").value = item.prompt;
          $("editQueueModal").classList.remove("hidden");
          $("queuePrompt").focus();
          $("editQueueForm").onsubmit = async e => {
            e.preventDefault();
            if (await updateQueue({ ...params, prompt: $("queuePrompt").value })) $("editQueueModal").classList.add("hidden");
          };
        } else updateQueue(params);
      };
      parent.appendChild(btn);
    };
    if (q.reason && !q.items[0]?.uncertain) control(list, "继续队列", "resume");
    q.items.forEach((item, i) => {
      const row = document.createElement("div");
      const label = document.createElement("span");
      label.textContent = `${i + 1}. ${item.imageCount ? "[" + item.imageCount + " 图] " : ""}${item.prompt}`;
      label.title = label.textContent;
      row.appendChild(label);
      if (i && !q.items[i - 1].uncertain) control(row, "上移", "up", item);
      if (!item.uncertain) control(row, "编辑", "edit", item);
      control(row, item.uncertain ? "核对后移除" : "取消", "cancel", item);
      list.appendChild(row);
    });
  }

  async function updateQueue(params) {
    try {
      await callRpc("update_queue", params);
      return true;
    } catch (err) {
      toast(err.message, "error");
      return false;
    }
  }

  function getMergedConversations() {
    const cList = (state.snapshot?.codex?.conversations || []).map((c) => ({ ...c, provider: "codex" }));
    const aList = (state.snapshot?.antigravity?.conversations || []).map((c) => ({ ...c, provider: "antigravity" }));
    let all = [...cList, ...aList];

    if (state.filterProvider !== "all") {
      all = all.filter((c) => c.provider === state.filterProvider);
    }
    if (!state.showArchived) {
      all = all.filter((c) => !c.archived || c.status === "running");
    }
    if (state.searchQuery.trim()) {
      const q = state.searchQuery.trim().toLowerCase();
      all = all.filter(
        (c) =>
          (c.title || "").toLowerCase().includes(q) ||
          (c.cwd || "").toLowerCase().includes(q) ||
          (c.id || "").toLowerCase().includes(q)
      );
    }

    all.sort((a, b) => {
      if ((a.status === "running") !== (b.status === "running")) return a.status === "running" ? -1 : 1;
      if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
      return (b.updatedAtMs || 0) - (a.updatedAtMs || 0);
    });
    return all;
  }

  function liveLabel(provider, row) {
    if (!state.agentOnline) return "电脑离线 · 上次运行中";
    const pending = state.snapshot.pendingApprovals?.find(ap =>
      (ap.provider || "codex") === provider && ap.threadId === row.id);
    const phase = pending ? (pending.kind === "question" ? "等待回答" : "等待审批") :
      ({tool:"正在调用工具", reply:"正在回复", working:"正在处理"})[row.activity?.phase] || "正在执行";
    const start = row.activity?.startedAtMs;
    if (!start) return phase;
    const elapsed = Math.max(0, Math.floor((Date.now() - start) / 1000));
    const pad = n => String(n).padStart(2, "0");
    const hours = Math.floor(elapsed / 3600);
    return phase + " · " + (hours ? hours + ":" : "") + pad(Math.floor(elapsed / 60) % 60) + ":" + pad(elapsed % 60);
  }

  function renderLiveIndicators() {
    if (document.hidden) return;
    for (const el of document.querySelectorAll("[data-live-id]")) {
      const { liveId, liveProvider } = el.dataset;
      const row = findSummaryConv(liveProvider, liveId);
      if (row?.status !== "running") continue;
      const label = liveLabel(liveProvider, row);
      if (label !== el.textContent) el.textContent = label;
    }
  }
  setInterval(renderLiveIndicators, 1000);

  function renderConversationList() {
    const listEl = $("convList");
    const items = getMergedConversations();
    if (!items.length) {
      listEl.innerHTML = `<div class="empty-hint" style="padding:28px;text-align:center;color:var(--text-muted);">暂无符合筛选条件的对话</div>`;
      return;
    }

    const pendingKeys = new Set(
      (state.snapshot?.pendingApprovals || [])
        .filter((ap) => ap.threadId)
        .map((ap) => `${ap.provider}:${ap.threadId}`)
    );

    listEl.innerHTML = "";
    const running = items.filter(item => item.status === "running").length;
    items.forEach((item, index) => {
      if (running && (index === 0 || index === running)) {
        const heading = document.createElement("div");
        heading.className = "conv-section";
        heading.textContent = index === 0 ? "正在执行 · " + running : "其他会话";
        listEl.appendChild(heading);
      }
      const isActive =
        state.activeConv &&
        state.activeConv.provider === item.provider &&
        state.activeConv.id === item.id;
      const div = document.createElement("div");
      div.className = `conv-item${isActive ? " active" : ""}`;

      const pBadge = item.provider === "codex"
        ? `<span class="provider-tag codex">${desktopDelivery(item) ? "桌面 Codex" : "CDX"}</span>`
        : `<span class="provider-tag agy">AGY</span>`;
      const runDot = `<span class="run-dot ${item.status === "running" ? "running" : ""}" title="${item.status === "running" ? "运行中" : "空闲"}"></span>`;
      const pendingBadge = pendingKeys.has(`${item.provider}:${item.id}`)
        ? `<span class="pending-conv-tag">🔔 待审核</span>`
        : "";
      const flags = `${item.pinned ? "📌" : ""}${item.starred ? "⭐" : ""}${item.archived ? "📦" : ""}`;
      const folderName = item.cwd
        ? item.cwd.split(/[\\/]/).filter(Boolean).slice(-1)[0] || item.cwd
        : item.projectId
        ? `Project ${item.projectId.slice(0, 6)}`
        : "";
      const tokText = item.totalTokens ? `${fmtTokens(item.totalTokens)} tok` : "";

      div.innerHTML = `
        <div class="conv-item-top">
          <div class="conv-item-badges">
            ${runDot}
            ${pBadge}
            ${pendingBadge}
            ${flags ? `<span style="font-size:11px;">${flags}</span>` : ""}
          </div>
          <span class="conv-time">${escapeHtml(fmtRelativeTime(item.updatedAtMs))}</span>
        </div>
        <div class="conv-item-title">${escapeHtml(item.title || "未命名会话")}</div>
        <div class="conv-item-sub">
          <span class="conv-cwd" title="${escapeHtml(item.cwd || "")}">${escapeHtml(folderName)}</span>
          <span>${escapeHtml(tokText)}</span>
        </div>
      `;
      if (item.status === "running") {
        div.classList.add("is-running");
        const label = document.createElement("span");
        label.className = "conv-activity";
        label.dataset.liveId = item.id;
        label.dataset.liveProvider = item.provider;
        label.textContent = liveLabel(item.provider, item);
        div.appendChild(label);
      }
      div.addEventListener("click", () => {
        selectConversation(item.provider, item.id);
      });
      listEl.appendChild(div);
    });
  }

  async function selectConversation(provider, id) {
    clearTimeout(pendingLiveTimer);
    pendingLiveTimer = null;
    state.activeConv = { provider, id };
    state.activeDetail = null;
    $("queuePanel").open = false;
    $("nativeQueue").open = false;
    $("composerApprovalSelect").value = "on-request";
    restoreComposer();
    renderConversationList();
    $("chatEmpty").classList.add("hidden");
    $("chatActive").classList.remove("hidden");
    setMobileTab("chat", true);
    renderSessionRulesBar();
    updateActiveHeaderFromSnapshot();
    populateComposerModels(provider);
    $("messagesContainer").innerHTML = `<div style="color:var(--text-muted);padding:24px;text-align:center;">正在从本地电脑拉取会话详情...</div>`;
    await loadConversationDetail(provider, id, false);
  }

  function findSummaryConv(provider, id) {
    const arr = provider === "codex"
      ? state.snapshot?.codex?.conversations
      : state.snapshot?.antigravity?.conversations;
    return (arr || []).find((c) => c.id === id) || null;
  }

  function updateActiveHeaderFromSnapshot() {
    if (!state.activeConv) return;
    const { provider, id } = state.activeConv;
    const summary = findSummaryConv(provider, id) || state.activeDetail || {};

    const pBadge = $("activeProviderBadge");
    pBadge.className = `provider-tag ${provider === "codex" ? "codex" : "agy"}`;
    pBadge.textContent = provider === "codex" ? "CDX" : "AGY";

    const isRunning = summary.status === "running";
    const live = $("liveActivity");
    live.classList.toggle("hidden", !isRunning);
    if (isRunning) {
      live.dataset.liveProvider = provider;
      live.dataset.liveId = id;
      live.textContent = liveLabel(provider, summary);
    } else {
      delete live.dataset.liveId;
      live.textContent = "";
    }
    const native = desktopDelivery(summary);
    const locked = native || !!summary.desktop?.unavailable;
    const rBadge = $("activeRunBadge");
    rBadge.className = `run-badge ${isRunning ? "running" : ""}`;
    rBadge.textContent = native?.expectedTurnId ? "● 桌面运行中" : native ? "桌面待命" : isRunning ? "● 运行中" : "空闲";

    $("activeTitle").textContent = summary.title || state.activeDetail?.title || id;

    const metaParts = [];
    if (summary.cwd) {
      const shortCwd = isMobileViewport()
        ? summary.cwd.split(/[\\/]/).filter(Boolean).slice(-2).join("/")
        : summary.cwd;
      metaParts.push(`📁 ${shortCwd}`);
    }
    if (summary.model || state.activeDetail?.model) {
      metaParts.push(summary.model || state.activeDetail.model);
    }
    if (summary.totalTokens || state.activeDetail?.totalTokens) {
      metaParts.push(`${fmtTokens(summary.totalTokens || state.activeDetail?.totalTokens)} tok`);
    }
    if (!metaParts.length) metaParts.push(`ID: ${id.slice(0, 12)}...`);
    $("activeMetaLine").textContent = metaParts.join(" · ");

    // Desktop & Mobile Interrupt buttons
    $("interruptBtn").classList.toggle("hidden", !isRunning || locked);
    $("mobileInterruptBtn").classList.toggle("hidden", !isRunning || locked);
    for (const btn of ["archiveConvBtn", "deleteConvBtn", "mActArchive", "mActDelete"]) $(btn).disabled = locked;
    $("composerModelSelect").closest("label").classList.toggle("hidden", locked);
    $("composerApprovalWrap").classList.toggle("hidden", locked || provider !== "codex");

    const pinBtn = $("pinConvBtn");
    const starBtn = $("starConvBtn");
    const mPin = $("mActPin");
    const mStar = $("mActStar");
    if (provider === "antigravity") {
      pinBtn.classList.remove("hidden");
      starBtn.classList.remove("hidden");
      mPin.classList.remove("hidden");
      mStar.classList.remove("hidden");
      pinBtn.textContent = summary.pinned ? "📌 取消置顶" : "📌 置顶";
      starBtn.textContent = summary.starred ? "⭐ 取消星标" : "⭐ 星标";
      mPin.textContent = summary.pinned ? "📌 取消置顶" : "📌 置顶该对话";
      mStar.textContent = summary.starred ? "⭐ 取消星标" : "⭐ 添加星标";
    } else {
      pinBtn.classList.add("hidden");
      starBtn.classList.add("hidden");
      mPin.classList.add("hidden");
      mStar.classList.add("hidden");
    }

    $("archiveConvBtn").textContent = summary.archived ? "📂 恢复" : "📦 归档";
    $("mActArchive").textContent = summary.archived ? "📂 从归档箱恢复" : "📦 归档隐藏该对话";
    $("composerSendBtn").textContent = native?.expectedTurnId ? "排入下一轮" : native ? "交给桌面" : isRunning ? "立即引导" : "发送";
    $("composerInput").placeholder = native ? "给桌面原会话追加任务…" : "输入消息给本地对话...";
    renderNativeQueue(summary);
    renderQueue();
    renderConvApprovals();
    updateReviewBadges();
  }

  function populateComposerModels(provider) {
    const sel = $("composerModelSelect");
    sel.innerHTML = `<option value="">默认模型</option>`;
    if (provider === "antigravity") {
      [
        ["flash", "Gemini Flash"],
        ["pro", "Gemini Pro"],
        ["flash_lite", "Flash Lite"],
      ].forEach(([v, label]) => {
        const opt = document.createElement("option");
        opt.value = v;
        opt.textContent = label;
        sel.appendChild(opt);
      });
    } else {
      const models = state.snapshot?.codex?.models || [];
      models.forEach((m) => {
        const id = typeof m === "string" ? m : m.id || m.model;
        if (!id) return;
        const opt = document.createElement("option");
        opt.value = id;
        opt.textContent = m.displayName || id;
        sel.appendChild(opt);
      });
    }
  }

  async function loadConversationDetail(provider, id, silent = false) {
    if (state.activeConv?.id !== id || state.activeConv.provider !== provider) return;
    const request = {};
    state.detailRequest = request;
    state.lastDetailRead = Date.now();
    try {
      const previousDetail = state.activeDetail;
      const after = silent && provider === "codex" && previousDetail?.id === id &&
        previousDetail.provider === provider && findSummaryConv(provider, id)?.status === "running"
        ? previousDetail.revision : null;
      const res = after
        ? await callRpc("get_conversation", {provider, conversationId:id, after}, 12)
        : await apiFetch(`/api/conversations/${encodeURIComponent(provider)}/${encodeURIComponent(id)}`);
      if (state.detailRequest !== request || state.activeConv?.provider !== provider || state.activeConv.id !== id) return;
      const keep = res.detail?.keep;
      if (res.detail?.reviewCenter?.fromEntries) {
        if (!after || res.detail.id !== id || res.detail.provider !== provider) return;
        res.detail.entries = res.detail.entries.map(e => {
          if (e.reuse === undefined) return e;
          if (!Number.isInteger(e.reuse) || !previousDetail.entries[e.reuse]) throw Error("会话记录已变化");
          return previousDetail.entries[e.reuse];
        });
      }
      if (keep) {
        const drop = res.detail.drop ?? 0;
        if (!after || res.detail.id !== id || res.detail.provider !== provider ||
            !Number.isInteger(drop) || drop < 0 || !Number.isInteger(keep) ||
            keep < 0 || drop + keep > previousDetail.entries.length) return;
        res.detail.entries = previousDetail.entries.slice(drop, drop + keep).concat(res.detail.entries);
      }
      if (res.detail?.reviewCenter?.fromEntries) {
        const rc = res.detail.reviewCenter;
        rc.guardianReviews = res.detail.entries.filter(e => e.kind === "guardian_review_group")
          .flatMap(e => e.items).sort((a,b) => a.ts - b.ts);
        rc.codeReviews = res.detail.entries.filter(e => e.kind === "code_review");
      }
      // A running turn can persist a streamed assistant message before the next tool starts.
      const key = `${provider}:${id}`;
      if (state.streamBuffers[key]) {
        const previous = new Set((previousDetail?.entries || []).filter(e => e.kind === "assistant").map(e => JSON.stringify([e.ts, e.text])));
        for (const entry of res.detail?.entries || []) {
          if (entry.kind === "assistant" && entry.text && !previous.has(JSON.stringify([entry.ts, entry.text])) &&
              state.streamBuffers[key].trimStart().startsWith(entry.text)) {
            state.streamBuffers[key] = state.streamBuffers[key].trimStart().slice(entry.text.length);
          }
        }
      }
      state.activeDetail = res.detail;
      if (!res.cached && res.detail?.status === "idle" && findSummaryConv(provider, id)?.status !== "running") {
        delete state.streamBuffers[key];
      }
      if (provider === "codex" && res.detail?.permissionMode && $("composerApprovalSelect") &&
          (!silent || !previousDetail || previousDetail.permissionMode !== res.detail.permissionMode)) {
        $("composerApprovalSelect").value = res.detail.permissionMode;
      }
      updateActiveHeaderFromSnapshot();
      if (!after || after !== res.detail?.revision) renderActiveConversation();
      if (!res.cached) markConversationRead();
    } catch (e) {
      if (!silent && state.detailRequest === request) {
        $("messagesContainer").innerHTML = `<div style="color:#fca5a5;padding:24px;text-align:center;">加载失败: ${escapeHtml(e.message)}</div>`;
      }
    } finally {
      if (state.detailRequest === request) state.detailRequest = null;
    }
  }

  function groupToolActivity(entries) {
    const result = [];
    let steps = [];
    function flush() {
      if (steps.some(step => step.kind === "tool")) result.push({ kind: "tool_group", steps });
      else result.push(...steps);
      steps = [];
    }
    for (const entry of entries) {
      if (entry.kind === "tool" || entry.kind === "thinking") steps.push(entry);
      else if (steps[steps.length - 1]?.kind === "tool" && entry.kind === "assistant" &&
               /^🖼️ 工具输出图片 \(\d+ 张\)$/.test(entry.text) && entry.images?.length) {
        const tool = steps[steps.length - 1];
        steps[steps.length - 1] = { ...tool, images: [...(tool.images || []), ...entry.images] };
      }
      else {
        flush();
        result.push(entry);
      }
    }
    flush();
    return result;
  }

  function toolFailed(step) {
    return (step.exitCode != null && Number(step.exitCode) !== 0) || /^(failed|error)$/i.test(step.status || "");
  }

  function shouldFollowChat(box) {
    if (box.scrollHeight - box.scrollTop - box.clientHeight >= 32) return false;
    const view = box.getBoundingClientRect();
    return !Array.from(box.querySelectorAll(".tool-group[open]")).some(group => {
      const rect = group.getBoundingClientRect();
      return rect.bottom > view.top && rect.top < view.bottom;
    });
  }

  function renderToolGroup(steps, previousGroups, occurrences) {
    const tools = steps.filter(step => step.kind === "tool");
    const first = tools[0];
    const identity = JSON.stringify(first.id || first.callId || [first.ts, first.title]);
    const occurrence = occurrences.get(identity) || 0;
    occurrences.set(identity, occurrence + 1);
    const key = identity + ":" + occurrence;
    const previous = previousGroups.get(key);
    const failures = tools.filter(toolFailed).length;
    const running = tools.filter(t => /^(running|inProgress)$/.test(t.status) && !toolFailed(t)).length;
    const completed = tools.filter(t => !toolFailed(t) && (t.exitCode === 0 || /^(done|completed)$/.test(t.status))).length;
    const elapsed = tools.reduce((sum, t) => sum + (Number(t.durationMs) || 0), 0);
    const stats = [completed && `${completed} 成功`, running && `${running} 运行中`,
      elapsed && `累计 ${(elapsed / 1000).toFixed(1)}s`].filter(Boolean).join(" · ");
    const group = document.createElement("details");
    group.className = "fold-card tool-group";
    group.dataset.groupKey = key;
    group.innerHTML = `<summary><span>执行记录 · ${tools.length} 项${stats ? " · " + stats : ""}</span>${failures
      ? `<span class="tool-failure">${failures} 项失败</span>` : ""}</summary><div class="tool-steps"></div>`;
    const body = group.lastElementChild;
    function fill() {
      if (!group.open || body.childElementCount) return;
      body.innerHTML = steps.map(step => {
        const title = step.kind === "thinking" ? "思考摘要" : step.title || "工具调用";
        const label = step.exitCode != null ? `退出码 ${step.exitCode}` :
          ({ done: "已完成", completed: "已完成", running: "运行中", inProgress: "运行中", failed: "失败", unknown: "结果未知" }[step.status] || step.status || "");
        const status = label + (step.durationMs == null ? "" : ` · ${(step.durationMs / 1000).toFixed(2)}s`);
        const content = step.kind === "thinking" ? [step.text] : [step.args, step.output];
        const text = [...new Set(content.filter(v => v != null && v !== "").map(v =>
          typeof v === "string" ? v : JSON.stringify(v, null, 2)))];
        return `<div class="tool-step"><div class="tool-step-header"><strong>${escapeHtml(title)}</strong>
          <span class="${toolFailed(step) ? "tool-failure" : ""}">${escapeHtml(status)}</span></div>${
          text.map(value => `<pre>${escapeHtml(value)}</pre>`).join("")}${renderImagesGallery(step.images)}</div>`;
      }).join("");
    }
    group.addEventListener("toggle", fill);
    if (previous?.open) {
      group.open = true;
      fill();
    }
    return group;
  }

  function renderActiveConversation() {
    const box = $("messagesContainer");
    const detail = state.activeDetail;
    if (!detail) return;

    const entries = detail.entries || [];
    if (!entries.length) {
      const running = findSummaryConv(detail.provider, detail.id)?.status === "running";
      box.innerHTML = `<div class="empty-hint" style="color:var(--text-muted);padding:32px;text-align:center;">${running
        ? "正在执行，等待第一条输出…" : "该对话暂无消息记录，可在下方输入框发送第一条指令。"}</div>`;
      renderStreamingTail();
      return;
    }

    const nearBottom = shouldFollowChat(box);
    const scrollTop = box.scrollTop;
    const previousGroups = new Map(Array.from(box.querySelectorAll(".tool-group"), group =>
      [group.dataset.groupKey, { open: group.open, scroll: group.lastElementChild.scrollTop }]));
    const previousReviews = new Map(Array.from(box.querySelectorAll("[data-review-key]"), group =>
      [group.dataset.reviewKey, group.open]));
    const focusedGroup = document.activeElement?.closest(".tool-group")?.dataset.groupKey;
    const occurrences = new Map();
    const timeline = document.createDocumentFragment();

    groupToolActivity(entries).forEach((entry) => {
      const galleryHtml = renderImagesGallery(entry.images);
      if (entry.kind === "user") {
        const el = document.createElement("div");
        el.className = "msg-block msg-user";
        el.innerHTML = `
          <div class="msg-header">
            <span>👤 用户</span>
            <span>${escapeHtml(fmtRelativeTime(entry.ts))}</span>
          </div>
          ${entry.text ? `<div class="msg-content">${renderLightMarkdown(entry.text)}</div>` : ""}
          ${galleryHtml}
        `;
        timeline.appendChild(el);
      } else if (entry.kind === "assistant") {
        const el = document.createElement("div");
        el.className = "msg-block msg-assistant";
        const tokMeta = entry.tokens ? ` · ${fmtTokens(entry.tokens)} tok` : "";
        el.innerHTML = `
          <div class="msg-header">
            <span>🤖 ${escapeHtml(entry.model || (detail.provider === "codex" ? "Codex" : "Antigravity"))}${escapeHtml(tokMeta)}</span>
            <span>${escapeHtml(fmtRelativeTime(entry.ts))}</span>
          </div>
          ${entry.text ? `<div class="msg-content">${renderLightMarkdown(entry.text)}</div>` : ""}
          ${galleryHtml}
        `;
        timeline.appendChild(el);
      } else if (entry.kind === "thinking") {
        const details = document.createElement("details");
        details.className = "fold-card";
        details.innerHTML = `
          <summary>
            <span>💭 思考过程摘要</span>
            <span>展开 ▾</span>
          </summary>
          <div class="fold-body">${escapeHtml(entry.text)}</div>
        `;
        timeline.appendChild(details);
      } else if (entry.kind === "tool_group") {
        timeline.appendChild(renderToolGroup(entry.steps, previousGroups, occurrences));
      } else if (entry.kind === "guardian_review_group") {
        const items = Array.isArray(entry.items) ? entry.items : [];
        const deniedCount =
          Number(entry.deniedCount) || items.filter((r) => r.status === "denied").length;
        const details = document.createElement("details");
        details.className = `guardian-group-card${deniedCount > 0 ? " has-denied" : ""}`;
        const reviewKey = items[0]?.reviewId;
        const prior = previousReviews.get(reviewKey);
        if (reviewKey) details.dataset.reviewKey = reviewKey;
        details.open = prior === undefined ? deniedCount > 0 : prior;
        const rightTag =
          deniedCount > 0
            ? `🚫 ${deniedCount} 项拦截 · 点击查看 ▾`
            : `✅ 全部通过 · 展开明细 ▾`;
        details.innerHTML = `
          <summary>
            <span>🛡️ Guardian AI 安全自动审核 (${items.length} 项操作评估)</span>
            <span>${rightTag}</span>
          </summary>
          <div class="guardian-list"></div>
        `;
        const showReviews = () => {
          if (details.open && !details.lastElementChild.childElementCount)
            details.lastElementChild.innerHTML = items.map(renderGuardianItemHtml).join("");
        };
        details.addEventListener("toggle", showReviews);
        showReviews();
        timeline.appendChild(details);
      } else if (entry.kind === "code_review") {
        const el = document.createElement("div");
        el.className = "code-review-card";
        el.innerHTML = `
          <div class="msg-header">
            <span style="color:#c7d2fe;font-weight:700;">🔍 ${escapeHtml(entry.title || "Codex 代码审查报告 (/review)")}</span>
            <span>${escapeHtml(fmtRelativeTime(entry.ts))}</span>
          </div>
          <div class="msg-content">${renderLightMarkdown(entry.text || "")}</div>
        `;
        timeline.appendChild(el);
      } else if (entry.kind === "file_diff") {
        const details = document.createElement("details");
        details.className = "fold-card";
        details.innerHTML = `
          <summary>
            <span>📝 ${escapeHtml(entry.title || "文件修改 Diff")}</span>
            <span>查看变更 ▾</span>
          </summary>
          <div class="fold-body" style="padding:0;white-space:normal;">
            <button class="btn btn-secondary btn-sm annotate-change" type="button">批注这次变更</button>
            <div class="diff-viewer" style="border:none;border-radius:0;">${renderColorizedDiff(entry.diff || entry.output || "")}</div>
          </div>
        `;
        details.querySelector(".annotate-change").onclick = () => openReviewCenter("diff", entry);
        timeline.appendChild(details);
      } else if (entry.kind === "review_artifact") {
        const el = document.createElement("div");
        el.className = `artifact-review-card${entry.requestFeedback ? " needs-feedback" : ""}`;
        const safeFile = escapeHtml(entry.fileName || "方案文档");
        el.innerHTML = `
          <div class="approval-card-top">
            <div>
              <strong style="color:${entry.requestFeedback ? "#fde68a" : "#a7f3d0"};">${escapeHtml(entry.title || entry.fileName || "方案/文档产物")}</strong>
              ${entry.summary ? `<div class="field-hint" style="margin-top:3px;">${escapeHtml(entry.summary)}</div>` : ""}
            </div>
            <span class="conv-time">${escapeHtml(fmtRelativeTime(entry.ts))}</span>
          </div>
          <details class="fold-card"${entry.requestFeedback ? " open" : ""}>
            <summary>
              <span>📖 展开阅读完整内容 (${safeFile})</span>
              <span>展开 ▾</span>
            </summary>
            <div class="fold-body" style="white-space:normal;font-family:inherit;color:var(--text-main);">
              <div class="msg-content">${renderLightMarkdown(entry.text || "")}</div>
            </div>
          </details>
          <div class="approval-actions">
            <button type="button" class="btn btn-primary btn-sm" onclick="window.__quickReplyConv('我已审阅并批准《${safeFile}》，请按方案继续执行。')">✅ 批准并继续执行</button>
            <button type="button" class="btn btn-secondary btn-sm" onclick="window.__prefillFeedback('${safeFile}')">💬 提出修改意见</button>
          </div>
        `;
        timeline.appendChild(el);
      }
    });

    box.replaceChildren(timeline);
    for (const group of box.querySelectorAll(".tool-group")) {
      if (group.open) group.lastElementChild.scrollTop = previousGroups.get(group.dataset.groupKey)?.scroll || 0;
      if (group.dataset.groupKey === focusedGroup) group.firstElementChild.focus({ preventScroll: true });
    }
    updateReviewBadges();
    renderStreamingTail(false);
    box.scrollTop = nearBottom ? box.scrollHeight : scrollTop;
  }

  function renderStreamingTail(follow) {
    if (!state.activeConv) return;
    const key = `${state.activeConv.provider}:${state.activeConv.id}`;
    const buf = state.streamBuffers[key];
    let tail = document.getElementById("liveStreamTail");
    if (!buf) {
      if (tail) tail.remove();
      return;
    }
    const box = $("messagesContainer");
    const nearBottom = follow ?? shouldFollowChat(box);
    if (!tail) {
      box.querySelector(".empty-hint")?.remove();
      tail = document.createElement("div");
      tail.id = "liveStreamTail";
      tail.className = "msg-block msg-assistant";
      box.appendChild(tail);
    }
    tail.innerHTML = `
      <div class="msg-header">
        <span>🤖 正在实时输出...</span>
        <span>LIVE</span>
      </div>
      <div class="msg-content">${renderLightMarkdown(buf)}</div>
    `;
    if (nearBottom) box.scrollTop = box.scrollHeight;
  }

  // --- Shared Conversation Actions ---
  async function doRenameConv() {
    if (!state.activeConv) return;
    const cur = $("activeTitle").textContent;
    const next = prompt("请输入新的对话标题：", cur);
    if (!next || next.trim() === cur) return;
    try {
      await callRpc("update_conversation", {
        provider: state.activeConv.provider,
        conversationId: state.activeConv.id,
        title: next.trim(),
      });
      toast("重命名成功", "success");
    } catch (e) {
      toast(e.message, "error");
    }
  }

  async function doPinConv() {
    if (!state.activeConv) return;
    const cur = findSummaryConv(state.activeConv.provider, state.activeConv.id);
    try {
      await callRpc("update_conversation", {
        provider: state.activeConv.provider,
        conversationId: state.activeConv.id,
        pinned: !cur?.pinned,
      });
      toast(!cur?.pinned ? "已置顶" : "已取消置顶", "success");
    } catch (e) {
      toast(e.message, "error");
    }
  }

  async function doStarConv() {
    if (!state.activeConv) return;
    const cur = findSummaryConv(state.activeConv.provider, state.activeConv.id);
    try {
      await callRpc("update_conversation", {
        provider: state.activeConv.provider,
        conversationId: state.activeConv.id,
        starred: !cur?.starred,
      });
      toast(!cur?.starred ? "已加星标" : "已取消星标", "success");
    } catch (e) {
      toast(e.message, "error");
    }
  }

  async function doArchiveConv() {
    if (!state.activeConv) return;
    const cur = findSummaryConv(state.activeConv.provider, state.activeConv.id);
    const targetArchived = !cur?.archived;
    try {
      await callRpc("update_conversation", {
        provider: state.activeConv.provider,
        conversationId: state.activeConv.id,
        archived: targetArchived,
      });
      toast(targetArchived ? "对话已归档" : "对话已恢复", "success");
      if (targetArchived && isMobileViewport()) {
        setMobileTab("list");
      }
    } catch (e) {
      toast(e.message, "error");
    }
  }

  async function doDeleteConv() {
    if (!state.activeConv) return;
    if (!confirm("确定要永久删除该对话吗？此操作不可撤销。")) return;
    const { provider, id } = state.activeConv;
    try {
      await callRpc("delete_conversation", { provider, conversationId: id });
      drafts.clear(`${provider}:${id}`);
      state.activeConv = null;
      state.activeDetail = null;
      $("chatActive").classList.add("hidden");
      $("chatEmpty").classList.remove("hidden");
      setMobileTab("list");
      toast("对话已删除", "success");
    } catch (e) {
      toast(e.message, "error");
    }
  }

  async function doInterruptConv() {
    if (!state.activeConv) return;
    try {
      await callRpc("interrupt_conversation", {
        provider: state.activeConv.provider,
        conversationId: state.activeConv.id,
      });
      toast("已发送中断信号", "success");
    } catch (e) {
      toast(e.message, "error");
    }
  }

  function openNotice(msg) {
    if (!notices.ready) return;
    document.querySelectorAll(".modal-backdrop").forEach(el => el.classList.add("hidden"));
    if (!["codex", "antigravity"].includes(msg.provider) || !msg.conversationId) {
      $("tasksBtn").click();
      return;
    }
    selectConversation(msg.provider, msg.conversationId);
    if (msg.kind === "paused") $("queuePanel").open = true;
    if (["question", "approval"].includes(msg.kind)) openReviewCenter("audits");
  }

  // --- Review & Diff Center Modal ---
  function setReviewTab(tab, recorded = null) {
    state.reviewTab = tab;
    document.querySelectorAll("#reviewCenterModal .review-tab").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.rtab === tab);
    });
    $("reviewPaneAudits").classList.toggle("hidden", tab !== "audits");
    $("reviewPaneDiff").classList.toggle("hidden", tab !== "diff");
    $("reviewPaneCodexReview").classList.toggle("hidden", tab !== "codex_review");

    if (tab === "audits") {
      renderReviewAuditsPane();
    } else if (tab === "diff") {
      loadReviewDiff(recorded);
    }
  }

  function openReviewCenter(defaultTab = "audits", recorded = null) {
    if (!state.activeConv) {
      toast("请先选择一个会话", "error");
      return;
    }
    const isCodex = state.activeConv.provider === "codex";
    const desktop = findSummaryConv("codex", state.activeConv.id)?.desktop;
    const canStart = isCodex && !desktop?.turnId && !desktop?.writerLocked && !desktop?.unavailable;
    $("reviewTabStartBtn").classList.toggle("hidden", !canStart);
    const tabsBar = document.querySelector("#reviewCenterModal .review-tabs-bar");
    if (tabsBar) {
      tabsBar.style.gridTemplateColumns = canStart ? "repeat(3, 1fr)" : "repeat(2, 1fr)";
    }
    $("reviewModalSub").textContent = `${isCodex ? "OpenAI Codex" : "Google Antigravity"} · ${$("activeTitle").textContent}`;
    $("reviewCenterModal").classList.remove("hidden");
    const targetTab = !canStart && defaultTab === "codex_review" ? "audits" : defaultTab;
    setReviewTab(targetTab, recorded);
  }

  function renderReviewAuditsPane() {
    const pane = $("reviewPaneAudits");
    if (!pane || !state.activeConv) return;
    const { provider, id } = state.activeConv;
    const pendingList = getPendingApprovalsForConv(provider, id);
    const rc = state.activeDetail?.reviewCenter || {};
    const guardianList = [...(rc.guardianReviews || [])].reverse();
    const codeReviews = [...(rc.codeReviews || [])].reverse();
    const artifacts = [...(rc.artifacts || [])].reverse();

    const sections = [];

    if (pendingList.length > 0) {
      sections.push(`
        <div>
          <div class="review-section-title" style="margin-bottom:8px;">
            <span>🔔 当前待您审批 / 确认 (${pendingList.length})</span>
          </div>
          <div style="display:flex;flex-direction:column;gap:8px;">
            ${pendingList.map((ap) => buildApprovalCardHtml(ap, { showJumpBtn: false })).join("")}
          </div>
        </div>
      `);
    }

    if (artifacts.length > 0) {
      sections.push(`
        <div>
          <div class="review-section-title" style="margin-bottom:8px;">
            <span>📄 Antigravity 方案与文档产物 (${artifacts.length})</span>
          </div>
          <div style="display:flex;flex-direction:column;gap:10px;">
            ${artifacts
              .map((art) => {
                const safeFile = escapeHtml(art.fileName || "产物文档");
                return `
                  <div class="artifact-review-card${art.requestFeedback ? " needs-feedback" : ""}">
                    <div class="approval-card-top">
                      <div>
                        <strong>${art.requestFeedback ? "📝 待审方案: " : "📄 产物: "}${safeFile}</strong>
                        ${art.summary ? `<div class="field-hint" style="margin-top:3px;">${escapeHtml(art.summary)}</div>` : ""}
                      </div>
                      <span class="conv-time">${escapeHtml(fmtRelativeTime(art.updatedAtMs))}</span>
                    </div>
                    ${
                      art.content
                        ? `<details class="fold-card"${art.requestFeedback ? " open" : ""}>
                             <summary><span>阅读全文 (${safeFile})</span><span>展开 ▾</span></summary>
                             <div class="fold-body" style="white-space:normal;font-family:inherit;color:var(--text-main);">
                               <div class="msg-content">${renderLightMarkdown(art.content)}</div>
                             </div>
                           </details>`
                        : ""
                    }
                    <div class="approval-actions">
                      <button type="button" class="btn btn-primary btn-sm" onclick="window.__quickReplyConv('我已审阅并批准《${safeFile}》，请按方案继续执行。')">✅ 批准继续执行</button>
                      <button type="button" class="btn btn-secondary btn-sm" onclick="window.__prefillFeedback('${safeFile}')">💬 提出修改意见</button>
                    </div>
                  </div>
                `;
              })
              .join("")}
          </div>
        </div>
      `);
    }

    if (codeReviews.length > 0) {
      sections.push(`
        <div>
          <div class="review-section-title" style="margin-bottom:8px;">
            <span>🔍 代码审查报告 (/review) (${codeReviews.length})</span>
          </div>
          <div style="display:flex;flex-direction:column;gap:10px;">
            ${codeReviews
              .map(
                (cr) => `
                  <div class="code-review-card">
                    <div class="msg-header">
                      <span style="color:#c7d2fe;font-weight:700;">${escapeHtml(cr.title || "代码审查结论")}</span>
                      <span>${escapeHtml(fmtRelativeTime(cr.ts))}</span>
                    </div>
                    <div class="msg-content">${renderLightMarkdown(cr.text || "")}</div>
                  </div>
                `
              )
              .join("")}
          </div>
        </div>
      `);
    }

    if (guardianList.length > 0) {
      const deniedCnt = guardianList.filter((g) => g.status === "denied").length;
      sections.push(`
        <div>
          <div class="review-section-title" style="margin-bottom:8px;">
            <span>🛡️ Codex Guardian 安全自动审核明细 (共 ${guardianList.length} 条)</span>
            <span style="font-size:12px;color:${deniedCnt ? "#fca5a5" : "#6ee7b7"};">
              ${deniedCnt ? `🚫 拦截 ${deniedCnt} 次` : "✅ 全部安全放行"}
            </span>
          </div>
          <div style="display:flex;flex-direction:column;gap:8px;">
            ${guardianList.map(renderGuardianItemHtml).join("")}
          </div>
        </div>
      `);
    }

    if (!sections.length) {
      const hint =
        provider === "codex"
          ? "当前会话暂无人工待审批或 Guardian 安全审核记录。您可以在聊天输入框切换「🛡️ AI安全审核 / ✋ 网页人工审批」模式，或切换到上方「📝 工作区改动 Diff」与「🔍 发起代码审查」标签页。"
          : "当前会话暂无待确认问题或方案产物。您可以切换到上方「📝 工作区改动 Diff」查看本地代码变更。";
      pane.innerHTML = `<div style="padding:36px 20px;text-align:center;color:var(--text-muted);line-height:1.7;">${escapeHtml(hint)}</div>`;
      return;
    }

    pane.innerHTML = sections.join("");
  }

  async function loadReviewDiff(recorded = null) {
    if (!state.activeConv) return;
    const request = state.diffRequest = {};
    const key = activeKey();
    annotations.reset();
    const metaEl = $("reviewDiffMeta");
    const filesEl = $("reviewDiffFiles");
    const viewerEl = $("reviewDiffContent");
    const showRecorded = entry => {
      metaEl.textContent = "历史变更 · " + fmtRelativeTime(entry.ts) + " · 不代表当前工作区";
      filesEl.replaceChildren();
      annotations.render({ history: entry, diffText: entry.diff || entry.output || "", cwd: state.activeDetail?.cwd });
    };
    if (recorded) return showRecorded(recorded);
    metaEl.textContent = "正在读取本地工作区 Git 状态与 Diff...";
    filesEl.innerHTML = "";
    viewerEl.innerHTML = `<div style="color:var(--text-muted);white-space:normal;">加载中...</div>`;

    try {
      const res = await callRpc("get_review_diff", {
        provider: state.activeConv.provider,
        conversationId: state.activeConv.id,
      });
      if (key !== activeKey() || state.diffRequest !== request) return;
      const d = res.diff || {};
      if (!d.isGitRepo) {
        const latest = state.activeDetail?.entries?.findLast(e => e.kind === "file_diff" && (e.diff || e.output));
        if (latest) return showRecorded(latest);
        metaEl.textContent = d.cwd ? `目录 ${d.cwd} 未检测到 Git 仓库` : "该会话未关联本地 Git 仓库目录";
        viewerEl.innerHTML = `<div style="color:var(--text-muted);white-space:normal;">当前工作目录不是 Git 仓库，无法生成 git diff。</div>`;
        return;
      }
      const fileList = Array.isArray(d.files) ? d.files : [];
      metaEl.textContent = `📁 ${d.cwd} · 分支 ${d.branch || "HEAD"} · ${fileList.length} 个变更文件`;
      filesEl.innerHTML = fileList
        .map((line) => `<span class="model-chip">${escapeHtml(line)}</span>`)
        .join("");
      if (!d.diffText && fileList.length > 0) {
        viewerEl.innerHTML = `<div style="color:var(--text-secondary);white-space:pre-wrap;">检测到未跟踪新文件 (Untracked)：\n${escapeHtml(d.statusText)}</div>`;
      } else if (!d.diffText) {
        viewerEl.innerHTML = `<div style="color:#6ee7b7;white-space:normal;">✨ 当前工作区干净 (Working tree clean)，没有未提交的代码改动。</div>`;
      }
      annotations.render(d);
    } catch (e) {
      if (key !== activeKey() || state.diffRequest !== request) return;
      metaEl.textContent = "读取 Diff 失败";
      viewerEl.innerHTML = `<div style="color:#fca5a5;white-space:normal;">${escapeHtml(e.message)}</div>`;
    }
  }

  // --- Event Bindings ---
  function bindEvents() {
    $("tasksBtn").onclick = () => {
      taskFilter = "all";
      $("tasksModal").classList.remove("hidden");
      renderTasks();
    };
    $("taskFilters").onclick = e => {
      if (!e.target.dataset.filter) return;
      taskFilter = e.target.dataset.filter;
      renderTasks();
      $("taskList").scrollTop = 0;
    };
    const wake = () => {
      if (document.hidden || $("appShell").classList.contains("hidden")) return;
      if (!state.ws || state.ws.readyState >= 2) connectWebSocket();
      else if (state.ws.readyState === WebSocket.OPEN) {
        const ws = state.ws;
        clearTimeout(ws.wakeTimeout);
        ws.wakeTimeout = setTimeout(() => {
          if (state.ws !== ws) return;
          ws.close();
          connectWebSocket();
        }, 6000);
        ws.send(JSON.stringify({ type: "ping" }));
        recoverConversation();
      }
    };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    window.addEventListener("pageshow", e => { if (e.persisted) wake(); });
    // Login
    let applying = false;
    const loginMode = value => {
      applying = value;
      $("loginUsername").value = value ? "" : "admin";
      $("loginPassword").value = "";
      $("loginPassword").autocomplete = value ? "new-password" : "current-password";
      $("loginPassword").placeholder = value ? "设置密码，至少 8 个字符" : "请输入密码";
      $("loginPassword").minLength = value ? 8 : 1;
      $("loginBtn").textContent = value ? "提交注册申请" : "进入控制台";
      $("switchLogin").textContent = value ? "返回登录" : "申请新账户";
      $("loginError").classList.add("hidden");
      $("applicationHint").textContent = value ? "管理员批准后才能登录并绑定自己的电脑。" : "";
      $("applicationHint").classList.toggle("hidden",!value);
    };
    $("switchLogin").onclick = () => loginMode(!applying);
    $("loginForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const pw = $("loginPassword").value;
      const errEl = $("loginError");
      errEl.classList.add("hidden");
      $("loginBtn").disabled = true;
      $("switchLogin").disabled = true;
      try {
        const username = $("loginUsername").value.trim();
        await apiFetch(applying ? "/api/auth/apply" : "/api/auth/login", {
          method: "POST",
          body: JSON.stringify({username, password:pw}),
        });
        $("loginPassword").value = "";
        if (applying) {
          loginMode(false);
          $("loginUsername").value = username;
          $("applicationHint").textContent = "申请已提交，请等待管理员批准后登录。";
          $("applicationHint").classList.remove("hidden");
          return;
        }
        try { localStorage.setItem("ai-online.identity-change",crypto.randomUUID()); } catch {}
        location.reload();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove("hidden");
      } finally {
        $("loginBtn").disabled = false;
        $("switchLogin").disabled = false;
      }
    });

    window.addEventListener("storage", e => {
      if (e.key === "ai-online.identity-change") location.reload();
    });
    const handleLogout = async () => {
      try { await notices.unsubscribe(); } catch { toast("未能解除系统通知订阅，请检查浏览器权限", "error"); }
      showLogin();
      try {
        await apiFetch("/api/auth/logout", {method:"POST"});
        localStorage.setItem("ai-online.identity-change",crypto.randomUUID());
      } catch (e) { toast(e.message, "error"); }
      location.reload();
    };
    $("logoutBtn").addEventListener("click", handleLogout);
    $("mobileLogoutBtn").addEventListener("click", handleLogout);

    // Mobile Tab Bar & Back Gesture Navigation
    document.querySelectorAll(".m-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        setMobileTab(btn.dataset.mtab, true);
      });
    });

    $("mobileBackBtn").addEventListener("click", () => {
      setMobileTab("list");
    });

    window.addEventListener("popstate", (ev) => {
      if (ev.state && ev.state.mobileTab) {
        setMobileTab(ev.state.mobileTab, false);
      } else if (isMobileViewport() && state.mobileTab !== "list") {
        setMobileTab("list", false);
      }
    });

    window.addEventListener("resize", () => {
      renderTopStatus();
    });

    $("toggleUsageBtn").addEventListener("click", () => {
      $("usageSection").classList.toggle("hidden");
    });

    $("syncNowBtn").addEventListener("click", async () => {
      try {
        $("syncNowBtn").disabled = true;
        await callRpc("refresh_all", {});
        if (state.activeConv) {
          await loadConversationDetail(state.activeConv.provider, state.activeConv.id, true);
        }
        toast("已同步本地最新状态", "success");
      } catch (e) {
        toast(e.message, "error");
      } finally {
        $("syncNowBtn").disabled = false;
      }
    });

    // Sidebar filters
    document.querySelectorAll(".filter-tabs .filter-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".filter-tabs .filter-tab").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        state.filterProvider = btn.dataset.filter;
        renderConversationList();
      });
    });

    $("searchInput").addEventListener("input", (e) => {
      state.searchQuery = e.target.value;
      renderConversationList();
    });

    $("showArchivedToggle").addEventListener("change", (e) => {
      state.showArchived = e.target.checked;
      renderConversationList();
    });

    // Desktop Conversation Buttons
    $("openReviewCenterBtn").addEventListener("click", () => openReviewCenter("audits"));
    $("reloadConvBtn").addEventListener("click", () => {
      if (state.activeConv) loadConversationDetail(state.activeConv.provider, state.activeConv.id, false);
    });
    $("renameConvBtn").addEventListener("click", doRenameConv);
    $("pinConvBtn").addEventListener("click", doPinConv);
    $("starConvBtn").addEventListener("click", doStarConv);
    $("archiveConvBtn").addEventListener("click", doArchiveConv);
    $("deleteConvBtn").addEventListener("click", doDeleteConv);
    $("interruptBtn").addEventListener("click", doInterruptConv);

    // Mobile Conversation Header & Action Sheet Buttons
    $("mobileReviewBtn").addEventListener("click", () => openReviewCenter("audits"));
    $("mobileInterruptBtn").addEventListener("click", doInterruptConv);
    $("mobileMoreActionsBtn").addEventListener("click", () => {
      $("mobileActionsModal").classList.remove("hidden");
    });

    const closeActionSheetThen = (fn) => () => {
      $("mobileActionsModal").classList.add("hidden");
      fn();
    };
    $("mActReload").addEventListener(
      "click",
      closeActionSheetThen(() => {
        if (state.activeConv) loadConversationDetail(state.activeConv.provider, state.activeConv.id, false);
      })
    );
    $("mActRename").addEventListener("click", closeActionSheetThen(doRenameConv));
    $("mActPin").addEventListener("click", closeActionSheetThen(doPinConv));
    $("mActStar").addEventListener("click", closeActionSheetThen(doStarConv));
    $("mActArchive").addEventListener("click", closeActionSheetThen(doArchiveConv));
    $("mActDelete").addEventListener("click", closeActionSheetThen(doDeleteConv));

    // Image attachment helpers (file picker, paste, drag-drop)
    function renderAttachmentStrip(target) {
      const arr = target === "composer" ? state.composerImages : state.newConvImages;
      const strip = $(target === "composer" ? "composerAttachments" : "newConvAttachments");
      if (!arr.length) {
        strip.classList.add("hidden");
        strip.innerHTML = "";
        return;
      }
      strip.classList.remove("hidden");
      strip.innerHTML = arr
        .map(
          (img, idx) => `
          <div class="attachment-thumb" title="${escapeHtml(img.name)}">
            <img src="${escapeHtml(img.dataUrl)}" alt="${escapeHtml(img.name)}" onclick="window.__openLightbox(this.src, this.alt)" />
            <button type="button" class="attachment-remove" data-target="${target}" data-idx="${idx}">✕</button>
          </div>
        `
        )
        .join("");
      strip.querySelectorAll(".attachment-remove").forEach((btn) => {
        btn.addEventListener("click", () => {
          const t = btn.dataset.target;
          const i = Number(btn.dataset.idx);
          if (t === "composer") {
            state.composerImages.splice(i, 1);
            drafts.save(activeKey(), true);
          }
          else state.newConvImages.splice(i, 1);
          renderAttachmentStrip(t);
        });
      });
    }

    async function readImageFiles(fileList, target) {
      const key = activeKey();
      const d = target === "composer" && key ? drafts.get(key) : null;
      if (d) {
        if (d.reading || d.loading || d.ticket) return;
        d.reading = true;
        showDelivery(d);
      }
      const arr = target === "composer" ? state.composerImages : state.newConvImages;
      for (const file of Array.from(fileList || [])) {
        if (!file.type.startsWith("image/")) continue;
        if (arr.length >= 6) {
          toast("单次最多附加 6 张图片", "error");
          break;
        }
        if (file.size > 10 * 1024 * 1024) {
          toast(`图片 ${file.name} 超过 10MB 限制`, "error");
          continue;
        }
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => resolve("");
          reader.readAsDataURL(file);
        });
        if (!dataUrl) { toast("图片读取失败", "error"); continue; }
        arr.push({
          name: file.name || `paste_${Date.now()}.png`,
          mimeType: file.type || "image/png",
          dataUrl,
        });
      }
      if (d) {
        d.reading = false;
        drafts.save(key, true);
        if (key !== activeKey()) return;
        showDelivery(d);
      }
      renderAttachmentStrip(target);
    }

    $("composerAddImgBtn").addEventListener("click", () => $("composerImageInput").click());
    $("composerImageInput").addEventListener("change", (e) => {
      readImageFiles(e.target.files, "composer");
      e.target.value = "";
    });

    $("newConvAddImgBtn").addEventListener("click", () => $("newConvImageInput").click());
    $("newConvImageInput").addEventListener("change", (e) => {
      readImageFiles(e.target.files, "newConv");
      e.target.value = "";
    });

    $("composerInput").addEventListener("paste", (e) => {
      const items = Array.from(e.clipboardData?.items || []);
      const imgFiles = items.filter((it) => it.type.startsWith("image/")).map((it) => it.getAsFile()).filter(Boolean);
      if (imgFiles.length) {
        e.preventDefault();
        readImageFiles(imgFiles, "composer");
      }
    });

    $("newConvPrompt").addEventListener("paste", (e) => {
      const items = Array.from(e.clipboardData?.items || []);
      const imgFiles = items.filter((it) => it.type.startsWith("image/")).map((it) => it.getAsFile()).filter(Boolean);
      if (imgFiles.length) {
        e.preventDefault();
        readImageFiles(imgFiles, "newConv");
      }
    });

    // Auto-grow composer textarea & hide mobile bottom tabbar when typing
    const autoResizeComposer = () => {
      const ta = $("composerInput");
      ta.style.height = "auto";
      ta.style.height = `${Math.min(130, Math.max(40, ta.scrollHeight))}px`;
    };
    $("composerInput").addEventListener("input", () => {
      autoResizeComposer();
      const key = activeKey();
      if (!key) return;
      const d = drafts.get(key);
      if (d.ticket || d.loading) return;
      d.text = $("composerInput").value;
      d.failure = null;
      drafts.save(key);
      showDelivery(d);
    });
    $("composerInput").addEventListener("focus", () => {
      document.body.classList.add("keyboard-open");
      setTimeout(() => {
        const box = $("messagesContainer");
        box.scrollTop = box.scrollHeight;
      }, 250);
    });
    $("composerInput").addEventListener("blur", () => {
      setTimeout(() => document.body.classList.remove("keyboard-open"), 120);
    });

    $("composerForm").addEventListener("dragover", (e) => {
      e.preventDefault();
      $("composerForm").classList.add("drag-over");
    });
    $("composerForm").addEventListener("dragleave", () => {
      $("composerForm").classList.remove("drag-over");
    });
    $("composerForm").addEventListener("drop", (e) => {
      e.preventDefault();
      $("composerForm").classList.remove("drag-over");
      if (e.dataTransfer?.files?.length) {
        readImageFiles(e.dataTransfer.files, "composer");
      }
    });

    // Lightbox events
    $("lightboxCloseBtn").addEventListener("click", () => $("lightboxOverlay").classList.add("hidden"));
    $("lightboxOverlay").addEventListener("click", (e) => {
      if (e.target === $("lightboxOverlay")) $("lightboxOverlay").classList.add("hidden");
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") $("lightboxOverlay").classList.add("hidden");
    });

    // Instant Codex permission mode selector below composer
    $("composerApprovalSelect").addEventListener("change", async (e) => {
      if (!state.activeConv || state.activeConv.provider !== "codex") return;
      const mode = e.target.value;
      const labelText = e.target.options[e.target.selectedIndex]?.textContent || mode;
      try {
        const res = await callRpc("set_approval_mode", {
          provider: "codex",
          conversationId: state.activeConv.id,
          approvalPolicy: mode,
        });
        if (state.activeDetail) state.activeDetail.permissionMode = mode;
        if (res.switchedConversationId && res.switchedConversationId !== state.activeConv.id) {
          toast(`已在续接会话切换权限为：${labelText}`, "success");
          await selectConversation("codex", res.switchedConversationId);
        } else {
          toast(`当前会话权限已切换为：${labelText}`, "success");
        }
      } catch (err) {
        toast(`切换权限失败: ${err.message}`, "error");
      }
    });

    // Composer send
    $("composerInput").addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        $("composerForm").requestSubmit();
      }
    });

    function showDelivery(d) {
      const pending = !!(d.sending || d.loading || d.ticket);
      $("composerInput").readOnly = pending;
      for (const btn of ["composerSendBtn", "queueBtn", "composerAddImgBtn"]) $(btn).disabled = pending || !!d.reading;
      $("composerAttachments").querySelectorAll("button").forEach(b => b.disabled = pending);
      const status = $("deliveryStatus");
      status.replaceChildren();
      status.classList.toggle("hidden", !(pending || d.failure));
      status.classList.toggle("warning", !!d.failure || !!d.ticket && !d.sending);
      if (d.loading) status.textContent = "正在恢复草稿…";
      else if (d.sending) status.textContent = "正在等待本机确认…";
      else if (d.failure || d.ticket) {
        status.textContent = d.ticket ? "发送结果未确认，请先核对记录" : "发送失败，草稿已保留";
        const add = (text, fn) => {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "btn btn-ghost btn-sm";
          b.textContent = text;
          b.onclick = fn;
          status.appendChild(b);
        };
        if (d.ticket) {
          add("核对回执", () => checkReceipt(state.activeConv, true));
          if (d.missing) add("原编号重试", () => sendDraft(d.ticket.action));
          add("解锁草稿", () => {
            if (!confirm("请确认已核对过会话。解锁后再发送将使用新编号，可能重复执行。")) return;
            d.ticket = null;
            d.failure = null;
            drafts.save(activeKey());
            showDelivery(d);
          });
        } else add("重试", () => sendDraft(d.retryAction));
      }
    }

    restoreComposer = async () => {
      const key = activeKey();
      const d = drafts.get(key);
      $("composerInput").value = d.text;
      state.composerImages = d.images;
      renderAttachmentStrip("composer");
      autoResizeComposer();
      showDelivery(d);
      if (d.loading) {
        await d.loading;
        if (key !== activeKey() || drafts.get(key) !== d) return;
        state.composerImages = d.images;
        renderAttachmentStrip("composer");
        showDelivery(d);
      }
      if (d.ticket && !d.sending) checkReceipt(state.activeConv);
    };

    function delivered(conv, d, res) {
      const key = convKey(conv);
      if (drafts.get(key) !== d) return;
      const queued = d.ticket.action === "enqueue_message";
      drafts.clear(key);
      if (activeKey() !== key) return;
      restoreComposer();
      toast(res.notice || (queued ? "已加入队列" : res.steered ? "已确认引导" : "本机已确认接收"), "success");
      if (res.switchedConversationId) selectConversation(conv.provider, res.switchedConversationId);
      else if (!queued) {
        loadConversationDetail(conv.provider, conv.id, true);
        if (conv.provider === "antigravity") setTimeout(() => loadConversationDetail(conv.provider, conv.id, true), 1500);
      }
    }

    checkReceipt = async (conv, manual = false) => {
      const d = drafts.get(convKey(conv));
      if (!d.ticket || d.loading || d.sending || d.checking) return;
      const ticket = d.ticket;
      d.checking = true;
      try {
        const res = await callRpc("message_status", { clientMessageId: ticket.clientMessageId }, 10);
        if (ticket !== d.ticket) return;
        if (res.state === "confirmed") delivered(conv, d, res.result);
        else {
          d.missing = res.state === "missing" && state.snapshot.deliveryVersion && ticket.dedup;
          if (activeKey() === convKey(conv)) showDelivery(d);
          if (manual) toast(d.missing ? "本机没有收到此编号，可用原编号重试" : "仍未确认，请查看会话记录");
        }
      } catch (err) { if (manual) toast(err.message, "error"); }
      finally { d.checking = false; }
    };

    async function sendDraft(action) {
      const conv = state.activeConv;
      if (!conv) return;
      const key = convKey(conv);
      const d = drafts.get(key);
      if (d.sending || d.reading || d.loading || d.checking || (d.ticket && (!d.missing || d.ticket.action !== action))) return;
      const text = $("composerInput").value;
      if (!text.trim() && !d.images.length) return;
      const summary = findSummaryConv(conv.provider, conv.id);
      const native = desktopDelivery(summary);
      if (summary?.desktop?.unavailable || (native && state.activeDetail?.desktopQueue?.unavailable)) {
        return toast("暂时无法确认桌面状态，请刷新后再试", "error");
      }
      if (!d.ticket && action === "send_message" && native) action = "enqueue_desktop";
      if (action === "enqueue_desktop" && !native) return toast("桌面状态已变化，请核对会话后重新发送", "error");
      const queued = action === "enqueue_message";
      d.text = text;
      d.ticket ||= {
        action, clientMessageId: messageId(), dedup: !!state.snapshot.deliveryVersion,
        ...(native || {
          mode: queued ? undefined : summary?.status === "running" ? "steer" : "start",
          expectedTurnId: summary?.activeTurnId,
          model: $("composerModelSelect").value || undefined,
          approvalPolicy: conv.provider === "codex" ? $("composerApprovalSelect").value : undefined,
        }),
      };
      d.sending = true;
      d.missing = false;
      d.failure = null;
      drafts.save(key);
      showDelivery(d);
      try {
        const res = await callRpc(action, {
          provider: conv.provider, conversationId: conv.id, ...d.ticket, prompt: text.trim(),
          images: d.images.map(a => ({ name: a.name, mimeType: a.mimeType, dataBase64: a.dataUrl })),
        }, 60);
        if (res.ok !== true) throw Object.assign(new Error("未收到回执"), { uncertain: true });
        delivered(conv, d, res);
      } catch (err) {
        d.sending = false;
        if (err.uncertain === false) {
          d.ticket = null;
          d.failure = err.message;
          d.retryAction = action;
        }
        drafts.save(key);
        if (key === activeKey()) {
          showDelivery(d);
          toast(err.message, "error");
          if (d.ticket) checkReceipt(conv);
        }
      }
    }

    $("composerForm").addEventListener("submit", e => {
      e.preventDefault();
      sendDraft("send_message");
    });
    $("queueBtn").onclick = () => sendDraft("enqueue_message");
    $("remoteBtn").onclick = showRemotePanel;
    $("copyRemoteTitle").onclick = () => copyForRemote(false);
    $("copyRemoteDraft").onclick = () => copyForRemote(true);
    $("openRemoteSettings").onclick = openRemoteSettings;
    $("remoteModal").addEventListener("keydown", e => {
      if (e.key === "Escape") {
        $("remoteModal").classList.add("hidden");
        $("remoteBtn").focus();
      }
    });

    // New Conversation Modal
    let newModalProvider = "codex";
    function openNewModal(prov = "codex") {
      newModalProvider = prov;
      document.querySelectorAll("#newProviderSegmented .seg-btn").forEach((b) => {
        b.classList.toggle("active", b.dataset.val === prov);
      });
      $("newCodexFields").classList.toggle("hidden", prov !== "codex");
      $("newAgyFields").classList.toggle("hidden", prov !== "antigravity");
      $("newCodexCwd").value = state.settings.defaultCodexCwd || "";
      $("newConvModal").classList.remove("hidden");
    }

    $("newConvBtn").addEventListener("click", () => openNewModal(state.activeConv?.provider || "codex"));
    document.querySelectorAll("[data-new-provider]").forEach((btn) => {
      btn.addEventListener("click", () => openNewModal(btn.dataset.newProvider));
    });

    document.querySelectorAll("#newProviderSegmented .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => openNewModal(btn.dataset.val));
    });

    $("newConvForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = $("createConvSubmitBtn");
      btn.disabled = true;
      try {
        const attached = [...state.newConvImages];
        const payload = {
          provider: newModalProvider,
          title: $("newConvTitle").value.trim() || undefined,
          prompt: $("newConvPrompt").value.trim() || undefined,
          images: attached.length
            ? attached.map((a) => ({
                name: a.name,
                mimeType: a.mimeType,
                dataBase64: a.dataUrl,
              }))
            : undefined,
        };
        if (newModalProvider === "codex") {
          payload.cwd = $("newCodexCwd").value.trim() || undefined;
          payload.sandbox = $("newCodexSandbox").value;
          payload.approvalPolicy = $("newCodexApproval").value;
          payload.model = $("newCodexModel").value.trim() || undefined;
        } else {
          payload.model = $("newAgyModel").value;
          payload.useDefaultProject = $("newAgyScope").value === "default";
        }
        const res = await callRpc("create_conversation", payload, 60);
        $("newConvModal").classList.add("hidden");
        $("newConvTitle").value = "";
        $("newConvPrompt").value = "";
        state.newConvImages = [];
        renderAttachmentStrip("newConv");
        toast("新对话已创建！", "success");
        if (res.conversationId) {
          await selectConversation(newModalProvider, res.conversationId);
        }
      } catch (err) {
        toast(err.message, "error");
      } finally {
        btn.disabled = false;
      }
    });

    // Settings Modal
    $("settingsBtn").addEventListener("click", () => {
      notices.prepare();
      $("setAgy5h").value = state.settings.agy5hBudgetTokens || 25000000;
      $("setAgy7d").value = state.settings.agy7dBudgetTokens || 150000000;
      $("setCodexCwd").value = state.settings.defaultCodexCwd || "";
      $("setNewPassword").value = "";
      $("setCurrentPassword").value = "";
      $("currentPasswordField").classList.add("hidden");
      $("settingsModal").classList.remove("hidden");
    });

    $("setNewPassword").oninput = () => $("currentPasswordField").classList.toggle("hidden", !$("setNewPassword").value);
    $("settingsForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const payload = {
          agy5hBudgetTokens: Number($("setAgy5h").value) || 25000000,
          agy7dBudgetTokens: Number($("setAgy7d").value) || 150000000,
          defaultCodexCwd: $("setCodexCwd").value.trim(),
        };
        const newPw = $("setNewPassword").value;
        if (newPw) {
          payload.newPassword = newPw;
          payload.currentPassword = $("setCurrentPassword").value;
        }
        const res = await apiFetch("/api/settings", {
          method: "PUT",
          body: JSON.stringify(payload),
        });
        state.settings = res.settings;
        $("settingsModal").classList.add("hidden");
        renderUsage();
        toast("设置已保存", "success");
      } catch (err) {
        toast(err.message, "error");
      }
    });

    // Review Center Modal Events
    document.querySelectorAll("#reviewCenterModal .review-tab").forEach((btn) => {
      btn.addEventListener("click", () => setReviewTab(btn.dataset.rtab));
    });

    $("refreshDiffBtn").addEventListener("click", () => loadReviewDiff());

    $("codexReviewTarget").addEventListener("change", (e) => {
      const v = e.target.value;
      $("codexReviewBranchGroup").classList.toggle("hidden", v !== "baseBranch");
      $("codexReviewCustomGroup").classList.toggle("hidden", v !== "custom");
    });

    $("startCodexReviewForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!state.activeConv || state.activeConv.provider !== "codex") return;
      const targetType = $("codexReviewTarget").value;
      const baseBranch = $("codexReviewBranch").value.trim();
      const instructions = $("codexReviewInstructions").value.trim();
      if (targetType === "baseBranch" && !baseBranch) {
        toast("请输入要对比的基准分支名称", "error");
        return;
      }
      if (targetType === "custom" && !instructions) {
        toast("请输入自定义审查指令", "error");
        return;
      }

      const btn = $("startCodexReviewSubmit");
      btn.disabled = true;
      try {
        const res = await callRpc(
          "start_code_review",
          {
            provider: "codex",
            conversationId: state.activeConv.id,
            targetType,
            baseBranch,
            instructions,
          },
          60
        );
        $("reviewCenterModal").classList.add("hidden");
        toast(res.notice || "已启动 Codex 代码审查 (/review)！", "success");
        if (res.switchedConversationId && res.switchedConversationId !== state.activeConv.id) {
          await selectConversation("codex", res.switchedConversationId);
        } else {
          await loadConversationDetail("codex", state.activeConv.id, true);
        }
      } catch (err) {
        toast(err.message, "error");
      } finally {
        btn.disabled = false;
      }
    });

    document.querySelectorAll("[data-close-modal]").forEach((btn) => {
      btn.addEventListener("click", () => {
        $(btn.dataset.closeModal).classList.add("hidden");
      });
    });

    // Close backdrop modals when tapping outside card
    ["newConvModal", "settingsModal", "accountsModal", "pairModal", "mobileActionsModal", "reviewCenterModal", "tasksModal", "editQueueModal", "annotationModal", "remoteModal"].forEach((id) => {
      $(id).addEventListener("click", (e) => {
        if (e.target === $(id)) $(id).classList.add("hidden");
      });
    });
  }

  init();
})();
