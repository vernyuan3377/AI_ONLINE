import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

// Ask Windows to show the signed-in desktop app's connection settings. No URL,
// commands, account data, or pairing material are accepted from the browser.
export function createRemoteSetup({ platform = process.platform, run = execute, now = Date.now } = {}) {
  let nextOpen = 0;
  return async (params, bridge) => {
    if (platform !== "win32") throw new Error("请在电脑端设置 Remote");
    const { conversationId, agentPid, confirmed } = params;
    if (agentPid !== process.pid || confirmed !== true ||
        Object.keys(params).some(k => !["conversationId", "agentPid", "confirmed"].includes(k))) {
      throw new Error("请重新确认目标电脑");
    }
    const thread = bridge.threadsMap.get(conversationId);
    if (!bridge.online || !thread?.desktop || thread.archived || bridge.desktop.owned(conversationId)) {
      throw new Error("请选择这台电脑上的桌面 Codex 会话");
    }
    if (now() < nextOpen) throw new Error("刚刚已请求打开设置，请查看电脑屏幕");
    nextOpen = now() + 30000;
    try {
      await run(path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32\\WindowsPowerShell\\v1.0\\powershell.exe"),
        ["-NoProfile", "-NonInteractive", "-Command",
          "Start-Process -FilePath 'codex://settings/connections/computer' -ErrorAction Stop"],
        { windowsHide: true, timeout: 8000 });
    } catch {
      throw new Error("无法打开设置，请在电脑端进入「设置 → 连接 → 控制此电脑」");
    }
    return { ok: true };
  };
}
