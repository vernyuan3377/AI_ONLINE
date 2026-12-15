import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const keyOf = p => p.provider + ":" + p.conversationId;
const unknown = "发送结果未确认，请先核对会话记录，避免重复执行";
function uncertain(error) {
  return Boolean(error.uncertain || error.killed || error.signal ||
    /超时|timed? ?out|app-server exited|aborted|fetch failed|ECONNRESET/i.test(error.message));
}

// All browser tabs share this single writer. A receipt is committed BEFORE a side effect.
// On crash we never assume a pending operation did not reach the provider.
export class Delivery {
  constructor(file, { snapshot, send, changed, saveImages }) {
    Object.assign(this, { snapshot, send, changed, saveImages });
    this.db = new DatabaseSync(file);
    this.db.exec("CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, hash TEXT, result TEXT, ts INTEGER);" +
      "CREATE TABLE IF NOT EXISTS queues (key TEXT PRIMARY KEY, body TEXT)");
    this.db.prepare("DELETE FROM receipts WHERE result IS NOT NULL AND ts < ?").run(Date.now() - 30 * 86400000);
    this.queues = new Map();
    this.busy = new Set();
    for (const row of this.db.prepare("SELECT * FROM queues").all()) {
      const q = JSON.parse(row.body);
      if (q.sending) q.items[0].uncertain = true;
      q.sending = false;
      q.reason = q.items[0].uncertain ? unknown : "守护端已重启，请核对后继续";
      this.save(q);
    }
  }

  receipt(id) {
    const row = this.db.prepare("SELECT result FROM receipts WHERE id=?").get(id);
    if (!row) return { ok: true, state: "missing" };
    return row.result ? { ok: true, state: "confirmed", result: JSON.parse(row.result) }
      : { ok: true, state: "uncertain" };
  }

  async once(action, params, work) {
    const id = params.clientMessageId;
    if (!id) return work(); // legacy client
    if (!/^[a-zA-Z0-9_-]{12,96}$/.test(id)) throw new Error("无效的消息编号");
    const hash = createHash("sha256").update(JSON.stringify([action, params])).digest("hex");
    const prev = this.db.prepare("SELECT * FROM receipts WHERE id=?").get(id);
    if (prev) {
      if (prev.hash !== hash) throw new Error("该消息编号已用于不同内容");
      return prev.result ? JSON.parse(prev.result) : { ok: false, uncertain: true, error: unknown };
    }
    this.db.prepare("INSERT INTO receipts VALUES (?,?,NULL,?)").run(id, hash, Date.now());
    let result;
    try {
      result = await work();
    } catch (error) {
      if (uncertain(error)) return { ok: false, uncertain: true, error: unknown };
      this.db.prepare("DELETE FROM receipts WHERE id=?").run(id);
      throw error;
    }
    if (result.ok) this.db.prepare("UPDATE receipts SET result=? WHERE id=?").run(JSON.stringify(result), id);
    else if (!result.uncertain) this.db.prepare("DELETE FROM receipts WHERE id=?").run(id);
    return result;
  }

  save(q) {
    const key = keyOf(q);
    q.version = randomUUID();
    if (q.items.length) {
      this.db.prepare("INSERT OR REPLACE INTO queues VALUES (?,?)").run(key, JSON.stringify(q));
      this.queues.set(key, q);
    } else {
      this.db.prepare("DELETE FROM queues WHERE key=?").run(key);
      this.queues.delete(key);
    }
    this.changed();
  }

  list() {
    return [...this.queues.values()].map(({ provider, conversationId, reason, sending, version, items }) => ({
      provider, conversationId, reason, sending, version,
      items: items.map(({ id, prompt, imagePaths, model, uncertain }) =>
        ({ id, prompt, imageCount: imagePaths.length, model, uncertain })),
    }));
  }

  current(q) {
    const snap = this.snapshot();
    const engine = snap[q.provider];
    const conv = engine?.conversations.find(c => c.id === q.conversationId);
    const blocked = snap.pendingApprovals.some(ap => ap.provider === q.provider && ap.threadId === q.conversationId);
    return { conv, blocked, available: engine?.online && conv && !conv.archived };
  }

