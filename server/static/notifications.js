class ActivityNotices {
  constructor({ apiFetch, toast, open, scope = "", accountId }) {
    this.storageKey = "ai-online.notices" + scope;
    this.accountId = accountId;
    this.api = (method, body) => apiFetch("/api/notifications", { method, body: JSON.stringify(body) });
    this.toast = toast;
    this.open = open;
    const el = id => document.getElementById(id);
    this.tasks = el("noticeTasks");
    this.approvals = el("noticeApprovals");
    this.enable = el("enablePush");
    this.test = el("testPush");
    this.hint = el("pushHint");
    this.supported = window.isSecureContext && "serviceWorker" in navigator &&
      "Notification" in window && "PushManager" in window;
    this.seen = new Set();
    this.prefs = { tasks: true, approvals: true, push: false };
    try { Object.assign(this.prefs, JSON.parse(localStorage.getItem(this.storageKey))); } catch {}
    this.tasks.checked = this.prefs.tasks;
    this.approvals.checked = this.prefs.approvals;
    this.tasks.onchange = this.approvals.onchange = () => this.update(async () => {
      const next = { tasks: this.tasks.checked, approvals: this.approvals.checked };
      if (this.subscription) await this.register(this.subscription, next);
      Object.assign(this.prefs, next);
      this.persist();
    });
    this.enable.onclick = () => this.update(async () => {
      if (this.subscription) return this.unsubscribe();
      if (await Notification.requestPermission() !== "granted") throw Error("未获通知权限，仍使用网页内提醒");
      const key = this.publicKey.replace(/-/g, "+").replace(/_/g, "/");
      const applicationServerKey = Uint8Array.from(atob(key), c => c.charCodeAt(0));
      const sub = await this.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
      try { await this.register(sub, this.prefs); }
      catch (err) { await sub.unsubscribe().catch(() => {}); throw err; }
      this.subscription = sub;
      this.prefs.push = true;
      this.persist();
      this.toast("已开启此设备的系统通知", "success");
    });
    this.test.onclick = () => this.update(async () => {
      if (!this.subscription) {
        this.show({ kind: "test", eventId: crypto.randomUUID() });
        return;
      }
      await this.api("POST", { endpoint: this.subscription.endpoint });
      this.toast("推送服务已接收，请检查设备通知");
    });
    const params = new URLSearchParams(location.hash.slice(1));
    if (params.has("task")) {
      this.pending = { provider: params.get("provider"), conversationId: params.get("task"), kind: params.get("kind"), accountId:params.get("account") };
      history.replaceState(history.state, "", location.pathname + location.search);
    }
    navigator.serviceWorker?.addEventListener("message", e => {
      if (e.data?.type === "open_notice") {
        this.pending = e.data.task;
        this.navigate();
      }
    });
    this.render();
  }

  persist() {
    try { localStorage.setItem(this.storageKey, JSON.stringify(this.prefs)); } catch {}
  }

  navigate() {
    if (!this.ready || !this.pending) return;
    const task = this.pending;
    this.pending = null;
    if (this.accountId && (task.accountId || "admin") !== this.accountId) return;
    this.open(task);
  }

  connected() {
    this.ready = true;
    this.navigate();
    if (this.prefs.push && !this.subscription) this.prepare();
  }

  async prepare() {
    if (!this.supported || this.busy) return;
    await this.update(async () => {
      const result = await this.api("GET");
      this.publicKey = result.publicKey;
      await navigator.serviceWorker.register("/sw.js", { scope: "/" });
      this.registration = await navigator.serviceWorker.ready;
      const sub = await this.registration.pushManager.getSubscription();
      if (sub && this.prefs.push && Notification.permission === "granted") {
        await this.register(sub, this.prefs);
        this.subscription = sub;
      } else {
        if (sub) await sub.unsubscribe();
        this.subscription = null;
        this.prefs.push = false;
        this.persist();
      }
    });
  }

  register(subscription, prefs) {
    return this.api("PUT", { subscription, tasks: prefs.tasks, approvals: prefs.approvals });
  }

  async unsubscribe() {
    const registration = this.registration || (this.supported && await navigator.serviceWorker.getRegistration("/"));
    const sub = this.subscription || await registration?.pushManager?.getSubscription();
    if (sub) {
      try { await this.api("DELETE", { endpoint: sub.endpoint }); }
      finally {
        this.prefs.push = false;
        this.persist();
        this.subscription = null;
        await sub.unsubscribe();
      }
    }
    this.prefs.push = false;
    this.persist();
  }

  async update(fn) {
    if (this.busy) return;
    this.busy = true;
    this.render();
    let error;
    try { await fn(); }
    catch (err) { error = err.message; this.toast(error, "error"); }
    finally {
      this.busy = false;
      this.tasks.checked = this.prefs.tasks;
      this.approvals.checked = this.prefs.approvals;
      this.render();
      if (error) this.hint.textContent = error;
    }
  }

  render() {
    this.enable.textContent = this.subscription ? "关闭系统通知" : "开启系统通知";
    this.enable.disabled = !!this.busy || !this.registration || !this.publicKey;
    this.test.disabled = this.tasks.disabled = this.approvals.disabled = !!this.busy;
    this.hint.textContent = this.subscription
      ? "系统通知已开启。只显示引擎与任务状态，退出登录会关闭此设备的推送。"
      : "默认在网页内提醒。系统通知可在后台接收。iPhone 请先将控制台添加到主屏幕，再从图标打开。";
    if (!this.supported) this.hint.textContent = "当前环境仅支持网页内提醒。iPhone 请从主屏幕打开控制台再试。";
  }

  show(msg, title = "") {
    const review = ["approval", "question"].includes(msg.kind);
    if (this.seen.has(msg.eventId) || (msg.kind !== "test" && (!this.ready ||
        !(review ? this.prefs.approvals : this.prefs.tasks) || (this.subscription && document.hidden)))) return;
    this.seen.add(msg.eventId);
    if (this.seen.size > 256) this.seen.delete(this.seen.values().next().value);
    const label = { completed: "任务已完成", failed: "任务执行失败", interrupted: "任务已中断",
      unknown: "结果待核对", paused: "队列暂停", approval: "等待审批", question: "等待回答", test: "网页提醒测试成功" };
    const el = document.createElement("button");
    el.type = "button";
    el.className = "toast task-notice " + (review || msg.kind === "failed" ? "error" : "success");
    el.textContent = [label[msg.kind], title || msg.provider, "查看 ›"].filter(Boolean).join(" · ");
    el.onclick = () => { el.remove(); this.open(msg); };
    const area = document.getElementById("toastContainer");
    if (area.querySelectorAll(".task-notice").length >= 3) area.querySelector(".task-notice").remove();
    area.append(el);
    setTimeout(() => el.remove(), 8000);
  }
}
