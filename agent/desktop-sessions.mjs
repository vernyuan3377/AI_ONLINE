import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { desktopTurnLookup } from "./desktop-rollout.mjs";

// On Windows the writer holds a mandatory byte-range lock. Empty lock files can
// outlive the writer. Probe a byte read-only, never take or remove the lock.
export function hasWriter(home, id) {
  if (process.platform !== "win32" || !/^[a-f0-9-]{36}$/i.test(id)) return false;
  let fd;
  try {
    fd = fs.openSync(path.join(home, "thread-writer-locks", id + ".lock"), "r");
    fs.readSync(fd, Buffer.alloc(1), 0, 1, 0);
    return false;
  } catch (error) {
    return error.code === "EBUSY";
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// An independent app-server can report a live turn as "interrupted" in thread/read.
// Consult only the shared identity + latest turn metadata. Never acquire the writer.
export function readDesktopTurns(ids, home, originator = "Codex Desktop") {
  const codexHome = home || process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const sqliteHome = home || process.env.CODEX_SQLITE_HOME || codexHome;
  const result = new Map();
  let state, history;
  try {
    state = new DatabaseSync(path.join(sqliteHome, "state_5.sqlite"), { readOnly: true });
    const files = new Map();
    const source = state.prepare("SELECT originator, archived, rollout_path FROM threads WHERE id = ?");
    for (const id of ids) {
      const row = source.get(id);
      if (row?.originator === originator) {
        result.set(id, { archived: !!row.archived, unavailable: true });
        if (!row.archived) files.set(id, row.rollout_path);
      }
    }
    if (!result.size) return result;
    history = new DatabaseSync(path.join(sqliteHome, "thread_history_1.sqlite"), { readOnly: true });
    const last = desktopTurnLookup(history, id => hasWriter(codexHome, id));
    for (const [id, info] of result) {
      const row = last(id, files.get(id));
      delete info.unavailable;
      info.lastTurnId = row?.turn_id || null;
      if (row?.status === "inProgress" && row.completed_at == null) info.turnId = row.turn_id;
      if (!info.turnId && !info.archived) info.writerLocked = hasWriter(codexHome, id);
      if (row?.completed_at && ["completed", "failed", "interrupted"].includes(row.status)) {
        info.outcome = { turnId: row.turn_id, status: row.status, ts: row.completed_at * 1000 };
      }
    }
  } finally {
    history?.close();
    state?.close();
  }
  return result;
}

export class DesktopSessions {
  constructor({ request, read = readDesktopTurns, owned, receipt }) {
    Object.assign(this, { request, read, owned, receipt });
  }

  // Do not treat an unavailable history DB as proof that a desktop writer has stopped.
  inspect(ids) {
    try { return this.read(ids); }
    catch { return null; }
  }

  current(id, knownDesktop) {
    const rows = this.inspect([id]);
    const info = rows?.get(id);
    if (info?.unavailable || (!info && knownDesktop)) {
      throw new Error("无法确认桌面 Codex 状态，请刷新后重试");
    }
    return info;
  }

  // After unsubscribe our own app-server can retain an idle writer. A local
  // resume is still valid in that case, so exclude it from desktop delivery.
  async externalWriters(ids) {
    const external = new Set(ids);
    let cursor;
    const seen = new Set();
    while (external.size) {
      const page = await this.request("thread/loaded/list", { limit: 100, cursor }, 5000);
      if (!Array.isArray(page?.data)) throw new Error("无法核对会话归属");
      for (const id of page.data) external.delete(id);
      cursor = page.nextCursor;
      if (!cursor) break;
      if (seen.has(cursor)) throw new Error("会话列表未完整加载");
      seen.add(cursor);
    }
    return external;
  }

  async list(threadId) {
    const result = await this.request("thread/queue/list", { threadId, limit: 20 });
    if (!Array.isArray(result?.data)) throw new Error("无法读取 Codex 原生队列");
    const items = result.data.map(row => {
      const receipt = row.clientUserMessageId && this.receipt(row.clientUserMessageId)?.result;
      const phone = receipt?.nativeId === row.id && receipt?.conversationId === threadId;
      return {
        id: row.id, phone: !!phone,
        prompt: row.input.map(x => x.type === "text" ? x.text : "[附件]").join("\n").slice(0, 32000),
      };
    });
    return { items, more: !!result.nextCursor };
  }

  async enqueue({ conversationId: threadId, expectedTurnId, expectedIdleTurnId, clientMessageId, prompt = "", imagePaths = [] }) {
    if (typeof clientMessageId !== "string" || !/^[a-zA-Z0-9_-]{12,96}$/.test(clientMessageId)) throw new Error("缺少消息编号");
    if (typeof prompt !== "string" || prompt.length > 32000 || (!prompt.trim() && !imagePaths.length)) {
      throw new Error("请输入消息或附图，文字最多 32000 字符");
    }
    const idle = expectedIdleTurnId !== undefined;
    const check = () => {
      const info = this.current(threadId, true);
      const matches = idle
        ? !expectedTurnId && info.writerLocked && !info.turnId && info.lastTurnId === expectedIdleTurnId
        : expectedTurnId && info.turnId === expectedTurnId;
      if (this.owned(threadId) || info.archived || !matches) {
        throw new Error("桌面回合已变化，请刷新并核对原会话后再排队");
      }
    };
    check();
    const queue = await this.list(threadId);
    if (queue.more || queue.items.length >= 20) throw new Error("桌面队列已满");
    if (idle && !(await this.externalWriters([threadId])).has(threadId)) {
      throw new Error("会话归属已变化，请刷新后重新发送");
    }
    const input = imagePaths.map(p => ({type:"localImage", path:p}));
    if (prompt.trim()) input.push({type:"text", text:prompt.trim(), text_elements:[]});
    check();
    const res = await this.request("thread/queue/add", { threadId, clientUserMessageId:clientMessageId, input });
    const nativeId = res?.queuedSubmission?.id;
    if (!nativeId) throw Object.assign(new Error("桌面队列未返回编号"), {uncertain:true});
    return { ok:true, conversationId:threadId, nativeId, notice:"已加入原会话队列，等待桌面 Codex 执行" };
  }

  async cancel({ conversationId: threadId, id }) {
    const queue = await this.list(threadId);
    if (!id || !queue.items.some(item => item.id === id && item.phone)) {
      throw new Error("仅能撤回本系统提交且仍在等待的消息");
    }
    const result = await this.request("thread/queue/delete", {threadId, queuedSubmissionId:id});
    if (!result?.deleted) throw new Error("该消息已出队，请核对会话");
    return {ok:true};
  }
}