  enqueue(p) {
    const { provider, conversationId, prompt = "", model, expectedTurnId } = p;
    const q = this.queues.get(keyOf(p)) || { provider, conversationId, items: [] };
    const { conv, available } = this.current(q);
    if (!available || q.sending) throw new Error("会话不可用或队列正在发送");
    if (!q.items.length) {
      if (!conv.activeTurnId || (expectedTurnId && conv.activeTurnId !== expectedTurnId)) {
        throw new Error("当前回合已结束或无法跟踪，请刷新会话");
      }
      q.wait = conv.activeTurnId;
    }
    const count = [...this.queues.values()].reduce((n, row) => n + row.items.length, 0);
    if (q.items.length >= 20 || count >= 64) throw new Error("队列已满");
    if (typeof prompt !== "string" || prompt.length > 32000) throw new Error("队列消息最多 32000 字符");
    const imagePaths = this.saveImages(p.images);
    if (!prompt.trim() && !imagePaths.length) throw new Error("请输入消息或添加图片");
    q.items.push({ id: randomUUID(), prompt, model, imagePaths });
    this.save(q);
    return { ok: true };
  }

  edit(p) {
    const q = this.queues.get(keyOf(p));
    if (!q || q.version !== p.version || q.sending) throw new Error("队列已变化，请刷新后重试");
    if (p.op === "resume") {
      const { conv, available, blocked } = this.current(q);
      if (!available || blocked || conv.status !== "idle" || conv.activeTurnId) throw new Error("请等待会话空闲且审批完成");
      if (q.items[0].uncertain) throw new Error("请先核对并移除未确认的指令");
      q.reason = "";
      q.wait = null;
    } else {
      const i = q.items.findIndex(x => x.id === p.id);
      if (i < 0) throw new Error("排队消息已更新");
      if (p.op === "cancel") q.items.splice(i, 1);
      else if (p.op === "edit" && !q.items[i].uncertain && typeof p.prompt === "string" &&
        p.prompt.length <= 32000 && (p.prompt.trim() || q.items[i].imagePaths.length)) {
        q.items[i].prompt = p.prompt;
      } else if (p.op === "up" && i > 0 && !q.items[i - 1].uncertain) {
        [q.items[i - 1], q.items[i]] = [q.items[i], q.items[i - 1]];
      } else throw new Error("无法修改该排队消息");
    }
    this.save(q);
    return { ok: true };
  }

  pause(p, reason) {
    const q = this.queues.get(keyOf(p));
    if (!q || q.reason) return;
    q.reason = reason;
    this.save(q);
  }

  async immediate(p, work) {
    const key = keyOf(p);
    if (this.busy.has(key)) throw new Error("上一条指令正在投递，请稍后再试");
    this.busy.add(key);
    try { return await work(); }
    finally { this.busy.delete(key); this.changed(); }
  }

  async advance() {
    await Promise.all([...this.queues.values()].map(q => this.advanceOne(q)));
  }

  async advanceOne(q) {
    if (q.reason || q.sending || this.busy.has(keyOf(q))) return;
    const { conv, available, blocked } = this.current(q);
    if (!available) return this.pause(q, "引擎离线或会话不可用，请核对后继续");
    if (blocked) return;
    if (q.wait) {
      if (conv.activeTurnId === q.wait) return;
      if (conv.outcome?.turnId !== q.wait || conv.outcome.status !== "completed") {
        return this.pause(q, "上一轮失败、中断或结果未知，请核对后继续");
      }
    }
    if (conv.activeTurnId || conv.status !== "idle") return this.pause(q, "会话已开始其他回合");
    q.sending = true;
    this.save(q);
    try {
      const res = await this.immediate(q, () => this.send({
        provider: q.provider, conversationId: q.conversationId, ...q.items[0], mode: "queued",
      }));
      if (!res.ok) throw Object.assign(new Error(res.error), { uncertain: res.uncertain });
      q.items.shift();
      q.wait = res.turnId;
      if (!q.wait) q.reason = "已发送，无法确认新回合，请核对后继续";
    } catch (error) {
      q.items[0].uncertain = uncertain(error);
      q.reason = q.items[0].uncertain ? unknown : "发送失败，请检查连接和会话后重试";
    } finally {
      q.sending = false;
      this.save(q);
    }
  }
}
